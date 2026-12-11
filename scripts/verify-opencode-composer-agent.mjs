import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Offline proof against the pinned renderer sources. Caller supplies a
// read-only v2.2.5 checkout and an isolated copy with the patch applied.
// No Electron/runtime or integration qualification is implied.
const [upstream, staged] = process.argv.slice(2);
assert(upstream && staged);
const pinned = '9bbb8ce18c80f099e0e448775f59d965ead40a21';
assert.equal(execFileSync('git', ['-C', upstream, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), pinned);
const base = 'packages/app/src/providers/models';
const code = directory => readFileSync(join(directory, base, 'selection.tsx'), 'utf8').replaceAll('\r\n', '\n');
const original = code(upstream);
const patched = code(staged);
const { composerAgents, resolveAgent } = await import(pathToFileURL(join(staged, base, 'agent.ts')).href);

function body(code, after, through) {
  const start = code.indexOf(after);
  assert(start >= 0, after);
  const end = code.indexOf(through, start + after.length);
  assert(end > start, through);
  return code.slice(start + after.length, end);
}

const oldFilter = original.match(/\(item\) => item\.mode !== "subagent" && !item\.hidden/)?.[0];
assert(oldFilter, 'the fixture must reproduce the pinned original filter');
const filterBefore = new Function(`return ${oldFilter}`)();
assert.match(patched, /const list = createMemo\(\(\) =>\s*composerAgents\(\s*normalizeAgentList[\s\S]+?durable\(\),/);
assert(patched.indexOf('const durable =') < patched.indexOf('const list ='));

const keyStart = 'const key = createMemo<ModelKey | undefined>(() => {';
const keyBody = body(original, keyStart, '\n    })');
const variantStart = 'const selected = () => {';
const variantBody = body(original, variantStart, '\n    }');
assert.equal(body(patched, keyStart, '\n    })'), keyBody, 'model precedence is not changed');
assert.equal(body(patched, variantStart, '\n    }'), variantBody, 'effort precedence is not changed');
const args = ['scope', 'durable', 'agent', 'configuredModel', 'firstModel', 'fallback', 'validModel'];
const key = new Function(...args, keyBody);
const variant = new Function(...args, variantBody);
const pref = (modelID, variant) => ({ providerID: 'synthetic', modelID, variant });
const list = [
  { name: 'build', mode: 'primary', model: pref('glm', 'max') },
  { name: 'general', mode: 'subagent', model: pref('glm', 'max') },
  { name: 'another', mode: 'subagent' },
  { name: 'internal', mode: 'subagent', hidden: true },
];
const saved = { agent: 'general', model: { providerID: 'synthetic', id: 'deepseek', variant: 'high' } };
function read(picker, session, draft) {
  const chosen = resolveAgent(picker, draft?.agent ?? session?.agent ?? 'build');
  const env = [() => draft, () => session, { current: () => chosen }, { ready: () => true },
    (...fn) => fn.map(call => call()).find(Boolean), () => pref('glm', 'max'), () => true];
  const model = key(...env);
  return { agent: chosen.name, modelID: model.modelID, variant: variant(...env) ?? chosen.model?.variant };
}

assert.deepEqual(read(list.filter(filterBefore), saved), { agent: 'build', modelID: 'glm', variant: 'max' });
assert.deepEqual(read(composerAgents(list, saved), saved), { agent: 'general', modelID: 'deepseek', variant: 'high' });
assert.deepEqual(composerAgents(list, saved).map(a => a.name), ['build', 'general']);
assert.deepEqual(composerAgents(list).map(a => a.name), ['build']);
assert.deepEqual(composerAgents(list, { ...saved, parentID: 'ses_parent' }).map(a => a.name), ['build']);
assert.deepEqual(composerAgents(list, { agent: 'internal' }).map(a => a.name), ['build']);
const explicit = { agent: 'build', model: pref('glm', 'max'), variant: 'max' };
assert.deepEqual(read(composerAgents(list, saved), saved, explicit), { agent: 'build', modelID: 'glm', variant: 'max' });

// Check what an actual composer send would change, using the tagged submit
// callback with fake API methods (never send a prompt or switch a real worker).
const submit = readFileSync(join(upstream, 'packages/app/src/composer/submit.ts'), 'utf8').replaceAll('\r\n', '\n');
const selectionBody = '  const cancel = track?.(session.id, selection)';
const applyBody = selectionBody + body(submit, selectionBody, '\n}\n\nasync function sendPrompt(');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const apply = new AsyncFunction('session', 'selection', 'track', 'beforeModel', 'switched', applyBody);
async function proposedChanges(selection) {
  const changes = [];
  const session = { id: 'ses_fixture', current: () => saved, api: {
    switchAgent: async payload => { changes.push(['agent', payload.agent]); },
    switchModel: async payload => { changes.push(['model', payload.model.id, payload.model.variant]); },
  } };
  await apply(session, { agent: selection.agent, model: pref(selection.modelID), variant: selection.variant }, undefined, undefined, new Map());
  return changes;
}
assert.deepEqual(await proposedChanges(read(list.filter(filterBefore), saved)), [['agent', 'build'], ['model', 'glm', 'max']]);
assert.deepEqual(await proposedChanges(read(composerAgents(list, saved), saved)), []);
assert.deepEqual(await proposedChanges(read(composerAgents(list, saved), saved, explicit)), [['agent', 'build'], ['model', 'glm', 'max']]);
console.log('Pinned renderer red/green: assigned agent, model and effort preserved; no implicit switch on manual send in fixture; new/child/hidden agent controls and explicit drafts unchanged.');

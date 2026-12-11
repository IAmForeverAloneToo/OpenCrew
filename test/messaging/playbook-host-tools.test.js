// Synthetic contract tests for the checkpoint-5 playbook host adapter.
// No live mailbox, plugin, host, API, credential or user data is used.
// Every database fixture is a unique SQLite file under the approved local
// temp directory; only directories created by these tests are removed.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createPlaybookLibrary } from '../../src/messaging/playbooks/library.js';
import { makePlaybookScope, createPlaybookTools, createPlaybookFileTool } from '../../src/messaging/playbooks/host-tools.js';

const BASE = join(process.env.LOCALAPPDATA ?? process.env.TEMP, 'Temp', 'opencode');
const PROJECT = 'proj-playbook-stage';
const OWNER = 'ses_playbook_host_owner';
const FOREIGN = 'ses_playbook_host_foreign';
const ARCHIVED = 'ses_playbook_host_archived';
const WORKER = 'ses_playbook_host_worker';

const team = () => ({
  label: 'Design team',
  roles: [
    { id: 'author', agent: 'general', model: { providerID: 'fixture-provider', id: 'writing-model', effort: 'high' } },
    { id: 'reviewer', agent: 'general' },
  ],
});
const workflow = () => ({
  label: 'Independent design review',
  acceptance: 'human',
  steps: [
    { id: 'review', role: 'reviewer', dependsOn: ['outline', 'proposal'], kind: 'review',
      instructions: 'Review the fictional drafts.', output: { kind: 'text', label: 'review output' } },
    { id: 'outline', role: 'author', dependsOn: [], kind: 'work',
      instructions: 'Write a fictional outline.', output: { kind: 'text', label: 'outline output' } },
    { id: 'proposal', role: 'author', dependsOn: [], kind: 'work',
      instructions: 'Write a fictional proposal.', output: { kind: 'text', label: 'proposal output' } },
    { id: 'deliver', role: 'author', dependsOn: ['review'], kind: 'work',
      instructions: 'Write a fictional delivery.', output: { kind: 'text', label: 'deliver output' } },
  ],
});

function tempDir(label) {
  mkdirSync(BASE, { recursive: true });
  return mkdtempSync(join(BASE, `crew-playbook-host-${label}-`));
}

function openDatabase(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL;');
  return db;
}

function cleanupDirectory(t, dir, getDb) {
  t.after(async () => {
    try { getDb()?.close(); } catch { /* already closed */ }
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try { rmSync(dir, { recursive: true, force: true }); break; } catch { /* retry */ }
    }
  });
}

// Synthetic native host facts for one location. The lookup mimics the host:
// it answers only for ids it knows and returns that id's exact record.
function nativeDirectory(base, sub) {
  return join(base, sub);
}
function makeHost(base, { ownerDirectory }) {
  const infos = new Map([
    [OWNER, { id: OWNER, projectID: PROJECT, location: { directory: ownerDirectory } }],
    [FOREIGN, { id: FOREIGN, projectID: 'proj-other', location: { directory: nativeDirectory(base, 'other-location') } }],
    [ARCHIVED, { id: ARCHIVED, projectID: PROJECT, location: { directory: ownerDirectory }, time: { archived: 1730000000000 } }],
  ]);
  const calls = [];
  const getSessionInfo = async sessionID => {
    calls.push(sessionID);
    const info = infos.get(sessionID);
    return info === undefined ? null : info;
  };
  return { infos, calls, getSessionInfo };
}

test('makePlaybookScope rejects incomplete trusted wiring instead of failing open', () => {
  const directory = nativeDirectory(process.cwd(), 'stage');
  assert.throws(() => makePlaybookScope(), TypeError);
  assert.throws(() => makePlaybookScope({ location: { directory, project: { id: PROJECT } } }), TypeError);
  assert.throws(() => makePlaybookScope({ getSessionInfo: async () => null }), TypeError);
  assert.throws(() => makePlaybookScope({ getSessionInfo: async () => null, location: { directory: 'relative/dir', project: { id: PROJECT } } }), TypeError);
  assert.throws(() => makePlaybookScope({ getSessionInfo: async () => null, location: { directory, project: {} } }), TypeError);
  assert.throws(() => makePlaybookScope({ getSessionInfo: async () => null, location: { directory, project: { id: 'not a project id' } } }), TypeError);
  assert.throws(() => makePlaybookScope({ getSessionInfo: async () => null, location: { directory, project: { id: PROJECT } }, extra: true }), /unsupported input field/);
});

test('resolveScope returns the exact frozen scope for the verified native own session', async () => {
  const directory = nativeDirectory(process.cwd(), 'stage');
  const { getSessionInfo } = makeHost(process.cwd(), { ownerDirectory: directory });
  const resolveScope = makePlaybookScope({ getSessionInfo, location: { directory, project: { id: PROJECT } } });
  const scope = await resolveScope({ sessionID: OWNER });
  assert.deepEqual(scope, { manager: OWNER, projectID: PROJECT });
  assert.ok(Object.isFrozen(scope));
  assert.deepEqual(Object.keys(scope), ['manager', 'projectID']);
  // Identity comes only from the exact native own data call.sessionID;
  // caller-supplied look-alike fields in the call are never consulted.
  assert.deepEqual(
    await resolveScope({ sessionID: OWNER, manager: FOREIGN, projectID: 'proj-other', actor: 'attacker' }),
    { manager: OWNER, projectID: PROJECT },
  );
});

test('malformed or proxy-wrapped calls fail closed without consulting the host', async () => {
  const directory = nativeDirectory(process.cwd(), 'stage');
  const { getSessionInfo, calls } = makeHost(process.cwd(), { ownerDirectory: directory });
  const resolveScope = makePlaybookScope({ getSessionInfo, location: { directory, project: { id: PROJECT } } });
  assert.equal(await resolveScope(null), null);
  assert.equal(await resolveScope({}), null);
  assert.equal(await resolveScope({ sessionID: 123 }), null);
  assert.equal(await resolveScope({ sessionID: 'not-a-session' }), null);
  assert.equal(await resolveScope(new Proxy({ sessionID: OWNER }, {})), null);
  assert.equal(await resolveScope(Object.create({ sessionID: OWNER })), null);
  let touched = 0;
  const fromGetter = { get sessionID() { touched++; return OWNER; } };
  assert.equal(await resolveScope(fromGetter), null);
  assert.equal(touched, 0);
  assert.equal(await resolveScope([OWNER]), null);
  assert.deepEqual(calls, []);
});

test('a drifted, missing, throwing or proxy host reply fails closed', async () => {
  const directory = nativeDirectory(process.cwd(), 'stage');
  const state = { info: { id: OWNER, projectID: PROJECT, location: { directory } } };
  const resolveScope = makePlaybookScope({
    getSessionInfo: async () => state.info,
    location: { directory, project: { id: PROJECT } },
  });
  state.info = { id: 'ses_drifted_reply', projectID: PROJECT, location: { directory } };
  assert.equal(await resolveScope({ sessionID: OWNER }), null);
  state.info = null;
  assert.equal(await resolveScope({ sessionID: OWNER }), null);
  state.info = new Proxy({ id: OWNER, projectID: PROJECT, location: { directory } }, {});
  assert.equal(await resolveScope({ sessionID: OWNER }), null);
  let touches = 0;
  state.info = { id: OWNER, projectID: PROJECT, location: new Proxy({ directory }, {get(){touches++;throw new Error('unsafe lookup');}}) };
  assert.equal(await resolveScope({ sessionID: OWNER }), null);
  state.info = { id: OWNER, projectID: PROJECT, get location(){touches++;return { directory };} };
  assert.equal(await resolveScope({ sessionID: OWNER }), null);
  assert.equal(touches, 0);
  const throwing = makePlaybookScope({
    getSessionInfo: async () => { throw new Error('synthetic host failure'); },
    location: { directory, project: { id: PROJECT } },
  });
  assert.equal(await throwing({ sessionID: OWNER }), null);
});

test('an archived session fails closed', async () => {
  const directory = nativeDirectory(process.cwd(), 'stage');
  const { getSessionInfo } = makeHost(process.cwd(), { ownerDirectory: directory });
  const resolveScope = makePlaybookScope({ getSessionInfo, location: { directory, project: { id: PROJECT } } });
  assert.equal(await resolveScope({ sessionID: ARCHIVED }), null);
});

test('a foreign project or foreign directory fails closed without any fallback', async () => {
  const directory = nativeDirectory(process.cwd(), 'stage');
  const { getSessionInfo } = makeHost(process.cwd(), { ownerDirectory: directory });
  const resolveScope = makePlaybookScope({ getSessionInfo, location: { directory, project: { id: PROJECT } } });
  // Foreign project at a foreign directory.
  assert.equal(await resolveScope({ sessionID: FOREIGN }), null);
  // Foreign project that claims this plugin's directory must still be denied.
  const { infos } = makeHost(process.cwd(), { ownerDirectory: directory });
  infos.get(FOREIGN).location.directory = directory;
  const denyMoved = makePlaybookScope({ getSessionInfo: async id => infos.get(id) ?? null, location: { directory, project: { id: PROJECT } } });
  assert.equal(await denyMoved({ sessionID: FOREIGN }), null);
  // Same project but a foreign directory must also be denied.
  const elsewhere = { id: OWNER, projectID: PROJECT, location: { directory: nativeDirectory(process.cwd(), 'elsewhere') } };
  const denyElsewhere = makePlaybookScope({ getSessionInfo: async () => elsewhere, location: { directory, project: { id: PROJECT } } });
  assert.equal(await denyElsewhere({ sessionID: OWNER }), null);
});

test('Windows path normalization accepts only the exact directory spelling', async () => {
  const directory = nativeDirectory(process.cwd(), 'stage');
  const infoFor = dir => ({ id: OWNER, projectID: PROJECT, location: { directory: dir } });
  const at = dir => makePlaybookScope({ getSessionInfo: async () => infoFor(dir), location: { directory, project: { id: PROJECT } } });
  // A parent-segment spelling that lexically resolves to the same directory matches.
  assert.deepEqual(await at(join(directory, 'sub', '..'))({ sessionID: OWNER }), { manager: OWNER, projectID: PROJECT });
  if (process.platform === 'win32') {
    // Case and slash variants of the same directory are one location on Windows.
    const forward = directory.replaceAll('\\', '/');
    const upper = directory.toUpperCase();
    assert.deepEqual(await at(forward)({ sessionID: OWNER }), { manager: OWNER, projectID: PROJECT });
    assert.deepEqual(await at(upper)({ sessionID: OWNER }), { manager: OWNER, projectID: PROJECT });
  } else {
    // Elsewhere the comparison is exact; a case variant is a different directory.
    assert.equal(await at(directory.toUpperCase())({ sessionID: OWNER }), null);
  }
  // A sibling directory never matches.
  assert.equal(await at(`${directory}-sibling`)({ sessionID: OWNER }), null);
  // A nested subdirectory is not the plugin location.
  assert.equal(await at(join(directory, 'nested'))({ sessionID: OWNER }), null);
  // A relative directory is not a location at all.
  assert.equal(await at('relative/stage')({ sessionID: OWNER }), null);
});

test('createPlaybookTools validates its trusted lane wiring', () => {
  const library = { save: async () => {}, read: async () => {}, list: async () => {} };
  const runs = { prepare: async () => {}, read: async () => {}, advance: async () => {}, replace: async () => {} };
  assert.throws(() => createPlaybookTools(), TypeError);
  assert.throws(() => createPlaybookTools({ runs }), TypeError);
  assert.throws(() => createPlaybookTools({ library }), TypeError);
  assert.throws(() => createPlaybookTools({ library: { save: async () => {}, read: async () => {} }, runs }), TypeError);
  assert.throws(() => createPlaybookTools({ library, runs: { prepare: async () => {}, read: async () => {} } }), TypeError);
  assert.throws(() => createPlaybookTools({ library, runs: { ...runs, replace: undefined } }), /requires runs\.replace/);
  assert.throws(() => createPlaybookTools({ library, runs, extra: true }), /unsupported input field/);
});

test('the descriptors are frozen with exact names and 2.2.5-safe schemas', () => {
  const library = { save: async () => {}, read: async () => {}, list: async () => {} };
  const runs = { prepare: async () => {}, read: async () => {}, advance: async () => {}, replace: async () => {} };
  const tools = createPlaybookTools({ library, runs });
  assert.ok(Object.isFrozen(tools));
  assert.deepEqual(tools.map(tool => tool.name), [
    'session_link_playbook_save',
    'session_link_playbook_read',
    'session_link_playbook_list',
    'session_link_playbook_run',
  ]);
  for (const tool of tools) {
    assert.ok(Object.isFrozen(tool));
    assert.ok(Object.isFrozen(tool.input));
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 0);
    assert.equal(typeof tool.execute, 'function');
    assert.equal(tool.input.type, 'object');
    assert.equal(tool.input.additionalProperties, false);
    assert.ok(Array.isArray(tool.input.required));
    // Strict schemas the OpenCode 2.2.5 host supports: no regex constraints
    // and no references; exact shapes are validated after admission.
    const serialized = JSON.stringify(tool.input);
    assert.ok(!serialized.includes('"pattern"'), `${tool.name} schema uses an unsupported constraint`);
    assert.ok(!serialized.includes('$ref'), `${tool.name} schema uses an unsupported reference`);
  }
  const runTool = tools.find(tool => tool.name === 'session_link_playbook_run');
  assert.deepEqual(runTool.input.required, ['action']);
  assert.deepEqual(runTool.input.properties.action.enum, ['prepare', 'read', 'advance', 'replace', 'decision']);
});

test('host-passed extras reach the handler and are rejected by post-validation', async () => {
  const library = { save: async () => {}, read: async () => {}, list: async () => {} };
  const runs = { prepare: async () => {}, read: async () => {}, advance: async () => {}, replace: async () => {} };
  const tools = new Map(createPlaybookTools({ library, runs }).map(tool => [tool.name, tool.execute]));
  const call = { sessionID: OWNER };
  await assert.rejects(tools.get('session_link_playbook_save')({ kind: 'team', id: 'x', expectedRevision: 0, definition: {}, rogue: 1 }, call), /unsupported input field/);
  await assert.rejects(tools.get('session_link_playbook_read')({ kind: 'team', id: 'x', revision: 1, rogue: 1 }, call), /unsupported input field/);
  await assert.rejects(tools.get('session_link_playbook_list')({ kind: 'team', after: '', limit: 5, rogue: 1 }, call), /unsupported input field/);
  await assert.rejects(tools.get('session_link_playbook_run')({ action: 'prepare', run_id: 'run_1', team: {}, workflow: {}, worker: WORKER, idempotency_key: 'k', brief: 'b' }, call), /does not accept/);
  await assert.rejects(tools.get('session_link_playbook_run')({ action: 'read', run_id: 'run_1', [Symbol('rogue')]: 1 }, call), /symbol/);
});

test('the tool envelope refuses proxies, accessors and hidden fields without invoking them', async () => {
  let touched = 0;
  const unused = async () => { touched++; };
  const library = {save:unused,read:unused,list:unused}, runs={prepare:unused,read:unused,advance:unused,replace:unused};
  const run = createPlaybookTools({library,runs}).find(tool=>tool.name==='session_link_playbook_run').execute;
  const call = {sessionID:OWNER};
  const input = {action:'read',run_id:'run_1'};
  const hidden = Object.defineProperty({...input}, 'rogue', {value:1});
  const accessor = {run_id:'run_1',get action(){touched++;return 'read';}};
  const proxied = new Proxy(input,{ownKeys(){touched++;return Reflect.ownKeys(input);}});
  for(const value of [hidden,accessor,proxied,Object.create(input)]) await assert.rejects(run(value,call),/input.*plain data|input.*plain object/i);
  assert.equal(touched,0);
});

test('save, read and list forward the validated input and the original call', async () => {
  const seen = [];
  const library = {
    save: async (input, call) => { seen.push(['save', input, call]); return { kind: 'team', id: 'authors', revision: 1, digest: 'a'.repeat(64) }; },
    read: async (input, call) => { seen.push(['read', input, call]); return null; },
    list: async (input, call) => { seen.push(['list', input, call]); return { items: [], nextAfter: null }; },
  };
  const runs = { prepare: async () => {}, read: async () => {}, advance: async () => {}, replace: async () => {} };
  const tools = new Map(createPlaybookTools({ library, runs }).map(tool => [tool.name, tool.execute]));
  const call = Object.freeze({ sessionID: OWNER });
  const saveInput = { kind: 'team', id: 'authors', expectedRevision: 0, definition: team() };
  assert.deepEqual(await tools.get('session_link_playbook_save')(saveInput, call),
    { content: JSON.stringify({ kind: 'team', id: 'authors', revision: 1, digest: 'a'.repeat(64) }) });
  const readInput = { kind: 'team', id: 'authors', revision: 1 };
  assert.deepEqual(await tools.get('session_link_playbook_read')(readInput, call), { content: 'null' });
  const listInput = { kind: 'workflow', after: 'a', limit: 5 };
  assert.deepEqual(await tools.get('session_link_playbook_list')(listInput, call), { content: JSON.stringify({ items: [], nextAfter: null }) });
  assert.deepEqual(seen.map(entry => entry[0]), ['save', 'read', 'list']);
  assert.deepEqual(seen[0][1], saveInput);
  assert.deepEqual(seen[1][1], readInput);
  assert.deepEqual(seen[2][1], listInput);
  assert.ok(seen.every(entry => entry[2] === call), 'the original host call object must be forwarded');
});

test('run forwards the cut-only input without action plus the original call', async () => {
  const seen = [];
  const runs = {
    prepare: async (input, call) => { seen.push(['prepare', input, call]); return { runID: 'run_new', status: 'prepared' }; },
    read: async (input, call) => { seen.push(['read', input, call]); return { runID: input.run_id, status: 'authoring' }; },
    advance: async (input, call) => { seen.push(['advance', input, call]); return { runID: input.run_id, status: 'reviewing' }; },
    replace: async () => assert.fail('replace was not requested'),
  };
  const library = { save: async () => {}, read: async () => {}, list: async () => {} };
  const run = createPlaybookTools({ library, runs }).find(tool => tool.name === 'session_link_playbook_run').execute;
  const call = Object.freeze({ sessionID: OWNER });
  const prepareInput = {
    action: 'prepare',
    team: { id: 'authors', revision: 1 },
    workflow: { id: 'critique', revision: 2 },
    worker: WORKER,
    idempotency_key: 'key-1',
    brief: 'Write one fictional text.\nKeep these bytes.',
  };
  assert.deepEqual(await run(prepareInput, call), { content: JSON.stringify({ runID: 'run_new', status: 'prepared' }) });
  const readResult = await run({ action: 'read', run_id: 'run_1' }, call);
  assert.deepEqual(readResult, { content: JSON.stringify({ runID: 'run_1', status: 'authoring' }) });
  const advanceResult = await run({ action: 'advance', run_id: 'run_2' }, call);
  assert.deepEqual(advanceResult, { content: JSON.stringify({ runID: 'run_2', status: 'reviewing' }) });

  assert.equal(seen.length, 3);
  const [action, forwarded, forwardedCall] = seen[0];
  assert.equal(action, 'prepare');
  assert.deepEqual(forwarded, {
    team: { id: 'authors', revision: 1 },
    workflow: { id: 'critique', revision: 2 },
    worker: WORKER,
    idempotency_key: 'key-1',
    brief: 'Write one fictional text.\nKeep these bytes.',
  });
  assert.ok(!('action' in forwarded), 'the action discriminator must not reach the controller');
  assert.ok(forwardedCall === call, 'the original host call object must be forwarded');
  assert.deepEqual(seen[1][1], { run_id: 'run_1' });
  assert.deepEqual(seen[2][1], { run_id: 'run_2' });
  assert.ok(seen.slice(1).every(entry => entry[2] === call));
});

test('run enforces strict per-action key sets', async () => {
  const runs = {
    prepare: async () => ({}),
    read: async () => ({}),
    advance: async () => ({}),
    replace: async () => ({}),
  };
  const library = { save: async () => {}, read: async () => {}, list: async () => {} };
  const run = createPlaybookTools({ library, runs }).find(tool => tool.name === 'session_link_playbook_run').execute;
  const call = { sessionID: OWNER };
  const prepareBody = {
    team: { id: 'authors', revision: 1 },
    workflow: { id: 'critique', revision: 1 },
    worker: WORKER,
    idempotency_key: 'key-1',
    brief: 'Write one fictional text.',
  };
  await assert.rejects(run({ action: 'prepare', ...prepareBody, brief: undefined }, call), /requires "brief"/);
  await assert.rejects(run({ action: 'prepare', ...prepareBody, run_id: 'run_1' }, call), /does not accept "run_id"/);
  await assert.rejects(run({ action: 'read' }, call), /requires "run_id"/);
  await assert.rejects(run({ action: 'read', run_id: 'run_1', team: prepareBody.team }, call), /does not accept "team"/);
  await assert.rejects(run({ action: 'advance', run_id: 'run_1', worker: WORKER }, call), /does not accept "worker"/);
  await assert.rejects(run({ action: 'dispatch', run_id: 'run_1' }, call), /"action" must be/);
  await assert.rejects(run({ run_id: 'run_1' }, call), /"action" must be/);
  await assert.rejects(run({ action: 42, run_id: 'run_1' }, call), /"action" must be/);
  await assert.rejects(run(null, call), /input must be a plain object/);
});

test('graph prepare forwards exact role bindings and refuses an ambiguous dispatch format', async () => {
  const seen=[];
  const library={save:async()=>{},read:async()=>{},list:async()=>{}};
  const runs={...{read:async()=>{},advance:async()=>{},replace:async()=>{}},prepare:async (input, call)=>{seen.push([input,call]);return { runID:'pbgraph_fixture' };}};
  const run=createPlaybookTools({library,runs}).find(tool=>tool.name==='session_link_playbook_run').execute;
  const call={sessionID:OWNER}, base={team:{id:'team',revision:1},workflow:{id:'workflow',revision:1},idempotency_key:'graph',brief:'Synthetic text'};
  const workers=[{role:'writer',worker:WORKER}];
  await assert.rejects(run({action:'prepare',...base},call),/exactly one of/);
  await assert.rejects(run({action:'prepare',...base,worker:WORKER,workers},call),/exactly one of/);
  await assert.rejects(run({action:'advance',run_id:'pbgraph_fixture',workers},call),/does not accept/);
  assert.deepEqual(await run({action:'prepare',...base,workers},call),{content:'{"runID":"pbgraph_fixture"}'});
  assert.deepEqual(seen,[[{...base,workers},call]]);
});

test('replace forwards only the exact closed-attempt intent and the authenticated host call', async () => {
  const library = { save: async () => {}, read: async () => {}, list: async () => {} };
  const seen = [];
  const unused = async () => assert.fail('replace must not perform another action');
  const runs = { prepare: unused, read: unused, advance: unused, replace: async (input, call) => {
    seen.push({ input, call });
    return { runID: input.run_id, advanced: null };
  } };
  const run = createPlaybookTools({ library, runs }).find(tool => tool.name === 'session_link_playbook_run').execute;
  const call = Object.freeze({ sessionID: OWNER });
  const intent = { run_id: 'pbgraph_fixture', step_id: 'draft', attempt_id: 'att_old', worker: WORKER, reason: 'Worker blocked.' };
  for (const key of Object.keys(intent)) {
    const invalid = { action: 'replace', ...intent };
    delete invalid[key];
    await assert.rejects(run(invalid, call), new RegExp(`requires "${key}"`));
  }
  await assert.rejects(run({ action: 'replace', ...intent, manager: OWNER }, call), /unsupported input field/);
  await assert.rejects(run({ action: 'replace', ...intent, workers: [] }, call), /does not accept "workers"/);
  await assert.rejects(run({ action: 'advance', run_id: intent.run_id, attempt_id: intent.attempt_id }, call), /does not accept "attempt_id"/);
  assert.deepEqual(seen, []);
  assert.deepEqual(JSON.parse((await run({ action: 'replace', ...intent }, call)).content), { runID: intent.run_id, advanced: null });
  assert.deepEqual(seen, [{ input: intent, call }]);
  assert.equal(seen[0].call, call);
});

test('decision is a readiness read only; there is no action to accept or decline', async () => {
  const library = {save:async()=>{},read:async()=>{},list:async()=>{}};
  const unused = async () => assert.fail('wrong action');
  const call = {sessionID:OWNER};
  const payload = {action:'decision',run_id:'pbgraph_fixture'};
  const base = {prepare:unused,read:unused,advance:unused,replace:unused};
  const seen = [];
  const make = runs => createPlaybookTools({library,runs}).find(tool=>tool.name==='session_link_playbook_run').execute;
  assert.throws(() => make({...base,decision:null}), /read-only handler/);
  await assert.rejects(make(base)(payload, call), /not available/);
  const run = make({...base,decision:async (input,identity)=>{
    seen.push([input,identity]);
    return {runID:input.run_id,state:'ready_for_decision'};
  }});
  for (const field of [{decision:'accept'},{accepted:true},{actor:OWNER}]) {
    await assert.rejects(run({...payload,...field},call),/unsupported input field/);
  }
  for (const action of ['approve','accept','decline','reject']) {
    await assert.rejects(run({...payload,action},call),/"action" must be/);
  }
  await assert.rejects(run({action:'decision'},call),/requires "run_id"/);
  assert.deepEqual(seen,[]);
  assert.deepEqual(JSON.parse((await run(payload,call)).content),{runID:'pbgraph_fixture',state:'ready_for_decision'});
  assert.deepEqual(seen,[[{run_id:'pbgraph_fixture'},call]]);
  assert.equal(seen[0][1],call);
});

test('file tool accepts only exact put/read fields and forwards the original native identity', async () => {
  const seen = [];
  const tool = createPlaybookFileTool({
    uploadFile: async (input, call) => { seen.push(['put', input, call]); return { sha256:'verified' }; },
    readFile: async (input, call) => { seen.push(['read', input, call]); return { contentBase64:'AP8=' }; },
  });
  assert.equal(tool.name, 'session_link_playbook_file');
  assert(Object.isFrozen(tool));
  assert.deepEqual(tool.input.required, ['action','run_id','step_id','attempt_id']);
  assert(!JSON.stringify(tool.input).includes('"pattern"'));
  const call = Object.freeze({ sessionID: OWNER });
  const identifiers = { run_id:'pbgraph_fixture',step_id:'file',attempt_id:'att_exact' };
  const put = { action:'put', ...identifiers, content_base64:'' };
  const read = { action:'read', ...identifiers };
  for(const extra of [{path:'output.bin'}, {label:'Other name'}, {manager:OWNER}, {worker:OWNER}]) {
    await assert.rejects(tool.execute({...put,...extra},call), /unsupported input field/);
  }
  await assert.rejects(tool.execute({...read,content_base64:''},call), /does not accept/);
  await assert.rejects(tool.execute({...put,content_base64:undefined},call), /requires "content_base64"/);
  await assert.rejects(tool.execute({...read,attempt_id:''},call), /requires "attempt_id"/);
  await assert.rejects(tool.execute({...read,action:'open'},call), /must be/);
  await assert.rejects(tool.execute({...put,get attempt_id(){assert.fail('untrusted getter invoked');}},call),/plain data/);
  assert.deepEqual(seen,[]);
  assert.deepEqual(JSON.parse((await tool.execute(put,call)).content), {sha256:'verified'});
  assert.deepEqual(JSON.parse((await tool.execute(read,call)).content), {contentBase64:'AP8='});
  assert.deepEqual(seen, [['put',{...identifiers,content_base64:''},call],['read',identifiers,call]]);
  assert(seen.every(entry=>entry[2]===call));
});

test('run results stay small JSON projections without scope or grant data', async () => {
  const projection = Object.freeze({ runID: 'run_x', status: 'prepared', steps: [] });
  const runs = { prepare: async () => projection, read: async () => projection, advance: async () => projection, replace: async () => projection };
  const library = { save: async () => {}, read: async () => {}, list: async () => {} };
  const run = createPlaybookTools({ library, runs }).find(tool => tool.name === 'session_link_playbook_run').execute;
  const call = { sessionID: OWNER };
  for (const input of [
    { action: 'prepare', team: {}, workflow: {}, worker: WORKER, idempotency_key: 'k', brief: 'b' },
    { action: 'read', run_id: 'run_x' },
    { action: 'advance', run_id: 'run_x' },
  ]) {
    const result = await run(input, call);
    assert.deepEqual(Object.keys(result), ['content']);
    assert.equal(result.content, JSON.stringify(projection));
    assert.ok(!result.content.includes('manager') && !result.content.includes('projectID'));
  }
});

test('a denied scope writes no bytes and cannot reroute stored revisions', async t => {
  const dir = tempDir('deny');
  const db = openDatabase(join(dir, 'playbooks.db'));
  cleanupDirectory(t, dir, () => db);
  const ownerDirectory = nativeDirectory(dir, 'stage');
  const { getSessionInfo, infos } = makeHost(dir, { ownerDirectory });
  const resolveScope = makePlaybookScope({ getSessionInfo, location: { directory: ownerDirectory, project: { id: PROJECT } } });
  const library = createPlaybookLibrary({ db, initialize: true, resolveScope });
  const runs = { prepare: async () => {}, read: async () => {}, advance: async () => {}, replace: async () => {} };
  const tools = new Map(createPlaybookTools({ library, runs }).map(tool => [tool.name, tool.execute]));
  const ownerCall = Object.freeze({ sessionID: OWNER });
  const foreignCall = Object.freeze({ sessionID: FOREIGN });
  const archivedCall = Object.freeze({ sessionID: ARCHIVED });
  const rows = () => db.prepare('SELECT count(*) n FROM crew_playbook_revisions').get().n;

  // The verified own session saves through the tool.
  const saved = await tools.get('session_link_playbook_save')(
    { kind: 'team', id: 'authors', expectedRevision: 0, definition: team() }, ownerCall);
  assert.equal(JSON.parse(saved.content).revision, 1);
  assert.equal(rows(), 1);

  // A foreign project is denied with no bytes written and no reroute to the
  // owner's stored revision.
  await assert.rejects(tools.get('session_link_playbook_save')(
    { kind: 'team', id: 'authors', expectedRevision: 0, definition: team() }, foreignCall), { code: 'PLAYBOOK_SCOPE_UNVERIFIED' });
  await assert.rejects(tools.get('session_link_playbook_read')({ kind: 'team', id: 'authors' }, foreignCall), { code: 'PLAYBOOK_SCOPE_UNVERIFIED' });
  await assert.rejects(tools.get('session_link_playbook_list')({ kind: 'team' }, foreignCall), { code: 'PLAYBOOK_SCOPE_UNVERIFIED' });
  await assert.rejects(tools.get('session_link_playbook_save')(
    { kind: 'team', id: 'authors', expectedRevision: 1, definition: team() }, archivedCall), { code: 'PLAYBOOK_SCOPE_UNVERIFIED' });
  assert.equal(rows(), 1);

  // A drifted host reply (the record answers for a different id) is denied too.
  const original = infos.get(OWNER);
  infos.set(OWNER, { ...original, id: 'ses_drifted_reply' });
  await assert.rejects(tools.get('session_link_playbook_save')(
    { kind: 'team', id: 'authors', expectedRevision: 1, definition: team() }, ownerCall), { code: 'PLAYBOOK_SCOPE_UNVERIFIED' });
  assert.equal(rows(), 1);

  // Restoring the exact record makes the same tool work again.
  infos.set(OWNER, original);
  const read = await tools.get('session_link_playbook_read')({ kind: 'team', id: 'authors' }, ownerCall);
  assert.equal(JSON.parse(read.content).revision, 1);
  const listed = await tools.get('session_link_playbook_list')({ kind: 'team' }, ownerCall);
  assert.equal(JSON.parse(listed.content).items.length, 1);
  assert.equal(rows(), 1);
});

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { qualifyFixtureToolCall, waitForFixtureTurn } from '../../scripts/opencrew-native-harness.mjs';
import { TMP_ROOT } from '../helpers.js';

const input = { name: 'synthetic', mission: 'fixture' };
const intended = { name: 'ocrew_qual_hire', id: 'expected_call', state: { status: 'completed', input } };
const maintenance = { name: 'ctx_reduce', id: 'ambient_call', state: { status: 'completed', input: { drop: '2' } } };

test('the known completed context action is recorded without hiding the exact commanded call', () => {
  const result = qualifyFixtureToolCall([maintenance, intended], intended.name, input);
  assert.equal(result.actual, intended);
  assert.deepEqual(result.ambient, [{ name: 'ctx_reduce', callID: maintenance.id, status: 'completed' }]);
});

test('context activity alone, duplicate or changed commands, and unrelated tools fail qualification', () => {
  for (const calls of [
    [maintenance],
    [maintenance, intended, intended],
    [maintenance, { ...intended, state: { ...intended.state, input: { ...input, name: 'different' } } }],
    [intended, { name: 'ocrew_qual_assign', id: 'different_call', state: { status: 'completed', input: {} } }],
    [intended, { ...maintenance, state: { ...maintenance.state, status: 'error' } }],
  ]) assert.throws(() => qualifyFixtureToolCall(calls, intended.name, input), assert.AssertionError);
});

test('a late terminal tool step and later idle get separate bounded waits for the exact promoted prompt', async () => {
  const tool = intended.name, text = 'specific synthetic prompt';
  const prompt = { type: 'user', id: 'msg_owned_prompt', text };
  const firstIdle = { type: 'idle', id: 'msg_first_idle' };
  const finished = { type: 'assistant', id: 'msg_after_submit', content: [{ ...intended, type: 'tool' }] };
  let rows = [], now = 0;
  const trace = [
    { at: 160, rows: [prompt, { type: 'idle', id: 'msg_prior_idle' }] },
    { at: 45_319, rows: [{ type: 'assistant', id: 'msg_worker_started', content: [] }, prompt] },
    { at: 110_153, rows: [finished, prompt] },
    { at: 111_492, rows: [{ type: 'assistant', id: 'msg_other_turn', content: [{ ...maintenance, type: 'tool' }] }, firstIdle, finished, prompt] },
  ];
  const budgets = [], progress = [];
  const wait = async (read, label, budget) => {
    budgets.push({ label, budget });
    const end = now + budget;
    const first = read();
    if (first) return first;
    while (trace.length && trace[0].at <= end) {
      const event = trace.shift(); now = event.at; rows = event.rows;
      const result = read();
      if (result) return result;
    }
    throw new Error(`Simulated timeout: ${label}`);
  };
  const result = await waitForFixtureTurn({ readRows: () => rows, text, tool, wait,
    onProgress: (phase, id) => progress.push([phase, id]) });
  assert.equal(now, 111_492);
  assert.equal(result.prompt, prompt.id);
  assert.deepEqual(qualifyFixtureToolCall(result.newer.flatMap(row => row.content ?? []), tool, input).ambient, []);
  assert.deepEqual(progress, [['prompt_promoted', prompt.id], ['terminal_call_observed', prompt.id]]);
  assert.deepEqual(budgets.map(x => x.budget), [90_000, 150_000, 90_000]);
});

test('a terminal tool alone is not a passing receipt when its correlated turn never idles', async () => {
  const prompt = { type: 'user', id: 'msg_synthetic_abort', text: 'exact command' };
  const rows = [{ type: 'assistant', content: [{ ...intended, type: 'tool' }] }, prompt];
  const wait = async (check, label) => {
    const value = check();
    if (value) return value;
    throw new Error(`Simulated timeout: ${label}`);
  };
  await assert.rejects(waitForFixtureTurn({ readRows: () => rows, text: prompt.text, tool: intended.name, wait }), /first idle after the correlated call/);
});

test('an interrupted verifier leaves its progress and ownership, not a final receipt', async t => {
  const base = TMP_ROOT;
  const scratch = mkdtempSync(join(base, 'crew-native-journal-'));
  t.after(() => rmSync(scratch, { recursive: true, maxRetries: 10 }));
  const isolatedLocal = join(scratch, 'Local');
  const gate = join(isolatedLocal, 'Temp', 'opencode', 'sl-manager-0000000000');
  mkdirSync(gate, { recursive: true });
  const harness = new URL('../../scripts/opencrew-native-harness.mjs', import.meta.url).href;
  const script = `
    import { nativeFixture } from ${JSON.stringify(harness)};
    const f = nativeFixture(process.argv[1], 'unused-without-setup');
    f.receipts.manifestSha256 = '0'.repeat(64);
    f.receipts.checks = [];
    f.checkpoint('setup');
    f.receipts.sessions.push('ses_synthetic_fixture');
    f.checkpoint('fixture_session_tracked');
    f.receipts.checks.push('one check observed');
    f.checkpoint('check_passed');
    process.stdout.write('checkpointed\\n');
    process.stdin.resume();
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, gate], {
    env: { ...process.env, LOCALAPPDATA: isolatedLocal },
    timeout: 10_000,
  });
  let stdout = '', stderr = '', requestedStop = false;
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdout.setEncoding('utf8').on('data', chunk => {
    stdout += chunk;
    if (!requestedStop && stdout === 'checkpointed\n') requestedStop = child.kill('SIGTERM');
  });
  const [status, signal] = await once(child, 'close');
  assert(requestedStop && (signal === 'SIGTERM' || (process.platform === 'win32' && status !== 0)), stderr);
  const roots = readdirSync(gate);
  assert.equal(roots.length, 1);
  const root = join(gate, roots[0]);
  const files = readdirSync(root);
  assert(!files.some(name => /^native-\w+\.json$/.test(name)), 'no final receipt was produced');
  const journal = files.filter(name => /^native-\w+\.progress\.jsonl$/.test(name));
  assert.equal(journal.length, 1);
  const rows = readFileSync(join(root, journal[0]), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.phase), ['setup', 'fixture_session_tracked', 'check_passed']);
  assert.deepEqual(rows.map(row => row.sessions), [[], ['ses_synthetic_fixture'], ['ses_synthetic_fixture']]);
  assert.deepEqual(rows.map(row => row.checks), [[], [], ['one check observed']]);
  assert(rows.every(row => row.root === root && row.complete !== true && row.version === 1));
});

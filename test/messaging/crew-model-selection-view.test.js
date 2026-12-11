import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { makeWorkerModelView } from '../../src/messaging/worker-model.js';
import { projectDesktopDiagnostic } from '../../scripts/session-crew-native-harness.mjs';

const a = resolve('synthetic-project-A');
const b = resolve('synthetic-project-B');
const worker = (directory, agent = 'general') => ({ location: { directory }, agent });
const secret = () => assert.fail('display code must never touch any provider secret or body');
const ref = (id, variant) => ({ providerID: 'synthetic', id, variant, get settings() { return secret(); }, get body() { return secret(); } });

test('a session pin takes precedence without looking up any settings or agent defaults', async () => {
  const read = makeWorkerModelView(() => assert.fail('do not consult the host for a pin'));
  assert.deepEqual(await read({ ...worker(a), model: ref('pinned-model', 'high') }), {
    pinned: true, providerID: 'synthetic', id: 'pinned-model', effort: 'high', source: 'session',
  });
  assert.equal((await read({ ...worker(a), model: ref('no-variant', undefined) })).effort, 'default');
});

test('same agent name in two locations resolves separately; identical lookups share only request-local cache', async () => {
  const calls = [];
  const read = makeWorkerModelView(async directory => ({ agent: { async get({ agentID }) {
    calls.push([directory, agentID]);
    return { location: { directory }, data: { id: agentID, model: ref(directory === a ? 'model-A' : 'model-B', 'max') } };
  } } }));
  const [first, second, third] = await Promise.all([read(worker(a)), read(worker(b)), read(worker(a))]);
  assert.deepEqual(first, { pinned: false, providerID: 'synthetic', id: 'model-A', effort: 'max', source: 'agent' });
  assert.equal(second.id, 'model-B');
  assert.deepEqual(first, third);
  assert.deepEqual(calls, [[a, 'general'], [b, 'general']]);
});

test('verified agent without an override gets the same location project default, with no inferred effort from body', async () => {
  let requests = 0;
  const read = makeWorkerModelView(async directory => ({
    agent: { get: async ({ agentID }) => ({ location: { directory }, data: { id: agentID } }) },
    model: { default: async () => { ++requests; return { location: { directory }, data: ref('configured-project-model', undefined) }; } },
  }));
  for (const agent of ['general', 'explore']) assert.deepEqual(await read(worker(a, agent)), {
    pinned: false, providerID: 'synthetic', id: 'configured-project-model', effort: 'default', source: 'project',
  });
  assert.equal(requests, 1);
});

test('unavailable, malformed, wrong-agent and wrong-location reads do not guess or fall back to a different provider', async () => {
  for (const get of [
    async () => { throw new Error('never echo SDK errors into the panel'); },
    async () => ({ location: { directory: b }, get data() { throw new Error('do not read wrong scope'); } }),
    async () => ({ location: { directory: a }, data: { id: 'wrong-agent', model: ref('wrong', 'max') } }),
    async () => ({ location: { directory: a }, data: { id: 'general', model: { providerID: 'prov' } } }),
  ]) {
    const read = makeWorkerModelView(async () => ({ agent: { get }, model: { default: () => assert.fail('not a verified fallback') } }));
    assert.deepEqual(await read(worker(a)), { pinned: false, providerID: null, id: null, effort: null, source: 'unknown' });
  }
});

test('model and agent diagnostic routes pre-project allowlisted metadata before any output or logging', () => {
  const m = ref('sanitized-diagnostic-model', 'low');
  const projected = { id: 'sanitized-diagnostic-model', providerID: 'synthetic', variant: 'low' };
  assert.deepEqual(projectDesktopDiagnostic('/api/model/default?location[directory]=synthetic', m), projected);
  assert.deepEqual(projectDesktopDiagnostic('/api/model', [m]), [projected]);
  assert.deepEqual(projectDesktopDiagnostic('/api/agent/general', { id: 'general', model: m, get prompt() { return secret(); } }), {
    id: 'general', model: projected,
  });
});

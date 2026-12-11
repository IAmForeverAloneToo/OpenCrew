import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { changeManagedWorkerModel, describeWorkerModel, getWorkerModelScope, parseWorkerModel, registerWorkerModelScope, selectWorkerModel } from '../../src/messaging/worker-model.js';

const first = { providerID: 'first', id: 'first-model' };
const second = { providerID: 'second', id: 'family/second-model' };
const manager = 'ses_manager';
const directory = resolve('synthetic-worker-project');
const location = { directory };
const worker = { session_id: 'ses_worker', name: 'test-worker' };

function harness() {
  let info = { location, agent: 'test', time: {}, model: { ...first, variant: 'high' } };
  let owner = manager;
  const calls = [];
  const scope = {
    location,
    model: {
      async list() { calls.push('list'); return { location, data: [{ ...first, variants: [{ id: 'high' }] }, { ...second, variants: [{ id: 'low' }, { id: 'max' }] }] }; },
      async default() { calls.push('default'); return { location, data: second }; },
    },
    agent: { async get() { calls.push('agent'); return { location, data: { id: 'test', model: first } }; } },
  };
  const scopes = new Map();
  registerWorkerModelScope(scopes, scope);
  const getScope = dir => getWorkerModelScope(scopes, scope, dir);
  const session = {
    async get({ sessionID }) { assert.equal(sessionID, worker.session_id); calls.push('get'); return structuredClone(info); },
    async switchModel({ sessionID, model }) { assert.equal(sessionID, worker.session_id); calls.push('switch'); info = { ...info, model }; },
  };
  const changing = new Set();
  const params = { manager, getScope, changing, session, findWorker: (key, caller) => caller === owner && [worker.session_id, worker.name].includes(key) ? worker : undefined };
  return { scope, scopes, calls, session, changing, getScope, params, patch: change => { info = { ...info, ...change }; }, retire: () => { owner = null; },
    get info() { return info; },
    change: (spec, overrides) => changeManagedWorkerModel({ ...params, input: { worker: worker.name, ...spec }, ...overrides }),
    select: spec => selectWorkerModel({ selection: parseWorkerModel(spec), target: info, getScope }),
  };
}

test('qualified model plus suffix, nested model IDs, aliases, and an unqualified ID', () => {
  assert.deepEqual(parseWorkerModel({model:'second/family/second-model#max',effort:'max',variant:'max'}), {ref:second,variant:'max'});
  assert.deepEqual(parseWorkerModel({model:'SomeModel',effort:'default'}), {ref:{id:'SomeModel'},variant:'default'});
  assert.equal(parseWorkerModel({variant:'low'}).variant,'low');
});

test('bare model IDs resolve in the target catalogue only when unambiguous', async () => {
  const h = harness();
  assert.deepEqual(await h.select({ model: 'first-model#high' }), { ...first, variant: 'high' });
  await assert.rejects(h.select({ model: 'missing' }), /not available/);
  h.scope.model.list = async () => ({ location, data: [first, { ...first, providerID: 'another-provider' }] });
  await assert.rejects(h.select({ model: 'first-model' }), /ambiguous/);
  assert.deepEqual(await h.select({ model: 'another-provider/first-model' }), { ...first, providerID: 'another-provider', variant: 'default' });
});

test('reject invalid or conflicting selectors instead of silently dropping effort', () => {
  for (const model of [null, 1, '', '/id', 'first/', 'first//id', 'first/id#', '#low', 'first/id#low#high', 'first/id with space', 'first/i\u0000d']) {
    assert.throws(() => parseWorkerModel({model}), /[Ii]nvalid|[Uu]se model/);
  }
  assert.throws(() => parseWorkerModel({model:'first/id#high',effort:'low'}),/Conflicting/);
  assert.throws(() => parseWorkerModel({effort:'high',variant:'max'}),/Conflicting/);
  assert.throws(() => parseWorkerModel({effort: null}),/Invalid reasoning effort/);
});

test('an omitted model and effort leave the hire unpinned without looking up the catalogue', async () => {
  const h = harness();
  assert.equal(await h.select({}),undefined);
  assert.deepEqual(h.calls,[]);
  assert.match(describeWorkerModel(undefined), /unpinned/);
});

test('unavailable model, invalid variant, and wrong-location replies are rejected', async () => {
  const h = harness();
  await assert.rejects(h.select({model:'third/unknown#low'}),/not available/);
  await assert.rejects(h.select({model:'first/first-model#max'}),/Valid: default, high/);
  h.scope.model.list = async () => ({location:{directory:resolve('other-project')},data:[first]});
  await assert.rejects(h.select({model:'first/first-model'}),/verify the target project/);
});

test('effort-only uses the effective agent default, then the project default', async () => {
  const h = harness(); h.patch({model:undefined});
  assert.deepEqual(await h.select({effort:'high'}),{...first,variant:'high'});
  h.scope.agent.get = async () => ({location,data:{id:'test'}});
  assert.deepEqual(await h.select({effort:'max'}),{...second,variant:'max'});
});

test('pinned effort-only, model-only resets effort, and model plus effort selects both', async () => {
  const h = harness();
  const a=await h.change({effort:'default'});
  assert.deepEqual(a.model,{...first,variant:'default'});
  assert.equal(a.changed,true);
  assert.equal((await h.change({variant:'default'})).changed,false);
  assert.deepEqual((await h.change({model:'second/family/second-model#max'})).model,{...second,variant:'max'});
  assert.deepEqual((await h.change({model:'first/first-model'})).model,{...first,variant:'default'});
  assert.equal(h.calls.filter(c=>c==='switch').length,3);
});

test('only the recorded manager can change an active worker; no forged identity controls', async () => {
  const h = harness();
  await assert.rejects(h.change({effort:'default'},{manager:'ses_outsider'}),/No active worker/);
  await assert.rejects(h.change({effort:'default',manager}),/Use only/);
  await assert.rejects(h.change({}),/Supply a model/);
  h.patch({time:{archived:123}});
  await assert.rejects(h.change({effort:'default'}),/archived/);
  assert.deepEqual(h.calls,['get']);
});

test('recheck scope and active manager after resolving, before write', async () => {
  const h = harness();
  await assert.rejects(h.change({effort:'default'},{getScope: async () => { h.patch({model:{...second,variant:'max'}}); return h.scope; }}),/changed during validation/);
  await assert.rejects(h.change({effort:'default'},{getScope: async () => { h.retire(); return h.scope; }}),/no longer manages/);
  assert(!h.calls.includes('switch'));
});

test('concurrent changes cannot silently clobber each other; a missed read-back is not success', async () => {
  const h = harness();
  let release;
  const firstChange=h.change({effort:'default'},{getScope: () => new Promise(r=>{ release=r; })});
  await assert.rejects(h.change({model:'second/family/second-model'}),/already in progress/);
  release(h.scope); await firstChange;
  h.session.switchModel = async () => {};
  await assert.rejects(h.change({effort:'high'}),/did not confirm/);
  assert.equal(h.changing.size,0);
});

test('boot the requested scope and an old disposer cannot evict its replacement', async () => {
  const h = harness();
  const other = { location:{directory:resolve('synthetic-remote-project')},model:{list(){}} };
  const pending = { agent:{list:async input=>{ assert.deepEqual(input,{location:other.location}); registerWorkerModelScope(h.scopes,other); }} };
  assert.equal(await getWorkerModelScope(h.scopes,pending,other.location.directory),other);
  const oldRelease=registerWorkerModelScope(h.scopes,other);
  const replacement={...other};
  const release=registerWorkerModelScope(h.scopes,replacement);
  oldRelease();
  assert.equal(await getWorkerModelScope(h.scopes,pending,other.location.directory),replacement);
  release();
  await assert.rejects(getWorkerModelScope(h.scopes,{},other.location.directory),/catalogue is unavailable/);
});

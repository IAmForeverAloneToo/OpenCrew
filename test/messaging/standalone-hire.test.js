import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createStandaloneWorker } from '../../src/messaging/standalone-hire.js';
import { planWorkerPlacement, workerPermissionRules } from '../../src/messaging/worker-placement.js';
import { TMP_ROOT } from '../helpers.js';

function harness(t, overrides = {}) {
  const root = mkdtempSync(join(TMP_ROOT, 'standalone-hire-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }));
  const a = join(root, 'a'), b = join(root, 'b'), output = join(a, 'output');
  mkdirSync(output, { recursive: true }); mkdirSync(b);
  const make = (id, directory) => ({ id, projectID: directory === a ? 'a' : 'b', location: { directory } });
  const caller = make('ses_caller', a), managerB = make('ses_managerB', b);
  const model = { id: 'sample', providerID: 'synthetic', variant: 'high' };
  const requests = []; let state;
  const host = {
    async create(input) {
      requests.push(['create', input]);
      state = { ...make('ses_worker', a), agent: input.agent, model: input.model, permissions: input.permissions, ...overrides.created };
      return structuredClone(state);
    },
    async move({ sessionID, directory }) {
      requests.push(['move', sessionID, directory]);
      if (overrides.moveError) throw new Error('SYNTHETIC move failure');
      const move = () => { state = { ...state, ...make(sessionID, directory), ...overrides.moved }; };
      if (overrides.asyncMove) setTimeout(move, 5); else move();
    },
    async get({ sessionID }) { requests.push(['get', sessionID]); return structuredClone({ ...state, ...overrides.observed }); },
    async update(input) {
      requests.push(['update', input]);
      if (overrides.archiveError) throw new Error('SYNTHETIC archive failure');
      state.time = { archived: Date.now() };
    },
    async remove() { assert.fail('Must never delete the native session'); },
  };
  const options = {
    caller, manager: caller, title: 'worker: synthetic', agent: 'general', model,
    record: id => { requests.push(['record', id]); return overrides.record ?? true; },
  };
  return { root, a, b, output, host, caller, managerB, options, requests, run: extra => createStandaloneWorker(host, { ...options, ...extra }) };
}

test('hire creates a root and keeps the output hint out of the host placement APIs', async t => {
  const h = harness(t);
  const result = await h.run({ directory: h.output });
  assert.deepEqual(h.requests.map(x => x[0]), ['create','get','record']);
  assert.deepEqual(h.requests[0][1], { title: h.options.title, agent: h.options.agent, model: h.options.model });
  assert.deepEqual(result.placement, { projectID: 'a', directory: h.a, outputDirectory: h.output });
});

test('designated manager determines project and working directory across projects', async t => {
  const h = harness(t);
  assert.deepEqual((await h.run({ manager: h.managerB })).placement, { projectID:'b', directory:h.b });
  assert.deepEqual(h.requests.map(x => x[0]), ['create','move','get','record']);
  assert.deepEqual(h.requests[1], ['move','ses_worker',h.b]);
});

test('a queued native move must become visible before accepting the hire', async t => {
  const h = harness(t,{asyncMove:true});
  await h.run({manager:h.managerB});
  assert.deepEqual(h.requests.map(x=>x[0]),['create','move','get','get','record']);
});

test('reject relative, missing, sibling, and malformed output paths before a session is created', async t => {
  const h = harness(t);
  for (const directory of ['output', join(h.a,'missing'), h.b, h.a+'\n', null]) {
    await assert.rejects(h.run({ directory }), /output folder/i);
  }
  assert.deepEqual(h.requests, []);
});

test('reject a junction pointing outside the manager directory', async t => {
  const h = harness(t);
  const link = join(h.a,'junction');
  symlinkSync(h.b,link,'junction');
  await assert.rejects(h.run({ directory:link }), /inside the manager/);
  assert.deepEqual(h.requests, []);
});

test('check manager has a resolvable native project before creating anything', async t => {
  const h = harness(t);
  assert.throws(() => planWorkerPlacement({...h.caller,projectID:undefined}), /identify.*project/);
  await assert.rejects(h.run({manager:{...h.caller,location:{directory:join(h.a,'gone')}}}), /manager.*working directory/);
  assert.deepEqual(h.requests, []);
});

test('copy explicit ask and deny restrictions without copying allow or softening deny', async t => {
  const h = harness(t);
  const ask={action:'shell',resource:'test',effect:'ask'},deny={action:'shell',resource:'*',effect:'deny'};
  h.caller.permissions=[deny]; h.managerB.permissions=[ask,deny,{ ...ask,effect:'allow' }];
  await h.run({ manager:h.managerB });
  assert.deepEqual(h.requests[0][1].permissions,[ask,deny]);
  assert.throws(() => workerPermissionRules({permissions:[{...deny,action:null}]}),/permission rules/);
});

for (const [description,overrides,error,extra] of [
  ['linked child', { observed:{parentID:'ses_parent'} }, /independent root/],
  ['wrong project', { observed:{projectID:'unexpected'} }, /project and location/],
  ['different agent', { observed:{agent:'other'} }, /requested worker agent or model/],
  ['lost variant', { observed:{model:{id:'sample',providerID:'synthetic'}} }, /requested worker agent or model/],
  ['move fails', { moveError:true }, /move failure/, true],
  ['concurrent duplicate', { record:false }, /already took/],
]) {
  test(`${description}: fail without mission, archive but never delete the blank session`, async t => {
    const h = harness(t,overrides);
    await assert.rejects(h.run(extra?{manager:h.managerB}:{}),e=>error.test(e.message)&&/was archived; no mission was sent/.test(e.message));
    assert.deepEqual(h.requests.at(-2),['update',{ sessionID:'ses_worker', archived:true }]);
    assert.equal(h.requests.some(x=>x[0]==='record'),overrides.record===false);
  });
}

test('failed archive is not falsely reported as rollback', async t => {
  const h = harness(t,{observed:{parentID:'ses_wrong'},archiveError:true});
  await assert.rejects(h.run(),/could not be confirmed archived; no mission was sent/);
});

test('missing restrictive session permission is caught before accepting the hire', async t => {
  const h = harness(t,{observed:{permissions:[]}});
  h.caller.permissions=[{action:'shell',resource:'*',effect:'deny'}];
  await assert.rejects(h.run(),/did not retain.*restrictions/);
  assert(!h.requests.some(x=>x[0]==='record'));
});

test('a host-appended allow cannot silently override an inherited deny', async t => {
  const deny={action:'shell',resource:'*',effect:'deny'};
  const h = harness(t,{observed:{permissions:[deny,{ ...deny,effect:'allow' }]}});
  h.caller.permissions=[deny];
  await assert.rejects(h.run(),/did not retain.*restrictions/);
  assert(!h.requests.some(x=>x[0]==='record'));
});

// Reuse before rehire (worker-reuse.js). A manager asked about the next part
// of the same case gives the work to the workers it already has, instead of
// hiring a fresh set and leaving the old ones idle in the session list.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHost, diligentWorker, recordingManager } from './e2e-host.js';

const MANAGER = 'ses_manager';
const ALPHA = { providerID: 'acme', id: 'alpha' };
const BETA = { providerID: 'acme', id: 'beta' };
const GAMMA = { providerID: 'other', id: 'gamma' };
const MODELS = ['acme/alpha', 'acme/beta', 'other/gamma'];

async function setup(t, { options = {}, panel = false, brain = () => diligentWorker() } = {}) {
  const host = await createHost(t, { label: 'reuse', panel, options });
  host.models = [ALPHA, BETA, GAMMA];
  host.defaultModel = ALPHA;
  host.addSession(MANAGER, { title: 'Manager', brain: recordingManager() });
  host.brainFor = brain;
  await host.start();
  return host;
}

const call = (host, name, input) => host.call(name, input, { sessionID: MANAGER });
const workerCount = host => host.row(`SELECT COUNT(*) n FROM workers WHERE manager=?`, MANAGER).n;
const idOf = content => /\((ses_worker\d+),/.exec(content)?.[1];
const midTurn = host => { host.session(MANAGER).info.time.busy = Date.now() + 60_000; };
const turnOver = host => { host.session(MANAGER).info.time.idle = Date.now() + 120_000; };

// Part A: the same question to three workers on three models, all submitted.
async function partA(host) {
  midTurn(host);
  const ids = [];
  for (const [i, model] of MODELS.entries()) {
    const content = await call(host, 'opencrew_hire', { name: `investigator-${i + 1}`, role: 'incident investigator', model, mission: 'You investigate incidents.', task: 'Case A part A: find the entry point.' });
    assert.match(content, /First task: Assignment asg_/, content);
    ids.push(idOf(content));
  }
  turnOver(host);
  await host.until(() => host.row(`SELECT COUNT(*) n FROM assignments WHERE status='submitted'`).n === 3, { what: 'three submissions' });
  await host.settle();
  return ids;
}

test('part B goes to the workers already hired: a hire on a free worker\'s model is refused and names it', async t => {
  const host = await setup(t);
  const ids = await partA(host);
  // The manager accepted part A, then the user asks about part B.
  for (const row of host.rows(`SELECT id, current_attempt_id FROM assignments`)) {
    await call(host, 'opencrew_assignment', { assignment_id: row.id, action: 'review', attempt_id: row.current_attempt_id, decision: 'accepted' });
  }
  midTurn(host);
  for (const [i, model] of MODELS.entries()) {
    const content = await call(host, 'opencrew_hire', { name: `part-b-${i + 1}`, model, mission: 'You investigate incidents.', task: 'Case A part B: find the persistence.' });
    assert.match(content, /^Not hired: you already have a free worker on /, content);
    assert(content.includes(`"investigator-${i + 1}" (${ids[i]}`), content);
    assert.match(content, /opencrew_assign/);
    assert.match(content, /fresh: true/);
    assert.doesNotMatch(content, /First task/);
  }
  assert.equal(workerCount(host), 3, 'no new worker sessions');
  assert.equal(host.row(`SELECT COUNT(*) n FROM assignments`).n, 3, 'no task was sent with a refused hire');

  // The manager does as told: the same question to each of them.
  for (const id of ids) {
    const content = await call(host, 'opencrew_assign', { worker: id, text: 'Case A part B: find the persistence.' });
    assert.match(content, /Assignment asg_\S+ attempt att_/, content);
  }
  turnOver(host);
  await host.until(() => host.row(`SELECT COUNT(*) n FROM assignments WHERE status='submitted'`).n === 3, { what: 'part B submissions' });
  for (const id of ids) assert.equal(host.inbox(id, 'task').length, 2, 'each worker got part A and part B');
  assert.equal(host.toolErrors.length, 0);
});

test('a worker whose report waits for review is free too; fresh: true hires anyway', async t => {
  const host = await setup(t);
  const ids = await partA(host);
  midTurn(host);
  const refused = await call(host, 'opencrew_hire', { name: 'second-look', model: 'acme/beta', mission: 'You review.' });
  assert(refused.includes(ids[1]), refused);
  const fresh = await call(host, 'opencrew_hire', { name: 'second-look', model: 'acme/beta', mission: 'You review.', fresh: true });
  assert(idOf(fresh), fresh);
  assert.equal(workerCount(host), 4);
  const bad = await call(host, 'opencrew_hire', { name: 'third-look', model: 'acme/beta', mission: 'You review.', fresh: 'yes' });
  assert.match(bad, /fresh must be true or false/);
});

test('a model or agent the crew lacks is hired; so is anything while the option is off', async t => {
  const host = await setup(t);
  await partA(host);
  midTurn(host);
  // Unpinned resolves to the project default, acme/alpha: that one is free.
  assert.match(await call(host, 'opencrew_hire', { name: 'default-model', mission: 'x' }), /^Not hired/);
  host.agentModels['opencrew-reviewer'] = BETA;
  const reviewer = await call(host, 'opencrew_hire', { name: 'reviewer', agent: 'opencrew-reviewer', mission: 'You review.' });
  assert(idOf(reviewer), `another agent is another kind of worker: ${reviewer}`);

  const off = await setup(t, { options: { reuseIdleWorkers: false } });
  await partA(off);
  midTurn(off);
  assert(idOf(await call(off, 'opencrew_hire', { name: 'again', model: 'acme/alpha', mission: 'x' })));
});

test('busy workers are not offered: unfinished work, a held mission, or a hire still starting', async t => {
  // Workers that never report keep their work open.
  const host = await setup(t, { brain: () => async () => {} });
  midTurn(host);
  const first = await call(host, 'opencrew_hire', { name: 'one', model: 'acme/alpha', mission: 'x', task: 'Part 1.' });
  assert(idOf(first), first);
  // Several hires on one model in one turn, for independent parts.
  const second = await call(host, 'opencrew_hire', { name: 'two', model: 'acme/alpha', mission: 'x', task: 'Part 2.' });
  assert(idOf(second), second);
  // A mission-only hire mid-turn holds its mission: that worker is not free.
  const held = await call(host, 'opencrew_hire', { name: 'three', model: 'acme/beta', mission: 'You will get parts later.' });
  assert.match(held, /held/);
  const fourth = await call(host, 'opencrew_hire', { name: 'four', model: 'acme/beta', mission: 'x' });
  assert(idOf(fourth), fourth);
  assert.equal(workerCount(host), 4);
  assert.equal(host.toolErrors.length, 0);
});

test('a hire from the panel is the person\'s choice and is not refused', async t => {
  const host = await setup(t, { panel: true });
  const ids = await partA(host);
  const reply = await host.panelCall('crewAct', { manager: MANAGER, requestID: `req_${process.pid}_reuse`, action: 'hire', name: 'panel-hire', text: 'You help.', model: 'acme/alpha' });
  assert.equal(reply.status, 'ok', JSON.stringify(reply));
  assert.equal(workerCount(host), ids.length + 1);
});

test('a session can turn reuse off for its own crew from the panel', async t => {
  const host = await setup(t, { panel: true });
  await partA(host);
  midTurn(host);
  assert.match(await call(host, 'opencrew_hire', { name: 'before', model: 'acme/alpha', mission: 'x' }), /^Not hired/);
  const reply = await host.panelCall('crewSettings', { manager: MANAGER, set: { reuseIdleWorkers: false } });
  assert.equal(reply.status, 'ok', JSON.stringify(reply));
  assert.equal(reply.effective.reuseIdleWorkers, false);
  assert(idOf(await call(host, 'opencrew_hire', { name: 'after', model: 'acme/alpha', mission: 'x' })), 'hired once this session turned reuse off');
});

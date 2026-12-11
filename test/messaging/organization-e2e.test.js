// End-to-end tests of goals, the work queue, schedules and budgets, driving
// the real plugin against the simulated OpenCode host.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ATTEMPT, createHost, diligentWorker, recordingManager } from './e2e-host.js';
import { parseEvery, periodKey, readOrganizationOptions } from '../../src/messaging/organization.js';

const MANAGER = 'ses_manager';

async function setup(t, { workerBrain = () => diligentWorker(), ...options } = {}) {
  const host = await createHost(t, { label: 'org', ...options });
  const received = [];
  host.addSession(MANAGER, { title: 'Manager', brain: recordingManager(received) });
  host.brainFor = workerBrain;
  await host.start();
  return { host, received };
}

async function hire(host, name) {
  const content = await host.call('opencrew_hire', { name, mission: `You are ${name}.` }, { sessionID: MANAGER });
  const id = /\((ses_worker\d+),/.exec(content)?.[1];
  assert(id, `hire failed: ${content}`);
  return id;
}

const call = (host, name, input, sessionID = MANAGER) => host.call(name, input, { sessionID });
const jobId = content => /\b(job_[0-9a-f]+)/.exec(content)?.[1];
const goalId = content => /\b(goal_[0-9a-f]+)/.exec(content)?.[1];
const job = (host, id) => host.row('SELECT * FROM org_queue WHERE id=?', id);
const notices = host => host.inbox(MANAGER, 'org_notice');

// A worker that takes tasks but never reports, so it stays busy.
function silentWorker(log = []) {
  return async (_ctx, messages) => {
    for (const m of messages) if (m.kind === 'task') log.push(ATTEMPT.exec(m.text)?.[1]);
  };
}

test('options and parsing helpers', () => {
  assert.equal(parseEvery('30m'), 30);
  assert.equal(parseEvery('2h'), 120);
  assert.equal(parseEvery('1d'), 1440);
  assert.equal(parseEvery('90'), 90);
  assert(Number.isNaN(parseEvery('soon')));
  assert.equal(periodKey(Date.UTC(2026, 11, 31, 23, 59), 'monthly'), '2026-12');
  assert.equal(periodKey(Date.UTC(2027, 0, 1), 'monthly'), '2027-01');
  assert.equal(periodKey(0, 'total'), 'total');
  const off = readOrganizationOptions({ organization: false });
  assert.deepEqual([off.goals, off.queue, off.budgets], [false, false, false]);
  const some = readOrganizationOptions({ organization: { budgets: false } });
  assert.deepEqual([some.goals, some.queue, some.budgets], [true, true, false]);
});

test('organization: false registers none of the tools', async t => {
  const { host } = await setup(t, { options: { organization: false } });
  await assert.rejects(call(host, 'opencrew_queue', { action: 'list' }), /no tool|not registered|unknown/i);
});

test('queued tasks go to free workers one at a time, in priority order, and count toward their goal', async t => {
  const { host } = await setup(t);
  const a = await hire(host, 'alpha');
  const goal = goalId(await call(host, 'opencrew_goal', { action: 'create', title: 'Ship v1', brief: 'Everything for the first release.' }));
  assert(goal);
  const sub = goalId(await call(host, 'opencrew_goal', { action: 'create', title: 'Docs', parent_goal: goal }));
  const low = jobId(await call(host, 'opencrew_queue', { action: 'add', text: 'Low priority chore', priority: -5 }));
  const high = jobId(await call(host, 'opencrew_queue', { action: 'add', text: 'Write the README', goal: sub, priority: 10 }));
  await host.until(() => job(host, low)?.status === 'dispatched' && job(host, high)?.status === 'dispatched', { what: 'both tasks dispatched' });
  // Higher priority went first, and the worker got them one after the other.
  assert(job(host, high).assignment_id);
  const first = host.row('SELECT created_at FROM assignments WHERE id=?', job(host, high).assignment_id).created_at;
  const second = host.row('SELECT created_at FROM assignments WHERE id=?', job(host, low).assignment_id).created_at;
  assert(first <= second);
  assert.equal(job(host, high).worker_session, a);
  const tasks = host.inbox(a, 'task');
  assert.equal(tasks.length, 2);
  assert.match(tasks[0].text, /Write the README/);
  assert.match(tasks[0].text, /Goal: Docs/);
  await host.until(() => host.row(`SELECT COUNT(*) n FROM assignments WHERE status='submitted'`).n === 2, { what: 'both submitted' });
  // Progress is counted from the linked assignment.
  await call(host, 'opencrew_assignment', { assignment_id: job(host, high).assignment_id, action: 'review', attempt_id: job(host, high).attempt_id, decision: 'accepted' });
  const tree = await call(host, 'opencrew_goal', { action: 'list' });
  // The parent counts its sub-goal's work too.
  assert.match(tree, new RegExp(`- ${goal} \\[active\\] Ship v1: 1/1 done`));
  assert.match(await call(host, 'opencrew_goal', { action: 'read', goal_id: goal }), /Progress: 1\/1 done/);
  assert.match(tree, new RegExp(`  - ${sub} \\[active\\] Docs: 1/1 done`));
  const read = await call(host, 'opencrew_goal', { action: 'read', goal_id: sub });
  assert.match(read, /Progress: 1\/1 done/);
  // The worker can read its goal for context, but not change it.
  assert.match(await call(host, 'opencrew_goal', { action: 'read', goal_id: sub }, a), /Docs/);
  assert.match(await call(host, 'opencrew_goal', { action: 'update', goal_id: sub, status: 'done' }, a), /only its owner/);
  assert.match(await call(host, 'opencrew_goal', { action: 'update', goal_id: sub, status: 'done' }), /is done/);
});

test('a busy worker gets nothing new; the next task waits for it to finish', async t => {
  const log = [];
  const { host } = await setup(t, { workerBrain: () => silentWorker(log) });
  const w = await hire(host, 'slow');
  await call(host, 'opencrew_assign', { worker: 'slow', text: 'Manual task' });
  const queued = jobId(await call(host, 'opencrew_queue', { action: 'add', text: 'Queued task' }));
  await host.settle();
  await new Promise(r => setTimeout(r, 150));
  assert.equal(job(host, queued).status, 'queued');
  assert.equal(host.inbox(w, 'task').length, 1);
  // Finishing the manual task frees the worker.
  await host.call('opencrew_report', { attempt_id: log[0], state: 'submitted', text: 'done' }, { sessionID: w });
  await host.until(() => job(host, queued).status === 'dispatched', { what: 'queued task dispatched' });
  assert.equal(host.inbox(w, 'task').length, 2);
  assert.match(await call(host, 'opencrew_queue', { action: 'list', all: true }), /dispatched/);
});

test('pausing the queue holds tasks; cancel removes one; a goal marked done cancels its queued work', async t => {
  const { host } = await setup(t, { workerBrain: () => silentWorker() });
  await hire(host, 'w1');
  assert.match(await call(host, 'opencrew_queue', { action: 'pause' }), /paused/);
  const one = jobId(await call(host, 'opencrew_queue', { action: 'add', text: 'one' }));
  const goal = goalId(await call(host, 'opencrew_goal', { action: 'create', title: 'G' }));
  const two = jobId(await call(host, 'opencrew_queue', { action: 'add', text: 'two', goal }));
  await new Promise(r => setTimeout(r, 150));
  assert.equal(job(host, one).status, 'queued');
  assert.match(await call(host, 'opencrew_queue', { action: 'list' }), /PAUSED/);
  assert.match(await call(host, 'opencrew_queue', { action: 'cancel', id: one }), /Cancelled/);
  assert.match(await call(host, 'opencrew_goal', { action: 'update', goal_id: goal, status: 'dropped' }), /1 queued task/);
  assert.equal(job(host, two).status, 'cancelled');
  const three = jobId(await call(host, 'opencrew_queue', { action: 'add', text: 'three' }));
  await call(host, 'opencrew_queue', { action: 'resume' });
  await host.until(() => job(host, three).status === 'dispatched', { what: 'dispatch after resume' });
});

test('a task for a named worker waits for that worker, and fails with one notice if it is retired', async t => {
  const { host } = await setup(t, { workerBrain: () => silentWorker() });
  await hire(host, 'busy');
  const other = await hire(host, 'other');
  await call(host, 'opencrew_assign', { worker: 'busy', text: 'keep busy' });
  const named = jobId(await call(host, 'opencrew_queue', { action: 'add', text: 'only for busy', worker: 'busy' }));
  await new Promise(r => setTimeout(r, 150));
  assert.equal(job(host, named).status, 'queued');
  assert.equal(host.inbox(other, 'task').length, 0);
  await call(host, 'opencrew_fire', { worker: 'busy' });
  await host.until(() => job(host, named).status === 'failed', { what: 'orphan failed' });
  await host.until(() => notices(host).length === 1, { what: 'one notice' });
  assert.match(notices(host)[0].text, /QUEUE TASK FAILED/);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(notices(host).length, 1);
  // A schedule for a retired worker is paused instead of failing every run.
  const keep = await hire(host, 'keep');
  await call(host, 'opencrew_assign', { worker: 'keep', text: 'busy too' });
  const sch = /\b(sch_[0-9a-f]+)/.exec(await call(host, 'opencrew_queue', { action: 'add', text: 'hourly', every: '1h', worker: 'keep' }))[1];
  await call(host, 'opencrew_fire', { worker: 'keep' });
  host.mailbox.prepare('UPDATE org_schedules SET next_run_at=? WHERE id=?').run(Date.now() - 1, sch);
  await host.until(() => host.row('SELECT status FROM org_schedules WHERE id=?', sch).status === 'paused', { what: 'schedule paused' });
  assert.match(notices(host).at(-1).text, /was paused/);
  assert(keep);
});

test('a schedule queues a task each interval and skips a run while the last one is open', async t => {
  const log = [];
  const { host } = await setup(t, { workerBrain: () => silentWorker(log) });
  const w = await hire(host, 'cron');
  const content = await call(host, 'opencrew_queue', { action: 'add', text: 'Check CI', every: '1h' });
  const sch = /\b(sch_[0-9a-f]+)/.exec(content)?.[1];
  assert(sch, content);
  assert.match(await call(host, 'opencrew_queue', { action: 'add', text: 'x', every: '1m' }), /from 5 minutes/);
  const due = () => host.mailbox.prepare('UPDATE org_schedules SET next_run_at=? WHERE id=?').run(Date.now() - 1, sch);
  due();
  await host.until(() => host.inbox(w, 'task').length === 1, { what: 'first scheduled run' });
  due();
  await host.until(() => host.row('SELECT skipped FROM org_schedules WHERE id=?', sch).skipped === 1, { what: 'skip' });
  assert.equal(host.inbox(w, 'task').length, 1);
  await host.call('opencrew_report', { attempt_id: log[0], state: 'submitted', text: 'green' }, { sessionID: w });
  due();
  await host.until(() => host.inbox(w, 'task').length === 2, { what: 'second scheduled run' });
  assert.match(await call(host, 'opencrew_queue', { action: 'pause', id: sch }), /paused/);
  assert.match(await call(host, 'opencrew_queue', { action: 'list' }), /schedule paused, every 1h/);
  assert.match(await call(host, 'opencrew_queue', { action: 'cancel', id: sch }), /removed/);
});

test('budgets: one warning at 80%, one notice at 100%, then no new work until the limit is raised', async t => {
  const { host } = await setup(t, { workerBrain: () => silentWorker(), options: { budgetCheckMs: 20 } });
  const w = await hire(host, 'spender');
  host.session(w).info.cost = 0.5;
  assert.match(await call(host, 'opencrew_budget', { action: 'set', limit_usd: 1, period: 'total' }), /\$1\.00 in total for each worker/);
  assert.match(await call(host, 'opencrew_budget', { action: 'status' }), /spender: \$0\.50 of \$1\.00 total/);
  host.session(w).info.cost = 0.85;
  await host.until(() => notices(host).length === 1, { what: 'warning' });
  assert.match(notices(host)[0].text, /BUDGET WARNING/);
  host.session(w).info.cost = 1.2;
  await host.until(() => notices(host).length === 2, { what: 'limit notice' });
  assert.match(notices(host)[1].text, /BUDGET REACHED: Worker spender/);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(notices(host).length, 2, 'each level is announced once');
  // No new work: manual assign is refused and queued work is held.
  assert.match(await call(host, 'opencrew_assign', { worker: 'spender', text: 'more' }), /used \$1\.20 of its \$1\.00 budget; no assignment was created/);
  const held = jobId(await call(host, 'opencrew_queue', { action: 'add', text: 'held' }));
  await new Promise(r => setTimeout(r, 150));
  assert.equal(job(host, held).status, 'queued');
  assert.match(await call(host, 'opencrew_budget', { action: 'status' }), /STOPPED/);
  // Raising the limit releases the held task.
  await call(host, 'opencrew_budget', { action: 'set', limit_usd: 5, period: 'total' });
  await host.until(() => job(host, held).status === 'dispatched', { what: 'held task released' });
});

test('a crew budget stops hiring and a worker budget overrides the per-worker default', async t => {
  const { host } = await setup(t, { workerBrain: () => silentWorker(), options: { budgetCheckMs: 20 } });
  const a = await hire(host, 'a');
  const b = await hire(host, 'b');
  host.session(a).info.cost = 2;
  host.session(b).info.cost = 2;
  await call(host, 'opencrew_budget', { action: 'set', limit_usd: 1, period: 'total' });
  await call(host, 'opencrew_budget', { action: 'set', scope: 'worker', worker: 'b', limit_usd: 10, period: 'total' });
  assert.match(await call(host, 'opencrew_assign', { worker: 'a', text: 'x' }), /no assignment was created/);
  assert.match(await call(host, 'opencrew_assign', { worker: 'b', text: 'x' }), /Assignment asg_/);
  await call(host, 'opencrew_budget', { action: 'set', scope: 'crew', limit_usd: 3, period: 'total' });
  assert.match(await call(host, 'opencrew_hire', { name: 'c', mission: 'hi' }), /the crew has used \$4\.00 of its \$3\.00 budget; no worker was hired/);
  assert.match(await call(host, 'opencrew_budget', { action: 'remove', scope: 'crew' }), /removed/);
  assert(await hire(host, 'c'));
});

test('monthly budgets count only spend since the month started', async t => {
  const { host } = await setup(t, { workerBrain: () => silentWorker(), options: { budgetCheckMs: 20 } });
  const w = await hire(host, 'm');
  host.session(w).info.cost = 7;
  await call(host, 'opencrew_budget', { action: 'set', limit_usd: 5 });
  // Pretend the 7 dollars were spent last month.
  const db = host.mailbox;
  db.prepare(`UPDATE org_cost_seen SET period='1999-01'`).run();
  db.prepare(`DELETE FROM org_cost_baselines`).run();
  db.prepare(`DELETE FROM org_budget_notices`).run();
  host.session(w).info.cost = 8;
  assert.match(await call(host, 'opencrew_budget', { action: 'status' }), /m: \$1\.00 of \$5\.00 monthly/);
  assert.match(await call(host, 'opencrew_assign', { worker: 'm', text: 'ok' }), /Assignment asg_/);
});

test('assign takes a goal and survives a restart without double dispatch', async t => {
  const { host } = await setup(t, { workerBrain: () => silentWorker() });
  const w = await hire(host, 'r');
  const goal = goalId(await call(host, 'opencrew_goal', { action: 'create', title: 'Restart safety' }));
  const out = await call(host, 'opencrew_assign', { worker: 'r', text: 'linked', goal });
  const asg = /Assignment (asg_\S+)/.exec(out)?.[1];
  assert.equal(host.row('SELECT goal_id FROM org_goal_links WHERE assignment_id=?', asg)?.goal_id, goal);
  // An empty goal, as models send for an unused optional field, means none.
  const plain = /Assignment (asg_\S+)/.exec(await call(host, 'opencrew_assign', { worker: 'r', text: 'no goal', goal: '' }))?.[1];
  assert(plain);
  assert.equal(host.row('SELECT goal_id FROM org_goal_links WHERE assignment_id=?', plain), undefined);
  // A label that is no goal ID (an incident name) still assigns the work, unlinked, and says so.
  const labelled = await call(host, 'opencrew_assign', { worker: 'r', text: 'labelled', goal: 'INC-2291' });
  const asgLabelled = /Assignment (asg_\S+)/.exec(labelled)?.[1];
  assert(asgLabelled, labelled);
  assert.match(labelled, /"INC-2291" is not one of your goal IDs, so this work counts toward no goal/);
  assert.equal(host.row('SELECT goal_id FROM org_goal_links WHERE assignment_id=?', asgLabelled), undefined);
  // A reservation left by a crash is finished with the same key, once.
  const id = jobId(await call(host, 'opencrew_queue', { action: 'add', text: 'after crash' }));
  await host.stopAll();
  host.mailbox.prepare(`UPDATE assignments SET status='accepted'`).run();
  host.mailbox.prepare(`UPDATE org_queue SET status='dispatching', worker_session=?, dispatch_text='after crash', updated_at=0 WHERE id=?`).run(w, id);
  await host.start();
  await host.until(() => job(host, id).status === 'dispatched', { what: 'recovered dispatch' });
  await host.settle();
  assert.equal(host.row(`SELECT COUNT(*) n FROM assignments WHERE text='after crash'`).n, 1);
});

test('a parent goal counts the work of its sub-goals at any depth, but not of dropped ones', async t => {
  const { host } = await setup(t);
  await hire(host, 'alpha');
  const root = goalId(await call(host, 'opencrew_goal', { action: 'create', title: 'Launch' }));
  const docs = goalId(await call(host, 'opencrew_goal', { action: 'create', title: 'Docs', parent_goal: root }));
  const api = goalId(await call(host, 'opencrew_goal', { action: 'create', title: 'API docs', parent_goal: docs }));
  const extra = goalId(await call(host, 'opencrew_goal', { action: 'create', title: 'Extras', parent_goal: root }));
  await call(host, 'opencrew_queue', { action: 'pause' });
  for (const [text, goal] of [['Own task', root], ['Docs task', docs], ['API task', api], ['Extra task', extra]]) {
    await call(host, 'opencrew_queue', { action: 'add', text, goal });
  }
  const progress = async () => Object.fromEntries((await call(host, 'opencrew_goal', { action: 'list' })).split('\n')
    .map(line => /\] (.+?): .*?(\d+) queued/.exec(line)).filter(Boolean).map(m => [m[1], Number(m[2])]));
  assert.deepEqual(await progress(), { Launch: 4, Docs: 2, 'API docs': 1, Extras: 1 });
  await call(host, 'opencrew_goal', { action: 'update', goal_id: extra, status: 'dropped' });
  assert.deepEqual(await progress(), { Launch: 3, Docs: 2, 'API docs': 1 });
  assert.match(await call(host, 'opencrew_goal', { action: 'list' }), new RegExp(`- ${root} \\[active\\] Launch: 0/3 done, 3 queued`));
});

test('firing reads the spend of the worker and its crew one last time, so a crew budget counts it', async t => {
  // A long check interval: only the fire itself can read the final spend.
  const { host } = await setup(t, { workerBrain: () => silentWorker(), options: { budgetCheckMs: 3_600_000 } });
  await call(host, 'opencrew_budget', { action: 'set', scope: 'crew', limit_usd: 10, period: 'total' });
  const lead = /\((ses_worker\d+),/.exec(await call(host, 'opencrew_hire', { name: 'lead', mission: 'You lead.', team_size: 1 }))?.[1];
  const sub = /\((ses_worker\d+),/.exec(await call(host, 'opencrew_hire', { name: 'sub', mission: 'You help.' }, lead))?.[1];
  assert(lead && sub);
  host.session(lead).info.cost = 1.25;
  host.session(sub).info.cost = 0.5;
  assert.match(await call(host, 'opencrew_fire', { worker: 'lead' }), /retired/);
  assert.equal(host.row('SELECT cost FROM org_cost_seen WHERE worker_session=?', lead)?.cost, 1.25);
  assert.equal(host.row('SELECT cost FROM org_cost_seen WHERE worker_session=?', sub)?.cost, 0.5);
  assert.match(await call(host, 'opencrew_budget', { action: 'status' }), /\$1\.75 of \$10\.00/);
});

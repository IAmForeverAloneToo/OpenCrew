// Server half of the live crew panel, end to end on the simulated OpenCode
// host: the crewOverview snapshot, the crewAct actions and the changed event.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHost, diligentWorker, recordingManager } from './e2e-host.js';
import { readActInput } from '../../src/messaging/crew-panel.js';
import { oneLineText, taskPhase, taskSummary } from '../../src/messaging/crew-overview.js';

const MANAGER = 'ses_manager01';
let request = 0;
const rid = () => `req_${process.pid}_${++request}_panel`;

async function panelHost(t, options = {}) {
  const host = await createHost(t, { label: 'panel', panel: true, ...options });
  host.addSession(MANAGER, { title: 'manager', brain: recordingManager() });
  host.brainFor = () => diligentWorker();
  await host.start();
  assert(host.rpc, 'the panel RPC is registered');
  return host;
}

const act = (host, input) => host.panelCall('crewAct', { manager: MANAGER, requestID: rid(), ...input });
const crew = async (host, extra = {}) => {
  const view = await host.panelCall('crewOverview', { manager: MANAGER, ...extra });
  assert.equal(view.status, 'ok', JSON.stringify(view));
  return view;
};

async function hire(host, name, text = `You are ${name}.`) {
  const reply = await act(host, { action: 'hire', name, role: `${name} role`, text });
  assert.equal(reply.status, 'ok', reply.message);
  const id = /\((ses_worker\d+)/.exec(reply.message)?.[1];
  assert(id, reply.message);
  return id;
}

test('hire, assign and review from the panel; the overview shows each step in plain fields', async (t) => {
  const host = await panelHost(t);
  const alpha = await hire(host, 'alpha');
  await host.settle();
  let view = await crew(host);
  assert.equal(view.actions, true);
  assert.deepEqual(view.counts, { workers: 1, running: 0, idle: 1, needsYou: 0, stalled: 0, retired: 0 });
  assert.equal(view.workers[0].name, 'alpha');
  assert.equal(view.workers[0].role, 'alpha role');
  assert.equal(view.workers[0].task, null);

  const assigned = await act(host, { action: 'assign', worker: alpha, text: '## Summarize the auth flow\nthen list the risks you see' });
  assert.equal(assigned.status, 'ok', assigned.message);
  assert.match(assigned.summary, /^assigned "Summarize the auth flow" to "alpha" \(ses_worker\d+\) \[asg_/);
  await host.settle();
  view = await crew(host);
  const task = view.workers[0].task;
  assert.equal(task.phase, 'review');
  assert.equal(task.needs, 'review');
  assert.equal(task.summary, 'Summarize the auth flow');
  assert.equal(task.canReview, true);
  assert.equal(view.counts.needsYou, 1);
  assert.equal(view.workers[0].reply.kind, 'report');
  assert.equal(view.workers[0].reply.state, 'submitted');
  assert.match(view.workers[0].reply.excerpt, /^DONE: ## Summarize the auth flow then list the risks/);

  const accepted = await act(host, { action: 'review', assignmentID: task.assignmentID, attemptID: task.attemptID, decision: 'accepted' });
  assert.equal(accepted.status, 'ok', accepted.message);
  view = await crew(host);
  assert.equal(view.workers[0].task.phase, 'done');
  assert.equal(view.counts.needsYou, 0);

  // The manager was not woken, but its next step sees what the person did.
  const note = host.instructions.get(`${MANAGER}\nopencrew-panel`);
  assert.match(note, /from the OpenCrew panel/);
  assert.match(note, /accepted assignment asg_/);
  assert.match(note, /assigned "Summarize the auth flow"/);
  assert.match(note, /hired "alpha"/);
  assert.equal(host.inbox(MANAGER).filter(m => m.kind !== 'assignment_report').length, 0);
});

test('a repeated request id never creates a second assignment', async (t) => {
  const host = await panelHost(t);
  const alpha = await hire(host, 'alpha');
  await host.settle();
  host.session(alpha).brain = null;
  const requestID = rid();
  const first = await host.panelCall('crewAct', { manager: MANAGER, requestID, action: 'assign', worker: alpha, text: 'Once.' });
  const again = await host.panelCall('crewAct', { manager: MANAGER, requestID, action: 'assign', worker: alpha, text: 'Once.' });
  assert.equal(first.status, 'ok', first.message);
  assert.equal(again.status, 'ok', again.message);
  assert.equal(host.row(`SELECT COUNT(*) n FROM assignments`).n, 1);
  assert.equal(host.inbox(alpha, 'task').length, 1);
});

test('a stalled task shows as stalled and can be handed off from the panel', async (t) => {
  const host = await panelHost(t, { stallAfterMs: 300 });
  const dead = await hire(host, 'dead');
  const backup = await hire(host, 'backup');
  await host.settle();
  host.session(dead).brain = null; // the wake is lost or the session is wedged
  const assigned = await act(host, { action: 'assign', worker: dead, text: 'Important work.' });
  assert.equal(assigned.status, 'ok', assigned.message);
  await host.until(async () => (await crew(host)).workers.some(w => w.task?.phase === 'stalled'), { timeout: 8000, what: 'the stall' });
  const view = await crew(host);
  const stalled = view.workers.find(w => w.sessionID === dead);
  assert.equal(view.workers[0].sessionID, dead, 'needs-you workers sort first');
  assert.equal(stalled.task.needs, 'stalled');
  assert.equal(stalled.task.canHandOff, true);
  assert.equal(stalled.task.canRetry, true);
  assert(stalled.task.nudgedAt && stalled.task.stalledAt);
  assert.equal(view.counts.stalled, 1);

  const handed = await act(host, { action: 'handoff', worker: backup, attemptID: stalled.task.attemptID, text: 'Important work.', reason: 'dead stalled' });
  assert.equal(handed.status, 'ok', handed.message);
  await host.settle();
  const after = await crew(host);
  assert.equal(after.workers.find(w => w.sessionID === backup).task.phase, 'review');
  assert.equal(after.workers.find(w => w.sessionID === dead).task.phase, 'closed');
});

test('a hand-off without text passes on the whole task, and only the manager’s own', async (t) => {
  const host = await panelHost(t, { stallAfterMs: 300 });
  const dead = await hire(host, 'dead');
  const backup = await hire(host, 'backup');
  await host.settle();
  host.session(dead).brain = null;
  const brief = 'Write the migration.\n\nRequirements:\n- keep the old table until the copy is checked\n- report the row counts';
  const assigned = await act(host, { action: 'assign', worker: dead, text: brief });
  assert.equal(assigned.status, 'ok', assigned.message);
  const attemptID = /\b(att_[A-Za-z0-9_-]+)/.exec(assigned.message)[1];
  await host.until(async () => (await crew(host)).workers.some(w => w.task?.phase === 'stalled'), { timeout: 8000, what: 'the stall' });

  // Another manager cannot borrow this attempt's text.
  host.addSession('ses_otherManager', { title: 'other' });
  const other = await host.panelCall('crewAct', { manager: 'ses_otherManager', requestID: rid(), action: 'handoff', worker: backup, attemptID, reason: 'mine now' });
  assert.equal(other.status, 'error');
  assert.match(other.message, /could not be read/);

  const handed = await act(host, { action: 'handoff', worker: backup, attemptID, reason: 'dead went quiet' });
  assert.equal(handed.status, 'ok', handed.message);
  await host.settle();
  const tasks = host.inbox(backup, 'task');
  assert.equal(tasks.length, 1);
  assert(tasks[0].text.includes(brief), 'the new worker got the whole brief, not the one-line summary');
  assert.equal(host.row(`SELECT COUNT(*) n FROM assignment_attempts WHERE worker_session=?`, backup).n, 1);
});

test('stop and fire act only on the manager’s own workers', async (t) => {
  const host = await panelHost(t);
  const alpha = await hire(host, 'alpha');
  await host.settle();
  host.addSession('ses_otherManager', { title: 'other' });
  host.addSession('ses_stranger', { title: 'not a worker' });

  const strangerStop = await act(host, { action: 'stop', worker: 'ses_stranger' });
  assert.equal(strangerStop.status, 'error');
  assert.match(strangerStop.message, /not found|no active worker|not managed/i);

  const otherFire = await host.panelCall('crewAct', { manager: 'ses_otherManager', requestID: rid(), action: 'fire', worker: alpha });
  assert.equal(otherFire.status, 'error');
  assert.equal(host.row(`SELECT status FROM workers WHERE session_id=?`, alpha).status, 'active');

  host.session(alpha).info.time.busy = Date.now() + 1; // running
  const stopped = await act(host, { action: 'stop', worker: alpha });
  assert.equal(stopped.status, 'ok', stopped.message);
  assert.match(stopped.message, /attempted=yes/);

  const fired = await act(host, { action: 'fire', worker: alpha });
  assert.equal(fired.status, 'ok', fired.message);
  assert.equal((await crew(host)).workers.length, 0);
  const all = await crew(host, { retired: true });
  assert.equal(all.workers[0].retired, true);
  assert.equal(all.counts.retired, 1);
});

test('panelActions: false keeps the panel read-only', async (t) => {
  const host = await panelHost(t, { options: { panelActions: false } });
  const view = await crew(host);
  assert.equal(view.actions, false);
  const refused = await act(host, { action: 'hire', name: 'x', text: 'y' });
  assert.equal(refused.status, 'error');
  assert.equal(refused.code, 'DISABLED');
  assert.equal(host.row(`SELECT COUNT(*) n FROM workers`).n, 0);
});

test('a manager outside this location gets the unavailable reply for reads and actions', async (t) => {
  const host = await panelHost(t);
  host.addSession('ses_elsewhere', { title: 'elsewhere' });
  host.session('ses_elsewhere').info.location = { directory: '/somewhere/else' };
  host.session('ses_elsewhere').info.directory = '/somewhere/else';
  assert.equal((await host.panelCall('crewOverview', { manager: 'ses_elsewhere' })).status, 'unavailable');
  assert.equal((await host.panelCall('crewAct', { manager: 'ses_elsewhere', requestID: rid(), action: 'hire', name: 'x', text: 'y' })).status, 'unavailable');
  assert.equal((await host.panelCall('crewOverview', { manager: 'ses_unknown' })).status, 'unavailable');
  assert.equal(host.row(`SELECT COUNT(*) n FROM workers`).n, 0);
});

test('crewAct input is strictly rechecked', () => {
  const base = { manager: MANAGER, requestID: 'req_12345678' };
  assert.throws(() => readActInput({ ...base, action: 'delete' }), /action/);
  assert.throws(() => readActInput({ ...base, action: 'hire', name: 'x', text: 'y', extra: 1 }), /extra|unknown|not allowed/i);
  assert.throws(() => readActInput({ ...base, requestID: 'short', action: 'stop', worker: 'ses_a' }), /requestID/);
  assert.throws(() => readActInput({ ...base, action: 'stop', worker: 'alpha' }), /exact worker session id/);
  assert.throws(() => readActInput({ ...base, action: 'hire', name: 'two\nlines', text: 'y' }), /one line/);
  assert.throws(() => readActInput({ ...base, action: 'assign', worker: 'ses_a', text: '   ' }), /"text" is required/);
  assert.throws(() => readActInput({ ...base, action: 'handoff', worker: 'ses_a', attemptID: 'att_1', text: 't' }), /"reason" is required/);
  assert.throws(() => readActInput({ ...base, action: 'review', assignmentID: 'a', attemptID: 'b', decision: 'changes_requested' }), /note is required/);
  assert.deepEqual(readActInput({ ...base, action: 'assign', worker: 'ses_a', text: ' Do it.\n' }), { ...base, action: 'assign', worker: 'ses_a', text: 'Do it.' });
});

test('panels hear about mailbox writes from any window and about worker turns', async (t) => {
  const host = await panelHost(t);
  const alpha = await hire(host, 'alpha');
  await host.settle();
  await new Promise(resolve => setTimeout(resolve, 400));
  host.rpcEvents.length = 0;

  // Another OpenCode window (another connection) writes the mailbox.
  host.mailbox.prepare(`UPDATE workers SET last_task_at=? WHERE session_id=?`).run(Date.now(), alpha);
  await host.until(() => host.rpcEvents.some(e => e.data.reason === 'mailbox'), { what: 'a mailbox change event' });

  // A crew session starts a turn; an unrelated session does not count.
  host.rpcEvents.length = 0;
  await new Promise(resolve => setTimeout(resolve, 300));
  host.addSession('ses_unrelated');
  host.emitHostEvent({ type: 'session.execution.started', data: { sessionID: 'ses_unrelated' } });
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(host.rpcEvents.filter(e => e.data.reason === 'session').length, 0);
  host.emitHostEvent({ type: 'session.execution.started', data: { sessionID: alpha } });
  await host.until(() => host.rpcEvents.some(e => e.data.reason === 'session'), { what: 'a session event' });
  for (const event of host.rpcEvents) {
    assert.equal(event.name, 'changed');
    assert.deepEqual(Object.keys(event.data).sort(), ['at', 'reason']);
  }
});

test('change events are coalesced, not one per write', async (t) => {
  const host = await panelHost(t);
  await new Promise(resolve => setTimeout(resolve, 400));
  host.rpcEvents.length = 0;
  for (let i = 0; i < 20; i += 1) host.mailbox.prepare(`INSERT INTO workers (session_id, name, manager, hired_at) VALUES (?,?,?,?)`).run(`ses_bulk${i}`, `bulk${i}`, MANAGER, Date.now());
  await new Promise(resolve => setTimeout(resolve, 700));
  assert(host.rpcEvents.length >= 1 && host.rpcEvents.length <= 3, `got ${host.rpcEvents.length} events`);
});

test('overview text is bounded to one display line', () => {
  assert.equal(taskSummary('\n\n> **Fix** the login\nsecond line'), '**Fix** the login');
  assert.equal(taskSummary('x'.repeat(500)).length, 140);
  assert.equal(oneLineText('a‮b\r\nc\u0000d', 100), 'a b c d');
  assert.equal(taskPhase({ status: 'open', workState: 'created', admission: 'failed', stalled: false }).phase, 'undelivered');
  assert.equal(taskPhase({ status: 'open', workState: 'created', admission: 'pending', stalled: false }).phase, 'queued');
  assert.equal(taskPhase({ status: 'open', workState: 'created', admission: 'admitted', stalled: false }).phase, 'delivered');
  assert.equal(taskPhase({ status: 'changes_requested', workState: 'submitted', admission: 'admitted', stalled: false }).needs, 'changes');
});

test('the overview carries goals, the queue and budgets, and a change to them refreshes the panel', async (t) => {
  const host = await panelHost(t, { options: { budgetCheckMs: 20 } });
  const alpha = await hire(host, 'alpha');
  await host.settle();
  host.session(alpha).info.cost = 1.5;
  const call = (name, input) => host.call(name, input, { sessionID: MANAGER });
  const goal = /\b(goal_[0-9a-f]+)/.exec(await call('opencrew_goal', { action: 'create', title: 'Launch' }))[1];
  await call('opencrew_budget', { action: 'set', limit_usd: 3 });
  await call('opencrew_queue', { action: 'pause' });
  const before = host.rpcEvents.length;
  await call('opencrew_queue', { action: 'add', text: 'Draft the announcement', goal });
  await host.until(() => host.rpcEvents.length > before, { what: 'a changed event for the queued task' });
  const view = await crew(host);
  assert.deepEqual(view.organization.goals.map(g => [g.id, g.title, g.progress.queued]), [[goal, 'Launch', 1]]);
  assert.deepEqual(view.organization.queued.map(j => [j.status, j.text]), [['queued', 'Draft the announcement']]);
  assert.equal(view.organization.paused, true);
  assert.deepEqual(view.organization.budgets[alpha], { spent: 1.5, limit: 3, period: 'monthly', stopped: false });
});

test('with organization off the overview has no organization field', async (t) => {
  const host = await panelHost(t, { options: { organization: false } });
  await hire(host, 'alpha');
  assert.equal((await crew(host)).organization, undefined);
});

test('a worker with several live tasks shows all of them, led by the one that needs the manager', async (t) => {
  const host = await panelHost(t);
  host.brainFor = () => null; // the worker does not run on its own
  const beta = await hire(host, 'beta');
  for (const text of ['First task', 'Second task', 'Third task']) {
    const assigned = await act(host, { action: 'assign', worker: beta, text });
    assert.equal(assigned.status, 'ok', assigned.message);
  }
  let view = await crew(host);
  let worker = view.workers.find(w => w.sessionID === beta);
  assert.deepEqual(worker.tasks.map(task => task.summary), ['Third task', 'Second task', 'First task']);
  assert.equal(worker.task.summary, 'Third task');
  assert.equal(worker.moreTasks, 0);

  // The oldest task is submitted: the card now leads with it.
  const first = worker.tasks.find(task => task.summary === 'First task');
  const report = await host.call('opencrew_report', { attempt_id: first.attemptID, state: 'submitted', text: 'DONE first' }, { sessionID: beta });
  assert.match(report, /submitted/i);
  view = await crew(host);
  worker = view.workers.find(w => w.sessionID === beta);
  assert.equal(worker.task.summary, 'First task');
  assert.equal(worker.task.needs, 'review');
  assert.equal(worker.tasks.length, 3);
  assert.equal(view.counts.needsYou, 1);

  // Accepted work leaves the live list.
  const accepted = await act(host, { action: 'review', assignmentID: first.assignmentID, attemptID: first.attemptID, decision: 'accepted' });
  assert.equal(accepted.status, 'ok', accepted.message);
  view = await crew(host);
  worker = view.workers.find(w => w.sessionID === beta);
  assert.deepEqual(worker.tasks.map(task => task.summary), ['Third task', 'Second task']);
  assert.equal(worker.task.summary, 'Third task');
});

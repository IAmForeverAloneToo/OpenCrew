// End-to-end tests for the review watch: a submitted report is the manager
// session's to review. A manager whose turn ends without that review gets one
// reminder (reviewAfterMs after the turn), covering every such report at once,
// and the panel shows the report as waiting for the manager until it is
// reviewed, or as the person's once the reminder was ignored. Each test drives
// the real plugin against the simulated OpenCode host in e2e-host.js.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHost, diligentWorker } from './e2e-host.js';

const MANAGER = 'ses_manager';
const REMINDER = /\[opencrew\] REVIEW PENDING/;

// Plays a manager that reads reports without reviewing them; with
// reviewOnReminder it accepts what a reminder lists.
function forgetfulManager({ reviewOnReminder = false, seen = [] } = {}) {
  return async (ctx, messages) => {
    for (const message of messages) {
      seen.push(message);
      if (!reviewOnReminder || !REMINDER.test(message.text)) continue;
      for (const [, assignment, attempt] of message.text.matchAll(/assignment (asg_\S+), attempt (att_\S+),/g)) {
        await ctx.call('opencrew_assignment', { assignment_id: assignment, action: 'review', attempt_id: attempt, decision: 'accepted' });
      }
    }
  };
}

async function setup(t, { manager, reviewAfterMs = 150, panel = true, worker = diligentWorker() } = {}) {
  const host = await createHost(t, { label: 'e2e-review', panel, stallAfterMs: 0, options: { reviewAfterMs } });
  host.addSession(MANAGER, { title: 'Manager', brain: manager });
  host.brainFor = () => worker;
  await host.start();
  return host;
}

async function hire(host, name) {
  const content = await host.call('opencrew_hire', { name, mission: `You are ${name}.` }, { sessionID: MANAGER });
  const id = /\((ses_worker\d+),/.exec(content)?.[1];
  assert(id, `hire failed: ${content}`);
  return id;
}

async function assign(host, worker, text) {
  const content = await host.call('opencrew_assign', { worker, text }, { sessionID: MANAGER });
  const match = /Assignment (asg_\S+) attempt (att_\S+)/.exec(content);
  assert(match, `assign failed: ${content}`);
  return { assignmentId: match[1], attemptId: match[2] };
}

// The manager's turn ends once the reports were delivered to it.
async function managerIdle(host) {
  await host.settle();
  host.session(MANAGER).info.time.idle = Date.now();
}

const reminders = host => host.inbox(MANAGER).filter(m => REMINDER.test(m.text));
const status = (host, id) => host.row(`SELECT status FROM assignments WHERE id=?`, id)?.status;
const overview = async host => {
  const view = await host.panelCall('crewOverview', { manager: MANAGER });
  assert.equal(view.status, 'ok', JSON.stringify(view));
  return view;
};

test('a manager that ends its turn without reviewing gets one reminder, reviews, and the status clears', async t => {
  const host = await setup(t, { manager: forgetfulManager({ reviewOnReminder: true }) });
  const worker = await hire(host, 'scout');
  const work = await assign(host, 'scout', 'Check the auth logs.');
  await managerIdle(host);

  // Reported and sent to the manager: it is the manager's to review.
  let view = await overview(host);
  let task = view.workers.find(w => w.sessionID === worker).task;
  assert.equal(task.phase, 'review');
  assert.equal(task.needs, null);
  assert(task.review.sentAt > 0);
  assert.equal(view.counts.needsYou, 0);

  await host.until(() => status(host, work.assignmentId) === 'accepted', { what: 'the reminded manager to review' });
  const sent = reminders(host);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, new RegExp(`assignment ${work.assignmentId}, attempt ${work.attemptId}, worker scout`));
  assert.match(sent[0].text, /This is the only reminder/);
  assert.equal(host.row(`SELECT decision FROM assignment_reviews WHERE attempt_id=?`, work.attemptId).decision, 'accepted');

  view = await overview(host);
  task = view.workers.find(w => w.sessionID === worker).task;
  assert.equal(task.phase, 'done');
  assert.equal(task.needs, null);

  // Reviewed work is never reminded about again.
  host.session(MANAGER).info.time.idle = Date.now() - 1_000;
  await delay(400);
  assert.equal(reminders(host).length, 1);
});

test('an ignored reminder makes the review the person\'s in the panel, and it is never sent twice', async t => {
  const host = await setup(t, { manager: forgetfulManager() });
  const worker = await hire(host, 'scout');
  const work = await assign(host, 'scout', 'Check the auth logs.');
  await managerIdle(host);
  await host.until(() => reminders(host).length === 1, { what: 'the reminder' });
  // The manager read the reminder and ended its turn again without a review.
  await managerIdle(host);
  host.session(MANAGER).info.time.idle = Date.now() + 1;

  const view = await overview(host);
  const task = view.workers.find(w => w.sessionID === worker).task;
  assert.equal(task.phase, 'review');
  assert.equal(task.needs, 'review');
  assert.equal(task.review.overdue, true);
  assert(task.review.remindedAt >= task.review.sentAt);
  assert.equal(view.counts.needsYou, 1);
  await delay(500);
  assert.equal(reminders(host).length, 1, 'one reminder per report');

  // The person accepts it from the panel: the status clears.
  const accepted = await host.panelCall('crewAct', { manager: MANAGER, requestID: `req_${process.pid}_review`, action: 'review',
    assignmentID: task.assignmentID, attemptID: task.attemptID, decision: 'accepted' });
  assert.equal(accepted.status, 'ok', accepted.message);
  assert.equal(status(host, work.assignmentId), 'accepted');
  assert.equal((await overview(host)).counts.needsYou, 0);
});

test('no reminder while the manager still has work out; then one reminder covers every unreviewed report', async t => {
  const held = [];
  const host = await setup(t, { manager: forgetfulManager(), worker: async (ctx, messages) => {
    for (const message of messages) if (message.kind === 'task') held.push(message);
  } });
  const a = await hire(host, 'alpha');
  const b = await hire(host, 'beta');
  const first = await assign(host, 'alpha', 'Part one.');
  const second = await assign(host, 'beta', 'Part two.');
  await host.settle();
  await host.call('opencrew_report', { attempt_id: first.attemptId, state: 'submitted', text: 'one done' }, { sessionID: a });
  await managerIdle(host);
  await delay(500);
  assert.equal(reminders(host).length, 0, 'beta is still working: its report wakes the manager anyway');

  await host.call('opencrew_report', { attempt_id: second.attemptId, state: 'submitted', text: 'two done' }, { sessionID: b });
  await managerIdle(host);
  await host.until(() => reminders(host).length === 1, { what: 'the reminder' });
  const [reminder] = reminders(host);
  assert.match(reminder.text, /2 submitted report\(s\)/);
  assert.match(reminder.text, new RegExp(first.attemptId));
  assert.match(reminder.text, new RegExp(second.attemptId));
  assert.equal(host.row(`SELECT COUNT(DISTINCT mail_id) n FROM assignment_outbox WHERE kind='review_nudge'`).n, 1);
  await delay(400);
  assert.equal(reminders(host).length, 1);
});

test('no reminder in the moment between a report arriving and the turn it starts', async t => {
  const host = await setup(t, { manager: forgetfulManager(), reviewAfterMs: 400, worker: async () => {} });
  const a = await hire(host, 'alpha');
  const b = await hire(host, 'beta');
  const first = await assign(host, 'alpha', 'Part one.');
  const second = await assign(host, 'beta', 'Part two.');
  await host.settle();
  await host.call('opencrew_report', { attempt_id: first.attemptId, state: 'submitted', text: 'one done' }, { sessionID: a });
  await managerIdle(host);
  await delay(450);
  const manager = host.session(MANAGER);
  manager.disabled = true;       // the second report arrives, its turn has not started
  await host.call('opencrew_report', { attempt_id: second.attemptId, state: 'submitted', text: 'two done' }, { sessionID: b });
  await delay(200);
  assert.equal(reminders(host).length, 0);
  manager.disabled = false;
  host.wake(manager);
  await managerIdle(host);
  await host.until(() => reminders(host).length === 1, { what: 'the reminder' });
  assert.match(reminders(host)[0].text, /2 submitted report\(s\)/);
});

test('no reminder while a report is still on its way to the manager', async t => {
  const host = await setup(t, { manager: forgetfulManager(), worker: async (ctx, messages) => {} });
  const a = await hire(host, 'alpha');
  const b = await hire(host, 'beta');
  const first = await assign(host, 'alpha', 'Part one.');
  const second = await assign(host, 'beta', 'Part two.');
  await host.settle();
  await host.call('opencrew_report', { attempt_id: first.attemptId, state: 'submitted', text: 'one done' }, { sessionID: a });
  await managerIdle(host);
  // Beta is done, but its report cannot reach the manager for now.
  host.fault(input => input.metadata?.kind === 'assignment_report', 'refuse', Infinity);
  await host.call('opencrew_report', { attempt_id: second.attemptId, state: 'submitted', text: 'two done' }, { sessionID: b });
  await delay(600);
  assert.equal(reminders(host).length, 0, 'the report on its way wakes the manager anyway');

  host.faults.length = 0;
  host.skipBackoff();
  await managerIdle(host);
  await host.until(() => reminders(host).length === 1, { what: 'the reminder' });
  const [reminder] = reminders(host);
  assert.match(reminder.text, /2 submitted report\(s\)/);
  assert.match(reminder.text, new RegExp(second.attemptId));
});

test('a manager that reviews in its own turn is never reminded, and reviewAfterMs 0 turns the reminder off', async t => {
  const prompt = async (ctx, messages) => {
    for (const message of messages) {
      const attempt = /Attempt: (att_\S+)/.exec(message.text)?.[1];
      const assignment = /TRACKED REPORT for assignment (asg_\S+)/.exec(message.text)?.[1];
      if (attempt && assignment && /State: submitted/.test(message.text)) {
        await ctx.call('opencrew_assignment', { assignment_id: assignment, action: 'review', attempt_id: attempt, decision: 'accepted' });
      }
    }
  };
  const host = await setup(t, { manager: prompt, panel: false });
  await hire(host, 'scout');
  const work = await assign(host, 'scout', 'Check the auth logs.');
  await host.until(() => status(host, work.assignmentId) === 'accepted', { what: 'the manager to review' });
  await managerIdle(host);
  await delay(400);
  assert.equal(reminders(host).length, 0);

  const off = await setup(t, { manager: forgetfulManager(), reviewAfterMs: 0, panel: false });
  await hire(off, 'scout');
  const ignored = await assign(off, 'scout', 'Check the auth logs.');
  await managerIdle(off);
  await delay(500);
  assert.equal(reminders(off).length, 0);
  assert.equal(status(off, ignored.assignmentId), 'submitted');
});

test('a session can turn its review reminder off from the panel, and back to the default', async t => {
  const host = await setup(t, { manager: forgetfulManager() });
  const off = await host.panelCall('crewSettings', { manager: MANAGER, set: { reviewAfterMs: 0 } });
  assert.equal(off.status, 'ok', JSON.stringify(off));
  assert.deepEqual(off.own, { reviewAfterMs: 0 });
  assert.equal(off.effective.reviewAfterMs, 0);
  assert.equal(off.defaults.reviewAfterMs, 150, 'the default is the plugin option');
  await hire(host, 'scout');
  const work = await assign(host, 'scout', 'Check the auth logs.');
  await host.until(() => status(host, work.assignmentId) === 'submitted', { what: 'the report' });
  await managerIdle(host);
  await delay(500);
  assert.equal(reminders(host).length, 0, 'off for this session');

  const back = await host.panelCall('crewSettings', { manager: MANAGER, reset: ['reviewAfterMs'] });
  assert.deepEqual(back.own, {});
  await managerIdle(host);
  await host.until(() => reminders(host).length === 1, { what: 'the reminder with the default back' });
  const bad = await host.panelCall('crewSettings', { manager: MANAGER, set: { reviewAfterMs: 5 } });
  assert.notEqual(bad.status, 'ok');
  assert.match(JSON.stringify(bad), /between 10 seconds and one day/);
});

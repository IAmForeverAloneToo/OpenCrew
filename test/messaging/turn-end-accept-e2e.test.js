// End-to-end tests for the accept at turn end: a manager that reads a
// submitted report and ends its turn without asking for changes accepts it,
// with no review call. The simulated host emits the turn's events the way
// OpenCode 2.5 does (inbox delivered, step started/ended, execution outcome).
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ATTEMPT, ASSIGNMENT, createHost, diligentWorker, reportsIn } from './e2e-host.js';
import { TURN_END_ACCEPT_TEXT } from '../../src/messaging/assignments.js';

const MANAGER = 'ses_manager';

// A manager that reads reports. With sendBack it asks for changes on the
// first revision it sees; with fail its model call fails after reading.
function manager({ seen = [], sendBack = false, fail = false } = {}) {
  return async (ctx, messages) => {
    for (const message of messages) {
      seen.push(message);
      if (!sendBack) continue;
      for (const part of reportsIn(message.text)) {
        if (!/\(revision 1\)\nState:/.test(part)) continue;
        await ctx.call('opencrew_assignment', {
          assignment_id: ASSIGNMENT.exec(part)[1], action: 'review', attempt_id: ATTEMPT.exec(part)[1],
          decision: 'changes_requested', text: 'Add the timestamps.',
        });
      }
    }
    if (fail) throw { modelError: { message: 'Overloaded', status: 529 } };
  };
}

async function setup(t, { brain, options = {}, stepEvents = true, reportBatchMs = 0 } = {}) {
  const host = await createHost(t, { label: 'e2e-turn-end', stallAfterMs: 0, reportBatchMs, options: { reviewAfterMs: 0, ...options } });
  host.stepEvents = stepEvents;
  host.addSession(MANAGER, { title: 'Manager', brain });
  host.brainFor = () => diligentWorker();
  await host.start();
  return host;
}

async function hireAndAssign(host, name, text) {
  const hired = await host.call('opencrew_hire', { name, mission: `You are ${name}.` }, { sessionID: MANAGER });
  assert.match(hired, /\(ses_worker\d+,/, hired);
  const content = await host.call('opencrew_assign', { worker: name, text }, { sessionID: MANAGER });
  const match = /Assignment (asg_\S+) attempt (att_\S+)/.exec(content);
  assert(match, `assign failed: ${content}`);
  return { assignmentId: match[1], attemptId: match[2] };
}

const status = (host, id) => host.row('SELECT status FROM assignments WHERE id=?', id)?.status;

test('ending the turn after reading a submitted report accepts it, with no review call', async t => {
  const seen = [];
  const host = await setup(t, { brain: manager({ seen }) });
  const work = await hireAndAssign(host, 'scout', 'Check the auth logs.');
  await host.until(() => status(host, work.assignmentId) === 'accepted', { what: 'the accept at turn end' });

  const review = host.row('SELECT * FROM assignment_reviews WHERE attempt_id=?', work.attemptId);
  assert.equal(review.decision, 'accepted');
  assert.equal(review.manager_session, MANAGER);
  assert.equal(review.text, TURN_END_ACCEPT_TEXT);
  // The report told the manager how: end the turn, or send it back with the
  // exact call.
  const report = seen.find(m => m.kind === 'assignment_report').text;
  assert.match(report, /accept: just end your turn\. No call is needed/);
  assert.match(report, new RegExp(`"assignment_id": "${work.assignmentId}", "action": "review", "attempt_id": "${work.attemptId}", "decision": "changes_requested"`));
  assert.doesNotMatch(report, /review with opencrew_assignment and this attempt ID/);
  // Nothing else woke the manager, and the wake mapping is gone.
  await host.settle();
  assert.equal(host.inbox(MANAGER).length, 1);
  assert.equal(host.row('SELECT COUNT(*) n FROM report_wakes').n, 0);
});

test('a change request in the turn wins; the revision is accepted when its report is read', async t => {
  const host = await setup(t, { brain: manager({ sendBack: true }) });
  const work = await hireAndAssign(host, 'scout', 'Check the auth logs.');
  await host.until(() => host.row(`SELECT COUNT(*) n FROM assignment_attempts WHERE assignment_id=?`, work.assignmentId).n === 2, { what: 'the revision' });
  assert.equal(host.row('SELECT decision FROM assignment_reviews WHERE attempt_id=?', work.attemptId).decision, 'changes_requested');
  await host.until(() => status(host, work.assignmentId) === 'accepted', { what: 'the revision to be accepted' });
  const revision = host.row('SELECT current_attempt_id id FROM assignments WHERE id=?', work.assignmentId).id;
  assert.notEqual(revision, work.attemptId);
  assert.equal(host.row('SELECT text FROM assignment_reviews WHERE attempt_id=?', revision).text, TURN_END_ACCEPT_TEXT);
});

test('a failed turn accepts nothing', async t => {
  const host = await setup(t, { brain: manager({ fail: true }) });
  const work = await hireAndAssign(host, 'scout', 'Check the auth logs.');
  await host.until(() => host.inbox(MANAGER).some(m => m.kind === 'assignment_report'), { what: 'the report' });
  await host.settle();
  await delay(100);
  assert.equal(status(host, work.assignmentId), 'submitted');
  assert.equal(host.row('SELECT COUNT(*) n FROM assignment_reviews').n, 0);
});

test('without step events (an older host) nothing is accepted and the reminder still covers it', async t => {
  const host = await setup(t, { brain: manager(), stepEvents: false, options: { reviewAfterMs: 100 } });
  host.turnEvents = true;
  const work = await hireAndAssign(host, 'scout', 'Check the auth logs.');
  await host.until(() => host.inbox(MANAGER).some(m => /REVIEW PENDING/.test(m.text)), { what: 'the reminder' });
  assert.equal(status(host, work.assignmentId), 'submitted');
  const reminder = host.inbox(MANAGER).find(m => /REVIEW PENDING/.test(m.text)).text;
  assert.match(reminder, /End your turn to accept them all\./);
});

test('several reports in one wake are all accepted, and blocked ones are left alone', async t => {
  const host = await setup(t, { brain: manager(), reportBatchMs: 2000 });
  host.brainFor = title => /blocker/.test(title) ? async (ctx, messages) => {
    for (const message of messages) {
      const attempt = ATTEMPT.exec(message.text)?.[1];
      if (message.kind === 'task' && attempt) await ctx.call('opencrew_report', { attempt_id: attempt, state: 'blocked', text: 'Need the VPN logs.' });
    }
  } : diligentWorker();
  const a = await hireAndAssign(host, 'alpha', 'Check web01.');
  const b = await hireAndAssign(host, 'beta', 'Check db02.');
  const c = await hireAndAssign(host, 'blocker', 'Check the VPN.');
  await host.until(() => status(host, a.assignmentId) === 'accepted' && status(host, b.assignmentId) === 'accepted', { what: 'both accepts' });
  await host.settle();
  assert.equal(status(host, c.assignmentId), 'blocked');
});

test('option acceptOnTurnEnd: false keeps the explicit review', async t => {
  const seen = [];
  const host = await setup(t, { brain: manager({ seen }), options: { acceptOnTurnEnd: false } });
  const work = await hireAndAssign(host, 'scout', 'Check the auth logs.');
  await host.until(() => seen.some(m => m.kind === 'assignment_report'), { what: 'the report' });
  await host.settle();
  await delay(100);
  assert.equal(status(host, work.assignmentId), 'submitted');
  assert.match(seen.find(m => m.kind === 'assignment_report').text, /review with opencrew_assignment and this attempt ID/);
});

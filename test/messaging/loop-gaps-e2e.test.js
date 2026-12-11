// End-to-end tests for the gaps where work or answers used to be lost:
// firing a worker with open tasks, change requests, late answers to blocking
// questions, undelivered conversation turns, dispatch deadlines, failed hires
// and a delivery that hangs. Each test drives the real plugin against the
// simulated OpenCode host in e2e-host.js.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ATTEMPT, createHost, diligentWorker, recordingManager } from './e2e-host.js';

const MANAGER = 'ses_manager';

async function setup(t, options = {}) {
  const host = await createHost(t, options);
  host.addSession(MANAGER, { title: 'Manager', brain: recordingManager([]) });
  host.brainFor = () => diligentWorker();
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

const status = (host, id) => host.row(`SELECT status FROM assignments WHERE id=?`, id)?.status;
const managerMail = (host, pattern) => host.inbox(MANAGER).filter(m => pattern.test(m.text));

test('firing a worker closes its unfinished tasks, keeps submitted work for review and stops the stall watch', async t => {
  const host = await setup(t, { label: 'e2e-fire', stallAfterMs: 150 });
  host.brainFor = () => null; // the worker never runs on its own
  const worker = await hire(host, 'quitter');
  const open = await assign(host, 'quitter', 'Task that will never be done.');
  const done = await assign(host, 'quitter', 'Task that was done.');
  await host.call('opencrew_report', { attempt_id: done.attemptId, state: 'submitted', text: 'DONE' }, { sessionID: worker });

  const fired = await host.call('opencrew_fire', { worker: 'quitter' }, { sessionID: MANAGER });
  assert.match(fired, /retired/);
  assert.match(fired, new RegExp(`Closed 1 unfinished assignment[\\s\\S]*${open.assignmentId} \\(was open\\): Task that will never be done`));
  assert.match(fired, /1 submitted assignment\(s\) of this worker stay open for your review/);
  assert.equal(status(host, open.assignmentId), 'closed');
  assert.equal(status(host, done.assignmentId), 'submitted');
  assert.match(host.row(`SELECT text FROM assignment_closures`).text, /worker was fired/);

  // A late report on the closed task is kept but changes nothing and wakes nobody.
  const reportsBefore = host.inbox(MANAGER, 'assignment_report').length;
  const late = await host.call('opencrew_report', { attempt_id: open.attemptId, state: 'submitted', text: 'late' }, { sessionID: worker });
  assert.match(late, /did not change the current assignment/);
  assert.equal(status(host, open.assignmentId), 'closed');

  // No reminder or stall notice is ever sent for the closed task.
  await delay(700);
  await host.settle();
  assert.equal(host.row(`SELECT COUNT(*) n FROM assignment_outbox WHERE kind IN ('nudge','stall')`).n, 0);
  assert.equal(host.inbox(MANAGER, 'assignment_report').length, reportsBefore);

  // The submitted work can still be reviewed after the worker left.
  const review = await host.call('opencrew_assignment', { assignment_id: done.assignmentId, action: 'review', attempt_id: done.attemptId, decision: 'accepted' }, { sessionID: MANAGER });
  assert.match(review, /decision=accepted/);
  const current = await host.call('opencrew_assignments', { all: false }, { sessionID: MANAGER });
  assert.match(current, /No assignments found/);
});

test('changes requested: the worker gets the note in one step, resubmits, and accepted work leaves the current list', async t => {
  const host = await setup(t, { label: 'e2e-changes' });
  const worker = await hire(host, 'writer');
  const { assignmentId, attemptId } = await assign(host, 'writer', 'Write the summary.');
  await host.until(() => status(host, assignmentId) === 'submitted', { what: 'first submission' });

  const review = await host.call('opencrew_assignment', {
    assignment_id: assignmentId, action: 'review', attempt_id: attemptId, decision: 'changes_requested', text: 'Add the totals table.',
  }, { sessionID: MANAGER });
  const revision = /as revision 2, attempt (att_\S+)\./.exec(review)?.[1];
  assert(revision, review);
  await host.until(() => host.row(`SELECT state FROM assignment_attempts WHERE id=?`, revision)?.state === 'submitted', { what: 'the revision' });
  await host.settle();

  const tasks = host.inbox(worker, 'task');
  assert.equal(tasks.length, 2, 'the worker was woken once for the change request');
  assert.match(tasks[1].text, /Changes requested on your previous attempt[\s\S]*Add the totals table\.[\s\S]*Write the summary\./);
  assert.equal(ATTEMPT.exec(tasks[1].text)[1], revision);
  const reports = host.inbox(MANAGER, 'assignment_report').filter(m => /State: submitted/.test(m.text));
  assert.equal(reports.length, 2);
  assert.equal(ATTEMPT.exec(reports[1].text)[1], revision);

  await host.call('opencrew_assignment', { assignment_id: assignmentId, action: 'review', attempt_id: revision, decision: 'accepted' }, { sessionID: MANAGER });
  assert.match(await host.call('opencrew_assignments', { all: false }, { sessionID: MANAGER }), /No assignments found/);
  assert.match(await host.call('opencrew_assignments', {}, { sessionID: MANAGER }), /status: accepted/);
});

test('an answer that arrives after an ask, a converse or a clarification timed out still reaches the sender once', async t => {
  const host = await setup(t, { label: 'e2e-late' });
  for (const id of ['ses_asked', 'ses_talker', 'ses_unsure']) host.addSession(id, { title: id });

  // Three blocking calls run side by side and time out at the 10 s minimum.
  const [asked, conversed, clarified] = await Promise.all([
    host.call('opencrew_ask', { to: 'ses_asked', text: 'What is the port?', timeout_sec: 10 }, { sessionID: MANAGER }),
    host.call('opencrew_converse', { to: 'ses_talker', text: 'Which branch?', timeout_sec: 10 }, { sessionID: MANAGER }),
    host.call('opencrew_converse', { to: 'ses_unsure', text: 'Deploy now?', timeout_sec: 10 }, { sessionID: MANAGER }),
  ]);
  assert.match(asked, /answer is sent to you once as a message/);
  assert.match(conversed, /timed out/);
  assert.match(clarified, /timed out/);
  const askId = /ask (sl_\S+): no correlated reply/.exec(asked)?.[1];
  const talk = /Conversation (cnv_\S+): timed out/.exec(conversed)?.[1];
  const unsure = /Conversation (cnv_\S+): timed out/.exec(clarified)?.[1];
  assert(askId && talk && unsure, [asked, conversed, clarified].join('\n'));

  const answered = await host.call('opencrew_send', { to: MANAGER, reply_to: askId, text: 'Port 8080.' }, { sessionID: 'ses_asked' });
  assert.match(answered, /stopped waiting, so it was sent the answer/);
  const final = await host.call('opencrew_final', { conversation_id: talk, text: 'Use main.' }, { sessionID: 'ses_talker' });
  assert.match(final, /stopped waiting/);
  const question = await host.call('opencrew_reply', { conversation_id: unsure, text: 'Staging or production?' }, { sessionID: 'ses_unsure' });
  assert.match(question, /stopped waiting/);
  await host.settle();

  const lateAsk = managerMail(host, /Late answer to your question/);
  assert.equal(lateAsk.length, 1);
  assert.match(lateAsk[0].text, /Port 8080\./);
  const lateFinal = managerMail(host, /Late final answer in conversation/);
  assert.equal(lateFinal.length, 1);
  assert.match(lateFinal[0].text, /Use main\./);
  const lateQuestion = managerMail(host, /Late clarification question in conversation/);
  assert.equal(lateQuestion.length, 1);
  assert.match(lateQuestion[0].text, new RegExp(`Staging or production\\?[\\s\\S]*opencrew_converse \\{"to": "ses_unsure", "conversation_id": "${unsure}"`));

  // A repeated answer is not sent again; the recorded answer stays readable.
  assert.match(await host.call('opencrew_send', { to: MANAGER, reply_to: askId, text: 'Port 8080.' }, { sessionID: 'ses_asked' }), /Answer recorded/);
  await host.settle();
  assert.equal(managerMail(host, /Late answer to your question/).length, 1);
  assert.match(await host.call('opencrew_ask', { request_id: askId }, { sessionID: MANAGER }), /Port 8080\./);
});

test('an answer that arrives while the sender still waits wakes nobody', async t => {
  const host = await setup(t, { label: 'e2e-on-time' });
  host.addSession('ses_quick', {
    title: 'quick',
    brain: async (ctx, messages) => {
      for (const message of messages) {
        const id = /Question (sl_\S+) from/.exec(message.text)?.[1];
        if (id) await ctx.call('opencrew_send', { to: MANAGER, reply_to: id, text: 'Right away.' });
      }
    },
  });
  const answer = await host.call('opencrew_ask', { to: 'ses_quick', text: 'Ready?', timeout_sec: 10 }, { sessionID: MANAGER });
  assert.match(answer, /Right away\./);
  await host.settle();
  assert.equal(host.inbox(MANAGER).length, 0);
});

test('a conversation turn whose delivery failed is sent again with the next turn', async t => {
  const host = await setup(t, { label: 'e2e-turns' });
  const seen = [];
  host.addSession('ses_peer', {
    title: 'peer',
    brain: async (ctx, messages) => {
      for (const message of messages) {
        seen.push(message.text);
        const conversation_id = /Conversation (cnv_\S+)/.exec(message.text)?.[1];
        if (/FIRST-TURN/.test(message.text)) await ctx.call('opencrew_reply', { conversation_id, text: 'Which file?' });
        if (/THIRD-TURN/.test(message.text)) await ctx.call('opencrew_final', { conversation_id, text: 'Done.' });
      }
    },
  });
  const first = await host.call('opencrew_converse', { to: 'ses_peer', text: 'FIRST-TURN', timeout_sec: 10 }, { sessionID: MANAGER });
  const conversation_id = /conversation (cnv_\S+)\]/.exec(first)?.[1];
  assert(conversation_id, first);

  // The second turn never reaches the peer.
  host.fault(input => input.sessionID === 'ses_peer', 'refuse', 1000);
  const second = await host.call('opencrew_converse', { to: 'ses_peer', conversation_id, text: 'SECOND-TURN', timeout_sec: 10 }, { sessionID: MANAGER });
  assert.match(second, /could not be delivered to ses_peer yet/);
  host.mailbox.prepare(`UPDATE mail SET status='failed', last_error='gave up' WHERE kind='converse' AND status<>'delivered'`).run();
  host.faults = [];
  // The peer answers the first turn again on its own, after the failed one.
  await host.call('opencrew_reply', { conversation_id, text: 'Still waiting for the file name.' }, { sessionID: 'ses_peer' });

  const third = await host.call('opencrew_converse', { to: 'ses_peer', conversation_id, text: 'THIRD-TURN', timeout_sec: 10 }, { sessionID: MANAGER });
  assert.match(third, /Final answer[\s\S]*Done\./);
  const last = seen.at(-1);
  assert.match(last, /SENDER: SECOND-TURN[\s\S]*YOU: Still waiting for the file name\.[\s\S]*SENDER: THIRD-TURN/);
  assert(!last.includes('FIRST-TURN'), 'the delivered first turn is not repeated');
  assert.match(last, /2 earlier turn\(s\)/);
});

test('a dispatch still missing answers at its deadline wakes the dispatcher once with what arrived', async t => {
  const host = await setup(t, { label: 'e2e-deadline', options: { requestDeadlineMs: 300 } });
  host.addSession('ses_fast', {
    title: 'fast',
    brain: async (ctx, messages) => {
      for (const message of messages) {
        const request_id = /Async request (req_\S+)/.exec(message.text)?.[1];
        if (request_id) await ctx.call('opencrew_answer', { request_id, text: 'FAST-ANSWER' });
      }
    },
  });
  host.addSession('ses_slow', { title: 'slow' });
  const receipt = await host.call('opencrew_dispatch', { to: ['ses_fast', 'ses_slow'], text: 'Status?' }, { sessionID: MANAGER });
  const dispatchId = /Dispatch (dsp_\S+) created/.exec(receipt)?.[1];
  assert(dispatchId, receipt);
  await host.until(() => managerMail(host, /still waiting/).length === 1, { what: 'the deadline notice' });
  await delay(400);
  await host.settle();
  const notices = managerMail(host, new RegExp(`Dispatch ${dispatchId}`));
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /1\/2 request\(s\) answered[\s\S]*to ses_slow: no answer yet[\s\S]*FAST-ANSWER/);

  // The late answer settles the dispatch: one more wake, with every answer.
  const slowRequest = host.row(`SELECT request_id FROM request_items WHERE dispatch_id=? AND to_session='ses_slow'`, dispatchId).request_id;
  await host.call('opencrew_answer', { request_id: slowRequest, text: 'SLOW-ANSWER' }, { sessionID: 'ses_slow' });
  await host.settle();
  const all = managerMail(host, new RegExp(`Dispatch ${dispatchId}`));
  assert.equal(all.length, 2);
  assert.match(all[1].text, /is settled: 2\/2[\s\S]*FAST-ANSWER[\s\S]*SLOW-ANSWER/);
});

test('a request that fails admission after dispatch still settles the dispatch and wakes the sender', async t => {
  const host = await setup(t, { label: 'e2e-admission-failed' });
  host.addSession('ses_gone', { title: 'gone' });
  host.fault(input => input.sessionID === 'ses_gone', 'refuse', 1);
  const receipt = await host.call('opencrew_dispatch', { to: ['ses_gone'], text: 'Anyone there?' }, { sessionID: MANAGER });
  assert.match(receipt, /admission pending/);
  host.archive('ses_gone'); // the retry fails for good
  host.skipBackoff();
  await host.until(() => managerMail(host, /is settled: 0\/1/).length === 1, { what: 'the settled notice' });
  assert.match(managerMail(host, /is settled/)[0].text, /could not be admitted/);
});

test('a hire that fails after OpenCode created the session answers briefly and says not to retry', async t => {
  const host = await setup(t, { label: 'e2e-hire-fail' });
  host.onCreate = info => { info.agent = 'unexpected'; };
  const result = await host.call('opencrew_hire', { name: 'broken', mission: 'Do things.' }, { sessionID: MANAGER });
  assert.match(result, /^Error: OpenCode could not set up the new worker session, so no worker was hired and no mission was sent\. The unstarted session ses_worker\d+ was archived\. Do not retry the hire/);
  assert(!/did not retain/.test(result), 'the host detail stays in the log');
  assert.match(readFileSync(join(host.dataDir, 'opencrew.log'), 'utf8'), /hire of "broken" .* failed: OpenCode did not retain the requested worker agent or model/);
  assert.equal(host.row(`SELECT COUNT(*) n FROM workers`).n, 0);
});

test('a hung delivery to one session does not hold up mail to others, and nothing touches the mailbox after dispose', async t => {
  const host = await setup(t, { label: 'e2e-hang' });
  host.addSession('ses_stuck', { title: 'stuck' });
  host.addSession('ses_fine', { title: 'fine' });
  host.fault(input => input.sessionID === 'ses_stuck', 'refuse', 1);
  host.fault(input => input.sessionID === 'ses_stuck', 'hang', 1);
  host.fault(input => input.sessionID === 'ses_fine', 'refuse', 1);
  await host.call('opencrew_send', { to: 'ses_stuck', text: 'first' }, { sessionID: MANAGER });
  await host.call('opencrew_send', { to: 'ses_fine', text: 'second' }, { sessionID: MANAGER });
  host.skipBackoff();
  await host.until(() => host.hung.length === 1, { what: 'the hung delivery' });
  await host.until(() => host.row(`SELECT status FROM mail WHERE to_session='ses_fine'`).status === 'delivered', { what: 'the other delivery' });
  assert.equal(host.row(`SELECT status FROM mail WHERE to_session='ses_stuck'`).status, 'delivering');
  // Only one delivery to the stuck session was started.
  assert.equal(host.syntheticCalls.filter(c => c.sessionID === 'ses_stuck').length, 2);

  await host.stopAll();
  host.hung.splice(0).forEach(resolve => resolve({}));
  await delay(100);
  const log = join(host.dataDir, 'opencrew.log');
  const text = existsSync(log) ? readFileSync(log, 'utf8') : '';
  assert(!/poller error|database is not open|delivery of .* failed: .*(closed|not open)/i.test(text), text.split('\n').slice(-5).join('\n'));
});

test('mail the host admitted but the mailbox could not record is recorded later and never sent twice', async t => {
  const host = await setup(t, { label: 'e2e-unrecorded' });
  host.addSession('ses_peer', { title: 'peer' });
  // The mailbox refuses to mark the row delivered, like a database that stays busy.
  host.mailbox.exec(`CREATE TRIGGER test_busy_mark BEFORE UPDATE OF status ON mail
    WHEN NEW.status='delivered' BEGIN SELECT RAISE(ABORT, 'database is locked'); END`);
  const receipt = await host.call('opencrew_send', { to: 'ses_peer', text: 'only once' }, { sessionID: MANAGER });
  assert.match(receipt, /admitted|delivered|accepted/i);
  const id = host.row(`SELECT id FROM mail WHERE to_session='ses_peer'`).id;
  assert.equal(host.row(`SELECT status FROM mail WHERE id=?`, id).status, 'delivering');
  // The lease runs out while the mailbox is still busy: nothing is sent again.
  host.expireLeases();
  await delay(200);
  host.skipBackoff();
  await delay(200);
  assert.equal(host.syntheticCalls.filter(c => c.sessionID === 'ses_peer').length, 1);
  host.mailbox.exec('DROP TRIGGER test_busy_mark');
  await host.until(() => host.row(`SELECT status FROM mail WHERE id=?`, id).status === 'delivered', { what: 'the admission to be recorded' });
  assert.equal(host.syntheticCalls.filter(c => c.sessionID === 'ses_peer').length, 1);
  assert.equal(host.inbox('ses_peer').length, 1);
  assert.match(readFileSync(join(host.dataDir, 'opencrew.log'), 'utf8'), /was admitted but not recorded yet: database is locked/);
});

test('ask, converse and broadcast with wait:false return at once and the answers still arrive once as messages', async t => {
  const host = await setup(t, { label: 'e2e-nowait' });
  for (const id of ['ses_asked', 'ses_talker', 'ses_crowd']) host.addSession(id, { title: id });
  const started = Date.now();
  const asked = await host.call('opencrew_ask', { to: 'ses_asked', text: 'What is the port?', wait: false }, { sessionID: MANAGER });
  const conversed = await host.call('opencrew_converse', { to: 'ses_talker', text: 'Which branch?', wait: false }, { sessionID: MANAGER });
  const broadcast = await host.call('opencrew_broadcast', { to: ['ses_crowd'], text: 'Any blockers?', wait: false }, { sessionID: MANAGER });
  assert(Date.now() - started < 3000, 'none of the calls waited');
  assert.match(asked, /You are not waiting: its answer is sent to you once as a message/);
  assert.match(conversed, /You are not waiting/);
  assert.match(broadcast, /sent, not waiting/);

  const askId = /ask (sl_\S+):/.exec(asked)[1];
  const talk = /Conversation (cnv_\S+):/.exec(conversed)[1];
  const crowd = /\[(cnv_\S+)\]/.exec(broadcast)[1];
  await host.call('opencrew_send', { to: MANAGER, reply_to: askId, text: 'Port 8080.' }, { sessionID: 'ses_asked' });
  await host.call('opencrew_final', { conversation_id: talk, text: 'Use main.' }, { sessionID: 'ses_talker' });
  await host.call('opencrew_final', { conversation_id: crowd, text: 'None.' }, { sessionID: 'ses_crowd' });
  await host.settle();
  assert.equal(managerMail(host, /Late answer to your question[\s\S]*Port 8080\./).length, 1);
  assert.equal(managerMail(host, /Late final answer[\s\S]*Use main\./).length, 1);
  assert.equal(managerMail(host, /Late final answer[\s\S]*None\./).length, 1);
});

// End-to-end tests of the core OpenCrew loop: a manager hires a worker,
// assigns a task, the worker does it and the result comes back to the
// manager. Each test drives the real plugin against a simulated OpenCode host
// (test/messaging/e2e-host.js) and checks the outcome from the mailbox and
// from what each session actually received.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ASSIGNMENT, ATTEMPT, createHost, diligentWorker, recordingManager } from './e2e-host.js';

const MANAGER = 'ses_manager';

async function hire(host, name, mission = `You are ${name}.`) {
  const content = await host.call('opencrew_hire', { name, mission }, { sessionID: MANAGER });
  const id = /\((ses_worker\d+),/.exec(content)?.[1];
  assert(id, `hire failed: ${content}`);
  return id;
}

async function assign(host, worker, text, extra = {}) {
  const content = await host.call('opencrew_assign', { worker, text, ...extra }, { sessionID: MANAGER });
  const assignment = /Assignment (asg_\S+) attempt (att_\S+)/.exec(content);
  assert(assignment, `assign failed: ${content}`);
  return { content, assignmentId: assignment[1], attemptId: assignment[2] };
}

function reportsTo(host, session, state) {
  return host.inbox(session, 'assignment_report')
    .filter(m => state === undefined || new RegExp(`State: ${state}\\b`).test(m.text));
}

function assignmentStatus(host, assignmentId) {
  return host.row(`SELECT status FROM assignments WHERE id=?`, assignmentId)?.status;
}

async function setup(t, options = {}) {
  const host = await createHost(t, options);
  const received = [];
  host.addSession(MANAGER, { title: 'Manager', brain: recordingManager(received) });
  host.brainFor = () => diligentWorker();
  await host.start();
  return { host, received };
}

test('happy path: hire, assign, the worker submits and the manager is woken once with the result', async t => {
  const { host } = await setup(t, { label: 'e2e-happy' });
  const worker = await hire(host, 'parser');
  const { assignmentId, attemptId } = await assign(host, 'parser', 'Write the parser.');
  await host.until(() => assignmentStatus(host, assignmentId) === 'submitted', { what: 'submission' });
  await host.settle();

  // The worker saw its mission and exactly one copy of the task.
  assert.equal(host.inbox(worker, 'hire_mission').length, 1);
  assert.equal(host.inbox(worker, 'task').length, 1);
  // The manager was woken once, with the result inline, and not for picked_up.
  const reports = reportsTo(host, MANAGER);
  assert.equal(reports.length, 1);
  assert.match(reports[0].text, /State: submitted/);
  assert.match(reports[0].text, new RegExp(`DONE: [\\s\\S]*Write the parser`));
  assert.equal(ATTEMPT.exec(reports[0].text)[1], attemptId);
  assert.equal(ASSIGNMENT.exec(reports[0].text)[1], assignmentId);

  const review = await host.call('opencrew_assignment', { assignment_id: assignmentId, action: 'review', attempt_id: attemptId, decision: 'accepted' }, { sessionID: MANAGER });
  assert.match(review, /decision=accepted/);
  assert.equal(assignmentStatus(host, assignmentId), 'accepted');
  assert.equal(host.toolErrors.length, 0);
});

test('a hire mid-turn holds the mission and the worker gets it with its first task in one wake', async t => {
  const { host } = await setup(t, { label: 'e2e-held-mission' });
  // The manager is mid-turn, as it is whenever a real model calls a tool.
  host.session(MANAGER).info.time.busy = Date.now() + 60_000;
  const content = await host.call('opencrew_hire', { name: 'parser', mission: 'You parse logs.' }, { sessionID: MANAGER });
  assert.match(content, /held: it goes out with your first opencrew_assign/);
  const worker = /\((ses_worker\d+),/.exec(content)[1];
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(host.inbox(worker).length, 0, 'nothing reached the worker before its task');

  const { assignmentId } = await assign(host, 'parser', 'Write the parser.');
  await host.until(() => assignmentStatus(host, assignmentId) === 'submitted', { what: 'submission' });
  const inbox = host.inbox(worker);
  assert.equal(inbox.length, 1, 'one message: mission and task together');
  assert.equal(inbox[0].kind, 'task');
  assert.match(inbox[0].text, /Initial worker mission[\s\S]*You parse logs\.[\s\S]*TRACKED ASSIGNMENT[\s\S]*Write the parser\./);
  assert.equal(host.session(worker).turns >= 1, true);
  assert.equal(host.row(`SELECT status FROM mail WHERE kind='hire_mission'`).status, 'delivered');
});

test('hire with a task: one call hires and assigns, and the worker starts once with both', async t => {
  const { host } = await setup(t, { label: 'e2e-hire-task' });
  host.session(MANAGER).info.time.busy = Date.now() + 60_000;
  const content = await host.call('opencrew_hire', { name: 'parser', mission: 'You parse logs.', task: 'Write the parser.' }, { sessionID: MANAGER });
  assert.match(content, /Hired standalone worker "parser"[\s\S]*held[\s\S]*\nFirst task: Assignment (asg_\S+) attempt (att_\S+)/);
  const [, assignmentId, attemptId] = /Assignment (asg_\S+) attempt (att_\S+)/.exec(content);
  const worker = /\((ses_worker\d+),/.exec(content)[1];
  await host.until(() => assignmentStatus(host, assignmentId) === 'submitted', { what: 'submission' });
  const inbox = host.inbox(worker);
  assert.equal(inbox.length, 1, 'one wake: mission and task together');
  assert.match(inbox[0].text, /You parse logs\.[\s\S]*TRACKED ASSIGNMENT[\s\S]*Write the parser\./);
  assert.equal(ATTEMPT.exec(reportsTo(host, MANAGER, 'submitted')[0].text)[1], attemptId);
  assert.equal(host.toolErrors.length, 0);
});

test('hire with a task needs no mission, and a bad task or a refused hire assigns nothing', async t => {
  const { host } = await setup(t, { label: 'e2e-hire-task-edges' });
  const content = await host.call('opencrew_hire', { name: 'quick', task: 'Count the lines.' }, { sessionID: MANAGER });
  assert.match(content, /First task: Assignment asg_/);
  const worker = /\((ses_worker\d+),/.exec(content)[1];
  await host.until(() => reportsTo(host, MANAGER, 'submitted').length === 1, { what: 'the report' });
  assert.match(host.inbox(worker, 'hire_mission')[0]?.text ?? host.inbox(worker)[0].text, /Your first tracked task follows\./);

  assert.match(await host.call('opencrew_hire', { name: 'empty', mission: 'm', task: '  ' }, { sessionID: MANAGER }), /task must be the text/);
  assert.equal(host.row(`SELECT COUNT(*) n FROM workers WHERE name='empty'`).n, 0);
  const dupe = await host.call('opencrew_hire', { name: 'quick', mission: 'm', task: 'Again.' }, { sessionID: MANAGER });
  assert.match(dupe, /already has an active worker named "quick"/);
  assert.doesNotMatch(dupe, /First task/);
  assert.equal(host.row(`SELECT COUNT(*) n FROM assignments`).n, 1);
});

test('a held mission goes out on its own when the hiring turn ends without a task', async t => {
  const { host } = await setup(t, { label: 'e2e-held-release' });
  const manager = host.session(MANAGER);
  manager.info.time.busy = Date.now() + 60_000;
  const worker = await hire(host, 'idle-hire');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(host.inbox(worker).length, 0);
  manager.info.time.idle = manager.info.time.busy + 1;
  await host.until(() => host.inbox(worker, 'hire_mission').length === 1, { what: 'mission after the turn' });
  assert.match(host.inbox(worker, 'hire_mission')[0].text, /You are idle-hire\./);
});

test('a manager session started without an agent (opencode run without --agent) can hire and assign', async t => {
  const { host } = await setup(t, { label: 'e2e-no-agent' });
  // OpenCode stores no agent on such a session; its tool calls run as the default agent.
  delete host.session(MANAGER).info.agent;
  await hire(host, 'parser');
  const { assignmentId } = await assign(host, 'parser', 'Write the parser.');
  await host.until(() => assignmentStatus(host, assignmentId) === 'submitted', { what: 'submission' });
  assert.equal(reportsTo(host, MANAGER, 'submitted').length, 1);
});

test('hiring the same name twice at once creates one worker and one mission', async t => {
  const { host } = await setup(t, { label: 'e2e-hire-race' });
  const results = await Promise.all([1, 2, 3].map(() =>
    host.call('opencrew_hire', { name: 'solo', mission: 'Only one of me.' }, { sessionID: MANAGER })));
  assert.equal(results.filter(r => /Hired standalone worker/.test(r)).length, 1, results.join('\n'));
  assert.equal(host.row(`SELECT COUNT(*) n FROM workers WHERE name='solo' AND status='active'`).n, 1);
  assert.equal(host.row(`SELECT COUNT(*) n FROM mail WHERE kind='hire_mission'`).n, 1);
  // Sessions created by the losing hires were archived, never given a mission.
  const extra = [...host.sessions.values()].filter(s => s.info.id.startsWith('ses_worker') && !s.info.time.archived);
  assert.equal(extra.length, 1);
  assert.equal(extra[0].inbox.length, 1);
});

test('concurrent tasks across several workers all come back exactly once', async t => {
  const { host } = await setup(t, { label: 'e2e-concurrent' });
  const workers = await Promise.all(['w1', 'w2', 'w3'].map(name => hire(host, name)));
  const jobs = await Promise.all(['w1', 'w2', 'w3'].flatMap(name =>
    [1, 2].map(n => assign(host, name, `Task ${n} for ${name}`))));
  await host.until(() => jobs.every(job => assignmentStatus(host, job.assignmentId) === 'submitted'), { what: 'all submissions' });
  await host.settle();
  for (const worker of workers) assert.equal(host.inbox(worker, 'task').length, 2);
  const reports = reportsTo(host, MANAGER, 'submitted');
  assert.equal(reports.length, 6);
  assert.deepEqual(new Set(reports.map(r => ATTEMPT.exec(r.text)[1])), new Set(jobs.map(j => j.attemptId)));
  for (const job of jobs) {
    const report = reports.find(r => r.text.includes(job.attemptId));
    assert.match(report.text, new RegExp(`Task \\d for w\\d`));
  }
  assert.equal(host.row(`SELECT COUNT(*) n FROM assignment_outbox WHERE kind IN ('nudge','stall')`).n, 0);
});

test('a lost delivery receipt is retried with the same message ID and the worker sees the task once', async t => {
  const { host } = await setup(t, { label: 'e2e-lost-receipt' });
  const worker = await hire(host, 'dup');
  await host.settle();
  host.fault(input => input.metadata?.kind === 'task', 'lose-receipt');
  host.fault(input => input.metadata?.kind === 'assignment_report', 'lose-receipt');
  const { assignmentId, content } = await assign(host, 'dup', 'Count to three.');
  assert.match(content, /Admission: pending/);
  await host.until(() => assignmentStatus(host, assignmentId) === 'submitted', { what: 'submission' });
  await host.settle();
  const taskCalls = host.syntheticCalls.filter(c => c.metadata?.kind === 'task');
  assert(taskCalls.length >= 2, 'the task delivery was retried');
  assert.equal(new Set(taskCalls.map(c => c.id)).size, 1, 'every retry reused one native message ID');
  assert.equal(host.inbox(worker, 'task').length, 1);
  assert.equal(host.session(worker).turns, 2, 'one turn for the mission, one for the task');
  assert.equal(reportsTo(host, MANAGER, 'submitted').length, 1);
  assert.equal(host.row(`SELECT status FROM assignment_outbox WHERE kind='assignment'`).status, 'admitted');
});

test('replayed tool calls do not duplicate assignments, reports or wakes', async t => {
  const { host } = await setup(t, { label: 'e2e-replay' });
  const worker = await hire(host, 'replay');
  host.session(worker).brain = async (ctx, messages) => {
    for (const message of messages.filter(m => m.kind === 'task')) {
      const attempt_id = ATTEMPT.exec(message.text)[1];
      const ids = { callID: 'call_pick', messageID: 'msg_pick' };
      await ctx.call('opencrew_report', { attempt_id, state: 'picked_up' }, ids);
      await ctx.call('opencrew_report', { attempt_id, state: 'picked_up' }, ids);
      const submit = { callID: 'call_submit', messageID: 'msg_submit' };
      await ctx.call('opencrew_report', { attempt_id, state: 'submitted', text: 'RESULT' }, submit);
      // The host replays the same call, and the model also submits again.
      assert.match(await ctx.call('opencrew_report', { attempt_id, state: 'submitted', text: 'RESULT' }, submit), /already produced that report/);
      assert.match(await ctx.call('opencrew_report', { attempt_id, state: 'submitted', text: 'RESULT AGAIN' }), /already submitted/);
    }
  };
  const ids = { sessionID: MANAGER, id: 'call_assign', messageID: 'msg_assign' };
  const first = await host.call('opencrew_assign', { worker: 'replay', text: 'Do it once.' }, ids);
  const second = await host.call('opencrew_assign', { worker: 'replay', text: 'Do it once.' }, ids);
  assert.match(second, /already produced that attempt/);
  assert.equal(/attempt (att_\S+)/.exec(first)[1], /attempt (att_\S+)/.exec(second)[1]);
  await host.until(() => reportsTo(host, MANAGER, 'submitted').length === 1, { what: 'the report' });
  await host.settle();
  assert.equal(host.row(`SELECT COUNT(*) n FROM assignments`).n, 1);
  assert.equal(host.inbox(worker, 'task').length, 1);
  assert.equal(host.row(`SELECT COUNT(*) n FROM assignment_reports WHERE applied=1`).n, 2);
  assert.equal(reportsTo(host, MANAGER).length, 1);
  assert.equal(host.toolErrors.length, 0, host.toolErrors.map(e => e.error.stack).join('\n'));
});

test('transient host refusals are retried until the task and the report get through', async t => {
  const { host } = await setup(t, { label: 'e2e-transient' });
  const worker = await hire(host, 'flaky');
  await host.settle();
  host.fault(input => input.metadata?.kind === 'task', 'refuse', 3);
  host.fault(input => input.metadata?.kind === 'assignment_report' && /State: submitted/.test(input.text), 'refuse', 2);
  const { assignmentId } = await assign(host, 'flaky', 'Survive the outage.');
  await host.until(() => reportsTo(host, MANAGER, 'submitted').length === 1, { timeout: 10_000, what: 'the report after retries' });
  await host.settle();
  assert.equal(assignmentStatus(host, assignmentId), 'submitted');
  assert.equal(host.inbox(worker, 'task').length, 1);
  assert.equal(host.syntheticCalls.filter(c => c.metadata?.kind === 'task').length, 4);
  assert.equal(host.row(`SELECT COUNT(*) n FROM assignment_outbox WHERE kind IN ('nudge','stall')`).n, 0);
});

test('a restart while the host refuses delivery: the task is delivered by the next process', async t => {
  const { host } = await setup(t, { label: 'e2e-restart-pending' });
  const worker = await hire(host, 'patient');
  await host.settle();
  host.fault(input => input.metadata?.kind === 'task', 'refuse', Infinity);
  const { assignmentId } = await assign(host, 'patient', 'Wait for the restart.');
  await host.stop();
  host.faults.length = 0;
  await host.start();
  host.skipBackoff();
  await host.until(() => assignmentStatus(host, assignmentId) === 'submitted', { what: 'submission after restart' });
  await host.settle();
  assert.equal(host.inbox(worker, 'task').length, 1);
  assert.equal(reportsTo(host, MANAGER, 'submitted').length, 1);
});

test('a restart before the result reaches the manager: the report is delivered once by the next process', async t => {
  const { host } = await setup(t, { label: 'e2e-restart-report' });
  const worker = await hire(host, 'reporter');
  await host.settle();
  host.fault(input => input.metadata?.kind === 'assignment_report', 'refuse', Infinity);
  const { assignmentId } = await assign(host, 'reporter', 'Finish before the crash.');
  await host.until(() => assignmentStatus(host, assignmentId) === 'submitted', { what: 'submission' });
  await host.until(() => !host.session(worker).running);
  await host.stop();
  assert.equal(reportsTo(host, MANAGER).length, 0);
  host.faults.length = 0;
  await host.start();
  host.skipBackoff();
  await host.until(() => reportsTo(host, MANAGER, 'submitted').length === 1, { what: 'the report after restart' });
  await host.settle();
  assert.equal(reportsTo(host, MANAGER).length, 1);
});

test('a crash in the middle of a delivery: the next process reconciles it without a second copy', async t => {
  const { host } = await setup(t, { label: 'e2e-crash-delivery' });
  const worker = await hire(host, 'crash');
  await host.settle();
  host.session(worker).disabled = true; // the crashed process never ran the turn
  host.fault(input => input.metadata?.kind === 'task', 'hang');
  const pending = host.call('opencrew_assign', { worker: 'crash', text: 'Survive the crash.' }, { sessionID: MANAGER });
  pending.catch(() => {});
  await host.until(() => host.syntheticCalls.some(c => c.metadata?.kind === 'task'), { what: 'the hung delivery' });
  await host.stop();
  assert.equal(host.row(`SELECT status FROM mail WHERE kind='task'`).status, 'delivering');
  await host.start();
  host.expireLeases(); // the lease of the dead process runs out
  await host.until(() => host.row(`SELECT status FROM mail WHERE kind='task'`).status === 'delivered', { what: 'redelivery' });
  const s = host.session(worker);
  s.disabled = false;
  host.wake(s);
  const assignmentId = host.row(`SELECT id FROM assignments`).id;
  await host.until(() => assignmentStatus(host, assignmentId) === 'submitted', { what: 'submission' });
  await host.settle();
  assert.equal(new Set(host.syntheticCalls.filter(c => c.metadata?.kind === 'task').map(c => c.id)).size, 1);
  assert.equal(host.inbox(worker, 'task').length, 1);
  assert.equal(reportsTo(host, MANAGER, 'submitted').length, 1);
});

test('a worker that ends its turn without reporting gets one reminder and then reports', async t => {
  const { host } = await setup(t, { label: 'e2e-forgetful' });
  const worker = await hire(host, 'forgetful');
  host.session(worker).brain = async (ctx, messages) => {
    for (const message of messages) {
      const attempt_id = ATTEMPT.exec(message.text)?.[1];
      if (message.kind === 'task') await ctx.call('opencrew_report', { attempt_id, state: 'picked_up' });
      // It did the work but forgot to submit, until reminded.
      if (message.kind === 'assignment_nudge') {
        assert.match(message.text, /REMINDER/);
        await ctx.call('opencrew_report', { attempt_id, state: 'submitted', text: 'DONE after reminder' });
      }
    }
  };
  const { assignmentId } = await assign(host, 'forgetful', 'Do the thing.');
  await host.until(() => assignmentStatus(host, assignmentId) === 'submitted', { what: 'submission after a reminder' });
  await host.settle();
  assert.equal(host.inbox(worker, 'assignment_nudge').length, 1);
  assert.equal(reportsTo(host, MANAGER).length, 1);
  assert.match(reportsTo(host, MANAGER)[0].text, /DONE after reminder/);
  // Nothing else happens later.
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(host.inbox(worker, 'assignment_nudge').length, 1);
  assert.equal(reportsTo(host, MANAGER).length, 1);
});

test('a worker that never runs: one reminder, one stall notice (across a restart), then a handoff completes the work', async t => {
  const { host } = await setup(t, { label: 'e2e-dead-worker' });
  const dead = await hire(host, 'dead');
  await hire(host, 'backup');
  await host.settle();
  host.session(dead).brain = null; // the wake is lost or the session is wedged
  const { assignmentId, attemptId } = await assign(host, 'dead', 'Important work.');
  await host.until(() => host.inbox(dead, 'assignment_nudge').length === 1, { what: 'the reminder' });
  await host.restart();
  await host.until(() => host.inbox(MANAGER, 'assignment_report').some(m => /STALLED ASSIGNMENT/.test(m.text)), { what: 'the stall notice' });
  const notice = host.inbox(MANAGER, 'assignment_report').find(m => /STALLED ASSIGNMENT/.test(m.text));
  assert.match(notice.text, new RegExp(attemptId));
  assert.match(notice.text, /went idle twice/);
  // Still open; the manager decides.
  assert.equal(assignmentStatus(host, assignmentId), 'open');
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(host.inbox(dead, 'assignment_nudge').length, 1, 'only one reminder');
  assert.equal(host.inbox(MANAGER, 'assignment_report').length, 1, 'only one stall notice');

  const backup = host.row(`SELECT session_id FROM workers WHERE name='backup'`).session_id;
  const handoff = await host.call('opencrew_assign', {
    worker: backup, text: 'Important work.', handoff_of: attemptId, handoff_reason: 'The first worker stalled.',
  }, { sessionID: MANAGER });
  assert.match(handoff, /Handoff recorded/);
  assert.equal(assignmentStatus(host, assignmentId), 'closed');
  await host.until(() => reportsTo(host, MANAGER, 'submitted').length === 1, { what: 'the backup result' });
  await host.settle();
  assert.equal(host.inbox(backup, 'task').length, 1);
});

test('a stalled attempt can be retried on the same worker', async t => {
  const { host } = await setup(t, { label: 'e2e-stall-retry' });
  const worker = await hire(host, 'sleepy');
  await host.settle();
  const s = host.session(worker);
  const diligent = s.brain;
  s.brain = null;
  const { attemptId } = await assign(host, 'sleepy', 'Wake up.');
  await host.until(() => host.inbox(MANAGER, 'assignment_report').some(m => /STALLED/.test(m.text)), { what: 'the stall notice' });
  s.brain = diligent;
  s.queue.length = 0; // the old messages were lost with the wedged session
  const retry = await host.call('opencrew_assign', { worker: 'sleepy', text: 'Wake up.', retry_of: attemptId }, { sessionID: MANAGER });
  assert.match(retry, /revision 2/);
  await host.until(() => reportsTo(host, MANAGER, 'submitted').length === 1, { what: 'the retried result' });
});

test('an archived worker: the undeliverable task is reported to the manager once', async t => {
  const { host } = await setup(t, { label: 'e2e-archived' });
  const worker = await hire(host, 'gone');
  await host.settle();
  host.fault(input => input.metadata?.kind === 'task', 'refuse');
  const { attemptId } = await assign(host, 'gone', 'Too late.');
  host.archive(worker);
  host.skipBackoff();
  await host.until(() => host.inbox(MANAGER, 'assignment_report').some(m => /STALLED/.test(m.text)), { what: 'the stall notice' });
  const notice = host.inbox(MANAGER, 'assignment_report')[0];
  assert.match(notice.text, new RegExp(attemptId));
  assert.match(notice.text, /could not be delivered|archived/);
  await new Promise(resolve => setTimeout(resolve, 800));
  assert.equal(host.inbox(MANAGER, 'assignment_report').length, 1);
});

test('a worker session that disappears after admission is reported to the manager', async t => {
  const { host } = await setup(t, { label: 'e2e-missing' });
  const worker = await hire(host, 'vanish');
  await host.settle();
  host.session(worker).brain = null;
  const { attemptId } = await assign(host, 'vanish', 'Vanish.');
  await host.until(() => host.row(`SELECT status FROM assignment_outbox WHERE kind='assignment'`).status === 'admitted');
  host.remove(worker);
  await host.until(() => host.inbox(MANAGER, 'assignment_report').some(m => /STALLED/.test(m.text)), { what: 'the stall notice' });
  assert.match(host.inbox(MANAGER, 'assignment_report')[0].text, /no longer exists/);
  assert.match(host.inbox(MANAGER, 'assignment_report')[0].text, new RegExp(attemptId));
});

test('a busy worker or one waiting on its own requests is never reminded', async t => {
  const { host } = await setup(t, { label: 'e2e-not-stalled' });
  host.addSession('ses_peer', { title: 'Peer' });
  const slow = await hire(host, 'slow');
  const waiter = await hire(host, 'waiter');
  await host.settle();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  host.session(slow).brain = async (ctx, messages) => {
    for (const message of messages.filter(m => m.kind === 'task')) {
      const attempt_id = ATTEMPT.exec(message.text)[1];
      await ctx.call('opencrew_report', { attempt_id, state: 'picked_up' });
      await gate; // a long turn
      await ctx.call('opencrew_report', { attempt_id, state: 'submitted', text: 'slow result' });
    }
  };
  let waiterAttempt;
  host.session(waiter).brain = async (ctx, messages) => {
    for (const message of messages) {
      if (message.kind === 'task') {
        waiterAttempt = ATTEMPT.exec(message.text)[1];
        await ctx.call('opencrew_report', { attempt_id: waiterAttempt, state: 'picked_up' });
        await ctx.call('opencrew_dispatch', { to: ['ses_peer'], text: 'What is the answer?' });
      } else if (/Dispatch \S+ is settled/.test(message.text)) {
        await ctx.call('opencrew_report', { attempt_id: waiterAttempt, state: 'submitted', text: 'answer was 42' });
      }
    }
  };
  await assign(host, 'slow', 'Take your time.');
  await assign(host, 'waiter', 'Ask the peer.');
  await new Promise(resolve => setTimeout(resolve, 900)); // more than two stall windows
  assert.equal(host.row(`SELECT COUNT(*) n FROM assignment_outbox WHERE kind IN ('nudge','stall')`).n, 0);
  release();
  const request = host.inbox('ses_peer')[0];
  const request_id = /request (\S+)/i.exec(request.text)?.[1] ?? /"request_id": "([^"]+)"/.exec(request.text)[1];
  await host.call('opencrew_answer', { request_id, text: '42' }, { sessionID: 'ses_peer' });
  await host.until(() => reportsTo(host, MANAGER, 'submitted').length === 2, { what: 'both results' });
  assert.equal(host.row(`SELECT COUNT(*) n FROM assignment_outbox WHERE kind IN ('nudge','stall')`).n, 0);
});

test('a worker whose long wait just ended is not reminded while the news is on its way', async t => {
  const { host } = await setup(t, { label: 'e2e-wait-ended', stallAfterMs: 1_000 });
  host.addSession('ses_peer', { title: 'Peer' });
  const waiter = await hire(host, 'waiter');
  await host.settle();
  let attemptId;
  host.session(waiter).brain = async (ctx, messages) => {
    for (const message of messages) {
      if (message.kind === 'task') {
        attemptId = ATTEMPT.exec(message.text)[1];
        await ctx.call('opencrew_report', { attempt_id: attemptId, state: 'picked_up' });
        await ctx.call('opencrew_dispatch', { to: ['ses_peer'], text: 'What is the answer?' });
      } else if (/Dispatch \S+ is settled/.test(message.text)) {
        await ctx.call('opencrew_report', { attempt_id: attemptId, state: 'submitted', text: 'answer was 42' });
      }
    }
  };
  await assign(host, 'waiter', 'Ask the peer.');
  await host.until(() => host.inbox('ses_peer').length === 1, { what: 'the request' });
  // The worker waits idle for longer than a stall window: that is expected.
  // (Three windows would end the wait, so a slow machine needs room here.)
  await new Promise(resolve => setTimeout(resolve, 1_200));
  // The settle notice is refused a few times, so it sits in the mailbox while
  // the stall watch runs with the worker idle and no longer waiting.
  host.fault(input => input.sessionID === waiter && /is settled/.test(input.text), 'refuse', 4);
  const request = host.inbox('ses_peer')[0];
  const request_id = /request (\S+)/i.exec(request.text)?.[1] ?? /"request_id": "([^"]+)"/.exec(request.text)[1];
  await host.call('opencrew_answer', { request_id, text: '42' }, { sessionID: 'ses_peer' });
  await host.until(() => reportsTo(host, MANAGER, 'submitted').length === 1, { what: 'the result', timeout: 10_000 });
  assert.equal(host.row(`SELECT COUNT(*) n FROM assignment_outbox WHERE kind IN ('nudge','stall')`).n, 0);
});

test('no reminder in the moment between mail arriving and the turn it starts', async t => {
  const { host } = await setup(t, { label: 'e2e-mail-arrived', stallAfterMs: 800 });
  const worker = await hire(host, 'reader');
  await host.settle();
  host.session(worker).brain = async () => {};
  await assign(host, 'reader', 'Read it.');
  await host.settle();
  await new Promise(resolve => setTimeout(resolve, 500));
  host.session(worker).disabled = true;       // the message arrives, its turn has not started
  await host.call('opencrew_send', { to: worker, text: 'One more thing.' }, { sessionID: MANAGER });
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(host.row(`SELECT COUNT(*) n FROM assignment_outbox WHERE kind='nudge'`).n, 0);
  await host.until(() => host.row(`SELECT COUNT(*) n FROM assignment_outbox WHERE kind='nudge'`).n === 1, { what: 'the reminder, once nothing came of it' });
});

test('a blocked worker wakes the manager once, and a retry with clarification completes', async t => {
  const { host } = await setup(t, { label: 'e2e-blocked' });
  const worker = await hire(host, 'asker');
  host.session(worker).brain = async (ctx, messages) => {
    for (const message of messages.filter(m => m.kind === 'task')) {
      const attempt_id = ATTEMPT.exec(message.text)[1];
      await ctx.call('opencrew_report', { attempt_id, state: 'picked_up' });
      if (/revision 1/.test(message.text)) await ctx.call('opencrew_report', { attempt_id, state: 'blocked', text: 'Which file?' });
      else await ctx.call('opencrew_report', { attempt_id, state: 'submitted', text: 'Edited a.txt' });
    }
  };
  const { attemptId } = await assign(host, 'asker', 'Edit the file.');
  await host.until(() => reportsTo(host, MANAGER, 'blocked').length === 1, { what: 'the blocked report' });
  assert.match(reportsTo(host, MANAGER, 'blocked')[0].text, /Which file\?/);
  await host.call('opencrew_assign', { worker: 'asker', text: 'Edit a.txt.', retry_of: attemptId }, { sessionID: MANAGER });
  await host.until(() => reportsTo(host, MANAGER, 'submitted').length === 1, { what: 'the result' });
  await host.settle();
  assert.equal(reportsTo(host, MANAGER).length, 2);
  assert.equal(host.row(`SELECT COUNT(*) n FROM assignment_outbox WHERE kind IN ('nudge','stall')`).n, 0);
});

test('two OpenCode windows on one mailbox deliver every pending message exactly once', async t => {
  const { host } = await setup(t, { label: 'e2e-two-windows' });
  const worker = await hire(host, 'shared');
  await host.settle();
  const otherDir = `${host.projectDir}-other`;
  const { mkdirSync } = await import('node:fs');
  mkdirSync(otherDir, { recursive: true });
  await host.start({ directory: otherDir });
  host.fault(input => input.metadata?.kind === 'task', 'refuse', 5);
  const jobs = [];
  for (let n = 1; n <= 5; n++) jobs.push(await assign(host, 'shared', `Job ${n}`));
  host.skipBackoff();
  await host.until(() => jobs.every(job => assignmentStatus(host, job.assignmentId) === 'submitted'), { timeout: 10_000, what: 'all jobs' });
  await host.settle();
  assert.equal(host.inbox(worker, 'task').length, 5);
  assert.equal(reportsTo(host, MANAGER, 'submitted').length, 5);
  for (const row of host.rows(`SELECT attempts FROM mail WHERE kind='task'`)) assert.equal(row.attempts, 2, 'one refused try, one delivery');
});

test('a worker waiting on a peer that never answers is reminded after three stall windows', async t => {
  const { host } = await setup(t, { label: 'e2e-wait-cap' });
  host.addSession('ses_silent', { title: 'Silent peer' });
  const worker = await hire(host, 'hopeful');
  await host.settle();
  host.session(worker).brain = async (ctx, messages) => {
    for (const message of messages) {
      const attempt_id = ATTEMPT.exec(message.text)?.[1];
      if (message.kind === 'task') await ctx.call('opencrew_dispatch', { to: ['ses_silent'], text: 'Anyone there?' });
      if (message.kind === 'assignment_nudge') await ctx.call('opencrew_report', { attempt_id, state: 'blocked', text: 'ses_silent never answered.' });
    }
  };
  const started = Date.now();
  await assign(host, 'hopeful', 'Ask the silent peer.');
  await host.until(() => reportsTo(host, MANAGER, 'blocked').length === 1, { what: 'the blocked report after a reminder' });
  assert(Date.now() - started >= 3 * 400, 'not reminded while the request was fresh');
  assert.equal(host.inbox(worker, 'assignment_nudge').length, 1);
  assert.match(reportsTo(host, MANAGER, 'blocked')[0].text, /never answered/);
});

test('a worker may submit without a separate picked_up, but not without results', async t => {
  const { host } = await setup(t, { label: 'e2e-direct-submit' });
  const worker = await hire(host, 'direct');
  const replies = [];
  host.session(worker).brain = async (ctx, messages) => {
    for (const message of messages.filter(m => m.kind === 'task')) {
      const attempt_id = ATTEMPT.exec(message.text)[1];
      replies.push(await ctx.call('opencrew_report', { attempt_id, state: 'submitted' }));
      replies.push(await ctx.call('opencrew_report', { attempt_id, state: 'submitted', text: 'the result' }));
    }
  };
  const { assignmentId } = await assign(host, 'direct', 'Just do it.');
  await host.until(() => assignmentStatus(host, assignmentId) === 'submitted', { what: 'submission' });
  await host.settle();
  assert.match(replies[0], /"text" is required for submitted/);
  assert.match(replies[1], /state=submitted/);
  assert.equal(reportsTo(host, MANAGER, 'submitted').length, 1);
  assert.match(reportsTo(host, MANAGER, 'submitted')[0].text, /the result/);
});

test('with OpenCode\'s build agent removed, a hire falls back to general, then to a role agent, and says so', async t => {
  const { host } = await setup(t);
  host.missingAgents = new Set(['build']);
  host.session(MANAGER).info.agent = 'plan';
  host.agentModes.general = 'subagent';
  const general = await host.call('opencrew_hire', { name: 'general', mission: 'You are general.' }, { sessionID: MANAGER, agent: 'plan' });
  assert.match(general, /agent general/);
  assert.match(general, /build agent is not available/);

  // Without general either (oh-my-opencode-slim removes it), the fixer stands in.
  host.missingAgents = new Set(['build', 'general']);
  const content = await host.call('opencrew_hire', { name: 'fallback', mission: 'You are fallback.' }, { sessionID: MANAGER, agent: 'plan' });
  const id = /\((ses_worker\d+),/.exec(content)?.[1];
  assert(id, content);
  assert.match(content, /agent opencrew-fixer/);
  assert.match(content, /build agent is not available/);
  assert.equal(host.session(id).info.agent, 'opencrew-fixer');
  assert(!host.session(id).info.permissions?.some(rule => rule.action === 'subagent'), 'the limits are only for plain workers on Build');

  // A named agent that is missing is refused with a clear message and creates nothing.
  const before = host.nextWorker;
  const refused = await host.call('opencrew_hire', { name: 'third', mission: 'x', agent: 'general' }, { sessionID: MANAGER, agent: 'plan' });
  assert.match(refused, /Agent general is not available in this project/);
  assert.equal(host.nextWorker, before, 'no session was created');

  // The worker hired as a role agent still takes tracked work.
  const { assignmentId } = await assign(host, 'fallback', 'Parse the file.');
  await host.until(() => assignmentStatus(host, assignmentId) === 'submitted', { what: 'submission' });
});

test('a hire without an agent runs as Build with general\'s limits and adds no note', async t => {
  const { host } = await setup(t);
  const content = await host.call('opencrew_hire', { name: 'plain', mission: 'You are plain.' }, { sessionID: MANAGER });
  assert.match(content, /agent build/);
  assert.doesNotMatch(content, /not available/);
  const id = /\((ses_worker\d+),/.exec(content)?.[1];
  assert.deepEqual(host.session(id).info.permissions.slice(-2), [
    { action: 'question', resource: '*', effect: 'deny' },
    { action: 'subagent', resource: '*', effect: 'deny' },
  ], 'it asks no questions and starts no subagents, like general, and these come last so they win');

  // Named, Build keeps its own rules: whoever names it chose it.
  const named = await host.call('opencrew_hire', { name: 'named', mission: 'You are named.', agent: 'build' }, { sessionID: MANAGER });
  const namedID = /\((ses_worker\d+),/.exec(named)?.[1];
  assert(!host.session(namedID).info.permissions?.some(rule => rule.action === 'subagent'));
});

test('a worker keeps the agent it was hired as when a message typed in its tab moved it to Build', async t => {
  const { host } = await setup(t);
  const hire = async (name, agent) => /\((ses_worker\d+),/.exec(await host.call('opencrew_hire', { name, mission: `You are ${name}.`, ...(agent ? { agent } : {}) }, { sessionID: MANAGER }))?.[1];
  const explorer = await hire('explorer', 'opencrew-explorer');
  const plain = await hire('plain');
  const planner = await hire('planner', 'plan');
  assert.equal(host.session(explorer).info.agent, 'opencrew-explorer');

  // OpenCrew's own messages leave every worker as it is.
  for (const id of [explorer, plain, planner]) assert.equal(await host.prompt(id, 'a task'), host.session(id).info.agent);
  assert.deepEqual(host.agentSwitches, []);

  // Desktop's chat box can't show a subagent: it says Build and switches the
  // worker to Build before the message. The worker goes back to its role.
  host.session(explorer).info.agent = 'build';
  assert.equal(await host.prompt(explorer), 'opencrew-explorer');
  assert.deepEqual(host.agentSwitches, [{ sessionID: explorer, agent: 'opencrew-explorer' }]);

  // A pick the box can show was made on purpose and stays.
  host.session(explorer).info.agent = 'plan';
  assert.equal(await host.prompt(explorer), 'plan');
  host.session(planner).info.agent = 'build';
  assert.equal(await host.prompt(planner), 'build', 'a worker hired as a primary agent shows in the box, so a switch from it is deliberate');
  host.session(plain).info.agent = 'plan';
  assert.equal(await host.prompt(plain), 'plan');
  assert.equal(host.agentSwitches.length, 1);

  // The manager is not a worker: nothing is kept for it.
  host.session(MANAGER).info.agent = 'build';
  assert.equal(await host.prompt(MANAGER), 'build');

  // A worker hired before agents were kept: its agent is recorded the first
  // time a message reaches it, then kept like any other.
  host.mailbox.prepare('DELETE FROM worker_agents WHERE session_id=?').run(explorer);
  host.session(explorer).info.agent = 'opencrew-explorer';
  await host.prompt(explorer, 'a task');
  host.session(explorer).info.agent = 'build';
  assert.equal(await host.prompt(explorer), 'opencrew-explorer');

  // An agent removed since the hire: the worker stays where it is.
  host.missingAgents = new Set(['opencrew-explorer']);
  host.session(explorer).info.agent = 'build';
  assert.equal(await host.prompt(explorer), 'build');
});

test('a hire whose mission is the whole job is told the mission is untracked; a short mission is not', async t => {
  const { host } = await setup(t, { label: 'e2e-untracked' });
  const long = await host.call('opencrew_hire', { name: 'investigator', mission: `Investigate the outage. ${'Read every log, list each error with its time and send me the result. '.repeat(8)}` }, { sessionID: MANAGER });
  assert.match(long, /The mission is untracked \(no report, review or stall notice\); give work you need back with opencrew_assign\./);
  const short = await host.call('opencrew_hire', { name: 'helper', mission: 'You help with the outage; tasks follow.' }, { sessionID: MANAGER });
  assert.match(short, /Hired standalone worker "helper"/);
  assert.doesNotMatch(short, /mission is untracked/);
});

test('a session that turned its stall watch off from the panel gets no reminder or stall notice', async t => {
  const { host } = await setup(t, { label: 'e2e-stall-off', panel: true });
  const reply = await host.panelCall('crewSettings', { manager: MANAGER, set: { stallAfterMs: 0 } });
  assert.equal(reply.status, 'ok', JSON.stringify(reply));
  const quiet = await hire(host, 'quiet');
  await host.settle();
  host.session(quiet).brain = null;
  await assign(host, 'quiet', 'Important work.');
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(host.inbox(quiet, 'assignment_nudge').length, 0, 'no reminder');
  assert.equal(host.inbox(MANAGER, 'assignment_report').filter(m => /STALLED/.test(m.text)).length, 0, 'no stall notice');
  await host.panelCall('crewSettings', { manager: MANAGER, reset: ['stallAfterMs'] });
  await host.until(() => host.inbox(quiet, 'assignment_nudge').length === 1, { what: 'the reminder once the default is back' });
});

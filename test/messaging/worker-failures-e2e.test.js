// A worker whose model call fails (out of credits, usage limit, unknown model)
// stops without a report. Its manager must hear about it once, with the error,
// instead of after two stall windows or never (an untracked hire mission).
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHost, diligentWorker, recordingManager } from './e2e-host.js';
import { describeModelError } from '../../src/messaging/worker-failures.js';

const MANAGER = 'ses_manager';
const OUT_OF_CREDITS = { type: 'provider.api', message: 'Insufficient credits for this model.', status: 402 };
const FREE_LIMIT = { type: 'provider.free-limit', message: 'Free usage limit reached.', status: 429, retryAfterMs: 50_253_000 };

function failing(error, { times = Infinity, then = null } = {}) {
  let left = times;
  return async (ctx, messages) => {
    if (left > 0) {
      left -= 1;
      throw Object.assign(new Error('model call failed'), { modelError: error });
    }
    if (then) await then(ctx, messages);
  };
}

async function setup(t, options = {}) {
  const host = await createHost(t, options);
  host.addSession(MANAGER, { title: 'Manager', brain: recordingManager([]) });
  return host;
}

async function hire(host, name, mission = `You are ${name}.`) {
  const content = await host.call('opencrew_hire', { name, mission }, { sessionID: MANAGER });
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

const managerMail = (host, pattern) => host.inbox(MANAGER).filter(m => pattern.test(m.text));

test('describeModelError gives one line with the status and the wait', () => {
  assert.equal(describeModelError(OUT_OF_CREDITS), 'Insufficient credits for this model (HTTP 402).');
  assert.equal(describeModelError(FREE_LIMIT), 'Free usage limit reached (HTTP 429). The provider says to retry in about 13 h 58 min.');
  assert.equal(describeModelError({ message: 'Model unavailable:\nopencode/x', retryAfterMs: 90_000 }), 'Model unavailable: opencode/x. The provider says to retry in about 2 min.');
  assert.equal(describeModelError(undefined), 'its last turn ended with an error.');
  assert.ok(describeModelError({ message: 'x'.repeat(2000) }).length < 300);
});

test('a tracked task whose worker model fails stalls at once with the error, with no reminder to the broken worker', async t => {
  const host = await setup(t, { label: 'e2e-fail-tracked', stallAfterMs: 60_000 });
  const log = [];
  // Fails on the task; after the manager retries, the same worker works.
  host.brainFor = () => failing(OUT_OF_CREDITS, { times: 1, then: diligentWorker({ log }) });
  await host.start();
  const worker = await hire(host, 'reader');
  const { assignmentId, attemptId } = await assign(host, 'reader', 'Read the gateway log.');

  await host.until(() => managerMail(host, /STALLED ASSIGNMENT/).length === 1, { what: 'the model-error stall notice' });
  const [notice] = managerMail(host, /STALLED ASSIGNMENT/);
  assert.match(notice.text, new RegExp(`STALLED ASSIGNMENT ${assignmentId}`));
  assert.match(notice.text, /model call failed, so its turn stopped/);
  assert.match(notice.text, /opencrew_set_model/);
  assert.match(notice.text, /Insufficient credits for this model \(HTTP 402\)\./);
  assert.match(notice.text, new RegExp(`"retry_of": "${attemptId}"`));
  // Long before the 60 s stall window, and the worker got no reminder.
  assert.equal(host.row(`SELECT COUNT(*) n FROM assignment_outbox WHERE kind='nudge'`).n, 0);
  assert.equal(host.row(`SELECT COUNT(*) n FROM worker_failures WHERE session_id=?`, worker).n, 1);
  // No second notice of any kind for the same failure.
  await delay(200);
  await host.settle();
  assert.equal(managerMail(host, /STALLED ASSIGNMENT|WORKER FAILED/).length, 1);

  // The stalled attempt can be retried on the same worker once its model works.
  const retry = await host.call('opencrew_assign', { worker, text: 'Read the gateway log.', retry_of: attemptId }, { sessionID: MANAGER });
  assert.match(retry, /Assignment .* attempt att_/);
  await host.until(() => host.row(`SELECT status FROM assignments WHERE id=?`, assignmentId)?.status === 'submitted', { what: 'the retried work' });
});

test('after the host event stream fails, the plugin subscribes again and still hears of a failed worker', async t => {
  const host = await setup(t, { label: 'e2e-fail-resubscribe', stallAfterMs: 60_000 });
  host.brainFor = () => failing(OUT_OF_CREDITS);
  await host.start();
  const subscribed = host.subscriptions;
  assert(subscribed >= 1, 'the plugin follows host events');
  host.breakEventStreams();
  await host.until(() => host.subscriptions >= 2 * subscribed, { what: 'new subscriptions', timeout: 5000 });
  await hire(host, 'reader');
  const { assignmentId } = await assign(host, 'reader', 'Read the gateway log.');
  await host.until(() => managerMail(host, /STALLED ASSIGNMENT/).length === 1, { what: 'the model-error stall notice' });
  assert.match(managerMail(host, /STALLED ASSIGNMENT/)[0].text, new RegExp(`STALLED ASSIGNMENT ${assignmentId}`));
  assert.equal(host.row(`SELECT COUNT(*) n FROM assignment_outbox WHERE kind='nudge'`).n, 0);
});

test('a failed hire mission tells the manager once; a later failure after a good turn tells it again', async t => {
  const host = await setup(t, { label: 'e2e-fail-mission' });
  host.turnEvents = true;
  let fail = true;
  host.brainFor = () => async () => {
    if (fail) throw Object.assign(new Error('model call failed'), { modelError: FREE_LIMIT });
  };
  await host.start();
  const worker = await hire(host, 'scout', 'Scan the logs and send me what you find.');

  await host.until(() => managerMail(host, /WORKER FAILED/).length === 1, { what: 'the worker failed notice' });
  const [notice] = managerMail(host, /WORKER FAILED/);
  assert.match(notice.text, new RegExp(`Worker: scout \\(${worker}\\)`));
  assert.match(notice.text, /Free usage limit reached \(HTTP 429\)\. The provider says to retry in about 13 h 58 min\./);
  assert.match(notice.text, /no open tracked assignment/);
  assert.match(notice.text, new RegExp(`opencrew_set_model \\{"worker": "${worker}"`));

  // Failing again before any good turn: no second notice.
  await host.call('opencrew_send', { to: worker, text: 'Try again.' }, { sessionID: MANAGER });
  await host.settle();
  await delay(100);
  assert.equal(managerMail(host, /WORKER FAILED/).length, 1);

  // A good turn clears it; the next failure is new news.
  fail = false;
  await host.call('opencrew_send', { to: worker, text: 'Go on.' }, { sessionID: MANAGER });
  await host.until(() => host.row(`SELECT COUNT(*) n FROM worker_failures`).n === 0, { what: 'the failure to clear' });
  fail = true;
  await host.call('opencrew_send', { to: worker, text: 'One more.' }, { sessionID: MANAGER });
  await host.until(() => managerMail(host, /WORKER FAILED/).length === 2, { what: 'the second notice' });
});

test('sessions that are not active workers are never reported', async t => {
  const host = await setup(t, { label: 'e2e-fail-other' });
  host.brainFor = () => diligentWorker();
  await host.start();
  const worker = await hire(host, 'temp');
  await host.call('opencrew_fire', { worker: 'temp' }, { sessionID: MANAGER });
  host.emitHostEvent({ type: 'session.execution.failed', data: { sessionID: worker, error: OUT_OF_CREDITS } });
  host.emitHostEvent({ type: 'session.execution.failed', data: { sessionID: MANAGER, error: OUT_OF_CREDITS } });
  host.emitHostEvent({ type: 'session.execution.failed', data: { sessionID: 'ses_stranger', error: OUT_OF_CREDITS } });
  await delay(150);
  await host.settle();
  assert.equal(managerMail(host, /WORKER FAILED|STALLED/).length, 0);
  assert.equal(host.row(`SELECT COUNT(*) n FROM worker_failures`).n, 0);
});

test('without a failure event, the stall watch still reads a failed last turn and skips the reminder', async t => {
  const host = await setup(t, { label: 'e2e-fail-fallback', stallAfterMs: 150 });
  host.brainFor = () => async () => {}; // ends its turn without reporting
  await host.start();
  const worker = await hire(host, 'quiet');
  const { assignmentId } = await assign(host, 'quiet', 'Count the errors.');
  await host.settle();
  // The host recorded the turn as failed but the event was lost.
  host.session(worker).info.outcome = 'failed';
  await host.until(() => managerMail(host, /STALLED ASSIGNMENT/).length === 1, { what: 'the fallback stall notice' });
  assert.match(managerMail(host, /STALLED ASSIGNMENT/)[0].text, new RegExp(`${assignmentId}[\\s\\S]*model call failed[\\s\\S]*its last turn ended with an error`));
  assert.equal(host.row(`SELECT COUNT(*) n FROM assignment_outbox WHERE kind='nudge'`).n, 0);
});

test('a failure on work that already stalled says so instead of claiming there is no tracked work', async t => {
  const host = await setup(t, { label: 'e2e-fail-stalled', stallAfterMs: 100 });
  let fail = false;
  host.brainFor = () => async () => {
    if (fail) throw Object.assign(new Error('model call failed'), { modelError: OUT_OF_CREDITS });
  };
  await host.start();
  const worker = await hire(host, 'slow');
  await assign(host, 'slow', 'Count the errors.');
  // It ignores the task and the reminder: an ordinary stall.
  await host.until(() => managerMail(host, /STALLED ASSIGNMENT/).length === 1, { what: 'the no-report stall' });
  fail = true;
  await host.call('opencrew_send', { to: worker, text: 'Status?' }, { sessionID: MANAGER });
  await host.until(() => managerMail(host, /WORKER FAILED/).length === 1, { what: 'the failure notice' });
  assert.match(managerMail(host, /WORKER FAILED/)[0].text, /already reported as stalled/);
  assert.equal(managerMail(host, /STALLED ASSIGNMENT/).length, 1);
});

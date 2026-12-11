// End-to-end tests of report batching: reports that reach a manager between
// its turns wait a short while (reportBatchMs) for the rest of its tracked
// work, so the manager reads them in one wake instead of one wake each.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHost, diligentWorker, recordingManager, reportsIn } from './e2e-host.js';

const MANAGER = 'ses_manager';

async function setup(t, { reportBatchMs = 5000, ...options } = {}) {
  // The stall watch is off: these workers only act when a test says so.
  const host = await createHost(t, { label: 'e2e-batch', stallAfterMs: 0, reportBatchMs, ...options });
  const received = [];
  host.addSession(MANAGER, { title: 'Manager', brain: recordingManager(received) });
  host.brainFor = () => null;
  await host.start();
  return { host, received };
}

async function hireAndAssign(host, name) {
  const hired = await host.call('opencrew_hire', { name, mission: `You are ${name}.` }, { sessionID: MANAGER });
  const worker = /\((ses_worker\d+),/.exec(hired)?.[1];
  assert(worker, hired);
  const assigned = await host.call('opencrew_assign', { worker, text: `Task for ${name}.` }, { sessionID: MANAGER });
  const attemptId = /Assignment asg_\S+ attempt (att_\S+)/.exec(assigned)?.[1];
  assert(attemptId, assigned);
  return { worker, attemptId };
}

const submit = (host, job, text = 'done', state = 'submitted') =>
  host.call('opencrew_report', { attempt_id: job.attemptId, state, text }, { sessionID: job.worker });
const reportWakes = host => host.syntheticCalls.filter(c => c.sessionID === MANAGER && c.metadata?.kind === 'assignment_report');
const mailStatus = (host, attemptId) => host.row(`SELECT m.status, m.next_retry_at FROM mail m
  JOIN assignment_outbox o ON o.mail_id=m.id WHERE o.attempt_id=? AND o.kind='report'`, attemptId);

test('reports that arrive between turns wait for the rest and reach the manager in one wake', async t => {
  const { host, received } = await setup(t);
  const jobs = [];
  for (const name of ['alpha', 'beta', 'gamma']) jobs.push(await hireAndAssign(host, name));
  await submit(host, jobs[0], 'alpha result');
  await submit(host, jobs[1], 'beta result');
  await delay(150);
  assert.equal(reportWakes(host).length, 0, 'the first two reports wait while gamma still works');
  assert.equal(mailStatus(host, jobs[0].attemptId).status, 'pending');

  // The last report out goes at once and takes the waiting ones along.
  await submit(host, jobs[2], 'gamma result');
  await host.settle();
  assert.equal(reportWakes(host).length, 1);
  const wake = received.filter(m => m.kind === 'assignment_report');
  assert.equal(wake.length, 1);
  const reports = reportsIn(wake[0].text);
  assert.equal(reports.length, 3);
  assert.deepEqual(reports.map(r => /(alpha|beta|gamma) result/.exec(r)[1]), ['gamma', 'alpha', 'beta']);
  for (const job of jobs) assert.equal(mailStatus(host, job.attemptId).status, 'delivered');
  assert.equal(host.row(`SELECT COUNT(*) n FROM assignment_outbox WHERE kind='report' AND status='admitted'`).n, 3);
  assert.equal(host.session(MANAGER).turns, 1);
});

test('a waiting report goes on its own when the batch window ends', async t => {
  const { host, received } = await setup(t, { reportBatchMs: 200 });
  const first = await hireAndAssign(host, 'alpha');
  await hireAndAssign(host, 'beta');
  await submit(host, first, 'alpha result');
  await delay(80);
  assert.equal(reportWakes(host).length, 0);
  await host.until(() => received.some(m => m.kind === 'assignment_report'), { what: 'the report after the window' });
  assert.equal(reportsIn(received[0].text).length, 1);
});

test('a manager in the middle of a turn gets each report at once', async t => {
  const { host } = await setup(t);
  const first = await hireAndAssign(host, 'alpha');
  await hireAndAssign(host, 'beta');
  host.session(MANAGER).info.time.busy = Date.now() + 60_000;
  await submit(host, first, 'alpha result');
  assert.equal(mailStatus(host, first.attemptId).status, 'delivered');
  assert.equal(reportWakes(host).length, 1);
});

test('waiting reports go when the manager starts a turn', async t => {
  const { host, received } = await setup(t);
  const first = await hireAndAssign(host, 'alpha');
  await hireAndAssign(host, 'beta');
  await submit(host, first, 'alpha result');
  await delay(100);
  assert.equal(reportWakes(host).length, 0);
  host.session(MANAGER).info.time.busy = Date.now() + 60_000;
  await host.until(() => reportWakes(host).length === 1, { what: 'the report once the manager runs' });
  assert.match(received.at(-1)?.text ?? reportWakes(host)[0].text, /alpha result/);
});

test('a blocked report never waits', async t => {
  const { host } = await setup(t);
  const first = await hireAndAssign(host, 'alpha');
  await hireAndAssign(host, 'beta');
  await submit(host, first, 'Which database do you mean?', 'blocked');
  assert.equal(mailStatus(host, first.attemptId).status, 'delivered');
});

test('firing the last busy worker lets the waiting reports go', async t => {
  const { host } = await setup(t);
  const first = await hireAndAssign(host, 'alpha');
  await hireAndAssign(host, 'beta');
  await submit(host, first, 'alpha result');
  await delay(100);
  assert.equal(reportWakes(host).length, 0);
  assert.match(await host.call('opencrew_fire', { worker: 'beta' }, { sessionID: MANAGER }), /retired/);
  await host.until(() => reportWakes(host).length === 1, { what: 'the report after the fire' });
  assert.equal(mailStatus(host, first.attemptId).status, 'delivered');
});

test('reportBatchMs 0 wakes the manager for every report', async t => {
  const { host } = await setup(t, { reportBatchMs: 0 });
  const jobs = [await hireAndAssign(host, 'alpha'), await hireAndAssign(host, 'beta')];
  await submit(host, jobs[0]);
  assert.equal(mailStatus(host, jobs[0].attemptId).status, 'delivered');
  await submit(host, jobs[1]);
  await host.settle();
  assert.equal(reportWakes(host).length, 2);
});

test('a failed batched delivery is retried with every report it carried', async t => {
  const { host, received } = await setup(t);
  const jobs = [await hireAndAssign(host, 'alpha'), await hireAndAssign(host, 'beta')];
  await submit(host, jobs[0], 'alpha result');
  host.fault(input => input.sessionID === MANAGER && input.metadata?.kind === 'assignment_report', 'refuse');
  await submit(host, jobs[1], 'beta result');
  assert.equal(mailStatus(host, jobs[0].attemptId).status, 'pending', 'the carried report waits for the retry');
  host.skipBackoff();
  await host.settle();
  const wakes = received.filter(m => m.kind === 'assignment_report');
  assert.equal(wakes.length, 1);
  assert.equal(reportsIn(wakes[0].text).length, 2);
  for (const job of jobs) assert.equal(mailStatus(host, job.attemptId).status, 'delivered');
});

test('workers that finish together still come back exactly once', async t => {
  const { host, received } = await setup(t, { reportBatchMs: 300 });
  host.brainFor = () => diligentWorker();
  const jobs = [];
  for (const name of ['w1', 'w2', 'w3', 'w4']) jobs.push(await hireAndAssign(host, name));
  await host.until(() => host.row(`SELECT COUNT(*) n FROM assignments WHERE status='submitted'`).n === 4, { what: 'all reports' });
  await host.settle();
  const attempts = received.filter(m => m.kind === 'assignment_report').flatMap(m => reportsIn(m.text))
    .map(r => /Attempt: (att_\S+)/.exec(r)[1]);
  assert.deepEqual(attempts.sort(), jobs.map(j => j.attemptId).sort());
  assert(reportWakes(host).length < 4, `${reportWakes(host).length} wakes for 4 reports`);
});

// End-to-end tests of sub-crews: a worker hired with team_size leads its own
// small crew. Drives the real plugin against the simulated OpenCode host.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ASSIGNMENT, ATTEMPT, createHost, diligentWorker, recordingManager, reportsIn } from './e2e-host.js';
import { descendantsOf, managersAbove, readSubCrewOptions, rootManagerOf } from '../../src/messaging/sub-crews.js';

const TOP = 'ses_top';

const call = (host, name, input, sessionID = TOP) => host.call(name, input, { sessionID });
const workerId = content => /\((ses_worker\d+),/.exec(content)?.[1];

async function setup(t, { brains = {}, received = [], ...options } = {}) {
  const host = await createHost(t, { label: 'subcrew', ...options });
  host.addSession(TOP, { title: 'Top manager', brain: recordingManager(received) });
  // Brains are chosen by the worker's name; anyone else is a diligent worker.
  host.brainFor = title => (brains[title.replace(/^worker: /, '')] ?? (() => diligentWorker()))();
  await host.start();
  return host;
}

async function hire(host, name, extra = {}, sessionID = TOP) {
  const content = await call(host, 'opencrew_hire', { name, mission: `You are ${name}.`, ...extra }, sessionID);
  const id = workerId(content);
  assert(id, `hire failed: ${content}`);
  return id;
}

// A worker that takes tasks and never reports, so its work stays open.
function silentWorker() {
  return async () => {};
}

// A lead that splits its task between two workers it hires, reviews their
// reports and sends its manager one combined result.
function leadBrain(log) {
  return () => {
    let own = null;
    let combined = false;
    const parts = new Map();
    return async (ctx, messages) => {
      for (const message of messages) {
        log.push({ kind: message.kind, text: message.text });
        if (message.kind === 'task' && !own) {
          own = ATTEMPT.exec(message.text)[1];
          await ctx.call('opencrew_report', { attempt_id: own, state: 'picked_up' });
          for (const part of ['north', 'south']) {
            const hired = await ctx.call('opencrew_hire', { name: `${part}-hunter`, mission: `Search the ${part} logs.` });
            const id = workerId(hired);
            assert(id, hired);
            const assigned = await ctx.call('opencrew_assign', { worker: id, text: `Search the ${part} logs for the error.` });
            assert.match(assigned, /asg_/, assigned);
          }
        } else if (message.kind === 'assignment_report') {
          // With report batching one wake can carry both reports.
          for (const report of reportsIn(message.text).filter(r => /State: submitted/.test(r))) {
            const assignment = ASSIGNMENT.exec(report)[1];
            const attempt = ATTEMPT.exec(report)[1];
            const reviewed = await ctx.call('opencrew_assignment', { assignment_id: assignment, action: 'review', attempt_id: attempt, decision: 'accepted' });
            assert.match(reviewed, /decision=accepted/, reviewed);
            parts.set(assignment, /DONE: (.*)/.exec(report)?.[1] ?? 'done');
          }
          if (parts.size === 2 && !combined) {
            combined = true;
            await ctx.call('opencrew_report', { attempt_id: own, state: 'submitted', text: `Combined: ${[...parts.values()].sort().join(' | ')}` });
          }
        }
      }
    };
  };
}

test('options: defaults, limits and off', () => {
  assert.deepEqual({ ...readSubCrewOptions({}) }, { enabled: true, maxDepth: 2, maxTeamSize: 4 });
  assert.deepEqual({ ...readSubCrewOptions({ subCrews: { maxDepth: 3, maxTeamSize: 6 } }) }, { enabled: true, maxDepth: 3, maxTeamSize: 6 });
  assert.deepEqual({ ...readSubCrewOptions({ subCrews: { maxDepth: 99, maxTeamSize: 0 } }) }, { enabled: true, maxDepth: 2, maxTeamSize: 4 });
  assert.equal(readSubCrewOptions({ subCrews: false }).enabled, false);
  assert.equal(readSubCrewOptions({ subCrews: { maxDepth: 1 } }).enabled, false);
});

test('a lead runs its own crew and the top manager hears only the combined result', async t => {
  const received = [];
  const log = [];
  const host = await setup(t, { received, brains: { lead: leadBrain(log) } });
  const hired = await call(host, 'opencrew_hire', { name: 'lead', mission: 'You lead the log search.', team_size: 2 });
  const lead = workerId(hired);
  assert.match(hired, /may lead a crew of up to 2 worker\(s\)/);
  await host.settle();
  const mission = log.find(m => m.kind === 'hire_mission').text;
  assert.match(mission, /You lead a crew: you may hire up to 2 worker\(s\)/);
  assert.match(mission, /one combined result/);

  // A lead has its crew tools from its first step, so hiring does not change
  // its tool list (which would throw away its prompt cache).
  assert('opencrew_assign' in await host.toolsFor(lead));
  assert.match(await call(host, 'opencrew_assign', { worker: lead, text: 'Find the error in the logs.' }), /asg_/);
  await host.settle();

  const crew = descendantsOf(host.mailbox, TOP);
  assert.deepEqual(crew.map(w => [w.name, w.depth]), [['lead', 1], ['north-hunter', 2], ['south-hunter', 2]]);
  const north = crew.find(w => w.name === 'north-hunter').session_id;
  assert.deepEqual(managersAbove(host.mailbox, north), [lead, TOP]);
  assert.equal(rootManagerOf(host.mailbox, north), TOP);
  assert.equal(rootManagerOf(host.mailbox, TOP), TOP);
  assert('opencrew_assign' in await host.toolsFor(lead), 'the lead sees the crew tools after hiring');

  // The sub-workers' reports went to the lead; the top manager got one report.
  const reports = received.filter(m => m.kind === 'assignment_report');
  assert.equal(reports.length, 1, 'only the combined submit');
  assert.match(reports.at(-1).text, /Combined: Search the north logs for the error\. \| Search the south logs for the error\./);
  assert.equal(received.filter(m => /north-hunter|south-hunter/.test(m.text)).length, 0, 'no sub-worker mail reached the top');
  assert.equal(log.filter(m => m.kind === 'assignment_report').length, 2, 'the lead got both sub-reports');

  // The roster shows who leads a crew.
  assert.match(await call(host, 'opencrew_workers', {}), /lead \|.*leads 2 of up to 2 worker\(s\)/);
});

test('with report batching the lead reads its crew\'s reports together and still sends one result', async t => {
  const received = [];
  const log = [];
  const host = await setup(t, { received, brains: { lead: leadBrain(log) }, reportBatchMs: 2000 });
  const lead = workerId(await call(host, 'opencrew_hire', { name: 'lead', mission: 'You lead the log search.', team_size: 2 }));
  await call(host, 'opencrew_assign', { worker: lead, text: 'Find the error in the logs.' });
  await host.until(() => received.some(m => m.kind === 'assignment_report'), { what: 'the combined result' });
  await host.settle();
  const subReports = log.filter(m => m.kind === 'assignment_report');
  assert.equal(subReports.flatMap(m => reportsIn(m.text)).length, 2, 'the lead got both sub-reports');
  assert.equal(subReports.length, 1, 'in one wake');
  assert.equal(received.filter(m => m.kind === 'assignment_report').length, 1);
  assert.match(received.at(-1).text, /Combined: Search the north logs for the error\. \| Search the south logs for the error\./);
});

test('hiring rules: only leads hire, within team size and depth', async t => {
  const host = await setup(t, { brains: { lead: silentWorker, plain: silentWorker, sub: silentWorker } });
  const plain = await hire(host, 'plain');
  assert.match(await call(host, 'opencrew_hire', { name: 'x', mission: 'm' }, plain), /were not hired to lead a crew, so you cannot hire/);
  assert.match(await call(host, 'opencrew_hire', { name: 'too-big', mission: 'm', team_size: 5 }), /"team_size" must be from 1 to 4/);
  assert.match(await call(host, 'opencrew_hire', { name: 'bad', mission: 'm', team_size: 1.5 }), /"team_size" must be a whole number/);
  assert.equal(host.row(`SELECT COUNT(*) n FROM workers`).n, 1, 'refused hires create nothing');

  const lead = await hire(host, 'lead', { team_size: 1 });
  // Depth 2 is the default limit: the lead's workers cannot lead in turn.
  assert.match(await call(host, 'opencrew_hire', { name: 'sub', mission: 'm', team_size: 1 }, lead), /cannot lead a crew: crews go at most 2 levels/);
  const sub = await hire(host, 'sub', {}, lead);
  assert.match(await call(host, 'opencrew_hire', { name: 'sub2', mission: 'm' }, lead), /your crew is full \(1 of 1 workers\)/);
  assert.match(await call(host, 'opencrew_hire', { name: 'deeper', mission: 'm' }, sub), /were not hired to lead a crew/);
  // A fired worker frees its place, and cannot hire on its own afterwards.
  assert.match(await call(host, 'opencrew_fire', { worker: 'sub' }, lead), /retired/);
  await hire(host, 'sub2', {}, lead);
  assert.match(await call(host, 'opencrew_hire', { name: 'rogue', mission: 'm' }, sub), /were retired, so you cannot hire/);
  // The top manager's own hiring is unchanged and unlimited by team size.
  for (const name of ['a', 'b', 'c', 'd', 'e']) await hire(host, name);
});

test('deeper crews when maxDepth allows, and sub-crews off', async t => {
  const deep = await setup(t, { options: { subCrews: { maxDepth: 3, maxTeamSize: 2 } }, brains: { l1: silentWorker, l2: silentWorker, l3: silentWorker } });
  const l1 = await hire(deep, 'l1', { team_size: 2 });
  const l2 = await hire(deep, 'l2', { team_size: 2 }, l1);
  assert.match(await call(deep, 'opencrew_hire', { name: 'l3', mission: 'm', team_size: 1 }, l2), /cannot lead a crew: crews go at most 3 levels/);
  const l3 = await hire(deep, 'l3', {}, l2);
  assert.deepEqual(managersAbove(deep.mailbox, l3), [l2, l1, TOP]);

  const off = await setup(t, { options: { subCrews: false }, brains: { w: silentWorker } });
  assert.match(await call(off, 'opencrew_hire', { name: 'w', mission: 'm', team_size: 2 }), /sub-crews are turned off/);
  const w = await hire(off, 'w');
  assert.match(await call(off, 'opencrew_hire', { name: 'x', mission: 'm' }, w), /cannot hire/);
});

test('firing a lead retires its whole crew and closes their work, open and submitted', async t => {
  const host = await setup(t, { stallAfterMs: 60_000, brains: { lead: silentWorker, busy: silentWorker } });
  const lead = await hire(host, 'lead', { team_size: 2 });
  const busy = await hire(host, 'busy', {}, lead);
  const done = await hire(host, 'done', {}, lead);
  await call(host, 'opencrew_assign', { worker: lead, text: 'Run the investigation.' });
  await call(host, 'opencrew_assign', { worker: busy, text: 'Never finishes.' }, lead);
  await call(host, 'opencrew_assign', { worker: done, text: 'Finishes.' }, lead);
  await call(host, 'opencrew_queue', { action: 'pause' }, lead);
  await call(host, 'opencrew_queue', { action: 'add', text: 'Later work' }, lead);
  await host.settle();
  assert.equal(host.row(`SELECT status FROM assignments WHERE worker_session=?`, done).status, 'submitted');
  const before = host.inbox(TOP).length;

  const fired = await call(host, 'opencrew_fire', { worker: 'lead' });
  assert.match(fired, /Its crew was retired with it: 2 worker\(s\)/);
  assert.match(fired, /2 of their assignment\(s\) were closed and 1 queued task\(s\) cancelled/);
  assert.deepEqual(host.rows(`SELECT status FROM workers ORDER BY hired_at`).map(r => r.status), ['fired', 'fired', 'fired']);
  assert.deepEqual(host.rows(`SELECT status FROM assignments WHERE manager_session=?`, lead).map(r => r.status), ['closed', 'closed']);
  assert.equal(host.row(`SELECT status FROM assignments WHERE worker_session=?`, lead).status, 'closed', "the lead's own open work is closed as before");
  assert.equal(host.row(`SELECT status FROM org_queue WHERE manager_session=?`, lead).status, 'cancelled');
  assert.match(host.row(`SELECT text FROM assignment_closures WHERE manager_session=? LIMIT 1`, lead).text, /lead of this crew was fired/);
  await host.settle();
  assert.equal(host.inbox(TOP).length, before, 'firing wakes nobody');
  assert.equal(host.inbox(busy).filter(m => m.kind !== 'task' && m.kind !== 'hire_mission').length, 0);
});

test('stopping a lead also stops its running crew', async t => {
  const host = await setup(t, { brains: { lead: silentWorker, a: silentWorker, b: silentWorker } });
  const lead = await hire(host, 'lead', { team_size: 2 });
  const a = await hire(host, 'a', {}, lead);
  const b = await hire(host, 'b', {}, lead);
  await host.settle();
  for (const id of [lead, a]) host.session(id).info.time.busy = Date.now() + 1000;
  const stopped = await call(host, 'opencrew_stop_worker', { worker: 'lead' });
  assert.match(stopped, /Its crew: interrupted 1 running worker\(s\)\./);
  for (const id of [lead, a, b]) {
    const time = host.session(id).info.time;
    assert(time.idle >= time.busy, `${id} is idle`);
  }
});

test('a silent sub-worker is reported stalled to its lead, never to the top manager, and the waiting lead is not nudged', async t => {
  const received = [];
  const host = await setup(t, { received, stallAfterMs: 150, brains: { lead: silentWorker, quiet: silentWorker } });
  const lead = await hire(host, 'lead', { team_size: 1 });
  const quiet = await hire(host, 'quiet', {}, lead);
  await call(host, 'opencrew_assign', { worker: lead, text: 'Lead the search.' });
  await call(host, 'opencrew_assign', { worker: quiet, text: 'Search quietly.' }, lead);
  await host.until(() => host.inbox(lead, 'assignment_report').some(m => /stalled/i.test(m.text)), { what: 'stall notice to the lead' });
  assert.equal(host.inbox(quiet, 'assignment_nudge').length, 1);
  assert.equal(host.inbox(lead, 'assignment_nudge').length, 0, 'a lead waiting on its crew is not nudged');
  assert.equal(received.length, 0, 'the top manager heard nothing');
});

test('budgets roll up: a lead is charged for its crew and a used-up budget above stops the sub-crew', async t => {
  const host = await setup(t, { options: { budgetCheckMs: 20 }, brains: { lead: silentWorker, a: silentWorker, b: silentWorker } });
  const lead = await hire(host, 'lead', { team_size: 3 });
  const a = await hire(host, 'a', {}, lead);
  host.session(lead).info.cost = 0.3;
  host.session(a).info.cost = 0.4;
  await call(host, 'opencrew_budget', { action: 'set', scope: 'worker', worker: 'lead', limit_usd: 1, period: 'total' });
  host.session(TOP).info.cost = 0.25;
  const status = await call(host, 'opencrew_budget', { action: 'status' });
  assert.match(status, /lead: \$0\.70 of \$1\.00 total \(incl\. its 1 worker\(s\)\)/);
  // The manager's own spend is named too, apart from the crew budgets.
  assert.match(status, /You: \$0\.25 in this session \(not in crew budgets\)\. Crew and you so far: \$0\.95\./);
  await call(host, 'opencrew_budget', { action: 'set', scope: 'crew', limit_usd: 10, period: 'total' });
  assert.match(await call(host, 'opencrew_budget', { action: 'status' }), /Crew: \$0\.70 of \$10\.00/);

  host.session(a).info.cost = 0.8;
  await host.until(() => host.inbox(TOP, 'org_notice').some(m => /BUDGET REACHED: Worker lead/.test(m.text)), { what: 'limit notice to the top' });
  assert.equal(host.inbox(lead, 'org_notice').length, 0, 'the top budget notice goes to the top manager');
  // The lead and its crew get no new work: hire and assign are refused.
  assert.match(await call(host, 'opencrew_hire', { name: 'b', mission: 'm' }, lead), /lead has used \$1\.10 of its \$1\.00 budget \(a budget set above your crew\); no worker was hired/);
  assert.match(await call(host, 'opencrew_assign', { worker: a, text: 'more' }, lead), /a budget set above your crew\); no assignment was created/);
  assert.match(await call(host, 'opencrew_assign', { worker: lead, text: 'more' }), /no assignment was created/);
  // Raising the limit lets the crew work again.
  await call(host, 'opencrew_budget', { action: 'set', scope: 'worker', worker: 'lead', limit_usd: 5, period: 'total' });
  assert.match(await call(host, 'opencrew_assign', { worker: a, text: 'more' }, lead), /asg_/);
});

test('the panel shows each lead with its crew as a tree and does not count their needs as yours', async t => {
  const host = await setup(t, { panel: true, brains: { lead: silentWorker } });
  const lead = await hire(host, 'lead', { team_size: 2 });
  const a = await hire(host, 'hunter', { role: 'log hunter' }, lead);
  await call(host, 'opencrew_assign', { worker: a, text: '## Search the logs\nand report' }, lead);
  await host.settle();
  const view = await host.panelCall('crewOverview', { manager: TOP });
  assert.equal(view.status, 'ok', JSON.stringify(view));
  assert.equal(view.workers.length, 1, 'only the top manager\'s own worker is a card');
  assert.equal(view.counts.subWorkers, 1);
  assert.equal(view.counts.needsYou, 0, "the sub-worker's report needs the lead, not you");
  const crew = view.workers[0].crew;
  assert.equal(crew.teamSize, 2);
  assert.equal(crew.total, 1);
  assert.equal(crew.members[0].sessionID, a);
  assert.equal(crew.members[0].name, 'hunter');
  assert.equal(crew.members[0].role, 'log hunter');
  assert.deepEqual(crew.members[0].task, { phase: 'review', needs: null, summary: 'Search the logs', updatedAt: crew.members[0].task.updatedAt });
  assert.equal(crew.members[0].crew, null);
  // The lead's own panel shows the hunter as its ordinary worker card.
  const own = await host.panelCall('crewOverview', { manager: lead });
  assert.equal(own.status, 'ok');
  assert.equal(own.workers[0].sessionID, a);
  // The lead session reviews it; nothing needs the person yet.
  assert.equal(own.workers[0].task.phase, 'review');
  assert.equal(own.counts.needsYou, 0);

  // Firing the lead from the panel retires the crew too.
  const fired = await host.panelCall('crewAct', { manager: TOP, requestID: `req_${process.pid}_sub`, action: 'fire', worker: lead });
  assert.equal(fired.status, 'ok', fired.message);
  assert.equal(host.row(`SELECT status FROM workers WHERE session_id=?`, a).status, 'fired');
  assert.equal((await host.panelCall('crewOverview', { manager: TOP })).counts.subWorkers, 0);
});

test('firing reports the final spend of the crew and the manager, so a wrap-up needs no budget call', async t => {
  const host = await setup(t, { brains: { lead: silentWorker, a: silentWorker } });
  const lead = await hire(host, 'lead', { team_size: 2 });
  const a = await hire(host, 'a', {}, lead);
  host.session(TOP).info.cost = 0.25;
  host.session(lead).info.cost = 0.3;
  host.session(a).info.cost = 0.5;
  const fired = await call(host, 'opencrew_fire', { worker: 'lead' });
  assert.match(fired, /Its crew was retired with it/);
  assert.match(fired, /You: \$0\.25 in this session \(not in crew budgets\)\. Crew and you so far: \$1\.05\./);
});

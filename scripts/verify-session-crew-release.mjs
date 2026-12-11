import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { desktop, nativeFixture, until } from './session-crew-native-harness.mjs';
import { readCrewPanelViaRenderer } from './session-crew-native-gui-route.mjs';

const [gate, pkg, mode, reuseRoot] = process.argv.slice(2);
assert(gate && pkg && ['--stage', '--installed'].includes(mode));
const f = nativeFixture(gate, path.resolve(pkg), { installed: mode === '--installed', reuseRoot });
const checks = f.receipts.checks = [];
const check = (name, ok) => { assert(ok, name); checks.push(name); f.checkpoint('check_passed'); console.log('PASS', name); };
let db, manager, worker, inheritedWorker;

try {
  await f.setup();
  manager = await f.create(0, 'release manager');
  const peer = await f.create(0, 'passive recipient');
  const remote = await f.create(1, 'cross-project recipient');
  const workerName = 'crew-release-' + f.marker;
  const hired = await f.invoke(manager.id, 'hire', {
    name: workerName, mission: 'Synthetic release verification. Do no work and call no tools unless a later user message explicitly says to call one.',
    model: 'example-provider/example-model#low',
  });
  db = new DatabaseSync(path.join(f.dataDir, 'mailbox.db'), { readOnly: true });
  const ledger = db.prepare('SELECT session_id,status FROM workers WHERE manager=? AND name=?');
  const entry = ledger.get(manager.id, workerName);
  assert(entry, hired);
  worker = await f.track(entry.session_id);
  check('source package hires a root session in the manager project with selected effort', !worker.parentID && worker.projectID === manager.projectID && worker.model?.variant === 'low');
  const mission = db.prepare("SELECT id,status FROM mail WHERE kind='hire_mission' AND to_session=?").get(worker.id);
  check('hire records a single native inbox mission beside the worker ledger', mission?.status === 'delivered' && hired.includes(mission.id));
  const unrelatedHire = await f.invoke(manager.id, 'hire', { name: 'guard-' + f.marker, mission: 'Synthetic no-op; do not call any tools.', parent: peer.id });
  check('hiring for another manager requires trusted delegation', /explicit configured delegation/i.test(unrelatedHire) && !ledger.get(peer.id, 'guard-' + f.marker));
  check('the supported mailbox schema version is recorded', db.prepare('PRAGMA user_version').get().user_version === f.receipts.mailboxSchemaVersion);
  await f.idle(worker.id);

  const work = { worker: worker.id, idempotency_key: 'test-' + f.marker,
    text: 'Synthetic assignment. Do not start or report this assignment automatically. Wait for separate test instructions; no production work.' };
  const created = await f.invoke(manager.id, 'assign', work);
  const assignment = db.prepare('SELECT * FROM assignments WHERE manager_session=? AND worker_session=?').get(manager.id, worker.id);
  assert(assignment, created);
  const a = assignment.id, attempt = assignment.current_attempt_id;
  const get = () => db.prepare('SELECT status,current_attempt_id FROM assignments WHERE id=?').get(a);
  const outbox = db.prepare("SELECT * FROM assignment_outbox WHERE attempt_id=? AND kind='assignment'").get(attempt);
  check('assignment has durable ID, attempt and admitted outbox but no worker completion claim', created.includes(a) && created.includes(attempt) && outbox.status === 'admitted' && get().status === 'open');
  await until(() => f.messages(worker.id).some(m => m.type === 'synthetic' && m.text?.includes(attempt)), 'tracked mail consumed by the synthetic worker', 90_000);
  await f.invoke(manager.id, 'assign', work);
  check('retry of the same logical dispatch writes neither a new attempt nor a new assignment mail', db.prepare('SELECT COUNT(*) n FROM assignment_attempts WHERE assignment_id=?').get(a).n === 1 && db.prepare("SELECT COUNT(*) n FROM assignment_outbox WHERE assignment_id=? AND kind='assignment'").get(a).n === 1);
  await f.invoke(peer.id, 'report', { attempt_id: attempt, state: 'picked_up' });
  check('an unrelated session cannot claim the assignment', get().status === 'open');
  await f.invoke(worker.id, 'report', { attempt_id: attempt, state: 'picked_up' });
  check('assigned worker can acknowledge the exact attempt', get().status === 'picked_up');
  await f.invoke(worker.id, 'report', { attempt_id: attempt, state: 'submitted', text: 'Synthetic output receipt only. No evidence.' });
  check('submission is separate from manager review', get().status === 'submitted');
  await f.invoke(manager.id, 'assignment', { assignment_id: a, action: 'review', attempt_id: attempt });
  check('manager can review the exact current submission', get().status === 'reviewed');

  const dispatched = await f.invoke(manager.id, 'dispatch', { to: [peer.id, remote.id], text: 'Synthetic request. Do not send any answer until told explicitly by a later user message.' });
  const group = db.prepare('SELECT dispatch_id FROM request_dispatches WHERE from_session=? ORDER BY created_at DESC LIMIT 1').get(manager.id)?.dispatch_id;
  assert(group, dispatched);
  const items = db.prepare('SELECT * FROM request_items WHERE dispatch_id=? ORDER BY position').all(group);
  check('async fan-out allocates stable distinct request IDs and returns both without waiting for answers', items.length === 2 && items[0].request_id !== items[1].request_id && dispatched.includes(group) && items.every(r => dispatched.includes(r.request_id) && r.admission_state === 'admitted'));
  const r = items.find(item => item.to_session === peer.id).request_id;
  await f.invoke(remote.id, 'answer', { request_id: r, part: 1, total: 2, text: 'wrong recipient' });
  check('wrong recipient cannot submit a result for another session', db.prepare('SELECT COUNT(*) n FROM request_parts WHERE request_id=?').get(r).n === 0);
  await f.invoke(peer.id, 'answer', { request_id: r, part: 2, total: 2, text: 'PART_TWO_' + f.marker });
  await f.invoke(remote.id, 'answer', { request_id: items.find(item => item.to_session === remote.id).request_id, text: 'REMOTE_ONE_' + f.marker });
  const incomplete = await f.invoke(manager.id, 'collect', { dispatch_id: group, limit: 1 });
  check('partial multipart reply remains visibly incomplete', /partial/i.test(incomplete) && incomplete.includes('PART_TWO_' + f.marker) && !incomplete.includes('PART_ONE_' + f.marker));
  const cursor = /^Next cursor: ([A-Za-z0-9_-]+)$/m.exec(incomplete)?.[1];
  assert(cursor, 'First page did not offer a continuation');
  await f.invoke(peer.id, 'answer', { request_id: r, part: 1, total: 2, text: 'PART_ONE_' + f.marker });
  const stale = await f.invoke(manager.id, 'collect', { dispatch_id: group, limit: 1, cursor });
  check('a newly arrived part behind the cursor makes the old page explicitly stale', /answers changed.*without a cursor/i.test(stale) && !stale.includes('REMOTE_ONE_' + f.marker));
  const collected = await f.invoke(manager.id, 'collect', { dispatch_id: group });
  const first = collected.indexOf('PART_ONE_' + f.marker), second = collected.indexOf('PART_TWO_' + f.marker);
  check('collect returns all exact parts in declared order, without resending', first >= 0 && first < second && second < collected.indexOf('REMOTE_ONE_' + f.marker) && /answers complete/i.test(collected) && db.prepare('SELECT COUNT(*) n FROM request_items WHERE dispatch_id=?').get(group).n === 2);

  const locationParams = { 'location[directory]': f.dirs[0] };
  const locationQuery = '?' + new URLSearchParams(locationParams);
  const pluginID = f.stageID && mode === '--stage' ? f.stageID : 'opencode-session-link';
  const bundle = desktop('get', '/api/plugin/gui?' + new URLSearchParams({ ...locationParams, id: pluginID }));
  assert(bundle, 'Native GUI bundle is missing.');
  const bundleFile = mode === '--stage' ? path.join(f.receipts.root, 'plugin-' + f.marker, 'gui-experimental.cjs') : path.join(pkg, 'gui-experimental.cjs');
  check('real desktop advertises the packaged Session Crew GUI bundle', bundle.code === fs.readFileSync(bundleFile, 'utf8') && bundle.code.includes('Session Crew'));
  const view = input => desktop('post', `/api/rpc/${pluginID}.crew-panel/crewState${locationQuery}`, { input }).output;
  const allowed = view({ manager: manager.id });
  await readCrewPanelViaRenderer({ code: bundle.code, pluginID, session: manager, view: f.receipts.mailboxSchemaVersion >= 2 ? 'workers' : undefined,
    request: (input, options, method) => {
      const directory = options?.location?.directory;
      const location = directory ? '?' + new URLSearchParams({ 'location[directory]': directory }) : '';
      const reply = desktop('post', `/api/rpc/${pluginID}.crew-panel/${method}${location}`, { input }).output;
      if (method === 'crewState') {
        assert(reply?.workers?.some(w => w.sessionID === worker.id && w.assignment?.id === a));
        assert(!JSON.stringify(reply).includes(work.text));
      }
      return reply;
    },
  });
  f.receipts.rendererRouteChecked = true;
  if (!['0.3.0', '0.3.1'].includes(f.receipts.packageVersion)) {
    const name = 'crew-inherited-' + f.marker;
    const hire = await f.invoke(manager.id, 'hire', { name, mission: 'Synthetic model display verification. Do no work and call no tools.' });
    const row = ledger.get(manager.id, name);
    assert(row, hire);
    inheritedWorker = await f.track(row.session_id);
    assert.equal(inheritedWorker.model ?? null, null, 'the fixture worker must actually be unpinned');
    const agent = desktop('get', `/api/agent/${encodeURIComponent(inheritedWorker.agent)}${locationQuery}`);
    assert(agent?.model?.id && agent.model.providerID, 'positive control: fixture agent has a configured default');
    const result = view({ manager: manager.id });
    const shown = result.workers.find(x => x.sessionID === inheritedWorker.id)?.model;
    const pinned = result.workers.find(x => x.sessionID === worker.id)?.model;
    for (const model of [shown, pinned]) assert.deepEqual(Object.keys(model).sort(), ['effort', 'id', 'pinned', 'providerID', 'source']);
    assert.deepEqual(shown, { pinned: false, providerID: agent.model.providerID, id: agent.model.id,
      effort: agent.model.variant ?? 'default', source: 'agent' });
    assert.equal(pinned.source, 'session'); assert.equal(pinned.effort, 'low');
    f.receipts.modelSelectionChecked = true;
  }
  check('read-only panel RPC reports the actual latest assignment without its text', allowed.status === 'ok' && allowed.workers.some(w => w.sessionID === worker.id && w.assignment?.id === a) && !JSON.stringify(allowed).includes(work.text));
  const denied = view({ manager: remote.id });
  check('read-only panel RPC does not resolve another location’s manager', denied.status !== 'ok' && !JSON.stringify(denied).includes(remote.id));

  const discovered = await f.invoke(manager.id, 'assignments', { worker: worker.id });
  const hidden = await f.invoke(peer.id, 'assignments', {});
  check('assignment discovery is scoped to its participants', discovered.includes(a) && !hidden.includes(a));
  const reportRead = { assignment_id: a, include: 'reports', attempt_id: attempt };
  const ownReports = await f.invoke(manager.id, 'assignment', reportRead);
  const foreignReports = await f.invoke(peer.id, 'assignment', reportRead);
  check('stored assignment report is recoverable without inbox mail and not exposed to peers', ownReports.includes('Synthetic output receipt only. No evidence.') && !foreignReports.includes('Synthetic output receipt only. No evidence.'));

  const closeWork = { ...work, idempotency_key: 'close-' + f.marker };
  await f.invoke(manager.id, 'assign', closeWork);
  const closeAttempt = db.prepare('SELECT id,assignment_id FROM assignment_attempts WHERE manager_session=? AND idempotency_key=?').get(manager.id, closeWork.idempotency_key);
  assert(closeAttempt);
  const close = { assignment_id: closeAttempt.assignment_id, attempt_id: closeAttempt.id, action: 'close' };
  const closureState = () => db.prepare('SELECT status FROM assignments WHERE id=?').get(close.assignment_id).status;
  await f.invoke(peer.id, 'assignment', close);
  assert.equal(closureState(), 'open');
  const closed = await f.invoke(manager.id, 'assignment', close);
  check('only the manager closes the exact attempt, preserving existing native inbox admission', closureState() === 'closed' && /not (interrupt|cancel|revoke)|does not (interrupt|cancel|revoke)/i.test(closed) && !f.session(worker.id).time?.archived);
  const late = await f.invoke(worker.id, 'report', { attempt_id: close.attempt_id, state: 'picked_up' });
  check('late worker report after closure is retained without reopening the assignment', closureState() === 'closed' && db.prepare('SELECT applied FROM assignment_reports WHERE attempt_id=? AND state=?').get(close.attempt_id, 'picked_up')?.applied === 0 && /did not change|not applied|preserved/i.test(late));

  const olderRoot = await f.create(0, 'small discovery sentinel');
  await f.create(0, 'newer filtered child', manager.id);
  const page = await f.invoke(manager.id, 'list', { limit: 1 });
  check('discovery continues past a hidden child to the visible root on the same request', page.includes(olderRoot.id));
  check('same desktop host ran the whole qualification', desktop('get', '/api/info').pid === f.receipts.pid);
  f.receipts.complete = true;
  console.log(`NATIVE CREW RELEASE PASS ${mode}: ${checks.length}`);
} finally {
  try {
    for (const hired of [inheritedWorker, worker]) {
      if (hired && manager && db?.prepare('SELECT status FROM workers WHERE session_id=?').get(hired.id)?.status === 'active') {
        // A qualification timeout is not a cancellation. Don't retire a
        // synthetic worker while the very call under test can still write.
        await f.idle(hired.id);
        await f.invoke(manager.id, 'fire', { worker: hired.id });
        assert.equal(db.prepare('SELECT status FROM workers WHERE session_id=?').get(hired.id).status, 'fired');
      }
    }
  } finally { db?.close(); await f.cleanup(); }
}

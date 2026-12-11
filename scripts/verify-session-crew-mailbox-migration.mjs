// Offline cutover and recovery qualification. This deliberately cannot select
// the live mailbox, install a plugin, or call an existing OpenCode service.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { buildV031ReleaseFixture } from '../test/messaging/fixtures/crew-v031-package.mjs';
import { makeRunMode } from '../src/messaging/run-mode.js';
import { assertMailboxPreserved, fingerprintMailbox } from './session-crew-mailbox-fingerprint.mjs';
import { createMigrationFixture } from './session-crew-migration-fixture.mjs';
import { createMigrationTestService } from './session-crew-migration-service.mjs';

const V1 = '78d1fe6b47981ed07659cc748fab229dd86cbc9f5ec3b162b63444ff4e31bc66';
const V2 = '987d5b25a143b50d7b76ca0edb7ca04282f9e06594b84e6b1d29a0b0759680e7';
const sha = b => createHash('sha256').update(b).digest('hex');
const base = path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode');
const [stageDir, ...extra] = process.argv.slice(2);
assert(process.platform === 'win32' && stageDir && path.isAbsolute(stageDir) && !extra.length,
  'Usage: node scripts/verify-session-crew-mailbox-migration.mjs <exact qualified 0.4 package directory>');
const stage = path.resolve(stageDir), stageGate = path.dirname(stage);
assert.equal(path.dirname(stageGate), base);
assert.match(path.basename(stageGate), /^sl-manager-[a-f0-9]{10}$/);
for (const dir of [base, stageGate, stage]) assert(fs.lstatSync(dir).isDirectory() && !fs.lstatSync(dir).isSymbolicLink());
const markerFile = path.join(stage, 'session-crew-manifest.json');
const markerStat = fs.lstatSync(markerFile);
assert(markerStat.isFile() && !markerStat.isSymbolicLink() && markerStat.nlink === 1);
const manifestBytes = fs.readFileSync(markerFile);
assert.equal(sha(manifestBytes), V2, 'Only the already qualified 0.4 package is supported.');
const stagedManifest = JSON.parse(manifestBytes);

const root = fs.mkdtempSync(path.join(base, 'crew-migration-fixture-'));
const nativeFile = path.join(root, '.local', 'share', 'opencode', 'opencode.db');
const v1 = path.join(root, 'package-v1'), v2 = path.join(root, 'package-v2'), recovery = path.join(root, 'package-recovery');
const report = { root, complete: false, baselineManifest: V1, upgradeManifest: V2, checks: [], liveMailboxOpened: false };
const journal = path.join(root, 'qualification-progress.jsonl');
function check(name, condition, details) {
  assert(condition, name);
  const item = { name, ...(details ? { details } : {}) };
  report.checks.push(item);
  fs.appendFileSync(journal, JSON.stringify(item) + '\n', { flush: true });
  console.log('PASS', name);
}

function copyQualifiedPackage(to) {
  fs.mkdirSync(to);
  for (const entry of stagedManifest.files) {
    assert(/^(?:[\w.-]+\/)*[\w.-]+$/.test(entry.path) && !entry.path.split('/').includes('..'));
    const from = path.join(stage, entry.path), dest = path.join(to, entry.path);
    let parent = path.dirname(from);
    while (parent !== stage) {
      assert(fs.lstatSync(parent).isDirectory() && !fs.lstatSync(parent).isSymbolicLink());
      parent = path.dirname(parent);
    }
    const st = fs.lstatSync(from);
    assert(st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && st.size === entry.bytes);
    const bytes = fs.readFileSync(from);
    assert.equal(sha(bytes), entry.sha256);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, bytes, { flag: 'wx' });
  }
  fs.writeFileSync(path.join(to, path.basename(markerFile)), manifestBytes, { flag: 'wx' });
}

function onDb(file, callback, readOnly = true) {
  const db = new DatabaseSync(file, { readOnly });
  try { db.exec('PRAGMA busy_timeout=5000'); return callback(db); } finally { db.close(); }
}
const mailbox = directory => path.join(directory, 'mailbox.db');
const snapshot = directory => onDb(mailbox(directory), fingerprintMailbox);
const offlineSnapshot = directory => onDb(mailbox(directory), fingerprintMailbox, false);
const inbox = () => onDb(nativeFile, db => db.prepare(`SELECT id, session_id, type, delivery, enqueued_seq, time_created, payload
  FROM session_inbox ORDER BY id`).all());
const known = new Map(), nativeAdmissionAttempts = new Map();
const casePath = value => path.resolve(value).toLowerCase();
let service;

async function stopVerified(pid) {
  const stopped = await service.stop();
  assert(stopped.stopped && stopped.pid === pid, 'Do not perform an offline operation until the exact private writer has stopped.');
  assert(!fs.existsSync(path.join(root, '.local', 'state', 'opencode', 'service.json')));
}

// The Windows child can exit without deleting WAL/SHM files. Do not delete
// any sidecar: require SQLite to checkpoint it on the stopped test-owned
// source, then prove the complete logical contents did not change.
function settleStoppedLegacySource(directory) {
  const file = mailbox(directory);
  assert.equal(casePath(fs.realpathSync(directory)), casePath(directory));
  for (const ext of ['', '-wal', '-shm', '-journal']) {
    const st = fs.lstatSync(file + ext, { throwIfNoEntry: false });
    if (st) assert(st.isFile() && !st.isSymbolicLink() && st.nlink === 1);
  }
  const after = onDb(file, db => {
    const before = fingerprintMailbox(db);
    const row = db.prepare('PRAGMA main.wal_checkpoint(TRUNCATE)').get();
    assert.equal(row?.busy, 0, 'SQLite could not checkpoint the stopped fixture; leave it unchanged and stop.');
    const result = fingerprintMailbox(db);
    assert.deepEqual(result, before);
    return result;
  }, false);
  for (const ext of ['-wal', '-shm', '-journal']) assert(!fs.existsSync(file + ext), 'An unsettled sidecar remains; do not delete it or continue.');
  return after;
}

async function scopedPanel(manager, method) {
  const query = new URLSearchParams({ 'location[directory]': service.location });
  const result = await service.request('POST', `/api/rpc/opencode-session-link.crew-panel/${method}?${query}`, { input: { manager } });
  return result.output ?? result;
}

// Execute the exact package's normal tools through a synthetic host adapter.
// The isolated bundled service owns the native sessions and admits the mail
// to its real inbox via the pinned API. For this fixture only, queue with no
// resume, so this never requests a model turn. No agent tests use the live host.
async function useTools(pkg, directory, action) {
  const old = process.env.SESSION_LINK_DATA_DIR;
  let dispose;
  const tools = new Map();
  const context = { location: { directory: service.location }, session: {
    hook() {},
    async get({ sessionID }) {
      assert(known.has(sessionID), 'An unknown native session cannot enter the migration fixture.');
      return service.request('GET', `/api/session/${sessionID}`);
    },
    async synthetic({ sessionID, id, text, description, metadata }) {
      assert(known.has(sessionID) && /^msg_session_link_[0-9a-f]{64}$/.test(id));
      nativeAdmissionAttempts.set(id, (nativeAdmissionAttempts.get(id) ?? 0) + 1);
      return service.request('POST', `/api/session/${sessionID}/synthetic`, { id, text, description, metadata, delivery: 'queue', resume: false });
    },
  }, tool: { transform(edit) { edit({ add(tool) { tools.set(tool.name, tool); } }); } } };
  try {
    // Keep the fixture target through setup, all calls and disposal, not just
    // module evaluation. No fallback is possible if a lazy read is added.
    process.env.SESSION_LINK_DATA_DIR = directory;
    const mod = await import(pathToFileURL(path.join(pkg, 'index.js')).href);
    dispose = await mod.setup(context);
    return await action(async (name, input, sessionID) => {
      assert(known.has(sessionID));
      const tool = tools.get(`session_link_${name}`);
      assert(tool, `Fixture package did not register ${name}.`);
      return tool.execute(input, { sessionID, agent: 'general', messageID: 'msg_migration_fixture', id: `call_${randomUUID()}` });
    });
  } finally {
    try { await dispose?.(); }
    finally { if (old === undefined) delete process.env.SESSION_LINK_DATA_DIR; else process.env.SESSION_LINK_DATA_DIR = old; }
  }
}

try {
  const fixture = createMigrationFixture(root);
  const legacyPackage = await buildV031ReleaseFixture(root, v1);
  copyQualifiedPackage(v2);
  copyQualifiedPackage(recovery);
  fs.mkdirSync(fixture.legacyDir, { recursive: true });
  service = await createMigrationTestService(root);
  const gui = manifest => manifest.files.find(f => f.path === 'gui-experimental.cjs').sha256;
  const start = async (pkg, dir, digest, manifest) => {
    await service.start({ packageDirectory: pkg, mailboxDirectory: dir, expectedDigest: digest });
    await service.verifyPlugin(gui(manifest));
    return (await service.request('GET', '/api/info')).pid;
  };

  // Bootstrap only this new synthetic v1 fixture. Later selections require
  // the existing mailbox and follow the recorded cutover state.
  const oldPID = await start(v1, fixture.legacyDir, V1, legacyPackage.manifest);
  for (const title of ['Migration fixture manager', 'Migration fixture worker one', 'Migration fixture worker two', 'Migration fixture worker three']) {
    const session = await service.request('POST', '/api/session', { title, location: { directory: service.location } });
    assert(/^ses_[a-zA-Z0-9_-]+$/.test(session.id) && session.title === title);
    assert.equal(casePath(session.location.directory), casePath(service.location));
    known.set(session.id, session);
  }
  const [manager, ...workers] = known.keys();
  const oldMailbox = mailbox(fixture.legacyDir);
  onDb(oldMailbox, db => {
    const add = db.prepare(`INSERT INTO workers(session_id, name, manager, hired_at, status) VALUES (?,?,?,?,'active')`);
    workers.forEach((id, i) => add.run(id, `migration-fixture-worker-${i + 1}`, manager, Date.now()));
  }, false);
  await useTools(v1, fixture.legacyDir, async invoke => {
    await invoke('assign', { worker: workers[0], text: 'Synthetic work admitted before cutover.', idempotency_key: 'fixture-legacy' }, manager);
  });
  const originalMail = onDb(oldMailbox, db => db.prepare("SELECT mail_id FROM assignment_outbox WHERE status='admitted' ORDER BY rowid").all());
  const held = 'sl_migration_held_' + randomUUID();
  onDb(oldMailbox, db => db.prepare(`INSERT INTO mail(id, created_at, from_session, to_session, text, kind, status, next_retry_at)
    VALUES (?, ?, ?, ?, 'Synthetic held mail.', 'send', 'pending', ?)`)
    .run(held, Date.now(), manager, workers[1], Date.now() + 7 * 86400_000), false);
  const initialInbox = inbox();
  check('exact 0.3.1 opened schema 1 and its synthetic work entered the native inbox once',
    snapshot(fixture.legacyDir).version === 1 && originalMail.length === 1 && initialInbox.length === 1 &&
    initialInbox[0].id === 'msg_session_link_' + sha(originalMail[0].mail_id) && initialInbox[0].session_id === workers[0], { servicePID: oldPID });
  assert.throws(() => fixture.select('current'), /.+/);
  await stopVerified(oldPID);
  const prior = settleStoppedLegacySource(fixture.legacyDir);
  await fixture.prepare();
  const prepared = offlineSnapshot(fixture.candidateDir);
  assertMailboxPreserved(prior, prepared);
  check('a verified paused copy was prepared with the original still selectable and unchanged',
    fixture.inspect().state === 'prepared' && fixture.select('legacy').schemaVersion === 1 && prepared.version === 2 &&
    settleStoppedLegacySource(fixture.legacyDir).sha256 === prior.sha256 &&
    onDb(mailbox(fixture.candidateDir), db => makeRunMode(db).read().mode, false) === 'paused',
    { legacyTables: prior.tables.length, legacyObjects: prior.schema.length, candidateObjects: prepared.schema.length });
  await assert.rejects(service.start({ packageDirectory: v2, mailboxDirectory: fixture.candidateDir, expectedDigest: V2 }),
    { code: 'MIGRATION_NOT_AUTHORIZED' });
  fixture.armCutover();
  const armed = createMigrationFixture(root); // reopen journal; no health receipt exists yet
  assert.throws(() => armed.select('legacy'), /.+/);
  check('a cutover with no acknowledgement selects only the current schema-2 mailbox',
    armed.inspect().state === 'forward-only' && armed.select('current').schemaVersion === 2);

  const newPID = await start(v2, armed.select('current').directory, V2, stagedManifest);
  assert.notEqual(newPID, oldPID);
  assert.deepEqual(snapshot(armed.candidateDir), prepared);
  assert.deepEqual(inbox(), initialInbox);
  check('exact 0.4 opened the migrated copy without altering or resending legacy work',
    (await scopedPanel(manager, 'crewWorkPage')).status === 'ok', { servicePID: newPID });

  const currentFile = mailbox(armed.candidateDir);
  const started = onDb(currentFile, db => makeRunMode(db).set('active'), false);
  const brief = 'Synthetic cross-review requested after cutover.';
  const afterText = 'Synthetic submitted work persisted after cutover.';
  const result = await useTools(v2, armed.candidateDir, async invoke => {
    await invoke('run_start', { brief, idempotency_key: 'fixture-run-after-cutover', workers: workers.map((worker, i) => ({ worker, output: `memo-${i + 1}.txt` })) }, manager);
    const run = onDb(currentFile, db => db.prepare('SELECT id FROM crew_runs WHERE manager_session=?').get(manager));
    assert(run?.id);
    await invoke('run', { run_id: run.id, action: 'advance' }, manager);
    const attempts = onDb(currentFile, db => db.prepare("SELECT id, worker_session FROM assignment_attempts WHERE idempotency_source='run' ORDER BY rowid").all());
    assert.equal(attempts.length, 3);
    await invoke('report', { attempt_id: attempts[0].id, state: 'picked_up' }, attempts[0].worker_session);
    await invoke('report', { attempt_id: attempts[0].id, state: 'submitted', text: afterText }, attempts[0].worker_session);
    return { runID: run.id, attemptIDs: attempts.map(a => a.id) };
  });
  const admitted = onDb(currentFile, db => db.prepare(`SELECT o.mail_id, m.attempts FROM assignment_outbox o
    JOIN mail m ON m.id=o.mail_id WHERE o.status='admitted' AND m.status='delivered' ORDER BY o.mail_id`).all());
  const latestInbox = inbox();
  const afterReport = onDb(currentFile, db => db.prepare("SELECT * FROM assignment_reports WHERE attempt_id=? AND state='submitted' AND applied=1").get(result.attemptIDs[0]));
  const expectedIDs = admitted.map(row => 'msg_session_link_' + sha(row.mail_id)).sort();
  assert.deepEqual(latestInbox.map(row => row.id), expectedIDs);
  assert.deepEqual([...nativeAdmissionAttempts.keys()].sort(), expectedIDs);
  assert(admitted.every(row => row.attempts === 1) && [...nativeAdmissionAttempts.values()].every(n => n === 1));
  check('new run assignments and an applied report were stored and had single native admissions',
    afterReport?.text === afterText && admitted.length > initialInbox.length, { distinctAdmissions: admitted.length, newAttempts: result.attemptIDs.length });

  await stopVerified(newPID);
  const beforePause = offlineSnapshot(armed.candidateDir);
  const switched = createMigrationFixture(root);
  assert.throws(() => switched.select('legacy'), /.+/);
  await assert.rejects(service.start({ packageDirectory: v1, mailboxDirectory: switched.legacyDir, expectedDigest: V1 }),
    { code: 'MIGRATION_FORWARD_ONLY' });
  await assert.rejects(service.start({ packageDirectory: recovery, mailboxDirectory: switched.candidateDir, expectedDigest: V2 }),
    { code: 'MIGRATION_NOT_PAUSED' });
  switched.pauseCurrent();
  const paused = onDb(currentFile, db => makeRunMode(db).read(), false);
  assert.equal(paused.mode, 'paused');
  assert.notEqual(paused.epoch, started.epoch);
  const recoveredData = offlineSnapshot(switched.candidateDir);
  assertMailboxPreserved({ ...beforePause, tables: beforePause.tables.filter(t => t.name !== 'crew_run_mode') }, recoveredData);
  const recoveredPID = await start(recovery, switched.select('current').directory, V2, stagedManifest);
  assert(![oldPID, newPID].includes(recoveredPID));
  const recoveredBoard = await scopedPanel(manager, 'crewRunPage');
  assert(recoveredBoard.runs?.some(row => row.runID === result.runID));
  assert.deepEqual(snapshot(switched.candidateDir), recoveredData);
  assert.deepEqual(inbox(), latestInbox);
  assert.deepEqual(offlineSnapshot(switched.legacyDir), prior);
  const pending = onDb(currentFile, db => db.prepare('SELECT status, attempts FROM mail WHERE id=?').get(held));
  assert(pending?.status === 'pending' && pending.attempts === 0);
  assert.equal(onDb(nativeFile, db => db.prepare("SELECT count(*) n FROM session_message WHERE type='assistant'").get().n), 0);
  check('code-only recovery reopened the same paused mailbox with every new report and inbox record intact',
    recoveredBoard.status === 'ok', { servicePID: recoveredPID, version: recoveredData.version });
  report.complete = true;
} finally {
  try {
    await service?.stop();
    report.testServiceStopped = true;
  } catch (error) {
    report.complete = false;
    throw error;
  } finally {
    fs.writeFileSync(path.join(root, 'migration-qualification.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', flush: true });
    console.log(JSON.stringify(report));
  }
}

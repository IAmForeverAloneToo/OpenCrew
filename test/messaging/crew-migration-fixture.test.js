// Cutover-rehearsal tests for the Session Crew 0.4 migration fixture:
// scripts/session-crew-migration-fixture.mjs.
//
// Every fixture is synthetic: unique directories under Temp/opencode, a
// real 0.3.1 release package rebuilt from the frozen source commit whose own
// tools populate the legacy mailbox, and no live mailbox, plugin
// installation, config, credential or user data source. No host or native
// session is launched and no test sleeps to order its own steps. The
// procedure rehearses the operator runbook only: quiesced backup, distinct
// candidate adoption, a flushed cutover intent whose activation receipt may
// be lost, forward-only selection, preserved post-cutover writes, an
// idempotent operator pause, and fail-closed refusals for drift, alias and
// journal damage.
import assert from 'node:assert/strict';
import {
  appendFileSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync,
  readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  createMigrationFixture, MigrationFixtureError,
  MIGRATION_DB_NAME, MIGRATION_INTENT_SEAL_NAME, MIGRATION_JOURNAL_NAME, MIGRATION_RETAINED_DIR,
} from '../../scripts/session-crew-migration-fixture.mjs';
import { assertMailboxPreserved, fingerprintMailbox } from '../../scripts/session-crew-mailbox-fingerprint.mjs';
import { makeRunMode } from '../../src/messaging/run-mode.js';
import { buildV031ReleaseFixture } from './fixtures/crew-v031-package.mjs';

const BASE = join(process.env.LOCALAPPDATA ?? process.env.TEMP, 'Temp', 'opencode');
const V1_TABLES = [
  'mail', 'conversations', 'turns', 'workers', 'crew_ask_replies', 'waits',
  'assignments', 'assignment_attempts', 'assignment_reports', 'assignment_reviews',
  'assignment_closures', 'assignment_outbox', 'request_dispatches', 'request_items',
  'request_parts', 'sqlite_sequence',
];
const MANAGER = 'ses_migration_manager';
const WORKER1 = 'ses_migration_worker_1';
const WORKER2 = 'ses_migration_worker_2';
const WORKER3 = 'ses_migration_worker_3';

const sha256File = file => createHash('sha256').update(readFileSync(file)).digest('hex');

function newRoot() {
  mkdirSync(BASE, { recursive: true });
  return mkdtempSync(join(BASE, 'crew-migration-fixture-'));
}

function cleanup(directory) {
  try { rmSync(directory, { recursive: true, force: true }); } catch { /* a failed assertion may leave a handle open */ }
}

// A fixture error with a specific code (not just any throw).
function codeOf(error) {
  return error instanceof MigrationFixtureError ? error.code : null;
}

// ------------------------------------------------------- shared legacy source

// One genuinely populated 0.3.1 v1 mailbox, built once by the exact release
// package's own tools on a synthetic host. Every fixture stage receives a
// plain copy of this quiesced database, the way the coordinator stages the
// private service's stopped mailbox. Only the worker rows, one wait and the
// unrelated marker table are seeded directly because the release has no tool
// path for them without a native host session.
let legacyBuild = null;
let legacyPromise = null;

async function buildLegacySource() {
  const buildRoot = mkdtempSync(join(BASE, 'crew-migration-build-'));
  legacyBuild = buildRoot;
  const pkg = await buildV031ReleaseFixture(buildRoot, join(buildRoot, 'release-v031'));
  const dataDir = join(buildRoot, 'legacy-runtime');
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'mailbox.db');
  const tools = new Map();
  const script = {
    converse: [
      { action: 'reply', text: 'Synthetic worker clarification question.' },
      { action: 'final', text: 'Synthetic worker final answer.' },
    ],
    ask: 'Synthetic correlated ask answer.',
  };
  const info = (id, title) => ({
    id, title, agent: 'build', projectID: 'synthetic-migration',
    directory: buildRoot, location: { directory: buildRoot }, time: { created: 1, updated: 2, idle: 2 },
  });
  const sessions = new Map([
    [MANAGER, info(MANAGER, 'migration fixture manager')],
    [WORKER1, info(WORKER1, 'migration fixture healthy worker')],
    [WORKER2, info(WORKER2, 'migration fixture flaky worker')],
  ]);
  let seq = 0;
  const call = (name, input, sessionID = MANAGER) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`the 0.3.1 fixture package did not register ${name}`);
    return tool.execute(input, { sessionID, agent: 'build', id: `fixture_call_${++seq}`, messageID: `fixture_msg_${seq}` });
  };
  const context = {
    location: { directory: buildRoot },
    session: {
      hook() {},
      async get({ sessionID }) { return sessions.get(sessionID) ?? null; },
      // The synthetic host answers the healthy worker's turns through the
      // recorded tool paths while the sender is still blocked; every delivery
      // to the flaky worker fails. No step sleeps to order the responses.
      async synthetic(delivery) {
        if (delivery?.sessionID === WORKER2) throw new Error('synthetic admission failed for the flaky fixture worker');
        const kind = delivery?.metadata?.kind;
        if (kind === 'converse' && delivery.sessionID === WORKER1) {
          const step = script.converse.shift();
          if (!step) return;
          const convId = /conversation_id": "([^"]+)"/.exec(String(delivery.text))?.[1];
          if (!convId) throw new Error('fixture envelope lost its conversation id');
          await call(step.action === 'reply' ? 'session_link_reply' : 'session_link_final',
            { conversation_id: convId, text: step.text }, WORKER1);
        } else if (kind === 'ask' && delivery.sessionID === WORKER1) {
          await call('session_link_send',
            { to: delivery.metadata.fromSession, text: script.ask, reply_to: delivery.metadata.mailId }, WORKER1);
        }
      },
    },
    tool: { transform(edit) { edit({ add(tool) { tools.set(tool.name, tool); } }); } },
  };

  const priorEnv = process.env.SESSION_LINK_DATA_DIR;
  let plugin;
  try {
    process.env.SESSION_LINK_DATA_DIR = dataDir;
    plugin = await import(pathToFileURL(join(pkg.directory, 'index.js')).href + '?crew-migration-v031');
  } finally {
    if (priorEnv === undefined) delete process.env.SESSION_LINK_DATA_DIR;
    else process.env.SESSION_LINK_DATA_DIR = priorEnv;
  }
  const dispose = await plugin.setup(context);
  const db = new DatabaseSync(dbPath);
  try {
    const now = Date.now();
    const seedWorker = db.prepare(
      `INSERT INTO workers (session_id, name, title, role, manager, hired_at, status, last_task_at, fired_at)
       VALUES (?,?,?,?,?,?,?,?,?)`
    );
    seedWorker.run(WORKER1, 'migration-healthy', 'healthy fixture worker', 'synthetic role', MANAGER, now - 5000, 'active', null, null);
    seedWorker.run(WORKER2, 'migration-flaky', 'flaky fixture worker', 'synthetic role', MANAGER, now - 4000, 'active', null, null);
    seedWorker.run(WORKER3, 'migration-retired', 'retired fixture worker', 'synthetic role', MANAGER, now - 3000, 'fired', null, now - 2000);

    await call('session_link_assign', { worker: WORKER1, text: 'Synthetic migration task for the healthy worker.', idempotency_key: 'fixture-assign-healthy' });
    await call('session_link_assign', { worker: WORKER2, text: 'Synthetic migration task for the flaky worker.', idempotency_key: 'fixture-assign-flaky' });
    const healthy = db.prepare('SELECT * FROM assignments WHERE worker_session=?').get(WORKER1);
    assert.ok(healthy, 'the healthy assignment must exist');
    await call('session_link_report', { attempt_id: healthy.current_attempt_id, state: 'picked_up' }, WORKER1);
    await call('session_link_report', { attempt_id: healthy.current_attempt_id, state: 'submitted', text: 'Synthetic submitted report body.' }, WORKER1);
    await call('session_link_assignment', { assignment_id: healthy.id, action: 'review', attempt_id: healthy.current_attempt_id, decision: 'changes_requested', text: 'Synthetic review note.' });
    await call('session_link_assignment', { assignment_id: healthy.id, action: 'close', attempt_id: healthy.current_attempt_id, text: 'Synthetic close note.' });

    await call('session_link_dispatch', { to: [WORKER1, WORKER2], text: 'Synthetic dispatch request body.', idempotency_key: 'fixture-dispatch' });
    const request = db.prepare('SELECT request_id FROM request_items WHERE to_session=?').get(WORKER1);
    assert.ok(request, 'the dispatch must have created a request for the healthy worker');
    await call('session_link_answer', { request_id: request.request_id, text: 'Synthetic answer part one.', part: 1, total: 2 }, WORKER1);
    await call('session_link_answer', { request_id: request.request_id, text: 'Synthetic answer part two.', part: 2, total: 2 }, WORKER1);
    const dispatchID = db.prepare('SELECT dispatch_id FROM request_dispatches').get().dispatch_id;
    await call('session_link_collect', { dispatch_id: dispatchID });

    const asked = await call('session_link_ask', { to: WORKER1, text: 'Synthetic correlated question?' });
    assert.match(asked.content, /Reply from session/, `the correlated ask answer must be recorded: ${asked.content}`);

    const clarified = await call('session_link_converse', { to: WORKER1, text: 'Synthetic conversation opening turn.' });
    assert.match(clarified.content, /Clarification question from session/, `the clarification turn must be recorded: ${clarified.content}`);
    const conv = db.prepare('SELECT * FROM conversations WHERE to_session=?').get(WORKER1);
    assert.ok(conv, 'the conversation with the healthy worker must exist');
    const answered = await call('session_link_converse', { to: WORKER1, conversation_id: conv.id, text: 'Synthetic manager clarification answer.' });
    assert.match(answered.content, /Final answer from session/, `the final turn must be recorded: ${answered.content}`);
    const stuck = await call('session_link_converse', { to: WORKER2, text: 'Synthetic undeliverable conversation turn.' });
    assert.match(stuck.content, /could not be delivered/, `the flaky conversation must stay queued: ${stuck.content}`);

    db.exec('CREATE TABLE migration_marker (id INTEGER PRIMARY KEY, note TEXT NOT NULL)');
    db.prepare('INSERT INTO migration_marker (note) VALUES (?)').run('migration marker one');
    db.prepare('INSERT INTO migration_marker (note) VALUES (?)').run('migration marker two');
    db.prepare('INSERT INTO waits (waiter, target, started_at, expires_at) VALUES (?,?,?,?)')
      .run(WORKER1, MANAGER, now, now + 3_600_000);
  } finally {
    await dispose();
    db.close();
  }

  assert.equal(existsSync(`${dbPath}-wal`), false, 'the legacy source mailbox must be quiesced before it is copied');
  const check = new DatabaseSync(dbPath);
  try {
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, 1);
    assert.deepEqual(check.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check), ['ok']);
    const tables = check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name).sort();
    assert.deepEqual(tables, [...V1_TABLES, 'migration_marker'].sort(), 'the legacy source must hold the exact v1 tables');
    for (const table of V1_TABLES) {
      const n = Number(check.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n);
      assert.ok(n > 0, `legacy source table ${table} must be populated (got ${n})`);
    }
  } finally {
    check.close();
  }
  return { buildRoot, dbPath };
}

function legacyMailbox() {
  legacyPromise ??= buildLegacySource();
  return legacyPromise;
}

after(() => {
  if (legacyBuild) cleanup(legacyBuild);
});

// A fresh fixture stage holding a plain copy of the quiesced legacy source.
function newStage(t) {
  const root = newRoot();
  t.after(() => cleanup(root));
  const fixture = createMigrationFixture(root);
  return { root, fixture };
}

async function preparedStage(t) {
  const stage = newStage(t);
  const { dbPath } = await legacyMailbox();
  copyFileSync(dbPath, join(stage.fixture.legacyDir, MIGRATION_DB_NAME));
  await stage.fixture.prepare();
  return stage;
}

async function armedStage(t) {
  const stage = await preparedStage(t);
  stage.fixture.armCutover();
  return stage;
}

const journalOf = root => join(root, MIGRATION_JOURNAL_NAME);
const currentDbOf = stage => join(stage.fixture.candidateDir, MIGRATION_DB_NAME);

// ------------------------------------------------------------------- tests

test('createMigrationFixture accepts only a fresh direct nonlinked child of the approved base', t => {
  assert.throws(() => createMigrationFixture(null), TypeError);
  assert.throws(() => createMigrationFixture(42), TypeError);
  assert.throws(() => createMigrationFixture('relative/crew-migration-fixture-x'), error => codeOf(error) === 'MIGRATION_FIXTURE_ROOT');

  // Parent is the base but the name is not a fixture name.
  const other = mkdtempSync(join(BASE, 'other-prefix-'));
  t.after(() => cleanup(other));
  assert.throws(() => createMigrationFixture(other), error => codeOf(error) === 'MIGRATION_FIXTURE_ROOT');

  // Fixture name but not a direct child of the base.
  const nested = join(BASE, 'nested');
  mkdirSync(nested, { recursive: true });
  t.after(() => cleanup(nested));
  const notChild = join(nested, 'crew-migration-fixture-notchild');
  mkdirSync(notChild);
  assert.throws(() => createMigrationFixture(notChild), error => codeOf(error) === 'MIGRATION_FIXTURE_ROOT');

  // The base itself is not a fixture root.
  assert.throws(() => createMigrationFixture(BASE), error => codeOf(error) === 'MIGRATION_FIXTURE_ROOT');

  // Must already exist (the component guard refuses the absent path).
  assert.throws(() => createMigrationFixture(join(BASE, 'crew-migration-fixture-absent')),
    error => codeOf(error) === 'MIGRATION_PATH_MISSING');

  // A file, not a directory.
  const fileRoot = join(BASE, `crew-migration-fixture-file-${randomUUID().slice(0, 8)}`);
  writeFileSync(fileRoot, 'not a directory');
  t.after(() => { try { unlinkSync(fileRoot); } catch { /* keep the failure visible */ } });
  assert.throws(() => createMigrationFixture(fileRoot), error => codeOf(error) === 'MIGRATION_NOT_PLAIN');

  // Not fresh: conflicting artifacts are refused and retained.
  const dirty = newRoot();
  t.after(() => cleanup(dirty));
  writeFileSync(join(dirty, 'stray.txt'), 'conflicting artifact');
  assert.throws(() => createMigrationFixture(dirty), error => codeOf(error) === 'MIGRATION_CONFLICTING_ARTIFACTS');
  assert.ok(existsSync(join(dirty, 'stray.txt')), 'the conflicting artifact is retained for examination');

  // A symlinked root is an alias, not a plain child.
  const real = newRoot();
  t.after(() => cleanup(real));
  const linked = join(BASE, `crew-migration-fixture-link-${randomUUID().slice(0, 8)}`);
  try {
    symlinkSync(real, linked, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (error?.code === 'EPERM') t.log('symlink privilege unavailable on this host; the symlinked-root negative is skipped');
    else throw error;
  }
  if (existsSync(linked)) {
    try {
      assert.throws(() => createMigrationFixture(linked), error => codeOf(error) === 'MIGRATION_NOT_PLAIN');
    } finally {
      try { unlinkSync(linked); } catch { /* the assertion failure is the primary error */ }
    }
  }

  // The accepted root exposes only the frozen API.
  const root = newRoot();
  t.after(() => cleanup(root));
  const fixture = createMigrationFixture(root);
  assert.deepEqual(Object.keys(fixture).sort(),
    ['armCutover', 'candidateDir', 'inspect', 'legacyDir', 'pauseCurrent', 'prepare', 'select']);
  assert.equal(fixture.legacyDir, join(root, 'AppData', 'Local', 'Temp', 'opencode', 'legacy-mail'));
  assert.equal(fixture.candidateDir, join(root, 'AppData', 'Local', 'Temp', 'opencode', 'candidate-mail'));
  assert.ok(existsSync(join(root, '.config', 'opencode')), 'the synthetic profile .config/opencode exists');
  assert.ok(existsSync(join(root, '.local')), 'the synthetic profile .local exists');
});

test('prepare, arm and forward-only selection rehearse the cutover procedure end to end', async t => {
  const { root, fixture } = newStage(t);
  const { dbPath } = await legacyMailbox();
  copyFileSync(dbPath, join(fixture.legacyDir, MIGRATION_DB_NAME));

  // Legacy state: only the legacy mailbox is selectable.
  assert.equal(fixture.inspect().state, 'legacy');
  assert.deepEqual(fixture.select('legacy'), { directory: fixture.legacyDir, schemaVersion: 1 });
  assert.throws(() => fixture.select('current'), error => codeOf(error) === 'MIGRATION_NOT_AUTHORIZED');
  assert.throws(() => fixture.armCutover(), error => codeOf(error) === 'MIGRATION_NOT_PREPARED');
  assert.throws(() => fixture.pauseCurrent(), error => codeOf(error) === 'MIGRATION_NOT_AUTHORIZED');

  // One-shot prepare: retained backup, distinct adopted candidate, durable record.
  const legacyDb = join(fixture.legacyDir, MIGRATION_DB_NAME);
  const candidateDb = join(fixture.candidateDir, MIGRATION_DB_NAME);
  const retainedDb = join(root, MIGRATION_RETAINED_DIR, MIGRATION_DB_NAME);
  // A writable handle: its close checkpoints and removes the WAL/SHM a
  // read-only fingerprint pass would leave behind, so the staged source
  // stays quiesced for prepare.
  const originalDb = new DatabaseSync(legacyDb);
  const originalFingerprint = fingerprintMailbox(originalDb);
  originalDb.close();
  const prepared = await fixture.prepare();
  assert.equal(prepared.from, 1);
  assert.equal(prepared.to, 2);
  assert.equal(prepared.mode, 'paused');
  assert.equal(prepared.retainedBackup, retainedDb);

  assert.equal(fixture.inspect().state, 'prepared');
  const retainedHandle = new DatabaseSync(retainedDb, { readOnly: true });
  const retainedFingerprint = fingerprintMailbox(retainedHandle);
  retainedHandle.close();
  assert.equal(retainedFingerprint.version, 1);
  assert.equal(retainedFingerprint.sha256, originalFingerprint.sha256,
    'the retained backup holds the exact complete typed content of the quiesced source');

  const candidate = new DatabaseSync(candidateDb);
  t.after(() => { try { candidate.close(); } catch { /* closed below when the test passes */ } });
  assert.equal(candidate.prepare('PRAGMA user_version').get().user_version, 2);
  const adoptedFingerprint = fingerprintMailbox(candidate);
  assertMailboxPreserved(originalFingerprint, adoptedFingerprint);
  const modeRead = makeRunMode(candidate).read();
  assert.equal(modeRead.mode, 'paused');
  assert.equal(modeRead.epoch, prepared.modeEpoch);
  candidate.close();

  // The durable prepared record: state and digests/identity only, one line.
  const journal = journalOf(root);
  const raw = readFileSync(journal, 'utf8');
  assert.ok(raw.endsWith('\n'), 'the journal record is flushed as a complete line');
  const lines = raw.split('\n');
  assert.equal(lines.length, 2, 'exactly one record plus the trailing newline');
  const record = JSON.parse(lines[0]);
  assert.equal(record.type, 'prepared');
  assert.equal(record.fixtureId, basename(root));
  assert.equal(record.schemaFrom, 1);
  assert.equal(record.schemaTo, 2);
  assert.equal(record.modeEpoch, prepared.modeEpoch);
  assert.equal(record.original.digest, sha256File(legacyDb));
  assert.equal(record.retained.digest, sha256File(retainedDb));
  assert.equal(record.candidate.digest, sha256File(candidateDb));
  const id = statSync(candidateDb, { bigint: true });
  assert.deepEqual(record.candidate.identity, { dev: String(id.dev), ino: String(id.ino) });
  assert.ok(!raw.includes('Synthetic') && !raw.includes(WORKER1) && !raw.includes(MANAGER),
    'the journal carries no row bodies, worker ids or credentials');

  // Before the intent, the current mailbox is still refused.
  assert.throws(() => fixture.select('current'), error => codeOf(error) === 'MIGRATION_NOT_AUTHORIZED');
  assert.deepEqual(fixture.select('legacy'), { directory: fixture.legacyDir, schemaVersion: 1 });

  // Arm: flushed intent first, then the current mailbox is authorized.
  const armed = fixture.armCutover();
  assert.equal(armed.state, 'forward-only');
  assert.deepEqual(armed.current, { directory: fixture.candidateDir, schemaVersion: 2 });
  assert.equal(fixture.inspect().state, 'forward-only');
  const rawAfterArm = readFileSync(journal, 'utf8');
  assert.ok(rawAfterArm.endsWith('\n'));
  const intentLines = rawAfterArm.split('\n');
  assert.equal(intentLines.length, 3, 'the intent is appended, not rewritten');
  assert.equal(JSON.parse(intentLines[1]).type, 'cutover-intent');

  // Lost activation receipt: no further journal record is ever written, and
  // the forward-only selection still works from the intent alone.
  assert.deepEqual(fixture.select('current'), { directory: fixture.candidateDir, schemaVersion: 2 });
  assert.throws(() => fixture.select('legacy'), error => codeOf(error) === 'MIGRATION_FORWARD_ONLY');
  assert.equal(readFileSync(journal, 'utf8'), rawAfterArm, 'no later receipt was required or written');

  // Legitimate post-cutover writes are allowed, preserved and do not need a
  // pre-cutover fingerprint to keep selecting the current mailbox.
  const live = new DatabaseSync(candidateDb);
  live.prepare('INSERT INTO migration_marker (note) VALUES (?)').run('post-cutover work one');
  live.close();
  assert.deepEqual(fixture.select('current'), { directory: fixture.candidateDir, schemaVersion: 2 });
  const verify = new DatabaseSync(candidateDb);
  assert.deepEqual(verify.prepare('SELECT note FROM migration_marker ORDER BY id').all().map(row => row.note),
    ['migration marker one', 'migration marker two', 'post-cutover work one']);
  verify.close();

  // pauseCurrent uses the real mode API on that same current file, idempotently.
  const pausedOnce = fixture.pauseCurrent();
  assert.equal(pausedOnce.mode, 'paused');
  const pausedAgain = fixture.pauseCurrent();
  assert.equal(pausedAgain.epoch, pausedOnce.epoch, 'an idempotent pause does not change the epoch');
  const modeRows = new DatabaseSync(candidateDb).prepare('SELECT id, mode, epoch FROM crew_run_mode').all();
  assert.equal(modeRows.length, 1);
  assert.equal(modeRows[0].mode, 'paused');
  assert.equal(modeRows[0].epoch, pausedOnce.epoch);

  // The original legacy mailbox is untouched: still schema 1, still identical.
  const legacyCheck = new DatabaseSync(legacyDb, { readOnly: true });
  assert.equal(legacyCheck.prepare('PRAGMA user_version').get().user_version, 1);
  assert.equal(fingerprintMailbox(legacyCheck).sha256, originalFingerprint.sha256);
  legacyCheck.close();
  assert.equal(sha256File(legacyDb), record.original.digest);

  // One-shot in every direction: no replace, resume or restore.
  await assert.rejects(() => fixture.prepare(), error => codeOf(error) === 'MIGRATION_ALREADY_PREPARED');
  assert.throws(() => fixture.armCutover(), error => codeOf(error) === 'MIGRATION_ALREADY_ARMED');
});

test('prepare is one-shot and refuses missing, unquiesced, aliased or conflicting inputs', async t => {
  const { dbPath } = await legacyMailbox();

  // Missing legacy database.
  const empty = newStage(t);
  await assert.rejects(() => empty.fixture.prepare(), error => codeOf(error) === 'MIGRATION_FILE_MISSING');
  assert.equal(empty.fixture.inspect().state, 'legacy');

  // Not quiesced: a live -wal sidecar means the service has not stopped.
  const walStage = newStage(t);
  copyFileSync(dbPath, join(walStage.fixture.legacyDir, MIGRATION_DB_NAME));
  writeFileSync(join(walStage.fixture.legacyDir, `${MIGRATION_DB_NAME}-wal`), 'live wal');
  await assert.rejects(() => walStage.fixture.prepare(), error => codeOf(error) === 'MIGRATION_NOT_QUIESCED');
  assert.equal(walStage.fixture.inspect().state, 'legacy', 'nothing was written by the refused prepare');

  // Conflicting artifact in the candidate directory: refused and retained.
  const conflict = newStage(t);
  copyFileSync(dbPath, join(conflict.fixture.legacyDir, MIGRATION_DB_NAME));
  writeFileSync(join(conflict.fixture.candidateDir, 'stray.db'), 'conflicting artifact');
  await assert.rejects(() => conflict.fixture.prepare(), error => codeOf(error) === 'MIGRATION_CONFLICTING_ARTIFACTS');
  assert.ok(existsSync(join(conflict.fixture.candidateDir, 'stray.db')), 'the conflicting artifact is retained for examination');

  // Hardlink alias of the source database.
  const hardlinked = newStage(t);
  linkSync(dbPath, join(hardlinked.fixture.legacyDir, MIGRATION_DB_NAME));
  try {
    await assert.rejects(() => hardlinked.fixture.prepare(), error => codeOf(error) === 'MIGRATION_NOT_PLAIN');
  } finally {
    try { unlinkSync(join(hardlinked.fixture.legacyDir, MIGRATION_DB_NAME)); } catch { /* keep the assertion error primary */ }
  }

  // Symlink alias of the source database (skipped without symlink privilege).
  const symlinked = newStage(t);
  const linkPath = join(symlinked.fixture.legacyDir, MIGRATION_DB_NAME);
  try {
    symlinkSync(dbPath, linkPath, 'file');
  } catch (error) {
    if (error?.code === 'EPERM') t.log('symlink privilege unavailable on this host; the symlinked-database negative is skipped');
    else throw error;
  }
  if (existsSync(linkPath)) {
    try {
      await assert.rejects(() => symlinked.fixture.prepare(), error => codeOf(error) === 'MIGRATION_NOT_PLAIN');
    } finally {
      try { unlinkSync(linkPath); } catch { /* keep the assertion error primary */ }
    }
  }

  // Wrong source schema version.
  const wrongVersion = newStage(t);
  const wrongDb = join(wrongVersion.fixture.legacyDir, MIGRATION_DB_NAME);
  copyFileSync(dbPath, wrongDb);
  const bump = new DatabaseSync(wrongDb);
  bump.exec('PRAGMA user_version = 2');
  bump.close();
  await assert.rejects(() => wrongVersion.fixture.prepare(), error => codeOf(error) === 'MIGRATION_SCHEMA');
});

test('armCutover refuses drift and alias while keeping the branch examinable', async t => {
  const { dbPath } = await legacyMailbox();

  // Content drift after prepare (still paused): the arm fails closed and the
  // branch stays examinable as a prepared, selectable legacy stage.
  const drifted = await preparedStage(t);
  const driftDb = currentDbOf(drifted);
  const drift = new DatabaseSync(driftDb);
  drift.prepare('INSERT INTO migration_marker (note) VALUES (?)').run('pre-cutover drift');
  drift.close();
  assert.throws(() => drifted.fixture.armCutover(), error => codeOf(error) === 'MIGRATION_DRIFT');
  assert.equal(drifted.fixture.inspect().state, 'prepared');
  assert.deepEqual(drifted.fixture.select('legacy'), { directory: drifted.fixture.legacyDir, schemaVersion: 1 });
  assert.throws(() => drifted.fixture.select('current'), error => codeOf(error) === 'MIGRATION_NOT_AUTHORIZED');
  assert.ok(existsSync(driftDb), 'the drifted candidate is retained for examination');

  // Hardlink alias of the prepared candidate.
  const aliased = await preparedStage(t);
  const aliasPath = join(aliased.root, 'alias.db');
  linkSync(currentDbOf(aliased), aliasPath);
  try {
    assert.throws(() => aliased.fixture.armCutover(), error => codeOf(error) === 'MIGRATION_NOT_PLAIN');
  } finally {
    try { unlinkSync(aliasPath); } catch { /* keep the assertion error primary */ }
  }
  assert.equal(aliased.fixture.inspect().state, 'prepared');

  // Identity swap: identical bytes in a different file are not the recorded current.
  const swapped = await preparedStage(t);
  const swappedDb = currentDbOf(swapped);
  const saved = join(swapped.root, 'saved.db');
  renameSync(swappedDb, saved);
  copyFileSync(saved, swappedDb);
  assert.throws(() => swapped.fixture.armCutover(), error => codeOf(error) === 'MIGRATION_DRIFT');
  assert.equal(swapped.fixture.inspect().state, 'prepared');
  assert.ok(existsSync(swappedDb), 'the replacement file is retained for examination');

  // Mode no longer the recorded paused policy.
  const activated = await preparedStage(t);
  const activatedDb = new DatabaseSync(currentDbOf(activated));
  makeRunMode(activatedDb).set('active');
  activatedDb.close();
  assert.throws(() => activated.fixture.armCutover(), error => codeOf(error) === 'MIGRATION_DRIFT');
  assert.equal(activated.fixture.inspect().state, 'prepared');

  // pauseCurrent is not authorized before the intent.
  const early = await preparedStage(t);
  assert.throws(() => early.fixture.pauseCurrent(), error => codeOf(error) === 'MIGRATION_NOT_AUTHORIZED');

  // The untouched source stays reusable for other stages.
  assert.ok(existsSync(dbPath));
});

test('a missing, torn or malformed journal fails closed', async t => {
  const operations = fixture => [
    () => fixture.inspect(),
    () => fixture.select('legacy'),
    () => fixture.select('current'),
    () => fixture.armCutover(),
    () => fixture.pauseCurrent(),
  ];
  const failClosed = async (stage, pattern) => {
    for (const operation of operations(stage.fixture)) {
      assert.throws(() => operation(), error => codeOf(error) === pattern,
        `the ${operation.name || 'operation'} must fail closed with ${pattern}`);
    }
    await assert.rejects(() => stage.fixture.prepare(), error => codeOf(error) === pattern,
      'prepare must fail closed');
    assert.ok(existsSync(currentDbOf(stage)), 'the artifacts are retained for examination');
  };

  // Missing journal after prepare.
  const missing = await preparedStage(t);
  unlinkSync(journalOf(missing.root));
  await failClosed(missing, 'MIGRATION_JOURNAL_MISSING');

  // Missing journal after the intent: forward-only state is also unprovable.
  const missingArmed = await armedStage(t);
  unlinkSync(journalOf(missingArmed.root));
  await failClosed(missingArmed, 'MIGRATION_JOURNAL_MISSING');

  // Torn journal: the last record was cut mid-line.
  const torn = await preparedStage(t);
  const tornJournal = journalOf(torn.root);
  const tornBytes = readFileSync(tornJournal);
  truncateSync(tornJournal, tornBytes.length - 3);
  await failClosed(torn, 'MIGRATION_JOURNAL_TORN');

  // Malformed journal: a non-JSON record.
  const malformed = await preparedStage(t);
  appendFileSync(journalOf(malformed.root), 'this is not json\n');
  await failClosed(malformed, 'MIGRATION_JOURNAL_MALFORMED');

  // Malformed journal: a valid JSON record with an unknown type.
  const typed = await preparedStage(t);
  appendFileSync(journalOf(typed.root), `${JSON.stringify({ type: 'restore', at: Date.now() })}\n`);
  await failClosed(typed, 'MIGRATION_JOURNAL_MALFORMED');

  // A journal from a different fixture is not accepted.
  const foreign = await preparedStage(t);
  const other = await preparedStage(t);
  const foreignRecord = JSON.parse(readFileSync(journalOf(foreign.root), 'utf8').split('\n')[0]);
  foreignRecord.fixtureId = 'crew-migration-fixture-somewhere-else';
  writeFileSync(journalOf(foreign.root), `${JSON.stringify(foreignRecord)}\n`);
  await failClosed(foreign, 'MIGRATION_JOURNAL_MALFORMED');
  assert.equal(other.fixture.inspect().state, 'prepared', 'the neighbouring fixture is unaffected');
});

test('after the intent only the recorded current file is selectable and pausable', async t => {
  const stage = await armedStage(t);
  const currentDb = currentDbOf(stage);

  // A hardlink alias of the current database is not a plain current file.
  const aliasPath = join(stage.root, 'alias.db');
  linkSync(currentDb, aliasPath);
  try {
    assert.throws(() => stage.fixture.select('current'), error => codeOf(error) === 'MIGRATION_NOT_PLAIN');
    assert.throws(() => stage.fixture.pauseCurrent(), error => codeOf(error) === 'MIGRATION_NOT_PLAIN');
  } finally {
    try { unlinkSync(aliasPath); } catch { /* keep the assertion error primary */ }
  }

  // Once plain again, selection and pause work.
  assert.deepEqual(stage.fixture.select('current'), { directory: stage.fixture.candidateDir, schemaVersion: 2 });
  assert.equal(stage.fixture.pauseCurrent().mode, 'paused');

  // Identity swap after the intent: identical bytes are still not the current.
  const saved = join(stage.root, 'saved.db');
  renameSync(currentDb, saved);
  copyFileSync(saved, currentDb);
  assert.throws(() => stage.fixture.select('current'), error => codeOf(error) === 'MIGRATION_DRIFT');
  assert.throws(() => stage.fixture.pauseCurrent(), error => codeOf(error) === 'MIGRATION_DRIFT');
  assert.equal(stage.fixture.inspect().state, 'forward-only', 'the intent stays authoritative');
  assert.ok(existsSync(currentDb), 'the replacement is retained for examination');
});

test('a known fixture root can be reopened after prepare and after the intent to continue recovery', async t => {
  const stage = await preparedStage(t);
  for (const child of ['package-v1', 'package-v2', 'package-recovery', 'synthetic-project', 'source-v031', '.cache']) mkdirSync(join(stage.root, child));
  writeFileSync(join(stage.root, 'qualification-progress.jsonl'), '{"name":"fixture started"}\n');

  // Reopen the same nonempty root in the prepared state.
  const reopened = createMigrationFixture(stage.root);
  assert.equal(reopened.legacyDir, stage.fixture.legacyDir);
  assert.equal(reopened.candidateDir, stage.fixture.candidateDir);
  assert.equal(reopened.inspect().state, 'prepared');
  assert.deepEqual(reopened.select('legacy'), { directory: reopened.legacyDir, schemaVersion: 1 });
  assert.throws(() => reopened.select('current'), error => codeOf(error) === 'MIGRATION_NOT_AUTHORIZED');
  await assert.rejects(() => reopened.prepare(), error => codeOf(error) === 'MIGRATION_ALREADY_PREPARED');

  // The reopened fixture can arm and then serve the current mailbox.
  reopened.armCutover();
  assert.equal(reopened.inspect().state, 'forward-only');
  assert.deepEqual(reopened.select('current'), { directory: reopened.candidateDir, schemaVersion: 2 });

  // Reopen again after the intent: recovery stays forward-only and pausable.
  const recovery = createMigrationFixture(stage.root);
  assert.equal(recovery.inspect().state, 'forward-only');
  assert.throws(() => recovery.select('legacy'), error => codeOf(error) === 'MIGRATION_FORWARD_ONLY');
  assert.equal(recovery.pauseCurrent().mode, 'paused');

  // An unknown root entry is not part of the known layout and is refused.
  const tampered = await preparedStage(t);
  writeFileSync(join(tampered.root, 'unexpected.txt'), 'not part of the layout');
  assert.throws(() => createMigrationFixture(tampered.root), error => codeOf(error) === 'MIGRATION_CONFLICTING_ARTIFACTS');
  assert.ok(existsSync(join(tampered.root, 'unexpected.txt')), 'the unexpected entry is retained for examination');

  // A layout directory replaced by a link is refused on reopen.
  const linkedStage = await preparedStage(t);
  const sibling = join(linkedStage.root, 'AppData', 'Local', 'Temp', 'opencode', 'candidate-mail-moved');
  renameSync(linkedStage.fixture.candidateDir, sibling);
  let linked = false;
  try {
    symlinkSync(sibling, linkedStage.fixture.candidateDir, process.platform === 'win32' ? 'junction' : 'dir');
    linked = true;
  } catch (error) {
    if (error?.code === 'EPERM') t.log('symlink privilege unavailable on this host; the linked-layout-directory negative is skipped');
    else throw error;
  }
  if (linked) {
    try {
      assert.throws(() => createMigrationFixture(linkedStage.root), error => codeOf(error) === 'MIGRATION_NOT_PLAIN');
    } finally {
      try { unlinkSync(linkedStage.fixture.candidateDir); } catch { /* keep the assertion error primary */ }
    }
  }
  renameSync(sibling, linkedStage.fixture.candidateDir);
});

test('losing the complete cutover journal tail cannot make the old mailbox authoritative', async t => {
  const { fixture, root } = await armedStage(t);
  const file = join(fixture.candidateDir, MIGRATION_DB_NAME);
  const db = new DatabaseSync(file);
  try { db.exec('CREATE TABLE synthetic_after_cutover (body TEXT); INSERT INTO synthetic_after_cutover VALUES (\'kept\')'); }
  finally { db.close(); }
  const [prepared] = readFileSync(journalOf(root), 'utf8').split('\n');
  writeFileSync(journalOf(root), prepared + '\n');
  const resumed = createMigrationFixture(root);
  assert.equal(resumed.inspect().state, 'forward-only');
  assert.throws(() => resumed.select('legacy'), { code: 'MIGRATION_FORWARD_ONLY' });
  assert.deepEqual(resumed.select('current'), { directory: fixture.candidateDir, schemaVersion: 2 });
  const read = new DatabaseSync(file, { readOnly: true });
  try { assert.equal(read.prepare('SELECT body FROM synthetic_after_cutover').get().body, 'kept'); }
  finally { read.close(); }
  writeFileSync(join(root, MIGRATION_INTENT_SEAL_NAME), '{"type":"cutover-intent"');
  for (const target of ['legacy', 'current']) assert.throws(() => resumed.select(target), { code: 'MIGRATION_JOURNAL_TORN' });
});

test('cutover identity rejects lossy numbers and compares adjacent file identifiers exactly', async t => {
  const { fixture, root } = await armedStage(t);
  const journal = journalOf(root), seal = join(root, MIGRATION_INTENT_SEAL_NAME);
  const [prepared, intent] = readFileSync(journal, 'utf8').trimEnd().split('\n').map(JSON.parse);
  const original = prepared.candidate.identity.ino;
  assert.equal(typeof original, 'string');
  // These two NTFS-sized IDs collapse to one Number. Replacing only the
  // spelling in both witnesses must still not authorize a different file.
  assert.equal(Number('14073748835673412'), Number('14073748835673413'));
  const writePair = value => {
    prepared.candidate.identity.ino = value;
    intent.current.identity.ino = value;
    writeFileSync(journal, `${JSON.stringify(prepared)}\n${JSON.stringify(intent)}\n`);
    writeFileSync(seal, `${JSON.stringify(intent)}\n`);
  };
  writePair(Number(original));
  assert.throws(() => fixture.select('current'), { code: 'MIGRATION_JOURNAL_MALFORMED' });
  writePair(String(BigInt(original) + 1n));
  assert.throws(() => fixture.select('current'), { code: 'MIGRATION_DRIFT' });
  writePair(original);
  assert.equal(fixture.select('current').schemaVersion, 2);
});

test('arm rechecks the original source and the retained backup immediately before the intent', async t => {
  // A late write to the original source after prepare fails the arm.
  const stage = await preparedStage(t);
  const legacyDb = join(stage.fixture.legacyDir, MIGRATION_DB_NAME);
  const late = new DatabaseSync(legacyDb);
  late.prepare('INSERT INTO migration_marker (note) VALUES (?)').run('late source write');
  late.close();
  assert.throws(() => stage.fixture.armCutover(), error => codeOf(error) === 'MIGRATION_DRIFT');
  assert.equal(stage.fixture.inspect().state, 'prepared');
  assert.ok(existsSync(currentDbOf(stage)), 'the prepared branch is retained for examination');

  // A changed retained backup also fails the arm.
  const retained = await preparedStage(t);
  const retainedDb = join(retained.root, MIGRATION_RETAINED_DIR, MIGRATION_DB_NAME);
  const tamper = new DatabaseSync(retainedDb);
  tamper.prepare('INSERT INTO migration_marker (note) VALUES (?)').run('retained tamper');
  tamper.close();
  assert.throws(() => retained.fixture.armCutover(), error => codeOf(error) === 'MIGRATION_DRIFT');
  assert.equal(retained.fixture.inspect().state, 'prepared');

  // An untouched stage still arms: the source recheck tolerates the empty
  // WAL/SHM sidecars the fixture's own read-only verification passes leave.
  const clean = await preparedStage(t);
  clean.fixture.armCutover();
  assert.equal(clean.fixture.inspect().state, 'forward-only');
});

test('select accepts only the two fixed target strings', async t => {
  const stage = await armedStage(t);
  for (const bad of [undefined, null, '', 'legacy ', 'CURRENT', 'future', '/arbitrary/path', join(stage.root, 'AppData')]) {
    assert.throws(() => stage.fixture.select(bad), TypeError,
      `select must refuse the arbitrary target ${JSON.stringify(bad)}`);
  }
  assert.throws(() => createMigrationFixture(), TypeError);
});

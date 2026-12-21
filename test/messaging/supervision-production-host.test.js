// Focused production supervision host tests (deepwork phase 2, lane B).
//
// All fixtures are synthetic: an Ed25519 key generated in memory, a schema-2
// style mailbox under the approved Temp/opencode base in a NON-stage
// directory, and no external tasks, providers or live systems. These tests
// exercise the private library seam (attachProductionSupervision,
// createProductionRunSupervisor, the additive supervisor catalog and the
// makeCrewRuns production wiring), never the installed plugin.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createAssignmentTools } from '../../src/messaging/assignments.js';
import { makeCrewRuns } from '../../src/messaging/crew-runs.js';
import { makeRunMode } from '../../src/messaging/run-mode.js';
import { draftSupervisionGrant } from '../../src/messaging/supervision/authority.js';
import { canonicalGrantPayload, GRANT_NAME } from '../../src/messaging/supervision/grant.js';
import { attachProductionSupervision } from '../../src/messaging/supervision/production-host.js';
import {
  SUPERVISOR_CATALOG_DDL, applySupervisorCatalogDDL, ensureSupervisorCatalogInWrite, inspectSupervisorCatalog,
} from '../../src/messaging/supervision/production-catalog.js';
import { readSupervisorNotices } from '../../src/messaging/supervision/run-supervisor.js';

const manager = 'ses_production_manager';
const workers = ['ses_production_author1', 'ses_production_author2', 'ses_production_author3'];
const projectID = 'synthetic-production-project';
const novel = 'Synthetic production brief text that must never enter a notice.';
const base = () => process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : join(tmpdir(), 'opencode');
const pathKey = file => process.platform === 'win32' ? resolve(file).toLowerCase() : resolve(file);

async function waitFor(reader, label, timeout = 8000) {
  const deadline = Date.now() + timeout;
  let observed;
  while (Date.now() < deadline) {
    if ((observed = await reader())) return observed;
    await delay(20);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function fixture(t) {
  mkdirSync(base(), { recursive: true });
  // A non-stage directory: the production seam must not depend on the
  // development stage fence in any way.
  const directory = mkdtempSync(join(base(), 'sc-production-host-'));
  const dbFile = join(directory, 'mailbox.db');
  const grantFile = join(directory, GRANT_NAME);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const outsider = generateKeyPairSync('ed25519').privateKey;
  const admissions = [];
  let seq = 0;
  let barrier = null;
  let nativeOverride;
  let mailboxVerified = true;

  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL');
  const attached = new Set();
  t.after(async () => {
    try { await Promise.all([...attached].map(host => host.dispose())); }
    finally { db.close(); rmSync(directory, { recursive: true, force: true, maxRetries: 10 }); }
  });
  db.exec(`CREATE TABLE mail(id TEXT PRIMARY KEY,status TEXT,last_error TEXT,delivered_at INTEGER);
    CREATE TABLE workers(session_id TEXT PRIMARY KEY,name TEXT,manager TEXT,status TEXT,hired_at INTEGER,fired_at INTEGER);`);
  for (const worker of workers) db.prepare("INSERT INTO workers VALUES(?,?,?,'active',1,NULL)").run(worker, worker, manager);

  const getSessionInfo = async id => {
    if (barrier) {
      const override = await barrier(id);
      if (override !== undefined) return override;
    }
    if (id === manager && nativeOverride !== undefined) return nativeOverride;
    return { id, projectID, location: { directory }, time: {} };
  };
  const isVerifiedMailbox = target => {
    try {
      if (!mailboxVerified) return false;
      const file = target?.prepare?.('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
      return typeof file === 'string' && pathKey(file) === pathKey(dbFile);
    } catch { return false; }
  };
  const runMode = makeRunMode(db, { initialize: true });
  const a = createAssignmentTools({ db, runMode, getSessionInfo,
    insertMail: row => db.prepare("INSERT INTO mail(id,status) VALUES(?,'pending')").run(row.id),
    async admitMail(row) {
      admissions.push(row.id);
      db.prepare("UPDATE mail SET status='delivered',delivered_at=? WHERE id=?").run(Date.now(), row.id);
      return { ok: true, status: 'admitted' };
    },
  });
  // The frozen private adapter is wrapped in a mutable copy so focused tests
  // can observe the exact commit guard contract without touching the ledger.
  const runAdapter = { checkWorkers: a.runAdapter.checkWorkers, submit: a.runAdapter.submit, lookup: a.runAdapter.lookup };
  const engine = makeCrewRuns({ db, assignmentAdapter: runAdapter, runMode, supervision: { isVerifiedMailbox } });
  const invoke = (name, input, id = manager) => {
    const tool = [...engine.tools, ...a.tools].find(x => x.name === `opencrew_${name}`);
    return tool.execute(input, { sessionID: id, agent: 'test', messageID: 'msg_production', id: `call_${++seq}` });
  };
  runMode.set('active');
  await invoke('run_start', { idempotency_key: 'production-supervisor', brief: novel, workers: workers.map(w => ({ worker: w, output: `Output ${w}` })) });
  const runID = engine.readRuns({ manager }).runs[0].runID;
  await invoke('run', { run_id: runID, action: 'advance' });

  const identity = (() => { const stat = lstatSync(dbFile, { bigint: true }); return { dev: String(stat.dev), ino: String(stat.ino) }; })();
  const nativeManager = { id: manager, location: { directory }, projectID, time: {} };
  const release = { packageSha256: 'a'.repeat(64), mailboxIdentity: identity, publicKey };
  const envelopeOf = (payload, key = privateKey) => {
    const bytes = canonicalGrantPayload(payload);
    return Buffer.from(JSON.stringify({ payload: JSON.parse(bytes), signature: sign(null, bytes, key).toString('base64url') }));
  };
  const draft = () => {
    const drafted = draftSupervisionGrant({ db, assignmentAdapter: a.runAdapter, runMode, release,
      nativeManager, runID, now: Date.now() - 10, durationMs: 3_600_000 });
    assert(drafted, 'the draft must be producible from the admitted author plan');
    return JSON.parse(drafted.bytes);
  };
  const putGrant = (payload, key = privateKey, flag = 'wx') => writeFileSync(grantFile, envelopeOf(payload, key), { flag });
  const attach = async (opts = {}) => {
    const host = await attachProductionSupervision({ directory,
      context: { location: { directory, project: { id: projectID } } },
      db, getSessionInfo, engine, assignmentAdapter: runAdapter, runMode, release, isVerifiedMailbox,
      pollIntervalMs: 100, supervisorIntervalMs: 100, ...opts });
    attached.add(host);
    return host;
  };

  const attempts = phase => db.prepare('SELECT attempt_id AS id,worker,slot FROM crew_run_steps WHERE run_id=? AND phase=? ORDER BY slot').all(runID, phase);
  const reports = async (phase, { count = 3, body = novel } = {}) => {
    for (const x of attempts(phase).slice(0, count)) {
      await invoke('report', { attempt_id: x.id, state: 'picked_up' }, x.worker);
      await invoke('report', { attempt_id: x.id, state: 'submitted', text: `${body} ${x.slot}.` }, x.worker);
    }
  };
  const claimStatus = action => {
    try { return db.prepare('SELECT status FROM crew_supervision_claims WHERE run_id=? AND action=?').get(runID, action)?.status ?? null; }
    catch { return null; } // an absent catalog is the same as no claim.
  };
  const catalogState = () => { try { return inspectSupervisorCatalog(db).present ? 'present' : 'absent'; } catch { return 'invalid'; } };
  const supervisorObjects = () => db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'crew_supervision%' ORDER BY name").all().map(r => r.name);
  const noteCodes = () => readSupervisorNotices(db, { manager, runID }).map(n => n.code);
  const userVersion = () => db.prepare('PRAGMA user_version').get().user_version;
  return { directory, db, dbFile, grantFile, mode: runMode, adapter: runAdapter, engine, invoke, runID, nativeManager,
    release, privateKey, outsider, admissions, attempts, reports, claimStatus, catalogState, supervisorObjects, noteCodes, userVersion,
    attach, draft, putGrant, setBarrier: fn => { barrier = fn; }, setNative: value => { nativeOverride = value; },
    setVerified: value => { mailboxVerified = value; } };
}

test('production wiring accepts only the exact verified-mailbox object and the bridge rechecks it before advancing', async t => {
  const f = await fixture(t);
  assert.equal(typeof f.engine.advanceSupervised, 'function');
  assert.throws(() => makeCrewRuns({ db: f.db, assignmentAdapter: f.adapter, supervision: { isVerifiedMailbox: 'no' } }), TypeError);
  assert.throws(() => makeCrewRuns({ db: f.db, assignmentAdapter: f.adapter, runMode: f.mode, supervision: { isVerifiedMailbox: () => true, extra: 1 } }), TypeError);
  assert.throws(() => makeCrewRuns({ db: f.db, assignmentAdapter: f.adapter, supervision: { isVerifiedMailbox: () => true } }), /run mode policy/);
  f.setVerified(false);
  assert.throws(() => makeCrewRuns({ db: f.db, assignmentAdapter: f.adapter, runMode: f.mode, supervision: { isVerifiedMailbox: () => false } }), /verified production mailbox/);
  const epoch = f.mode.begin();
  await assert.rejects(async () => f.engine.advanceSupervised({ manager, runID: f.runID, epoch, checkDispatch: () => true }), /verified production mailbox/i);
  f.setVerified(true);
  // Positive control: a verified connection reaches the independent ban on
  // starting authors. This must be a prepared run, not the already admitted
  // one returned by fixture().
  await f.invoke('run_start', {
    idempotency_key: 'supervisor-cannot-start-authors', brief: novel,
    workers: workers.map(worker => ({ worker, output: `Output ${worker}` })),
  });
  const prepared = f.engine.readRuns({ manager }).runs.find(run => run.runID !== f.runID);
  assert.equal(prepared?.status, 'prepared');
  const before = f.admissions.slice();
  await assert.rejects(async () => f.engine.advanceSupervised({ manager, runID: prepared.runID, epoch, checkDispatch: () => true }), /cannot start or replace an author/);
  assert.deepEqual(f.admissions, before);
});

test('an idle service without a grant stays inert: no tables, no DDL, no writes, passive empty notes', async t => {
  const f = await fixture(t);
  const userVersionBefore = f.userVersion();
  const host = await f.attach();
  await f.reports('author');
  const before = f.admissions.slice();
  await delay(600);
  assert.deepEqual(f.supervisorObjects(), []);
  assert.deepEqual(f.admissions, before);
  assert.equal(f.attempts('review').length, 0);
  assert.deepEqual(host.readNotes({ manager, runs: [{ runID: f.runID }] }), []);
  assert.deepEqual(host.readNotes({ manager: 'ses_outsider', runs: [{ runID: f.runID }] }), []);
  assert.equal(f.userVersion(), userVersionBefore);
  assert.throws(() => applySupervisorCatalogDDL(f.db), /open caller transaction/);
  assert.throws(() => ensureSupervisorCatalogInWrite(f.db), /authorized write transaction/);
  assert.equal(f.claimStatus('dispatch_reviews'), null);
  await host.dispose();
});

test('the exact verified host location project ID and callbacks are hard requirements', async t => {
  const f = await fixture(t);
  await assert.rejects(async () => f.attach({ context: { location: { directory: f.directory } } }), /verified project/i);
  await assert.rejects(async () => f.attach({ context: { location: { directory: f.directory, project: { id: '' } } } }), /verified project/i);
  await assert.rejects(async () => f.attach({ isVerifiedMailbox: null }), /verified mailbox callback/i);
  await assert.rejects(async () => f.attach({ getSessionInfo: 'no' }), /host session reader/i);
});

test('a valid signed grant opts in without reload, creates the catalog only inside the authorized write, and reconciles to a passive notice', async t => {
  const f = await fixture(t);
  const userVersionBefore = f.userVersion();
  const host = await f.attach();
  await f.reports('author');
  const beforeReviews = f.admissions.length;
  f.putGrant(f.draft());
  await waitFor(() => f.claimStatus('dispatch_reviews') === 'returned' && f.attempts('review').length === 3, 'the three reviews dispatched');
  assert.equal(f.admissions.length, beforeReviews + 3);
  assert.equal(f.catalogState(), 'present');
  assert.deepEqual(f.supervisorObjects().sort(), ['crew_supervision_claims', 'crew_supervision_notices']);
  assert.equal(f.userVersion(), userVersionBefore, 'the additive catalog never raises the mailbox schema version');
  await f.reports('review');
  await waitFor(() => f.engine.readRun({ manager, runID: f.runID }).status === 'ready_for_decision', 'the passive human-decision notice');
  assert.equal(f.claimStatus('reconcile_ready'), 'returned');
  const notes = host.readNotes({ manager, runs: [{ runID: f.runID }] });
  assert.equal(notes.length, 1);
  assert.match(notes[0], /No approval was recorded\./);
  assert(!notes[0].includes(novel));
  f.db.prepare("UPDATE crew_supervision_notices SET details=? WHERE code='human-decision-required'").run('synthetic malformed details {');
  assert.deepEqual(host.readNotes({ manager, runs: [{ runID: f.runID }] }), notes, 'a production notice never reads persisted detail bodies');
  assert.deepEqual(host.readNotes({ manager, runs: [{ runID: 'run_other' }] }), []);
  await host.dispose();
  assert.deepEqual(host.readNotes({ manager, runs: [{ runID: f.runID }] }), []), 'a disposed host reads nothing';
  // Retained records stay factual without any grant: a fresh passive reader
  // sees them, and reading confers no control.
  rmSync(f.grantFile, { force: true });
  const second = await f.attach();
  await delay(400);
  assert.match(second.readNotes({ manager, runs: [{ runID: f.runID }] })[0], /No approval was recorded\./);
  assert.equal(f.attempts('review').length, 3);
  await second.dispose();
});

test('a removed grant stops reconciliation without deleting retained records; the restored grant finishes it', async t => {
  const f = await fixture(t);
  const host = await f.attach();
  await f.reports('author');
  const payload = f.draft();
  f.putGrant(payload);
  await waitFor(() => f.claimStatus('dispatch_reviews') === 'returned' && f.attempts('review').length === 3, 'the reviews dispatched');
  rmSync(f.grantFile, { force: true });
  await f.reports('review');
  await delay(600);
  assert.notEqual(f.engine.readRun({ manager, runID: f.runID }).status, 'ready_for_decision');
  assert.equal(f.attempts('review').length, 3);
  const admissions = f.admissions.slice();
  assert.equal(f.claimStatus('reconcile_ready'), null);
  // Restoring the exact same grant in the same epoch is not permanent
  // revocation; it completes the reconciliation without any new delivery.
  f.putGrant(payload, f.privateKey, 'w');
  await waitFor(() => f.engine.readRun({ manager, runID: f.runID }).status === 'ready_for_decision', 'reconciliation after restore');
  assert.deepEqual(f.admissions, admissions);
  await host.dispose();
});

test('a transient native lookup failure recovers under the same grant without replaying the review round', async t => {
  const f = await fixture(t);
  const host = await f.attach({ pollIntervalMs: 300, supervisorIntervalMs: 100 });
  await f.reports('author');
  f.putGrant(f.draft());
  await waitFor(() => f.claimStatus('dispatch_reviews') === 'returned' && f.attempts('review').length === 3, 'original reviews');
  const grant = readFileSync(f.grantFile);
  const epoch = f.mode.read().epoch;
  const attempts = f.attempts('review');
  let deniedReads = 0;
  f.setBarrier(async id => {
    if (id === manager) { deniedReads++; return null; }
  });
  await waitFor(() => deniedReads > 0, 'the attached supervisor to see an unavailable native manager');
  await f.reports('review');
  const admissions = f.admissions.slice();
  assert.equal(f.claimStatus('reconcile_ready'), null);
  f.setBarrier(null);
  await waitFor(() => f.claimStatus('reconcile_ready') === 'returned' && f.noteCodes().includes('human-decision-required'), 'reconciliation under the unchanged grant', 2500);
  assert.deepEqual(readFileSync(f.grantFile), grant);
  assert.equal(f.mode.read().epoch, epoch);
  assert.deepEqual(f.attempts('review'), attempts);
  assert.deepEqual(f.admissions, admissions);
  await host.dispose();
});

test('pause stops new work; a resumed epoch never replays the old grant, and only a freshly signed grant may act', async t => {
  const f = await fixture(t);
  const host = await f.attach();
  await f.reports('author');
  f.putGrant(f.draft());
  f.mode.set('paused');
  await delay(500);
  assert.equal(f.attempts('review').length, 0);
  assert.deepEqual(f.supervisorObjects(), [], 'a paused service performs no write at all');
  f.mode.set('active');
  await delay(500);
  assert.equal(f.attempts('review').length, 0, 'the old grant epoch is gone');
  rmSync(f.grantFile, { force: true });
  f.putGrant(f.draft());
  await waitFor(() => f.attempts('review').length === 3 && f.claimStatus('dispatch_reviews') === 'returned', 'the fresh-epoch grant dispatches');
  await host.dispose();
});

test('a grant replaced during a native lookup cannot authorize the old in-flight action, and the replacement never replays it', async t => {
  const f = await fixture(t);
  const host = await f.attach();
  await f.reports('author');
  f.putGrant(f.draft());
  let swapped = false;
  f.setBarrier(async id => {
    // Swap the grant file once the durable claim exists and the adapter is
    // reading the native manager for the commit. The replacement itself is
    // valid, but the old seal must not authorize the outbox write.
    if (id === manager && !swapped && f.claimStatus('dispatch_reviews') === 'claimed') {
      swapped = true;
      rmSync(f.grantFile, { force: true });
      f.putGrant(f.draft(), f.privateKey, 'w');
    }
    return undefined;
  });
  await waitFor(() => f.claimStatus('dispatch_reviews') === 'uncertain', 'the rotated grant refused the in-flight commit');
  assert.equal(f.attempts('review').length, 0, 'no fourth attempt and no review was committed');
  const admissions = f.admissions.slice();
  await waitFor(() => f.noteCodes().includes('automatic-action-already-attempted'), 'the replacement grant refuses the replay');
  assert.equal(f.attempts('review').length, 0);
  assert.deepEqual(f.admissions, admissions);
  await host.dispose();
});

test('without the exact freshly read native manager nothing starts', async t => {
  const f = await fixture(t);
  await f.reports('author');
  f.setNative({ id: manager, location: { directory: f.directory }, projectID: 'some-other-project' });
  const host = await f.attach();
  f.putGrant(f.draft());
  await delay(600);
  assert.equal(f.attempts('review').length, 0);
  assert.deepEqual(f.supervisorObjects(), []);
  assert.equal(f.claimStatus('dispatch_reviews'), null);
  f.setNative(undefined);
  await waitFor(() => f.attempts('review').length === 3, 'the exact native manager allows the same grant to act');
  await host.dispose();
});

test('an untrusted signer cannot opt in, and a wrong scope is absence of authority', async t => {
  const f = await fixture(t);
  const host = await f.attach();
  await f.reports('author');
  const before = f.admissions.slice();
  f.putGrant(f.draft(), f.outsider);
  await delay(500);
  assert.deepEqual(f.admissions, before);
  assert.deepEqual(f.supervisorObjects(), []);
  rmSync(f.grantFile, { force: true });
  f.putGrant({ ...f.draft(), projectID: 'another-production-project' });
  await delay(500);
  assert.deepEqual(f.admissions, before);
  assert.deepEqual(f.supervisorObjects(), []);
  await host.dispose();
});

test('a partial, reshaped or trigger-bound supervisor catalog is refused, not repaired', async t => {
  const partial = await fixture(t);
  await partial.reports('author');
  partial.db.exec(SUPERVISOR_CATALOG_DDL);
  partial.db.exec('DROP TABLE crew_supervision_notices');
  const hostA = await partial.attach();
  partial.putGrant(partial.draft());
  await delay(500);
  assert.equal(partial.catalogState(), 'invalid');
  assert.equal(partial.attempts('review').length, 0);
  assert.equal(partial.db.prepare('SELECT count(*) n FROM crew_supervision_claims').get().n, 0);
  await hostA.dispose();

  const trapped = await fixture(t);
  await trapped.reports('author');
  trapped.db.exec(SUPERVISOR_CATALOG_DDL);
  trapped.db.exec(`CREATE TABLE unrelated(x);
    CREATE TRIGGER unrelated_touch AFTER INSERT ON unrelated BEGIN
      UPDATE crew_supervision_notices SET state='forged' WHERE run_id='run_none';
    END`);
  const hostB = await trapped.attach();
  trapped.putGrant(trapped.draft());
  await delay(500);
  assert.equal(trapped.catalogState(), 'invalid');
  assert.equal(trapped.attempts('review').length, 0);
  assert.equal(trapped.db.prepare('SELECT count(*) n FROM crew_supervision_notices').get().n, 0);
  await hostB.dispose();

  const reshaped = await fixture(t);
  reshaped.db.exec(`CREATE TABLE crew_supervision_claims (
      run_id TEXT NOT NULL, manager_session TEXT NOT NULL, action TEXT NOT NULL, token TEXT NOT NULL, epoch TEXT NOT NULL,
      status TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(run_id, action));
    CREATE TABLE crew_supervision_notices (
      run_id TEXT NOT NULL, manager_session TEXT NOT NULL, stall_key TEXT NOT NULL, state TEXT NOT NULL, code TEXT NOT NULL,
      details TEXT NOT NULL, observed_at INTEGER NOT NULL, extra TEXT, PRIMARY KEY(run_id, stall_key));`);
  assert.throws(() => inspectSupervisorCatalog(reshaped.db), /does not have the exact supervisor (?:shape|definition)/);

  // Positive control: the exact DDL inside a caller-owned transaction.
  const exact = await fixture(t);
  assert.equal(exact.catalogState(), 'absent');
  exact.db.exec('BEGIN IMMEDIATE');
  try {
    ensureSupervisorCatalogInWrite(exact.db);
    assert(exact.db.isTransaction);
  } finally { exact.db.exec('COMMIT'); }
  assert.equal(exact.catalogState(), 'present');
  assert.equal(inspectSupervisorCatalog(exact.db).present, true);
});

test('the final assignment commit cannot fall through to the plan-only check without a native manager payload', async t => {
  const f = await fixture(t);
  const host = await f.attach();
  await f.reports('author');
  const admissionsBefore = f.admissions.slice();
  const realSubmit = f.adapter.submit;
  let commitWithoutNativeRefused = false, calls = 0;
  // An adapter variant that drops the native payload when it invokes the
  // commit guard: the distinct commit kind must refuse it instead of treating
  // the call as an optional plan-only check.
  f.adapter.submit = async (input, epoch, checkDispatch) => {
    calls++;
    if (checkDispatch && checkDispatch() !== true) {
      commitWithoutNativeRefused = true;
      throw new Error('the commit without a native manager was refused');
    }
    return realSubmit(input, epoch, checkDispatch);
  };
  f.putGrant(f.draft());
  await waitFor(() => commitWithoutNativeRefused && f.claimStatus('dispatch_reviews') === 'uncertain', 'the native-less commit callback to be refused and recorded');
  const reviewSlots = f.attempts('review');
  assert.equal(reviewSlots.length, 1, 'the earlier planned binding is retained');
  assert.equal(reviewSlots[0].id, null, 'the planned binding never gained an assignment attempt');
  assert.deepEqual(f.admissions, admissionsBefore, 'no review was ever admitted');
  assert.equal(f.engine.readRun({ manager, runID: f.runID }).status, 'attention');
  assert(f.noteCodes().includes('partial-or-invalid-review-plan'));
  await host.dispose();
  const restarted = await f.attach();
  await delay(350);
  assert.equal(calls, 1, 'the retained unresolved action was not retried after reattach');
  assert.deepEqual(f.attempts('review'), reviewSlots);
  assert.deepEqual(f.admissions, admissionsBefore);
  assert.equal(f.claimStatus('dispatch_reviews'), 'uncertain');
  await restarted.dispose();
});

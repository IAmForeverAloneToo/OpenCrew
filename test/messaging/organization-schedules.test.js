// Independent checkpoint-13b behavioral contracts for organization schedules.
//
// Owner lane: test/messaging/organization-schedules.test.js only. The API and
// semantics are frozen in .slim/deepwork/crew-organization.md (checkpoint 13b,
// "Frozen:" paragraph, base ede4d92). These tests were written against that
// frozen contract in a parallel lane to the core implementation in
// src/messaging/organization/schedules.js. Differences between an
// implementation and these contracts are reported, never repaired here.
//
// Interpretations of underspecified corners are marked INTERPRETATION in the
// test bodies so a reviewer can challenge them independently.
//
// No live OpenCode database, plugin, host, session, mailbox or provider API
// is read. All state lives in a unique temporary SQLite database under the
// approved Temp/opencode directory, on real SQLite connections, with the real
// run-mode pause policy (src/messaging/run-mode.js) over that same shared
// database and the phase-11 queue-claims catalog replicated from its
// documented schema contract. The trusted queue bridge (claimScheduled with
// its bind/verify hooks), the enrollment reader and the assignment lookup are
// synthetic and strict: the bridge mirrors the real queue's exact contract
// (the exact claim row is inserted in the same caller-owned reservation
// transaction, and bind(ref)/verify(ref) must return exactly true), answers
// only from the recorded synthetic world and records every call.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ManagerControlError } from '../../src/messaging/manager-controls.js';
import { makeRunMode } from '../../src/messaging/run-mode.js';
import { createOrganizationSchedules } from '../../src/messaging/organization/schedules.js';

const PROJECT = 'project-a';
const PROJECT_B = 'project-b';
const DIR_A = resolve('synthetic-org-schedules-a');
const DIR_B = resolve('synthetic-org-schedules-b');
const SCOPE_A = Object.freeze({ projectID: PROJECT, directory: DIR_A });
const SCOPE_B = Object.freeze({ projectID: PROJECT, directory: DIR_B });
const T0 = 1_800_000_000_000;

const OWNER = 'ses_s_owner'; // the enrolled claiming manager
const OTHER = 'ses_s_other'; // an unrelated manager
const WORKER = 'ses_s_worker'; // the enrolled worker

const READ_KEYS = ['occurrenceID', 'runKey', 'state'];
const UNPROVEN = ['attention', 'pending'];

// The documented phase-11 queue-claims schema contract, replicated verbatim
// from src/messaging/organization/queue.js (table, immutability triggers and
// the SQLite-REPLACE insert fence). The trusted queue bridge inserts the
// exact claim reservation row in its caller-owned transaction before the
// schedule binding hook runs, and the schedule core proves every binding and
// verification against that durable row. The schedules module must never
// create, alter or write this table.
const QUEUE_CLAIMS_SCHEMA = `
  CREATE TABLE main.crew_org_queue_claims (
    job_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    manager_session TEXT NOT NULL,
    worker_session TEXT NOT NULL,
    run_key TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (job_id),
    UNIQUE (run_key)
  );
  CREATE TRIGGER main.crew_org_queue_claims_immutable_update
  BEFORE UPDATE ON main.crew_org_queue_claims
  BEGIN
    SELECT RAISE(ABORT, 'crew organization queue records are immutable');
  END;
  CREATE TRIGGER main.crew_org_queue_claims_immutable_delete
  BEFORE DELETE ON main.crew_org_queue_claims
  BEGIN
    SELECT RAISE(ABORT, 'crew organization queue records are immutable');
  END;
  CREATE TRIGGER crew_org_queue_claims_immutable_insert
  BEFORE INSERT ON main.crew_org_queue_claims
  WHEN EXISTS (SELECT 1 FROM main.crew_org_queue_claims prior WHERE job_id=NEW.job_id OR run_key=NEW.run_key)
  BEGIN
    SELECT RAISE(ABORT, 'crew organization queue records are immutable');
  END;
`;

function prefixed(prefix) {
  return new RegExp(`^${prefix}_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`);
}
const SCHED_ID = prefixed('sched');
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const newGoalID = () => `goal_${randomUUID()}`;
const newJobID = () => `job_${randomUUID()}`;
const newRunKey = () => `run_orgqueue_${randomUUID()}`;
const newAssignmentID = () => `asg_${randomUUID()}`;
const newAttemptID = () => `att_${randomUUID()}`;

function tempRoot() {
  const base = join(process.env.LOCALAPPDATA ?? process.env.TEMP, 'Temp', 'opencode');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'sl-org-schedules-'));
}

async function settle(factory) {
  let result = null;
  let threw = null;
  try { result = await factory(); } catch (error) { threw = error; }
  return { result, threw };
}

function settleSync(factory) {
  let result = null;
  let threw = null;
  try { result = factory(); } catch (error) { threw = error; }
  return { result, threw };
}

async function mustThrow(factory, label) {
  const outcome = await settle(factory);
  if (outcome.threw === null) {
    assert.fail(`${label}: expected a thrown manager error, got ${JSON.stringify(outcome.result)}`);
  }
  return outcome.threw;
}

// A hook outcome is only a confirmation when it is exactly true: this mirrors
// the real queue bridge, which treats anything else as a dispatch refusal.
function confirmed(outcome) {
  return outcome.threw === null && outcome.result === true;
}

function digestOf(connection) {
  const names = connection.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
  ).all().map(r => r.name);
  return names.map(name => {
    const quoted = `"${name.replace(/"/g, '""')}"`;
    const rows = connection.prepare(`SELECT * FROM ${quoted}`).all()
      .map(entry => JSON.stringify(Object.keys(entry).sort().map(key => [key, entry[key]])));
    rows.sort();
    return `${name}#${rows.length}#${rows.join(',')}`;
  }).join('|');
}

function schemaDigest(connection) {
  return JSON.stringify(connection.prepare(
    `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`
  ).all());
}

const sqlLiteral = value => {
  if (value === null) return 'NULL';
  if (typeof value === 'number') return String(value);
  return `'${String(value).replace(/'/g, "''")}'`;
};

function harness(t) {
  const root = tempRoot();
  const dbPath = join(root, 'organization-schedules.db');
  let clock = T0;
  const now = () => clock;

  const connections = [];
  let current = null; // module connection of the most recent create()

  // --- setup connection: only the shared run-mode policy, then closed ---
  const setup = new DatabaseSync(dbPath);
  setup.exec('PRAGMA journal_mode = WAL;');
  setup.exec(QUEUE_CLAIMS_SCHEMA);
  makeRunMode(setup, { initialize: true }).set('active');
  setup.close();

  // Probe connection for cross-connection mode flips, counts and digests.
  const probe = new DatabaseSync(dbPath);
  probe.exec('PRAGMA busy_timeout = 5000;');
  const probeMode = makeRunMode(probe);
  const setMode = mode => probeMode.set(mode);
  const modeRead = () => probeMode.read();

  // --- trusted enrollment reader fixture ---
  let enrollment = null;
  const readEnrollment = () => (typeof enrollment === 'object' && enrollment !== null
    ? { ...enrollment } : enrollment);
  const enroll = (overrides = {}) => {
    enrollment = {
      occurrenceID: `sched_${randomUUID()}`,
      projectID: PROJECT,
      directory: DIR_A,
      goalID: newGoalID(),
      jobID: newJobID(),
      manager: OWNER,
      worker: WORKER,
      dueAt: T0 - 1_000, // already due
      ...overrides,
    };
    return enrollment;
  };
  const setEnrollment = value => { enrollment = value === null ? null : { ...value }; };

  // --- strict assignment-proof fixture (exact adapter lookup shape) ---
  const lookups = new Map();
  const lookupCalls = [];
  const proofKey = runKey => `${OWNER}|${WORKER}|${runKey}`;
  const lookupAssignment = input => {
    lookupCalls.push({ ...input });
    const hit = lookups.get(`${input.manager}|${input.worker}|${input.key}`);
    return hit === undefined ? null : hit;
  };
  const setProof = (runKey, overrides = {}) => {
    const attemptID = newAttemptID();
    lookups.set(proofKey(runKey), Object.freeze({
      assignmentID: newAssignmentID(),
      attemptID,
      currentAttemptID: attemptID,
      status: 'open',
      workState: 'in_progress',
      admissionState: 'admitted',
      updatedAt: clock,
      ...overrides,
    }));
  };
  const setProofRaw = (runKey, value) => { lookups.set(proofKey(runKey), value); };

  // --- trusted queue-bridge fixture ----------------------------------------
  // Mirrors getOrganizationScheduledClaim(queue): the caller owns the
  // reservation transaction, bind(ref)/verify(ref) must return exactly true,
  // and the ref carries the exact reserved key and claim identity.
  const runKeys = new Map(); // occurrenceID -> reserved run key
  const bridge = {
    mode: 'ok', // ok | refuse | unknown | after-bind-error | after-bind-mce | quiet
    onCall: null,
    preVerify: false,
    autoProof: null, // admissionState applied right after a successful bind
    calls: [],
    runKeyOf: occurrenceID => runKeys.get(occurrenceID),
  };

  // Run a hook the way the real queue does: inside a caller-owned reservation
  // transaction. If the module already owns a transaction on this connection,
  // join it instead of opening one.
  const inTx = fn => {
    let owned = false;
    try { current.exec('BEGIN IMMEDIATE'); owned = true; }
    catch (error) {
      if (!/within a transaction/i.test(String(error?.message ?? error))) throw error;
    }
    if (!owned) return fn();
    try { const value = fn(); current.exec('COMMIT'); return value; }
    catch (error) { try { current.exec('ROLLBACK'); } catch { /* keep original */ } throw error; }
  };

  const claimScheduled = (input, manager, hooks) => {
    const record = { input: { ...input }, manager, hooks };
    bridge.calls.push(record);
    if (bridge.onCall) bridge.onCall(record);
    if (bridge.mode === 'refuse') {
      throw new ManagerControlError('SYNTHETIC policy refusal before binding (over budget).');
    }
    if (bridge.mode === 'unknown') {
      throw new Error('SYNTHETIC unknown failure before binding.');
    }
    if (bridge.mode === 'quiet') return { ok: false, quiet: true }; // start-only uncertainty
    const occurrenceID = typeof enrollment === 'object' && enrollment !== null ? enrollment.occurrenceID : null;
    let runKey = runKeys.get(occurrenceID);
    if (!runKey) { runKey = newRunKey(); runKeys.set(occurrenceID, runKey); }
    const ref = {
      projectID: PROJECT,
      goalID: record.input.goal_id,
      jobID: record.input.job_id,
      manager: record.manager,
      worker: record.input.worker,
      runKey,
    };
    record.ref = ref;
    if (bridge.preVerify) record.preVerify = settleSync(() => inTx(() => hooks.verify(ref)));
    // The real bridge inserts the exact queue claim reservation in the same
    // caller-owned transaction before binding; the schedule hooks prove the
    // binding against this durable row.
    const bound = inTx(() => {
      current.prepare(
        `INSERT INTO main.crew_org_queue_claims
           (job_id, goal_id, project_id, manager_session, worker_session, run_key, created_at)
         VALUES (?,?,?,?,?,?,?)`
      ).run(record.input.job_id, record.input.goal_id, PROJECT, record.manager, record.input.worker, runKey, clock);
      return hooks.bind(ref);
    });
    record.bound = bound;
    // The real queue refuses the dispatch when the exact binding did not
    // confirm with exactly true.
    if (bound !== true) {
      throw new ManagerControlError('SYNTHETIC the exact schedule could not be bound to the queue reservation.');
    }
    if (bridge.autoProof) setProof(runKey, { admissionState: bridge.autoProof });
    if (bridge.mode === 'after-bind-error') throw new Error('SYNTHETIC crash after binding.');
    if (bridge.mode === 'after-bind-mce') throw new ManagerControlError('SYNTHETIC manager error after binding.');
    return { ok: true, runKey };
  };

  // --- controller construction ----------------------------------------------
  const create = ({ scope = SCOPE_A, initialize = true } = {}) => {
    const connection = new DatabaseSync(dbPath);
    connection.exec('PRAGMA busy_timeout = 5000;');
    connections.push(connection);
    current = connection;
    const runMode = makeRunMode(connection);
    return createOrganizationSchedules({
      db: connection,
      scope,
      runMode,
      claimScheduled,
      lookupAssignment,
      readEnrollment,
      now,
      initialize,
    });
  };

  // --- probes ---------------------------------------------------------------
  const tableNames = () => probe.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
  ).all().map(r => r.name);
  const hasTable = name => !!probe.prepare(
    `SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`
  ).get(name);
  const scheduleTables = () => tableNames().filter(name => name.startsWith('crew_org_schedule_'));
  const rowCount = name => (hasTable(name)
    ? Number(probe.prepare(`SELECT COUNT(*) AS n FROM "${name.replace(/"/g, '""')}"`).get().n) : 0);
  const tableRows = name => probe.prepare(`SELECT * FROM "${name.replace(/"/g, '""')}"`).all();
  const columnsOf = name => probe.prepare(
    `SELECT name, pk FROM pragma_table_info('${name.replace(/'/g, "''")}')`
  ).all();
  const triggersOf = name => probe.prepare(
    `SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name=?`
  ).all(name).map(r => r.name);
  const tryExec = sql => {
    try { probe.exec(sql); return null; } catch (error) { return error; }
  };
  const startRows = () => rowCount('crew_org_schedule_starts');
  const bindingRows = () => rowCount('crew_org_schedule_bindings');
  const refusalRows = () => rowCount('crew_org_schedule_refusals');

  t.after(() => {
    for (const connection of connections) { try { connection.close(); } catch { /* closed */ } }
    try { probe.close(); } catch { /* closed */ }
    rmSync(root, { recursive: true, force: true });
  });

  return {
    create, enroll, setEnrollment, readEnrollment,
    bridge, inTx, setProof, setProofRaw, lookupCalls,
    setMode, modeRead, setClock: value => { clock = value; }, clockNow: () => clock,
    tableNames, hasTable, scheduleTables, rowCount, tableRows, columnsOf, triggersOf,
    tryExec, startRows, bindingRows, refusalRows,
    digestOf: () => digestOf(probe), schemaDigest: () => schemaDigest(probe),
  };
}

function readSettled(schedules) {
  return settleSync(() => schedules.read());
}

// The state a valid world exposes through read(); valid worlds never throw
// here, so a throw is itself a contract failure for the caller to report.
function mustRead(schedules, label) {
  const outcome = readSettled(schedules);
  if (outcome.threw !== null) {
    assert.fail(`${label}: read must project a valid world, got ${outcome.threw.message}`);
  }
  return outcome.result;
}

function assertReadShape(value, occurrenceID, expectedState, expectedRunKey) {
  assert.ok(value && typeof value === 'object', `read must project a record, got ${JSON.stringify(value)}`);
  assert.deepEqual(
    Object.keys(value).sort(), [...READ_KEYS].sort(),
    `read projection keys, got ${JSON.stringify(Object.keys(value).sort())}`
  );
  assert.equal(value.occurrenceID, occurrenceID, 'read occurrenceID');
  assert.equal(value.state, expectedState, `read state must be ${expectedState}, got ${value.state}`);
  assert.equal(value.runKey, expectedRunKey, `read runKey must be ${expectedRunKey}`);
  return value;
}

function assertUnproven(state, label) {
  assert.ok(UNPROVEN.includes(state), `${label}: expected an unproven state (attention|pending), got ${state}`);
}

test('returns the exact frozen surface', async t => {
  const h = harness(t);
  const schedules = h.create();
  assert.ok(Object.isFrozen(schedules), 'controller must be frozen');
  assert.deepEqual(Object.keys(schedules).sort(), ['read', 'tick'], 'no timer, tool or mutation API');
  assert.equal(typeof schedules.read, 'function');
  assert.equal(typeof schedules.tick, 'function');
  const pulse = schedules.tick();
  assert.ok(pulse instanceof Promise, 'tick must be async');
  await pulse;
});

test('absent enrollment: tick is inert, read is null and nothing is written', async t => {
  const h = harness(t);
  const schedules = h.create();
  const beforeDigest = h.digestOf();
  const beforeSchema = h.schemaDigest();

  await schedules.tick();
  assert.equal(schedules.read(), null, 'read with no enrollment returns null');
  await schedules.tick();
  assert.equal(h.digestOf(), beforeDigest, 'inert ticks write nothing');
  assert.equal(h.schemaDigest(), beforeSchema, 'inert ticks perform no DDL');
  assert.equal(h.bridge.calls.length, 0, 'no claim is ever attempted');
});

test('future dueAt stays waiting with no rows until the injected clock is due', async t => {
  const h = harness(t);
  const e = h.enroll({ dueAt: T0 + 60_000 });
  const schedules = h.create();

  await schedules.tick();
  assertReadShape(schedules.read(), e.occurrenceID, 'waiting', null);
  assert.equal(h.startRows(), 0, 'no start row before the due time');
  assert.equal(h.bindingRows(), 0, 'no binding row before the due time');
  assert.equal(h.refusalRows(), 0, 'no refusal row before the due time');
  assert.equal(h.bridge.calls.length, 0, 'the queue is never asked to claim');

  // The injected clock, not wall time, decides dueness.
  h.setClock(T0 + 60_001);
  await schedules.tick();
  assert.equal(h.bridge.calls.length, 1, 'one claim once due');
  assert.equal(h.startRows(), 1, 'exactly one start row once due');
});

test('paused run mode never starts; the paused state is tick-only', async t => {
  const h = harness(t);
  const e = h.enroll();
  h.setMode('paused');
  const schedules = h.create();

  // INTERPRETATION: "paused (tick only)" means read projects persisted state,
  // so before any tick the occurrence is still waiting, not paused.
  assertReadShape(schedules.read(), e.occurrenceID, 'waiting', null);

  // Reconciled interpretation (lane integration): "paused (tick only)" is a
  // transient tick return; read() keeps projecting waiting until a start
  // exists, so a paused pulse leaves no durable state change at all.
  const pulse = await schedules.tick();
  assert.ok(pulse && typeof pulse === 'object' && pulse.state === 'paused',
    'a paused pulse reports the tick-only paused state');
  assert.equal(h.startRows(), 0, 'a paused pulse writes no start row');
  assert.equal(h.bindingRows(), 0);
  assert.equal(h.refusalRows(), 0);
  assert.equal(h.bridge.calls.length, 0, 'a paused pulse never claims');

  assertReadShape(schedules.read(), e.occurrenceID, 'waiting', null);

  // Explicit resume: the same enrollment still gets its single dispatch.
  h.setMode('active');
  h.bridge.autoProof = 'admitted';
  await schedules.tick();
  await schedules.tick(); // an observing pulse may be needed to see the proof
  assert.equal(h.bridge.calls.length, 1, 'exactly one claim after resume');
  assert.equal(h.startRows(), 1);
  assert.notEqual(schedules.read().runKey, null, 'the resumed occurrence is bound');
});

test('one due active tick dispatches exactly the enrolled job once', async t => {
  const h = harness(t);
  const e = h.enroll();
  assert.ok(SCHED_ID.test(e.occurrenceID), 'fixture sanity: occurrence IDs are sched_<UUID v4>');
  h.bridge.autoProof = 'admitted';
  const schedules = h.create();
  const epochAtStart = h.modeRead().epoch;

  await schedules.tick();
  await schedules.tick(); // an observing pulse may be needed to see the proof

  assert.equal(h.bridge.calls.length, 1, 'exactly one claim invocation');
  const call = h.bridge.calls[0];
  assert.deepEqual(
    Object.keys(call.input).sort(), ['goal_id', 'job_id', 'worker'],
    'claim input is exactly the frozen tool shape'
  );
  assert.deepEqual(call.input, { goal_id: e.goalID, job_id: e.jobID, worker: WORKER });
  assert.equal(call.manager, OWNER, 'the enrolled manager claims');
  assert.ok(UUID_V4.test(call.hooks.epoch), 'the start epoch is a UUID taken from the run mode');
  assert.equal(call.hooks.epoch, epochAtStart, 'the epoch matches the run mode at start time');
  assert.equal(typeof call.hooks.bind, 'function');
  assert.equal(typeof call.hooks.verify, 'function');

  assert.equal(h.startRows(), 1, 'exactly one start row');
  assert.equal(h.bindingRows(), 1, 'exactly one binding row');
  assert.equal(h.refusalRows(), 0, 'no refusal row');
  const runKey = h.bridge.runKeyOf(e.occurrenceID);
  assert.ok(runKey, 'the bridge recorded the reserved run key');
  assertReadShape(schedules.read(), e.occurrenceID, 'admitted', runKey);
  assert.ok(
    h.lookupCalls.some(c => c.manager === OWNER && c.worker === WORKER && c.key === runKey),
    'the exact manager/worker/run-key tuple must be consulted for admission proof'
  );
});

test('the clock never replays: repeated ticks, restart and re-initialization', async t => {
  const h = harness(t);
  const e = h.enroll();
  h.bridge.autoProof = 'admitted';
  const schedules = h.create();
  await schedules.tick();

  const first = mustRead(schedules, 'after the first tick');
  const rowsBefore = () => `${h.startRows()}/${h.bindingRows()}/${h.refusalRows()}`;

  await schedules.tick();
  await schedules.tick();
  assert.equal(h.bridge.calls.length, 1, 'repeated pulses never re-dispatch');
  assert.deepEqual(schedules.read(), first, 'replay reads identically');

  // Restart on a fresh connection without initialization.
  const restarted = h.create({ initialize: false });
  assert.deepEqual(restarted.read(), first, 'read after restart');
  await restarted.tick();
  assert.equal(h.bridge.calls.length, 1, 'a restarted pulse never re-dispatches');
  assert.equal(rowsBefore(), '1/1/0', 'restart adds no rows');

  // Re-initialization is a no-op, not a repair or a replay.
  const digestBefore = h.digestOf();
  const schemaBefore = h.schemaDigest();
  h.create();
  assert.equal(h.digestOf(), digestBefore, 're-initialization writes nothing');
  assert.equal(h.schemaDigest(), schemaBefore, 're-initialization performs no DDL');
  await schedules.tick();
  assert.equal(h.bridge.calls.length, 1, 're-initialization never re-dispatches');
  assert.deepEqual(schedules.read(), first, 'the record is unchanged after re-init');
});

test('a policy refusal before binding is a terminal append-only refused state', async t => {
  const h = harness(t);
  const e = h.enroll();
  h.bridge.mode = 'refuse';
  const schedules = h.create();

  const outcome = await settle(() => schedules.tick());
  assert.equal(h.bridge.calls.length, 1, 'the refused claim was attempted exactly once');
  assert.equal(h.startRows(), 1, 'the start row was written before the queue call');
  assert.equal(h.bindingRows(), 0, 'a refused claim never binds');
  assert.equal(h.refusalRows(), 1, 'exactly one refusal row');
  // The refusal is caught and stored; the pulse itself may report it.
  assertReadShape(schedules.read(), e.occurrenceID, 'refused', null);

  await settle(() => schedules.tick());
  await settle(() => schedules.tick());
  assert.equal(h.bridge.calls.length, 1, 'the clock never replays a refused occurrence');
  assert.equal(h.refusalRows(), 1, 'no duplicate refusal rows');
  assertReadShape(schedules.read(), e.occurrenceID, 'refused', null);
});

test('an unknown failure before binding stays uncertain, never refused', async t => {
  const h = harness(t);
  const e = h.enroll();
  h.bridge.mode = 'unknown';
  const schedules = h.create();

  await settle(() => schedules.tick());
  assert.equal(h.startRows(), 1);
  assert.equal(h.bindingRows(), 0);
  assert.equal(h.refusalRows(), 0, 'an unknown failure is not a policy refusal');
  assertUnproven(mustRead(schedules, 'unknown failure').state, 'unknown failure');

  await settle(() => schedules.tick());
  assert.equal(h.bridge.calls.length, 1, 'the clock never retries an uncertain dispatch');
  assertUnproven(mustRead(schedules, 'unknown failure replay').state, 'unknown failure replay');
});

test('a failure after binding holds uncertainty and recovers only on exact admitted proof', async t => {
  const h = harness(t);
  const e = h.enroll();
  h.bridge.mode = 'after-bind-error';
  const schedules = h.create();

  await settle(() => schedules.tick());
  const runKey = h.bridge.runKeyOf(e.occurrenceID);
  assert.ok(runKey, 'the reservation was bound before the crash');
  assert.equal(h.bindingRows(), 1);
  assert.equal(h.refusalRows(), 0, 'a bound failure is not a policy refusal');
  const held = mustRead(schedules, 'crash after binding');
  assert.equal(held.runKey, runKey, 'the run key is projected once bound');
  assertUnproven(held.state, 'crash after binding');

  // No proof yet: repeated pulses hold, they never re-dispatch.
  await settle(() => schedules.tick());
  assert.equal(h.bridge.calls.length, 1);
  assertUnproven(mustRead(schedules, 'still unproven').state, 'still unproven');

  // Exact admitted proof through the exact run key is the only recovery.
  h.setProof(runKey, { admissionState: 'admitted' });
  await settle(() => schedules.tick());
  assert.equal(h.bridge.calls.length, 1, 'recovery never re-dispatches');
  assertReadShape(schedules.read(), e.occurrenceID, 'admitted', runKey);
});

test('a manager error after binding is uncertainty, not a refusal', async t => {
  const h = harness(t);
  const e = h.enroll();
  h.bridge.mode = 'after-bind-mce';
  const schedules = h.create();

  await settle(() => schedules.tick());
  assert.equal(h.bindingRows(), 1, 'the binding was written before the error');
  assert.equal(h.refusalRows(), 0, 'a bound manager error is not stored as a refusal');
  assertUnproven(mustRead(schedules, 'manager error after binding').state, 'manager error after binding');
  await settle(() => schedules.tick());
  assert.equal(h.bridge.calls.length, 1, 'no retry after a bound failure');
});

test('a start without a binding stays uncertain across restart and never re-dispatches', async t => {
  const h = harness(t);
  const e = h.enroll();
  h.bridge.mode = 'quiet'; // the effectful call returns without binding
  const schedules = h.create();
  await settle(() => schedules.tick());

  assert.equal(h.startRows(), 1);
  assert.equal(h.bindingRows(), 0, 'no binding row was written');
  const first = mustRead(schedules, 'start only');
  assert.equal(first.runKey, null, 'runKey stays null until bound');
  assertUnproven(first.state, 'start only');

  // Restart: the start is durable, the uncertainty is retained, and the clock
  // never retries the unproven dispatch.
  const restarted = h.create({ initialize: false });
  await settle(() => restarted.tick());
  await settle(() => restarted.tick());
  assert.equal(h.bridge.calls.length, 1, 'a restart never replays a start-only occurrence');
  const after = mustRead(restarted, 'start only after restart');
  assert.equal(after.runKey, null, 'still unbound after restart');
  assertUnproven(after.state, 'start only after restart');
  assert.ok(after.state !== 'admitted', 'unbound work is never admitted');
});

test('a refused occurrence recovers only through a replacement enrollment', async t => {
  const h = harness(t);
  const first = h.enroll();
  h.bridge.mode = 'refuse';
  const schedules = h.create();
  await settle(() => schedules.tick());
  assertReadShape(schedules.read(), first.occurrenceID, 'refused', null);

  // A new occurrence for the same work is a fresh one-shot with a new key.
  h.bridge.mode = 'ok';
  h.bridge.autoProof = 'admitted';
  const second = h.enroll({ jobID: first.jobID, goalID: first.goalID });
  await settle(() => schedules.tick());
  await settle(() => schedules.tick());
  assert.equal(h.bridge.calls.length, 2, 'the replacement occurrence dispatches once more');
  assert.equal(h.startRows(), 2, 'a second start row for the replacement');
  assert.equal(h.refusalRows(), 1, 'the old refusal history is retained');
  const runKey = h.bridge.runKeyOf(second.occurrenceID);
  assert.notEqual(runKey, h.bridge.runKeyOf(first.occurrenceID), 'the replacement gets its own run key');
  assertReadShape(schedules.read(), second.occurrenceID, 'admitted', runKey);
});

test('invalid or scope-mismatched enrollments fail before any action', async t => {
  const h = harness(t);
  const schedules = h.create();
  const base = h.enroll();

  const variants = [
    ['directory mismatch', { ...base, directory: DIR_B }],
    ['project mismatch', { ...base, projectID: PROJECT_B }],
    ['bad occurrenceID', { ...base, occurrenceID: 'not-a-schedule-id' }],
    ['zero dueAt', { ...base, dueAt: 0 }],
    ['negative dueAt', { ...base, dueAt: -1_000 }],
    ['fractional dueAt', { ...base, dueAt: 1.5 }],
    ['string dueAt', { ...base, dueAt: '1000' }],
    ['unsafe dueAt', { ...base, dueAt: 2 ** 53 }],
    ['missing worker field', (() => { const v = { ...base }; delete v.worker; return v; })()],
    ['extra field', { ...base, extra: 'x' }],
    ['non-string manager', { ...base, manager: 42 }],
  ];
  for (const [label, value] of variants) {
    h.setEnrollment(value);
    await mustThrow(() => schedules.tick(), `invalid enrollment: ${label}`);
  }
  h.setEnrollment('not-an-object');
  await mustThrow(() => schedules.tick(), 'non-object enrollment');

  assert.equal(h.startRows(), 0, 'no start row from any invalid enrollment');
  assert.equal(h.bindingRows(), 0);
  assert.equal(h.refusalRows(), 0);
  assert.equal(h.bridge.calls.length, 0, 'the queue is never consulted');
});

test('a foreign-scope controller never acts on this enrollment', async t => {
  const h = harness(t);
  const e = h.enroll();
  const foreign = h.create({ scope: SCOPE_B });

  // INTERPRETATION: a well-formed enrollment for another exact location is a
  // scope mismatch for this controller and fails before action; an inert
  // no-op would also be defensible, but never a dispatch.
  const outcome = await settle(() => foreign.tick());
  assert.ok(outcome.threw !== null || h.bridge.calls.length === 0, 'no cross-scope dispatch');
  assert.equal(h.startRows(), 0, 'no start row in a foreign scope');
  assert.equal(h.bindingRows(), 0);
  const readOutcome = readSettled(foreign);
  assert.ok(
    readOutcome.threw !== null || readOutcome.result === null || readOutcome.result?.occurrenceID !== e.occurrenceID,
    'a foreign controller must not project this occurrence as its own'
  );
});

test('a previously used occurrence with a changed payload fails closed', async t => {
  const h = harness(t);
  const e = h.enroll();
  h.bridge.mode = 'quiet';
  const schedules = h.create();
  await settle(() => schedules.tick());
  assert.equal(h.startRows(), 1);
  assert.equal(h.bridge.calls.length, 1);

  // The same occurrenceID with any changed field must fail closed.
  h.setEnrollment({ ...e, dueAt: e.dueAt + 50_000 });
  await mustThrow(() => schedules.tick(), 'changed payload on a used occurrenceID');
  assert.equal(h.bridge.calls.length, 1, 'a changed enrollment never re-dispatches');
  assert.equal(h.startRows(), 1, 'no second start row');

  // The exact original enrollment replays inertly: the one-shot is spent.
  h.setEnrollment(e);
  await settle(() => schedules.tick());
  assert.equal(h.bridge.calls.length, 1, 'an exact replay of a used occurrence is inert');
  assert.equal(h.startRows(), 1);
});

test('an epoch change between start and bind refuses the binding', async t => {
  const h = harness(t);
  const e = h.enroll();
  const schedules = h.create();
  const epochAtStart = h.modeRead().epoch;
  h.bridge.onCall = () => {
    h.bridge.onCall = null;
    h.setMode('paused');
    h.setMode('active'); // a new epoch, mode active again
  };

  await settle(() => schedules.tick());
  assert.equal(h.bridge.calls.length, 1);
  assert.equal(h.bridge.calls[0].hooks.epoch, epochAtStart, 'the start captured the pre-change epoch');
  assert.equal(h.bindingRows(), 0, 'bind must fail closed after an epoch change');
  const held = mustRead(schedules, 'epoch change before bind');
  assert.ok(['refused', ...UNPROVEN].includes(held.state), `unexpected state ${held.state}`);
  assert.ok(held.state !== 'admitted', 'an epoch-changed claim is never admitted');

  await settle(() => schedules.tick());
  assert.equal(h.bridge.calls.length, 1, 'the clock never replays an epoch-fenced occurrence');
});

test('an enrollment change between start and bind refuses the binding', async t => {
  const h = harness(t);
  const e = h.enroll();
  const schedules = h.create();
  h.bridge.onCall = () => {
    h.bridge.onCall = null;
    h.setEnrollment({ ...e, dueAt: e.dueAt + 50_000 }); // same ID, changed payload
  };

  await settle(() => schedules.tick());
  assert.equal(h.bridge.calls.length, 1);
  assert.equal(h.bindingRows(), 0, 'bind must fail closed when the enrollment changed mid-claim');
  const observed = readSettled(schedules);
  assert.ok(observed.threw !== null || observed.result?.state !== 'admitted',
    'an enrollment-changed claim is never admitted');

  // Restoring the exact original enrollment is a spent one-shot, not a retry.
  h.setEnrollment(e);
  await settle(() => schedules.tick());
  assert.equal(h.bridge.calls.length, 1, 'no re-dispatch after the enrollment fence');
  assert.equal(h.startRows(), 1);
});

test('bind inserts once: exact replay is idempotent, any other ref is refused', async t => {
  const h = harness(t);
  const e = h.enroll();
  h.bridge.autoProof = 'admitted';
  const schedules = h.create();
  await settle(() => schedules.tick());
  const call = h.bridge.calls[0];
  const ref = call.ref;
  assert.ok(ref, 'the bridge recorded the reservation ref');
  assert.deepEqual(
    Object.keys(ref).sort(), ['goalID', 'jobID', 'manager', 'projectID', 'runKey', 'worker'],
    'the ref is the exact frozen shape'
  );
  assert.equal(call.bound, true, 'a successful bind confirms with exactly true');

  // Exact replay of the same ref is idempotent and inserts nothing new.
  const replay = settleSync(() => h.inTx(() => call.hooks.bind(ref)));
  if (replay.threw === null) assert.equal(replay.result, true, 'an idempotent replay still confirms true');
  assert.equal(h.bindingRows(), 1, 'still exactly one binding row');

  // A different run key for the same occurrence must not bind.
  const otherKey = { ...ref, runKey: newRunKey() };
  const second = settleSync(() => h.inTx(() => call.hooks.bind(otherKey)));
  assert.ok(!confirmed(second), 'a second binding for the same occurrence must fail closed');
  assert.equal(h.bindingRows(), 1, 'no second binding row');
  assert.equal(schedules.read().runKey, ref.runKey, 'the original run key is retained');

  // A foreign ref (not the enrolled job) must not bind.
  const foreign = { ...ref, jobID: newJobID(), runKey: newRunKey() };
  const third = settleSync(() => h.inTx(() => call.hooks.bind(foreign)));
  assert.ok(!confirmed(third), 'a foreign ref must fail closed');
  assert.equal(h.bindingRows(), 1);
});

test('verify confirms only the exact current binding', async t => {
  const h = harness(t);
  const e = h.enroll();
  h.bridge.autoProof = 'admitted';
  const schedules = h.create();
  await settle(() => schedules.tick());
  const call = h.bridge.calls[0];
  const ref = call.ref;

  assert.equal(h.inTx(() => call.hooks.verify(ref)), true, 'the exact binding verifies true');

  for (const [label, bad] of [
    ['different run key', { ...ref, runKey: newRunKey() }],
    ['different manager', { ...ref, manager: OTHER }],
    ['different worker', { ...ref, worker: 'ses_s_other_worker' }],
    ['different goal', { ...ref, goalID: newGoalID() }],
    ['different job', { ...ref, jobID: newJobID() }],
    ['different project', { ...ref, projectID: PROJECT_B }],
  ]) {
    const outcome = settleSync(() => h.inTx(() => call.hooks.verify(bad)));
    assert.ok(!confirmed(outcome), `verify must refuse: ${label}`);
  }

  // An enrollment change invalidates the binding even for the exact ref.
  const original = { ...e };
  h.setEnrollment({ ...original, worker: 'ses_s_changed_worker' });
  assert.ok(!confirmed(settleSync(() => h.inTx(() => call.hooks.verify(ref)))),
    'verify must refuse after the enrollment changed');
  h.setEnrollment(original);
  assert.equal(h.inTx(() => call.hooks.verify(ref)), true, 'verify recovers with the enrollment');

  // An epoch change invalidates the binding (checked last: it is irreversible).
  h.setMode('paused');
  h.setMode('active');
  assert.ok(!confirmed(settleSync(() => h.inTx(() => call.hooks.verify(ref)))),
    'verify must refuse after an epoch change');
});

test('verify cannot confirm before any binding exists', async t => {
  const h = harness(t);
  const e = h.enroll();
  h.bridge.preVerify = true;
  const schedules = h.create();
  await settle(() => schedules.tick());

  const call = h.bridge.calls[0];
  assert.ok('preVerify' in call, 'the bridge observed the pre-bind verify');
  assert.ok(!confirmed(call.preVerify), 'verify before any binding must not confirm');
  assert.equal(h.bindingRows(), 1, 'the subsequent bind did insert');
  assert.equal(h.inTx(() => call.hooks.verify(call.ref)), true, 'the bound ref verifies after the fact');
});

test('no false admission without exact admitted proof', async t => {
  const h = harness(t);
  const schedules = h.create();

  // No transport record at all: unproven, never admitted.
  let e = h.enroll();
  h.bridge.mode = 'ok';
  await settle(() => schedules.tick());
  await settle(() => schedules.tick());
  assert.ok(!['admitted'].includes(mustRead(schedules, 'no proof').state), 'absent proof is not admission');
  assertUnproven(mustRead(schedules, 'no proof').state, 'no proof');

  // Exact pending proof is reported as pending.
  e = h.enroll();
  await settle(() => schedules.tick());
  const runKey = h.bridge.runKeyOf(e.occurrenceID);
  h.setProof(runKey, { admissionState: 'pending' });
  await settle(() => schedules.tick());
  assert.equal(mustRead(schedules, 'pending proof').state, 'pending',
    'exact pending admission must be reported as pending');

  // A failed admission is never admitted.
  e = h.enroll();
  await settle(() => schedules.tick());
  h.setProof(h.bridge.runKeyOf(e.occurrenceID), { admissionState: 'failed' });
  await settle(() => schedules.tick());
  assert.ok(mustRead(schedules, 'failed proof').state !== 'admitted', 'a failed admission is never admitted');

  // A superseded admission is never admitted.
  e = h.enroll();
  await settle(() => schedules.tick());
  h.setProof(h.bridge.runKeyOf(e.occurrenceID), { admissionState: 'superseded' });
  await settle(() => schedules.tick());
  assert.ok(mustRead(schedules, 'superseded proof').state !== 'admitted', 'a superseded admission is never admitted');

  // Proof for a different run key never counts for this occurrence.
  e = h.enroll();
  await settle(() => schedules.tick());
  h.setProof(newRunKey(), { admissionState: 'admitted' });
  await settle(() => schedules.tick());
  assert.ok(mustRead(schedules, 'foreign proof').state !== 'admitted', 'another run key is not this admission');
});

test('corrupt proof fails closed instead of reading as absence', async t => {
  const h = harness(t);
  const e = h.enroll();
  h.bridge.mode = 'after-bind-error';
  const schedules = h.create();
  await settle(() => schedules.tick());
  const runKey = h.bridge.runKeyOf(e.occurrenceID);

  const valid = {
    assignmentID: newAssignmentID(), attemptID: newAttemptID(),
  };
  // Reconciled expectation (lane integration): malformed admission metadata
  // durably reports attention, never admission, and is never read as an
  // absence of the occurrence.
  for (const garbage of [
    'not-an-object',
    { status: 'open' },
    { admissionState: 'admitted', updatedAt: 'soon' },
    { ...valid, currentAttemptID: newAttemptID() },
  ]) {
    h.setProofRaw(runKey, garbage);
    await settle(() => schedules.tick());
    const observed = mustRead(schedules, `corrupt proof (${JSON.stringify(garbage)})`);
    assert.equal(observed.state, 'attention', `corrupt proof (${JSON.stringify(garbage)}) durably reports attention`);
    assert.equal(observed.runKey, runKey, 'the corrupt-proof occurrence stays bound');
    assert.ok(observed.state !== 'admitted');
  }

  // The world is still recoverable once honest proof exists.
  h.setProof(runKey, { admissionState: 'admitted' });
  await settle(() => schedules.tick());
  assert.equal(h.bridge.calls.length, 1, 'a corrupt-proof fence never re-dispatched');
  assertReadShape(schedules.read(), e.occurrenceID, 'admitted', runKey);
});

test('read is pure: no writes, no DDL, no dispatch', async t => {
  const h = harness(t);
  const waiting = h.enroll({ dueAt: T0 + 60_000 });
  const schedules = h.create();

  let digest = h.digestOf();
  let schema = h.schemaDigest();
  schedules.read();
  schedules.read();
  assert.equal(h.digestOf(), digest, 'read writes nothing while waiting');
  assert.equal(h.schemaDigest(), schema, 'read performs no DDL while waiting');

  h.setClock(T0 + 61_000);
  h.bridge.autoProof = 'admitted';
  await schedules.tick();
  await schedules.tick();
  digest = h.digestOf();
  schema = h.schemaDigest();
  for (let i = 0; i < 3; i += 1) schedules.read();
  assert.equal(h.digestOf(), digest, 'read writes nothing once bound');
  assert.equal(h.schemaDigest(), schema, 'read performs no DDL once bound');
  assert.equal(h.bridge.calls.length, 1, 'read never dispatches');
});

test('read projects only the current canonical enrollment', async t => {
  const h = harness(t);
  const e = h.enroll();
  h.bridge.autoProof = 'admitted';
  const schedules = h.create();
  await schedules.tick();
  await schedules.tick();
  assert.equal(schedules.read().occurrenceID, e.occurrenceID);

  h.setEnrollment(null);
  assert.equal(schedules.read(), null, 'read returns null with no current enrollment');
  assert.equal(h.startRows(), 1, 'history rows are retained');
  assert.equal(h.bindingRows(), 1);
});

test('initialize adds only the schedule catalogs, and rows are immutable', async t => {
  const h = harness(t);
  const before = h.tableNames();
  const schedules = h.create();
  const added = h.tableNames().filter(name => !before.includes(name));
  assert.ok(added.length > 0, 'initialization adds its catalogs');
  for (const name of added) {
    assert.ok(name.startsWith('crew_org_schedule_'), `unexpected new table ${name}`);
  }
  for (const frozenName of ['crew_org_schedule_starts', 'crew_org_schedule_bindings', 'crew_org_schedule_refusals']) {
    assert.ok(h.hasTable(frozenName), `the frozen table ${frozenName} exists`);
  }

  // Build a world with rows in every frozen table.
  h.enroll();
  h.bridge.mode = 'refuse';
  await settle(() => schedules.tick());
  h.bridge.mode = 'ok';
  h.enroll();
  await settle(() => schedules.tick());
  h.bridge.mode = 'quiet';
  h.enroll();
  await settle(() => schedules.tick());
  assert.equal(h.startRows(), 3);
  assert.equal(h.bindingRows(), 1);
  assert.equal(h.refusalRows(), 1);

  for (const name of h.scheduleTables()) {
    const rows = h.tableRows(name);
    if (rows.length === 0) continue;
    const columns = h.columnsOf(name);
    const pkNames = columns.filter(c => c.pk).map(c => c.name);
    const target = columns.find(c => !pkNames.includes(c.name));
    assert.ok(target, `${name} has a non-key column to tamper with`);
    assert.ok(h.tryExec(`UPDATE "${name}" SET ${target.name}='TAMPERED-UPDATE'`) !== null,
      `${name} must refuse direct UPDATE`);
    assert.ok(h.tryExec(`DELETE FROM "${name}"`) !== null, `${name} must refuse direct DELETE`);

    const names = columns.map(c => c.name);
    const row = rows[0];
    const values = columns.map(c => (c.name === target.name ? sqlLiteral('TAMPERED-REPLACE') : sqlLiteral(row[c.name])));
    h.tryExec(`INSERT OR REPLACE INTO "${name}" (${names.join(',')}) VALUES (${values.join(',')})`);
    assert.deepEqual(h.tableRows(name), rows, `${name} must not be rewritten through REPLACE`);
  }

  // Re-initialization is a safe no-op.
  const digest = h.digestOf();
  const schema = h.schemaDigest();
  h.create();
  assert.equal(h.digestOf(), digest, 're-init changes nothing');
  assert.equal(h.schemaDigest(), schema, 're-init performs no DDL');
});

test('a tampered or missing catalog fails closed', async t => {
  // Missing catalog with read-only construction: the controller must fail
  // closed rather than answer as if no occurrence existed.
  const h1 = harness(t);
  h1.enroll();
  let made = null;
  let threw = null;
  try { made = h1.create({ initialize: false }); } catch (error) { threw = error; }
  if (threw === null) {
    await mustThrow(() => made.tick(), 'tick on a missing catalog');
    assert.ok(readSettled(made).threw !== null, 'read on a missing catalog must fail closed');
  }

  // Tampered catalog (fences dropped): initialization must refuse rather
  // than partially repair. INTERPRETATION of "immutable tables/triggers ...
  // no partial repair".
  const h2 = harness(t);
  h2.create();
  const tables = h2.scheduleTables();
  assert.ok(tables.length > 0, 'the schedule catalogs exist');
  let dropped = 0;
  for (const name of tables) {
    for (const trigger of h2.triggersOf(name)) {
      assert.equal(h2.tryExec(`DROP TRIGGER "${trigger.replace(/"/g, '""')}"`), null, `test must drop ${trigger}`);
      dropped += 1;
    }
  }
  assert.ok(dropped > 0, 'the catalogs install their fences');
  assert.ok(
    (() => { try { h2.create(); return false; } catch { return true; } })(),
    'initialization on a tampered catalog must fail closed instead of repairing'
  );
});

test('the run mode policy is required and a missing policy fails closed', async t => {
  // The controller is constructed with the real run-mode policy over the
  // shared database; remove the policy table before any start and the first
  // pulse must fail closed rather than guess a mode.
  const h = harness(t);
  h.enroll();
  const schedules = h.create();

  assert.equal(h.tryExec('DROP TABLE crew_run_mode'), null, 'the test can drop the policy table');
  await mustThrow(() => schedules.tick(), 'tick without a run-mode policy');
  assert.equal(h.bridge.calls.length, 0, 'the queue is never consulted without a policy');
  assert.equal(h.startRows(), 0, 'no start row is written without a policy');
});

// Independent checkpoint-13a behavioral contracts for organization alerts.
//
// Owner lane: test/messaging/organization-alerts.test.js only. The API and
// semantics are frozen in .slim/deepwork/crew-organization.md (checkpoint 13a,
// "Frozen 13a interface" and the phase-13a planning notes). These tests were
// written against that frozen contract in a parallel lane to the core
// implementation in src/messaging/organization/alerts.js. Differences between
// an implementation and these contracts are reported, never repaired here.
//
// Interpretations of underspecified corners are marked INTERPRETATION in the
// test bodies so a reviewer can challenge them independently.
//
// No live OpenCode database, plugin, host, session, mailbox or provider API
// is read. All state lives in a unique temporary SQLite database under the
// approved Temp/opencode directory, on real SQLite connections. The queue
// catalog (jobs/claims/releases), the workers ledger and a mail table are
// seeded with the documented phase-11 schema contract replicated from
// src/messaging/organization/queue.js and src/messaging/server.js; the
// injected lookupAssignment/inspectWorker fixtures are strict: they answer
// only from the recorded synthetic world and record every call.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createOrganizationAlerts } from '../../src/messaging/organization/alerts.js';

const PROJECT = 'project-a';
const PROJECT_B = 'project-b';
const DIR_A = resolve('synthetic-org-alerts-a');
const DIR_B = resolve('synthetic-org-alerts-b');
const DIR_OTHER = resolve('synthetic-org-alerts-other');
const SCOPE_A = Object.freeze({ projectID: PROJECT, directory: DIR_A });
const SCOPE_B = Object.freeze({ projectID: PROJECT, directory: DIR_B });
const STALL_MS = 60_000;
const T0 = 1_800_000_000_000;
const LEAK_MARKER = 'SYNTHETIC-ALERTS-NEVER-LEAK';

const OWNER = 'ses_a_owner'; // root, native to project-a/DIR_A, goal owner, claims WORKER
const DELEGATE = 'ses_a_delegate'; // root, native to DIR_A, delegated on OWNER goals, claims CAROL
const OTHER = 'ses_a_other'; // another manager, same location, owns FOREIGN_W
const OWNER_B = 'ses_a_owner_b'; // root, native to project-a/DIR_B, owns DAVE
const WORKER = 'ses_a_worker'; // owned by OWNER, active
const CAROL = 'ses_a_carol'; // owned by DELEGATE, active
const DAVE = 'ses_a_dave'; // owned by OWNER_B, active
const RETIRED_W = 'ses_a_retired'; // owned by OWNER, retired in the ledger
const FOREIGN_W = 'ses_a_foreign_w'; // owned by OTHER, active

const NOTICE_KEYS = Object.freeze([
  'goalID', 'jobID', 'reason', 'observedAt', 'assignmentID', 'attemptID', 'nextAction',
]);

const uuid = () => randomUUID();
const newGoalID = () => `goal_${uuid()}`;
const newJobID = () => `job_${uuid()}`;
const newRunKey = () => `run_orgqueue_${uuid()}`;
const newAssignmentID = () => `asg_${uuid()}`;
const newAttemptID = () => `att_${uuid()}`;

// The documented phase-11 queue-catalog schema contract, replicated verbatim
// from src/messaging/organization/queue.js (tables, immutability triggers and
// the SQLite-REPLACE insert fences). The alerts module must never create,
// alter or write any of these.
const QUEUE_SCHEMA = `
  CREATE TABLE main.crew_org_queue_jobs (
    job_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    directory TEXT NOT NULL,
    manager_session TEXT NOT NULL,
    text TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (job_id),
    UNIQUE (goal_id, manager_session, idempotency_key)
  );
  CREATE TRIGGER main.crew_org_queue_jobs_immutable_update
  BEFORE UPDATE ON main.crew_org_queue_jobs
  BEGIN
    SELECT RAISE(ABORT, 'crew organization queue records are immutable');
  END;
  CREATE TRIGGER main.crew_org_queue_jobs_immutable_delete
  BEFORE DELETE ON main.crew_org_queue_jobs
  BEGIN
    SELECT RAISE(ABORT, 'crew organization queue records are immutable');
  END;
  CREATE TRIGGER crew_org_queue_jobs_immutable_insert
  BEFORE INSERT ON main.crew_org_queue_jobs
  WHEN EXISTS (SELECT 1 FROM main.crew_org_queue_jobs prior WHERE job_id=NEW.job_id OR (goal_id=NEW.goal_id AND manager_session=NEW.manager_session AND idempotency_key=NEW.idempotency_key))
  BEGIN
    SELECT RAISE(ABORT, 'crew organization queue records are immutable');
  END;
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
  CREATE TABLE main.crew_org_queue_releases (
    job_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    manager_session TEXT NOT NULL,
    worker_session TEXT NOT NULL,
    run_key TEXT NOT NULL,
    assignment_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    report_id TEXT NOT NULL,
    report_created_at INTEGER NOT NULL,
    released_at INTEGER NOT NULL,
    PRIMARY KEY (job_id)
  );
  CREATE TRIGGER main.crew_org_queue_releases_immutable_update
  BEFORE UPDATE ON main.crew_org_queue_releases
  BEGIN
    SELECT RAISE(ABORT, 'crew organization queue records are immutable');
  END;
  CREATE TRIGGER main.crew_org_queue_releases_immutable_delete
  BEFORE DELETE ON main.crew_org_queue_releases
  BEGIN
    SELECT RAISE(ABORT, 'crew organization queue records are immutable');
  END;
  CREATE TRIGGER crew_org_queue_releases_immutable_insert
  BEFORE INSERT ON main.crew_org_queue_releases
  WHEN EXISTS (SELECT 1 FROM main.crew_org_queue_releases prior WHERE job_id=NEW.job_id)
  BEGIN
    SELECT RAISE(ABORT, 'crew organization queue records are immutable');
  END;
`;

function tempRoot() {
  const base = join(process.env.LOCALAPPDATA ?? process.env.TEMP, 'Temp', 'opencode');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'sl-org-alerts-'));
}

function info(id, directory, overrides = {}) {
  return {
    id,
    title: overrides.title ?? id,
    agent: overrides.agent ?? 'general',
    projectID: overrides.projectID ?? PROJECT,
    directory,
    location: { directory },
    time: { created: T0 - 60_000, updated: T0 - 1_000, idle: T0 - 1_000 },
  };
}

function defaultStates() {
  return new Map([
    [OWNER, info(OWNER, DIR_A, { title: 'alerts owner', agent: 'build' })],
    [DELEGATE, info(DELEGATE, DIR_A, { title: 'worker: alerts-delegate' })],
    [OTHER, info(OTHER, DIR_A, { title: 'second manager same location', agent: 'build' })],
    [OWNER_B, info(OWNER_B, DIR_B, { title: 'owner in directory B', agent: 'build' })],
  ]);
}

// Mutations on missing or foreign targets must be indistinguishably
// unavailable: either a thrown error or a null result, never a notice.
async function expectRefusal(factory, label) {
  let result;
  let threw = null;
  try { result = await factory(); } catch (error) { threw = error; }
  if (threw === null && result !== null && result !== undefined) {
    assert.fail(`${label}: expected a refusal (thrown error or null), got ${JSON.stringify(result)}`);
  }
  return threw;
}

async function mustThrow(factory, label) {
  let result;
  let threw = null;
  try { result = await factory(); } catch (error) { threw = error; }
  if (threw === null) {
    assert.fail(`${label}: expected a thrown manager error, got ${JSON.stringify(result)}`);
  }
  return threw;
}

function digestOf(connection, except = null) {
  const names = connection.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
  ).all().map(r => r.name).filter(name => name !== except);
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

function harness(t, { stallMs = STALL_MS } = {}) {
  const root = tempRoot();
  const dbPath = join(root, 'organization-alerts.db');
  let clock = T0;
  const now = () => clock;

  const states = defaultStates();
  const goals = new Map(); // goalID -> { owner, delegates:Set }
  const connections = [];

  // --- setup connection: native ledger + documented queue catalog, closed ---
  const setup = new DatabaseSync(dbPath);
  setup.exec('PRAGMA journal_mode = WAL;');
  setup.exec(`
    CREATE TABLE mail (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      from_session TEXT NOT NULL,
      from_agent TEXT,
      from_title TEXT,
      from_dir TEXT,
      to_session TEXT NOT NULL,
      to_title TEXT,
      text TEXT NOT NULL,
      reply_to TEXT,
      kind TEXT NOT NULL DEFAULT 'send',
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      lease_until INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      delivered_at INTEGER
    );
    CREATE TABLE workers (
      session_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      title TEXT,
      role TEXT,
      manager TEXT NOT NULL,
      hired_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      last_task_at INTEGER,
      fired_at INTEGER
    );
  `);
  setup.exec(QUEUE_SCHEMA);
  const seedWorker = ({ sessionID, name, manager, status = 'active' }) => setup.prepare(
    `INSERT INTO workers (session_id, name, title, role, manager, hired_at, status)
     VALUES (?,?,?,?,?,?,?)`
  ).run(sessionID, name, `worker: ${name}`, 'synthetic role', manager, T0 - 1000, status);
  seedWorker({ sessionID: WORKER, name: 'worker', manager: OWNER });
  seedWorker({ sessionID: CAROL, name: 'carol', manager: DELEGATE });
  seedWorker({ sessionID: DAVE, name: 'dave', manager: OWNER_B });
  seedWorker({ sessionID: DELEGATE, name: 'alerts-delegate', manager: OWNER });
  seedWorker({ sessionID: RETIRED_W, name: 'retired', manager: OWNER, status: 'retired' });
  seedWorker({ sessionID: FOREIGN_W, name: 'foreign', manager: OTHER });
  setup.close();

  // Probe connection for cross-connection reads, digests and tampering.
  const probe = new DatabaseSync(dbPath);
  probe.exec('PRAGMA busy_timeout = 5000;');

  // --- goal-authority seam (frozen owner/delegate rules only) ---
  const addGoal = (owner = OWNER, delegates = []) => {
    const goalID = newGoalID();
    goals.set(goalID, { owner, delegates: new Set(delegates) });
    return goalID;
  };
  const revokeDelegate = (goalID, delegate) => goals.get(goalID)?.delegates.delete(delegate);
  const dropGoal = goalID => goals.delete(goalID);
  const authorizeGoal = (goalID, actor) => {
    const goal = goals.get(goalID);
    if (!goal) return null;
    if (goal.owner === actor) return 'owner';
    if (goal.delegates.has(actor)) return 'delegate';
    return null;
  };

  // --- strict native-projection fixtures ---
  const makeAllowSession = scope => async sessionID => {
    const record = states.get(sessionID);
    return !!record
      && record.id === sessionID
      && record.parentID === undefined // native root sessions only
      && record.projectID === scope.projectID
      && record.directory === scope.directory
      && (record.time?.archived ?? null) === null;
  };

  const lookups = new Map();
  const lookupCalls = [];
  const lookupKey = claim => `${claim.manager}|${claim.worker}|${claim.runKey}`;
  const lookupAssignment = input => {
    lookupCalls.push({ ...input });
    const hit = lookups.get(`${input.manager}|${input.worker}|${input.key}`);
    return hit === undefined ? null : hit;
  };
  // The standard exact current-attempt metadata shape of the real adapter
  // lookupRun (assignments.js): IDs, status, workState, admissionState, updatedAt.
  const admit = (claim, { status = 'open', admissionState = 'admitted', updatedAt = T0, workState = 'in_progress' } = {}) => {
    lookups.set(lookupKey(claim), Object.freeze({
      assignmentID: claim.assignmentID,
      attemptID: claim.attemptID,
      currentAttemptID: claim.attemptID,
      status,
      workState,
      admissionState,
      updatedAt,
    }));
  };

  const workerProbe = { verdict: 'unknown', calls: [], onObserve: null };
  const inspectWorker = async ({ worker, since } = {}) => {
    workerProbe.calls.push({ worker, since });
    if (workerProbe.onObserve) await workerProbe.onObserve();
    return workerProbe.verdict;
  };

  // --- queue-catalog seeding (exactly the frozen queue persistence) ---
  const seedJob = ({ goalID, jobID = newJobID(), projectID = PROJECT, directory = DIR_A, manager = OWNER, createdAt = T0 } = {}) => {
    const text = `SYNTHETIC alerts work body ${LEAK_MARKER} ${uuid()}`;
    probe.prepare(
      `INSERT INTO main.crew_org_queue_jobs
         (job_id, goal_id, project_id, directory, manager_session, text, idempotency_key, payload_hash, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`
    ).run(jobID, goalID, projectID, directory, manager, text, `idem-${uuid()}`, uuid().replace(/-/g, ''), createdAt);
    return { jobID, goalID, text };
  };
  const seedClaim = ({ goalID, jobID, manager = OWNER, worker = WORKER, runKey = newRunKey(), projectID = PROJECT, createdAt = T0 } = {}) => {
    const claim = { goalID, jobID, manager, worker, runKey, createdAt, assignmentID: newAssignmentID(), attemptID: newAttemptID() };
    probe.prepare(
      `INSERT INTO main.crew_org_queue_claims
         (job_id, goal_id, project_id, manager_session, worker_session, run_key, created_at)
       VALUES (?,?,?,?,?,?,?)`
    ).run(jobID, goalID, projectID, manager, worker, runKey, createdAt);
    return claim;
  };
  const seedRelease = (claim, { releasedAt = clock } = {}) => {
    probe.prepare(
      `INSERT INTO main.crew_org_queue_releases
         (job_id, goal_id, manager_session, worker_session, run_key, assignment_id, attempt_id, report_id, report_created_at, released_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    ).run(claim.jobID, claim.goalID, claim.manager, claim.worker, claim.runKey,
      claim.assignmentID, claim.attemptID, `rep_${uuid()}`, releasedAt - 1, releasedAt);
  };

  // --- scenario builders ----------------------------------------------------
  // A claimed job whose admission is unconfirmed (no assignment recorded in
  // the synthetic transport) and whose claim age is comfortably past stallMs.
  const staleWorld = ({ goalOwner = OWNER, delegates = [], manager = OWNER, worker = WORKER, directory = DIR_A, projectID = PROJECT } = {}) => {
    const goalID = addGoal(goalOwner, delegates);
    const job = seedJob({ goalID, directory, projectID });
    const claim = seedClaim({ goalID, jobID: job.jobID, manager, worker, projectID });
    clock = T0 + stallMs + 5_000;
    return { goalID, job, claim };
  };
  // An admitted assignment with a controllable status, admission state,
  // updatedAt and worker verdict.
  const admittedWorld = ({ status = 'open', admissionState = 'admitted', updatedAt = T0, verdict = 'unknown' } = {}) => {
    const goalID = addGoal(OWNER, []);
    const job = seedJob({ goalID });
    const claim = seedClaim({ goalID, jobID: job.jobID });
    admit(claim, { status, admissionState, updatedAt });
    workerProbe.verdict = verdict;
    clock = T0 + stallMs + 5_000;
    return { goalID, job, claim, updatedAt };
  };

  // --- controller construction ----------------------------------------------
  const create = ({ scope = SCOPE_A, initialize = true } = {}) => {
    const connection = new DatabaseSync(dbPath);
    connection.exec('PRAGMA busy_timeout = 5000;');
    connections.push(connection);
    return createOrganizationAlerts({
      db: connection,
      scope,
      authorizeGoal,
      allowSession: makeAllowSession(scope),
      lookupAssignment,
      inspectWorker,
      stallMs,
      now,
      initialize,
    });
  };

  // --- probes ---------------------------------------------------------------
  const hasAlertsTable = () => !!probe.prepare(
    `SELECT 1 FROM sqlite_master WHERE type='table' AND name='crew_org_queue_alerts'`
  ).get();
  const alertRows = () => hasAlertsTable()
    ? probe.prepare('SELECT * FROM main.crew_org_queue_alerts').all() : [];
  const alertColumns = () => probe.prepare(
    `SELECT name, pk FROM pragma_table_info('crew_org_queue_alerts')`
  ).all();
  const alertTriggers = () => probe.prepare(
    `SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='crew_org_queue_alerts'`
  ).all().map(r => r.name);
  const tableNames = () => probe.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
  ).all().map(r => r.name);
  const mailCount = () => probe.prepare('SELECT COUNT(*) AS n FROM mail').get().n;
  const tryExec = sql => {
    try { probe.exec(sql); return null; } catch (error) { return error; }
  };
  const setClock = value => { clock = value; };

  t.after(() => {
    for (const connection of connections) { try { connection.close(); } catch { /* closed */ } }
    try { probe.close(); } catch { /* closed */ }
    rmSync(root, { recursive: true, force: true });
  });

  return {
    create, staleWorld, admittedWorld, seedRelease, addGoal, revokeDelegate, dropGoal,
    admit, lookups, lookupKey, lookupCalls, workerProbe, states, info,
    alertRows, alertColumns, alertTriggers, tableNames, mailCount, tryExec, hasAlertsTable,
    digestOf: (except = null) => digestOf(probe, except), schemaDigest: () => schemaDigest(probe),
    setClock, clockNow: () => clock, stallMs,
  };
}

function assertNotice(value, world, expected) {
  assert.ok(value && typeof value === 'object', `notice must be a plain object, got ${JSON.stringify(value)}`);
  // INTERPRETATION: the frozen notice projection is exactly these keys; a
  // superset would be a channel for leaking more than the observed problem.
  assert.deepEqual(
    Object.keys(value).sort(),
    [...NOTICE_KEYS].sort(),
    `notice projection keys, got ${JSON.stringify(Object.keys(value).sort())}`
  );
  assert.equal(value.goalID, world.goalID, 'notice goalID');
  assert.equal(value.jobID, world.claim.jobID, 'notice jobID');
  assert.equal(value.reason, expected.reason, `notice reason must be ${expected.reason}`);
  assert.equal(value.observedAt, expected.observedAt, 'notice observedAt must come from the injected clock');
  assert.deepEqual(
    [value.assignmentID, value.attemptID],
    [expected.assignmentID ?? null, expected.attemptID ?? null],
    'notice assignment/attempt IDs (null when unknown)'
  );
  assert.ok(typeof value.nextAction === 'string' && value.nextAction.length > 0, 'nextAction must be a non-empty string');
  assert.ok(!JSON.stringify(value).includes(LEAK_MARKER), 'notice must never carry work bodies');
  return value;
}

test('returns the exact frozen passive surface', async t => {
  const h = harness(t);
  const alerts = h.create();
  assert.ok(Object.isFrozen(alerts), 'controller must be frozen');
  assert.deepEqual(Object.keys(alerts).sort(), ['inspect', 'read'], 'no timer, delivery or mutation API');
  assert.equal(typeof alerts.inspect, 'function');
  assert.equal(typeof alerts.read, 'function');
});

test('malformed input is rejected with a manager error', async t => {
  const h = harness(t);
  const alerts = h.create();
  const w = h.staleWorld();
  const input = { goal_id: w.goalID, job_id: w.claim.jobID };
  await mustThrow(() => alerts.inspect({}, OWNER), 'empty input');
  await mustThrow(() => alerts.inspect({ goal_id: w.goalID }, OWNER), 'missing job_id');
  await mustThrow(() => alerts.inspect({ ...input, extra: 1 }, OWNER), 'extra key');
  await mustThrow(() => alerts.inspect({ goal_id: 42, job_id: w.claim.jobID }, OWNER), 'non-string goal_id');
  await mustThrow(() => alerts.read({ goal_id: w.goalID }, OWNER), 'read missing job_id');
  assert.equal(h.alertRows().length, 0, 'malformed calls write nothing');
});

test('only the exact current claimer with goal authority receives anything', async t => {
  const h = harness(t);
  const alerts = h.create();
  // Claimed by the delegate on the owner's goal.
  const w = h.staleWorld({ goalOwner: OWNER, delegates: [DELEGATE], manager: DELEGATE, worker: CAROL });
  const input = { goal_id: w.goalID, job_id: w.claim.jobID };

  const byClaimer = await alerts.inspect(input, DELEGATE);
  assertNotice(byClaimer, w, {
    reason: 'admission-unconfirmed', observedAt: h.clockNow(), assignmentID: null, attemptID: null,
  });

  await expectRefusal(() => alerts.inspect(input, OWNER), 'goal owner is not the claimer');
  await expectRefusal(() => alerts.read(input, OWNER), 'read by non-claimer');
  await expectRefusal(() => alerts.inspect(input, OTHER), 'unrelated manager');

  h.revokeDelegate(w.goalID, DELEGATE);
  await expectRefusal(() => alerts.inspect(input, DELEGATE), 'claimer after authority revoked');
  await expectRefusal(() => alerts.read(input, DELEGATE), 'read after authority revoked');
  assert.equal(h.alertRows().length, 1, 'exactly the one legitimate notice exists');
});

test('actor nativity is verified and changed nativity fails closed', async t => {
  const h = harness(t);
  const alerts = h.create();
  const w = h.staleWorld();
  const input = { goal_id: w.goalID, job_id: w.claim.jobID };
  const original = h.states.get(OWNER);

  const notice = await alerts.inspect(input, OWNER);
  assertNotice(notice, w, { reason: 'admission-unconfirmed', observedAt: h.clockNow() });

  h.states.set(OWNER, { ...original, directory: DIR_OTHER, location: { directory: DIR_OTHER } });
  await expectRefusal(() => alerts.inspect(input, OWNER), 'actor moved to another directory');
  h.states.set(OWNER, { ...original, projectID: PROJECT_B });
  await expectRefusal(() => alerts.inspect(input, OWNER), 'actor native to another project');
  h.states.set(OWNER, { ...original, time: { ...original.time, archived: h.clockNow() } });
  await expectRefusal(() => alerts.read(input, OWNER), 'archived actor read');
  h.states.set(OWNER, { ...original, parentID: 'ses_a_parent' });
  await expectRefusal(() => alerts.inspect(input, OWNER), 'non-root actor');

  h.states.set(OWNER, original);
  const again = await alerts.read(input, OWNER);
  assertNotice(again, w, { reason: 'admission-unconfirmed', observedAt: notice.observedAt });
});

test('job scope is exact: another directory or project is unavailable', async t => {
  const h = harness(t);
  const alertsA = h.create({ scope: SCOPE_A });

  // Job persisted in directory B, claimed by the DIR_B-native owner.
  const wB = h.staleWorld({ goalOwner: OWNER_B, manager: OWNER_B, worker: DAVE, directory: DIR_B });
  const inputB = { goal_id: wB.goalID, job_id: wB.claim.jobID };
  await expectRefusal(() => alertsA.inspect(inputB, OWNER_B), 'DIR_B job through a DIR_A controller');
  await expectRefusal(() => alertsA.read(inputB, OWNER_B), 'DIR_B job read through a DIR_A controller');

  const alertsB = h.create({ scope: SCOPE_B });
  const byNative = await alertsB.inspect(inputB, OWNER_B);
  assertNotice(byNative, wB, {
    reason: 'admission-unconfirmed', observedAt: h.clockNow(), assignmentID: null, attemptID: null,
  });

  // Job persisted under another project: only the project scope differs.
  const wP = h.staleWorld({ projectID: PROJECT_B });
  await expectRefusal(() => alertsA.inspect({ goal_id: wP.goalID, job_id: wP.claim.jobID }, OWNER), 'foreign-project job');

  await expectRefusal(() => alertsA.inspect({ goal_id: `goal_${uuid()}`, job_id: `job_${uuid()}` }, OWNER), 'unknown job');
  assert.equal(h.alertRows().length, 1, 'only the in-scope notice exists');
});

test('the claimed worker must be active and owned by the claimer in the ledger', async t => {
  const h = harness(t);
  const alerts = h.create();
  for (const worker of [RETIRED_W, FOREIGN_W, 'ses_a_absent']) {
    const w = h.staleWorld({ worker });
    await expectRefusal(
      () => alerts.inspect({ goal_id: w.goalID, job_id: w.claim.jobID }, OWNER),
      `claim on worker ${worker}`
    );
  }
  // Positive control: same world shape with the active owned worker.
  const w = h.staleWorld();
  assertNotice(
    await alerts.inspect({ goal_id: w.goalID, job_id: w.claim.jobID }, OWNER),
    w, { reason: 'admission-unconfirmed', observedAt: h.clockNow(), assignmentID: null, attemptID: null }
  );
  assert.equal(h.alertRows().length, 1, 'only the legitimate notice exists');
});

test('read is pure: no notice, no writes, no DDL', async t => {
  const h = harness(t);
  const alerts = h.create();
  const w = h.staleWorld();
  const beforeDigest = h.digestOf();
  const beforeSchema = h.schemaDigest();

  const nothing = await alerts.read({ goal_id: w.goalID, job_id: w.claim.jobID }, OWNER);
  assert.equal(nothing, null, 'read with no persisted notice returns null');
  assert.equal(h.digestOf(), beforeDigest, 'read writes nothing');
  assert.equal(h.schemaDigest(), beforeSchema, 'read performs no DDL');
  assert.equal(h.mailCount(), 0, 'read wakes nobody');
});

test('claim age gates admission-unconfirmed; the transport is consulted exactly', async t => {
  const h = harness(t);
  const alerts = h.create();
  const w = h.staleWorld(); // claim at T0, no assignment recorded
  const input = { goal_id: w.goalID, job_id: w.claim.jobID };

  h.setClock(T0 + h.stallMs - 1);
  await expectRefusal(() => alerts.inspect(input, OWNER), 'below the stall threshold');
  assert.equal(h.alertRows().length, 0, 'nothing recorded below threshold');

  h.setClock(T0 + h.stallMs + 5_000);
  const notice = await alerts.inspect(input, OWNER);
  assertNotice(notice, w, {
    reason: 'admission-unconfirmed', observedAt: h.clockNow(), assignmentID: null, attemptID: null,
  });
  assert.ok(
    h.lookupCalls.some(call => call.manager === OWNER && call.worker === WORKER && call.key === w.claim.runKey),
    'the exact manager/worker/run-key tuple must be consulted before declaring unconfirmed'
  );
  assert.equal(h.mailCount(), 0, 'a notice is passive: no mail, no wake');
  // Everything outside the new notice table is byte-identical.
  const rows = h.alertRows();
  assert.equal(rows.length, 1, 'exactly one notice row');
  assert.ok(!JSON.stringify(rows[0]).includes(LEAK_MARKER), 'stored notice never carries work bodies');
});

test('a pending admission is unconfirmed with the exact known IDs', async t => {
  const h = harness(t);
  const alerts = h.create();
  const w = h.staleWorld();
  h.admit(w.claim, { status: 'open', admissionState: 'pending', updatedAt: T0 });
  const notice = await alerts.inspect({ goal_id: w.goalID, job_id: w.claim.jobID }, OWNER);
  // INTERPRETATION: a pending admission still proves the exact assignment and
  // attempt, so their IDs are known and must be included.
  assertNotice(notice, w, {
    reason: 'admission-unconfirmed', observedAt: h.clockNow(),
    assignmentID: w.claim.assignmentID, attemptID: w.claim.attemptID,
  });
});

test('a failed admission is noticed immediately with exact IDs and fixed guidance', async t => {
  const h = harness(t);
  const alerts = h.create();
  const w = h.staleWorld();
  h.setClock(T0 + 1_000); // far below any stall threshold
  h.admit(w.claim, { status: 'open', admissionState: 'failed', updatedAt: T0 });
  const first = await alerts.inspect({ goal_id: w.goalID, job_id: w.claim.jobID }, OWNER);
  assertNotice(first, w, {
    reason: 'admission-failed', observedAt: h.clockNow(),
    assignmentID: w.claim.assignmentID, attemptID: w.claim.attemptID,
  });

  // nextAction is a fixed function of the reason, not of the job.
  const w2 = h.staleWorld();
  h.admit(w2.claim, { status: 'open', admissionState: 'failed', updatedAt: T0 });
  const second = await alerts.inspect({ goal_id: w2.goalID, job_id: w2.claim.jobID }, OWNER);
  assert.equal(second.reason, 'admission-failed');
  assert.equal(second.nextAction, first.nextAction, 'same reason suggests the same next action');
  assert.equal(h.alertRows().length, 2);
});

test('terminal assignment statuses are skipped entirely', async t => {
  const h = harness(t);
  const alerts = h.create();
  for (const status of ['released', 'closed', 'reviewed', 'accepted', 'submitted', 'changes_requested']) {
    const w = h.admittedWorld({ status, updatedAt: T0, verdict: 'idle' });
    await expectRefusal(
      () => alerts.inspect({ goal_id: w.goalID, job_id: w.claim.jobID }, OWNER),
      `terminal status ${status}`
    );
  }
  assert.equal(h.alertRows().length, 0, 'terminal work records no notice');
});

test('admitted stale work with an idle worker records worker-idle-no-progress', async t => {
  const h = harness(t);
  const alerts = h.create();
  const w = h.admittedWorld({ status: 'open', updatedAt: T0, verdict: 'idle' });
  const notice = await alerts.inspect({ goal_id: w.goalID, job_id: w.claim.jobID }, OWNER);
  assertNotice(notice, w, {
    reason: 'worker-idle-no-progress', observedAt: h.clockNow(),
    assignmentID: w.claim.assignmentID, attemptID: w.claim.attemptID,
  });
  assert.ok(
    h.lookupCalls.some(call => call.manager === OWNER && call.worker === WORKER && call.key === w.claim.runKey),
    'the exact claim tuple must be consulted'
  );
  const observed = h.workerProbe.calls.at(-1);
  assert.equal(observed.worker, WORKER, 'the claimed worker is the one observed');
  // INTERPRETATION: `since` is the relevant work update (the exact updatedAt)
  // so the adapter can qualify idle against real progress, not the claim time.
  assert.equal(observed.since, w.updatedAt, 'worker observation must be qualified since the last update');
});

test('admitted staleness is measured from updatedAt, not the claim time', async t => {
  const h = harness(t);
  const alerts = h.create();
  // Claim is ancient, but the assignment was updated moments ago.
  const fresh = h.admittedWorld({ updatedAt: T0 + h.stallMs + 4_000, verdict: 'idle' });
  await expectRefusal(
    () => alerts.inspect({ goal_id: fresh.goalID, job_id: fresh.claim.jobID }, OWNER),
    'fresh progress is not a stall'
  );
  // Just under the threshold on the update age.
  const almost = h.admittedWorld({ updatedAt: T0 + 2_000, verdict: 'idle' });
  h.setClock(T0 + 2_000 + h.stallMs - 1);
  await expectRefusal(
    () => alerts.inspect({ goal_id: almost.goalID, job_id: almost.claim.jobID }, OWNER),
    'update age below threshold'
  );
  assert.equal(h.alertRows().length, 0);
});

test('an explicitly running worker is not a stall', async t => {
  const h = harness(t);
  const alerts = h.create();
  const w = h.admittedWorld({ status: 'open', updatedAt: T0, verdict: 'running' });
  await expectRefusal(() => alerts.inspect({ goal_id: w.goalID, job_id: w.claim.jobID }, OWNER), 'running work');
  assert.equal(h.alertRows().length, 0, 'no false stall while running');
});

test('an unknown transport state reports progress-unconfirmed, not a worker stall', async t => {
  const h = harness(t);
  const alerts = h.create();
  const w = h.admittedWorld({ status: 'open', updatedAt: T0, verdict: 'unknown' });
  const notice = await alerts.inspect({ goal_id: w.goalID, job_id: w.claim.jobID }, OWNER);
  assertNotice(notice, w, {
    reason: 'progress-unconfirmed', observedAt: h.clockNow(),
    assignmentID: w.claim.assignmentID, attemptID: w.claim.attemptID,
  });
});

test('one notice: replay, restart and historical read after improvement', async t => {
  const h = harness(t);
  const alerts = h.create();
  const w = h.staleWorld();
  const input = { goal_id: w.goalID, job_id: w.claim.jobID };
  const first = await alerts.inspect(input, OWNER);

  // Replay: a second inspection replays the exact original notice.
  h.setClock(h.clockNow() + 30_000);
  const replay = await alerts.inspect(input, OWNER);
  assert.deepEqual(replay, first, 'replay returns the exact original notice');
  assert.equal(h.alertRows().length, 1, 'still exactly one immutable notice row');

  // Restart: a fresh read-only controller on a new connection sees the same notice.
  const restarted = h.create({ initialize: false });
  assert.deepEqual(await restarted.read(input, OWNER), first, 'read after restart');
  assert.deepEqual(await restarted.inspect(input, OWNER), first, 'inspect after restart replays');
  assert.equal(h.alertRows().length, 1);

  // The work improves: current inspection is quiet, history is retained.
  h.setClock(h.clockNow() + 30_000);
  h.admit(w.claim, { status: 'open', admissionState: 'admitted', updatedAt: h.clockNow() });
  h.workerProbe.verdict = 'running';
  await expectRefusal(() => restarted.inspect(input, OWNER), 'improved current state records nothing new');
  assert.deepEqual(await restarted.read(input, OWNER), first, 'historical notice is retained after improvement');
  assert.equal(h.alertRows().length, 1);
});

test('released claims are not inspected but history is retained', async t => {
  const h = harness(t);
  const alerts = h.create();
  const w = h.admittedWorld({ status: 'open', updatedAt: T0, verdict: 'idle' });
  const input = { goal_id: w.goalID, job_id: w.claim.jobID };
  const notice = await alerts.inspect(input, OWNER);
  assert.equal(notice.reason, 'worker-idle-no-progress');

  h.seedRelease(w.claim);
  await expectRefusal(() => alerts.inspect(input, OWNER), 'released claim is not inspected');
  const history = await alerts.read(input, OWNER);
  assert.deepEqual(history, notice, 'released work keeps its historical notice readable');
  assert.equal(h.alertRows().length, 1);
});

test('an old idle notice is not reported as current after native execution resumes', async t => {
  const h = harness(t);
  const alerts = h.create();
  const w = h.admittedWorld({status:'open',updatedAt:T0,verdict:'idle'});
  const input = {goal_id:w.goalID,job_id:w.claim.jobID};
  const historical = await alerts.inspect(input, OWNER);
  assert.equal(historical.reason, 'worker-idle-no-progress');
  // The native worker starts running without changing assignment metadata.
  h.workerProbe.verdict = 'running';
  assert.equal(await alerts.inspect(input, OWNER), null);
  assert.deepEqual(await alerts.read(input, OWNER), historical);
  assert.equal(h.alertRows().length, 1);
});

test('changed facts fail closed on read', async t => {
  const h = harness(t);
  const alerts = h.create();
  const w = h.admittedWorld({ status: 'open', updatedAt: T0, verdict: 'idle' });
  const input = { goal_id: w.goalID, job_id: w.claim.jobID };
  const notice = await alerts.inspect(input, OWNER);
  assert.equal(notice.reason, 'worker-idle-no-progress');

  // Retire the claimed worker: even a historical read must fail closed.
  h.tryExec(`UPDATE workers SET status='retired' WHERE session_id='${WORKER}'`);
  await expectRefusal(() => alerts.read(input, OWNER), 'read after worker retirement');

  h.tryExec(`UPDATE workers SET status='active' WHERE session_id='${WORKER}'`);
  assert.deepEqual(await alerts.read(input, OWNER), notice, 'read recovers with the ledger');

  // Goal authority gone: the historical notice is no longer reachable.
  h.dropGoal(w.goalID);
  await expectRefusal(() => alerts.read(input, OWNER), 'read after goal authority loss');
  assert.equal(h.alertRows().length, 1, 'the notice row itself is retained');
});

test('facts changed during the worker observation record nothing', async t => {
  const h = harness(t);
  const alerts = h.create();
  const input = w => ({ goal_id: w.goalID, job_id: w.claim.jobID });

  // Actor nativity changes while the controller awaits the worker projection.
  const w1 = h.admittedWorld({ status: 'open', updatedAt: T0, verdict: 'idle' });
  h.workerProbe.onObserve = () => {
    h.states.set(OWNER, { ...h.states.get(OWNER), directory: DIR_OTHER });
  };
  await expectRefusal(() => alerts.inspect(input(w1), OWNER), 'actor nativity changed during observation');
  h.states.get(OWNER).directory = DIR_A; // restore for the next world
  h.workerProbe.onObserve = null;

  // The claim is released while the controller awaits the worker projection.
  const w2 = h.admittedWorld({ status: 'open', updatedAt: T0, verdict: 'idle' });
  h.workerProbe.onObserve = () => { h.seedRelease(w2.claim); };
  await expectRefusal(() => alerts.inspect(input(w2), OWNER), 'claim released during observation');
  h.workerProbe.onObserve = null;

  assert.equal(h.alertRows().length, 0, 'no notice may be committed from stale facts');
});

test('corrupt trusted-adapter facts fail closed, not an absence', async t => {
  const h = harness(t);
  const alerts = h.create();
  const w = h.staleWorld();
  const input = { goal_id: w.goalID, job_id: w.claim.jobID };
  for (const garbage of ['not-an-object', { status: 'open' }, { admissionState: 'admitted', updatedAt: 'soon' }]) {
    h.lookups.set(h.lookupKey(w.claim), garbage);
    await mustThrow(() => alerts.inspect(input, OWNER), `corrupt lookup ${JSON.stringify(garbage)}`);
  }
  h.admit(w.claim);
  const exact = h.lookups.get(h.lookupKey(w.claim));
  h.lookups.set(h.lookupKey(w.claim), {...exact,currentAttemptID:newAttemptID()});
  await assert.rejects(alerts.inspect(input, OWNER),{code:'ORG_ALERTS_FACT_INVALID'});
  let getterCalled=false;
  h.lookups.set(h.lookupKey(w.claim), {...exact,get workState(){getterCalled=true;return exact.workState;}});
  await assert.rejects(alerts.inspect(input, OWNER),{code:'ORG_ALERTS_FACT_INVALID'});
  assert.equal(getterCalled,false);
  assert.equal(h.alertRows().length, 0, 'corrupt facts record nothing');
});

test('initialize adds only the alerts catalog; rows are append-only', async t => {
  const h = harness(t);
  const before = h.tableNames();
  const alerts = h.create();
  assert.deepEqual(h.tableNames(), [...before, 'crew_org_queue_alerts'].sort(), 'only the private additive catalog');

  const w = h.staleWorld();
  const notice = await alerts.inspect({ goal_id: w.goalID, job_id: w.claim.jobID }, OWNER);
  assert.equal(notice.reason, 'admission-unconfirmed');
  const beforeAlerts = h.digestOf('crew_org_queue_alerts');
  const rowsBefore = h.alertRows();
  assert.equal(rowsBefore.length, 1);

  // Direct UPDATE and DELETE are fenced.
  const columns = h.alertColumns();
  assert.ok(columns.length > 0, 'alerts table exposes its columns');
  const pkNames = columns.filter(c => c.pk).map(c => c.name);
  const target = columns.find(c => !pkNames.includes(c.name));
  assert.ok(target, 'a non-key column exists to tamper with');
  assert.ok(h.tryExec(`UPDATE main.crew_org_queue_alerts SET ${target.name}='TAMPERED-UPDATE'`) !== null,
    'direct UPDATE must be refused');
  assert.ok(h.tryExec('DELETE FROM main.crew_org_queue_alerts') !== null, 'direct DELETE must be refused');

  // SQLite REPLACE must not be able to silently rewrite the notice.
  const row = h.alertRows()[0];
  const names = columns.map(c => c.name);
  const values = columns.map(c => (c.name === target.name ? sqlLiteral('TAMPERED-REPLACE') : sqlLiteral(row[c.name])));
  h.tryExec(`INSERT OR REPLACE INTO main.crew_org_queue_alerts (${names.join(',')}) VALUES (${values.join(',')})`);
  const rowsAfter = h.alertRows();
  assert.equal(rowsAfter.length, 1, 'still exactly one notice row');
  assert.ok(!JSON.stringify(rowsAfter).includes('TAMPERED-REPLACE'), 'REPLACE must not rewrite the notice');

  // Re-initialization is a safe no-op, not a repair or duplication.
  h.create();
  assert.equal(h.digestOf('crew_org_queue_alerts'), beforeAlerts, 're-init changes nothing');
});

test('a tampered or missing alerts catalog fails closed', async t => {
  // Missing catalog with read-only construction: use must fail closed rather
  // than answer as if no notice existed. INTERPRETATION: construction itself
  // may also refuse.
  const h1 = harness(t);
  const w = h1.staleWorld();
  let made = null;
  let threw = null;
  try { made = h1.create({ initialize: false }); } catch (error) { threw = error; }
  if (threw === null) {
    await mustThrow(() => made.inspect({ goal_id: w.goalID, job_id: w.claim.jobID }, OWNER), 'inspect on missing catalog');
    await mustThrow(() => made.read({ goal_id: w.goalID, job_id: w.claim.jobID }, OWNER), 'read on missing catalog');
  }

  // Tampered catalog (fences dropped): initialization must refuse rather than
  // partially repair. INTERPRETATION of "schema+triggers fenced, no partial repair".
  const h2 = harness(t);
  h2.create();
  const triggerNames = h2.alertTriggers();
  assert.ok(triggerNames.length > 0, 'the alerts catalog installs its fences');
  for (const name of triggerNames) {
    const quoted = `"${name.replace(/"/g, '""')}"`;
    assert.equal(h2.tryExec(`DROP TRIGGER ${quoted}`), null, `test must be able to drop fence ${name}`);
  }
  assert.ok(
    (() => { try { h2.create(); return false; } catch { return true; } })(),
    'initialization on a tampered catalog must fail closed instead of repairing'
  );
});

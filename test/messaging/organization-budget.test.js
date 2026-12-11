// Independent phase-12 behavioral contracts for the organization budget.
//
// Owner lane: test/messaging/organization-budget.test.js only. The API and
// semantics are frozen in .slim/deepwork/crew-organization.md (checkpoint 12,
// "Frozen API src/messaging/organization/budget.js" and "Budget semantics").
// These tests were written against that frozen contract in a parallel lane
// to the core implementation in src/messaging/organization/budget.js.
// Differences between an implementation and these contracts are reported,
// never repaired here.
//
// Interpretations of underspecified corners are marked INTERPRETATION in the
// test bodies so a reviewer can challenge them independently.
//
// No live OpenCode database, plugin, host, session, mailbox, provider or
// billing API is read. All state lives in a unique temporary SQLite database
// under the approved Temp/opencode directory, on real SQLite connections so
// cross-connection contention is real serialization, not a simulation of it.
// The only shared name with the queue catalog is main.crew_org_queue_claims
// (plus the queue-owned release fact used for hold-independence probes),
// whose exact DDL is the documented phase-11 schema contract replicated below
// from src/messaging/organization/queue.js; claims are seeded exactly the way
// the frozen queue integration would persist them: one BEGIN IMMEDIATE
// transaction containing the claim insert and the budget reservation. The
// injected lookupAssignment fixture is strict: it never reports an assignment
// as current-admitted unless the recorded synthetic world actually says so,
// and it records every call so settlement provenance is provable. Budget
// units are abstract integers, never currency.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  createOrganizationBudget,
  getOrganizationBudgetHost,
  projectHasOrganizationBudget,
} from '../../src/messaging/organization/budget.js';

const PROJECT = 'project-a';
const PROJECT_B = 'project-b';
const PROJECT_C = 'project-c';
const OWNER = 'ses_b_owner'; // trusted claiming manager
const OTHER_MANAGER = 'ses_b_other_manager'; // a different valid manager session
const WORKER_A = 'ses_b_worker_a';
const WORKER_B = 'ses_b_worker_b';
const WORKER_C = 'ses_b_worker_c';

const uuid = () => randomUUID();
const newGoalID = () => `goal_${uuid()}`;
const newJobID = () => `job_${uuid()}`;
const newAssignmentID = () => `asg_${uuid()}`;
const newAttemptID = () => `att_${uuid()}`;
const newRunKey = () => `run_orgqueue_${uuid()}`;
const newSourceID = () => `src_${uuid()}`;

// The documented queue-catalog schema contract (frozen phase 11,
// src/messaging/organization/queue.js). The budget module shares the constant
// claims table name by contract and must never create, import or own it.
const CLAIMS_DDL = `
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
  )
`;
const RELEASES_DDL = `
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
  )
`;
const QUEUE_TRIGGERS = [
  `CREATE TRIGGER main.crew_org_queue_claims_immutable_update
  BEFORE UPDATE ON main.crew_org_queue_claims
  BEGIN
    SELECT RAISE(ABORT, 'crew organization queue records are immutable');
  END`,
  `CREATE TRIGGER main.crew_org_queue_claims_immutable_delete
  BEFORE DELETE ON main.crew_org_queue_claims
  BEGIN
    SELECT RAISE(ABORT, 'crew organization queue records are immutable');
  END`,
  `CREATE TRIGGER crew_org_queue_claims_immutable_insert
  BEFORE INSERT ON main.crew_org_queue_claims
  WHEN EXISTS (SELECT 1 FROM main.crew_org_queue_claims prior WHERE job_id=NEW.job_id OR run_key=NEW.run_key)
  BEGIN
    SELECT RAISE(ABORT, 'crew organization queue records are immutable');
  END`,
  `CREATE TRIGGER main.crew_org_queue_releases_immutable_update
  BEFORE UPDATE ON main.crew_org_queue_releases
  BEGIN
    SELECT RAISE(ABORT, 'crew organization queue records are immutable');
  END`,
  `CREATE TRIGGER main.crew_org_queue_releases_immutable_delete
  BEFORE DELETE ON main.crew_org_queue_releases
  BEGIN
    SELECT RAISE(ABORT, 'crew organization queue records are immutable');
  END`,
  `CREATE TRIGGER crew_org_queue_releases_immutable_insert
  BEFORE INSERT ON main.crew_org_queue_releases
  WHEN EXISTS (SELECT 1 FROM main.crew_org_queue_releases prior WHERE job_id=NEW.job_id)
  BEGIN
    SELECT RAISE(ABORT, 'crew organization queue records are immutable');
  END`,
];
// Queue-owned table names; everything else the budget creates is its own
// catalog and is discovered dynamically so these contracts never pin
// undocumented budget table names.
const QUEUE_TABLES = Object.freeze(['crew_org_queue_claims', 'crew_org_queue_releases']);

const READ_KEYS = Object.freeze([
  'projectID', 'limitUnits', 'estimateUnitsPerJob', 'outstandingEstimateUnits',
  'recordedActualUnits', 'unsettledCount', 'availableUnits', 'overLimit',
]);

function tempRoot() {
  const base = join(process.env.LOCALAPPDATA ?? process.env.TEMP, 'Temp', 'opencode');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'sl-org-budget-'));
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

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

function mustThrow(factory, label) {
  let result;
  let threw = null;
  try { result = factory(); } catch (error) { threw = error; }
  if (threw === null) {
    assert.fail(`${label}: expected a thrown manager error, got ${JSON.stringify(result)}`);
  }
  return threw;
}

function assertRead(budget, expected) {
  const value = budget.read();
  assert.ok(value && typeof value === 'object', `read() must return a plain object, got ${JSON.stringify(value)}`);
  for (const key of READ_KEYS) {
    assert.ok(key in value, `read() must carry "${key}", got ${JSON.stringify(value)}`);
  }
  for (const [key, want] of Object.entries(expected)) {
    assert.equal(value[key], want, `read().${key} must be ${want}, got ${value[key]}`);
  }
  return value;
}

// verifyReservation is synchronous within a caller-owned write transaction
// (the submit commit guard's transaction), exactly like reserveForClaim. A
// throwing verification rolls its own BEGIN back and rethrows, so a failure
// never leaks an open transaction into the caller.
function verified(budget, connection, ref) {
  connection.exec('BEGIN IMMEDIATE');
  try {
    const value = budget.verifyReservation(ref);
    connection.exec('COMMIT');
    return value === true;
  } catch (error) {
    try { connection.exec('ROLLBACK'); } catch { /* keep the original failure */ }
    throw error;
  }
}

// A mismatch may surface as false or as a thrown refusal, never as true.
function notVerified(budget, connection, ref) {
  try { return !verified(budget, connection, ref); } catch { return true; }
}

function harness(t, { limitUnits = 10, estimateUnits = 5, projectID = PROJECT } = {}) {
  const root = tempRoot();
  const dbPath = join(root, 'organization-budget.db');

  // Setup connection: the queue-catalog facts this fixture owns, then closed.
  const setup = new DatabaseSync(dbPath);
  setup.exec('PRAGMA journal_mode = WAL;');
  setup.exec(CLAIMS_DDL);
  setup.exec(RELEASES_DDL);
  for (const ddl of QUEUE_TRIGGERS) setup.exec(ddl);
  setup.exec('CREATE INDEX main.idx_crew_org_queue_claims_project ON crew_org_queue_claims(project_id)');
  setup.exec('CREATE INDEX main.idx_crew_org_queue_claims_worker ON crew_org_queue_claims(worker_session)');
  setup.exec('CREATE INDEX main.idx_crew_org_queue_releases_goal ON crew_org_queue_releases(goal_id)');
  setup.close();

  // Probe connection for cross-connection reads, digests and tampering.
  const probe = new DatabaseSync(dbPath);
  probe.exec('PRAGMA busy_timeout = 5000;');

  const connections = [];
  const newConnection = (busyTimeoutMs = 5000) => {
    const connection = new DatabaseSync(dbPath);
    connection.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    connections.push(connection);
    return connection;
  };

  // --- strict injected trusted-observation fixture -------------------------
  // lookupAssignment({manager,worker,key}) mirrors the real run adapter
  // lookup shape. It answers null unless the synthetic world actually holds a
  // current admitted assignment for that exact tuple, and it records every
  // call so tests can prove the exact claim provenance was consulted.
  const lookups = new Map();
  const lookupCalls = [];
  const lookupAssignment = input => {
    lookupCalls.push({ ...input });
    const hit = lookups.get(`${input.manager}|${input.worker}|${input.key}`);
    return hit === undefined ? null : hit;
  };
  const admit = (claim, { attemptID, currentAttemptID, admissionState = 'admitted', assignmentID } = {}) => {
    const attempt = attemptID ?? claim.attemptID;
    lookups.set(`${claim.manager}|${claim.worker}|${claim.runKey}`, Object.freeze({
      assignmentID: assignmentID ?? claim.assignmentID,
      attemptID: attempt,
      currentAttemptID: currentAttemptID ?? attempt,
      admissionState,
    }));
  };

  // --- claim fixture helpers ----------------------------------------------
  const newClaim = (overrides = {}) => ({
    projectID: overrides.projectID ?? projectID,
    goalID: overrides.goalID ?? newGoalID(),
    jobID: newJobID(),
    manager: overrides.manager ?? OWNER,
    worker: overrides.worker ?? WORKER_A,
    runKey: newRunKey(),
    assignmentID: newAssignmentID(),
    attemptID: newAttemptID(),
    createdAt: Date.now(),
  });
  const refOf = claim => ({
    projectID: claim.projectID, goalID: claim.goalID, jobID: claim.jobID,
    manager: claim.manager, worker: claim.worker, runKey: claim.runKey,
  });
  const insertClaimRow = (connection, claim) => connection.prepare(
    `INSERT INTO main.crew_org_queue_claims
       (job_id, goal_id, project_id, manager_session, worker_session, run_key, created_at)
     VALUES (?,?,?,?,?,?,?)`
  ).run(claim.jobID, claim.goalID, claim.projectID, claim.manager, claim.worker, claim.runKey, claim.createdAt);

  // The frozen queue integration shape: the exact claim insert and the
  // budget reservation commit in ONE caller-owned BEGIN IMMEDIATE
  // transaction; a refusal rolls back the claim with the reservation.
  const queueStyleClaim = (budget, connection, overrides = {}) => {
    const claim = newClaim(overrides);
    connection.exec('BEGIN IMMEDIATE');
    try {
      insertClaimRow(connection, claim);
      const result = budget.reserveForClaim(refOf(claim));
      connection.exec('COMMIT');
      return { ok: true, result, claim };
    } catch (error) {
      try { connection.exec('ROLLBACK'); } catch { /* keep the original failure */ }
      return { ok: false, error, claim };
    }
  };

  // A standalone reservation attempt against an already-persisted claim, in
  // its own caller-owned transaction.
  const attemptReserve = (budget, connection, ref) => {
    connection.exec('BEGIN IMMEDIATE');
    try {
      const result = budget.reserveForClaim(ref);
      connection.exec('COMMIT');
      return { ok: true, result };
    } catch (error) {
      try { connection.exec('ROLLBACK'); } catch { /* keep the original failure */ }
      return { ok: false, error };
    }
  };

  // Persist a claim without any budget reservation (queue catalog only).
  const seedClaim = (overrides = {}) => {
    const claim = newClaim(overrides);
    probe.exec('BEGIN IMMEDIATE');
    insertClaimRow(probe, claim);
    probe.exec('COMMIT');
    return claim;
  };

  // A proven queue slot release for a job: slot bookkeeping only. The budget
  // must not read or trust it for holds (frozen phase-12 design note).
  const releaseQueueSlot = claim => {
    const now = Date.now();
    probe.prepare(
      `INSERT INTO main.crew_org_queue_releases
         (job_id, goal_id, manager_session, worker_session, run_key, assignment_id,
          attempt_id, report_id, report_created_at, released_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    ).run(claim.jobID, claim.goalID, claim.manager, claim.worker, claim.runKey,
      claim.assignmentID, claim.attemptID, `rep_${uuid()}`, now, now);
  };

  const settleUsage = (budget, claim, options = {}) => budget.recordUsage({
    runKey: claim.runKey,
    assignmentID: options.assignmentID ?? claim.assignmentID,
    attemptID: options.attemptID ?? claim.attemptID,
    sourceID: options.sourceID ?? newSourceID(),
    actualUnits: options.actualUnits,
  });

  const makeBudget = (options = {}) => {
    // Null and other invalid option values must reach the factory verbatim,
    // so defaults apply only when an option is absent.
    const connection = Object.hasOwn(options, 'connection') ? options.connection : newConnection(options.busyTimeoutMs);
    const budget = createOrganizationBudget({
      db: connection,
      projectID: options.projectID ?? projectID,
      limitUnits: Object.hasOwn(options, 'limitUnits') ? options.limitUnits : limitUnits,
      estimateUnits: Object.hasOwn(options, 'estimateUnits') ? options.estimateUnits : estimateUnits,
      lookupAssignment,
      initialize: Object.hasOwn(options, 'initialize') ? options.initialize : true,
    });
    return { budget, connection };
  };

  const restart = () => {
    for (const connection of connections.splice(0)) {
      try { connection.close(); } catch { /* already closed */ }
    }
  };

  const h = {
    root, dbPath, probe,
    newClaim, refOf, insertClaimRow, seedClaim, queueStyleClaim, attemptReserve,
    admit, lookupCalls,
    releaseQueueSlot, settleUsage,
    makeBudget, restart,
    hasBudget: pid => projectHasOrganizationBudget(probe, pid),
    budgetTables: () => probe.prepare(
      `SELECT name FROM sqlite_master
        WHERE type='table' AND name NOT LIKE 'sqlite_%'
          AND name NOT IN (${QUEUE_TABLES.map(name => `'${name}'`).join(',')})
        ORDER BY name`
    ).all().map(r => r.name),
    count: (table, where = '') => Number(probe.prepare(`SELECT COUNT(*) n FROM ${table} ${where}`).get().n),
    digest: () => digestOf(probe),
    unchanged: fn => {
      const before = digestOf(probe);
      const value = fn();
      assert.equal(digestOf(probe), before, 'logical database content must be unchanged');
      return value;
    },
  };

  t.after(async () => {
    for (const connection of connections) {
      try { connection.close(); } catch { /* already closed */ }
    }
    try { probe.close(); } catch { /* already closed */ }
    for (let attempt = 0; attempt < 5; attempt++) {
      try { rmSync(root, { recursive: true, force: true }); break; }
      catch (error) { if (attempt === 4) throw error; await sleep(50); }
    }
  });
  return h;
}

// ---------------------------------------------------------------------------

test('budget exposes the frozen synchronous surface and validates trusted policy integers', t => {
  const h = harness(t);
  // Every refused policy below must refuse at construction or first use
  // without seeding any partial catalog.
  for (const bad of [0, -1, 1_000_000_001, 2.5, '5', null]) {
    let threw = false;
    try { h.makeBudget({ limitUnits: bad }); } catch { threw = true; }
    assert.ok(threw, `limitUnits=${JSON.stringify(bad)} must be refused`);
    assert.equal(h.budgetTables().length, 0, 'a refused policy must not leave a partial catalog');
  }
  // INTERPRETATION: "one immutable project policy (integers 1-1,000,000,000,
  // estimate <= limit)" reads as both policy integers in that range; the
  // frozen recordUsage rule explicitly calls out zero, and this one does not.
  for (const bad of [0, -1, 1_000_000_001, 4.5, '5', null]) {
    let threw = false;
    try { h.makeBudget({ estimateUnits: bad }); } catch { threw = true; }
    assert.ok(threw, `estimateUnits=${JSON.stringify(bad)} must be refused`);
    assert.equal(h.budgetTables().length, 0, 'a refused policy must not leave a partial catalog');
  }
  // estimate above limit refuses.
  let threw = false;
  try { h.makeBudget({ estimateUnits: 11 }); } catch { threw = true; }
  assert.ok(threw, 'estimateUnits above limitUnits must be refused');
  assert.equal(h.budgetTables().length, 0);

  // A valid policy persists the catalog and the projection reports it.
  const { budget } = h.makeBudget();
  for (const name of ['reserveForClaim', 'verifyReservation', 'read', 'recordUsage']) {
    assert.equal(typeof budget[name], 'function', `budget.${name} must be a function`);
  }
  assert.ok(h.budgetTables().length >= 1, 'initialization must persist the budget catalog in the given database');
  const read = assertRead(budget, {
    projectID: PROJECT, limitUnits: 10, estimateUnitsPerJob: 5,
    outstandingEstimateUnits: 0, recordedActualUnits: 0, unsettledCount: 0,
    availableUnits: 10, overLimit: false,
  });
  assert.ok(Number.isSafeInteger(read.limitUnits) && Number.isSafeInteger(read.availableUnits),
    'budget arithmetic must stay exact safe integers');

  // Malformed factory options refuse before any instance exists.
  mustThrow(() => h.makeBudget({ connection: null, limitUnits: 10, estimateUnits: 5 }), 'missing db handle');
});

test('one immutable policy per project: different values refuse, same values replay', t => {
  const h = harness(t);
  h.makeBudget(); // seeds the project-a policy at 10/5
  for (const different of [{ limitUnits: 12 }, { estimateUnits: 4 }, { limitUnits: 12, estimateUnits: 4 }]) {
    for (const initialize of [true, false]) {
      let threw = false;
      try { h.makeBudget({ ...different, initialize }); } catch { threw = true; }
      assert.ok(threw, `different values (${JSON.stringify(different)}, initialize=${initialize}) must refuse rather than override`);
    }
  }
  const again = h.makeBudget(); // same values on a fresh connection
  assertRead(again.budget, { limitUnits: 10, estimateUnitsPerJob: 5, projectID: PROJECT });
});

test('projectHasOrganizationBudget is an exact read-only catalog check and the host binding is exact', t => {
  const h = harness(t);
  // No budget catalog at all: only the queue-catalog facts exist.
  assert.equal(h.unchanged(() => h.hasBudget(PROJECT)), false,
    'a database with no budget catalog reports no budget');
  const { budget, connection } = h.makeBudget({ projectID: PROJECT });
  assert.equal(h.unchanged(() => h.hasBudget(PROJECT)), true);
  assert.equal(h.hasBudget(PROJECT_B), false,
    'a complete valid catalog without a policy for this project reports no budget');
  const b = h.makeBudget({ projectID: PROJECT_B, limitUnits: 7, estimateUnits: 2 });
  assert.equal(h.hasBudget(PROJECT_B), true);
  assert.equal(h.hasBudget(PROJECT_C), false);

  // The host binding is the exact returned object + exact DB handle + exact
  // project, never tool input.
  const host = getOrganizationBudgetHost(budget, connection, PROJECT);
  assert.ok(host && (typeof host === 'object' || typeof host === 'function'),
    'the exact triple must yield the bound host');
  mustThrow(() => getOrganizationBudgetHost(budget, connection, PROJECT_B), 'host with the wrong project');
  mustThrow(() => getOrganizationBudgetHost(b.budget, b.connection, PROJECT), 'host with another project\'s budget');
  mustThrow(() => getOrganizationBudgetHost({}, connection, PROJECT), 'host with a non-budget object');
  // INTERPRETATION: the WeakMap binds the exact database handle, so an
  // equivalent connection to the same file is a mismatch, not a match.
  mustThrow(() => getOrganizationBudgetHost(budget, b.connection, PROJECT), 'host with a different database handle');
  mustThrow(() => getOrganizationBudgetHost(budget, h.probe, PROJECT), 'host with the probe handle');
});

test('reserveForClaim requires the exact claim inside the caller-owned transaction', t => {
  const h = harness(t);
  const { budget, connection } = h.makeBudget();
  const claim = h.newClaim({ manager: OWNER, worker: WORKER_A });

  connection.exec('BEGIN IMMEDIATE');
  h.insertClaimRow(connection, claim);
  const reserved = budget.reserveForClaim(h.refOf(claim));
  // read() reuses the caller's open transaction: the hold is already visible
  // before COMMIT, so there is no separate autocommit seam.
  assertRead(budget, { outstandingEstimateUnits: 5, unsettledCount: 1, recordedActualUnits: 0 });
  connection.exec('COMMIT');
  assert.ok(reserved, 'a successful reservation returns a record');
  assertRead(budget, { outstandingEstimateUnits: 5, recordedActualUnits: 0, unsettledCount: 1, availableUnits: 5, overLimit: false });
  assert.equal(verified(budget, connection, h.refOf(claim)), true,
    'verifyReservation must confirm inside a caller-owned transaction');

  // Exact replay inside a fresh transaction returns the existing reservation
  // and counts nothing new.
  const replay = h.unchanged(() => h.attemptReserve(budget, connection, h.refOf(claim)));
  assert.ok(replay.ok, 'an exact replay must return the existing reservation');
  // INTERPRETATION: "returns existing on exact replay" is the same record.
  assert.deepEqual(replay.result, reserved);
  assertRead(budget, { outstandingEstimateUnits: 5, unsettledCount: 1 });

  // Rollback with the claim: a rolled back reservation never existed.
  const claim2 = h.newClaim({ worker: WORKER_B });
  connection.exec('BEGIN IMMEDIATE');
  h.insertClaimRow(connection, claim2);
  budget.reserveForClaim(h.refOf(claim2));
  connection.exec('ROLLBACK');
  assertRead(budget, { outstandingEstimateUnits: 5, unsettledCount: 1 });
  assert.ok(notVerified(budget, connection, h.refOf(claim2)), 'a rolled back reservation must not verify');
  assert.equal(h.count('crew_org_queue_claims'), 1,
    'the rolled back claim insert disappeared together with the reservation');

  // Authority battery: every closed ref field must match the persisted claim
  // exactly, with no pricing or other extras accepted.
  const base = h.refOf(claim);
  const battery = [
    ['wrong projectID', { ...base, projectID: PROJECT_B }],
    ['wrong goalID', { ...base, goalID: newGoalID() }],
    ['wrong jobID', { ...base, jobID: newJobID() }],
    ['wrong manager', { ...base, manager: OTHER_MANAGER }],
    ['wrong worker', { ...base, worker: WORKER_C }],
    ['wrong runKey', { ...base, runKey: newRunKey() }],
    ['unknown claim', { projectID: PROJECT, goalID: newGoalID(), jobID: newJobID(), manager: OWNER, worker: WORKER_A, runKey: newRunKey() }],
    ['extra pricing field', { ...base, price: 1 }],
    ['non-string field', { ...base, runKey: 123 }],
    ['missing field', { projectID: PROJECT, goalID: newGoalID(), jobID: newJobID(), manager: OWNER, worker: WORKER_A }],
  ];
  const before = h.digest();
  for (const [label, ref] of battery) {
    const attempt = h.attemptReserve(budget, connection, ref);
    assert.ok(!attempt.ok, `${label}: reserveForClaim must refuse`);
    assert.ok(notVerified(budget, connection, ref), `${label}: verifyReservation must not return true`);
  }
  assert.equal(h.digest(), before, 'refused reservations must write nothing');
  assertRead(budget, { outstandingEstimateUnits: 5, unsettledCount: 1 });

  // A claim of another project cannot be reserved through this project's
  // budget even when the ref matches that claim exactly.
  const foreign = h.seedClaim({ projectID: PROJECT_B, manager: OTHER_MANAGER });
  assert.ok(!h.attemptReserve(budget, connection, h.refOf(foreign)).ok,
    'a project-b claim must not be reserved by the project-a budget');
  // A persisted claim without any reservation does not verify.
  const unreserved = h.seedClaim({ projectID: PROJECT });
  assert.ok(notVerified(budget, connection, h.refOf(unreserved)),
    'a claim with no reservation must not verify');
});

test('reservations obey exact integer admission arithmetic and a refusal rolls back with its claim', t => {
  const h = harness(t, { limitUnits: 15, estimateUnits: 5 });
  const { budget, connection } = h.makeBudget();

  // Exactly filling the limit is allowed: the boundary sum == limit.
  const claims = [];
  for (const worker of [WORKER_A, WORKER_B, WORKER_C]) {
    const r = h.queueStyleClaim(budget, connection, { worker });
    assert.ok(r.ok, `a reservation within the limit must succeed (${worker})`);
    claims.push(r.claim);
  }
  assertRead(budget, { outstandingEstimateUnits: 15, recordedActualUnits: 0, unsettledCount: 3, availableUnits: 0, overLimit: false });

  // A fourth refuses: 0 + 15 + 5 > 15, and the claim rolls back with it.
  const refused = h.queueStyleClaim(budget, connection);
  assert.ok(!refused.ok, 'a reservation over the limit must refuse');
  assert.equal(h.count('crew_org_queue_claims'), 3, 'the refused claim rolled back with the reservation');
  assertRead(budget, { outstandingEstimateUnits: 15, unsettledCount: 3 });

  // Known actuals enter the admission arithmetic exactly.
  h.admit(claims[0]);
  const receipt = h.settleUsage(budget, claims[0], { actualUnits: 3 });
  assert.ok(receipt, 'a successful settlement returns its receipt');
  assertRead(budget, { outstandingEstimateUnits: 10, recordedActualUnits: 3, unsettledCount: 2, availableUnits: 2, overLimit: false });

  // 3 + 10 + 5 > 15: still refused after a settlement.
  assert.ok(!h.queueStyleClaim(budget, connection).ok,
    'a reservation that does not fit actual plus outstanding must refuse');

  // Settling at exactly the estimate keeps the arithmetic exact.
  h.admit(claims[1]);
  h.settleUsage(budget, claims[1], { actualUnits: 5 });
  assertRead(budget, { outstandingEstimateUnits: 5, recordedActualUnits: 8, unsettledCount: 1, availableUnits: 2 });

  // An explicit zero settlement clears the last unknown and frees exactly.
  h.admit(claims[2]);
  h.settleUsage(budget, claims[2], { actualUnits: 0 });
  assertRead(budget, { outstandingEstimateUnits: 0, recordedActualUnits: 8, unsettledCount: 0, availableUnits: 7 });
  const ok = h.queueStyleClaim(budget, connection);
  assert.ok(ok.ok, '8 + 0 + 5 <= 15: an afforded reservation succeeds');
  assertRead(budget, { outstandingEstimateUnits: 5, unsettledCount: 1 });
});

test('the last units go to exactly one of two real cross-connection contenders', t => {
  const h = harness(t, { limitUnits: 10, estimateUnits: 5 });
  const a = h.makeBudget();
  const b = h.makeBudget(); // second real connection, opened before A holds the write lock
  const seed = h.queueStyleClaim(a.budget, a.connection, { worker: WORKER_A });
  assert.ok(seed.ok);
  assertRead(a.budget, { outstandingEstimateUnits: 5, availableUnits: 5 });

  // Contender A opens its reservation transaction and holds it uncommitted.
  const claimA = h.newClaim({ worker: WORKER_B });
  a.connection.exec('BEGIN IMMEDIATE');
  h.insertClaimRow(a.connection, claimA);
  assert.ok(a.budget.reserveForClaim(h.refOf(claimA)));

  // Contender B, on the second real connection with no busy timeout, cannot
  // begin a write transaction that skips past A's uncommitted reservation:
  // SQLite itself serializes the two documented caller transactions. This is
  // the serialization the last-units invariant depends on.
  b.connection.exec('PRAGMA busy_timeout = 0');
  let busy = null;
  try { b.connection.exec('BEGIN IMMEDIATE'); } catch (error) { busy = error; }
  assert.ok(busy !== null, 'the second write transaction must be serialized behind the first');
  assert.match(String(busy?.message ?? busy), /lock|busy/i);

  a.connection.exec('COMMIT');

  // Both connections now agree on the durable state.
  assertRead(a.budget, { outstandingEstimateUnits: 10, unsettledCount: 2, availableUnits: 0 });
  assertRead(b.budget, { outstandingEstimateUnits: 10, unsettledCount: 2, availableUnits: 0 });

  // Contender B retries: 0 + 10 + 5 > 10, so its claim and reservation are
  // refused together and it writes nothing.
  const claimB = h.newClaim({ worker: WORKER_C });
  b.connection.exec('BEGIN IMMEDIATE');
  h.insertClaimRow(b.connection, claimB);
  let refused = null;
  try { b.budget.reserveForClaim(h.refOf(claimB)); } catch (error) { refused = error; }
  assert.ok(refused, 'the second contender for the last units must be refused');
  b.connection.exec('ROLLBACK');
  assert.equal(h.count('crew_org_queue_claims'), 2, 'the refused claim rolled back');
  assertRead(a.budget, { outstandingEstimateUnits: 10, unsettledCount: 2, availableUnits: 0 });
  assert.equal(verified(a.budget, a.connection, h.refOf(claimA)), true);
  assert.ok(notVerified(a.budget, a.connection, h.refOf(claimB)));
});

test('recordUsage settles only from the exact current admitted assignment identity', t => {
  const h = harness(t);
  const { budget, connection } = h.makeBudget();
  const { claim } = h.queueStyleClaim(budget, connection);
  assert.ok(claim);

  // Unattributable: the trusted lookup has nothing current and admitted.
  h.unchanged(() => {
    mustThrow(() => h.settleUsage(budget, claim, { actualUnits: 3 }), 'settlement without a current admitted assignment');
  });
  assertRead(budget, { unsettledCount: 1, recordedActualUnits: 0, outstandingEstimateUnits: 5 });

  // A pending admission is not an admitted assignment.
  h.admit(claim, { admissionState: 'pending' });
  h.unchanged(() => {
    mustThrow(() => h.settleUsage(budget, claim, { actualUnits: 3 }), 'settlement while the admission is pending');
  });
  assertRead(budget, { unsettledCount: 1, recordedActualUnits: 0 });

  // INTERPRETATION: a superseded attempt is no longer the current admitted
  // identity, so its IDs cannot settle new usage.
  h.admit(claim, { currentAttemptID: newAttemptID() });
  h.unchanged(() => {
    mustThrow(() => h.settleUsage(budget, claim, { actualUnits: 3 }), 'settlement on a superseded attempt');
  });
  assertRead(budget, { unsettledCount: 1, recordedActualUnits: 0 });

  // The settlement input must carry the exact current admitted IDs.
  h.admit(claim);
  h.unchanged(() => {
    mustThrow(() => h.settleUsage(budget, claim, { actualUnits: 3, assignmentID: newAssignmentID() }), 'settlement with a wrong assignment ID');
    mustThrow(() => h.settleUsage(budget, claim, { actualUnits: 3, attemptID: newAttemptID() }), 'settlement with a wrong attempt ID');
  });
  assertRead(budget, { unsettledCount: 1, recordedActualUnits: 0 });

  // Provenance: the trusted lookup is consulted with the exact claim tuple.
  h.lookupCalls.length = 0;
  const receipt = h.settleUsage(budget, claim, { actualUnits: 3 });
  assert.ok(receipt, 'a successful settlement returns its receipt');
  assert.ok(h.lookupCalls.length >= 1, 'the settlement must consult the trusted lookup');
  assert.deepEqual(h.lookupCalls[h.lookupCalls.length - 1],
    { manager: claim.manager, worker: claim.worker, key: claim.runKey },
    'the lookup must be keyed by the exact claim manager, worker and run key');

  // Unknown run keys and another project's claims never settle here.
  h.unchanged(() => {
    mustThrow(() => budget.recordUsage({
      runKey: newRunKey(), assignmentID: claim.assignmentID, attemptID: claim.attemptID,
      sourceID: newSourceID(), actualUnits: 1,
    }), 'settlement for an unknown run key');
  });
  const foreign = h.seedClaim({ projectID: PROJECT_B, manager: OTHER_MANAGER });
  h.admit(foreign);
  h.unchanged(() => {
    mustThrow(() => h.settleUsage(budget, foreign, { actualUnits: 1 }), 'settlement for another project\'s claim through this budget');
  });

  assertRead(budget, { recordedActualUnits: 3, unsettledCount: 0, outstandingEstimateUnits: 0, availableUnits: 7 });
  assert.ok(notVerified(budget, connection, h.refOf(claim)), 'a settled reservation no longer verifies');
});

test('recordUsage rejects malformed input without writing', t => {
  const h = harness(t);
  const { budget, connection } = h.makeBudget();
  const { claim } = h.queueStyleClaim(budget, connection);
  h.admit(claim);
  const good = {
    runKey: claim.runKey, assignmentID: claim.assignmentID,
    attemptID: claim.attemptID, sourceID: newSourceID(), actualUnits: 3,
  };
  const cases = [
    ['missing runKey', { ...good, runKey: undefined }],
    ['non-string runKey', { ...good, runKey: 42 }],
    ['missing assignmentID', { ...good, assignmentID: undefined }],
    ['missing attemptID', { ...good, attemptID: undefined }],
    ['missing sourceID', { ...good, sourceID: undefined }],
    ['empty sourceID', { ...good, sourceID: '' }],
    ['extra currency property', { ...good, currency: 'USD' }],
    ['negative actualUnits', { ...good, actualUnits: -1 }],
    ['fractional actualUnits', { ...good, actualUnits: 1.5 }],
    ['non-integer actualUnits', { ...good, actualUnits: '3' }],
    ['missing actualUnits', { ...good, actualUnits: undefined }],
    ['null actualUnits', { ...good, actualUnits: null }],
    ['actualUnits above the trusted bound', { ...good, actualUnits: 1_000_000_001 }],
  ];
  for (const [label, input] of cases) {
    h.unchanged(() => mustThrow(() => budget.recordUsage(input), `recordUsage (${label})`));
  }
  assertRead(budget, { unsettledCount: 1, recordedActualUnits: 0, outstandingEstimateUnits: 5 });
  // The well-formed receipt still settles after every refusal.
  assert.ok(h.settleUsage(budget, claim, { actualUnits: 3, sourceID: good.sourceID }));
  assertRead(budget, { recordedActualUnits: 3, unsettledCount: 0 });
});

test('settlement is exactly-once: replays return the original, conflicts refuse', t => {
  const h = harness(t);
  const { budget, connection } = h.makeBudget();
  const first = h.queueStyleClaim(budget, connection, { worker: WORKER_A });
  const second = h.queueStyleClaim(budget, connection, { worker: WORKER_B });
  assert.ok(first.ok && second.ok);
  h.admit(first.claim);
  h.admit(second.claim);
  const source = newSourceID();

  const receipt = h.settleUsage(budget, first.claim, { actualUnits: 3, sourceID: source });
  assert.ok(receipt);
  assertRead(budget, { recordedActualUnits: 3, unsettledCount: 1, outstandingEstimateUnits: 5 });

  // Exact full receipt replay: the original is returned and nothing writes.
  const replay = h.unchanged(() => h.settleUsage(budget, first.claim, { actualUnits: 3, sourceID: source }));
  // INTERPRETATION: "replay same full receipt returns original" is the same
  // record.
  assert.deepEqual(replay, receipt);

  // The same trusted source with a different payload conflicts.
  h.unchanged(() => {
    mustThrow(() => h.settleUsage(budget, first.claim, { actualUnits: 4, sourceID: source }),
      'the same source ID with a different payload');
  });

  // A different source cannot settle the same reservation twice.
  h.unchanged(() => {
    mustThrow(() => h.settleUsage(budget, first.claim, { actualUnits: 3, sourceID: newSourceID() }),
      'a second settlement for the same reservation');
  });

  // A trusted source ID is unique per project: reusing it for another
  // reservation refuses.
  h.unchanged(() => {
    mustThrow(() => h.settleUsage(budget, second.claim, { actualUnits: 1, sourceID: source }),
      'source ID reuse across reservations');
  });

  assertRead(budget, { recordedActualUnits: 3, unsettledCount: 1, outstandingEstimateUnits: 5, availableUnits: 2 });
});

test('missing usage stays unknown; explicit zero clears it; overestimate books honest cost and blocks', t => {
  const h = harness(t);
  const { budget, connection } = h.makeBudget();

  const a = h.queueStyleClaim(budget, connection, { worker: WORKER_A });
  assert.ok(a.ok);
  h.admit(a.claim);
  // Zero-but-measured: an explicit zero is a valid settlement that clears the
  // unknown without recording spend.
  h.settleUsage(budget, a.claim, { actualUnits: 0 });
  assertRead(budget, { outstandingEstimateUnits: 0, recordedActualUnits: 0, unsettledCount: 0, availableUnits: 10, overLimit: false });

  // Two outstanding reservations with no settlement at all stay explicit
  // unknowns carried by their estimates.
  const b = h.queueStyleClaim(budget, connection, { worker: WORKER_B });
  const c = h.queueStyleClaim(budget, connection, { worker: WORKER_C });
  assert.ok(b.ok && c.ok);
  assertRead(budget, { outstandingEstimateUnits: 10, recordedActualUnits: 0, unsettledCount: 2, availableUnits: 0, overLimit: false });

  // Overestimate: the actual above the estimate is booked honestly, never
  // falsified, and the project lands over its configured admission budget.
  h.admit(b.claim);
  h.settleUsage(budget, b.claim, { actualUnits: 8 });
  const over = assertRead(budget, { outstandingEstimateUnits: 5, recordedActualUnits: 8, unsettledCount: 1, overLimit: true });
  // INTERPRETATION: availableUnits is not falsified when the project is over
  // limit; it is at most zero.
  assert.ok(over.availableUnits <= 0, `availableUnits must not be positive while over limit, got ${over.availableUnits}`);

  // Actual over estimate blocks new reservations even though the outstanding
  // estimates alone would fit: 8 + 5 + 5 > 10.
  assert.ok(!h.queueStyleClaim(budget, connection).ok,
    'an over-estimated actual must block new reservations');

  // Settling the remaining unknown keeps the honest overrun visible.
  h.admit(c.claim);
  h.settleUsage(budget, c.claim, { actualUnits: 8 });
  assertRead(budget, { outstandingEstimateUnits: 0, recordedActualUnits: 16, unsettledCount: 0, overLimit: true });
});

test('budget holds are independent of queue slot release and scoped to the exact project', t => {
  const h = harness(t, { limitUnits: 7, estimateUnits: 5 });
  const { budget, connection } = h.makeBudget();
  const { claim } = h.queueStyleClaim(budget, connection);
  assert.ok(claim);
  assertRead(budget, { outstandingEstimateUnits: 5, unsettledCount: 1, availableUnits: 2 });

  // A proven queue release for this job is slot bookkeeping only: the budget
  // hold must not read or trust it (reconcile may release the queue slot
  // before trusted cost becomes available, but never the reservation).
  h.releaseQueueSlot(claim);
  assert.equal(verified(budget, connection, h.refOf(claim)), true,
    'a queue slot release must not change the budget hold');
  assertRead(budget, { outstandingEstimateUnits: 5, unsettledCount: 1, availableUnits: 2 });
  assert.ok(!h.queueStyleClaim(budget, connection, { worker: WORKER_B }).ok,
    'the released job\'s reservation still counts against the limit: 0 + 5 + 5 > 7');

  // Projection is read-only.
  h.unchanged(() => assertRead(budget, { outstandingEstimateUnits: 5 }));

  // Project scoping: another project's reservations never count here.
  const bEntry = h.makeBudget({ projectID: PROJECT_B, limitUnits: 7, estimateUnits: 5 });
  const foreign = h.queueStyleClaim(bEntry.budget, bEntry.connection, { projectID: PROJECT_B, manager: OTHER_MANAGER });
  assert.ok(foreign.ok);
  assertRead(budget, { outstandingEstimateUnits: 5, unsettledCount: 1, availableUnits: 2, projectID: PROJECT });
  assertRead(bEntry.budget, { outstandingEstimateUnits: 5, unsettledCount: 1, projectID: PROJECT_B, limitUnits: 7 });
});

test('reservations, settlements and the policy survive a real restart', t => {
  const h = harness(t);
  const { budget, connection } = h.makeBudget();
  const a = h.queueStyleClaim(budget, connection, { worker: WORKER_A });
  const b = h.queueStyleClaim(budget, connection, { worker: WORKER_B });
  assert.ok(a.ok && b.ok);
  h.admit(a.claim);
  const source = newSourceID();
  const receipt = h.settleUsage(budget, a.claim, { actualUnits: 3, sourceID: source });
  assertRead(budget, { outstandingEstimateUnits: 5, recordedActualUnits: 3, unsettledCount: 1, availableUnits: 2 });

  // Close every budget connection and reopen the same database file.
  h.restart();
  assert.equal(h.hasBudget(PROJECT), true);
  const reopened = h.makeBudget({ initialize: false });
  assertRead(reopened.budget, { outstandingEstimateUnits: 5, recordedActualUnits: 3, unsettledCount: 1, availableUnits: 2, limitUnits: 10, estimateUnitsPerJob: 5 });
  assert.equal(verified(reopened.budget, reopened.connection, h.refOf(b.claim)), true,
    'a held reservation is still held after restart');
  assert.ok(notVerified(reopened.budget, reopened.connection, h.refOf(a.claim)),
    'the settled reservation stays settled after restart');

  // An exact reservation replay after restart counts nothing new.
  const replay = h.unchanged(() => h.attemptReserve(reopened.budget, reopened.connection, h.refOf(b.claim)));
  assert.ok(replay.ok);
  assertRead(reopened.budget, { outstandingEstimateUnits: 5, unsettledCount: 1 });

  // An exact settlement replay after restart returns the original receipt.
  const replayReceipt = h.unchanged(() =>
    h.settleUsage(reopened.budget, a.claim, { actualUnits: 3, sourceID: source }));
  assert.deepEqual(replayReceipt, receipt);

  // The durable policy still refuses different values, and enforcement of
  // the admission rule continues: 3 + 5 + 5 > 10.
  mustThrow(() => h.makeBudget({ initialize: false, limitUnits: 11 }), 'reopening with a different limit');
  assert.ok(!h.queueStyleClaim(reopened.budget, reopened.connection, { worker: WORKER_C }).ok,
    'a reservation over the restarted budget must refuse');
});

test('the budget catalog is append-only and drift fails closed', t => {
  const h = harness(t);
  const { budget, connection } = h.makeBudget();
  const a = h.queueStyleClaim(budget, connection, { worker: WORKER_A });
  assert.ok(a.ok);
  h.admit(a.claim);
  assert.ok(h.settleUsage(budget, a.claim, { actualUnits: 3 }));
  const b = h.queueStyleClaim(budget, connection, { worker: WORKER_B });
  assert.ok(b.ok);

  const tables = h.budgetTables();
  // INTERPRETATION: the frozen contract speaks of additive tables (plural)
  // for the policy, reservation and settlement facts; at least two are
  // expected.
  assert.ok(tables.length >= 2, `the budget must own at least two tables, got ${tables.join(', ')}`);

  // Append-only fences live in the database itself, provable by direct
  // tampering from another connection: no UPDATE, no DELETE and no
  // INSERT OR REPLACE of an existing row may pass.
  for (const table of tables) {
    const quoted = `"${table.replace(/"/g, '""')}"`;
    const rows = h.probe.prepare(`SELECT * FROM ${quoted}`).all();
    if (rows.length === 0) continue;
    const columns = Object.keys(rows[0]);
    const values = columns.map(column => rows[0][column]);
    mustThrow(() => h.probe.exec(`UPDATE ${quoted} SET "${columns[0]}"="${columns[0]}"`),
      `${table}: a direct UPDATE must be fenced`);
    mustThrow(() => h.probe.prepare(`DELETE FROM ${quoted}`).run(),
      `${table}: a direct DELETE must be fenced`);
    mustThrow(() => h.probe.prepare(
      `INSERT OR REPLACE INTO ${quoted} ("${columns.join('","')}") VALUES (${columns.map(() => '?').join(',')})`
    ).run(...values), `${table}: INSERT OR REPLACE of an existing row must be fenced`);
  }

  // Dropping or reshaping a budget table fails closed everywhere: the catalog
  // check throws, reopening refuses, and initialization refuses rather than
  // partially repairing the catalog.
  for (const tamper of ['drop', 'add-column']) {
    const h2 = harness(t);
    const entry = h2.makeBudget();
    const seeded = h2.queueStyleClaim(entry.budget, entry.connection, { worker: WORKER_A });
    assert.ok(seeded.ok);
    const target = h2.budgetTables()[0];
    const quoted = `"${target.replace(/"/g, '""')}"`;
    if (tamper === 'drop') {
      h2.probe.exec(`DROP TABLE ${quoted}`);
    } else {
      h2.probe.exec(`ALTER TABLE ${quoted} ADD COLUMN org_budget_drift_probe TEXT`);
    }
    mustThrow(() => h2.hasBudget(PROJECT), `projectHasOrganizationBudget after ${tamper} must fail closed`);
    mustThrow(() => h2.makeBudget({ initialize: false }), `reopening after ${tamper} must refuse`);
    mustThrow(() => h2.makeBudget({ initialize: true }), `re-initializing after ${tamper} must refuse rather than repair`);
    if (tamper === 'drop') {
      assert.equal(h2.probe.prepare(`SELECT COUNT(*) n FROM sqlite_master WHERE name=?`).get(target).n, 0,
        'no partial repair may recreate the dropped table');
    } else {
      const info = h2.probe.prepare(`PRAGMA main.table_info(${quoted})`).all();
      assert.ok(info.some(column => column.name === 'org_budget_drift_probe'),
        'no silent rebuild may reshape the tampered table');
    }
  }
});

test('policy boundary values are accepted and summed exactly', t => {
  {
    const h = harness(t, { limitUnits: 1_000_000_000, estimateUnits: 1_000_000_000 });
    const { budget, connection } = h.makeBudget();
    const a = h.queueStyleClaim(budget, connection);
    assert.ok(a.ok);
    const read = assertRead(budget, { outstandingEstimateUnits: 1_000_000_000, availableUnits: 0, overLimit: false });
    assert.ok(Number.isSafeInteger(read.outstandingEstimateUnits),
      'maximum-size sums must stay exact safe integers');
    assert.ok(!h.queueStyleClaim(budget, connection, { worker: WORKER_B }).ok,
      'a second maximum-size reservation must refuse');
    h.admit(a.claim);
    assert.ok(h.settleUsage(budget, a.claim, { actualUnits: 1_000_000_000 }));
    assertRead(budget, { recordedActualUnits: 1_000_000_000, overLimit: false, availableUnits: 0 });
    assert.ok(!h.queueStyleClaim(budget, connection, { worker: WORKER_C }).ok,
      '1,000,000,000 + 0 + 1,000,000,000 exceeds the limit');
  }
  {
    const h = harness(t, { limitUnits: 1, estimateUnits: 1 });
    const { budget, connection } = h.makeBudget();
    const a = h.queueStyleClaim(budget, connection);
    assert.ok(a.ok, 'a minimal one-unit reservation must succeed');
    assert.ok(!h.queueStyleClaim(budget, connection, { worker: WORKER_B }).ok,
      'a second one-unit reservation must refuse');
    h.admit(a.claim);
    assert.ok(h.settleUsage(budget, a.claim, { actualUnits: 1 }));
    assertRead(budget, { recordedActualUnits: 1, outstandingEstimateUnits: 0, availableUnits: 0, overLimit: false });
    assert.ok(!h.queueStyleClaim(budget, connection, { worker: WORKER_C }).ok,
      '1 + 0 + 1 > 1: a new reservation is not afforded');
  }
});

test('the budget module does not import the queue module (one-way dependency)', async () => {
  const source = await readFile(
    new URL('../../src/messaging/organization/budget.js', import.meta.url), 'utf8');
  for (const line of source.split('\n')) {
    if (/^\s*import\b/.test(line)) {
      assert.ok(!/queue/i.test(line), `the budget module must not import the queue module: ${line.trim()}`);
    }
  }
  assert.ok(!/import\s*\(\s*['"][^'"]*queue/i.test(source),
    'the budget module must not dynamically import the queue module');
});

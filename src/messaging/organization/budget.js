// Organization integer budget for Session Crew (checkpoint 12, core lane).
//
// This module is a source library only. It owns the persisted organization
// budget catalog for one exact trusted native project: an immutable integer
// policy (a limit and a conservative per-job estimate, both in fixed budget
// units), one immutable bound reservation per exact queue run key, and one
// immutable usage settlement per reservation. It does not register tools,
// expose setters, resolve identities, price tokens, dispatch work, or import
// the queue module. Budget units are not currency: nothing here converts a
// token count or any other observation into charged spend, and no provider
// balance, billing integration, signer or rate source exists in this slice.
//
// Dependency direction (documented schema contract):
// - This module never imports queue.js. The shared queue claims table name
//   (ORG_BUDGET_QUEUE_CLAIMS_TABLE, main.crew_org_queue_claims) is a
//   documented constant from the checkpoint 11 queue catalog. The queue owns
//   that table's DDL and rows; this module only reads exact claim rows to
//   prove that a reservation, verification or settlement matches the exact
//   durable claim. The queue imports these helpers; never the reverse.
// - The stage initializes this budget catalog before constructing the queue.
//   Construction and initialization never require the claims table; the
//   exact claim is validated at reserve, verify and settle time only, inside
//   the caller-owned transaction.
//
// Method contract (all synchronous; no async method, no await, and no lock is
// ever held across an await):
// - reserveForClaim(ref) and verifyReservation(ref) run inside the CALLER's
//   open write transaction (the queue claim reservation BEGIN IMMEDIATE and
//   the run adapter's submit commit guard). They never begin their own
//   transaction and never autocommit; a refusal propagates so the caller's
//   transaction rolls back as a whole.
// - read() is a read-only projection. It reuses an existing owned
//   transaction when one is open and otherwise opens its own DEFERRED
//   snapshot. It never writes.
// - recordUsage(input) is a trusted bootstrap method for the trusted
//   internal observation seam only. It opens its own IMMEDIATE transaction
//   and refuses to run inside another transaction. It is never an agent,
//   worker, tool or UI action, and it is deliberately NOT exposed on the
//   queue-facing host bridge.
//
// Budget semantics:
// - One immutable project policy: trusted integers 1 to 1,000,000,000, with
//   estimate <= limit. A second configuration of
//   the same project with different values is refused, never overridden.
// - One immutable bound reservation per exact run key, with the policy's
//   estimate stored at reservation time. The reservation is verified against
//   the exact main.crew_org_queue_claims row (project, goal, job, manager,
//   worker, run key) under the same transaction.
// - A new hold is refused when known recorded actual units plus outstanding
//   estimated reserves plus this job's estimate would exceed the limit.
//   Integer sums are exact: safe arithmetic only, overflow is rejected, and
//   no float is ever stored or accumulated.
// - One immutable usage settlement per reservation, with a unique trusted
//   source ID per project. A settlement requires the matching claim and the
//   exact current admitted assignment/attempt IDs from the injected
//   synchronous lookupAssignment adapter. An exact full-receipt replay
//   returns the original record without writing; a conflicting payload or a
//   reused source ID is refused.
// - An actual above its estimate is booked honestly even when it takes the
//   project over its configured limit; it then blocks future reservations.
//   Missing or historically unattributable usage is simply unavailable and
//   writes nothing: there is no estimate rewrite, no silent reset, no
//   expiry, and no automatic release of a reservation, a queue slot or an
//   unknown outcome. Releasing a queue slot or a worker report never
//   changes a budget hold.
//
// The DDL checks and immutability triggers defend against ordinary
// application writes and accidental schema drift. They are not a security
// boundary against a privileged database process that can drop or redefine
// schema.
//
// ---------------------------------------------------------------------------
// State and error decisions (annotated for independent fixture integration)
// ---------------------------------------------------------------------------
//
// Persisted facts are strictly additive and immutable (REPLACE is fenced by
// BEFORE INSERT triggers covering every unique key):
//   crew_org_budget_policy        one row per native project: the durable
//                                 integer limit and per-job estimate.
//   crew_org_budget_reservations  the one-per-run-key reservation with the
//                                 stored estimate (the held budget fact).
//   crew_org_budget_usage         the one-per-reservation settled actual
//                                 with a unique trusted source ID per
//                                 project.
//
// The projection returned by read() is derived, never stored:
//   outstandingEstimateUnits  sum of estimates over unsettled reservations.
//   recordedActualUnits       sum of settled actuals.
//   unsettledCount            number of unsettled reservations.
//   availableUnits            limit minus committed, clamped at zero.
//   overLimit                 committed (actual + outstanding) exceeds limit.
//
// Error codes (all ManagerControlError unless noted):
//   ORG_BUDGET_INVALID_INPUT        malformed input record, key or bound
//                                   (rejected, never truncated).
//   ORG_BUDGET_UNAVAILABLE          indistinguishable refusal for a missing,
//                                   foreign or unattributable target.
//   ORG_BUDGET_POLICY_CONFLICT      a second configuration of the same
//                                   project with different values refused.
//   ORG_BUDGET_LIMIT_EXCEEDED       a new hold would exceed the durable
//                                   integer limit of this project.
//   ORG_BUDGET_RESERVATION_CONFLICT an existing reservation disagrees with
//                                   the exact claim data.
//   ORG_BUDGET_SETTLEMENT_CONFLICT  a duplicate or conflicting usage receipt.
//   ORG_BUDGET_TRANSACTION_REQUIRED reserve/verify called outside the
//                                   caller-owned transaction.
//   ORG_BUDGET_TRANSACTION_OPEN     recordUsage called inside another
//                                   open transaction.
//   ORG_BUDGET_SCHEMA_INVALID       missing, partial or malformed catalog.
//   ORG_BUDGET_NOT_INITIALIZED      the catalog or the project policy row
//                                   is absent.
//   ORG_BUDGET_OVERFLOW             integer totals exceed exact arithmetic.
//   TypeError                       malformed factory or host bridge
//                                   arguments (not a control error; the
//                                   instance or host never exists).
//
// Reserved names: the three tables above, the idx_crew_org_budget* indexes
// and the crew_org_budget* trigger names.
import { types } from 'node:util';
import { ManagerControlError } from '../manager-controls.js';

const POLICY_TABLE = 'crew_org_budget_policy';
const RESERVATIONS_TABLE = 'crew_org_budget_reservations';
const USAGE_TABLE = 'crew_org_budget_usage';

const POLICY_TRIGGER_UPDATE = `${POLICY_TABLE}_immutable_update`;
const POLICY_TRIGGER_DELETE = `${POLICY_TABLE}_immutable_delete`;
const RESERVATIONS_TRIGGER_UPDATE = `${RESERVATIONS_TABLE}_immutable_update`;
const RESERVATIONS_TRIGGER_DELETE = `${RESERVATIONS_TABLE}_immutable_delete`;
const USAGE_TRIGGER_UPDATE = `${USAGE_TABLE}_immutable_update`;
const USAGE_TRIGGER_DELETE = `${USAGE_TABLE}_immutable_delete`;

export const ORG_BUDGET_TABLE_NAMES = Object.freeze([POLICY_TABLE, RESERVATIONS_TABLE, USAGE_TABLE]);

// Documented shared schema contract from the checkpoint 11 queue catalog.
// The queue owns this table and its rows; this module only reads exact rows.
const QUEUE_CLAIMS_TABLE = 'crew_org_queue_claims';
export const ORG_BUDGET_QUEUE_CLAIMS_TABLE = QUEUE_CLAIMS_TABLE;

const POLICY_TABLE_DDL = `
  CREATE TABLE main.${POLICY_TABLE} (
    project_id TEXT NOT NULL,
    limit_units INTEGER NOT NULL,
    estimate_units INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_id)
  )
`;
const EXPECTED_POLICY_TABLE_DDL = `
  CREATE TABLE ${POLICY_TABLE} (
    project_id TEXT NOT NULL,
    limit_units INTEGER NOT NULL,
    estimate_units INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_id)
  )
`;
const RESERVATIONS_TABLE_DDL = `
  CREATE TABLE main.${RESERVATIONS_TABLE} (
    run_key TEXT NOT NULL,
    project_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    manager_session TEXT NOT NULL,
    worker_session TEXT NOT NULL,
    estimate_units INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (run_key)
  )
`;
const EXPECTED_RESERVATIONS_TABLE_DDL = `
  CREATE TABLE ${RESERVATIONS_TABLE} (
    run_key TEXT NOT NULL,
    project_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    manager_session TEXT NOT NULL,
    worker_session TEXT NOT NULL,
    estimate_units INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (run_key)
  )
`;
const USAGE_TABLE_DDL = `
  CREATE TABLE main.${USAGE_TABLE} (
    run_key TEXT NOT NULL,
    project_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    assignment_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    actual_units INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (run_key),
    UNIQUE (project_id, source_id)
  )
`;
const EXPECTED_USAGE_TABLE_DDL = `
  CREATE TABLE ${USAGE_TABLE} (
    run_key TEXT NOT NULL,
    project_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    assignment_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    actual_units INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (run_key),
    UNIQUE (project_id, source_id)
  )
`;

function immutableTriggerDDL(table, name) {
  return [
    `CREATE TRIGGER main.${name}\n  BEFORE UPDATE ON main.${table}\n  BEGIN\n    SELECT RAISE(ABORT, 'crew organization budget records are immutable');\n  END`,
    `CREATE TRIGGER main.${name}\n  BEFORE DELETE ON main.${table}\n  BEGIN\n    SELECT RAISE(ABORT, 'crew organization budget records are immutable');\n  END`,
  ];
}

const EXPECTED_IMMUTABLE_TRIGGER_DDL = (table, name) => `
  CREATE TRIGGER ${name}
  BEFORE ${name.endsWith('_delete') ? 'DELETE' : 'UPDATE'} ON main.${table}
  BEGIN
    SELECT RAISE(ABORT, 'crew organization budget records are immutable');
  END
`;

// SQLite REPLACE bypasses DELETE triggers when recursive_triggers is off.
// Cover every unique key at INSERT time, not just each table's primary key.
const IMMUTABLE_INSERT_PREDICATES = Object.freeze({
  [POLICY_TABLE]: 'project_id=NEW.project_id',
  [RESERVATIONS_TABLE]: 'run_key=NEW.run_key',
  [USAGE_TABLE]: 'run_key=NEW.run_key OR (project_id=NEW.project_id AND source_id=NEW.source_id)',
});
const immutableInsertName = table => `${table}_immutable_insert`;
const immutableInsertDDL = (table, qualifier = '') => `
  CREATE TRIGGER ${qualifier}${immutableInsertName(table)}
  BEFORE INSERT ON main.${table}
  WHEN EXISTS (SELECT 1 FROM main.${table} prior WHERE ${IMMUTABLE_INSERT_PREDICATES[table]})
  BEGIN
    SELECT RAISE(ABORT, 'crew organization budget records are immutable');
  END
`;

const POLICY_IMMUTABLE_UPDATE_DDL = immutableTriggerDDL(POLICY_TABLE, POLICY_TRIGGER_UPDATE)[0];
const POLICY_IMMUTABLE_DELETE_DDL = immutableTriggerDDL(POLICY_TABLE, POLICY_TRIGGER_DELETE)[1];
const RESERVATIONS_IMMUTABLE_UPDATE_DDL = immutableTriggerDDL(RESERVATIONS_TABLE, RESERVATIONS_TRIGGER_UPDATE)[0];
const RESERVATIONS_IMMUTABLE_DELETE_DDL = immutableTriggerDDL(RESERVATIONS_TABLE, RESERVATIONS_TRIGGER_DELETE)[1];
const USAGE_IMMUTABLE_UPDATE_DDL = immutableTriggerDDL(USAGE_TABLE, USAGE_TRIGGER_UPDATE)[0];
const USAGE_IMMUTABLE_DELETE_DDL = immutableTriggerDDL(USAGE_TABLE, USAGE_TRIGGER_DELETE)[1];

const EXPECTED_POLICY_COLUMNS = Object.freeze([
  Object.freeze({ name: 'project_id', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'limit_units', type: 'INTEGER', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'estimate_units', type: 'INTEGER', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'created_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);
const EXPECTED_RESERVATIONS_COLUMNS = Object.freeze([
  Object.freeze({ name: 'run_key', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'project_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'goal_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'job_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'manager_session', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'worker_session', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'estimate_units', type: 'INTEGER', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'created_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);
const EXPECTED_USAGE_COLUMNS = Object.freeze([
  Object.freeze({ name: 'run_key', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'project_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'job_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'assignment_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'attempt_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'source_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'actual_units', type: 'INTEGER', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'created_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);

const UUID_SUFFIX = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const GOAL_ID = new RegExp(`^goal_${UUID_SUFFIX}$`);
const JOB_ID = new RegExp(`^job_${UUID_SUFFIX}$`);
const ASSIGNMENT_ID = new RegExp(`^asg_${UUID_SUFFIX}$`);
const ATTEMPT_ID = /^att_[A-Za-z0-9_-]{1,127}$/;
const SESSION_ID = /^ses_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const REF_KEYS = Object.freeze(['projectID', 'goalID', 'jobID', 'manager', 'worker', 'runKey']);
const USAGE_INPUT_KEYS = Object.freeze(['runKey', 'assignmentID', 'attemptID', 'sourceID', 'actualUnits']);

const MIN_UNITS = 1;
const MAX_UNITS = 1_000_000_000;
const MAX_KEY_CHARS = 200;

function nowMs() { return Date.now(); }

// ---- errors ----

function controlError(message, code) {
  const error = new ManagerControlError(message);
  if (code) error.code = code;
  return error;
}

function invalid(message) {
  return controlError(message, 'ORG_BUDGET_INVALID_INPUT');
}

// One indistinguishable refusal for every missing, foreign or unattributable
// target: an unknown run key, a foreign project, a missing claim or
// reservation, or usage that cannot be attributed to a currently admitted
// exact assignment. Nothing about the target's existence is revealed.
function unavailable() {
  return controlError(
    'No budget reservation matching that request is available; nothing was changed.',
    'ORG_BUDGET_UNAVAILABLE',
  );
}

function policyConflict() {
  return controlError(
    'This native project already has a persistent budget policy; different limit or estimate values were refused rather than overriding it.',
    'ORG_BUDGET_POLICY_CONFLICT',
  );
}

function limitExceeded(limitUnits) {
  return controlError(
    `This native project already commits its persistent budget limit of ${limitUnits} unit(s); no new reservation was held.`,
    'ORG_BUDGET_LIMIT_EXCEEDED',
  );
}

function reservationConflict() {
  return controlError(
    'That run key already holds an immutable budget reservation with different exact data; nothing was changed.',
    'ORG_BUDGET_RESERVATION_CONFLICT',
  );
}

function settlementConflict() {
  return controlError(
    'That usage settlement conflicts with an already recorded receipt for this project; nothing was written.',
    'ORG_BUDGET_SETTLEMENT_CONFLICT',
  );
}

function schemaError(detail) {
  return controlError(
    `Session Crew organization budget storage is missing, partial or malformed${detail ? `: ${detail}` : ''}. Explicit initialization in a trusted stage is required; no repair was attempted.`,
    'ORG_BUDGET_SCHEMA_INVALID',
  );
}

function notInitialized() {
  return controlError(
    'Session Crew organization budget storage or its project policy is not initialized in this mailbox. Initialize it explicitly in a trusted stage.',
    'ORG_BUDGET_NOT_INITIALIZED',
  );
}

function overflowError() {
  return controlError(
    'The integer budget totals for this project exceed exact safe arithmetic; no state was changed.',
    'ORG_BUDGET_OVERFLOW',
  );
}

// ---- strict input records ----

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readRecord(value, allowed, label) {
  if (types.isProxy(value)) throw invalid(`${label} must not be a Proxy object.`);
  if (!isPlainObject(value)) throw invalid(`${label} must be a plain object.`);
  const out = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'symbol') throw invalid(`${label} must not contain symbol properties.`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) throw invalid(`${label} has an unreadable property.`);
    if (descriptor.get || descriptor.set) throw invalid(`${label}.${key} must be plain data, not an accessor.`);
    if (!descriptor.enumerable) throw invalid(`${label}.${key} must be an enumerable plain data property.`);
    if (!allowed.includes(key)) throw invalid(`${label} has unsupported property "${key}"; it accepts only ${allowed.join(', ')}.`);
    out[key] = descriptor.value;
  }
  return out;
}

function assertUnicode(value, label) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw invalid(`${label} contains a lone UTF-16 surrogate.`);
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw invalid(`${label} contains a lone UTF-16 surrogate.`);
    }
  }
}

// Exact trusted tokens (run keys, source IDs) are never trimmed: they must
// byte-match the durable rows that already carry them.
function readExactToken(value, label) {
  if (typeof value !== 'string' || !value) throw invalid(`${label} must be a non-empty string.`);
  if (value.length > MAX_KEY_CHARS) throw invalid(`${label} must be at most ${MAX_KEY_CHARS} characters.`);
  if (/[\u0000-\u001f\u007f]/.test(value)) throw invalid(`${label} must not contain control characters.`);
  assertUnicode(value, label);
  return value;
}

// ---- transactions (own, synchronous work only; never an await with a lock) ----

function beginOwned(db, mode) {
  try {
    db.exec(`BEGIN ${mode}`);
    return true;
  } catch (error) {
    if (/cannot start a transaction within a transaction/i.test(String(error?.message ?? error))) {
      throw controlError(
        'Session Crew organization budget storage cannot start its own transaction inside another open transaction; no state was changed.',
        'ORG_BUDGET_TRANSACTION_OPEN',
      );
    }
    throw error;
  }
}

function rollback(db) {
  try { db.exec('ROLLBACK'); } catch { /* keep the original failure */ }
}

function transaction(db, work, mode = 'IMMEDIATE') {
  let owned = false;
  try {
    owned = beginOwned(db, mode);
    const result = work();
    db.exec('COMMIT');
    owned = false;
    return result;
  } catch (error) {
    if (owned) rollback(db);
    throw error;
  }
}

function isMissingTable(error) {
  return /no such table/i.test(String(error?.message ?? error));
}

// A read that hits a missing owned table is a broken half-installed catalog,
// never an empty answer: fail closed instead of treating it as zero.
function guardOwnedTable(error, table) {
  if (isMissingTable(error)) {
    throw schemaError(`the ${table} table is missing in this mailbox`);
  }
  throw error;
}

// ---- schema ----

function normalizeDDL(sql) {
  return String(sql ?? '').replace(/\s+/g, ' ').trim();
}

function assertColumns(db, table, expected) {
  const columns = db.prepare(`PRAGMA main.table_info(${table})`).all();
  if (!Array.isArray(columns) || columns.length !== expected.length) {
    throw schemaError(`unexpected column count on ${table}`);
  }
  for (const [index, column] of expected.entries()) {
    const actual = columns[index];
    if (actual?.name !== column.name ||
        String(actual?.type ?? '').toUpperCase() !== column.type ||
        Number(actual?.notnull) !== column.notnull ||
        Number(actual?.pk) !== column.pk ||
        actual?.dflt_value !== null) {
      throw schemaError(`column ${index + 1} on ${table} does not match`);
    }
  }
}

function assertImmutabilityTriggers(db, table, updateName, deleteName) {
  const triggers = db.prepare(
    `SELECT name, sql FROM main.sqlite_master WHERE type='trigger' AND tbl_name=? ORDER BY name`
  ).all(table);
  if (!Array.isArray(triggers) || triggers.length !== 3) {
    throw schemaError(`immutability triggers on ${table} are missing or unexpected`);
  }
  const expected = new Map([
    [updateName, EXPECTED_IMMUTABLE_TRIGGER_DDL(table, updateName)],
    [deleteName, EXPECTED_IMMUTABLE_TRIGGER_DDL(table, deleteName)],
    [immutableInsertName(table), immutableInsertDDL(table)],
  ]);
  for (const trigger of triggers) {
    const ddl = expected.get(trigger.name);
    if (!ddl || normalizeDDL(trigger.sql) !== normalizeDDL(ddl)) {
      throw schemaError(`immutability trigger DDL on ${table} does not match the owned definition`);
    }
    expected.delete(trigger.name);
  }
  if (expected.size !== 0) throw schemaError(`immutability triggers on ${table} are missing`);
}

function assertSchema(db) {
  const policyTable = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(POLICY_TABLE);
  if (!policyTable) throw notInitialized();
  if (policyTable.type !== 'table') throw schemaError('the reserved budget policy name is not a table');
  if (normalizeDDL(policyTable.sql) !== normalizeDDL(EXPECTED_POLICY_TABLE_DDL)) {
    throw schemaError('budget policy table DDL does not match the owned definition');
  }
  assertColumns(db, POLICY_TABLE, EXPECTED_POLICY_COLUMNS);
  assertImmutabilityTriggers(db, POLICY_TABLE, POLICY_TRIGGER_UPDATE, POLICY_TRIGGER_DELETE);

  const reservationsTable = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(RESERVATIONS_TABLE);
  if (!reservationsTable || reservationsTable.type !== 'table') throw schemaError('the budget reservations table is missing');
  if (normalizeDDL(reservationsTable.sql) !== normalizeDDL(EXPECTED_RESERVATIONS_TABLE_DDL)) {
    throw schemaError('budget reservations table DDL does not match the owned definition');
  }
  assertColumns(db, RESERVATIONS_TABLE, EXPECTED_RESERVATIONS_COLUMNS);
  assertImmutabilityTriggers(db, RESERVATIONS_TABLE, RESERVATIONS_TRIGGER_UPDATE, RESERVATIONS_TRIGGER_DELETE);

  const usageTable = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(USAGE_TABLE);
  if (!usageTable || usageTable.type !== 'table') throw schemaError('the budget usage table is missing');
  if (normalizeDDL(usageTable.sql) !== normalizeDDL(EXPECTED_USAGE_TABLE_DDL)) {
    throw schemaError('budget usage table DDL does not match the owned definition');
  }
  assertColumns(db, USAGE_TABLE, EXPECTED_USAGE_COLUMNS);
  assertImmutabilityTriggers(db, USAGE_TABLE, USAGE_TRIGGER_UPDATE, USAGE_TRIGGER_DELETE);
}

// All-or-none catalog creation plus the per-project policy seed, in one owned
// transaction. A second configuration of the same project with different
// values refuses rather than overriding the durable row. No partial repair.
function initializeSchema(db, projectID, limitUnits, estimateUnits) {
  let owned = false;
  try {
    owned = beginOwned(db, 'IMMEDIATE');
    const reserved = db.prepare(
      "SELECT name FROM main.sqlite_schema WHERE lower(name) GLOB 'crew_org_budget*' OR lower(name) GLOB 'idx_crew_org_budget*' LIMIT 1"
    ).get();
    if (!reserved) {
      db.exec(POLICY_TABLE_DDL);
      db.exec(POLICY_IMMUTABLE_UPDATE_DDL);
      db.exec(POLICY_IMMUTABLE_DELETE_DDL);
      db.exec(RESERVATIONS_TABLE_DDL);
      db.exec(RESERVATIONS_IMMUTABLE_UPDATE_DDL);
      db.exec(RESERVATIONS_IMMUTABLE_DELETE_DDL);
      db.exec(USAGE_TABLE_DDL);
      db.exec(USAGE_IMMUTABLE_UPDATE_DDL);
      db.exec(USAGE_IMMUTABLE_DELETE_DDL);
      for (const table of ORG_BUDGET_TABLE_NAMES) db.exec(immutableInsertDDL(table, 'main.'));
      db.exec(`CREATE INDEX main.idx_crew_org_budget_reservations_project ON ${RESERVATIONS_TABLE}(project_id)`);
      db.exec(`CREATE INDEX main.idx_crew_org_budget_usage_project ON ${USAGE_TABLE}(project_id)`);
    } else if (!db.prepare('SELECT 1 FROM main.sqlite_schema WHERE name=? AND type=?').get(POLICY_TABLE, 'table')) {
      throw schemaError('the existing budget catalog is partial or a reserved name is occupied');
    }
    assertSchema(db);
    const policy = rawPolicyRow(db, projectID);
    if (!policy) {
      db.prepare(
        `INSERT INTO main.${POLICY_TABLE} (project_id, limit_units, estimate_units, created_at) VALUES (?,?,?,?)`
      ).run(projectID, limitUnits, estimateUnits, nowMs());
    } else {
      const stored = validatedPolicy(policy);
      if (stored.limit_units !== limitUnits || stored.estimate_units !== estimateUnits) throw policyConflict();
    }
    db.exec('COMMIT');
    owned = false;
  } catch (error) {
    if (owned) rollback(db);
    throw error;
  }
}

// ---- exact integer arithmetic ----

function exactInteger(value, label) {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw overflowError(label);
  return number;
}

function safeAdd(a, b) {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) throw overflowError();
  return sum;
}

// ---- scoped row helpers ----

function rawPolicyRow(db, projectID) {
  try {
    return db.prepare(`SELECT * FROM main.${POLICY_TABLE} WHERE project_id=?`).get(projectID) ?? null;
  } catch (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
}

function validatedPolicy(row) {
  const limitUnits = exactInteger(row.limit_units);
  const estimateUnits = exactInteger(row.estimate_units);
  if (limitUnits < MIN_UNITS || limitUnits > MAX_UNITS ||
      estimateUnits < MIN_UNITS || estimateUnits > MAX_UNITS || estimateUnits > limitUnits) {
    throw schemaError('the persistent budget policy does not hold trusted integers');
  }
  return { project_id: row.project_id, limit_units: limitUnits, estimate_units: estimateUnits, created_at: row.created_at };
}

function policyRow(db, projectID) {
  const row = rawPolicyRow(db, projectID);
  if (!row) throw notInitialized();
  return validatedPolicy(row);
}

function reservationRow(db, runKey) {
  try {
    return db.prepare(`SELECT * FROM main.${RESERVATIONS_TABLE} WHERE run_key=?`).get(runKey) ?? null;
  } catch (error) {
    throw guardOwnedTable(error, RESERVATIONS_TABLE);
  }
}

function usageRow(db, runKey) {
  try {
    return db.prepare(`SELECT * FROM main.${USAGE_TABLE} WHERE run_key=?`).get(runKey) ?? null;
  } catch (error) {
    throw guardOwnedTable(error, USAGE_TABLE);
  }
}

function usageRowBySource(db, projectID, sourceID) {
  try {
    return db.prepare(`SELECT * FROM main.${USAGE_TABLE} WHERE project_id=? AND source_id=? LIMIT 1`).get(projectID, sourceID) ?? null;
  } catch (error) {
    throw guardOwnedTable(error, USAGE_TABLE);
  }
}

// Exact durable queue claim proof, by the reserved run-owned key. The queue
// owns this table; a missing table at reserve/verify/settle time is a broken
// half-installed catalog and fails closed.
function claimRowByRunKey(db, runKey) {
  try {
    return db.prepare(`SELECT * FROM main.${QUEUE_CLAIMS_TABLE} WHERE run_key=?`).get(runKey) ?? null;
  } catch (error) {
    if (isMissingTable(error)) {
      throw schemaError(`the shared ${QUEUE_CLAIMS_TABLE} table is missing; the organization queue catalog must exist before budget reservation`);
    }
    throw error;
  }
}

function claimMatchesRef(claim, ref, projectID) {
  return claim.project_id === projectID && claim.project_id === ref.projectID &&
    claim.goal_id === ref.goalID && claim.job_id === ref.jobID &&
    claim.manager_session === ref.manager && claim.worker_session === ref.worker;
}

function claimMatchesReservation(claim, reservation) {
  return claim.project_id === reservation.project_id && claim.goal_id === reservation.goal_id &&
    claim.job_id === reservation.job_id && claim.manager_session === reservation.manager_session &&
    claim.worker_session === reservation.worker_session;
}

// Conservative read-only integer totals for one project. Outstanding is the
// sum of estimates over reservations with no settlement yet; recorded actual
// is the sum of settled actuals. Both are exact safe integers or fail closed.
function projectTotals(db, projectID) {
  try {
    const outstanding = exactInteger(db.prepare(
      `SELECT COALESCE(SUM(r.estimate_units), 0) AS total FROM main.${RESERVATIONS_TABLE} r
        WHERE r.project_id=? AND NOT EXISTS (SELECT 1 FROM main.${USAGE_TABLE} u WHERE u.run_key=r.run_key)`
    ).get(projectID).total);
    const unsettledCount = exactInteger(db.prepare(
      `SELECT COUNT(*) AS total FROM main.${RESERVATIONS_TABLE} r
        WHERE r.project_id=? AND NOT EXISTS (SELECT 1 FROM main.${USAGE_TABLE} u WHERE u.run_key=r.run_key)`
    ).get(projectID).total);
    const recordedActual = exactInteger(db.prepare(
      `SELECT COALESCE(SUM(u.actual_units), 0) AS total FROM main.${USAGE_TABLE} u WHERE u.project_id=?`
    ).get(projectID).total);
    return { outstandingEstimateUnits: outstanding, unsettledCount, recordedActualUnits: recordedActual };
  } catch (error) {
    throw guardOwnedTable(error, 'budget totals');
  }
}

// ---- input readers ----

function readRefRecord(value) {
  const record = readRecord(value, REF_KEYS, 'budget claim ref');
  if (typeof record.projectID !== 'string' || !PROJECT_ID.test(record.projectID)) {
    throw invalid('"projectID" must be the exact trusted native project ID.');
  }
  if (typeof record.goalID !== 'string' || !GOAL_ID.test(record.goalID)) {
    throw invalid('"goalID" must be the exact goal ID beginning with goal_.');
  }
  if (typeof record.jobID !== 'string' || !JOB_ID.test(record.jobID)) {
    throw invalid('"jobID" must be the exact queue job ID beginning with job_.');
  }
  if (typeof record.manager !== 'string' || record.manager.length > 128 || !SESSION_ID.test(record.manager)) {
    throw invalid('"manager" must be an exact full session ID beginning with ses_.');
  }
  if (typeof record.worker !== 'string' || record.worker.length > 128 || !SESSION_ID.test(record.worker)) {
    throw invalid('"worker" must be an exact full session ID beginning with ses_.');
  }
  const runKey = readExactToken(record.runKey, '"runKey"');
  return {
    projectID: record.projectID,
    goalID: record.goalID,
    jobID: record.jobID,
    manager: record.manager,
    worker: record.worker,
    runKey,
  };
}

// ---- projections (metadata only; no peer bodies, no per-row peer data) ----

function reservationProjection(row) {
  return Object.freeze({
    runKey: row.run_key,
    goalID: row.goal_id,
    jobID: row.job_id,
    manager: row.manager_session,
    worker: row.worker_session,
    estimateUnits: exactInteger(row.estimate_units),
  });
}

function usageProjection(row) {
  return Object.freeze({
    runKey: row.run_key,
    jobID: row.job_id,
    assignmentID: row.assignment_id,
    attemptID: row.attempt_id,
    sourceID: row.source_id,
    actualUnits: exactInteger(row.actual_units),
  });
}

// ---- factory and trusted host bridge ----

// The host bridge is for the trusted queue integration only. It is never a
// tool action and its binding is the exact returned object plus the exact
// database handle and native project, never tool input.
const budgetHosts = new WeakMap();

export function getOrganizationBudgetHost(budget, db, projectID) {
  const binding = budgetHosts.get(budget);
  if (!binding) {
    throw new TypeError('Organization budget integration requires the exact budget instance created by createOrganizationBudget.');
  }
  if (binding.db !== db) {
    throw new TypeError('The organization budget instance is bound to a different SQLite database handle.');
  }
  if (binding.projectID !== projectID) {
    throw new TypeError('The organization budget instance is bound to a different native project.');
  }
  // Deliberately without recordUsage: usage settlement is a trusted bootstrap
  // observation only and is never handed to the queue bridge.
  return Object.freeze({
    projectID: binding.projectID,
    reserveForClaim: binding.instance.reserveForClaim,
    verifyReservation: binding.instance.verifyReservation,
    read: binding.instance.read,
  });
}

// Read-only catalog presence check for one trusted native project. False iff
// there is no budget catalog at all, or a complete valid catalog holds no
// policy for this project. A partial or malformed reserved catalog fails
// closed. This function never writes.
export function projectHasOrganizationBudget(db, projectID) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('projectHasOrganizationBudget requires a SQLite database handle.');
  }
  if (typeof projectID !== 'string' || !PROJECT_ID.test(projectID)) {
    throw new TypeError('projectHasOrganizationBudget requires a trusted canonicalized projectID.');
  }
  const reserved = db.prepare(
    "SELECT name FROM main.sqlite_schema WHERE lower(name) GLOB 'crew_org_budget*' OR lower(name) GLOB 'idx_crew_org_budget*' LIMIT 1"
  ).get();
  if (!reserved) return false;
  assertSchema(db);
  return Boolean(rawPolicyRow(db, projectID));
}

function requireUnits(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_UNITS || value > MAX_UNITS) {
    throw new TypeError(`createOrganizationBudget requires a trusted ${label} integer from ${MIN_UNITS} to ${MAX_UNITS}.`);
  }
  return value;
}

export function createOrganizationBudget(options) {
  if (!isPlainObject(options)) throw new TypeError('createOrganizationBudget requires an options object.');
  const record = readRecord(
    options,
    ['db', 'projectID', 'limitUnits', 'estimateUnits', 'lookupAssignment', 'initialize'],
    'createOrganizationBudget',
  );
  const db = record.db;
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('createOrganizationBudget requires a SQLite database handle.');
  }
  if (typeof record.projectID !== 'string' || !PROJECT_ID.test(record.projectID)) {
    throw new TypeError('createOrganizationBudget requires a trusted canonicalized projectID.');
  }
  const projectID = record.projectID;
  const limitUnits = requireUnits(record.limitUnits, 'limitUnits');
  const estimateUnits = requireUnits(record.estimateUnits, 'estimateUnits');
  if (estimateUnits > limitUnits) {
    throw new TypeError('createOrganizationBudget requires estimateUnits to be at most limitUnits.');
  }
  if (typeof record.lookupAssignment !== 'function') {
    throw new TypeError('createOrganizationBudget requires the trusted synchronous usage attribution adapter lookupAssignment({manager,worker,key}).');
  }
  const lookupAssignment = record.lookupAssignment;
  let initialize = false;
  if (Object.hasOwn(record, 'initialize')) {
    if (typeof record.initialize !== 'boolean') throw new TypeError('createOrganizationBudget initialize must be a boolean.');
    initialize = record.initialize;
  }

  if (initialize) {
    initializeSchema(db, projectID, limitUnits, estimateUnits);
  } else {
    assertSchema(db);
    transaction(db, () => {
      const policy = policyRow(db, projectID);
      if (policy.limit_units !== limitUnits || policy.estimate_units !== estimateUnits) throw policyConflict();
    }, 'DEFERRED');
  }

  // ---- synchronous in-transaction reservation (caller-owned transaction) ----

  function requireCallerTransaction() {
    if (db.isTransaction !== true) {
      throw controlError(
        'The organization budget reservation must run inside the caller-owned write transaction; no separate autocommit write was attempted.',
        'ORG_BUDGET_TRANSACTION_REQUIRED',
      );
    }
  }

  // Reserves the per-job estimate for an exact durable queue claim, inside
  // the caller's BEGIN IMMEDIATE (the queue claim transaction). A refusal
  // propagates so the caller rolls the claim back as a whole. An exact
  // replay of an already reserved run key returns the stored reservation
  // without writing. The hard reservation amount is always the immutable
  // policy estimate: never the claimant's or a worker's number.
  function reserveForClaim(ref) {
    requireCallerTransaction();
    const value = readRefRecord(ref);
    if (value.projectID !== projectID) throw unavailable();
    const claim = claimRowByRunKey(db, value.runKey);
    if (!claim || !claimMatchesRef(claim, value, projectID)) throw unavailable();
    const policy = policyRow(db, projectID);
    if (policy.limit_units !== limitUnits || policy.estimate_units !== estimateUnits) throw policyConflict();
    const existing = reservationRow(db, value.runKey);
    if (existing) {
      if (existing.project_id !== projectID || existing.goal_id !== value.goalID ||
          existing.job_id !== value.jobID || existing.manager_session !== value.manager ||
          existing.worker_session !== value.worker) {
        throw reservationConflict();
      }
      return reservationProjection(existing);
    }
    const totals = projectTotals(db, projectID);
    const withEstimate = safeAdd(totals.outstandingEstimateUnits, policy.estimate_units);
    const committed = safeAdd(totals.recordedActualUnits, withEstimate);
    if (committed > policy.limit_units) throw limitExceeded(policy.limit_units);
    db.prepare(
      `INSERT INTO main.${RESERVATIONS_TABLE}
         (run_key, project_id, goal_id, job_id, manager_session, worker_session, estimate_units, created_at)
       VALUES (?,?,?,?,?,?,?,?)`
    ).run(value.runKey, projectID, value.goalID, value.jobID, value.manager, value.worker, policy.estimate_units, nowMs());
    return reservationProjection(reservationRow(db, value.runKey));
  }

  // ---- synchronous in-transaction verification (submit commit guard) ----

  // True only when the exact durable claim still matches the ref, the
  // reservation is intact and unsettled, and the stored estimate still equals
  // the immutable policy estimate. A queue slot release, a worker report or
  // any other outside fact never changes a hold. Legitimate state mismatches
  // return false; malformed input and broken catalogs throw.
  function verifyReservation(ref) {
    requireCallerTransaction();
    const value = readRefRecord(ref);
    if (value.projectID !== projectID) return false;
    const claim = claimRowByRunKey(db, value.runKey);
    if (!claim || !claimMatchesRef(claim, value, projectID)) return false;
    const policy = policyRow(db, projectID);
    const reservation = reservationRow(db, value.runKey);
    if (!reservation || reservation.project_id !== projectID ||
        reservation.goal_id !== value.goalID || reservation.job_id !== value.jobID ||
        reservation.manager_session !== value.manager || reservation.worker_session !== value.worker) {
      return false;
    }
    if (usageRow(db, value.runKey)) return false;
    if (exactInteger(reservation.estimate_units) !== policy.estimate_units) return false;
    return true;
  }

  // ---- read-only projection ----

  // Conservative integer totals only: no per-row peer data, no work text, no
  // usage bodies. Reuses an existing owned transaction when one is open and
  // otherwise reads inside its own DEFERRED snapshot. Never writes.
  function read() {
    if (db.isTransaction === true) return readSnapshot();
    return transaction(db, readSnapshot, 'DEFERRED');
  }

  function readSnapshot() {
    const policy = policyRow(db, projectID);
    if (policy.limit_units !== limitUnits || policy.estimate_units !== estimateUnits) throw policyConflict();
    const totals = projectTotals(db, projectID);
    const committed = safeAdd(totals.recordedActualUnits, totals.outstandingEstimateUnits);
    const availableUnits = Math.max(0, policy.limit_units - committed);
    const overLimit = committed > policy.limit_units;
    return Object.freeze({
      projectID,
      limitUnits: policy.limit_units,
      estimateUnitsPerJob: policy.estimate_units,
      outstandingEstimateUnits: totals.outstandingEstimateUnits,
      recordedActualUnits: totals.recordedActualUnits,
      unsettledCount: totals.unsettledCount,
      availableUnits,
      overLimit,
    });
  }

  // ---- trusted bootstrap settlement (own immediate transaction) ----

  // Records the observed actual for one reservation, exactly once. The
  // source is the trusted internal observation seam: never a claimant, a
  // worker report, a tool or a UI action. A new settlement requires the
  // matching claim and the exact currently admitted assignment/attempt IDs
  // from the injected synchronous lookup. An exact full-receipt replay
  // returns the original with no write; a conflicting payload or a reused
  // source ID is refused. Missing or unattributable usage writes nothing.
  // An actual above its estimate is booked honestly and blocks future
  // reservations; the reservation itself is never released or rewritten.
  function recordUsage(input) {
    const value = readRecord(input, USAGE_INPUT_KEYS, 'budget recordUsage');
    const runKey = readExactToken(value.runKey, '"runKey"');
    if (typeof value.assignmentID !== 'string' || !ASSIGNMENT_ID.test(value.assignmentID)) {
      throw invalid('"assignmentID" must be the exact assignment ID beginning with asg_.');
    }
    const attemptID = value.attemptID;
    if (typeof attemptID !== 'string' || !ATTEMPT_ID.test(attemptID)) {
      throw invalid('"attemptID" must be the exact attempt ID beginning with att_.');
    }
    const sourceID = readExactToken(value.sourceID, '"sourceID"');
    const actualUnits = value.actualUnits;
    if (typeof actualUnits !== 'number' || !Number.isInteger(actualUnits) || actualUnits < 0 || actualUnits > MAX_UNITS) {
      throw invalid(`"actualUnits" must be an explicit integer from 0 to ${MAX_UNITS}; missing or unattributable usage is unavailable and writes nothing.`);
    }
    return transaction(db, () => {
      const reservation = reservationRow(db, runKey);
      if (!reservation || reservation.project_id !== projectID) throw unavailable();
      const existing = usageRow(db, runKey);
      if (existing) {
        if (existing.project_id === projectID && existing.assignment_id === value.assignmentID &&
            existing.attempt_id === attemptID && existing.source_id === sourceID &&
            exactInteger(existing.actual_units) === actualUnits) {
          return usageProjection(existing);
        }
        throw settlementConflict();
      }
      // Unique trusted source ID per project: a source already booked against
      // another reservation can never be booked again here.
      if (usageRowBySource(db, projectID, sourceID)) throw settlementConflict();
      // The exact durable queue claim must still match the reservation.
      const claim = claimRowByRunKey(db, runKey);
      if (!claim || !claimMatchesReservation(claim, reservation)) throw unavailable();
      // Trusted synchronous attribution: the reserved key must currently
      // resolve to exactly this admitted assignment and current attempt.
      const admission = lookupAssignment({ manager: claim.manager_session, worker: claim.worker_session, key: claim.run_key });
      if (!admission || typeof admission !== 'object' || admission.admissionState !== 'admitted' ||
          admission.assignmentID !== value.assignmentID || admission.attemptID !== attemptID ||
          admission.currentAttemptID !== attemptID) {
        throw unavailable();
      }
      db.prepare(
        `INSERT INTO main.${USAGE_TABLE}
           (run_key, project_id, job_id, assignment_id, attempt_id, source_id, actual_units, created_at)
         VALUES (?,?,?,?,?,?,?,?)`
      ).run(runKey, projectID, reservation.job_id, value.assignmentID, attemptID, sourceID, actualUnits, nowMs());
      return usageProjection(usageRow(db, runKey));
    });
  }

  const budget = Object.freeze({ reserveForClaim, verifyReservation, read, recordUsage });
  budgetHosts.set(budget, { db, projectID, instance: budget });
  return budget;
}

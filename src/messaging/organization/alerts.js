// Organization passive alerts for Session Crew (checkpoint 13a, core lane).
//
// This module is a source library only. It derives and persists at most one
// durable scoped notice per exact current queue claim, for the exact current
// claimer in verified scope. It is strictly passive: no timer, no tick, no
// delivery, no dispatch, no worker or manager wake, no run mode, and no
// mutation of the original claim, assignment, worker or any other queue row.
// The only write this module can ever perform is one INSERT into its own
// private crew_org_queue_alerts table. There is no tool, UI or API surface
// here; the trusted stage owns any exposure.
//
// Dependency direction (documented schema contract):
// - This module never imports queue.js. The queue catalog table names
//   (main.crew_org_queue_jobs, main.crew_org_queue_claims,
//   main.crew_org_queue_releases, exported as ORG_ALERTS_QUEUE_TABLES) are a
//   documented constant from the checkpoint 11 queue catalog. The queue owns
//   those tables and their rows; this module only reads exact scoped rows.
// - The alerts catalog must be initialized AFTER the queue catalog: the
//   queue's reserved-name fence globs 'crew_org_queue*', which covers this
//   table's name, so a queue initialization after this table exists refuses
//   rather than sharing the namespace.
//
// Authority and evidence contract:
// - The acting session identity comes only from host-own-data
//   call.sessionID. It is verified through the injected trusted native
//   locality adapter allowSession(actor) asynchronously outside every
//   transaction, and again after every native observation await (the last
//   native read of the acting session governs).
// - authorizeGoal(goalID, actor) is the only synchronous trusted goal
//   authority seam. It returns 'owner' or 'delegate' or it does not; it is
//   always called inside this module's SQLite snapshots, so a pause or
//   revoke between observation and commit is caught at the commit boundary.
// - Only the exact current claimer of the job may inspect or read; the
//   claimed worker must still be an exact active worker of that manager in
//   main.workers. Both return null (never a distinct error) when
//   unauthorized, non-local, foreign or unavailable, so nothing about a
//   foreign target's existence is revealed.
// - lookupAssignment({manager, worker, key}) is a synchronous trusted
//   adapter over the existing assignment transport. It returns null or the
//   standard exact current attempt metadata only; an invalid, corrupt or
//   inconsistent fact fails closed with an error, never a silent absence.
// - inspectWorker({worker, since}) is an async trusted adapter returning
//   'idle', 'running' or 'unknown'. 'idle' is only ever reported by the
//   adapter when the native idle timestamp is at or after the relevant work
//   update and strictly later than busy (which may be absent). Anything
//   else fails closed.
//
// Evidence semantics (13a distinction):
// - A pending or absent assignment means admission is not confirmed, not
//   that a worker stalled. For admitted work, stale work metadata alone
//   does not prove stalled execution: a stall notice requires the exact
//   attempt plus a positive idle observation, otherwise progress is
//   explicitly labeled unconfirmed. No false worker stall is recorded when
//   only the transport is unknown.
// - Ignored work (no notice ever): a released queue job, and admitted
//   assignments whose status is closed, reviewed, accepted, submitted or
//   changes_requested. An explicitly running worker is not a stall.
// - Deterministic reasons, each with one fixed suggested next action:
//     admission-failed        the reserved-key admission failed; noticed
//                              immediately (no age threshold).
//     admission-unconfirmed   no assignment for the reserved key, or the
//                              admission is not admitted; noticed only
//                              after stallMs from the claim timestamp.
//     worker-idle-no-progress admitted open/picked_up/blocked work with no
//                              progress for stallMs from the exact
//                              assignment updatedAt and a qualified idle
//                              observation.
//     progress-unconfirmed    the same staleness, but the worker execution
//                              status could not be confirmed.
// - A notice is a reference to the observed problem, not a new status of
//   the original assignment: it never changes the claim, the assignment or
//   the worker, and historical notices remain readable while current status
//   changes. An old notice is not current proof; observedAt is the proof
//   boundary.
//
// INTERPRETATIONS of the frozen contract (marked for independent review):
// - Inspect rechecks current evidence. If it still supports the same reason
//   and references, return the exact immutable notice, not a second one.
//   Otherwise only read can show that historical observation.
// - Assignment-status filtering happens before the admission-failed check:
//   work the manager already moved to submitted/reviewed/accepted/
//   changes_requested/closed is no longer a current problem even if its
//   admission failed earlier.
// - A 'superseded' admission for the reserved key can never be confirmed,
//   so it is labeled admission-unconfirmed (with its known exact IDs), not
//   admission-failed.
// - If any relevant fact moves between the observation snapshot and the
//   commit transaction (including a lookup that first appears there), the
//   observation is stale: nothing is recorded and inspect returns null.
//
// Error codes (all ManagerControlError unless noted):
//   ORG_ALERTS_INVALID_INPUT     malformed input record, key or bound
//                                (rejected, never truncated).
//   ORG_ALERTS_ACTOR_INVALID     the actor is not an exact host session ID.
//   ORG_ALERTS_FACT_INVALID      an invalid, corrupt or inconsistent fact
//                                from a trusted adapter, the queue catalog
//                                or the persisted notice itself; fails
//                                closed, never a silent absence.
//   ORG_ALERTS_SCHEMA_INVALID    missing, partial or malformed catalog.
//   ORG_ALERTS_NOT_INITIALIZED   the alerts catalog is absent.
//   ORG_ALERTS_TRANSACTION_OPEN  this module cannot start its own
//                                transaction inside another open
//                                transaction.
//   TypeError                    malformed factory options (not a control
//                                error; the instance never exists).
//
// Reserved names: the crew_org_queue_alerts table and its three
// crew_org_queue_alerts_immutable_* triggers.
import { types } from 'node:util';
import { ManagerControlError } from '../manager-controls.js';

const ALERTS_TABLE = 'crew_org_queue_alerts';
const ALERTS_TRIGGER_UPDATE = `${ALERTS_TABLE}_immutable_update`;
const ALERTS_TRIGGER_DELETE = `${ALERTS_TABLE}_immutable_delete`;

export const ORG_ALERTS_TABLE_NAMES = Object.freeze([ALERTS_TABLE]);
export const ORG_ALERTS_REASONS = Object.freeze([
  'admission-failed',
  'admission-unconfirmed',
  'worker-idle-no-progress',
  'progress-unconfirmed',
]);

// Documented shared schema contract from the checkpoint 11 queue catalog.
// The queue owns these tables and their rows; this module only reads exact
// scoped rows and never writes them.
const JOBS_TABLE = 'crew_org_queue_jobs';
const CLAIMS_TABLE = 'crew_org_queue_claims';
const RELEASES_TABLE = 'crew_org_queue_releases';
export const ORG_ALERTS_QUEUE_TABLES = Object.freeze([JOBS_TABLE, CLAIMS_TABLE, RELEASES_TABLE]);

const ALERTS_TABLE_DDL = `
  CREATE TABLE main.${ALERTS_TABLE} (
    job_id TEXT NOT NULL,
    run_key TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    assignment_id TEXT,
    attempt_id TEXT,
    PRIMARY KEY (job_id),
    UNIQUE (run_key)
  )
`;
const EXPECTED_ALERTS_TABLE_DDL = `
  CREATE TABLE ${ALERTS_TABLE} (
    job_id TEXT NOT NULL,
    run_key TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    assignment_id TEXT,
    attempt_id TEXT,
    PRIMARY KEY (job_id),
    UNIQUE (run_key)
  )
`;

function immutableTriggerDDL(table, name) {
  return [
    `CREATE TRIGGER main.${name}\n  BEFORE UPDATE ON main.${table}\n  BEGIN\n    SELECT RAISE(ABORT, 'crew organization alerts records are immutable');\n  END`,
    `CREATE TRIGGER main.${name}\n  BEFORE DELETE ON main.${table}\n  BEGIN\n    SELECT RAISE(ABORT, 'crew organization alerts records are immutable');\n  END`,
  ];
}

const EXPECTED_IMMUTABLE_TRIGGER_DDL = (table, name) => `
  CREATE TRIGGER ${name}
  BEFORE ${name.endsWith('_delete') ? 'DELETE' : 'UPDATE'} ON main.${table}
  BEGIN
    SELECT RAISE(ABORT, 'crew organization alerts records are immutable');
  END
`;

// SQLite REPLACE bypasses DELETE triggers when recursive_triggers is off.
// Cover every unique key at INSERT time, not just the table's primary key.
const IMMUTABLE_INSERT_PREDICATE = 'job_id=NEW.job_id OR run_key=NEW.run_key';
const immutableInsertName = `${ALERTS_TABLE}_immutable_insert`;
const immutableInsertDDL = (qualifier = '') => `
  CREATE TRIGGER ${qualifier}${immutableInsertName}
  BEFORE INSERT ON main.${ALERTS_TABLE}
  WHEN EXISTS (SELECT 1 FROM main.${ALERTS_TABLE} prior WHERE ${IMMUTABLE_INSERT_PREDICATE})
  BEGIN
    SELECT RAISE(ABORT, 'crew organization alerts records are immutable');
  END
`;

const ALERTS_IMMUTABLE_UPDATE_DDL = immutableTriggerDDL(ALERTS_TABLE, ALERTS_TRIGGER_UPDATE)[0];
const ALERTS_IMMUTABLE_DELETE_DDL = immutableTriggerDDL(ALERTS_TABLE, ALERTS_TRIGGER_DELETE)[1];

const EXPECTED_ALERTS_COLUMNS = Object.freeze([
  Object.freeze({ name: 'job_id', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'run_key', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'goal_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'reason', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'observed_at', type: 'INTEGER', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'assignment_id', type: 'TEXT', notnull: 0, pk: 0 }),
  Object.freeze({ name: 'attempt_id', type: 'TEXT', notnull: 0, pk: 0 }),
]);

const UUID_SUFFIX = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const GOAL_ID = new RegExp(`^goal_${UUID_SUFFIX}$`);
const JOB_ID = new RegExp(`^job_${UUID_SUFFIX}$`);
const ASSIGNMENT_ID = new RegExp(`^asg_${UUID_SUFFIX}$`);
const ATTEMPT_ID = /^att_[A-Za-z0-9_-]{1,127}$/;
const SESSION_ID = /^ses_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const ALERT_INPUT_KEYS = Object.freeze(['goal_id', 'job_id']);
const LOOKUP_FACT_KEYS = Object.freeze([
  'assignmentID', 'attemptID', 'currentAttemptID', 'status', 'workState', 'admissionState', 'updatedAt',
]);

// The exact assignment status set of the existing assignment transport.
const ASSIGNMENT_STATUSES = Object.freeze([
  'open', 'picked_up', 'blocked', 'submitted', 'reviewed', 'accepted', 'changes_requested', 'closed',
]);
// Work the manager already advanced or finished is never a current problem.
const IGNORED_STATUSES = Object.freeze(['closed', 'reviewed', 'accepted', 'submitted', 'changes_requested']);
// Admitted work in these statuses can stall and be assessed.
const STALL_STATUSES = Object.freeze(['open', 'picked_up', 'blocked']);
// Admission facts the existing outbox projection can report for a run key.
const ADMISSION_STATES = Object.freeze(['pending', 'admitted', 'failed', 'superseded']);
const WORKER_OBSERVATIONS = Object.freeze(['idle', 'running', 'unknown']);

const NEXT_ACTIONS = Object.freeze({
  'admission-failed': 'Inspect the failed admission for the reserved queue key, then reconcile or escalate explicitly; the queue slot stays held.',
  'admission-unconfirmed': 'Confirm whether the reserved queue admission was applied, then reconcile or escalate explicitly; the queue slot stays held.',
  'worker-idle-no-progress': 'Review the admitted assignment with the worker, then close, review or escalate explicitly; the queue slot stays held.',
  'progress-unconfirmed': 'Confirm the worker execution status directly before acting; stale work metadata alone does not prove a stall.',
});

const MAX_DIRECTORY_CHARS = 1024;
const MAX_STALL_MS = 2_147_483_647;

// ---- errors ----

function controlError(message, code) {
  const error = new ManagerControlError(message);
  if (code) error.code = code;
  return error;
}

function invalid(message) {
  return controlError(message, 'ORG_ALERTS_INVALID_INPUT');
}

// Invalid, corrupt or inconsistent trusted facts fail closed. They are
// never converted to an absence, a null notice or a silent skip.
function factInvalid(message) {
  return controlError(
    `Session Crew organization alerts received an invalid or inconsistent fact${message ? `: ${message}` : ''}. The observation failed closed; nothing was recorded.`,
    'ORG_ALERTS_FACT_INVALID',
  );
}

function schemaError(detail) {
  return controlError(
    `Session Crew organization alerts storage is missing, partial or malformed${detail ? `: ${detail}` : ''}. Explicit initialization in a trusted stage is required; no repair was attempted.`,
    'ORG_ALERTS_SCHEMA_INVALID',
  );
}

function notInitialized() {
  return controlError(
    'Session Crew organization alerts storage is not initialized in this mailbox. Initialize it explicitly in a trusted stage.',
    'ORG_ALERTS_NOT_INITIALIZED',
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

// ---- transactions (own, synchronous work only; never an await with a lock) ----

function beginOwned(db, mode) {
  try {
    db.exec(`BEGIN ${mode}`);
    return true;
  } catch (error) {
    if (/cannot start a transaction within a transaction/i.test(String(error?.message ?? error))) {
      throw controlError(
        'Session Crew organization alerts storage cannot start its own transaction inside another open transaction; no state was changed.',
        'ORG_ALERTS_TRANSACTION_OPEN',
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

function isUniqueViolation(error) {
  return /UNIQUE|PRIMARY KEY|constraint failed/i.test(String(error?.message ?? error));
}

function isImmutableFence(error) {
  return /records are immutable/i.test(String(error?.message ?? error));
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
    [immutableInsertName, immutableInsertDDL()],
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
  const table = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(ALERTS_TABLE);
  if (!table) throw notInitialized();
  if (table.type !== 'table') throw schemaError('the reserved alerts name is not a table');
  if (normalizeDDL(table.sql) !== normalizeDDL(EXPECTED_ALERTS_TABLE_DDL)) {
    throw schemaError('alerts table DDL does not match the owned definition');
  }
  assertColumns(db, ALERTS_TABLE, EXPECTED_ALERTS_COLUMNS);
  assertImmutabilityTriggers(db, ALERTS_TABLE, ALERTS_TRIGGER_UPDATE, ALERTS_TRIGGER_DELETE);
}

// All-or-none catalog creation in one owned transaction. The queue catalog
// must already exist; this module never creates or repairs queue tables.
function initializeSchema(db) {
  let owned = false;
  try {
    owned = beginOwned(db, 'IMMEDIATE');
    const reserved = db.prepare(
      "SELECT name FROM main.sqlite_schema WHERE lower(name) GLOB 'crew_org_queue_alerts*' LIMIT 1"
    ).get();
    if (!reserved) {
      db.exec(ALERTS_TABLE_DDL);
      db.exec(ALERTS_IMMUTABLE_UPDATE_DDL);
      db.exec(ALERTS_IMMUTABLE_DELETE_DDL);
      db.exec(immutableInsertDDL('main.'));
    } else if (!db.prepare('SELECT 1 FROM main.sqlite_schema WHERE name=? AND type=?').get(ALERTS_TABLE, 'table')) {
      throw schemaError('the existing catalog is partial or a reserved name is occupied');
    }
    assertSchema(db);
    db.exec('COMMIT');
    owned = false;
  } catch (error) {
    if (owned) rollback(db);
    throw error;
  }
}

// ---- scoped row helpers ----

// The queue catalog must be present and complete for any scoped claim read.
// A missing queue table is a broken catalog, not an absence of jobs.
function requireQueueCatalog(db) {
  for (const table of ORG_ALERTS_QUEUE_TABLES) {
    const row = db.prepare(`SELECT type FROM main.sqlite_master WHERE name=?`).get(table);
    if (!row || row.type !== 'table') {
      throw schemaError(`the queue catalog table ${table} is missing`);
    }
  }
}

function releaseRow(db, jobID) {
  return db.prepare(`SELECT 1 FROM main.${RELEASES_TABLE} WHERE job_id=?`).get(jobID) ?? null;
}

function activeWorkerLedgerRow(db, workerSession, managerSession) {
  return db.prepare(
    `SELECT 1 FROM main.workers WHERE session_id=? AND manager=? AND status='active' LIMIT 1`
  ).get(workerSession, managerSession) ?? null;
}

function noticeRow(db, jobID) {
  return db.prepare(`SELECT * FROM main.${ALERTS_TABLE} WHERE job_id=?`).get(jobID) ?? null;
}

// ---- input readers ----

function readActor(actor) {
  if (typeof actor !== 'string' || actor.length > 128 || !SESSION_ID.test(actor)) {
    throw controlError(
      'The trusted actor must be the exact host-authenticated session ID from host-own-data call.sessionID.',
      'ORG_ALERTS_ACTOR_INVALID',
    );
  }
  return actor;
}

function readGoalIDValue(value, label) {
  if (typeof value !== 'string' || !GOAL_ID.test(value)) {
    throw invalid(`"${label}" must be the exact goal ID beginning with goal_.`);
  }
  return value;
}

function readJobIDValue(value, label) {
  if (typeof value !== 'string' || !JOB_ID.test(value)) {
    throw invalid(`"${label}" must be the exact queue job ID beginning with job_.`);
  }
  return value;
}

// ---- factory ----

export function createOrganizationAlerts(options) {
  if (!isPlainObject(options)) throw new TypeError('createOrganizationAlerts requires an options object.');
  const record = readRecord(
    options,
    ['db', 'scope', 'authorizeGoal', 'allowSession', 'lookupAssignment', 'inspectWorker', 'stallMs', 'now', 'initialize'],
    'createOrganizationAlerts',
  );
  const db = record.db;
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('createOrganizationAlerts requires a SQLite database handle.');
  }
  const scope = readRecord(record.scope, ['projectID', 'directory'], 'createOrganizationAlerts scope');
  if (typeof scope.projectID !== 'string' || !PROJECT_ID.test(scope.projectID)) {
    throw new TypeError('createOrganizationAlerts requires a trusted canonicalized scope.projectID.');
  }
  if (typeof scope.directory !== 'string' || !scope.directory.trim() || scope.directory.length > MAX_DIRECTORY_CHARS ||
      /[\u0000-\u001f\u007f]/.test(scope.directory)) {
    throw new TypeError('createOrganizationAlerts requires a trusted canonicalized scope.directory.');
  }
  if (typeof record.authorizeGoal !== 'function') {
    throw new TypeError('createOrganizationAlerts requires the trusted synchronous goal authorization seam authorizeGoal(goalID, actor).');
  }
  if (typeof record.allowSession !== 'function') {
    throw new TypeError('createOrganizationAlerts requires the trusted native locality adapter allowSession(sessionID).');
  }
  if (typeof record.lookupAssignment !== 'function') {
    throw new TypeError('createOrganizationAlerts requires the trusted synchronous assignment lookup adapter lookupAssignment({manager,worker,key}).');
  }
  if (typeof record.inspectWorker !== 'function') {
    throw new TypeError('createOrganizationAlerts requires the trusted native worker observation adapter inspectWorker({worker,since}).');
  }
  const stallMs = record.stallMs;
  if (typeof stallMs !== 'number' || !Number.isInteger(stallMs) || stallMs < 0 || stallMs > MAX_STALL_MS) {
    throw new TypeError(`createOrganizationAlerts requires a trusted stallMs integer from 0 to ${MAX_STALL_MS}.`);
  }
  const now = record.now === undefined ? Date.now : record.now;
  if (typeof now !== 'function') {
    throw new TypeError('createOrganizationAlerts requires now() to be a trusted clock function.');
  }
  let initialize = false;
  if (Object.hasOwn(record, 'initialize')) {
    if (typeof record.initialize !== 'boolean') throw new TypeError('createOrganizationAlerts initialize must be a boolean.');
    initialize = record.initialize;
  }
  if (!db.prepare(`SELECT 1 FROM main.sqlite_master WHERE type='table' AND name='workers'`).get()) {
    throw new TypeError('createOrganizationAlerts requires the workers table for exact manager/worker authority.');
  }

  const authorizeGoal = record.authorizeGoal;
  const allowSession = record.allowSession;
  const lookupAssignment = record.lookupAssignment;
  const inspectWorker = record.inspectWorker;
  const pinnedScope = Object.freeze({ projectID: scope.projectID, directory: scope.directory });

  // One scoped claim: the exact job in this exact location, joined with its
  // one immutable claim in the same project and goal, with the reserved run
  // key. A job in another directory of the same project is not this scope.
  function scopedClaimRow(db, goalID, jobID) {
    const row = db.prepare(
      `SELECT c.* FROM main.${JOBS_TABLE} j
        JOIN main.${CLAIMS_TABLE} c
          ON c.job_id = j.job_id AND c.goal_id = j.goal_id AND c.project_id = j.project_id
        WHERE j.job_id=? AND j.goal_id=? AND j.project_id=? AND j.directory=?`
    ).get(jobID, goalID, pinnedScope.projectID, pinnedScope.directory) ?? null;
    if (row) {
      for (const key of ['job_id', 'goal_id', 'run_key', 'manager_session', 'worker_session']) {
        if (typeof row[key] !== 'string' || !row[key]) throw factInvalid(`the queue claim row has a corrupt ${key}.`);
      }
      if (row.project_id !== pinnedScope.projectID ||
          !Number.isSafeInteger(row.created_at) || row.created_at < 0) {
        throw factInvalid('the queue claim row has a corrupt project or timestamp.');
      }
    }
    return row;
  }

  if (initialize) {
    initializeSchema(db);
  } else {
    assertSchema(db);
  }

  function currentNow() {
    const at = now();
    if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) {
      throw factInvalid('the trusted clock returned a non-integer timestamp.');
    }
    return at;
  }

  // A trusted authority implementation supplies one of these roles
  // synchronously. A Promise or other unexpected value is not authority.
  function goalAuthorized(goalID, sessionID) {
    const access = authorizeGoal(goalID, sessionID);
    return access === 'owner' || access === 'delegate';
  }

  // ---- trusted facts (validated; corrupt facts fail closed) ----

  // The standard exact current attempt metadata from the existing transport.
  // Null means no assignment exists for the reserved key: admission is not
  // confirmed, which is not a worker stall. The exact key set is enforced
  // so no submission body or other extra fact can ride along.
  function lookupFact(claim) {
    const raw = lookupAssignment({ manager: claim.manager_session, worker: claim.worker_session, key: claim.run_key });
    if (raw === null) return null;
    let value;
    try { value = readRecord(raw, LOOKUP_FACT_KEYS, 'assignment lookup'); }
    catch { throw factInvalid('the assignment lookup adapter returned an invalid data record.'); }
    if (!LOOKUP_FACT_KEYS.every(key => Object.hasOwn(value, key))) {
      throw factInvalid('the assignment lookup fact does not have the exact current attempt metadata shape.');
    }
    if (typeof value.assignmentID !== 'string' || !ASSIGNMENT_ID.test(value.assignmentID)) {
      throw factInvalid('the assignment lookup fact has a malformed assignment ID.');
    }
    if (typeof value.attemptID !== 'string' || !ATTEMPT_ID.test(value.attemptID)) {
      throw factInvalid('the assignment lookup fact has a malformed attempt ID.');
    }
    if (value.currentAttemptID !== null &&
        (typeof value.currentAttemptID !== 'string' || !ATTEMPT_ID.test(value.currentAttemptID))) {
      throw factInvalid('the assignment lookup fact has a malformed current attempt ID.');
    }
    if (!ASSIGNMENT_STATUSES.includes(value.status)) {
      throw factInvalid('the assignment lookup fact has an unknown assignment status.');
    }
    if (typeof value.workState !== 'string' || !value.workState) {
      throw factInvalid('the assignment lookup fact has a malformed work state.');
    }
    if (!ADMISSION_STATES.includes(value.admissionState)) {
      throw factInvalid('the assignment lookup fact has an unknown admission state.');
    }
    if (typeof value.updatedAt !== 'number' || !Number.isSafeInteger(value.updatedAt) || value.updatedAt < 0) {
      throw factInvalid('the assignment lookup fact has a malformed updatedAt timestamp.');
    }
    return Object.freeze({
      assignmentID: value.assignmentID,
      attemptID: value.attemptID,
      currentAttemptID: value.currentAttemptID,
      status: value.status,
      workState: value.workState,
      admissionState: value.admissionState,
      updatedAt: value.updatedAt,
    });
  }

  function factsEqual(a, b) {
    if (a === null || b === null) return a === b;
    return LOOKUP_FACT_KEYS.every(key => a[key] === b[key]);
  }

  // ---- notice derivation (pure over validated facts) ----

  // Returns null when no notice is warranted, or a candidate
  // {reason, assignmentID, attemptID, observe} where observe is set only
  // when a trusted native worker observation is required to decide.
  function deriveCandidate(claim, lookup, atMs) {
    if (lookup && IGNORED_STATUSES.includes(lookup.status)) return null;
    if (lookup && lookup.currentAttemptID !== lookup.attemptID) {
      throw factInvalid('the assignment lookup does not identify a current attempt.');
    }
    if (lookup && lookup.admissionState === 'failed') {
      // A failed admission may be noticed immediately.
      return { reason: 'admission-failed', assignmentID: lookup.assignmentID, attemptID: lookup.attemptID, observe: null };
    }
    if (!lookup || lookup.admissionState !== 'admitted') {
      // Pending, superseded or absent admission: age from the claim
      // timestamp; never a worker stall claim.
      if (atMs - claim.created_at < stallMs) return null;
      return {
        reason: 'admission-unconfirmed',
        assignmentID: lookup ? lookup.assignmentID : null,
        attemptID: lookup ? lookup.attemptID : null,
        observe: null,
      };
    }
    if (!STALL_STATUSES.includes(lookup.status)) {
      // Unreachable with the validated status set; kept defensive.
      throw factInvalid('an admitted assignment reported a status outside the assessable set.');
    }
    // Admitted stale progress: age from the exact updatedAt. Stale metadata
    // alone proves nothing about execution; the worker must be observed.
    if (atMs - lookup.updatedAt < stallMs) return null;
    return {
      reason: null,
      assignmentID: lookup.assignmentID,
      attemptID: lookup.attemptID,
      observe: { worker: claim.worker_session, since: lookup.updatedAt },
    };
  }

  // ---- notice projection (immutable replay) ----

  function noticeProjection(row) {
    return Object.freeze({
      goalID: row.goal_id,
      jobID: row.job_id,
      reason: row.reason,
      observedAt: row.observed_at,
      assignmentID: row.assignment_id ?? null,
      attemptID: row.attempt_id ?? null,
      nextAction: NEXT_ACTIONS[row.reason],
    });
  }

  // A persisted notice must match the exact claim and the owned reason set;
  // a corrupt notice fails closed rather than replaying garbage.
  function checkedNoticeProjection(row, claim) {
    if (row.run_key !== claim.run_key || row.goal_id !== claim.goal_id) {
      throw factInvalid('the persisted notice does not match the exact claim.');
    }
    if (!ORG_ALERTS_REASONS.includes(row.reason)) {
      throw factInvalid('the persisted notice has an unknown reason.');
    }
    if (!Number.isSafeInteger(row.observed_at) || row.observed_at < 0) {
      throw factInvalid('the persisted notice has a malformed observed timestamp.');
    }
    if ((row.assignment_id !== null && !ASSIGNMENT_ID.test(row.assignment_id)) ||
        (row.attempt_id !== null && !ATTEMPT_ID.test(row.attempt_id))) {
      throw factInvalid('the persisted notice has malformed assignment or attempt IDs.');
    }
    return noticeProjection(row);
  }

  // Runs inside the caller-owned IMMEDIATE transaction. The unique
  // job/run-key identity plus the insert fence make the row append-only and
  // duplicate-suppressed; a concurrent exact insert replays the stored
  // original instead of writing a second notice.
  function insertNotice(claim, reason, assignmentID, attemptID) {
    const observedAt = currentNow();
    try {
      db.prepare(
        `INSERT INTO main.${ALERTS_TABLE}
           (job_id, run_key, goal_id, reason, observed_at, assignment_id, attempt_id)
         VALUES (?,?,?,?,?,?,?)`
      ).run(claim.job_id, claim.run_key, claim.goal_id, reason, observedAt, assignmentID, attemptID);
    } catch (error) {
      if (!(isUniqueViolation(error) || isImmutableFence(error))) throw error;
      const raced = noticeRow(db, claim.job_id);
      if (raced) return checkedNoticeProjection(raced, claim);
      throw error;
    }
    const stored = noticeRow(db, claim.job_id);
    if (!stored) throw factInvalid('the persisted notice could not be read back.');
    return checkedNoticeProjection(stored, claim);
  }

  // Shared authorization snapshot for the exact current claimer. Returns
  // the claim, or null when unauthorized, foreign or unavailable. Never
  // throws for a missing or unauthorized target.
  function authorizedClaim(db2, goalID, jobID, sessionID) {
    requireQueueCatalog(db2);
    if (!goalAuthorized(goalID, sessionID)) return null;
    const claim = scopedClaimRow(db2, goalID, jobID);
    if (!claim || claim.manager_session !== sessionID) return null;
    if (!activeWorkerLedgerRow(db2, claim.worker_session, sessionID)) return null;
    return claim;
  }

  // ---- inspect: on-demand passive observation, one durable notice ----

  async function inspect(input, actor) {
    const sessionID = readActor(actor);
    const value = readRecord(input, ALERT_INPUT_KEYS, 'alerts inspect');
    const goalID = readGoalIDValue(value.goal_id, 'goal_id');
    const jobID = readJobIDValue(value.job_id, 'job_id');
    // Trusted native locality of the acting session, outside every SQL
    // snapshot. Unauthorized or non-local reads are indistinguishable from
    // unavailable ones.
    if ((await allowSession(sessionID)) !== true) return null;

    // Inspect current facts even when history exists. Only read() can return
    // the old notice unconditionally (subject to current authorization).
    const observed = transaction(db, () => {
      const claim = authorizedClaim(db, goalID, jobID, sessionID);
      if (!claim) return null;
      if (releaseRow(db, jobID)) return null;
      const lookup = lookupFact(claim);
      const candidate = deriveCandidate(claim, lookup, currentNow());
      if (!candidate) return null;
      return { claim, lookup, candidate };
    }, 'DEFERRED');
    if (!observed) return null;

    let { reason, assignmentID, attemptID } = observed.candidate;
    if (observed.candidate.observe) {
      // The only native observation this module can ever make. It is a
      // trusted read of worker execution status; it wakes nobody and
      // changes nothing.
      const observation = await inspectWorker({
        worker: observed.candidate.observe.worker,
        since: observed.candidate.observe.since,
      });
      if (!WORKER_OBSERVATIONS.includes(observation)) {
        throw factInvalid('the worker observation adapter returned an unknown result.');
      }
      // Post-await evidence recheck: the acting session's locality is the
      // last native read, taken after the target await.
      if ((await allowSession(sessionID)) !== true) return null;
      // Explicitly running is not a stall; an unconfirmable transport
      // never becomes a worker stall.
      if (observation === 'running') return null;
      reason = observation === 'idle' ? 'worker-idle-no-progress' : 'progress-unconfirmed';
    }

    // Commit phase: every authorization and assignment fact is snapshotted
    // again after the optional native observe, before the single append.
    // If any relevant fact moved, the observation is stale and nothing is
    // recorded.
    return transaction(db, () => {
      const claim = authorizedClaim(db, goalID, jobID, sessionID);
      if (!claim) return null;
      if (releaseRow(db, jobID)) return null;
      if (!factsEqual(lookupFact(claim), observed.lookup)) return null;
      const existing = noticeRow(db, jobID);
      if (existing) {
        const historical = checkedNoticeProjection(existing, claim);
        return historical.reason === reason && historical.assignmentID === assignmentID && historical.attemptID === attemptID
          ? historical : null;
      }
      return insertNotice(claim, reason, assignmentID, attemptID);
    });
  }

  // ---- read: pure persisted-notice view ----

  // Read is pure: no derivation, no native observation, no write. It may
  // show a historical notice after the work improved or the job was
  // released; an old notice is not current proof. Reading a historical
  // notice still requires the exact claimer in the same native scope, with
  // current goal authority and the claimed worker still an active owned
  // worker.
  async function read(input, actor) {
    const sessionID = readActor(actor);
    const value = readRecord(input, ALERT_INPUT_KEYS, 'alerts read');
    const goalID = readGoalIDValue(value.goal_id, 'goal_id');
    const jobID = readJobIDValue(value.job_id, 'job_id');
    if ((await allowSession(sessionID)) !== true) return null;
    return transaction(db, () => {
      const claim = authorizedClaim(db, goalID, jobID, sessionID);
      if (!claim) return null;
      const notice = noticeRow(db, jobID);
      if (!notice) return null;
      return checkedNoticeProjection(notice, claim);
    }, 'DEFERRED');
  }

  return Object.freeze({ inspect, read });
}

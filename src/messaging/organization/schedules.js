// Organization one-shot trusted schedules for Session Crew (checkpoint 13b,
// core lane).
//
// This module is a source library only. It owns the persisted organization
// schedule catalog for one exact trusted location: an immutable start record
// that pins one exact trusted enrollment, an immutable one-per-occurrence
// binding that captures the exact queue run key reserved by this schedule,
// and an immutable one-per-occurrence refusal that records a normal policy
// refusal from the ordinary queue gates. It does not register tools, expose
// setters, run timers, select jobs, write assignments, wake managers or
// workers, retry uncertain dispatches, or import the queue module. The trusted
// assembly injects the database handle, the already-canonicalized scope for
// this exact location, the existing run mode policy, the trusted synchronous
// enrollment reader, the existing synchronous assignment lookup, and the
// queue-side scheduled claim bridge.
//
// One-shot semantics (frozen in .slim/deepwork/crew-organization.md, 13b):
// - The enrollment is exact, flat and canonical:
//   {occurrenceID,projectID,directory,goalID,jobID,manager,worker,dueAt}, with
//   occurrenceID "sched_" + lowercase UUID v4 and dueAt a positive safe
//   integer. A null enrollment means no schedule; anything malformed fails
//   closed before any action, and an enrollment for another scope fails
//   closed the same way.
// - tick() is inert (no writes, no dispatch) while there is no enrollment,
//   the due time is in the future, or the run mode is paused. Otherwise it
//   takes the epoch from the existing run mode and writes exactly one
//   immutable start record BEFORE any queue await. Only the invocation that
//   durably inserted the start ever calls the scheduled claim bridge, exactly
//   once; every later tick only re-derives state from the durable rows. A
//   start without a binding stays "attention" forever and is never retried by
//   this module: durable no-replay on uncertainty.
// - The start record pins the exact enrollment by hash. An occurrence ID
//   that was already used with different enrollment data fails closed
//   (ORG_SCHEDULE_ENROLLMENT_CHANGED) on every surface, including read().
// - claimScheduled({goal_id,job_id,worker}, manager, {epoch,bind,verify}) is
//   the trusted queue bridge (owned by the queue lane, not this module). The
//   hooks are synchronous and run inside the caller-owned queue transactions:
//   bind(ref) inserts the binding once inside the queue reservation
//   transaction and returns exactly true; verify(ref) checks the exact
//   binding inside the assignment commit guard and returns exactly true. Both
//   recheck the current enrollment, the run mode epoch and the exact durable
//   queue claim ledger. Native, goal, worker, slot and budget authority stay
//   in the normal queue gates; these hooks add no authority of their own.
//   ref = {projectID,goalID,jobID,manager,worker,runKey} is closed exact
//   scalar data.
// - A caught ManagerControlError from the bridge with no durable binding is
//   a normal policy refusal (for example slots full, worker busy, budget
//   limit, job already claimed, pause): it is stored once, append-only, as
//   the terminal "refused" state with the refusal code, never the peer
//   bodies. A failure after a binding, an unknown failure, or a start
//   without any outcome remains "attention" (or "pending" when the reserved
//   key already resolves to a pending admission) and the clock never replays
//   it. A new trusted enrollment is required to retry a refused occurrence;
//   there is no automatic requeue.
// - Admission is derived, never assumed: the exact reserved run key is looked
//   up through {manager,worker,key:runKey}. Only an exact current assignment
//   with admitted proof reports "admitted"; an exact pending admission
//   reports "pending"; anything missing, unreadable or inconsistent is
//   "attention". Delivery is never assumed.
//
// read() is synchronous, strictly read-only and projects
// {occurrenceID,state,runKey} for the current enrolled occurrence, or null
// when there is no enrollment. runKey is null until a binding exists. The
// durable states are waiting, attention, refused, pending and admitted; the
// transient "paused" state is reported by tick() only, before any start.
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
//   crew_org_schedule_starts     one row per occurrence: the durable start
//                                with the pinned enrollment hash and epoch.
//   crew_org_schedule_bindings   the one-per-occurrence binding capturing the
//                                exact queue run key (unique per run key).
//   crew_org_schedule_refusals   the terminal normal policy refusal with the
//                                machine-readable refusal code.
// The admitted/pending/attention facts are derived from the exact linkage
// through the injected lookup, never stored here.
//
// Reported occurrence state is derived, never stored:
//   waiting    no start row exists for the enrolled occurrence.
//   paused     (tick only) the run mode is paused before the start.
//   attention  a start exists with no binding and no refusal (uncertain:
//             crash between start and binding, unknown failure, or an
//             unreadable admission), or an inconsistent durable combination.
//   refused    a refusal row exists (normal policy refusal, no binding).
//   pending    a binding exists and the reserved key resolves to a durable
//             assignment attempt whose mail admission is still pending.
//   admitted   a binding exists and the reserved key resolves to an exact
//             current assignment with admitted proof.
//
// Error codes (all ManagerControlError unless noted):
//   ORG_SCHEDULE_INVALID_INPUT       malformed input record, enrollment, key
//                                    or bound (rejected, never truncated).
//   ORG_SCHEDULE_SCOPE_MISMATCH      the enrollment is not for this exact
//                                    controller scope; fails before action.
//   ORG_SCHEDULE_ENROLLMENT_UNAVAILABLE the trusted enrollment is absent
//                                    where it is required to prove a write.
//   ORG_SCHEDULE_ENROLLMENT_CHANGED  a previously used occurrence ID now has
//                                    different enrollment data; fail closed.
//   ORG_SCHEDULE_REF_MISMATCH        a hook ref does not match the exact
//                                    current enrollment, start or claim
//                                    ledger (bind throws; verify returns
//                                    false).
//   ORG_SCHEDULE_BINDING_CONFLICT    an existing binding disagrees with the
//                                    exact ref.
//   ORG_SCHEDULE_TRANSACTION_REQUIRED a hook ran outside the caller-owned
//                                    queue transaction.
//   ORG_SCHEDULE_TRANSACTION_OPEN    this module cannot start its own
//                                    transaction inside another open one.
//   ORG_SCHEDULE_SCHEMA_INVALID      missing, partial or malformed catalog.
//   ORG_SCHEDULE_NOT_INITIALIZED     the catalog is absent.
//   TypeError                        malformed factory options (not a control
//                                    error; the instance never exists).
//
// Reserved names: the three tables above and the crew_org_schedule* trigger
// names. The shared queue claims table name (main.crew_org_queue_claims) is a
// documented constant from the checkpoint 11 queue catalog; the queue owns
// that table and its rows, this module only reads exact claim rows to prove
// that a binding or verification matches the exact durable claim. The queue
// imports nothing from here; never the reverse through runtime state.
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { ManagerControlError } from '../manager-controls.js';
import { RunModeError } from '../run-mode.js';

const STARTS_TABLE = 'crew_org_schedule_starts';
const BINDINGS_TABLE = 'crew_org_schedule_bindings';
const REFUSALS_TABLE = 'crew_org_schedule_refusals';

const STARTS_TRIGGER_UPDATE = `${STARTS_TABLE}_immutable_update`;
const STARTS_TRIGGER_DELETE = `${STARTS_TABLE}_immutable_delete`;
const BINDINGS_TRIGGER_UPDATE = `${BINDINGS_TABLE}_immutable_update`;
const BINDINGS_TRIGGER_DELETE = `${BINDINGS_TABLE}_immutable_delete`;
const REFUSALS_TRIGGER_UPDATE = `${REFUSALS_TABLE}_immutable_update`;
const REFUSALS_TRIGGER_DELETE = `${REFUSALS_TABLE}_immutable_delete`;

export const ORG_SCHEDULE_TABLE_NAMES = Object.freeze([STARTS_TABLE, BINDINGS_TABLE, REFUSALS_TABLE]);

// Documented shared schema contract from the checkpoint 11 queue catalog.
// The queue owns this table and its rows; this module only reads exact rows.
const QUEUE_CLAIMS_TABLE = 'crew_org_queue_claims';
export const ORG_SCHEDULE_QUEUE_CLAIMS_TABLE = QUEUE_CLAIMS_TABLE;

const STARTS_TABLE_DDL = `
  CREATE TABLE main.${STARTS_TABLE} (
    occurrence_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    directory TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    manager_session TEXT NOT NULL,
    worker_session TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    enrollment_hash TEXT NOT NULL,
    epoch TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    PRIMARY KEY (occurrence_id)
  )
`;
const EXPECTED_STARTS_TABLE_DDL = `
  CREATE TABLE ${STARTS_TABLE} (
    occurrence_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    directory TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    manager_session TEXT NOT NULL,
    worker_session TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    enrollment_hash TEXT NOT NULL,
    epoch TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    PRIMARY KEY (occurrence_id)
  )
`;
const BINDINGS_TABLE_DDL = `
  CREATE TABLE main.${BINDINGS_TABLE} (
    occurrence_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    manager_session TEXT NOT NULL,
    worker_session TEXT NOT NULL,
    run_key TEXT NOT NULL,
    bound_at INTEGER NOT NULL,
    PRIMARY KEY (occurrence_id),
    UNIQUE (run_key)
  )
`;
const EXPECTED_BINDINGS_TABLE_DDL = `
  CREATE TABLE ${BINDINGS_TABLE} (
    occurrence_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    manager_session TEXT NOT NULL,
    worker_session TEXT NOT NULL,
    run_key TEXT NOT NULL,
    bound_at INTEGER NOT NULL,
    PRIMARY KEY (occurrence_id),
    UNIQUE (run_key)
  )
`;
const REFUSALS_TABLE_DDL = `
  CREATE TABLE main.${REFUSALS_TABLE} (
    occurrence_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    manager_session TEXT NOT NULL,
    worker_session TEXT NOT NULL,
    reason_code TEXT NOT NULL,
    refused_at INTEGER NOT NULL,
    PRIMARY KEY (occurrence_id)
  )
`;
const EXPECTED_REFUSALS_TABLE_DDL = `
  CREATE TABLE ${REFUSALS_TABLE} (
    occurrence_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    manager_session TEXT NOT NULL,
    worker_session TEXT NOT NULL,
    reason_code TEXT NOT NULL,
    refused_at INTEGER NOT NULL,
    PRIMARY KEY (occurrence_id)
  )
`;

function immutableTriggerDDL(table, name) {
  return [
    `CREATE TRIGGER main.${name}\n  BEFORE UPDATE ON main.${table}\n  BEGIN\n    SELECT RAISE(ABORT, 'crew organization schedule records are immutable');\n  END`,
    `CREATE TRIGGER main.${name}\n  BEFORE DELETE ON main.${table}\n  BEGIN\n    SELECT RAISE(ABORT, 'crew organization schedule records are immutable');\n  END`,
  ];
}

const EXPECTED_IMMUTABLE_TRIGGER_DDL = (table, name) => `
  CREATE TRIGGER ${name}
  BEFORE ${name.endsWith('_delete') ? 'DELETE' : 'UPDATE'} ON main.${table}
  BEGIN
    SELECT RAISE(ABORT, 'crew organization schedule records are immutable');
  END
`;

// SQLite REPLACE bypasses DELETE triggers when recursive_triggers is off.
// Cover every unique key at INSERT time, not just each table's primary key.
const IMMUTABLE_INSERT_PREDICATES = Object.freeze({
  [STARTS_TABLE]: 'occurrence_id=NEW.occurrence_id',
  [BINDINGS_TABLE]: 'occurrence_id=NEW.occurrence_id OR run_key=NEW.run_key',
  [REFUSALS_TABLE]: 'occurrence_id=NEW.occurrence_id',
});
const immutableInsertName = table => `${table}_immutable_insert`;
const immutableInsertDDL = (table, qualifier = '') => `
  CREATE TRIGGER ${qualifier}${immutableInsertName(table)}
  BEFORE INSERT ON main.${table}
  WHEN EXISTS (SELECT 1 FROM main.${table} prior WHERE ${IMMUTABLE_INSERT_PREDICATES[table]})
  BEGIN
    SELECT RAISE(ABORT, 'crew organization schedule records are immutable');
  END
`;

const STARTS_IMMUTABLE_UPDATE_DDL = immutableTriggerDDL(STARTS_TABLE, STARTS_TRIGGER_UPDATE)[0];
const STARTS_IMMUTABLE_DELETE_DDL = immutableTriggerDDL(STARTS_TABLE, STARTS_TRIGGER_DELETE)[1];
const BINDINGS_IMMUTABLE_UPDATE_DDL = immutableTriggerDDL(BINDINGS_TABLE, BINDINGS_TRIGGER_UPDATE)[0];
const BINDINGS_IMMUTABLE_DELETE_DDL = immutableTriggerDDL(BINDINGS_TABLE, BINDINGS_TRIGGER_DELETE)[1];
const REFUSALS_IMMUTABLE_UPDATE_DDL = immutableTriggerDDL(REFUSALS_TABLE, REFUSALS_TRIGGER_UPDATE)[0];
const REFUSALS_IMMUTABLE_DELETE_DDL = immutableTriggerDDL(REFUSALS_TABLE, REFUSALS_TRIGGER_DELETE)[1];

const EXPECTED_STARTS_COLUMNS = Object.freeze([
  Object.freeze({ name: 'occurrence_id', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'project_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'directory', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'goal_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'job_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'manager_session', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'worker_session', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'due_at', type: 'INTEGER', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'enrollment_hash', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'epoch', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'started_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);
const EXPECTED_BINDINGS_COLUMNS = Object.freeze([
  Object.freeze({ name: 'occurrence_id', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'project_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'goal_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'job_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'manager_session', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'worker_session', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'run_key', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'bound_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);
const EXPECTED_REFUSALS_COLUMNS = Object.freeze([
  Object.freeze({ name: 'occurrence_id', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'project_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'goal_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'job_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'manager_session', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'worker_session', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'reason_code', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'refused_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);

const UUID_SUFFIX = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const GOAL_ID = new RegExp(`^goal_${UUID_SUFFIX}$`);
const JOB_ID = new RegExp(`^job_${UUID_SUFFIX}$`);
const ASSIGNMENT_ID = new RegExp(`^asg_${UUID_SUFFIX}$`);
const ATTEMPT_ID = new RegExp(`^att_${UUID_SUFFIX}$`);
const OCCURRENCE_ID = /^sched_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SESSION_ID = /^ses_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REASON_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

const ENROLLMENT_KEYS = Object.freeze([
  'occurrenceID', 'projectID', 'directory', 'goalID', 'jobID', 'manager', 'worker', 'dueAt',
]);
const REF_KEYS = Object.freeze(['projectID', 'goalID', 'jobID', 'manager', 'worker', 'runKey']);

const MAX_KEY_CHARS = 200;
const MAX_DIRECTORY_CHARS = 1024;
const MAX_SESSION_CHARS = 128;

// ---- errors ----

function controlError(message, code) {
  const error = new ManagerControlError(message);
  if (code) error.code = code;
  return error;
}

function invalid(message) {
  return controlError(message, 'ORG_SCHEDULE_INVALID_INPUT');
}

function scopeMismatch() {
  return controlError(
    'The trusted schedule enrollment is not for this exact project and location; no schedule action was taken.',
    'ORG_SCHEDULE_SCOPE_MISMATCH',
  );
}

function enrollmentUnavailable() {
  return controlError(
    'The trusted schedule enrollment is no longer available to prove this scheduled write; nothing was bound or dispatched.',
    'ORG_SCHEDULE_ENROLLMENT_UNAVAILABLE',
  );
}

function enrollmentChanged() {
  return controlError(
    'That schedule occurrence ID was already used with different trusted enrollment data; the request fails closed and nothing was changed.',
    'ORG_SCHEDULE_ENROLLMENT_CHANGED',
  );
}

function refMismatch(detail) {
  return controlError(
    `The scheduled claim ref does not match the exact current enrollment, start record or queue claim${detail ? `: ${detail}` : ''}; nothing was changed.`,
    'ORG_SCHEDULE_REF_MISMATCH',
  );
}

function bindingConflict() {
  return controlError(
    'That schedule occurrence already holds an immutable binding with different exact data; nothing was changed.',
    'ORG_SCHEDULE_BINDING_CONFLICT',
  );
}

function schemaError(detail) {
  return controlError(
    `Session Crew organization schedule storage is missing, partial or malformed${detail ? `: ${detail}` : ''}. Explicit initialization in a trusted stage is required; no repair was attempted.`,
    'ORG_SCHEDULE_SCHEMA_INVALID',
  );
}

function notInitialized() {
  return controlError(
    'Session Crew organization schedule storage is not initialized in this mailbox. Initialize it explicitly in a trusted stage.',
    'ORG_SCHEDULE_NOT_INITIALIZED',
  );
}

function clockInvalid() {
  return controlError(
    'The injected schedule clock did not return a safe non-negative integer; no schedule state was changed.',
    'ORG_SCHEDULE_INVALID_INPUT',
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

// Exact trusted tokens (run keys) are never trimmed: they must byte-match the
// durable queue rows that already carry them.
function readExactToken(value, label) {
  if (typeof value !== 'string' || !value) throw invalid(`${label} must be a non-empty string.`);
  if (value.length > MAX_KEY_CHARS) throw invalid(`${label} must be at most ${MAX_KEY_CHARS} characters.`);
  if (/[\u0000-\u001f\u007f]/.test(value)) throw invalid(`${label} must not contain control characters.`);
  assertUnicode(value, label);
  return value;
}

function readSessionValue(value, label) {
  if (typeof value !== 'string' || value.length > MAX_SESSION_CHARS || !SESSION_ID.test(value)) {
    throw invalid(`${label} must be an exact full session ID beginning with ses_.`);
  }
  return value;
}

// The canonical trusted enrollment: exactly the eight flat canonical fields,
// nothing trimmed, nothing defaulted. A missing key is not an empty value.
function readEnrollmentRecord(value) {
  const record = readRecord(value, ENROLLMENT_KEYS, 'schedule enrollment');
  for (const key of ENROLLMENT_KEYS) {
    if (!Object.hasOwn(record, key)) throw invalid(`schedule enrollment must contain "${key}".`);
  }
  if (typeof record.occurrenceID !== 'string' || !OCCURRENCE_ID.test(record.occurrenceID)) {
    throw invalid('"occurrenceID" must be the exact schedule occurrence ID "sched_" followed by a lowercase UUID v4.');
  }
  if (typeof record.projectID !== 'string' || !PROJECT_ID.test(record.projectID)) {
    throw invalid('"projectID" must be the exact trusted native project ID.');
  }
  if (typeof record.directory !== 'string' || !record.directory || record.directory.length > MAX_DIRECTORY_CHARS ||
      /[\u0000-\u001f\u007f]/.test(record.directory)) {
    throw invalid('"directory" must be the exact trusted canonicalized directory.');
  }
  assertUnicode(record.directory, '"directory"');
  if (typeof record.goalID !== 'string' || !GOAL_ID.test(record.goalID)) {
    throw invalid('"goalID" must be the exact goal ID beginning with goal_.');
  }
  if (typeof record.jobID !== 'string' || !JOB_ID.test(record.jobID)) {
    throw invalid('"jobID" must be the exact queue job ID beginning with job_.');
  }
  const manager = readSessionValue(record.manager, '"manager"');
  const worker = readSessionValue(record.worker, '"worker"');
  const dueAt = record.dueAt;
  if (typeof dueAt !== 'number' || !Number.isSafeInteger(dueAt) || dueAt <= 0) {
    throw invalid('"dueAt" must be a positive safe integer timestamp.');
  }
  return Object.freeze({
    occurrenceID: record.occurrenceID,
    projectID: record.projectID,
    directory: record.directory,
    goalID: record.goalID,
    jobID: record.jobID,
    manager,
    worker,
    dueAt,
  });
}

// ref = {projectID,goalID,jobID,manager,worker,runKey}: closed exact scalar
// data passed by the queue bridge inside its own transactions.
function readRefRecord(value) {
  const record = readRecord(value, REF_KEYS, 'schedule claim ref');
  for (const key of REF_KEYS) {
    if (!Object.hasOwn(record, key)) throw invalid(`schedule claim ref must contain "${key}".`);
  }
  if (typeof record.projectID !== 'string' || !PROJECT_ID.test(record.projectID)) {
    throw invalid('"projectID" must be the exact trusted native project ID.');
  }
  if (typeof record.goalID !== 'string' || !GOAL_ID.test(record.goalID)) {
    throw invalid('"goalID" must be the exact goal ID beginning with goal_.');
  }
  if (typeof record.jobID !== 'string' || !JOB_ID.test(record.jobID)) {
    throw invalid('"jobID" must be the exact queue job ID beginning with job_.');
  }
  const manager = readSessionValue(record.manager, '"manager"');
  const worker = readSessionValue(record.worker, '"worker"');
  const runKey = readExactToken(record.runKey, '"runKey"');
  return Object.freeze({
    projectID: record.projectID,
    goalID: record.goalID,
    jobID: record.jobID,
    manager,
    worker,
    runKey,
  });
}

function enrollmentHash(enrollment) {
  return createHash('sha256').update(JSON.stringify({
    v: 1,
    occurrenceID: enrollment.occurrenceID,
    projectID: enrollment.projectID,
    directory: enrollment.directory,
    goalID: enrollment.goalID,
    jobID: enrollment.jobID,
    manager: enrollment.manager,
    worker: enrollment.worker,
    dueAt: enrollment.dueAt,
  }), 'utf8').digest('hex');
}

// ---- transactions (own, synchronous work only; never an await with a lock) ----

function beginOwned(db, mode) {
  try {
    db.exec(`BEGIN ${mode}`);
    return true;
  } catch (error) {
    if (/cannot start a transaction within a transaction/i.test(String(error?.message ?? error))) {
      throw controlError(
        'Session Crew organization schedule storage cannot start its own transaction inside another open transaction; no state was changed.',
        'ORG_SCHEDULE_TRANSACTION_OPEN',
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

function isMissingTable(error) {
  return /no such table/i.test(String(error?.message ?? error));
}

// A read that hits a missing owned table is a broken half-installed catalog,
// never an empty answer: fail closed instead of treating it as absence.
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

function assertScheduleSchema(db) {
  const startsTable = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(STARTS_TABLE);
  if (!startsTable) throw notInitialized();
  if (startsTable.type !== 'table') throw schemaError('the reserved schedule starts name is not a table');
  if (normalizeDDL(startsTable.sql) !== normalizeDDL(EXPECTED_STARTS_TABLE_DDL)) {
    throw schemaError('schedule starts table DDL does not match the owned definition');
  }
  assertColumns(db, STARTS_TABLE, EXPECTED_STARTS_COLUMNS);
  assertImmutabilityTriggers(db, STARTS_TABLE, STARTS_TRIGGER_UPDATE, STARTS_TRIGGER_DELETE);

  const bindingsTable = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(BINDINGS_TABLE);
  if (!bindingsTable || bindingsTable.type !== 'table') throw schemaError('the schedule bindings table is missing');
  if (normalizeDDL(bindingsTable.sql) !== normalizeDDL(EXPECTED_BINDINGS_TABLE_DDL)) {
    throw schemaError('schedule bindings table DDL does not match the owned definition');
  }
  assertColumns(db, BINDINGS_TABLE, EXPECTED_BINDINGS_COLUMNS);
  assertImmutabilityTriggers(db, BINDINGS_TABLE, BINDINGS_TRIGGER_UPDATE, BINDINGS_TRIGGER_DELETE);

  const refusalsTable = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(REFUSALS_TABLE);
  if (!refusalsTable || refusalsTable.type !== 'table') throw schemaError('the schedule refusals table is missing');
  if (normalizeDDL(refusalsTable.sql) !== normalizeDDL(EXPECTED_REFUSALS_TABLE_DDL)) {
    throw schemaError('schedule refusals table DDL does not match the owned definition');
  }
  assertColumns(db, REFUSALS_TABLE, EXPECTED_REFUSALS_COLUMNS);
  assertImmutabilityTriggers(db, REFUSALS_TABLE, REFUSALS_TRIGGER_UPDATE, REFUSALS_TRIGGER_DELETE);
}

// All-or-none catalog creation, in one owned transaction. No partial repair.
function initializeScheduleSchema(db) {
  let owned = false;
  try {
    owned = beginOwned(db, 'IMMEDIATE');
    const reserved = db.prepare(
      "SELECT name FROM main.sqlite_schema WHERE lower(name) GLOB 'crew_org_schedule*' OR lower(name) GLOB 'idx_crew_org_schedule*' LIMIT 1"
    ).get();
    if (!reserved) {
      db.exec(STARTS_TABLE_DDL);
      db.exec(STARTS_IMMUTABLE_UPDATE_DDL);
      db.exec(STARTS_IMMUTABLE_DELETE_DDL);
      db.exec(BINDINGS_TABLE_DDL);
      db.exec(BINDINGS_IMMUTABLE_UPDATE_DDL);
      db.exec(BINDINGS_IMMUTABLE_DELETE_DDL);
      db.exec(REFUSALS_TABLE_DDL);
      db.exec(REFUSALS_IMMUTABLE_UPDATE_DDL);
      db.exec(REFUSALS_IMMUTABLE_DELETE_DDL);
      for (const table of ORG_SCHEDULE_TABLE_NAMES) db.exec(immutableInsertDDL(table, 'main.'));
    } else {
      for (const table of ORG_SCHEDULE_TABLE_NAMES) {
        if (!db.prepare('SELECT 1 FROM main.sqlite_schema WHERE name=? AND type=?').get(table, 'table')) {
          throw schemaError('the existing schedule catalog is partial or a reserved name is occupied');
        }
      }
    }
    assertScheduleSchema(db);
    db.exec('COMMIT');
    owned = false;
  } catch (error) {
    if (owned) rollback(db);
    throw error;
  }
}

// ---- scoped row helpers ----

function startRow(db, occurrenceID) {
  try {
    return db.prepare(`SELECT * FROM main.${STARTS_TABLE} WHERE occurrence_id=?`).get(occurrenceID) ?? null;
  } catch (error) {
    throw guardOwnedTable(error, STARTS_TABLE);
  }
}

function bindingRow(db, occurrenceID) {
  try {
    return db.prepare(`SELECT * FROM main.${BINDINGS_TABLE} WHERE occurrence_id=?`).get(occurrenceID) ?? null;
  } catch (error) {
    throw guardOwnedTable(error, BINDINGS_TABLE);
  }
}

function refusalRow(db, occurrenceID) {
  try {
    return db.prepare(`SELECT * FROM main.${REFUSALS_TABLE} WHERE occurrence_id=?`).get(occurrenceID) ?? null;
  } catch (error) {
    throw guardOwnedTable(error, REFUSALS_TABLE);
  }
}

// Exact durable queue claim proof, by the reserved run-owned key. The queue
// owns this table; a missing table at bind/verify time is a broken
// half-installed catalog and fails closed.
function claimRowByRunKey(db, runKey) {
  try {
    return db.prepare(`SELECT * FROM main.${QUEUE_CLAIMS_TABLE} WHERE run_key=?`).get(runKey) ?? null;
  } catch (error) {
    if (isMissingTable(error)) {
      throw schemaError(`the shared ${QUEUE_CLAIMS_TABLE} table is missing; the organization queue catalog must exist before a scheduled claim`);
    }
    throw error;
  }
}

function claimMatchesRef(claim, ref, projectID) {
  return claim.project_id === projectID && claim.project_id === ref.projectID &&
    claim.goal_id === ref.goalID && claim.job_id === ref.jobID &&
    claim.manager_session === ref.manager && claim.worker_session === ref.worker;
}

function bindingMatchesRef(binding, ref, occurrenceID, projectID) {
  return binding.occurrence_id === occurrenceID && binding.project_id === projectID &&
    binding.goal_id === ref.goalID && binding.job_id === ref.jobID &&
    binding.manager_session === ref.manager && binding.worker_session === ref.worker &&
    binding.run_key === ref.runKey;
}

function safeReasonCode(error) {
  const code = error?.code;
  if (typeof code === 'string' && REASON_CODE.test(code)) return code;
  return 'ORG_SCHEDULE_REFUSED_UNSPECIFIED';
}

// ---- factory ----

export function createOrganizationSchedules(options) {
  if (!isPlainObject(options)) throw new TypeError('createOrganizationSchedules requires an options object.');
  const record = readRecord(
    options,
    ['db', 'scope', 'runMode', 'claimScheduled', 'lookupAssignment', 'readEnrollment', 'now', 'initialize'],
    'createOrganizationSchedules',
  );
  const db = record.db;
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('createOrganizationSchedules requires a SQLite database handle.');
  }
  const scope = readRecord(record.scope, ['projectID', 'directory'], 'createOrganizationSchedules scope');
  if (typeof scope.projectID !== 'string' || !PROJECT_ID.test(scope.projectID)) {
    throw new TypeError('createOrganizationSchedules requires a trusted canonicalized scope.projectID.');
  }
  if (typeof scope.directory !== 'string' || !scope.directory || scope.directory.length > MAX_DIRECTORY_CHARS ||
      /[\u0000-\u001f\u007f]/.test(scope.directory)) {
    throw new TypeError('createOrganizationSchedules requires a trusted canonicalized scope.directory.');
  }
  const runMode = record.runMode;
  if (!runMode || typeof runMode.begin !== 'function' || typeof runMode.requireEpoch !== 'function') {
    throw new TypeError('createOrganizationSchedules requires the run mode policy with begin() and requireEpoch().');
  }
  if (typeof record.claimScheduled !== 'function') {
    throw new TypeError('createOrganizationSchedules requires the trusted queue scheduled claim bridge claimScheduled({goal_id,job_id,worker}, manager, {epoch,bind,verify}).');
  }
  if (typeof record.lookupAssignment !== 'function') {
    throw new TypeError('createOrganizationSchedules requires the trusted synchronous assignment lookup lookupAssignment({manager,worker,key}).');
  }
  if (typeof record.readEnrollment !== 'function') {
    throw new TypeError('createOrganizationSchedules requires the trusted synchronous enrollment reader readEnrollment().');
  }
  const clock = Object.hasOwn(record, 'now') ? record.now : Date.now;
  if (typeof clock !== 'function') {
    throw new TypeError('createOrganizationSchedules requires now to be an injectable clock function.');
  }
  let initialize = false;
  if (Object.hasOwn(record, 'initialize')) {
    if (typeof record.initialize !== 'boolean') throw new TypeError('createOrganizationSchedules initialize must be a boolean.');
    initialize = record.initialize;
  }

  if (initialize) {
    initializeScheduleSchema(db);
  } else {
    assertScheduleSchema(db);
  }

  const claimScheduled = record.claimScheduled;
  const lookupAssignment = record.lookupAssignment;
  const readEnrollment = record.readEnrollment;
  const pinnedScope = Object.freeze({ projectID: scope.projectID, directory: scope.directory });

  function nowValue() {
    const value = clock();
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw clockInvalid();
    return value;
  }

  // Reads the trusted enrollment and validates it fully against this exact
  // controller scope before any action. Null means no enrollment; anything
  // else invalid fails closed.
  function enrollmentForAction() {
    const raw = readEnrollment();
    if (raw === null) return null;
    const enrollment = readEnrollmentRecord(raw);
    if (enrollment.projectID !== pinnedScope.projectID || enrollment.directory !== pinnedScope.directory) {
      throw scopeMismatch();
    }
    return enrollment;
  }

  // A previously used occurrence ID with different enrollment data fails
  // closed on every surface.
  function pinStart(start, enrollment) {
    if (start.enrollment_hash !== enrollmentHash(enrollment) || start.occurrence_id !== enrollment.occurrenceID ||
        start.directory !== enrollment.directory || start.due_at !== enrollment.dueAt || !sameSubject(start, enrollment)) {
      throw enrollmentChanged();
    }
    return start;
  }

  function sameSubject(row, enrollment) {
    return row.project_id === enrollment.projectID && row.goal_id === enrollment.goalID &&
      row.job_id === enrollment.jobID && row.manager_session === enrollment.manager && row.worker_session === enrollment.worker;
  }

  // ---- derived admission fact (read-only through the injected lookup) ----

  function deriveAdmission(binding) {
    let lookup = null;
    try {
      lookup = lookupAssignment({
        manager: binding.manager_session,
        worker: binding.worker_session,
        key: binding.run_key,
      });
    } catch (error) {
      if (error instanceof ManagerControlError || isMissingTable(error)) return 'attention';
      throw error;
    }
    if (!isPlainObject(lookup)) return 'attention';
    const data = key => {
      const descriptor = Object.getOwnPropertyDescriptor(lookup, key);
      return descriptor?.enumerable && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
    };
    const assignment = data('assignmentID'), attempt = data('attemptID'), current = data('currentAttemptID');
    if (typeof assignment !== 'string' || !ASSIGNMENT_ID.test(assignment) || typeof attempt !== 'string' ||
        !ATTEMPT_ID.test(attempt) || current !== attempt) return 'attention';
    const admission = data('admissionState');
    if (admission === 'admitted' || admission === 'pending') return admission;
    return 'attention';
  }

  function stateSnapshot(enrollment) {
    const occurrenceID = enrollment.occurrenceID;
    const start = startRow(db, occurrenceID);
    if (!start) return Object.freeze({ occurrenceID, state: 'waiting', runKey: null });
    pinStart(start, enrollment);
    const binding = bindingRow(db, occurrenceID);
    const refusal = refusalRow(db, occurrenceID);
    // Both facts at once cannot be produced by this module; treat the
    // combination as unproven rather than guessing which one is real.
    if (binding && refusal) return Object.freeze({ occurrenceID, state: 'attention', runKey: null });
    if (refusal) return Object.freeze({ occurrenceID, state: sameSubject(refusal,enrollment)?'refused':'attention', runKey: null });
    if (!binding) return Object.freeze({ occurrenceID, state: 'attention', runKey: null });
    if (!sameSubject(binding,enrollment)) return Object.freeze({ occurrenceID, state: 'attention', runKey: null });
    const claim = claimRowByRunKey(db,binding.run_key);
    if (!claim || !sameSubject(claim,enrollment)) return Object.freeze({ occurrenceID, state: 'attention', runKey: null });
    return Object.freeze({ occurrenceID, state: deriveAdmission(binding), runKey: binding.run_key });
  }

  // Read-only projection. Reuses an existing owned transaction when one is
  // open and otherwise reads inside its own DEFERRED snapshot. Never writes.
  function projectState(enrollment) {
    if (db.isTransaction === true) return stateSnapshot(enrollment);
    return transaction(db, () => stateSnapshot(enrollment), 'DEFERRED');
  }

  // ---- synchronous queue bridge hooks (caller-owned transactions) ----

  function requireCallerTransaction() {
    if (db.isTransaction !== true) {
      throw controlError(
        'The organization schedule binding must run inside the caller-owned queue write transaction; no separate autocommit write was attempted.',
        'ORG_SCHEDULE_TRANSACTION_REQUIRED',
      );
    }
  }

  // bind(ref) inserts the immutable binding once, inside the queue's claim
  // reservation BEGIN IMMEDIATE, and returns exactly true. The enrollment,
  // the run mode epoch and the exact durable queue claim are all rechecked
  // here; any inability to prove the exact scheduled occurrence throws so the
  // whole claim transaction rolls back and no capacity is consumed.
  function bindScheduled(ref, epoch, expectedHash) {
    requireCallerTransaction();
    const value = readRefRecord(ref);
    const enrollment = enrollmentForAction();
    if (enrollment === null) throw enrollmentUnavailable();
    if (enrollmentHash(enrollment) !== expectedHash) throw enrollmentChanged();
    if (value.projectID !== pinnedScope.projectID ||
        value.projectID !== enrollment.projectID || value.goalID !== enrollment.goalID ||
        value.jobID !== enrollment.jobID || value.manager !== enrollment.manager ||
        value.worker !== enrollment.worker) {
      throw refMismatch('the ref does not match the exact current enrollment');
    }
    const start = startRow(db, enrollment.occurrenceID);
    if (!start) throw refMismatch('the winning start record is missing');
    pinStart(start, enrollment);
    if (start.epoch !== epoch || start.project_id !== pinnedScope.projectID ||
        start.goal_id !== enrollment.goalID || start.job_id !== enrollment.jobID ||
        start.manager_session !== enrollment.manager || start.worker_session !== enrollment.worker) {
      throw refMismatch('the start record does not match this scheduled invocation');
    }
    // Epoch fence: a pause or resume between the start and this reservation
    // refuses to bind, exactly as the queue's own epoch fence would.
    runMode.requireEpoch(epoch);
    if (refusalRow(db, enrollment.occurrenceID)) {
      throw refMismatch('this occurrence already holds a terminal refusal');
    }
    const claim = claimRowByRunKey(db, value.runKey);
    if (!claim || !claimMatchesRef(claim, value, pinnedScope.projectID)) {
      throw refMismatch('the exact queue claim for this run key is not intact');
    }
    const existing = bindingRow(db, enrollment.occurrenceID);
    if (existing) {
      if (bindingMatchesRef(existing, value, enrollment.occurrenceID, pinnedScope.projectID)) return true;
      throw bindingConflict();
    }
    db.prepare(
      `INSERT INTO main.${BINDINGS_TABLE}
         (occurrence_id, project_id, goal_id, job_id, manager_session, worker_session, run_key, bound_at)
       VALUES (?,?,?,?,?,?,?,?)`
    ).run(enrollment.occurrenceID, pinnedScope.projectID, value.goalID, value.jobID,
      value.manager, value.worker, value.runKey, nowValue());
    return true;
  }

  // verify(ref) proves, inside the assignment commit guard's BEGIN IMMEDIATE,
  // that the exact binding still matches the current enrollment, start
  // record, epoch and durable queue claim. Exactly true proves it; false is
  // a legitimate state refusal that the queue guard turns into a refused
  // dispatch; malformed input, corrupt catalogs and a changed enrollment
  // throw so the failure is distinguishable and fails closed.
  function verifyScheduled(ref, epoch, expectedHash) {
    requireCallerTransaction();
    const value = readRefRecord(ref);
    runMode.requireEpoch(epoch);
    const enrollment = enrollmentForAction();
    if (enrollment === null) return false;
    if (enrollmentHash(enrollment) !== expectedHash) throw enrollmentChanged();
    if (value.projectID !== pinnedScope.projectID ||
        value.projectID !== enrollment.projectID || value.goalID !== enrollment.goalID ||
        value.jobID !== enrollment.jobID || value.manager !== enrollment.manager ||
        value.worker !== enrollment.worker) {
      return false;
    }
    const start = startRow(db, enrollment.occurrenceID);
    if (!start) return false;
    pinStart(start, enrollment);
    if (start.epoch !== epoch || start.goal_id !== enrollment.goalID ||
        start.job_id !== enrollment.jobID || start.manager_session !== enrollment.manager ||
        start.worker_session !== enrollment.worker) {
      return false;
    }
    if (refusalRow(db, enrollment.occurrenceID)) return false;
    const binding = bindingRow(db, enrollment.occurrenceID);
    if (!binding || !bindingMatchesRef(binding, value, enrollment.occurrenceID, pinnedScope.projectID)) {
      return false;
    }
    const claim = claimRowByRunKey(db, value.runKey);
    if (!claim || !claimMatchesRef(claim, value, pinnedScope.projectID)) return false;
    return true;
  }

  // ---- durable start (own immediate transaction, before any queue await) ----

  // Writes exactly one immutable start record. Returns true only for the
  // invocation that durably inserted it; false means a concurrent pulse
  // already started this occurrence or the clock is no longer due. The
  // enrollment is re-read and re-pinned inside the transaction.
  function writeStart(enrollment, epoch) {
    const hash = enrollmentHash(enrollment);
    try {
      return transaction(db, () => {
        runMode.requireEpoch(epoch);
        const current = enrollmentForAction();
        if (current === null) throw enrollmentUnavailable();
        if (enrollmentHash(current) !== hash) throw enrollmentChanged();
        const prior = startRow(db, current.occurrenceID);
        if (prior) {
          if (prior.enrollment_hash !== hash) throw enrollmentChanged();
          return false;
        }
        if (nowValue() < current.dueAt) return false;
        db.prepare(
          `INSERT INTO main.${STARTS_TABLE}
             (occurrence_id, project_id, directory, goal_id, job_id, manager_session, worker_session,
              due_at, enrollment_hash, epoch, started_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`
        ).run(current.occurrenceID, pinnedScope.projectID, pinnedScope.directory, current.goalID, current.jobID,
          current.manager, current.worker, current.dueAt, hash, epoch, nowValue());
        return true;
      });
    } catch (error) {
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  }

  // ---- terminal refusal (own immediate transaction, append-only) ----

  // A caught ManagerControlError with no durable binding is a normal policy
  // refusal of the ordinary queue gates. It is recorded once, append-only,
  // with the machine-readable refusal code only. A failure after a binding
  // is not a refusal: it stays attention/pending.
  function recordRefusalIfUnbound(enrollment, error) {
    const code = safeReasonCode(error);
    try {
      transaction(db, () => {
        if (bindingRow(db, enrollment.occurrenceID)) return;
        if (refusalRow(db, enrollment.occurrenceID)) return;
        db.prepare(
          `INSERT INTO main.${REFUSALS_TABLE}
             (occurrence_id, project_id, goal_id, job_id, manager_session, worker_session, reason_code, refused_at)
           VALUES (?,?,?,?,?,?,?,?)`
        ).run(enrollment.occurrenceID, pinnedScope.projectID, enrollment.goalID, enrollment.jobID,
          enrollment.manager, enrollment.worker, code, nowValue());
      });
    } catch (refusalError) {
      if (isUniqueViolation(refusalError)) return;
      throw refusalError;
    }
  }

  // ---- tick ----

  async function tick() {
    const enrollment = enrollmentForAction();
    if (enrollment === null) return null;
    // A started occurrence is never replayed, whatever its outcome was: the
    // durable rows alone decide the current state.
    if (startRow(db, enrollment.occurrenceID)) return projectState(enrollment);
    if (nowValue() < enrollment.dueAt) {
      return Object.freeze({ occurrenceID: enrollment.occurrenceID, state: 'waiting', runKey: null });
    }
    let epoch;
    try {
      epoch = runMode.begin();
    } catch (error) {
      if (error instanceof RunModeError && error.code === 'RUN_MODE_PAUSED') {
        return Object.freeze({ occurrenceID: enrollment.occurrenceID, state: 'paused', runKey: null });
      }
      throw error;
    }
    let won;
    try {
      won = writeStart(enrollment, epoch);
    } catch (error) {
      if (error instanceof RunModeError && error.code === 'RUN_MODE_PAUSED') {
        return Object.freeze({ occurrenceID: enrollment.occurrenceID, state: 'paused', runKey: null });
      }
      throw error;
    }
    if (!won) return projectState(enrollment);
    // Exactly one scheduled claim call for the single invocation that durably
    // inserted the start, with the synchronous transaction hooks. If it
    // fails, the start stays durable and nothing here retries it.
    const expectedHash = enrollmentHash(enrollment);
    try {
      await claimScheduled(
        { goal_id: enrollment.goalID, job_id: enrollment.jobID, worker: enrollment.worker },
        enrollment.manager,
        {
          epoch,
          bind: ref => bindScheduled(ref, epoch, expectedHash),
          verify: ref => verifyScheduled(ref, epoch, expectedHash),
        },
      );
    } catch (error) {
      if (error instanceof ManagerControlError) recordRefusalIfUnbound(enrollment, error);
      // Any other failure stays start-only: attention, never retried.
    }
    return projectState(enrollment);
  }

  // ---- read ----

  function read() {
    const enrollment = enrollmentForAction();
    if (enrollment === null) return null;
    return projectState(enrollment);
  }

  return Object.freeze({ tick, read });
}

// Organization shared work queue for Session Crew (checkpoint 11, core lane).
//
// This module is a source library only. It owns the persisted organization
// queue catalog for one exact trusted location: an additive bounded job
// catalog, an immutable one-per-job claim with a reserved run-owned dispatch
// key, and an immutable release proof. It does not register tools, resolve
// live host identities itself, dispatch provider turns, or grant any worker
// authority beyond what the existing goal domain and the existing assignment
// transport already decide. The trusted assembly injects the database
// handle, the already-canonicalized scope for this exact location, the
// synchronous goal authorization seam, the native locality adapters, the
// idle projection hook, the existing assignment run adapter and the run
// mode policy.
//
// Authority and concurrency contract:
// - The acting session identity comes only from host-own-data
//   call.sessionID and is rechecked natively (exists, not archived, exact
//   project AND location AND root) asynchronously outside every
//   transaction; after any target await, the acting session's locality is
//   the last native read.
// - `authorizeGoal(goalID, actor)` is the only synchronous trusted hook for
//   goal authority. It resolves the existing goal lookup and ledger checks
//   and returns an owner/delegate truthy string or null. It is always
//   called inside the queue's own SQLite snapshot, in enqueue, list, the
//   claim reservation transaction, the submit commit guard and the release
//   transaction, so a pause/revoke/retirement between preflight and commit
//   is caught at the commit boundary. It never grants native work
//   authority.
// - A claim is reserved by a synchronous SQLite compare-and-reserve
//   transaction (BEGIN IMMEDIATE): goal authority, exact active worker
//   ownership from main.workers, the per-project durable slot cap and the
//   one-held-slot-per-worker rule are all checked inside that one
//   transaction. The immutable unique claim per job serializes an owner
//   and a delegate racing on separate connections: exactly one reservation
//   wins, and only the invocation that durably inserted the claim ever
//   initiates the run adapter submit, exactly once. No awaited native or
//   plugin callback ever runs inside a transaction.
// - The submit commit guard (the run adapter checkDispatch seam) is a pure
//   synchronous guard over SQLite reads and the synchronous trusted hooks:
//   the queue run mode epoch, the pinned claiming manager's exact native
//   location, the claimed worker's exact native location on the real native
//   objects supplied by the adapter ({ managerInfo, workerInfo }), current
//   goal authority, the exact main.workers ledger owner/status, and the
//   intact exact reservation. A worker that moves to another location
//   during the adapter's native submit lookups fails closed here.
// - Releasing capacity requires an exact applied terminal submission on
//   the reserved key (assignment admitted, submission nonempty with
//   reportID/createdAt) plus a fresh trusted native idle projection at or
//   after the report createdAt, re-proven inside the release transaction
//   after the native awaits. Nothing else releases a slot: not close, not
//   apparent idle alone, not archive, revoke, retirement, failure,
//   timeout, status change or an unexpected report. There is no
//   expiry-based release, no automatic requeue and no resend for unknown
//   outcomes; those stay held and require explicit escalation.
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
//   crew_org_queue_slot_policy  one row per native project: the durable cap.
//   crew_org_queue_jobs        the queued work definition (the "queued" fact).
//   crew_org_queue_claims       the one-per-job reservation (the "claimed"
//                               fact) with the reserved run key.
//   crew_org_queue_releases    the proven release record (append-only).
// The admission fact is never persisted by this module: it is read from the
// existing assignment outbox through the run adapter lookup seam.
//
// Reported job state is derived, never stored:
//   queued    no claim row exists for the job.
//   attention claim exists but no assignment attempt is recoverable for the
//             reserved key, or the admission failed, was superseded or is
//             otherwise uncertain. The slot stays held.
//   pending   claim exists and the reserved key resolves to a durable
//             assignment attempt whose mail admission is still pending.
//   admitted  claim exists and the reserved key resolves to an attempt
//             whose mail admission is admitted. The slot stays held until a
//             proven reconcile.
//   released  an immutable release row exists for the job.
//
// Error codes (all ManagerControlError unless noted):
//   ORG_QUEUE_INVALID_INPUT          malformed input record, key, bound or
//                                    unicode violation (rejected, never
//                                    truncated).
//   ORG_QUEUE_ACTOR_INVALID          the actor is not an exact host session ID.
//   ORG_QUEUE_ACTOR_NOT_LOCAL        the actor's last native read left this
//                                    exact project/location.
//   ORG_QUEUE_UNAVAILABLE            indistinguishable refusal for a missing,
//                                    foreign or unauthorized target.
//   ORG_QUEUE_IDEMPOTENCY_CONFLICT   enqueue key replay with a different
//                                    payload.
//   ORG_QUEUE_JOB_ALREADY_CLAIMED    the job already holds an immutable claim.
//   ORG_QUEUE_SLOTS_FULL             the durable per-project cap is held.
//   ORG_QUEUE_WORKER_BUSY            the worker already holds a queue slot.
//   ORG_QUEUE_RELEASE_UNPROVEN       reconcile could not prove an exact
//                                    admitted applied terminal submission
//                                    plus post-submission idle; nothing was
//                                    released.
//   ORG_QUEUE_DISPATCH_UNQUALIFIED   the synchronous submit commit guard
//                                    refused; no assignment was created.
//   ORG_QUEUE_SLOT_POLICY_CONFLICT   a second configuration for the same
//                                    project with a different limit refused.
//   ORG_QUEUE_SCHEMA_INVALID         missing, partial or malformed catalog.
//   ORG_QUEUE_NOT_INITIALIZED       the catalog or slot policy is absent.
//   TypeError                       malformed factory options (not a control
//                                    error; the instance never exists).
//
// Reserved names: the four tables above, the idx_crew_org_queue* indexes and
// the reserved assignment key prefix run_orgqueue_ (exported as
// ORG_QUEUE_RUN_KEY_PREFIX), disjoint from every other run-owned key.
import { createHash, randomUUID } from 'node:crypto';
import { types } from 'node:util';
import { ManagerControlError } from '../manager-controls.js';
import { getOrganizationBudgetHost, projectHasOrganizationBudget } from './budget.js';

const POLICY_TABLE = 'crew_org_queue_slot_policy';
const JOBS_TABLE = 'crew_org_queue_jobs';
const CLAIMS_TABLE = 'crew_org_queue_claims';
const RELEASES_TABLE = 'crew_org_queue_releases';

const POLICY_TRIGGER_UPDATE = `${POLICY_TABLE}_immutable_update`;
const POLICY_TRIGGER_DELETE = `${POLICY_TABLE}_immutable_delete`;
const JOBS_TRIGGER_UPDATE = `${JOBS_TABLE}_immutable_update`;
const JOBS_TRIGGER_DELETE = `${JOBS_TABLE}_immutable_delete`;
const CLAIMS_TRIGGER_UPDATE = `${CLAIMS_TABLE}_immutable_update`;
const CLAIMS_TRIGGER_DELETE = `${CLAIMS_TABLE}_immutable_delete`;
const RELEASES_TRIGGER_UPDATE = `${RELEASES_TABLE}_immutable_update`;
const RELEASES_TRIGGER_DELETE = `${RELEASES_TABLE}_immutable_delete`;

export const ORG_QUEUE_TABLE_NAMES = Object.freeze([POLICY_TABLE, JOBS_TABLE, CLAIMS_TABLE, RELEASES_TABLE]);
export const ORG_QUEUE_RUN_KEY_PREFIX = 'run_orgqueue_';

const POLICY_TABLE_DDL = `
  CREATE TABLE main.${POLICY_TABLE} (
    project_id TEXT NOT NULL,
    max_slots INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_id)
  )
`;
const EXPECTED_POLICY_TABLE_DDL = `
  CREATE TABLE ${POLICY_TABLE} (
    project_id TEXT NOT NULL,
    max_slots INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_id)
  )
`;
const JOBS_TABLE_DDL = `
  CREATE TABLE main.${JOBS_TABLE} (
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
  )
`;
const EXPECTED_JOBS_TABLE_DDL = `
  CREATE TABLE ${JOBS_TABLE} (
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
  )
`;
const CLAIMS_TABLE_DDL = `
  CREATE TABLE main.${CLAIMS_TABLE} (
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
const EXPECTED_CLAIMS_TABLE_DDL = `
  CREATE TABLE ${CLAIMS_TABLE} (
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
const RELEASES_TABLE_DDL = `
  CREATE TABLE main.${RELEASES_TABLE} (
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
const EXPECTED_RELEASES_TABLE_DDL = `
  CREATE TABLE ${RELEASES_TABLE} (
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

function immutableTriggerDDL(table, name) {
  return [
    `CREATE TRIGGER main.${name}\n  BEFORE UPDATE ON main.${table}\n  BEGIN\n    SELECT RAISE(ABORT, 'crew organization queue records are immutable');\n  END`,
    `CREATE TRIGGER main.${name}\n  BEFORE DELETE ON main.${table}\n  BEGIN\n    SELECT RAISE(ABORT, 'crew organization queue records are immutable');\n  END`,
  ];
}

const EXPECTED_IMMUTABLE_TRIGGER_DDL = (table, name) => `
  CREATE TRIGGER ${name}
  BEFORE ${name.endsWith('_delete') ? 'DELETE' : 'UPDATE'} ON main.${table}
  BEGIN
    SELECT RAISE(ABORT, 'crew organization queue records are immutable');
  END
`;

// SQLite REPLACE bypasses DELETE triggers when recursive_triggers is off.
// Cover every unique key at INSERT time, not just each table's primary key.
const IMMUTABLE_INSERT_PREDICATES = Object.freeze({
  [POLICY_TABLE]: 'project_id=NEW.project_id',
  [JOBS_TABLE]: 'job_id=NEW.job_id OR (goal_id=NEW.goal_id AND manager_session=NEW.manager_session AND idempotency_key=NEW.idempotency_key)',
  [CLAIMS_TABLE]: 'job_id=NEW.job_id OR run_key=NEW.run_key',
  [RELEASES_TABLE]: 'job_id=NEW.job_id',
});
const immutableInsertName = table => `${table}_immutable_insert`;
const immutableInsertDDL = (table, qualifier = '') => `
  CREATE TRIGGER ${qualifier}${immutableInsertName(table)}
  BEFORE INSERT ON main.${table}
  WHEN EXISTS (SELECT 1 FROM main.${table} prior WHERE ${IMMUTABLE_INSERT_PREDICATES[table]})
  BEGIN
    SELECT RAISE(ABORT, 'crew organization queue records are immutable');
  END
`;

const POLICY_IMMUTABLE_UPDATE_DDL = immutableTriggerDDL(POLICY_TABLE, POLICY_TRIGGER_UPDATE)[0];
const POLICY_IMMUTABLE_DELETE_DDL = immutableTriggerDDL(POLICY_TABLE, POLICY_TRIGGER_DELETE)[1];
const JOBS_IMMUTABLE_UPDATE_DDL = immutableTriggerDDL(JOBS_TABLE, JOBS_TRIGGER_UPDATE)[0];
const JOBS_IMMUTABLE_DELETE_DDL = immutableTriggerDDL(JOBS_TABLE, JOBS_TRIGGER_DELETE)[1];
const CLAIMS_IMMUTABLE_UPDATE_DDL = immutableTriggerDDL(CLAIMS_TABLE, CLAIMS_TRIGGER_UPDATE)[0];
const CLAIMS_IMMUTABLE_DELETE_DDL = immutableTriggerDDL(CLAIMS_TABLE, CLAIMS_TRIGGER_DELETE)[1];
const RELEASES_IMMUTABLE_UPDATE_DDL = immutableTriggerDDL(RELEASES_TABLE, RELEASES_TRIGGER_UPDATE)[0];
const RELEASES_IMMUTABLE_DELETE_DDL = immutableTriggerDDL(RELEASES_TABLE, RELEASES_TRIGGER_DELETE)[1];

const EXPECTED_POLICY_COLUMNS = Object.freeze([
  Object.freeze({ name: 'project_id', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'max_slots', type: 'INTEGER', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'created_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);
const EXPECTED_JOBS_COLUMNS = Object.freeze([
  Object.freeze({ name: 'job_id', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'goal_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'project_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'directory', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'manager_session', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'text', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'idempotency_key', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'payload_hash', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'created_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);
const EXPECTED_CLAIMS_COLUMNS = Object.freeze([
  Object.freeze({ name: 'job_id', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'goal_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'project_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'manager_session', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'worker_session', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'run_key', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'created_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);
const EXPECTED_RELEASES_COLUMNS = Object.freeze([
  Object.freeze({ name: 'job_id', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'goal_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'manager_session', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'worker_session', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'run_key', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'assignment_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'attempt_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'report_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'report_created_at', type: 'INTEGER', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'released_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);

const UUID_SUFFIX = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const GOAL_ID = new RegExp(`^goal_${UUID_SUFFIX}$`);
const JOB_ID = new RegExp(`^job_${UUID_SUFFIX}$`);
const SESSION_ID = /^ses_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const ENQUEUE_KEYS = Object.freeze(['goal_id', 'text', 'idempotency_key']);
const LIST_KEYS = Object.freeze(['goal_id', 'limit', 'after']);
const CLAIM_KEYS = Object.freeze(['goal_id', 'job_id', 'worker']);
const RECONCILE_KEYS = Object.freeze(['goal_id', 'job_id']);

const MAX_WORK_CHARS = 10_000;
const MAX_KEY_CHARS = 200;
const MAX_DIRECTORY_CHARS = 1024;
const LIST_DEFAULT_LIMIT = 25;
const LIST_MAX_LIMIT = 50;
const MIN_SLOTS = 1;
const MAX_SLOT_LIMIT = 16;

function nowMs() { return Date.now(); }

function newJobID() { return `job_${randomUUID()}`; }
function newRunKey() { return `${ORG_QUEUE_RUN_KEY_PREFIX}${randomUUID()}`; }

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

// ---- errors ----

function controlError(message, code) {
  const error = new ManagerControlError(message);
  if (code) error.code = code;
  return error;
}

function invalid(message) {
  return controlError(message, 'ORG_QUEUE_INVALID_INPUT');
}

// One indistinguishable refusal for every missing, foreign or unauthorized
// target in a mutation: unknown goal or job, goal not authorized to the
// actor, claim reserved by another manager, or a worker the actor does not
// exactly own. Nothing about the target's existence is revealed.
function unavailable() {
  return controlError(
    'No queue job matching that request is available to this session; nothing was changed.',
    'ORG_QUEUE_UNAVAILABLE',
  );
}

function conflict() {
  return controlError(
    'That idempotency key was already used with a different queue job payload; no new job was created.',
    'ORG_QUEUE_IDEMPOTENCY_CONFLICT',
  );
}

function schemaError(detail) {
  return controlError(
    `Session Crew organization queue storage is missing, partial or malformed${detail ? `: ${detail}` : ''}. Explicit initialization in a trusted stage is required; no repair was attempted.`,
    'ORG_QUEUE_SCHEMA_INVALID',
  );
}

function notInitialized() {
  return controlError(
    'Session Crew organization queue storage or its slot policy is not initialized in this mailbox. Initialize it explicitly in a trusted stage.',
    'ORG_QUEUE_NOT_INITIALIZED',
  );
}

function actorNotLocal() {
  return controlError(
    'The acting session does not currently match this exact project and location; no queue state was changed.',
    'ORG_QUEUE_ACTOR_NOT_LOCAL',
  );
}

function slotPolicyConflict() {
  return controlError(
    'This native project already has a persistent queue slot limit; a different limit was refused rather than overriding it.',
    'ORG_QUEUE_SLOT_POLICY_CONFLICT',
  );
}

function slotsFull(cap) {
  return controlError(
    `This native project already holds its persistent queue limit of ${cap} slot(s); no new claim was reserved.`,
    'ORG_QUEUE_SLOTS_FULL',
  );
}

function workerBusy() {
  return controlError(
    'That worker already holds a queue slot; no second slot was reserved for it.',
    'ORG_QUEUE_WORKER_BUSY',
  );
}

function alreadyClaimed() {
  return controlError(
    'That queue job already holds an immutable claim; only the invocation that durably reserved it dispatches it.',
    'ORG_QUEUE_JOB_ALREADY_CLAIMED',
  );
}

function releaseUnproven(detail) {
  return controlError(
    `The queue slot was not released: ${detail} Escalate explicitly; the slot stays held.`,
    'ORG_QUEUE_RELEASE_UNPROVEN',
  );
}

function dispatchRefused(detail) {
  return controlError(
    `Supervised queue dispatch is no longer qualified: ${detail} No assignment was created.`,
    'ORG_QUEUE_DISPATCH_UNQUALIFIED',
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

// ---- transactions (own, synchronous work only; never an await with a lock) ----

function beginOwned(db, mode) {
  try {
    db.exec(`BEGIN ${mode}`);
    return true;
  } catch (error) {
    if (/cannot start a transaction within a transaction/i.test(String(error?.message ?? error))) {
      throw controlError(
        'Session Crew organization queue storage cannot start its own transaction inside another open transaction; no state was changed.',
        'ORG_QUEUE_TRANSACTION_OPEN',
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
  if (policyTable.type !== 'table') throw schemaError('the reserved slot policy name is not a table');
  if (normalizeDDL(policyTable.sql) !== normalizeDDL(EXPECTED_POLICY_TABLE_DDL)) {
    throw schemaError('slot policy table DDL does not match the owned definition');
  }
  assertColumns(db, POLICY_TABLE, EXPECTED_POLICY_COLUMNS);
  assertImmutabilityTriggers(db, POLICY_TABLE, POLICY_TRIGGER_UPDATE, POLICY_TRIGGER_DELETE);

  const jobsTable = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(JOBS_TABLE);
  if (!jobsTable || jobsTable.type !== 'table') throw schemaError('the jobs table is missing');
  if (normalizeDDL(jobsTable.sql) !== normalizeDDL(EXPECTED_JOBS_TABLE_DDL)) {
    throw schemaError('jobs table DDL does not match the owned definition');
  }
  assertColumns(db, JOBS_TABLE, EXPECTED_JOBS_COLUMNS);
  assertImmutabilityTriggers(db, JOBS_TABLE, JOBS_TRIGGER_UPDATE, JOBS_TRIGGER_DELETE);

  const claimsTable = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(CLAIMS_TABLE);
  if (!claimsTable || claimsTable.type !== 'table') throw schemaError('the claims table is missing');
  if (normalizeDDL(claimsTable.sql) !== normalizeDDL(EXPECTED_CLAIMS_TABLE_DDL)) {
    throw schemaError('claims table DDL does not match the owned definition');
  }
  assertColumns(db, CLAIMS_TABLE, EXPECTED_CLAIMS_COLUMNS);
  assertImmutabilityTriggers(db, CLAIMS_TABLE, CLAIMS_TRIGGER_UPDATE, CLAIMS_TRIGGER_DELETE);

  const releasesTable = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(RELEASES_TABLE);
  if (!releasesTable || releasesTable.type !== 'table') throw schemaError('the releases table is missing');
  if (normalizeDDL(releasesTable.sql) !== normalizeDDL(EXPECTED_RELEASES_TABLE_DDL)) {
    throw schemaError('releases table DDL does not match the owned definition');
  }
  assertColumns(db, RELEASES_TABLE, EXPECTED_RELEASES_COLUMNS);
  assertImmutabilityTriggers(db, RELEASES_TABLE, RELEASES_TRIGGER_UPDATE, RELEASES_TRIGGER_DELETE);
}

// All-or-none catalog creation plus the per-project slot policy seed, in one
// owned transaction. A second configuration of the same project with a
// different limit refuses rather than overriding the durable row.
function initializeSchema(db, projectID, maxSlots) {
  let owned = false;
  try {
    owned = beginOwned(db, 'IMMEDIATE');
    const reserved = db.prepare(
      "SELECT name FROM main.sqlite_schema WHERE lower(name) GLOB 'crew_org_queue*' OR lower(name) GLOB 'idx_crew_org_queue*' LIMIT 1"
    ).get();
    if (!reserved) {
      db.exec(POLICY_TABLE_DDL);
      db.exec(POLICY_IMMUTABLE_UPDATE_DDL);
      db.exec(POLICY_IMMUTABLE_DELETE_DDL);
      db.exec(JOBS_TABLE_DDL);
      db.exec(JOBS_IMMUTABLE_UPDATE_DDL);
      db.exec(JOBS_IMMUTABLE_DELETE_DDL);
      db.exec(CLAIMS_TABLE_DDL);
      db.exec(CLAIMS_IMMUTABLE_UPDATE_DDL);
      db.exec(CLAIMS_IMMUTABLE_DELETE_DDL);
      db.exec(RELEASES_TABLE_DDL);
      db.exec(RELEASES_IMMUTABLE_UPDATE_DDL);
      db.exec(RELEASES_IMMUTABLE_DELETE_DDL);
      for (const table of ORG_QUEUE_TABLE_NAMES) db.exec(immutableInsertDDL(table, 'main.'));
      db.exec(`CREATE INDEX main.idx_crew_org_queue_jobs_goal ON ${JOBS_TABLE}(goal_id, job_id)`);
      db.exec(`CREATE INDEX main.idx_crew_org_queue_claims_project ON ${CLAIMS_TABLE}(project_id)`);
      db.exec(`CREATE INDEX main.idx_crew_org_queue_claims_worker ON ${CLAIMS_TABLE}(worker_session)`);
      db.exec(`CREATE INDEX main.idx_crew_org_queue_releases_goal ON ${RELEASES_TABLE}(goal_id)`);
    } else if (!db.prepare('SELECT 1 FROM main.sqlite_schema WHERE name=? AND type=?').get(POLICY_TABLE, 'table')) {
      throw schemaError('the existing catalog is partial or a reserved name is occupied');
    }
    assertSchema(db);
    const policy = slotPolicyRow(db, projectID);
    if (!policy) {
      db.prepare(
        `INSERT INTO main.${POLICY_TABLE} (project_id, max_slots, created_at) VALUES (?,?,?)`
      ).run(projectID, maxSlots, nowMs());
    } else if (policy.max_slots !== maxSlots) {
      throw slotPolicyConflict();
    }
    db.exec('COMMIT');
    owned = false;
  } catch (error) {
    if (owned) rollback(db);
    throw error;
  }
}

// ---- scoped row helpers ----

function slotPolicyRow(db, projectID) {
  try {
    return db.prepare(`SELECT * FROM main.${POLICY_TABLE} WHERE project_id=?`).get(projectID) ?? null;
  } catch (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
}

function slotCap(db, projectID) {
  const policy = slotPolicyRow(db, projectID);
  if (!policy) throw notInitialized();
  const cap = Number(policy.max_slots);
  if (!Number.isInteger(cap) || cap < MIN_SLOTS || cap > MAX_SLOT_LIMIT) {
    throw schemaError('the persistent slot policy limit is not a trusted integer from 1 to 16');
  }
  return cap;
}

function jobRow(db, jobID, goalID) {
  return db.prepare(
    `SELECT * FROM main.${JOBS_TABLE} WHERE job_id=? AND goal_id=?`
  ).get(jobID, goalID) ?? null;
}

function jobRowForReplay(db, goalID, managerSession, idempotencyKey) {
  return db.prepare(
    `SELECT * FROM main.${JOBS_TABLE} WHERE goal_id=? AND manager_session=? AND idempotency_key=?`
  ).get(goalID, managerSession, idempotencyKey) ?? null;
}

function claimRow(db, jobID) {
  return db.prepare(
    `SELECT * FROM main.${CLAIMS_TABLE} WHERE job_id=?`
  ).get(jobID) ?? null;
}

function releaseRow(db, jobID) {
  return db.prepare(
    `SELECT * FROM main.${RELEASES_TABLE} WHERE job_id=?`
  ).get(jobID) ?? null;
}

function activeWorkerLedgerRow(db, workerSession, managerSession) {
  return db.prepare(
    `SELECT 1 FROM main.workers WHERE session_id=? AND manager=? AND status='active' LIMIT 1`
  ).get(workerSession, managerSession) ?? null;
}

// Held means claimed and not yet released. The project cap counts every
// directory of this native project; the worker rule spans the whole queue
// catalog in this mailbox.
function heldSlotCount(db, projectID) {
  return Number(db.prepare(
    `SELECT COUNT(*) n FROM main.${CLAIMS_TABLE} c
      WHERE c.project_id=? AND NOT EXISTS (SELECT 1 FROM main.${RELEASES_TABLE} r WHERE r.job_id=c.job_id)`
  ).get(projectID).n);
}

function workerHoldsSlot(db, workerSession) {
  return Boolean(db.prepare(
    `SELECT 1 FROM main.${CLAIMS_TABLE} c
      WHERE c.worker_session=? AND NOT EXISTS (SELECT 1 FROM main.${RELEASES_TABLE} r WHERE r.job_id=c.job_id)
      LIMIT 1`
  ).get(workerSession));
}

// ---- input readers ----

function readActor(actor) {
  if (typeof actor !== 'string' || actor.length > 128 || !SESSION_ID.test(actor)) {
    throw controlError(
      'The trusted actor must be the exact host-authenticated session ID from host-own-data call.sessionID.',
      'ORG_QUEUE_ACTOR_INVALID',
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

function readWorkerSession(input) {
  if (typeof input.worker !== 'string' || input.worker.length > 128 || !SESSION_ID.test(input.worker)) {
    throw invalid('"worker" must be an exact full worker session ID beginning with ses_.');
  }
  return input.worker;
}

// The work text is stored exactly as it will be dispatched, so the durable
// job definition and the reserved-key submission can never diverge. It is
// trimmed exactly like the run transport's own reader; a whitespace-only
// text is rejected here rather than stranding a slot at claim time.
function readWorkText(input) {
  if (typeof input.text !== 'string' || !input.text.trim()) {
    throw invalid('"text" must be a non-empty string.');
  }
  const text = input.text.trim();
  if (text.length > MAX_WORK_CHARS) {
    throw invalid(`"text" must be at most ${MAX_WORK_CHARS} characters; nothing was truncated or written.`);
  }
  assertUnicode(text, '"text"');
  return text;
}

function readIdempotencyKey(input) {
  if (typeof input.idempotency_key !== 'string' || !input.idempotency_key.trim()) {
    throw invalid('"idempotency_key" must be a non-empty string.');
  }
  const key = input.idempotency_key.trim();
  if (key.length > MAX_KEY_CHARS) {
    throw invalid(`"idempotency_key" must be at most ${MAX_KEY_CHARS} characters.`);
  }
  assertUnicode(key, '"idempotency_key"');
  return key;
}

function readListLimit(input) {
  if (input.limit === undefined) return LIST_DEFAULT_LIMIT;
  const value = input.limit;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > LIST_MAX_LIMIT) {
    throw invalid(`"limit" must be an integer from 1 to ${LIST_MAX_LIMIT}.`);
  }
  return value;
}

function readListAfter(input) {
  if (input.after === undefined || input.after === null) return '';
  if (typeof input.after !== 'string' || !JOB_ID.test(input.after)) {
    throw invalid('"after" must be the exact queue job ID from a previous page.');
  }
  return input.after;
}

// ---- factory ----

const scheduleClaims = new WeakMap();

// This bridge is only available to trusted assembly code holding the actual
// controller. The public queue action cannot supply an epoch or hooks.
export function getOrganizationScheduledClaim(queue) {
  const claim = scheduleClaims.get(queue);
  if (!claim) throw new TypeError('An exact organization queue is required.');
  return claim;
}

export function createOrganizationQueue(options) {
  if (!isPlainObject(options)) throw new TypeError('createOrganizationQueue requires an options object.');
  const record = readRecord(
    options,
    ['db', 'scope', 'authorizeGoal', 'allowSession', 'inspectIdle', 'verifyManagerInfo', 'assignmentAdapter', 'runMode', 'maxSlots', 'initialize', 'budget'],
    'createOrganizationQueue',
  );
  const db = record.db;
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('createOrganizationQueue requires a SQLite database handle.');
  }
  const scope = readRecord(record.scope, ['projectID', 'directory'], 'createOrganizationQueue scope');
  if (typeof scope.projectID !== 'string' || !PROJECT_ID.test(scope.projectID)) {
    throw new TypeError('createOrganizationQueue requires a trusted canonicalized scope.projectID.');
  }
  if (typeof scope.directory !== 'string' || !scope.directory.trim() || scope.directory.length > MAX_DIRECTORY_CHARS ||
      /[\u0000-\u001f\u007f]/.test(scope.directory)) {
    throw new TypeError('createOrganizationQueue requires a trusted canonicalized scope.directory.');
  }
  if (typeof record.authorizeGoal !== 'function') {
    throw new TypeError('createOrganizationQueue requires the trusted synchronous goal authorization seam authorizeGoal(goalID, actor).');
  }
  if (typeof record.allowSession !== 'function') {
    throw new TypeError('createOrganizationQueue requires the trusted native locality adapter allowSession(sessionID).');
  }
  if (typeof record.inspectIdle !== 'function') {
    throw new TypeError('createOrganizationQueue requires the trusted native idle projection inspectIdle(worker, createdAt).');
  }
  if (typeof record.verifyManagerInfo !== 'function') {
    throw new TypeError('createOrganizationQueue requires the trusted synchronous native object check verifyManagerInfo(info, actor).');
  }
  const adapter = record.assignmentAdapter;
  if (!adapter || typeof adapter.checkWorkers !== 'function' ||
      typeof adapter.submit !== 'function' || typeof adapter.lookup !== 'function') {
    throw new TypeError('createOrganizationQueue requires the existing assignment adapter with checkWorkers(), submit() and lookup().');
  }
  const runMode = record.runMode;
  if (!runMode || typeof runMode.begin !== 'function' || typeof runMode.requireEpoch !== 'function') {
    throw new TypeError('createOrganizationQueue requires the run mode policy with begin() and requireEpoch().');
  }
  const maxSlots = record.maxSlots;
  if (typeof maxSlots !== 'number' || !Number.isInteger(maxSlots) || maxSlots < MIN_SLOTS || maxSlots > MAX_SLOT_LIMIT) {
    throw new TypeError(`createOrganizationQueue requires a trusted maxSlots integer from ${MIN_SLOTS} to ${MAX_SLOT_LIMIT}.`);
  }
  let initialize = false;
  if (Object.hasOwn(record, 'initialize')) {
    if (typeof record.initialize !== 'boolean') throw new TypeError('createOrganizationQueue initialize must be a boolean.');
    initialize = record.initialize;
  }
  if (!db.prepare(`SELECT 1 FROM main.sqlite_master WHERE type='table' AND name='workers'`).get()) {
    throw new TypeError('createOrganizationQueue requires the workers table for exact manager/worker authority.');
  }

  const authorizeGoal = record.authorizeGoal;
  const allowSession = record.allowSession;
  const inspectIdle = record.inspectIdle;
  const verifyManagerInfo = record.verifyManagerInfo;
  const assignmentAdapter = adapter;
  const pinnedScope = Object.freeze({ projectID: scope.projectID, directory: scope.directory });
  const budgetHost = Object.hasOwn(record, 'budget')
    ? getOrganizationBudgetHost(record.budget, db, pinnedScope.projectID)
    : null;

  function requireBudgetHost() {
    const policyPresent = projectHasOrganizationBudget(db, pinnedScope.projectID);
    if (policyPresent !== (budgetHost !== null)) {
      throw controlError('This queue requires its exact project budget policy and controller; no work was dispatched.', 'ORG_QUEUE_BUDGET_UNAVAILABLE');
    }
    return budgetHost;
  }
  const budgetRef = (goalID, jobID, manager, worker, runKey) => Object.freeze({
    projectID: pinnedScope.projectID, goalID, jobID, manager, worker, runKey,
  });
  requireBudgetHost();

  if (initialize) {
    initializeSchema(db, pinnedScope.projectID, maxSlots);
  } else {
    assertSchema(db);
    transaction(db, () => {
      const policy = slotPolicyRow(db, pinnedScope.projectID);
      if (!policy) throw notInitialized();
      if (policy.max_slots !== maxSlots) throw slotPolicyConflict();
    }, 'DEFERRED');
  }

  // Trusted async native locality check for one session against this exact
  // location. Always called outside any transaction; never holds a lock
  // across an await.
  async function nativeLocal(sessionID) {
    return (await allowSession(sessionID)) === true;
  }

  async function requireActorLocal(sessionID) {
    if ((await allowSession(sessionID)) !== true) throw actorNotLocal();
  }

  // A trusted authority implementation supplies one of these roles
  // synchronously. A Promise or other unexpected value is not authority.
  function goalAuthorized(goalID, sessionID) {
    const access = authorizeGoal(goalID, sessionID);
    return access === 'owner' || access === 'delegate' ? access : null;
  }

  // ---- derived admission fact (read-only through the run adapter seam) ----

  // A refusal or an unreadable transport for a reserved key is an uncertain
  // outcome, not a missing one: the caller sees state "attention" and the
  // slot stays held.
  function claimLookup(claim) {
    try {
      return assignmentAdapter.lookup({
        manager: claim.manager_session,
        worker: claim.worker_session,
        key: claim.run_key,
        includeSubmission: false,
      });
    } catch (error) {
      if (error instanceof ManagerControlError || isMissingTable(error)) return null;
      throw error;
    }
  }

  function deriveClaimState(lookup) {
    if (!lookup) return 'attention';
    if (lookup.admissionState === 'admitted') return 'admitted';
    if (lookup.admissionState === 'pending') return 'pending';
    return 'attention';
  }

  // Basic result: {jobID,goalID,state,slotHeld}. The exact claimer alone
  // also sees assignmentID/attemptID, and only once the reserved key is
  // proven to resolve (or the release is recorded).
  function jobResult(job, actor) {
    const claim = claimRow(db, job.job_id);
    const release = claim ? releaseRow(db, job.job_id) : null;
    const lookup = claim && !release ? claimLookup(claim) : null;
    let state = 'queued';
    if (release) state = 'released';
    else if (claim) state = deriveClaimState(lookup);
    const result = { jobID: job.job_id, goalID: job.goal_id, state, slotHeld: Boolean(claim && !release) };
    if (claim && actor === claim.manager_session && (release || lookup)) {
      result.assignmentID = release ? release.assignment_id : lookup.assignmentID;
      result.attemptID = release ? release.attempt_id : lookup.attemptID;
    }
    return Object.freeze(result);
  }

  // ---- synchronous submit commit guard (the run adapter checkDispatch seam) ----

  // Pure commit guard: SQLite reads and the synchronous trusted hooks only,
  // invoked by the run adapter inside its own BEGIN IMMEDIATE with the real
  // native objects it just read. Both the pinned claiming manager and the
  // claimed worker must still match this exact project, location and root;
  // a worker that moved during the adapter's native lookups fails closed.
  function makeDispatchGuard({ sessionID, goalID, jobID, worker, runKey, epoch, scheduled }) {
    return function checkDispatch(native) {
      if (!native || typeof native !== 'object' || types.isProxy(native)) {
        throw dispatchRefused('the run adapter did not supply its native session objects.');
      }
      if (native.managerInfo === undefined || native.workerInfo === undefined) {
        throw dispatchRefused('the run adapter commit guard is missing the manager or worker native object.');
      }
      runMode.requireEpoch(epoch);
      if (!verifyManagerInfo(native.managerInfo, sessionID)) {
        throw dispatchRefused('the claiming manager no longer matches this exact project, location and root.');
      }
      if (!verifyManagerInfo(native.workerInfo, worker)) {
        throw dispatchRefused('the claimed worker no longer matches this exact project, location and root.');
      }
      if (!goalAuthorized(goalID, sessionID)) {
        throw dispatchRefused('goal authority for this queue job changed before dispatch.');
      }
      if (!activeWorkerLedgerRow(db, worker, sessionID)) {
        throw dispatchRefused('the claimed worker is no longer an exact active worker of the claiming manager.');
      }
      const claim = claimRow(db, jobID);
      if (!claim || claim.manager_session !== sessionID ||
          claim.worker_session !== worker || claim.run_key !== runKey) {
        throw dispatchRefused('the exact queue reservation is no longer intact.');
      }
      if (releaseRow(db, jobID)) {
        throw dispatchRefused('the queue job is already released.');
      }
      const budget = requireBudgetHost();
      if (budget && budget.verifyReservation(budgetRef(goalID, jobID, sessionID, worker, runKey)) !== true) {
        throw dispatchRefused('the exact project budget reservation is not current.');
      }
      if (scheduled && scheduled.verify(budgetRef(goalID, jobID, sessionID, worker, runKey)) !== true) {
        throw dispatchRefused('the exact schedule binding is not current.');
      }
      return true;
    };
  }

  // ---- release proof ----

  // Only an exact applied terminal submission on the reserved key proves
  // completion: the lookup seam with includeSubmission already requires the
  // current attempt, an applied submitted report and a nonempty body, and
  // the admission fact must be "admitted" at the same read.
  function readReleaseProof(lookup) {
    if (!lookup || lookup.admissionState !== 'admitted') {
      throw releaseUnproven('the queue admission is not currently proven admitted.');
    }
    const submission = lookup.submission;
    if (!submission || typeof submission !== 'object') {
      throw releaseUnproven('no applied terminal submission is recorded for the reserved key.');
    }
    if (typeof submission.text !== 'string' || submission.text.length === 0) {
      throw releaseUnproven('the applied terminal submission is empty.');
    }
    if (typeof submission.reportID !== 'string' || !submission.reportID) {
      throw releaseUnproven('the applied terminal submission has no report ID.');
    }
    if (!Number.isSafeInteger(submission.createdAt) || submission.createdAt < 0) {
      throw releaseUnproven('the applied terminal submission has no report timestamp.');
    }
    return {
      assignmentID: lookup.assignmentID,
      attemptID: lookup.attemptID,
      reportID: submission.reportID,
      reportCreatedAt: submission.createdAt,
    };
  }

  function lookupForProof(claim) {
    return assignmentAdapter.lookup({
      manager: claim.manager_session,
      worker: claim.worker_session,
      key: claim.run_key,
      includeSubmission: true,
    });
  }

  // ---- enqueue ----

  async function enqueue(input, actor) {
    const sessionID = readActor(actor);
    const value = readRecord(input, ENQUEUE_KEYS, 'queue enqueue');
    const goalID = readGoalIDValue(value.goal_id, 'goal_id');
    const text = readWorkText(value);
    const idempotencyKey = readIdempotencyKey(value);
    await requireActorLocal(sessionID);
    const payloadHash = sha256(JSON.stringify({ v: 1, text }));
    return transaction(db, () => {
      if (!goalAuthorized(goalID, sessionID)) throw unavailable();
      const existing = jobRowForReplay(db, goalID, sessionID, idempotencyKey);
      if (existing) {
        if (existing.payload_hash === payloadHash) return jobResult(existing, sessionID);
        throw conflict();
      }
      const jobID = newJobID();
      try {
        db.prepare(
          `INSERT INTO main.${JOBS_TABLE}
             (job_id, goal_id, project_id, directory, manager_session, text, idempotency_key, payload_hash, created_at)
           VALUES (?,?,?,?,?,?,?,?,?)`
        ).run(jobID, goalID, pinnedScope.projectID, pinnedScope.directory, sessionID, text, idempotencyKey, payloadHash, nowMs());
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        const raced = jobRowForReplay(db, goalID, sessionID, idempotencyKey);
        if (raced && raced.payload_hash === payloadHash) return jobResult(raced, sessionID);
        throw conflict();
      }
      return Object.freeze({ jobID, goalID, state: 'queued', slotHeld: false });
    });
  }

  // ---- list ----

  async function list(input, actor) {
    const sessionID = readActor(actor);
    const value = readRecord(input, LIST_KEYS, 'queue list');
    const goalID = readGoalIDValue(value.goal_id, 'goal_id');
    const limit = readListLimit(value);
    const after = readListAfter(value);
    // An actor outside this exact native project and location is refused
    // (null), indistinguishable from an unavailable scope.
    if (!(await nativeLocal(sessionID))) return null;
    return transaction(db, () => {
      if (!goalAuthorized(goalID, sessionID)) return null;
      const rows = db.prepare(
        `SELECT * FROM main.${JOBS_TABLE} WHERE goal_id=? AND job_id>? ORDER BY job_id ASC LIMIT ?`
      ).all(goalID, after, limit + 1);
      const items = rows.slice(0, limit).map(job => jobResult(job, sessionID));
      const nextAfter = rows.length > limit && items.length ? items[items.length - 1].jobID : null;
      return Object.freeze({ items: Object.freeze(items), nextAfter });
    }, 'DEFERRED');
  }

  // ---- claim ----

  async function claimInternal(input, actor, scheduled) {
    const sessionID = readActor(actor);
    const value = readRecord(input, CLAIM_KEYS, 'queue claim');
    const goalID = readGoalIDValue(value.goal_id, 'goal_id');
    const jobID = readJobIDValue(value.job_id, 'job_id');
    const worker = readWorkerSession(value);
    // A pause/resume during any native lookup invalidates this invocation,
    // even when both the first and final observations say active.
    const epoch = scheduled ? scheduled.epoch : runMode.begin();
    if (scheduled) runMode.requireEpoch(epoch);
    await requireActorLocal(sessionID);
    // Exact worker ownership and same-project native checks, including the
    // adapter's own post-read ledger identity recheck.
    await assignmentAdapter.checkWorkers({ manager: sessionID, workers: [worker] });
    if (!(await nativeLocal(worker))) throw unavailable();
    // Last native read of the acting session before the reservation.
    await requireActorLocal(sessionID);
    // Queue run mode fence: an active epoch is required before the claim,
    // and re-required inside the reservation transaction and the submit
    // commit guard.
    let reserved;
    try {
      reserved = transaction(db, () => {
        runMode.requireEpoch(epoch);
        if (!goalAuthorized(goalID, sessionID)) throw unavailable();
        const job = jobRow(db, jobID, goalID);
        if (!job) throw unavailable();
        if (claimRow(db, jobID)) throw alreadyClaimed();
        // Serial ledger recheck under the write transaction: checkWorkers
        // snapshots can be stale across its native awaits.
        if (!activeWorkerLedgerRow(db, worker, sessionID)) throw unavailable();
        const cap = slotCap(db, pinnedScope.projectID);
        if (heldSlotCount(db, pinnedScope.projectID) >= cap) throw slotsFull(cap);
        if (workerHoldsSlot(db, worker)) throw workerBusy();
        const budget = requireBudgetHost();
        const runKey = newRunKey();
        db.prepare(
          `INSERT INTO main.${CLAIMS_TABLE}
             (job_id, goal_id, project_id, manager_session, worker_session, run_key, created_at)
           VALUES (?,?,?,?,?,?,?)`
        ).run(jobID, goalID, pinnedScope.projectID, sessionID, worker, runKey, nowMs());
        // One atomic hold with the claim. If the budget refuses, the same
        // transaction rolls the claim back; no capacity or mail is consumed.
        const ref = budgetRef(goalID, jobID, sessionID, worker, runKey);
        if (budget) budget.reserveForClaim(ref);
        if (scheduled && scheduled.bind(ref) !== true) throw dispatchRefused('the exact schedule could not be bound to the queue reservation.');
        return { job, runKey, epoch };
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw alreadyClaimed();
      throw error;
    }
    // Exactly one submit for the single invocation that durably inserted
    // the claim, outside any transaction. If it throws, the reservation is
    // durable, the job reads "attention" and stays held, and nothing here
    // retries, requeues or resends it.
    await assignmentAdapter.submit(
      { manager: sessionID, worker, key: reserved.runKey, text: reserved.job.text },
      epoch,
      makeDispatchGuard({ sessionID, goalID, jobID, worker, runKey: reserved.runKey, epoch, scheduled }),
    );
    return jobResult(reserved.job, sessionID);
  }

  // ---- reconcile ----

  async function reconcile(input, actor) {
    const sessionID = readActor(actor);
    const value = readRecord(input, RECONCILE_KEYS, 'queue reconcile');
    const goalID = readGoalIDValue(value.goal_id, 'goal_id');
    const jobID = readJobIDValue(value.job_id, 'job_id');
    await requireActorLocal(sessionID);
    const opened = transaction(db, () => {
      if (!goalAuthorized(goalID, sessionID)) throw unavailable();
      const job = jobRow(db, jobID, goalID);
      if (!job) throw unavailable();
      const claim = claimRow(db, jobID);
      if (!claim || claim.manager_session !== sessionID) throw unavailable();
      if (releaseRow(db, jobID)) return { replay: true, job };
      if (!activeWorkerLedgerRow(db, claim.worker_session, sessionID)) throw unavailable();
      return { replay: false, job, claim };
    }, 'DEFERRED');
    if (opened.replay) return jobResult(opened.job, sessionID);
    const claim = opened.claim;
    // Exact terminal submission proof, read outside the transaction.
    const before = readReleaseProof(lookupForProof(claim));
    // Trusted native idle projection: fresh actual idle at or after the
    // report createdAt and no later busy. Admitted-and-idle is the only
    // release proof in this slice.
    const idle = await inspectIdle(claim.worker_session, before.reportCreatedAt);
    if (idle !== true) {
      throw releaseUnproven('the worker is not proven idle after the exact reported submission.');
    }
    // Last native read of the acting session after the target awaits.
    await requireActorLocal(sessionID);
    return transaction(db, () => {
      if (!goalAuthorized(goalID, sessionID)) throw unavailable();
      const job = jobRow(db, jobID, goalID);
      const current = claimRow(db, jobID);
      if (!job || !current || current.manager_session !== sessionID ||
          current.worker_session !== claim.worker_session || current.run_key !== claim.run_key) {
        throw unavailable();
      }
      if (!activeWorkerLedgerRow(db, current.worker_session, sessionID)) throw unavailable();
      if (releaseRow(db, jobID)) return jobResult(job, sessionID);
      // Ownership, the same exact assignment/attempt and the same report
      // ID/timestamp are rechecked inside this BEGIN IMMEDIATE, after the
      // native awaits, before the immutable release row is written.
      const after = readReleaseProof(lookupForProof(current));
      if (after.assignmentID !== before.assignmentID || after.attemptID !== before.attemptID ||
          after.reportID !== before.reportID || after.reportCreatedAt !== before.reportCreatedAt) {
        throw releaseUnproven('the terminal submission changed between the idle proof and the release transaction.');
      }
      db.prepare(
        `INSERT INTO main.${RELEASES_TABLE}
           (job_id, goal_id, manager_session, worker_session, run_key,
            assignment_id, attempt_id, report_id, report_created_at, released_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`
      ).run(jobID, goalID, current.manager_session, current.worker_session, current.run_key,
        after.assignmentID, after.attemptID, after.reportID, after.reportCreatedAt, nowMs());
      return jobResult(job, sessionID);
    });
  }

  const controller = Object.freeze({ enqueue, list, claim: (input, actor) => claimInternal(input, actor, null), reconcile });
  scheduleClaims.set(controller, (input, actor, hooks) => {
    const { epoch, bind, verify } = readRecord(hooks, ['epoch', 'bind', 'verify'], 'schedule claim hooks');
    if (typeof epoch !== 'string' || typeof bind !== 'function' || typeof verify !== 'function') {
      throw new TypeError('Schedule claims need a trusted epoch and synchronous binding hooks.');
    }
    return claimInternal(input, actor, Object.freeze({ epoch, bind, verify }));
  });
  return controller;
}

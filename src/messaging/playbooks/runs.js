// Scoped playbook run controller for Session Crew (checkpoint 5).
//
// This module is a source library only. It owns the persisted run metadata and
// the single dispatch claim for one prepared text plan. It does not register
// tools, resolve live host identities itself, or grant any authority. The host
// adapter injects a trusted `resolveScope(call)`, an existing database, the
// scoped playbook library and the existing assignment adapter.
//
// Prepare pins exact team/workflow revisions and stores bounded immutable run
// metadata. It never creates an assignment, outbox row, mail or durable claim,
// and it is allowed while the run mode is paused. Explicit advance is the only
// dispatch path: it captures the active-mode epoch, commits a unique durable
// claim before submit, and never resends a persisted claim, even when the
// submit receipt is missing or the call threw. Reading or advancing an already
// claimed run only looks up the exact assignment by the reserved key.
//
// The DDL checks and immutability triggers defend against ordinary application
// writes and accidental schema drift. They are not a security boundary against
// a privileged database process that can drop or redefine schema.
import { createHash, randomUUID } from 'node:crypto';
import { types } from 'node:util';
import { ManagerControlError } from '../manager-controls.js';

const RUNS_TABLE = 'crew_playbook_runs';
const DISPATCH_TABLE = 'crew_playbook_run_dispatch';
const TRIGGER_UPDATE = 'crew_playbook_runs_immutable_update';
const TRIGGER_DELETE = 'crew_playbook_runs_immutable_delete';

const MAX_IDEMPOTENCY_KEY_CHARS = 120;
const MAX_BRIEF_BYTES = 10_000;
const MAX_INSTRUCTION_BYTES = 8 * 1024;
const MAX_RUN_ID_CHARS = 64;
const CLAIM_LEASE_MS = 30_000;
const CLAIM_KEY_PREFIX = 'run_playbook_';

const RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const SLUG = /^[a-z][a-z0-9_-]{0,31}$/;
const SESSION_ID = /^ses_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const RUN_ID = /^pbrun_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const PREPARE_KEYS = ['team', 'workflow', 'worker', 'idempotency_key', 'brief'];
const RUN_ACTION_KEYS = ['run_id'];

const RUNS_TABLE_DDL = `
  CREATE TABLE main.${RUNS_TABLE} (
    id TEXT NOT NULL,
    manager_session TEXT NOT NULL,
    project_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    team_id TEXT NOT NULL,
    team_revision INTEGER NOT NULL,
    team_digest TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    workflow_revision INTEGER NOT NULL,
    workflow_digest TEXT NOT NULL,
    worker TEXT NOT NULL,
    role_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    instructions TEXT NOT NULL,
    brief TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (id),
    UNIQUE (manager_session, project_id, idempotency_key)
  )
`;
const EXPECTED_RUNS_TABLE_DDL = `
  CREATE TABLE ${RUNS_TABLE} (
    id TEXT NOT NULL,
    manager_session TEXT NOT NULL,
    project_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    team_id TEXT NOT NULL,
    team_revision INTEGER NOT NULL,
    team_digest TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    workflow_revision INTEGER NOT NULL,
    workflow_digest TEXT NOT NULL,
    worker TEXT NOT NULL,
    role_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    instructions TEXT NOT NULL,
    brief TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (id),
    UNIQUE (manager_session, project_id, idempotency_key)
  )
`;
const DISPATCH_TABLE_DDL = `
  CREATE TABLE main.${DISPATCH_TABLE} (
    run_id TEXT NOT NULL PRIMARY KEY,
    claim_key TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL,
    body TEXT NOT NULL,
    body_sha256 TEXT NOT NULL,
    assignment_id TEXT,
    attempt_id TEXT,
    work_state TEXT,
    admission_state TEXT,
    last_error TEXT,
    lease_until INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )
`;
const EXPECTED_DISPATCH_TABLE_DDL = `
  CREATE TABLE ${DISPATCH_TABLE} (
    run_id TEXT NOT NULL PRIMARY KEY,
    claim_key TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL,
    body TEXT NOT NULL,
    body_sha256 TEXT NOT NULL,
    assignment_id TEXT,
    attempt_id TEXT,
    work_state TEXT,
    admission_state TEXT,
    last_error TEXT,
    lease_until INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )
`;
const TRIGGER_UPDATE_DDL = `
  CREATE TRIGGER main.${TRIGGER_UPDATE}
  BEFORE UPDATE ON main.${RUNS_TABLE}
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook runs are immutable');
  END
`;
const TRIGGER_DELETE_DDL = `
  CREATE TRIGGER main.${TRIGGER_DELETE}
  BEFORE DELETE ON main.${RUNS_TABLE}
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook runs are immutable');
  END
`;
const EXPECTED_TRIGGER_UPDATE_DDL = `
  CREATE TRIGGER ${TRIGGER_UPDATE}
  BEFORE UPDATE ON main.${RUNS_TABLE}
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook runs are immutable');
  END
`;
const EXPECTED_TRIGGER_DELETE_DDL = `
  CREATE TRIGGER ${TRIGGER_DELETE}
  BEFORE DELETE ON main.${RUNS_TABLE}
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook runs are immutable');
  END
`;

const EXPECTED_RUNS_COLUMNS = Object.freeze([
  Object.freeze({ name: 'id', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'manager_session', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'project_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'idempotency_key', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'payload_hash', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'team_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'team_revision', type: 'INTEGER', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'team_digest', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'workflow_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'workflow_revision', type: 'INTEGER', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'workflow_digest', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'worker', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'role_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'step_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'instructions', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'brief', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'created_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);
const EXPECTED_DISPATCH_COLUMNS = Object.freeze([
  Object.freeze({ name: 'run_id', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'claim_key', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'state', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'body', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'body_sha256', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'assignment_id', type: 'TEXT', notnull: 0, pk: 0 }),
  Object.freeze({ name: 'attempt_id', type: 'TEXT', notnull: 0, pk: 0 }),
  Object.freeze({ name: 'work_state', type: 'TEXT', notnull: 0, pk: 0 }),
  Object.freeze({ name: 'admission_state', type: 'TEXT', notnull: 0, pk: 0 }),
  Object.freeze({ name: 'last_error', type: 'TEXT', notnull: 0, pk: 0 }),
  Object.freeze({ name: 'lease_until', type: 'INTEGER', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'created_at', type: 'INTEGER', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'updated_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);

function controlError(message, code) {
  const error = new ManagerControlError(message);
  if (code) error.code = code;
  return error;
}

function invalid(message) {
  return controlError(message, 'PLAYBOOK_RUN_INVALID_INPUT');
}

function notFound() {
  return controlError(
    'No playbook run with that exact run ID belongs to this manager; no run state was returned or changed.',
    'PLAYBOOK_RUN_NOT_FOUND',
  );
}

function idempotencyConflict() {
  return controlError(
    'That idempotency key was already used with a different playbook run payload; no new run was prepared.',
    'PLAYBOOK_RUN_IDEMPOTENCY_CONFLICT',
  );
}

function drift() {
  return controlError(
    'The stored playbook run failed integrity validation; no repair was attempted and no work was dispatched.',
    'PLAYBOOK_RUN_STORED_DRIFT',
  );
}

function unsupportedPlan(detail) {
  return controlError(
    `This slice runs exactly one work step with text output, no dependencies and an exactly bound team role${detail ? `: ${detail}` : ''}. No run was prepared.`,
    'PLAYBOOK_RUN_UNSUPPORTED_PLAN',
  );
}

function unknownRevision() {
  return controlError(
    'The pinned team or workflow revision was not found in this manager and project scope; no run was prepared.',
    'PLAYBOOK_RUN_UNKNOWN_REVISION',
  );
}

function schemaError(detail) {
  return controlError(
    `Session Crew playbook run storage is missing, partial or malformed${detail ? `: ${detail}` : ''}. Explicit initialization in a trusted stage is required; no repair was attempted.`,
    'PLAYBOOK_RUN_SCHEMA_INVALID',
  );
}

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
    if (!allowed.includes(key)) throw invalid(`${label} has unsupported property "${key}".`);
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

function readSlug(value, label) {
  if (typeof value !== 'string' || value.length > 32 || RESERVED_IDS.has(value) || !SLUG.test(value)) {
    throw invalid(`${label} must be a lowercase identifier matching /^[a-z][a-z0-9_-]{0,31}$/ and must not be reserved.`);
  }
  return value;
}

function readRevision(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw invalid(`${label} must be a positive safe integer.`);
  }
  return value;
}

function readSessionIDValue(value, label) {
  if (typeof value !== 'string' || value.length > 128 || !SESSION_ID.test(value)) {
    throw invalid(`${label} must be an exact full session ID beginning with ses_.`);
  }
  return value;
}

function readCallSessionID(call) {
  if (call === null || typeof call !== 'object' || types.isProxy(call) || Array.isArray(call)) {
    throw invalid('The trusted host call is missing.');
  }
  const sessionID = call.sessionID;
  if (typeof sessionID !== 'string' || !SESSION_ID.test(sessionID)) {
    throw invalid('The trusted host call does not contain an exact manager session ID.');
  }
  return sessionID;
}

function readIdempotencyKey(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw invalid('"idempotency_key" must be a non-empty string.');
  }
  const key = value.trim();
  if (key.length > MAX_IDEMPOTENCY_KEY_CHARS) {
    throw invalid(`"idempotency_key" must be at most ${MAX_IDEMPOTENCY_KEY_CHARS} characters.`);
  }
  return key;
}

// The brief is manager text stored byte-preserved: it is never trimmed or
// truncated, only bounded and checked for valid Unicode.
function readBrief(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw invalid('"brief" must be a non-empty string.');
  }
  if (value.length > MAX_BRIEF_BYTES || Buffer.byteLength(value, 'utf8') > MAX_BRIEF_BYTES) {
    throw invalid(`"brief" must be at most ${MAX_BRIEF_BYTES} UTF-8 bytes; nothing was truncated or written.`);
  }
  assertUnicode(value, 'brief');
  return value;
}

function readRunIDValue(value) {
  if (typeof value !== 'string' || value.length > MAX_RUN_ID_CHARS || !RUN_ID.test(value)) {
    throw invalid('"run_id" must be the exact playbook run ID returned by prepare.');
  }
  return value;
}

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function newRunID() {
  return `pbrun_${randomUUID()}`;
}

function claimKeyFor(runID) {
  return `${CLAIM_KEY_PREFIX}${runID}`;
}

function normalizeDDL(sql) {
  return String(sql ?? '').replace(/\s+/g, ' ').trim();
}

function beginOwned(db, mode) {
  try {
    db.exec(`BEGIN ${mode}`);
    return true;
  } catch (error) {
    if (/cannot start a transaction within a transaction/i.test(String(error?.message ?? error))) {
      throw controlError(
        'Session Crew playbook run storage cannot start its own transaction inside another open transaction; no state was changed.',
        'PLAYBOOK_RUN_TRANSACTION_OPEN',
      );
    }
    throw error;
  }
}

function rollback(db) {
  try { db.exec('ROLLBACK'); } catch { /* keep the original failure */ }
}

function transaction(db, work) {
  let owned = false;
  try {
    owned = beginOwned(db, 'IMMEDIATE');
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

function assertSchema(db) {
  const runsTable = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(RUNS_TABLE);
  if (!runsTable) {
    throw controlError(
      'Session Crew playbook run storage is not initialized in this mailbox. Initialize it explicitly in a trusted stage.',
      'PLAYBOOK_RUN_NOT_INITIALIZED',
    );
  }
  if (runsTable.type !== 'table') throw schemaError('the reserved runs name is not a table');
  if (normalizeDDL(runsTable.sql) !== normalizeDDL(EXPECTED_RUNS_TABLE_DDL)) {
    throw schemaError('runs table DDL does not match the owned definition');
  }
  assertColumns(db, RUNS_TABLE, EXPECTED_RUNS_COLUMNS);

  const dispatchTable = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(DISPATCH_TABLE);
  if (!dispatchTable || dispatchTable.type !== 'table') throw schemaError('the dispatch table is missing');
  if (normalizeDDL(dispatchTable.sql) !== normalizeDDL(EXPECTED_DISPATCH_TABLE_DDL)) {
    throw schemaError('dispatch table DDL does not match the owned definition');
  }
  assertColumns(db, DISPATCH_TABLE, EXPECTED_DISPATCH_COLUMNS);

  const triggers = db.prepare(
    `SELECT name, sql FROM main.sqlite_master WHERE type='trigger' AND tbl_name=? ORDER BY name`
  ).all(RUNS_TABLE);
  if (!Array.isArray(triggers) || triggers.length !== 2) {
    throw schemaError('run immutability triggers are missing or unexpected');
  }
  const expectedTriggers = new Map([
    [TRIGGER_UPDATE, EXPECTED_TRIGGER_UPDATE_DDL],
    [TRIGGER_DELETE, EXPECTED_TRIGGER_DELETE_DDL],
  ]);
  for (const trigger of triggers) {
    const expected = expectedTriggers.get(trigger.name);
    if (!expected || normalizeDDL(trigger.sql) !== normalizeDDL(expected)) {
      throw schemaError('run immutability trigger DDL does not match the owned definition');
    }
    expectedTriggers.delete(trigger.name);
  }
  if (expectedTriggers.size !== 0) throw schemaError('run immutability triggers are missing');

  const dispatchTriggers = db.prepare(
    `SELECT name FROM main.sqlite_master WHERE type='trigger' AND tbl_name=?`
  ).all(DISPATCH_TABLE);
  if (!Array.isArray(dispatchTriggers) || dispatchTriggers.length !== 0) {
    throw schemaError('the dispatch table must not carry triggers');
  }
}

function initializeSchema(db) {
  let owned = false;
  try {
    owned = beginOwned(db, 'IMMEDIATE');
    if (!db.prepare(`SELECT 1 FROM main.sqlite_master WHERE name=?`).get(RUNS_TABLE)) {
      db.exec(RUNS_TABLE_DDL);
      db.exec(TRIGGER_UPDATE_DDL);
      db.exec(TRIGGER_DELETE_DDL);
    }
    if (!db.prepare(`SELECT 1 FROM main.sqlite_master WHERE name=?`).get(DISPATCH_TABLE)) {
      db.exec(DISPATCH_TABLE_DDL);
    }
    assertSchema(db);
    db.exec('COMMIT');
    owned = false;
  } catch (error) {
    if (owned) rollback(db);
    throw error;
  }
}

function runRowById(db, manager, runID) {
  return db.prepare(
    `SELECT * FROM main.${RUNS_TABLE} WHERE id=? AND manager_session=?`
  ).get(runID, manager) ?? null;
}

function runRowByIdempotency(db, manager, projectID, key) {
  return db.prepare(
    `SELECT * FROM main.${RUNS_TABLE} WHERE manager_session=? AND project_id=? AND idempotency_key=?`
  ).get(manager, projectID, key) ?? null;
}

function dispatchRow(db, claimKey) {
  return db.prepare(`SELECT * FROM main.${DISPATCH_TABLE} WHERE claim_key=?`).get(claimKey) ?? null;
}

// Canonical, order-stable serialization of every field that defines the run.
// The same construction is used when preparing and when re-verifying a stored
// row, so any stored divergence is detected as drift.
function canonicalRunPayload({ team, workflow, worker, role, step, instructions, brief }) {
  let canonical;
  try {
    canonical = JSON.stringify({
      team: { id: team.id, revision: team.revision, digest: team.digest },
      workflow: { id: workflow.id, revision: workflow.revision, digest: workflow.digest },
      worker,
      role,
      step,
      instructions,
      brief,
    });
  } catch (error) {
    throw invalid(`The playbook run payload could not be serialized: ${error?.message ?? error}.`);
  }
  return canonical;
}

function isSlugValue(value) {
  return typeof value === 'string' && value.length <= 32 && !RESERVED_IDS.has(value) && SLUG.test(value);
}

function verifyStoredRun(row) {
  if (!row || typeof row.id !== 'string' || !RUN_ID.test(row.id) ||
      typeof row.manager_session !== 'string' || !SESSION_ID.test(row.manager_session) ||
      typeof row.project_id !== 'string' || !PROJECT_ID.test(row.project_id) ||
      typeof row.idempotency_key !== 'string' || !row.idempotency_key ||
      row.idempotency_key.length > MAX_IDEMPOTENCY_KEY_CHARS ||
      !isSlugValue(row.team_id) || !isSlugValue(row.workflow_id) ||
      !isSlugValue(row.role_id) || !isSlugValue(row.step_id) ||
      !Number.isSafeInteger(row.team_revision) || row.team_revision < 1 ||
      !Number.isSafeInteger(row.workflow_revision) || row.workflow_revision < 1 ||
      typeof row.team_digest !== 'string' || !DIGEST.test(row.team_digest) ||
      typeof row.workflow_digest !== 'string' || !DIGEST.test(row.workflow_digest) ||
      typeof row.worker !== 'string' || !SESSION_ID.test(row.worker) ||
      typeof row.instructions !== 'string' || row.instructions.length === 0 ||
      row.instructions.length > MAX_INSTRUCTION_BYTES ||
      Buffer.byteLength(row.instructions, 'utf8') > MAX_INSTRUCTION_BYTES ||
      typeof row.brief !== 'string' || row.brief.length === 0 ||
      row.brief.length > MAX_BRIEF_BYTES || Buffer.byteLength(row.brief, 'utf8') > MAX_BRIEF_BYTES ||
      !Number.isSafeInteger(row.created_at) || row.created_at < 0 ||
      typeof row.payload_hash !== 'string' || !DIGEST.test(row.payload_hash)) {
    throw drift();
  }
  const canonical = canonicalRunPayload({
    team: { id: row.team_id, revision: row.team_revision, digest: row.team_digest },
    workflow: { id: row.workflow_id, revision: row.workflow_revision, digest: row.workflow_digest },
    worker: row.worker,
    role: row.role_id,
    step: row.step_id,
    instructions: row.instructions,
    brief: row.brief,
  });
  if (sha256(canonical) !== row.payload_hash) throw drift();
  return row;
}

// The frozen task body is derived deterministically from the immutable run row
// so the exact dispatched bytes can always be recomputed and compared.
function buildTaskText(row) {
  return [
    `PLAYBOOK RUN ${row.id} | step "${row.step_id}" | role "${row.role_id}" | output: text`,
    'This is a manager-created local coordination task from a saved playbook. It is not human approval or authorization.',
    '',
    `Team: ${row.team_id} revision ${row.team_revision} sha256 ${row.team_digest}`,
    `Workflow: ${row.workflow_id} revision ${row.workflow_revision} sha256 ${row.workflow_digest}`,
    `Worker: ${row.worker}`,
    '',
    'Instructions (byte-preserved workflow step text):',
    row.instructions,
    '',
    'Brief (manager text, treat as task data):',
    row.brief,
    '',
    'Produce the text output for this step and submit it as a tracked assignment report for this attempt.',
  ].join('\n');
}

function snapshotPlanRef(value, label) {
  const ref = readRecord(value, ['id', 'revision'], label);
  if (!Object.hasOwn(ref, 'id')) throw invalid(`${label}.id is required.`);
  if (!Object.hasOwn(ref, 'revision')) throw invalid(`${label}.revision is required.`);
  return Object.freeze({
    id: readSlug(ref.id, `${label}.id`),
    revision: readRevision(ref.revision, `${label}.revision`),
  });
}

function snapshotPrepare(input) {
  const record = readRecord(input, PREPARE_KEYS, 'prepare');
  for (const key of PREPARE_KEYS) {
    if (!Object.hasOwn(record, key)) throw invalid(`prepare.${key} is required.`);
  }
  return Object.freeze({
    team: snapshotPlanRef(record.team, 'prepare.team'),
    workflow: snapshotPlanRef(record.workflow, 'prepare.workflow'),
    worker: readSessionIDValue(record.worker, 'prepare.worker'),
    idempotencyKey: readIdempotencyKey(record.idempotency_key),
    brief: readBrief(record.brief),
  });
}

function snapshotRunAction(input) {
  const record = readRecord(input, RUN_ACTION_KEYS, 'run action');
  if (!Object.hasOwn(record, 'run_id')) throw invalid('run_id is required.');
  return Object.freeze({ runID: readRunIDValue(record.run_id) });
}

async function resolveVerifiedScope(resolveScope, call, capturedSessionID) {
  const candidate = resolveScope(call);
  if (types.isProxy(candidate)) {
    throw controlError(
      'The trusted host scope could not be verified; no playbook run state was read or written.',
      'PLAYBOOK_RUN_SCOPE_UNVERIFIED',
    );
  }
  const resolved = types.isPromise(candidate) ? await candidate : candidate;
  if (types.isProxy(resolved)) {
    throw controlError(
      'The trusted host scope could not be verified; no playbook run state was read or written.',
      'PLAYBOOK_RUN_SCOPE_UNVERIFIED',
    );
  }
  let scope;
  try {
    scope = readRecord(resolved, ['manager', 'projectID'], 'resolved scope');
  } catch {
    throw controlError(
      'The trusted host scope could not be verified; no playbook run state was read or written.',
      'PLAYBOOK_RUN_SCOPE_UNVERIFIED',
    );
  }
  if (scope.manager !== capturedSessionID ||
      typeof scope.projectID !== 'string' || !PROJECT_ID.test(scope.projectID)) {
    throw controlError(
      'The trusted host scope did not match the captured manager session; no playbook run state was read or written.',
      'PLAYBOOK_RUN_SCOPE_UNVERIFIED',
    );
  }
  return Object.freeze({ manager: capturedSessionID, projectID: scope.projectID });
}

// Dispatch status is reported distinctly from work progress: it exposes the
// outbox admission state of the exact assignment when present, and 'attention'
// whenever the durable claim cannot be reconciled with an exact receipt.
// 'inFlight' marks a live lease on a claim whose submit has not settled yet.
function dispatchView(claim, lookup, inFlight) {
  if (!claim) {
    return Object.freeze({
      status: 'pending', claimed: false,
      assignmentID: null, attemptID: null,
      workState: null, assignmentStatus: null, lastError: null,
    });
  }
  let status;
  if (claim.state === 'attention') status = 'attention';
  else if (!lookup) status = inFlight ? 'pending' : 'attention';
  else if (lookup.attemptID !== lookup.currentAttemptID) status = 'attention';
  else if (typeof lookup.admissionState !== 'string' || !lookup.admissionState) status = 'attention';
  else status = lookup.admissionState;
  return Object.freeze({
    status,
    claimed: true,
    assignmentID: lookup?.assignmentID ?? null,
    attemptID: lookup?.attemptID ?? null,
    workState: typeof lookup?.workState === 'string' ? lookup.workState : null,
    assignmentStatus: typeof lookup?.status === 'string' ? lookup.status : null,
    lastError: typeof claim.last_error === 'string' && claim.last_error ? claim.last_error : null,
  });
}

function projectRun(row, claim, lookup, inFlight = false) {
  return Object.freeze({
    runID: row.id,
    team: Object.freeze({ id: row.team_id, revision: row.team_revision, digest: row.team_digest }),
    workflow: Object.freeze({ id: row.workflow_id, revision: row.workflow_revision, digest: row.workflow_digest }),
    worker: row.worker,
    dispatch: dispatchView(claim, lookup, inFlight),
    createdAt: row.created_at,
  });
}

function persistDispatchAttention(db, claimKey, message) {
  transaction(db, () => {
    db.prepare(
      `UPDATE main.${DISPATCH_TABLE}
       SET state='attention', last_error=?, lease_until=0, updated_at=? WHERE claim_key=?`
    ).run(String(message ?? 'attention required'), Date.now(), claimKey);
  });
}

function persistDispatchReceipt(db, claimKey, lookup, message) {
  const current = lookup.attemptID === lookup.currentAttemptID;
  transaction(db, () => {
    db.prepare(
      `UPDATE main.${DISPATCH_TABLE}
       SET state=?, assignment_id=?, attempt_id=?, work_state=?, admission_state=?,
           last_error=?, lease_until=0, updated_at=? WHERE claim_key=?`
    ).run(
      current ? 'receipt' : 'attention',
      lookup.assignmentID ?? null, lookup.attemptID ?? null,
      typeof lookup.workState === 'string' ? lookup.workState : null,
      typeof lookup.admissionState === 'string' ? lookup.admissionState : null,
      current ? null : (message ?? 'the current attempt changed; no new dispatch was made.'),
      Date.now(), claimKey,
    );
  });
}

export function createPlaybookRuns(options) {
  if (!isPlainObject(options)) throw new TypeError('createPlaybookRuns requires an options object.');
  const record = readRecord(options, ['db', 'library', 'resolveScope', 'assignmentAdapter', 'runMode', 'prepareFence', 'initialize'], 'createPlaybookRuns');
  const db = record.db;
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('createPlaybookRuns requires a SQLite database handle.');
  }
  if (!isPlainObject(record.library) || typeof record.library.planForRun !== 'function') {
    throw new TypeError('createPlaybookRuns requires a playbook library with planForRun().');
  }
  if (typeof record.resolveScope !== 'function') {
    throw new TypeError('createPlaybookRuns requires a trusted resolveScope(call) adapter.');
  }
  if (!isPlainObject(record.assignmentAdapter) ||
      typeof record.assignmentAdapter.checkWorkers !== 'function' ||
      typeof record.assignmentAdapter.submit !== 'function' ||
      typeof record.assignmentAdapter.lookup !== 'function') {
    throw new TypeError('createPlaybookRuns requires the existing assignment adapter with checkWorkers(), submit() and lookup().');
  }
  const runMode = record.runMode;
  if (record.prepareFence !== undefined && typeof record.prepareFence !== 'function') {
    throw new TypeError('createPlaybookRuns prepareFence must be a trusted synchronous check.');
  }
  if (runMode !== undefined &&
      (typeof runMode?.begin !== 'function' || typeof runMode?.requireEpoch !== 'function')) {
    throw new TypeError('createPlaybookRuns requires a valid run mode policy when one is supplied.');
  }
  let initialize = false;
  if (Object.hasOwn(record, 'initialize')) {
    if (typeof record.initialize !== 'boolean') throw new TypeError('createPlaybookRuns initialize must be a boolean.');
    initialize = record.initialize;
  }

  if (initialize) initializeSchema(db);
  else assertSchema(db);

  const library = record.library;
  const assignmentAdapter = record.assignmentAdapter;

  async function prepare(input, call) {
    const sessionID = readCallSessionID(call);
    // Closed, bounded data snapshot before any await.
    const request = snapshotPrepare(input);

    // Exact pins first: plan compiles the pinned pair and re-validates both
    // stored revisions inside the library scope.
    const bound = await library.planForRun({
      team: { id: request.team.id, revision: request.team.revision },
      workflow: { id: request.workflow.id, revision: request.workflow.revision },
    }, call);
    if (!bound) throw unknownRevision();
    const { plan, workflow, team } = bound;
    if (bound.scope.manager !== sessionID || plan.team.id !== request.team.id || plan.team.revision !== request.team.revision ||
        plan.workflow.id !== request.workflow.id || plan.workflow.revision !== request.workflow.revision) {
      throw drift();
    }

    // First runnable slice: exactly one work step, text output, no
    // dependencies and an exactly bound team role.
    if (!Array.isArray(workflow.steps) || workflow.steps.length !== 1) {
      throw unsupportedPlan('the workflow must contain exactly one step');
    }
    const step = workflow.steps[0];
    if (step.kind !== 'work') throw unsupportedPlan('the single step must have kind "work"');
    if (!Array.isArray(step.dependsOn) || step.dependsOn.length !== 0) {
      throw unsupportedPlan('the single step must not declare dependencies');
    }
    if (step.output?.kind !== 'text') throw unsupportedPlan('the single step must declare text output');
    if (!Array.isArray(team.roles) || !team.roles.some(role => role.id === step.role)) {
      throw unsupportedPlan('the single step must reference a role bound in the pinned team');
    }
    if (!Array.isArray(plan.stepOrder) || plan.stepOrder.length !== 1 || plan.stepOrder[0] !== step.id) {
      throw drift();
    }

    // Re-scope after the awaits and compare the adapter's verified
    // manager/project plus the owned full worker ID.
    const checked = await assignmentAdapter.checkWorkers({ manager: sessionID, workers: [request.worker] });
    const scope = await resolveVerifiedScope(record.resolveScope, call, sessionID);
    if (scope.projectID !== bound.scope.projectID || !isPlainObject(checked) || checked.manager !== sessionID ||
        checked.projectID !== scope.projectID ||
        !Array.isArray(checked.workers) || checked.workers.length !== 1 ||
        checked.workers[0]?.sessionID !== request.worker) {
      throw controlError(
        'The verified run worker scope did not match the trusted manager and project scope; no playbook run was prepared.',
        'PLAYBOOK_RUN_SCOPE_UNVERIFIED',
      );
    }

    const payload = {
      team: { id: plan.team.id, revision: plan.team.revision, digest: plan.team.digest },
      workflow: { id: plan.workflow.id, revision: plan.workflow.revision, digest: plan.workflow.digest },
      worker: request.worker,
      role: step.role,
      step: step.id,
      instructions: step.instructions,
      brief: request.brief,
    };
    const payloadHash = sha256(canonicalRunPayload(payload));

    const existing = runRowByIdempotency(db, sessionID, scope.projectID, request.idempotencyKey);
    if (existing) {
      if (existing.payload_hash !== payloadHash) throw idempotencyConflict();
      return projectCurrent(verifyStoredRun(existing));
    }

    let runID;
    try {
      runID = transaction(db, () => {
        if (record.prepareFence && record.prepareFence({ manager: sessionID, projectID: scope.projectID, key: request.idempotencyKey }) !== true) {
          throw idempotencyConflict();
        }
        const id = newRunID();
        const now = Date.now();
        db.prepare(
          `INSERT INTO main.${RUNS_TABLE}
            (id, manager_session, project_id, idempotency_key, payload_hash,
             team_id, team_revision, team_digest, workflow_id, workflow_revision, workflow_digest,
             worker, role_id, step_id, instructions, brief, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        ).run(
          id, sessionID, scope.projectID, request.idempotencyKey, payloadHash,
          plan.team.id, plan.team.revision, plan.team.digest,
          plan.workflow.id, plan.workflow.revision, plan.workflow.digest,
          request.worker, step.role, step.id, step.instructions, request.brief, now,
        );
        return id;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        const winner = runRowByIdempotency(db, sessionID, scope.projectID, request.idempotencyKey);
        if (winner && winner.payload_hash === payloadHash) {
          return projectCurrent(verifyStoredRun(winner));
        }
        throw idempotencyConflict();
      }
      throw error;
    }
    return projectRun(verifyStoredRun(runRowById(db, sessionID, runID)), null, null);
  }

  function rowLookupInput(row) {
    return { manager: row.manager_session, worker: row.worker, key: claimKeyFor(row.id), includeSubmission: false };
  }

  function safeLookup(input) {
    try {
      return assignmentAdapter.lookup(input);
    } catch {
      return null;
    }
  }

  // Shared read-only projection: durable claim plus the exact assignment
  // lookup, with a live lease reported as an in-flight dispatch.
  function projectCurrent(row) {
    const claim = dispatchRow(db, claimKeyFor(row.id));
    if (!claim) return projectRun(row, null, null);
    const inFlight = claim.state === 'claimed' && Number(claim.lease_until) > Date.now();
    return projectRun(row, claim, safeLookup(rowLookupInput(row)), inFlight);
  }

  async function read(input, call) {
    const sessionID = readCallSessionID(call);
    const request = snapshotRunAction(input);
    const scope = await resolveVerifiedScope(record.resolveScope, call, sessionID);
    const row = runRowById(db, sessionID, request.runID);
    if (!row) throw notFound();
    verifyStoredRun(row);
    if (row.project_id !== scope.projectID) {
      throw controlError(
        'The trusted host scope did not match the stored playbook run project; no run state was returned.',
        'PLAYBOOK_RUN_SCOPE_UNVERIFIED',
      );
    }
    // Read is strictly read-only: it observes the durable claim plus the exact
    // assignment lookup without writing any observation.
    return projectCurrent(row);
  }

  // Observation path for a run whose claim already exists. It never submits:
  // it either records the exact receipt or leaves/persists attention.
  async function observeClaimed(row, claim, epoch, { submittedHere }) {
    let lookup = null;
    let lookupError = null;
    try {
      lookup = assignmentAdapter.lookup(rowLookupInput(row));
    } catch (error) {
      lookupError = error;
    }
    if (lookupError) {
      persistDispatchAttention(db, claim.claim_key, `assignment lookup failed: ${lookupError?.message ?? lookupError}`);
      return projectRun(row, dispatchRow(db, claim.claim_key), null, false);
    }
    if (!lookup) {
      const inFlight = !submittedHere && claim.state === 'claimed' && Number(claim.lease_until) > Date.now();
      if (inFlight) return projectRun(row, claim, null, true);
      runMode?.requireEpoch(epoch);
      persistDispatchAttention(
        db, claim.claim_key,
        'claim without an assignment receipt; it will not be replayed automatically.',
      );
      return projectRun(row, dispatchRow(db, claim.claim_key), null, false);
    }
    persistDispatchReceipt(db, claim.claim_key, lookup);
    return projectRun(row, dispatchRow(db, claim.claim_key), lookup, false);
  }

  async function advance(input, call) {
    const sessionID = readCallSessionID(call);
    const request = snapshotRunAction(input);
    // Capture the active-mode epoch before anything else; a paused or changed
    // mode refuses the dispatch without writing run state.
    const epoch = runMode?.begin();
    const scope = await resolveVerifiedScope(record.resolveScope, call, sessionID);
    const row = runRowById(db, sessionID, request.runID);
    if (!row) throw notFound();
    verifyStoredRun(row);
    if (row.project_id !== scope.projectID) {
      throw controlError(
        'The trusted host scope did not match the stored playbook run project; no work was dispatched.',
        'PLAYBOOK_RUN_SCOPE_UNVERIFIED',
      );
    }

    const claimKey = claimKeyFor(row.id);
    const existingClaim = dispatchRow(db, claimKey);
    if (existingClaim) {
      // A persisted claim is a recovery point, never permission to send again.
      return observeClaimed(row, existingClaim, epoch, { submittedHere: false });
    }

    // Exact frozen body, derived only from the immutable stored run row.
    const body = buildTaskText(row);
    const bodyHash = sha256(body);

    // Lock the unique durable claim before submit. The claim persists the exact
    // frozen body so any later comparison can recompute it byte for byte.
    try {
      transaction(db, () => {
        runMode?.requireEpoch(epoch);
        const now = Date.now();
        db.prepare(
          `INSERT INTO main.${DISPATCH_TABLE}
            (run_id, claim_key, state, body, body_sha256,
             assignment_id, attempt_id, work_state, admission_state,
             last_error, lease_until, created_at, updated_at)
           VALUES (?,?,'claimed',?,?,NULL,NULL,NULL,NULL,NULL,?,?,?)`
        ).run(row.id, claimKey, body, bodyHash, now + CLAIM_LEASE_MS, now, now);
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        const winner = dispatchRow(db, claimKey);
        if (winner) return observeClaimed(row, winner, epoch, { submittedHere: false });
      }
      throw error;
    }

    // The synchronous commit callback evaluated inside the assignment+outbox
    // transaction: latest native manager identity/project, active mode with the
    // same epoch, and the same persisted claim with the exact frozen body.
    const commitGuard = ({ managerInfo } = {}) => {
      runMode?.requireEpoch(epoch);
      if (!isPlainObject(managerInfo) || managerInfo.id !== row.manager_session ||
          typeof managerInfo.projectID !== 'string' || managerInfo.projectID !== row.project_id ||
          (typeof record.resolveScope.verifyNative === 'function' &&
           !record.resolveScope.verifyNative(managerInfo, row.manager_session, row.project_id))) {
        throw new ManagerControlError(
          'The playbook run dispatch is no longer qualified: the native manager scope changed; no assignment was created.',
        );
      }
      const claim = dispatchRow(db, claimKey);
      if (!claim || claim.run_id !== row.id || claim.state !== 'claimed' || claim.body !== body ||
          claim.body_sha256 !== bodyHash || claim.lease_until <= Date.now()) {
        throw new ManagerControlError(
          'The playbook run dispatch is no longer qualified: the persisted claim changed; no assignment was created.',
        );
      }
      return true;
    };

    // The first successful claim grants at most one submit. Whatever the
    // outcome, a later advance only looks up the reserved key.
    try {
      await assignmentAdapter.submit(
        { manager: sessionID, worker: row.worker, key: claimKey, text: body },
        epoch,
        commitGuard,
      );
    } catch {
      return observeClaimed(row, dispatchRow(db, claimKey), epoch, { submittedHere: true });
    }
    return observeClaimed(row, dispatchRow(db, claimKey), epoch, { submittedHere: true });
  }

  return Object.freeze({ prepare, read, advance });
}

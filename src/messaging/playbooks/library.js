// Scoped, immutable team/workflow revision library for Session Crew.
//
// This module is a source library only. It does not register tools, dispatch
// work, resolve live host identities itself, or grant any authority. The host
// adapter must inject a trusted `resolveScope(call)` and an existing database.
//
// The revision table, exact DDL checks and immutability triggers defend against
// ordinary application writes and accidental schema drift. They are not a
// security boundary against a privileged database process that can drop or
// redefine schema, triggers or the main database file.
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { ManagerControlError } from '../manager-controls.js';
import { compilePlan, normalizeTeam, normalizeWorkflow } from './definitions.js';

const TABLE = 'crew_playbook_revisions';
const TRIGGER_UPDATE = 'crew_playbook_revisions_immutable_update';
const TRIGGER_DELETE = 'crew_playbook_revisions_immutable_delete';
const MAX_DEFINITION_BYTES = 64 * 1024;
const MAX_LIST_LIMIT = 50;
const DEFAULT_LIST_LIMIT = 20;
const MAX_SLUG_CHARS = 32;
const RESERVED_SLUGS = new Set(['__proto__', 'constructor', 'prototype']);
const SLUG = /^[a-z][a-z0-9_-]{0,31}$/;
const SESSION_ID = /^ses_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DIGEST = /^[0-9a-f]{64}$/;

const TABLE_DDL = `
  CREATE TABLE main.${TABLE} (
    manager_session TEXT NOT NULL,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('team', 'workflow')),
    id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    definition_json TEXT NOT NULL,
    digest TEXT NOT NULL CHECK (length(digest) = 64),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (manager_session, project_id, kind, id, revision)
  )
`;
const EXPECTED_TABLE_DDL = `
  CREATE TABLE ${TABLE} (
    manager_session TEXT NOT NULL,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('team', 'workflow')),
    id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    definition_json TEXT NOT NULL,
    digest TEXT NOT NULL CHECK (length(digest) = 64),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (manager_session, project_id, kind, id, revision)
  )
`;
const TRIGGER_UPDATE_DDL = `
  CREATE TRIGGER main.${TRIGGER_UPDATE}
  BEFORE UPDATE ON main.${TABLE}
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook revisions are immutable');
  END
`;
const TRIGGER_DELETE_DDL = `
  CREATE TRIGGER main.${TRIGGER_DELETE}
  BEFORE DELETE ON main.${TABLE}
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook revisions are immutable');
  END
`;
const EXPECTED_TRIGGER_UPDATE_DDL = `
  CREATE TRIGGER ${TRIGGER_UPDATE}
  BEFORE UPDATE ON main.${TABLE}
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook revisions are immutable');
  END
`;
const EXPECTED_TRIGGER_DELETE_DDL = `
  CREATE TRIGGER ${TRIGGER_DELETE}
  BEFORE DELETE ON main.${TABLE}
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook revisions are immutable');
  END
`;

const EXPECTED_COLUMNS = Object.freeze([
  Object.freeze({ name: 'manager_session', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'project_id', type: 'TEXT', notnull: 1, pk: 2 }),
  Object.freeze({ name: 'kind', type: 'TEXT', notnull: 1, pk: 3 }),
  Object.freeze({ name: 'id', type: 'TEXT', notnull: 1, pk: 4 }),
  Object.freeze({ name: 'revision', type: 'INTEGER', notnull: 1, pk: 5 }),
  Object.freeze({ name: 'definition_json', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'digest', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'created_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);

function controlError(message, code) {
  const error = new ManagerControlError(message);
  if (code) error.code = code;
  return error;
}

function invalid(message) {
  return controlError(message, 'PLAYBOOK_INVALID_INPUT');
}

function conflict() {
  return controlError(
    'The playbook definition changed or the expected revision is no longer current; no revision was written. Re-read the latest revision before saving.',
    'PLAYBOOK_REVISION_CONFLICT',
  );
}

function drift() {
  return controlError(
    'The stored playbook revision failed integrity validation; no repair was attempted.',
    'PLAYBOOK_STORED_DRIFT',
  );
}

function schemaError(detail) {
  return controlError(
    `Session Crew playbook revisions schema is missing, partial or malformed${detail ? `: ${detail}` : ''}. Explicit initialization in a trusted stage is required; no repair was attempted.`,
    'PLAYBOOK_SCHEMA_INVALID',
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

function readSlug(value, label) {
  if (typeof value !== 'string' || value.length > MAX_SLUG_CHARS ||
      RESERVED_SLUGS.has(value) || !SLUG.test(value)) {
    throw invalid(`${label} must be a lowercase identifier matching /^[a-z][a-z0-9_-]{0,31}$/ and must not be reserved.`);
  }
  return value;
}

function readKind(value) {
  if (value !== 'team' && value !== 'workflow') {
    throw invalid('"kind" must be "team" or "workflow".');
  }
  return value;
}

function readRevision(value, label, { allowZero = false } = {}) {
  const minimum = allowZero ? 0 : 1;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
    throw invalid(`${label} must be ${allowZero ? 'zero or ' : ''}a positive safe integer.`);
  }
  return value;
}

function readOptionalRevision(value, label) {
  if (value === undefined) return undefined;
  return readRevision(value, label);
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

function canonicalDefinition(kind, definition) {
  const normalized = kind === 'team' ? normalizeTeam(definition) : normalizeWorkflow(definition);
  let canonical;
  try {
    canonical = JSON.stringify(normalized);
  } catch (error) {
    throw invalid(`The ${kind} definition could not be serialized: ${error?.message ?? error}.`);
  }
  if (typeof canonical !== 'string') throw invalid(`The ${kind} definition could not be serialized.`);
  if (Buffer.byteLength(canonical, 'utf8') > MAX_DEFINITION_BYTES) {
    throw invalid(`The ${kind} definition is too large as canonical JSON.`);
  }
  return Object.freeze({ definition: normalized, canonical, digest: sha256(canonical) });
}

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function snapshotSave(input) {
  const record = readRecord(input, ['kind', 'id', 'expectedRevision', 'definition'], 'save');
  if (!Object.hasOwn(record, 'kind')) throw invalid('save.kind is required.');
  if (!Object.hasOwn(record, 'id')) throw invalid('save.id is required.');
  if (!Object.hasOwn(record, 'expectedRevision')) throw invalid('save.expectedRevision is required.');
  if (!Object.hasOwn(record, 'definition')) throw invalid('save.definition is required.');
  const kind = readKind(record.kind);
  const id = readSlug(record.id, 'save.id');
  const expectedRevision = readRevision(record.expectedRevision, 'save.expectedRevision', { allowZero: true });
  const prepared = canonicalDefinition(kind, record.definition);
  return Object.freeze({ kind, id, expectedRevision, ...prepared });
}

function snapshotRead(input) {
  const record = readRecord(input, ['kind', 'id', 'revision'], 'read');
  if (!Object.hasOwn(record, 'kind')) throw invalid('read.kind is required.');
  if (!Object.hasOwn(record, 'id')) throw invalid('read.id is required.');
  const kind = readKind(record.kind);
  const id = readSlug(record.id, 'read.id');
  const revision = readOptionalRevision(record.revision, 'read.revision');
  return Object.freeze({ kind, id, revision });
}

function snapshotList(input) {
  const record = readRecord(input, ['kind', 'limit', 'after'], 'list');
  if (!Object.hasOwn(record, 'kind')) throw invalid('list.kind is required.');
  const kind = readKind(record.kind);
  let limit = DEFAULT_LIST_LIMIT;
  if (Object.hasOwn(record, 'limit')) {
    if (typeof record.limit !== 'number' || !Number.isSafeInteger(record.limit) ||
        record.limit < 1 || record.limit > MAX_LIST_LIMIT) {
      throw invalid(`list.limit must be an integer from 1 to ${MAX_LIST_LIMIT}.`);
    }
    limit = record.limit;
  }
  let after = '';
  if (Object.hasOwn(record, 'after')) {
    after = readSlug(record.after, 'list.after');
  }
  return Object.freeze({ kind, limit, after });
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

function snapshotPlan(input) {
  const record = readRecord(input, ['team', 'workflow'], 'plan');
  if (!Object.hasOwn(record, 'team')) throw invalid('plan.team is required.');
  if (!Object.hasOwn(record, 'workflow')) throw invalid('plan.workflow is required.');
  return Object.freeze({
    team: snapshotPlanRef(record.team, 'plan.team'),
    workflow: snapshotPlanRef(record.workflow, 'plan.workflow'),
  });
}

function beginOwned(db, mode) {
  try {
    db.exec(`BEGIN ${mode}`);
    return true;
  } catch (error) {
    if (/cannot start a transaction within a transaction/i.test(String(error?.message ?? error))) {
      throw controlError(
        'Session Crew playbook storage cannot start its own transaction inside another open transaction; no state was changed.',
        'PLAYBOOK_TRANSACTION_OPEN',
      );
    }
    throw error;
  }
}

function rollback(db) {
  try { db.exec('ROLLBACK'); } catch { /* keep the original failure */ }
}

function normalizeDDL(sql) {
  return String(sql ?? '').replace(/\s+/g, ' ').trim();
}

function assertSchema(db) {
  const table = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(TABLE);
  if (!table) {
    throw controlError(
      'Session Crew playbook storage is not initialized in this mailbox. Initialize it explicitly in a trusted stage.',
      'PLAYBOOK_NOT_INITIALIZED',
    );
  }
  if (table.type !== 'table') throw schemaError('the reserved name is not a table');

  const columns = db.prepare(`PRAGMA main.table_info(${TABLE})`).all();
  if (!Array.isArray(columns) || columns.length !== EXPECTED_COLUMNS.length) {
    throw schemaError('unexpected column count');
  }
  for (const [index, expected] of EXPECTED_COLUMNS.entries()) {
    const actual = columns[index];
    if (actual?.name !== expected.name ||
        String(actual?.type ?? '').toUpperCase() !== expected.type ||
        Number(actual?.notnull) !== expected.notnull ||
        Number(actual?.pk) !== expected.pk ||
        actual?.dflt_value !== null) {
      throw schemaError(`column ${index + 1} does not match`);
    }
  }

  if (normalizeDDL(table.sql) !== normalizeDDL(EXPECTED_TABLE_DDL)) {
    throw schemaError('table DDL does not match the owned definition');
  }

  const triggers = db.prepare(
    `SELECT name, sql FROM main.sqlite_master WHERE type='trigger' AND tbl_name=? ORDER BY name`
  ).all(TABLE);
  if (!Array.isArray(triggers) || triggers.length !== 2) {
    throw schemaError('immutability triggers are missing or unexpected');
  }
  const expectedTriggers = new Map([
    [TRIGGER_UPDATE, EXPECTED_TRIGGER_UPDATE_DDL],
    [TRIGGER_DELETE, EXPECTED_TRIGGER_DELETE_DDL],
  ]);
  for (const trigger of triggers) {
    const expected = expectedTriggers.get(trigger.name);
    if (!expected || normalizeDDL(trigger.sql) !== normalizeDDL(expected)) {
      throw schemaError('immutability trigger DDL does not match the owned definition');
    }
    expectedTriggers.delete(trigger.name);
  }
  if (expectedTriggers.size !== 0) throw schemaError('immutability triggers are missing');
}

function initializeSchema(db) {
  let owned = false;
  try {
    owned = beginOwned(db, 'IMMEDIATE');
    const existing = db.prepare(`SELECT type FROM main.sqlite_master WHERE name=?`).get(TABLE);
    if (!existing) {
      db.exec(TABLE_DDL);
      db.exec(TRIGGER_UPDATE_DDL);
      db.exec(TRIGGER_DELETE_DDL);
    }
    assertSchema(db);
    db.exec('COMMIT');
    owned = false;
  } catch (error) {
    if (owned) rollback(db);
    throw error;
  }
}

function selectRow(db, scope, kind, id, revision) {
  const base = `SELECT manager_session, project_id, kind, id, revision, definition_json, digest, created_at
    FROM main.${TABLE} WHERE manager_session=? AND project_id=? AND kind=? AND id=?`;
  if (revision === undefined) {
    return db.prepare(`${base} ORDER BY revision DESC LIMIT 1`)
      .get(scope.manager, scope.projectID, kind, id) ?? null;
  }
  return db.prepare(`${base} AND revision=?`)
    .get(scope.manager, scope.projectID, kind, id, revision) ?? null;
}

function validateStoredRow(row, scope, kind, id) {
  if (!row ||
      row.manager_session !== scope.manager ||
      row.project_id !== scope.projectID ||
      row.kind !== kind ||
      row.id !== id ||
      !Number.isSafeInteger(row.revision) || row.revision < 1 ||
      !Number.isSafeInteger(row.created_at) || row.created_at < 0 ||
      typeof row.definition_json !== 'string' ||
      Buffer.byteLength(row.definition_json, 'utf8') > MAX_DEFINITION_BYTES ||
      typeof row.digest !== 'string' || !DIGEST.test(row.digest)) {
    throw drift();
  }
  let parsed;
  try {
    parsed = JSON.parse(row.definition_json);
  } catch {
    throw drift();
  }
  let normalized;
  try {
    normalized = kind === 'team' ? normalizeTeam(parsed) : normalizeWorkflow(parsed);
  } catch {
    throw drift();
  }
  const frozen = normalized;
  let canonical;
  try {
    canonical = JSON.stringify(frozen);
  } catch {
    throw drift();
  }
  if (canonical !== row.definition_json || sha256(canonical) !== row.digest) throw drift();
  return Object.freeze({
    kind,
    id,
    revision: row.revision,
    digest: row.digest,
    definition: frozen,
  });
}

function readScoped(db, scope, request) {
  const row = selectRow(db, scope, request.kind, request.id, request.revision);
  return row ? validateStoredRow(row, scope, request.kind, request.id) : null;
}

function listScoped(db, scope, request) {
  const rows = db.prepare(
    `SELECT latest.id, latest.revision, latest.digest
     FROM main.${TABLE} latest
     JOIN (
       SELECT id, MAX(revision) AS revision
       FROM main.${TABLE}
       WHERE manager_session=? AND project_id=? AND kind=? AND id > ?
       GROUP BY id
     ) head ON head.id=latest.id AND head.revision=latest.revision
     WHERE latest.manager_session=? AND latest.project_id=? AND latest.kind=?
     ORDER BY latest.id COLLATE BINARY ASC
     LIMIT ?`
  ).all(
    scope.manager, scope.projectID, request.kind, request.after,
    scope.manager, scope.projectID, request.kind,
    request.limit + 1,
  );
  const page = [];
  for (const row of rows.slice(0, request.limit)) {
    if (typeof row.id !== 'string' || !SLUG.test(row.id) ||
        !Number.isSafeInteger(row.revision) || row.revision < 1 ||
        typeof row.digest !== 'string' || !DIGEST.test(row.digest)) {
      throw drift();
    }
    page.push(Object.freeze({ kind: request.kind, id: row.id, revision: row.revision, digest: row.digest }));
  }
  const nextAfter = rows.length > request.limit ? page.at(-1)?.id ?? null : null;
  return Object.freeze({ items: Object.freeze(page), nextAfter });
}

function saveScoped(db, scope, prepared) {
  let owned = false;
  try {
    owned = beginOwned(db, 'IMMEDIATE');
    const head = selectRow(db, scope, prepared.kind, prepared.id, undefined);
    if (!head) {
      if (prepared.expectedRevision !== 0) throw conflict();
      const now = Date.now();
      db.prepare(
        `INSERT INTO main.${TABLE}
          (manager_session, project_id, kind, id, revision, definition_json, digest, created_at)
         VALUES (?,?,?,?,1,?,?,?)`
      ).run(scope.manager, scope.projectID, prepared.kind, prepared.id,
        prepared.canonical, prepared.digest, now);
      db.exec('COMMIT');
      owned = false;
      return Object.freeze({
        kind: prepared.kind, id: prepared.id, revision: 1, digest: prepared.digest,
      });
    }

    if (prepared.expectedRevision !== head.revision) throw conflict();
    const current = validateStoredRow(head, scope, prepared.kind, prepared.id);
    if (current.digest === prepared.digest &&
        JSON.stringify(current.definition) === prepared.canonical) {
      db.exec('COMMIT');
      owned = false;
      return Object.freeze({
        kind: prepared.kind, id: prepared.id, revision: current.revision, digest: current.digest,
      });
    }

    const nextRevision = current.revision + 1;
    if (!Number.isSafeInteger(nextRevision) || nextRevision < 1) throw conflict();
    db.prepare(
      `INSERT INTO main.${TABLE}
        (manager_session, project_id, kind, id, revision, definition_json, digest, created_at)
       VALUES (?,?,?,?,?,?,?,?)`
    ).run(scope.manager, scope.projectID, prepared.kind, prepared.id, nextRevision,
      prepared.canonical, prepared.digest, Date.now());
    db.exec('COMMIT');
    owned = false;
    return Object.freeze({
      kind: prepared.kind, id: prepared.id, revision: nextRevision, digest: prepared.digest,
    });
  } catch (error) {
    if (owned) rollback(db);
    if (/UNIQUE|PRIMARY KEY|constraint failed/i.test(String(error?.message ?? error))) throw conflict();
    throw error;
  }
}

function planScoped(db, scope, request, bindDefinitions = false) {
  let owned = false;
  let teamRaw;
  let workflowRaw;
  try {
    owned = beginOwned(db, 'DEFERRED');
    teamRaw = selectRow(db, scope, 'team', request.team.id, request.team.revision);
    workflowRaw = selectRow(db, scope, 'workflow', request.workflow.id, request.workflow.revision);
    if (!teamRaw || !workflowRaw) {
      db.exec('COMMIT');
      owned = false;
      return null;
    }
    const team = validateStoredRow(teamRaw, scope, 'team', request.team.id);
    const workflow = validateStoredRow(workflowRaw, scope, 'workflow', request.workflow.id);
    db.exec('COMMIT');
    owned = false;
    const compiled = compilePlan(team.definition, workflow.definition);
    const plan = Object.freeze({
      team: Object.freeze({ id: team.id, revision: team.revision, digest: team.digest }),
      workflow: Object.freeze({ id: workflow.id, revision: workflow.revision, digest: workflow.digest }),
      stepOrder: Object.freeze([...compiled.stepOrder]),
    });
    return bindDefinitions ? Object.freeze({ scope, plan, team: team.definition, workflow: workflow.definition }) : plan;
  } catch (error) {
    if (owned) rollback(db);
    throw error;
  }
}

async function resolveVerifiedScope(resolveScope, call, capturedSessionID) {
  const candidate = resolveScope(call);
  if (types.isProxy(candidate)) {
    throw controlError(
      'The trusted host scope could not be verified; no playbook data was read or written.',
      'PLAYBOOK_SCOPE_UNVERIFIED',
    );
  }
  const resolved = types.isPromise(candidate) ? await candidate : candidate;
  if (types.isProxy(resolved)) {
    throw controlError(
      'The trusted host scope could not be verified; no playbook data was read or written.',
      'PLAYBOOK_SCOPE_UNVERIFIED',
    );
  }
  let scope;
  try {
    scope = readRecord(resolved, ['manager', 'projectID'], 'resolved scope');
  } catch {
    throw controlError(
      'The trusted host scope could not be verified; no playbook data was read or written.',
      'PLAYBOOK_SCOPE_UNVERIFIED',
    );
  }
  if (scope.manager !== capturedSessionID ||
      typeof scope.projectID !== 'string' || !PROJECT_ID.test(scope.projectID)) {
    throw controlError(
      'The trusted host scope did not match the captured manager session; no playbook data was read or written.',
      'PLAYBOOK_SCOPE_UNVERIFIED',
    );
  }
  return Object.freeze({ manager: capturedSessionID, projectID: scope.projectID });
}

export function createPlaybookLibrary(options) {
  if (!isPlainObject(options)) throw new TypeError('createPlaybookLibrary requires an options object.');
  const record = readRecord(options, ['db', 'resolveScope', 'initialize'], 'createPlaybookLibrary');
  const db = record.db;
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('createPlaybookLibrary requires a SQLite database handle.');
  }
  if (typeof record.resolveScope !== 'function') {
    throw new TypeError('createPlaybookLibrary requires a trusted resolveScope(call) adapter.');
  }
  let initialize = false;
  if (Object.hasOwn(record, 'initialize')) {
    if (typeof record.initialize !== 'boolean') throw new TypeError('createPlaybookLibrary initialize must be a boolean.');
    initialize = record.initialize;
  }

  if (initialize) initializeSchema(db);
  else assertSchema(db);

  async function save(input, call) {
    const sessionID = readCallSessionID(call);
    const prepared = snapshotSave(input);
    const scope = await resolveVerifiedScope(record.resolveScope, call, sessionID);
    return saveScoped(db, scope, prepared);
  }

  async function read(input, call) {
    const sessionID = readCallSessionID(call);
    const request = snapshotRead(input);
    const scope = await resolveVerifiedScope(record.resolveScope, call, sessionID);
    return readScoped(db, scope, request);
  }

  async function list(input, call) {
    const sessionID = readCallSessionID(call);
    const request = snapshotList(input);
    const scope = await resolveVerifiedScope(record.resolveScope, call, sessionID);
    return listScoped(db, scope, request);
  }

  async function plan(input, call) {
    const sessionID = readCallSessionID(call);
    const request = snapshotPlan(input);
    const scope = await resolveVerifiedScope(record.resolveScope, call, sessionID);
    return planScoped(db, scope, request);
  }

  // Internal run preparation needs the definitions and the authority that
  // selected them from one read snapshot, not independently resolved reads.
  async function planForRun(input, call) {
    const sessionID = readCallSessionID(call);
    const request = snapshotPlan(input);
    const scope = await resolveVerifiedScope(record.resolveScope, call, sessionID);
    return planScoped(db, scope, request, true);
  }

  return Object.freeze({ save, read, list, plan, planForRun });
}

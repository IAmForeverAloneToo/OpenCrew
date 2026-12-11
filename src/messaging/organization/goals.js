// Organization goals for Session Crew (checkpoint 10, core lane).
//
// This module is a source library only. It owns the persisted organization
// goal store for one exact trusted location: goals, one-hop manager
// delegation grants, append-only grant revocations, and immutable additive
// associations (links) to exact existing work records. It does not register
// tools, resolve live host identities itself, dispatch work, or grant any
// worker-management, write or execution authority. The trusted assembly
// injects the database handle, the already-canonicalized scope for this exact
// location, and the native locality adapter (allowSession) reused from the
// playbook stage scope rules.
//
// Authority contract:
// - Creation pins owner session, project and directory. Every access through
//   this instance is restricted to goals pinned to this instance's exact
//   scope; a goal stays anchored to its original location, not the owner's
//   future location, and delegates are anchored the same way.
// - The acting session identity comes only from host-own-data call.sessionID
//   and is rechecked natively (exists, not archived, exact project AND
//   location) asynchronously outside every transaction; after any target
//   await, the acting session's locality is the last native read.
// - A grant is created only by the goal owner for an exact non-self directly
//   owned active standalone worker (native locality precheck plus a serial
//   main.workers ownership/status recheck inside the write transaction). A
//   grant applies to that one goal only. Delegation is one hop: a delegate
//   never inherits the owner role and cannot re-delegate, and no caller role
//   can delegate through this module at all.
// - Revocation is append-only by exact grant ID; a regrant always gets a new
//   grant ID so a stale revoke cannot hit a successor. Revoked delegates can
//   no longer see the goal or its metadata through the grant.
// - Retirement suspends delegate access through a live main.workers ledger
//   check inside every read/write snapshot; association is proven at link
//   time (exact assignment owner, worker identity and ownership, or exact
//   run owner/project pin), never historically.
// - Links never change the assignment or run they reference: worker, owner,
//   status and dispatch are read exactly, never written. This module performs
//   no writes to legacy work tables (workers, assignments, crew playbook
//   runs) or the mailbox.
// - Managers' independent goals never require ancestor consent; grants govern
//   a particular goal only.
//
// The DDL checks and immutability triggers defend against ordinary
// application writes and accidental schema drift. They are not a security
// boundary against a privileged database process that can drop or redefine
// schema.
import { createHash, randomUUID } from 'node:crypto';
import { types } from 'node:util';
import { ManagerControlError } from '../manager-controls.js';

const GOALS_TABLE = 'crew_org_goals';
const GRANTS_TABLE = 'crew_org_goal_grants';
const REVOCATIONS_TABLE = 'crew_org_goal_grant_revocations';
const LINKS_TABLE = 'crew_org_goal_links';

const GOALS_TRIGGER_UPDATE = 'crew_org_goals_immutable_update';
const GOALS_TRIGGER_DELETE = 'crew_org_goals_immutable_delete';
const GRANTS_TRIGGER_UPDATE = 'crew_org_goal_grants_immutable_update';
const GRANTS_TRIGGER_DELETE = 'crew_org_goal_grants_immutable_delete';
const REVOCATIONS_TRIGGER_UPDATE = 'crew_org_goal_grant_revocations_immutable_update';
const REVOCATIONS_TRIGGER_DELETE = 'crew_org_goal_grant_revocations_immutable_delete';
const LINKS_TRIGGER_UPDATE = 'crew_org_goal_links_immutable_update';
const LINKS_TRIGGER_DELETE = 'crew_org_goal_links_immutable_delete';

const ASSIGNMENTS_TABLE = 'assignments';
const SINGLE_RUNS_TABLE = 'crew_playbook_runs';
const GRAPH_RUNS_TABLE = 'crew_playbook_graph_runs';

const GOALS_TABLE_DDL = `
  CREATE TABLE main.${GOALS_TABLE} (
    id TEXT NOT NULL,
    owner_session TEXT NOT NULL,
    project_id TEXT NOT NULL,
    directory TEXT NOT NULL,
    title TEXT NOT NULL,
    brief TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (id),
    UNIQUE (project_id, directory, owner_session, idempotency_key)
  )
`;
const EXPECTED_GOALS_TABLE_DDL = `
  CREATE TABLE ${GOALS_TABLE} (
    id TEXT NOT NULL,
    owner_session TEXT NOT NULL,
    project_id TEXT NOT NULL,
    directory TEXT NOT NULL,
    title TEXT NOT NULL,
    brief TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (id),
    UNIQUE (project_id, directory, owner_session, idempotency_key)
  )
`;
const GRANTS_TABLE_DDL = `
  CREATE TABLE main.${GRANTS_TABLE} (
    grant_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    manager_session TEXT NOT NULL,
    granted_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (grant_id)
  )
`;
const EXPECTED_GRANTS_TABLE_DDL = `
  CREATE TABLE ${GRANTS_TABLE} (
    grant_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    manager_session TEXT NOT NULL,
    granted_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (grant_id)
  )
`;
const REVOCATIONS_TABLE_DDL = `
  CREATE TABLE main.${REVOCATIONS_TABLE} (
    grant_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    revoked_by TEXT NOT NULL,
    revoked_at INTEGER NOT NULL,
    PRIMARY KEY (grant_id)
  )
`;
const EXPECTED_REVOCATIONS_TABLE_DDL = `
  CREATE TABLE ${REVOCATIONS_TABLE} (
    grant_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    revoked_by TEXT NOT NULL,
    revoked_at INTEGER NOT NULL,
    PRIMARY KEY (grant_id)
  )
`;
const LINKS_TABLE_DDL = `
  CREATE TABLE main.${LINKS_TABLE} (
    link_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    source_id TEXT NOT NULL,
    manager_session TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (link_id),
    UNIQUE (goal_id, kind, source_id)
  )
`;
const EXPECTED_LINKS_TABLE_DDL = `
  CREATE TABLE ${LINKS_TABLE} (
    link_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    source_id TEXT NOT NULL,
    manager_session TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (link_id),
    UNIQUE (goal_id, kind, source_id)
  )
`;

function immutableTriggerDDL(table, name) {
  return [
    `CREATE TRIGGER main.${name}\n  BEFORE UPDATE ON main.${table}\n  BEGIN\n    SELECT RAISE(ABORT, 'crew organization goals records are immutable');\n  END`,
    `CREATE TRIGGER main.${name}\n  BEFORE DELETE ON main.${table}\n  BEGIN\n    SELECT RAISE(ABORT, 'crew organization goals records are immutable');\n  END`,
  ];
}

const EXPECTED_IMMUTABLE_TRIGGER_DDL = (table, name) => `
  CREATE TRIGGER ${name}
  BEFORE ${name.endsWith('_delete') ? 'DELETE' : 'UPDATE'} ON main.${table}
  BEGIN
    SELECT RAISE(ABORT, 'crew organization goals records are immutable');
  END
`;

// SQLite REPLACE bypasses DELETE triggers when recursive_triggers is off.
// Cover every UNIQUE key at INSERT time, not just each table's primary key.
const IMMUTABLE_INSERT_PREDICATES = Object.freeze({
  [GOALS_TABLE]: 'id=NEW.id OR (project_id=NEW.project_id AND directory=NEW.directory AND owner_session=NEW.owner_session AND idempotency_key=NEW.idempotency_key)',
  [GRANTS_TABLE]: 'grant_id=NEW.grant_id OR (goal_id=NEW.goal_id AND manager_session=NEW.manager_session AND NOT EXISTS (SELECT 1 FROM main.' + REVOCATIONS_TABLE + ' r WHERE r.grant_id=prior.grant_id))',
  [REVOCATIONS_TABLE]: 'grant_id=NEW.grant_id',
  [LINKS_TABLE]: 'link_id=NEW.link_id OR (goal_id=NEW.goal_id AND kind=NEW.kind AND source_id=NEW.source_id)',
});
const immutableInsertName = table => `${table}_immutable_insert`;
const immutableInsertDDL = (table, qualifier='') => `
  CREATE TRIGGER ${qualifier}${immutableInsertName(table)}
  BEFORE INSERT ON main.${table}
  WHEN EXISTS (SELECT 1 FROM main.${table} prior WHERE ${IMMUTABLE_INSERT_PREDICATES[table]})
  BEGIN
    SELECT RAISE(ABORT, 'crew organization goals records are immutable');
  END
`;

const GOALS_IMMUTABLE_UPDATE_DDL = immutableTriggerDDL(GOALS_TABLE, GOALS_TRIGGER_UPDATE)[0];
const GOALS_IMMUTABLE_DELETE_DDL = immutableTriggerDDL(GOALS_TABLE, GOALS_TRIGGER_DELETE)[1];
const GRANTS_IMMUTABLE_UPDATE_DDL = immutableTriggerDDL(GRANTS_TABLE, GRANTS_TRIGGER_UPDATE)[0];
const GRANTS_IMMUTABLE_DELETE_DDL = immutableTriggerDDL(GRANTS_TABLE, GRANTS_TRIGGER_DELETE)[1];
const REVOCATIONS_IMMUTABLE_UPDATE_DDL = immutableTriggerDDL(REVOCATIONS_TABLE, REVOCATIONS_TRIGGER_UPDATE)[0];
const REVOCATIONS_IMMUTABLE_DELETE_DDL = immutableTriggerDDL(REVOCATIONS_TABLE, REVOCATIONS_TRIGGER_DELETE)[1];
const LINKS_IMMUTABLE_UPDATE_DDL = immutableTriggerDDL(LINKS_TABLE, LINKS_TRIGGER_UPDATE)[0];
const LINKS_IMMUTABLE_DELETE_DDL = immutableTriggerDDL(LINKS_TABLE, LINKS_TRIGGER_DELETE)[1];

export const ORG_GOAL_TABLE_NAMES = Object.freeze([GOALS_TABLE, GRANTS_TABLE, REVOCATIONS_TABLE, LINKS_TABLE]);

const EXPECTED_GOALS_COLUMNS = Object.freeze([
  Object.freeze({ name: 'id', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'owner_session', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'project_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'directory', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'title', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'brief', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'idempotency_key', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'payload_hash', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'created_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);
const EXPECTED_GRANTS_COLUMNS = Object.freeze([
  Object.freeze({ name: 'grant_id', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'goal_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'manager_session', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'granted_by', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'created_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);
const EXPECTED_REVOCATIONS_COLUMNS = Object.freeze([
  Object.freeze({ name: 'grant_id', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'goal_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'revoked_by', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'revoked_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);
const EXPECTED_LINKS_COLUMNS = Object.freeze([
  Object.freeze({ name: 'link_id', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'goal_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'kind', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'source_id', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'manager_session', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'created_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);

const UUID_SUFFIX = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const GOAL_ID = new RegExp(`^goal_${UUID_SUFFIX}$`);
const GRANT_ID = new RegExp(`^grant_${UUID_SUFFIX}$`);
const ASSIGNMENT_ID = new RegExp(`^asg_${UUID_SUFFIX}$`);
const SINGLE_RUN_ID = new RegExp(`^pbrun_${UUID_SUFFIX}$`);
const GRAPH_RUN_ID = new RegExp(`^pbgraph_${UUID_SUFFIX}$`);
const SESSION_ID = /^ses_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const LINK_KINDS = Object.freeze(['assignment', 'run']);

const CREATE_KEYS = Object.freeze(['title', 'brief', 'idempotency_key']);
const LIST_KEYS = Object.freeze(['limit', 'after']);
const READ_KEYS = Object.freeze(['goal_id']);
const DELEGATE_KEYS = Object.freeze(['goal_id', 'manager']);
const REVOKE_KEYS = Object.freeze(['goal_id', 'grant_id']);
const LINK_INPUT_KEYS = Object.freeze(['goal_id', 'kind', 'id']);

const MAX_TITLE_CHARS = 200;
const MAX_BRIEF_CHARS = 10_000;
const MAX_KEY_CHARS = 200;
const MAX_DIRECTORY_CHARS = 1024;
const LIST_DEFAULT_LIMIT = 25;
const LIST_MAX_LIMIT = 50;
// Creation caps double as projection bounds, so a read never silently omits
// an association that a write admitted.
const MAX_LINKS_PER_GOAL = 200;
const MAX_GRANTS_PER_GOAL = 200;
const MAX_ACTIVE_GRANTS_PER_GOAL = 50;

function nowMs() { return Date.now(); }

function newGoalID() { return `goal_${randomUUID()}`; }
function newGrantID() { return `grant_${randomUUID()}`; }
function newLinkID() { return `glink_${randomUUID()}`; }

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
  return controlError(message, 'ORG_GOAL_INVALID_INPUT');
}

// One indistinguishable refusal for every missing or foreign target in a
// mutation: unknown goal, goal not owned by the actor, foreign worker or
// work record. Nothing about the target's existence is revealed.
function unavailable() {
  return controlError(
    'No goal matching that request is available to this session; nothing was changed.',
    'ORG_GOAL_UNAVAILABLE',
  );
}

function conflict() {
  return controlError(
    'That idempotency key was already used with a different goal payload; no new goal was created.',
    'ORG_GOAL_IDEMPOTENCY_CONFLICT',
  );
}

function schemaError(detail) {
  return controlError(
    `Session Crew organization goal storage is missing, partial or malformed${detail ? `: ${detail}` : ''}. Explicit initialization in a trusted stage is required; no repair was attempted.`,
    'ORG_GOAL_SCHEMA_INVALID',
  );
}

function notInitialized() {
  return controlError(
    'Session Crew organization goal storage is not initialized in this mailbox. Initialize it explicitly in a trusted stage.',
    'ORG_GOAL_NOT_INITIALIZED',
  );
}

function actorNotLocal() {
  return controlError(
    'The acting session does not currently match this exact project and location; no goal state was changed.',
    'ORG_GOAL_ACTOR_NOT_LOCAL',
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
        'Session Crew organization goal storage cannot start its own transaction inside another open transaction; no state was changed.',
        'ORG_GOAL_TRANSACTION_OPEN',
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
  const goalsTable = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(GOALS_TABLE);
  if (!goalsTable) throw notInitialized();
  if (goalsTable.type !== 'table') throw schemaError('the reserved goals name is not a table');
  if (normalizeDDL(goalsTable.sql) !== normalizeDDL(EXPECTED_GOALS_TABLE_DDL)) {
    throw schemaError('goals table DDL does not match the owned definition');
  }
  assertColumns(db, GOALS_TABLE, EXPECTED_GOALS_COLUMNS);
  assertImmutabilityTriggers(db, GOALS_TABLE, GOALS_TRIGGER_UPDATE, GOALS_TRIGGER_DELETE);

  const grantsTable = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(GRANTS_TABLE);
  if (!grantsTable || grantsTable.type !== 'table') throw schemaError('the grants table is missing');
  if (normalizeDDL(grantsTable.sql) !== normalizeDDL(EXPECTED_GRANTS_TABLE_DDL)) {
    throw schemaError('grants table DDL does not match the owned definition');
  }
  assertColumns(db, GRANTS_TABLE, EXPECTED_GRANTS_COLUMNS);
  assertImmutabilityTriggers(db, GRANTS_TABLE, GRANTS_TRIGGER_UPDATE, GRANTS_TRIGGER_DELETE);

  const revocationsTable = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(REVOCATIONS_TABLE);
  if (!revocationsTable || revocationsTable.type !== 'table') {
    throw schemaError('the grant revocations table is missing');
  }
  if (normalizeDDL(revocationsTable.sql) !== normalizeDDL(EXPECTED_REVOCATIONS_TABLE_DDL)) {
    throw schemaError('grant revocations table DDL does not match the owned definition');
  }
  assertColumns(db, REVOCATIONS_TABLE, EXPECTED_REVOCATIONS_COLUMNS);
  assertImmutabilityTriggers(db, REVOCATIONS_TABLE, REVOCATIONS_TRIGGER_UPDATE, REVOCATIONS_TRIGGER_DELETE);

  const linksTable = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(LINKS_TABLE);
  if (!linksTable || linksTable.type !== 'table') throw schemaError('the links table is missing');
  if (normalizeDDL(linksTable.sql) !== normalizeDDL(EXPECTED_LINKS_TABLE_DDL)) {
    throw schemaError('links table DDL does not match the owned definition');
  }
  assertColumns(db, LINKS_TABLE, EXPECTED_LINKS_COLUMNS);
  assertImmutabilityTriggers(db, LINKS_TABLE, LINKS_TRIGGER_UPDATE, LINKS_TRIGGER_DELETE);
}

function initializeSchema(db) {
  let owned = false;
  try {
    owned = beginOwned(db, 'IMMEDIATE');
    const reserved = db.prepare("SELECT name FROM main.sqlite_schema WHERE lower(name) GLOB 'crew_org_goal*' OR lower(name) GLOB 'idx_crew_org_goal*' LIMIT 1").get();
    if (!reserved) {
      db.exec(GOALS_TABLE_DDL);
      db.exec(GOALS_IMMUTABLE_UPDATE_DDL);
      db.exec(GOALS_IMMUTABLE_DELETE_DDL);
      db.exec(GRANTS_TABLE_DDL);
      db.exec(GRANTS_IMMUTABLE_UPDATE_DDL);
      db.exec(GRANTS_IMMUTABLE_DELETE_DDL);
      db.exec(REVOCATIONS_TABLE_DDL);
      db.exec(REVOCATIONS_IMMUTABLE_UPDATE_DDL);
      db.exec(REVOCATIONS_IMMUTABLE_DELETE_DDL);
      db.exec(LINKS_TABLE_DDL);
      db.exec(LINKS_IMMUTABLE_UPDATE_DDL);
      db.exec(LINKS_IMMUTABLE_DELETE_DDL);
      for (const table of ORG_GOAL_TABLE_NAMES) db.exec(immutableInsertDDL(table, 'main.'));
      db.exec(`CREATE INDEX main.idx_crew_org_goals_scope_owner ON ${GOALS_TABLE}(project_id, directory, owner_session, id)`);
      db.exec(`CREATE INDEX main.idx_crew_org_goal_grants_goal ON ${GRANTS_TABLE}(goal_id, manager_session)`);
      db.exec(`CREATE INDEX main.idx_crew_org_goal_grant_revocations_goal ON ${REVOCATIONS_TABLE}(goal_id)`);
      db.exec(`CREATE INDEX main.idx_crew_org_goal_links_goal ON ${LINKS_TABLE}(goal_id)`);
    } else if (!db.prepare('SELECT 1 FROM main.sqlite_schema WHERE name=? AND type=?').get(GOALS_TABLE, 'table')) {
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

// ---- projections (metadata only; never linked briefs, reports, mail or decisions) ----

function goalRecord(row) {
  return Object.freeze({
    goalID: row.id,
    title: row.title,
    brief: row.brief,
    ownerSessionID: row.owner_session,
  });
}

function grantProjection(row, active) {
  return Object.freeze({
    grantID: row.grant_id,
    managerSessionID: row.manager_session,
    active,
  });
}

function linkProjection(row) {
  return Object.freeze({
    kind: row.kind,
    id: row.source_id,
    managerSessionID: row.manager_session,
  });
}

// ---- scoped row helpers ----

function goalRow(db, goalID, scope) {
  return db.prepare(
    `SELECT * FROM main.${GOALS_TABLE} WHERE id=? AND project_id=? AND directory=?`
  ).get(goalID, scope.projectID, scope.directory) ?? null;
}

function goalRowForReplay(db, scope, owner, key) {
  return db.prepare(
    `SELECT * FROM main.${GOALS_TABLE} WHERE project_id=? AND directory=? AND owner_session=? AND idempotency_key=?`
  ).get(scope.projectID, scope.directory, owner, key) ?? null;
}

function activeGrantExists(db, goalID, managerSession) {
  return Boolean(db.prepare(
    `SELECT 1 FROM main.${GRANTS_TABLE} g WHERE g.goal_id=? AND g.manager_session=?
       AND NOT EXISTS (SELECT 1 FROM main.${REVOCATIONS_TABLE} rv WHERE rv.grant_id=g.grant_id) LIMIT 1`
  ).get(goalID, managerSession));
}

function activeWorkerLedgerRow(db, workerSession, managerSession) {
  return db.prepare(
    `SELECT 1 FROM main.workers WHERE session_id=? AND manager=? AND status='active' LIMIT 1`
  ).get(workerSession, managerSession) ?? null;
}

// Owner, or a still-granted delegate whose worker ledger row is still active
// under the goal owner. This is the live retirement check and it only ever
// runs inside a read or write snapshot.
function goalAccess(db, goal, sessionID) {
  if (goal.owner_session === sessionID) return 'owner';
  if (!activeGrantExists(db, goal.id, sessionID)) return null;
  if (!activeWorkerLedgerRow(db, sessionID, goal.owner_session)) return null;
  return 'delegate';
}

function assignmentRow(db, assignmentID) {
  try {
    return db.prepare(
      `SELECT id, manager_session, worker_session FROM main.${ASSIGNMENTS_TABLE} WHERE id=?`
    ).get(assignmentID) ?? null;
  } catch (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
}

function runTableFor(runID) {
  if (SINGLE_RUN_ID.test(runID)) return SINGLE_RUNS_TABLE;
  if (GRAPH_RUN_ID.test(runID)) return GRAPH_RUNS_TABLE;
  return null;
}

function runRow(db, runID) {
  const table = runTableFor(runID);
  if (!table) return null;
  try {
    return db.prepare(
      `SELECT id, manager_session, project_id FROM main.${table} WHERE id=?`
    ).get(runID) ?? null;
  } catch (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
}

// ---- input readers ----

function readActor(actor) {
  if (typeof actor !== 'string' || actor.length > 128 || !SESSION_ID.test(actor)) {
    throw controlError(
      'The trusted actor must be the exact host-authenticated session ID from host-own-data call.sessionID.',
      'ORG_GOAL_ACTOR_INVALID',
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

function readTitle(input) {
  if (typeof input.title !== 'string' || !input.title.trim()) {
    throw invalid('"title" must be a non-empty string.');
  }
  const title = input.title.trim();
  if (title.length > MAX_TITLE_CHARS) {
    throw invalid(`"title" must be at most ${MAX_TITLE_CHARS} characters; nothing was truncated or written.`);
  }
  assertUnicode(title, '"title"');
  return title;
}

// The brief is manager text stored byte-preserved: it is never trimmed and an
// empty brief is allowed. Nothing is ever truncated.
function readBrief(input) {
  if (typeof input.brief !== 'string') throw invalid('"brief" must be a string.');
  if (input.brief.length > MAX_BRIEF_CHARS) {
    throw invalid(`"brief" must be at most ${MAX_BRIEF_CHARS} characters; nothing was truncated or written.`);
  }
  assertUnicode(input.brief, '"brief"');
  return input.brief;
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
  if (typeof input.after !== 'string' || !GOAL_ID.test(input.after)) {
    throw invalid('"after" must be the exact goal ID from a previous page.');
  }
  return input.after;
}

function readManagerSession(input) {
  if (typeof input.manager !== 'string' || input.manager.length > 128 || !SESSION_ID.test(input.manager)) {
    throw invalid('"manager" must be an exact full session ID beginning with ses_.');
  }
  return input.manager;
}

function readLinkKind(input) {
  if (typeof input.kind !== 'string' || !LINK_KINDS.includes(input.kind)) {
    throw invalid(`"kind" must be one of ${LINK_KINDS.join(', ')}.`);
  }
  return input.kind;
}

function readLinkSourceID(input) {
  const kind = input.kind;
  if (kind === 'assignment') {
    if (typeof input.id !== 'string' || !ASSIGNMENT_ID.test(input.id)) {
      throw invalid('"id" must be the exact assignment ID beginning with asg_.');
    }
    return input.id;
  }
  if (typeof input.id === 'string' && input.id.startsWith('run_')) {
    throw invalid('built-in run_ identifiers have no persisted project pin in this slice; use the exact pbrun_ or pbgraph_ run ID.');
  }
  if (typeof input.id !== 'string' || (!SINGLE_RUN_ID.test(input.id) && !GRAPH_RUN_ID.test(input.id))) {
    throw invalid('"id" must be the exact playbook run ID beginning with pbrun_ or pbgraph_.');
  }
  return input.id;
}

// ---- factory ----

// This bridge is for another trusted controller sharing the mailbox handle.
// It is never a tool action, and its check must use the consumer's snapshot.
const authorityByController = new WeakMap();

export function getOrganizationGoalAuthorization(controller) {
  const authority = authorityByController.get(controller);
  if (!authority) throw new TypeError('Goal authority requires the exact organization controller.');
  return authority;
}

export function createOrganizationGoals(options) {
  if (!isPlainObject(options)) throw new TypeError('createOrganizationGoals requires an options object.');
  const record = readRecord(options, ['db', 'scope', 'allowSession', 'initialize'], 'createOrganizationGoals');
  const db = record.db;
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('createOrganizationGoals requires a SQLite database handle.');
  }
  const scope = readRecord(record.scope, ['projectID', 'directory'], 'createOrganizationGoals scope');
  if (typeof scope.projectID !== 'string' || !PROJECT_ID.test(scope.projectID)) {
    throw new TypeError('createOrganizationGoals requires a trusted canonicalized scope.projectID.');
  }
  if (typeof scope.directory !== 'string' || !scope.directory.trim() || scope.directory.length > MAX_DIRECTORY_CHARS ||
      /[\u0000-\u001f\u007f]/.test(scope.directory)) {
    throw new TypeError('createOrganizationGoals requires a trusted canonicalized scope.directory.');
  }
  if (typeof record.allowSession !== 'function') {
    throw new TypeError('createOrganizationGoals requires the trusted native locality adapter allowSession(sessionID).');
  }
  let initialize = false;
  if (Object.hasOwn(record, 'initialize')) {
    if (typeof record.initialize !== 'boolean') throw new TypeError('createOrganizationGoals initialize must be a boolean.');
    initialize = record.initialize;
  }
  if (!db.prepare(`SELECT 1 FROM main.sqlite_master WHERE type='table' AND name='workers'`).get()) {
    throw new TypeError('createOrganizationGoals requires the workers table for exact manager/worker authority.');
  }

  if (initialize) initializeSchema(db);
  else assertSchema(db);

  const allowSession = record.allowSession;
  const pinnedScope = Object.freeze({ projectID: scope.projectID, directory: scope.directory });

  // Trusted async native locality check for one session against this exact
  // location (the goal's original location). Always called outside any
  // transaction; never holds a lock across an await.
  async function nativeLocal(sessionID) {
    return (await allowSession(sessionID)) === true;
  }

  async function requireActorLocal(sessionID) {
    if ((await allowSession(sessionID)) !== true) throw actorNotLocal();
  }

  async function create(input, actor) {
    const sessionID = readActor(actor);
    const value = readRecord(input, CREATE_KEYS, 'goal create');
    const title = readTitle(value);
    const brief = readBrief(value);
    const idempotencyKey = readIdempotencyKey(value);
    await requireActorLocal(sessionID);
    const payloadHash = sha256(JSON.stringify({ v: 1, title, brief }));
    return transaction(db, () => {
      const existing = goalRowForReplay(db, pinnedScope, sessionID, idempotencyKey);
      if (existing) {
        if (existing.payload_hash === payloadHash) return goalRecord(existing);
        throw conflict();
      }
      const goalID = newGoalID();
      const now = nowMs();
      try {
        db.prepare(
          `INSERT INTO main.${GOALS_TABLE}
             (id, owner_session, project_id, directory, title, brief, idempotency_key, payload_hash, created_at)
           VALUES (?,?,?,?,?,?,?,?,?)`
        ).run(goalID, sessionID, pinnedScope.projectID, pinnedScope.directory, title, brief, idempotencyKey, payloadHash, now);
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        const raced = goalRowForReplay(db, pinnedScope, sessionID, idempotencyKey);
        if (raced && raced.payload_hash === payloadHash) return goalRecord(raced);
        throw conflict();
      }
      return Object.freeze({ goalID, title, brief, ownerSessionID: sessionID });
    });
  }

  async function list(input, actor) {
    const sessionID = readActor(actor);
    const value = readRecord(input, LIST_KEYS, 'goal list');
    const limit = readListLimit(value);
    const after = readListAfter(value);
    // An actor outside this exact native project and location is refused
    // (null), indistinguishable from an unavailable scope.
    if (!(await nativeLocal(sessionID))) return null;
    const rows = db.prepare(
      `SELECT g.* FROM main.${GOALS_TABLE} g
        WHERE g.project_id=? AND g.directory=? AND g.id>? AND (
          g.owner_session=? OR EXISTS (
            SELECT 1 FROM main.${GRANTS_TABLE} gr
             WHERE gr.goal_id=g.id AND gr.manager_session=?
               AND NOT EXISTS (SELECT 1 FROM main.${REVOCATIONS_TABLE} rv WHERE rv.grant_id=gr.grant_id)
               AND EXISTS (SELECT 1 FROM main.workers w
                            WHERE w.session_id=gr.manager_session AND w.manager=g.owner_session AND w.status='active')
          )
        ) ORDER BY g.id ASC LIMIT ?`
    ).all(pinnedScope.projectID, pinnedScope.directory, after, sessionID, sessionID, limit + 1);
    const items = rows.slice(0, limit).map(goalRecord);
    const nextAfter = rows.length > limit && items.length ? items[items.length - 1].goalID : null;
    return { items, nextAfter };
  }

  async function read(input, actor) {
    const sessionID = readActor(actor);
    const value = readRecord(input, READ_KEYS, 'goal read');
    const goalID = readGoalIDValue(value.goal_id, 'goal_id');
    if (!(await nativeLocal(sessionID))) return null;
    return transaction(db, () => {
      const goal = goalRow(db, goalID, pinnedScope);
      if (!goal) return null;
      const access = goalAccess(db, goal, sessionID);
      if (!access) return null;
      const owner = access === 'owner';
      // A delegate sees only the links it recorded itself; the owner retains
      // the full historical association metadata. Grants stay owner-only.
      const linkParams = owner ? [goal.id] : [goal.id, sessionID];
      const links = db.prepare(
        `SELECT * FROM main.${LINKS_TABLE} WHERE goal_id=?${owner ? '' : ' AND manager_session=?'}
          ORDER BY created_at ASC, link_id ASC LIMIT ?`
      ).all(...linkParams, MAX_LINKS_PER_GOAL).map(linkProjection);
      const grants = owner
        ? db.prepare(
            `SELECT g.*,
                    CASE WHEN EXISTS (SELECT 1 FROM main.${REVOCATIONS_TABLE} rv WHERE rv.grant_id=g.grant_id)
                      THEN 0 ELSE 1 END AS active
               FROM main.${GRANTS_TABLE} g WHERE g.goal_id=?
              ORDER BY g.created_at ASC, g.grant_id ASC LIMIT ?`
          ).all(goal.id, MAX_GRANTS_PER_GOAL)
            .map(row => grantProjection(row, row.active === 1))
        : [];
      return Object.freeze({
        goal: goalRecord(goal),
        links,
        grants,
      });
    }, 'DEFERRED');
  }

  async function delegate(input, actor) {
    const sessionID = readActor(actor);
    const value = readRecord(input, DELEGATE_KEYS, 'goal delegate');
    const goalID = readGoalIDValue(value.goal_id, 'goal_id');
    const manager = readManagerSession(value);
    if (manager === sessionID) {
      throw controlError(
        'A goal cannot be delegated to its own owner session; no grant was created.',
        'ORG_GOAL_SELF_DELEGATION',
      );
    }
    // Acting-session precheck, then the trusted native locality precheck for
    // the delegate target, all async outside the transaction. Delegate
    // locality stays anchored to this goal's original location, not the
    // owner's future location.
    await requireActorLocal(sessionID);
    const targetLocal = await nativeLocal(manager);
    // Last native read: recheck the acting session's current scope after the
    // target awaits.
    await requireActorLocal(sessionID);
    if (!targetLocal) throw unavailable();
    return transaction(db, () => {
      const goal = goalRow(db, goalID, pinnedScope);
      if (!goal || goal.owner_session !== sessionID) throw unavailable();
      // Serial recheck of exact direct ownership and active status under the
      // write transaction.
      if (!activeWorkerLedgerRow(db, manager, sessionID)) throw unavailable();
      const existing = db.prepare(
        `SELECT g.grant_id, g.manager_session FROM main.${GRANTS_TABLE} g
          WHERE g.goal_id=? AND g.manager_session=?
            AND NOT EXISTS (SELECT 1 FROM main.${REVOCATIONS_TABLE} r WHERE r.grant_id=g.grant_id)
          LIMIT 2`
      ).all(goal.id, manager);
      if (existing.length > 1) throw schemaError('duplicate live grants for this goal and delegate');
      if (existing.length === 1) return grantProjection(existing[0], true);
      const totalGrants = Number(db.prepare(
        `SELECT COUNT(*) n FROM main.${GRANTS_TABLE} WHERE goal_id=?`
      ).get(goal.id).n);
      if (totalGrants >= MAX_GRANTS_PER_GOAL) {
        throw controlError(
          'This goal already retains the maximum number of grant records; create a new goal for further delegation.',
          'ORG_GOAL_GRANTS_FULL',
        );
      }
      const activeGrants = Number(db.prepare(
        `SELECT COUNT(*) n FROM main.${GRANTS_TABLE} g WHERE g.goal_id=?
           AND NOT EXISTS (SELECT 1 FROM main.${REVOCATIONS_TABLE} rv WHERE rv.grant_id=g.grant_id)`
      ).get(goal.id).n);
      if (activeGrants >= MAX_ACTIVE_GRANTS_PER_GOAL) {
        throw controlError(
          'This goal already has the maximum number of active grants; revoke one before delegating again.',
          'ORG_GOAL_GRANTS_FULL',
        );
      }
      const grantID = newGrantID();
      db.prepare(
        `INSERT INTO main.${GRANTS_TABLE} (grant_id, goal_id, manager_session, granted_by, created_at)
         VALUES (?,?,?,?,?)`
      ).run(grantID, goal.id, manager, sessionID, nowMs());
      return grantProjection({ grant_id: grantID, manager_session: manager }, true);
    });
  }

  async function revoke(input, actor) {
    const sessionID = readActor(actor);
    const value = readRecord(input, REVOKE_KEYS, 'goal revoke');
    const goalID = readGoalIDValue(value.goal_id, 'goal_id');
    if (typeof value.grant_id !== 'string' || !GRANT_ID.test(value.grant_id)) {
      throw invalid('"grant_id" must be the exact grant ID beginning with grant_.');
    }
    const grantID = value.grant_id;
    await requireActorLocal(sessionID);
    return transaction(db, () => {
      const goal = goalRow(db, goalID, pinnedScope);
      if (!goal || goal.owner_session !== sessionID) throw unavailable();
      const grant = db.prepare(
        `SELECT * FROM main.${GRANTS_TABLE} WHERE grant_id=? AND goal_id=?`
      ).get(grantID, goal.id);
      if (!grant) throw unavailable();
      const existing = db.prepare(
        `SELECT 1 FROM main.${REVOCATIONS_TABLE} WHERE grant_id=?`
      ).get(grant.grant_id);
      if (!existing) {
        // Append-only revocation by the exact grant ID. A regrant always
        // carries a new grant ID, so this can never hit a successor.
        db.prepare(
          `INSERT INTO main.${REVOCATIONS_TABLE} (grant_id, goal_id, revoked_by, revoked_at)
           VALUES (?,?,?,?)`
        ).run(grant.grant_id, goal.id, sessionID, nowMs());
      }
      return grantProjection(grant, false);
    });
  }

  async function link(input, actor) {
    const sessionID = readActor(actor);
    const value = readRecord(input, LINK_INPUT_KEYS, 'goal link');
    const goalID = readGoalIDValue(value.goal_id, 'goal_id');
    const kind = readLinkKind(value);
    const sourceID = readLinkSourceID(value);
    // Exact caller-owned target, read outside the transaction first so the
    // native locality precheck knows which worker session to check.
    const target = kind === 'assignment' ? assignmentRow(db, sourceID) : runRow(db, sourceID);
    if (!target || target.manager_session !== sessionID) throw unavailable();
    // Acting-session precheck before the target awaits.
    await requireActorLocal(sessionID);
    if (kind === 'assignment') {
      // The assignment worker's exact native scope, checked against this
      // goal's original location, async outside the transaction.
      if (!(await nativeLocal(target.worker_session))) throw unavailable();
    }
    // Last native read: recheck the acting session's current scope after the
    // target awaits.
    await requireActorLocal(sessionID);
    return transaction(db, () => {
      const goal = goalRow(db, goalID, pinnedScope);
      if (!goal) throw unavailable();
      if (!goalAccess(db, goal, sessionID)) throw unavailable();
      if (kind === 'assignment') {
        // Worker ID and ownership rechecked under the link transaction: this
        // proves scope at association, not historical native project.
        const row = assignmentRow(db, sourceID);
        if (!row || row.manager_session !== sessionID || row.worker_session !== target.worker_session) {
          throw unavailable();
        }
        if (!activeWorkerLedgerRow(db, row.worker_session, sessionID)) throw unavailable();
      } else {
        const row = runRow(db, sourceID);
        if (!row || row.manager_session !== sessionID || row.project_id !== pinnedScope.projectID) {
          throw unavailable();
        }
      }
      const existing = db.prepare(
        `SELECT * FROM main.${LINKS_TABLE} WHERE goal_id=? AND kind=? AND source_id=?`
      ).get(goal.id, kind, sourceID);
      if (existing) {
        if (existing.manager_session === sessionID) return linkProjection(existing);
        throw controlError(
          'That work item is already associated with this goal by another manager; no link was created.',
          'ORG_GOAL_LINK_CONFLICT',
        );
      }
      const linkCount = Number(db.prepare(
        `SELECT COUNT(*) n FROM main.${LINKS_TABLE} WHERE goal_id=?`
      ).get(goal.id).n);
      if (linkCount >= MAX_LINKS_PER_GOAL) {
        throw controlError(
          'This goal already retains the maximum number of link records; no link was created.',
          'ORG_GOAL_LINKS_FULL',
        );
      }
      const linkID = newLinkID();
      db.prepare(
        `INSERT INTO main.${LINKS_TABLE} (link_id, goal_id, kind, source_id, manager_session, created_at)
         VALUES (?,?,?,?,?,?)`
      ).run(linkID, goal.id, kind, sourceID, sessionID, nowMs());
      return linkProjection({ kind, source_id: sourceID, manager_session: sessionID });
    });
  }

  const controller = Object.freeze({ create, list, read, delegate, revoke, link });
  authorityByController.set(controller, (goalID, actor) => {
    if (db.isTransaction !== true || typeof goalID !== 'string' || !GOAL_ID.test(goalID) ||
        typeof actor !== 'string' || actor.length > 128 || !SESSION_ID.test(actor)) return null;
    const goal = goalRow(db, goalID, pinnedScope);
    return goal ? goalAccess(db, goal, actor) : null;
  });
  return controller;
}

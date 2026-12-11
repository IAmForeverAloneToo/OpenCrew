// Additive supervisor catalog for the production supervision-release mailbox.
//
// The two supervisor tables are the only objects this lane owns. They are
// created exclusively inside an authorized write — never at startup and never
// by a default-inert service — and they never raise the mailbox schema
// version: the exact old 0.4 runtime keeps reading the same schema-2 database.
//
// Validation is fail-closed: the catalog must be either entirely absent or
// exactly both tables with no unknown trigger touching them. Any partial,
// reshaped, aliased or trigger-bound state is refused, not repaired.
export const SUPERVISOR_CATALOG_TABLES = Object.freeze(['crew_supervision_claims', 'crew_supervision_notices']);

// The exact DDL text the stage supervisor has always applied, so a stage-built
// catalog and a production-built catalog are the same objects.
export const SUPERVISOR_CATALOG_DDL = `
    CREATE TABLE IF NOT EXISTS crew_supervision_claims (
      run_id TEXT NOT NULL, manager_session TEXT NOT NULL, action TEXT NOT NULL, token TEXT NOT NULL, epoch TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('claimed','returned','uncertain')), created_at INTEGER NOT NULL,
      PRIMARY KEY(run_id, action)
    );
    CREATE TABLE IF NOT EXISTS crew_supervision_notices (
      run_id TEXT NOT NULL, manager_session TEXT NOT NULL, stall_key TEXT NOT NULL, state TEXT NOT NULL, code TEXT NOT NULL,
      details TEXT NOT NULL, observed_at INTEGER NOT NULL, PRIMARY KEY(run_id, stall_key)
    );`;

// Catalogs created before the rename name the notice identity column
// incident_key. That exact earlier shape is still accepted, read as it is, and
// upgraded in place by renaming the column inside an authorized write.
const LEGACY_NOTICE_KEY = 'incident_key';
const NOTICE_KEY = 'stall_key';

// [name, declared type, notnull, pk] in exact cid order for each table.
const CATALOG_SHAPES = Object.freeze({
  crew_supervision_claims: Object.freeze([
    Object.freeze(['run_id', 'TEXT', 1, 1]),
    Object.freeze(['manager_session', 'TEXT', 1, 0]),
    Object.freeze(['action', 'TEXT', 1, 2]),
    Object.freeze(['token', 'TEXT', 1, 0]),
    Object.freeze(['epoch', 'TEXT', 1, 0]),
    Object.freeze(['status', 'TEXT', 1, 0]),
    Object.freeze(['created_at', 'INTEGER', 1, 0]),
  ]),
  crew_supervision_notices: Object.freeze([
    Object.freeze(['run_id', 'TEXT', 1, 1]),
    Object.freeze(['manager_session', 'TEXT', 1, 0]),
    Object.freeze(['stall_key', 'TEXT', 1, 2]),
    Object.freeze(['state', 'TEXT', 1, 0]),
    Object.freeze(['code', 'TEXT', 1, 0]),
    Object.freeze(['details', 'TEXT', 1, 0]),
    Object.freeze(['observed_at', 'INTEGER', 1, 0]),
  ]),
});

const NAME_RE = /\b(?:crew_supervision_claims|crew_supervision_notices)\b/i;
const catalogText = sql => typeof sql === 'string' ? sql.replaceAll('\r\n', '\n').trim() : null;
const CATALOG_SQL = new Map(SUPERVISOR_CATALOG_DDL.trim().split(';').filter(sql => sql.trim()).map(sql => {
  // SQLite stores the original definition without IF NOT EXISTS. Compare
  // the full definition, not just PRAGMA's incomplete view of constraints.
  const canonical = catalogText(sql).replace(/^CREATE TABLE IF NOT EXISTS /, 'CREATE TABLE ');
  return [/^CREATE TABLE ([a-z_]+) \(/.exec(canonical)[1], canonical];
}));
// The earlier notices table differs only in the name of its key column.
const LEGACY_NOTICES_SQL = CATALOG_SQL.get('crew_supervision_notices').replaceAll(NOTICE_KEY, LEGACY_NOTICE_KEY);
const LEGACY_NOTICES_SHAPE = Object.freeze(CATALOG_SHAPES.crew_supervision_notices.map(column =>
  column[0] === NOTICE_KEY ? Object.freeze([LEGACY_NOTICE_KEY, ...column.slice(1)]) : column));

function shapeMatches(actual, expected) {
  return actual.length === expected.length && actual.every((column, index) =>
    column.name === expected[index][0] &&
    String(column.type ?? '').toUpperCase() === expected[index][1] &&
    Number(column.notnull) === expected[index][2] &&
    Number(column.pk) === expected[index][3]);
}

function requireHandle(db) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('The supervisor catalog requires a SQLite database handle.');
  }
}

function refuse(message) {
  throw new Error(`Invalid supervisor catalog: ${message} Nothing was created, changed or repaired.`);
}

/**
 * Inspect the supervisor catalog without writing anything.
 *
 * Returns { present: false } when neither table exists and { present: true }
 * when both exist with the exact expected shape. `legacy: true` marks the
 * exact earlier notices table that still names its key column incident_key;
 * readers can use it as it is and the next authorized write upgrades it. Throws when the catalog is
 * partial, reshaped, aliased, or touched by any trigger — known or unknown —
 * because a tampered catalog is absence of authority, never a repair task.
 */
export function inspectSupervisorCatalog(db) {
  requireHandle(db);
  const found = new Map();
  for (const row of db.prepare(`SELECT name,type,tbl_name,sql FROM sqlite_master
      WHERE lower(name) IN ('crew_supervision_claims','crew_supervision_notices')
         OR lower(tbl_name) IN ('crew_supervision_claims','crew_supervision_notices')`).all()) {
    const name = String(row.name ?? ''), type = String(row.type ?? ''), table = String(row.tbl_name ?? '');
    if (type === 'trigger') refuse(`the trigger ${name} touches ${table}.`);
    const expected = SUPERVISOR_CATALOG_TABLES.find(candidate => candidate === name.toLowerCase());
    if (!expected) {
      // An explicit index covering a supervisor table is refused even when
      // its own name is unrelated to the catalog.
      if (type === 'index' && row.sql != null && SUPERVISOR_CATALOG_TABLES.includes(table.toLowerCase())) {
        refuse(`the explicit index ${name} covers ${table}.`);
      }
      continue;
    }
    if (name !== expected) refuse(`${name} is not the exact spelling of ${expected}.`);
    if (type === 'index') {
      // Only the implicit primary-key autoindexes belong to the exact tables.
      if (row.sql != null) refuse(`the explicit index ${name} covers ${table}.`);
      continue;
    }
    if (type !== 'table') refuse(`${name} exists as a ${type}, not a table.`);
    found.set(name, { table, sql: row.sql });
  }
  // Any trigger anywhere in the database that references a supervisor table
  // by name can rewrite catalog rows; none may exist.
  for (const trigger of db.prepare(`SELECT name,sql FROM sqlite_master WHERE type='trigger'`).all()) {
    if (NAME_RE.test(String(trigger.sql ?? ''))) refuse(`the trigger ${trigger.name} references a supervisor table.`);
  }
  if (found.size === SUPERVISOR_CATALOG_TABLES.length) {
    let legacy = false;
    for (const [name, { table, sql }] of found) {
      if (name !== table) refuse(`${name} is reported under ${table}.`);
      const text = catalogText(sql);
      const isLegacy = name === 'crew_supervision_notices' && text === LEGACY_NOTICES_SQL;
      if (text !== CATALOG_SQL.get(name) && !isLegacy) refuse(`${name} does not have the exact supervisor definition.`);
      const actual = db.prepare(`PRAGMA table_info(${name})`).all();
      if (!shapeMatches(actual, isLegacy ? LEGACY_NOTICES_SHAPE : CATALOG_SHAPES[name])) {
        refuse(`${name} does not have the exact supervisor shape.`);
      }
      legacy ||= isLegacy;
    }
    return Object.freeze(legacy ? { present: true, legacy: true } : { present: true });
  }
  if (found.size !== 0) refuse(`only ${[...found.keys()].join(', ')} of the two exact tables exists.`);
  return Object.freeze({ present: false });
}

/**
 * Apply the supervisor catalog DDL inside a caller-owned transaction.
 *
 * Structural guard: this primitive never begins its own transaction and
 * refuses to run outside one, so no caller can let the catalog slip into
 * autocommit or nest inside another transaction.
 */
export function applySupervisorCatalogDDL(db) {
  requireHandle(db);
  if (db.isTransaction !== true) {
    throw new Error('applySupervisorCatalogDDL requires an open caller transaction; it never starts its own and never autocommits.');
  }
  db.exec(SUPERVISOR_CATALOG_DDL);
  let legacy = false;
  try { legacy = inspectSupervisorCatalog(db).legacy === true; } catch { /* only the exact earlier catalog is upgraded */ }
  if (legacy) upgradeLegacySupervisorCatalog(db);
}

/**
 * Schema migration for the notice key column: rename incident_key to
 * stall_key on the exact earlier catalog. Runs only inside a caller-owned
 * transaction, so it commits or rolls back with the authorized write. Any
 * catalog that is not exactly the earlier or the current shape is still
 * refused by the inspection, never repaired.
 */
export function upgradeLegacySupervisorCatalog(db) {
  requireHandle(db);
  if (db.isTransaction !== true) {
    throw new Error('upgradeLegacySupervisorCatalog requires an open caller transaction; it never starts its own and never autocommits.');
  }
  if (inspectSupervisorCatalog(db).legacy !== true) return Object.freeze({ upgraded: false });
  db.exec(`ALTER TABLE crew_supervision_notices RENAME COLUMN ${LEGACY_NOTICE_KEY} TO ${NOTICE_KEY}`);
  const after = inspectSupervisorCatalog(db);
  if (!after.present || after.legacy) refuse('the notice key column rename did not produce the exact current table.');
  return Object.freeze({ upgraded: true });
}

/**
 * Validate — and only inside an already open authorized write, create — the
 * supervisor catalog. The caller's transaction holds the authorization (the
 * verified grant and mailbox checks happen before this runs), so the DDL can
 * never execute at startup or in a default-inert service.
 */
export function ensureSupervisorCatalogInWrite(db) {
  requireHandle(db);
  if (db.isTransaction !== true) {
    throw new Error('ensureSupervisorCatalogInWrite requires the open authorized write transaction.');
  }
  const current = inspectSupervisorCatalog(db);
  if (current.present) {
    if (current.legacy) upgradeLegacySupervisorCatalog(db);
    return Object.freeze({ present: true });
  }
  applySupervisorCatalogDDL(db);
  if (!inspectSupervisorCatalog(db).present) {
    refuse('the authorized write did not produce both exact tables.');
  }
  return Object.freeze({ present: true });
}

/**
 * Passive read guard for notice readers: an absent, partial or unprovable
 * catalog reads as no notices. Nothing is created, repaired or logged.
 */
export function supervisorCatalogReadable(db) {
  try {
    return inspectSupervisorCatalog(db).present;
  } catch {
    return false;
  }
}

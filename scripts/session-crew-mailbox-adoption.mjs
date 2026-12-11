// Session Crew 0.4 offline mailbox adoption: schema 1 -> 2.
//
// Source-only module for the migration owner. It is not wired into plugin
// setup, registers no agent tool, performs no filesystem, host, login or
// outbox access, and never mutates legacy tables or rows. It is only ever
// invoked by an explicit operator procedure on an offline schema-1 mailbox
// copy that the caller has already opened.
//
// Frozen contract:
//   adoptMailboxV1(db) -> { from: 1, to: 2, mode: 'paused' }
//
// The function owns one BEGIN IMMEDIATE .. COMMIT transaction on the
// caller-opened handle. Under that lock it requires PRAGMA main.user_version
// to be exactly 1, requires the 16 known legacy v1 tables in main, refuses
// any pre-existing reserved run schema object (any object type,
// case-insensitive, even a partial match), then adds only the fresh run DDL
// and one paused policy row using the shared DDL primitives exported by the
// same owners normal runtime uses. main.user_version is stamped to 2 last,
// inside the same transaction. Version 2 is never repaired or repeated:
// the coordinator inspects the prior receipt and database instead.
import { ManagerControlError } from '../src/messaging/manager-controls.js';
import { RUN_SCHEMA_TABLES, RUN_SCHEMA_OBJECTS, applyRunSchemaDDL } from '../src/messaging/crew-runs.js';
import { RUN_MODE_SCHEMA_OBJECTS, applyRunModeDDL, makeRunMode } from '../src/messaging/run-mode.js';

// The exact v1 mailbox schema. No other v1 names are invented or accepted.
export const LEGACY_V1_TABLES = Object.freeze([
  'mail',
  'conversations',
  'turns',
  'workers',
  'crew_ask_replies',
  'waits',
  'assignments',
  'assignment_attempts',
  'assignment_reports',
  'assignment_reviews',
  'assignment_closures',
  'assignment_outbox',
  'request_dispatches',
  'request_items',
  'request_parts',
  'sqlite_sequence',
]);

// Every run-owned object name, taken from the owning modules, lowercased for
// case-insensitive refusal. Matches tables, indices, views and triggers alike.
export const RESERVED_RUN_SCHEMA_OBJECTS = Object.freeze(
  [...RUN_SCHEMA_OBJECTS, ...RUN_MODE_SCHEMA_OBJECTS].map(name => name.toLowerCase()),
);

const RUN_TABLES = Object.freeze([...RUN_SCHEMA_TABLES, ...RUN_MODE_SCHEMA_OBJECTS]);

export class MailboxAdoptionError extends ManagerControlError {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'MailboxAdoptionError';
    this.code = code;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

function beginFailed(error) {
  const text = String(error?.message ?? error);
  if (/cannot start a transaction within a transaction/i.test(text)) {
    return new MailboxAdoptionError(
      'ADOPTION_NESTED_TRANSACTION',
      'Mailbox adoption must own its transaction; another transaction is already open on this handle. Nothing was migrated.',
      { cause: error },
    );
  }
  const busy = error?.code === 'SQLITE_BUSY' || error?.errcode === 5 ||
    /database is locked|database table is locked|\bbusy\b/i.test(text);
  return new MailboxAdoptionError(
    busy ? 'ADOPTION_BUSY' : 'ADOPTION_BEGIN_FAILED',
    busy
      ? 'Mailbox adoption could not acquire the write transaction; the mailbox must be offline and unlocked. Nothing was migrated.'
      : 'Mailbox adoption could not begin its write transaction. Nothing was migrated.',
    { cause: error },
  );
}

// Genuine PRAGMA read, schema-qualified to main so an attached database can
// never satisfy or confuse the version check.
function readVersion(db) {
  try {
    const row = db.prepare('PRAGMA main.user_version').get();
    const version = Number(row?.user_version);
    return Number.isInteger(version) ? version : Number.NaN;
  } catch (error) {
    throw new MailboxAdoptionError(
      'ADOPTION_READ_FAILED',
      'Mailbox adoption could not read PRAGMA main.user_version.',
      { cause: error },
    );
  }
}

// Unambiguous main-schema inventory: quoted, main-qualified sqlite_master only.
function readMainObjects(db) {
  try {
    return db.prepare('SELECT type, name, tbl_name FROM "main"."sqlite_master"').all();
  } catch (error) {
    throw new MailboxAdoptionError(
      'ADOPTION_READ_FAILED',
      'Mailbox adoption could not read the main schema inventory.',
      { cause: error },
    );
  }
}

function classifyVersion(version) {
  if (version === 1) return;
  if (version === 0) {
    throw new MailboxAdoptionError(
      'ADOPTION_SCHEMA_0',
      'This mailbox is schema version 0, not a schema-1 v1 mailbox. Nothing was migrated.',
    );
  }
  if (version === 2) {
    throw new MailboxAdoptionError(
      'ADOPTION_SCHEMA_2',
      'This mailbox is already schema version 2. Adoption never repairs or repeats; inspect the prior receipt and database instead. Nothing was changed.',
    );
  }
  throw new MailboxAdoptionError(
    'ADOPTION_SCHEMA_FUTURE',
    `Unsupported mailbox schema version ${version}; only exact schema version 1 can be adopted. Nothing was migrated.`,
  );
}

function requireSingleMainSchema(db) {
  // The shared runtime DDL uses unqualified owner-table names. Only a fresh
  // single-mailbox handle is supported for offline adoption: TEMP objects
  // must not be able to shadow mode/column reads or intercept any inserts.
  const attached = db.prepare('PRAGMA database_list').all().some(row => row.name !== 'main' && row.name !== 'temp');
  const shadow = db.prepare('SELECT 1 FROM temp.sqlite_schema LIMIT 1').get();
  if (attached || shadow) {
    throw new MailboxAdoptionError('ADOPTION_UNSAFE_CONNECTION',
      'Mailbox adoption requires one main database with no TEMP objects or attachments. Nothing was migrated.');
  }
}

function requireLegacyTables(db) {
  const tables = db.prepare('PRAGMA main.table_list').all();
  const present = new Set(tables.filter(row => row.schema === 'main' && row.type === 'table').map(row => row.name.toLowerCase()));
  const missing = LEGACY_V1_TABLES.filter(table => !present.has(table));
  if (missing.length) {
    throw new MailboxAdoptionError(
      'ADOPTION_SCHEMA_PARTIAL',
      `Schema-1 mailbox is incomplete; required legacy table(s) missing or not ordinary tables: ${missing.join(', ')}. Nothing was migrated.`,
    );
  }
}

function requireNoReservedObjects(objects) {
  const reserved = new Set(RESERVED_RUN_SCHEMA_OBJECTS);
  const found = objects
    .map(row => String(row.name).toLowerCase())
    .filter(name => reserved.has(name));
  if (found.length) {
    throw new MailboxAdoptionError(
      'ADOPTION_RESERVED_OBJECT',
      `Reserved run schema object(s) already exist in this mailbox: ${[...new Set(found)].join(', ')}. Adoption refuses a partially present run schema in any object type or letter case. Nothing was migrated.`,
    );
  }
}

// After the shared DDL: exactly the run-owned objects were added (implicit
// sqlite_autoindex companions included), nothing else in main changed, and the
// single policy row is paused.
function requireAdoptedShape(db, before, after) {
  const beforeNames = new Set(before.map(row => String(row.name).toLowerCase()));
  const added = after
    .map(row => String(row.name).toLowerCase())
    .filter(name => !beforeNames.has(name));
  const expected = new Set(RESERVED_RUN_SCHEMA_OBJECTS);
  const unexpected = added.filter(name => {
    if (expected.has(name)) return false;
    // UNIQUE constraints on the fresh run tables create implicit
    // sqlite_autoindex companions; they are expected only on run tables.
    if (name.startsWith('sqlite_autoindex_')) return false;
    return true;
  });
  const missing = [...expected].filter(name => !added.includes(name));
  if (missing.length || unexpected.length) {
    throw new MailboxAdoptionError(
      'ADOPTION_AMBIGUOUS',
      `The shared run DDL did not produce exactly the reserved run objects in main (missing: ${missing.join(', ') || 'none'}; unexpected: ${unexpected.join(', ') || 'none'}). The transaction was rolled back.`,
    );
  }
  const reservedTables = new Set(RUN_TABLES.map(name => name.toLowerCase()));
  const reservedIndices = new Set([...expected].filter(name => !reservedTables.has(name)));
  for (const row of after) {
    const name = String(row.name).toLowerCase();
    if (reservedTables.has(name) && String(row.type) !== 'table') {
      throw new MailboxAdoptionError(
        'ADOPTION_AMBIGUOUS',
        `The shared run DDL did not leave "${row.name}" as a table in main. The transaction was rolled back.`,
      );
    }
    if (reservedIndices.has(name)) {
      if (String(row.type) !== 'index' || !reservedTables.has(String(row.tbl_name).toLowerCase())) {
        throw new MailboxAdoptionError(
          'ADOPTION_AMBIGUOUS',
          `The shared run DDL produced an unexpected object shape in main: ${row.type} ${row.name}. The transaction was rolled back.`,
        );
      }
    }
    if (name.startsWith('sqlite_autoindex_') && !beforeNames.has(name) &&
      !reservedTables.has(String(row.tbl_name).toLowerCase())) {
      throw new MailboxAdoptionError(
        'ADOPTION_AMBIGUOUS',
        `The shared run DDL produced an implicit index outside the run tables: ${row.name}. The transaction was rolled back.`,
      );
    }
  }
  if (makeRunMode(db).read().mode !== 'paused') {
    throw new MailboxAdoptionError(
      'ADOPTION_AMBIGUOUS',
      'The adopted mailbox does not hold exactly one paused run-mode policy row. The transaction was rolled back.',
    );
  }
}

/**
 * Synchronously adopt a caller-opened, offline schema-1 mailbox copy.
 *
 * Owns one BEGIN IMMEDIATE transaction; rollback happens only after a
 * successful own BEGIN, so a failed BEGIN never touches a caller's
 * transaction. Throws MailboxAdoptionError on schema 0, schema 2, a future
 * version, an incomplete v1, any reserved run object (even partial), a nested
 * transaction or busy state, or any ambiguous result. Returns
 * { from: 1, to: 2, mode: 'paused' } and never exposes mailbox rows.
 */
export function adoptMailboxV1(db) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('adoptMailboxV1 requires a caller-opened SQLite database handle.');
  }

  let owned = false;
  let committing = false;
  try {
    try {
      db.exec('BEGIN IMMEDIATE');
      owned = true;
    } catch (error) {
      throw beginFailed(error);
    }

    // Every decision below is made under the adoption-owned write lock.
    classifyVersion(readVersion(db));
    requireSingleMainSchema(db);
    const before = readMainObjects(db);
    requireLegacyTables(db);
    requireNoReservedObjects(before);

    // Shared DDL from the run owners; both primitives structurally require
    // this caller transaction and cannot autocommit or nest.
    applyRunSchemaDDL(db);
    applyRunModeDDL(db);

    requireAdoptedShape(db, before, readMainObjects(db));

    // Version stamp last, inside the same transaction, then commit.
    db.exec('PRAGMA main.user_version = 2');
    if (readVersion(db) !== 2) {
      throw new MailboxAdoptionError(
        'ADOPTION_AMBIGUOUS',
        'The schema version stamp did not take effect inside the adoption transaction. The transaction was rolled back.',
      );
    }
    committing = true;
    db.exec('COMMIT');
    owned = false;
  } catch (error) {
    let rolledBack = false;
    if (owned) {
      try { db.exec('ROLLBACK'); rolledBack = true; } catch { /* confirm from the resulting file, not the exception */ }
    }
    if (committing || (owned && !rolledBack)) {
      throw new MailboxAdoptionError('ADOPTION_OUTCOME_UNKNOWN',
        'Mailbox adoption could not confirm its final outcome. Reopen the same file and verify its version and complete contents before choosing recovery. Do not replay automatically.',
        { cause: error });
    }
    if (error instanceof MailboxAdoptionError || error instanceof ManagerControlError) throw error;
    throw new MailboxAdoptionError(
      'ADOPTION_AMBIGUOUS',
      'Mailbox adoption failed inside its transaction; the transaction was rolled back and the mailbox is unchanged.',
      { cause: error },
    );
  }

  // The caller independently reopens the selected copy to verify the commit.
  // A failed post-commit read is not a rollback, and is not attempted here.
  return Object.freeze({ from: 1, to: 2, mode: 'paused' });
}

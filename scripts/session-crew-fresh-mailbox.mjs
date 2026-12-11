// Session Crew fresh Windows installer mailbox bootstrap (checkpoint 14,
// distinct data lane).
//
// Frozen contract:
//   initializeFreshCrewMailbox(db) -> { from: 0, to: 2, mode: 'paused', journalMode: 'wal' }
//
// This module reconstructs an EMPTY exact schema-2 Session Crew mailbox
// synchronously on a caller-provided `node:sqlite` handle that the caller
// opened exclusively on a newly created owned file (exclusive file creation,
// durability and rollback semantics belong to the separate install lane).
// It performs no filesystem access of its own: no live mailbox is read, no
// plugin is installed, no permit or config path is touched and no sample
// ledger rows are written. Only this function is exported.
//
// The schema is reconstructed from source-controlled SQL only:
//  - the v1 core DDL is the exact statement text executed by
//    src/messaging/server.js openDatabase (mail with its two additive
//    columns, conversations, turns, workers, crew_ask_replies, waits),
//    src/messaging/assignments.js createSchema and
//    src/messaging/requests.js ensureSchema;
//  - the v2 run DDL and the single paused run-mode row come from the
//    shared runtime primitives applyRunSchemaDDL/applyRunModeDDL exported by
//    the owning modules (src/messaging/crew-runs.js, src/messaging/run-mode.js);
//  - the result is independently verified against the exact pinned schema-2
//    contract digest in src/messaging/activation-schema.js before returning.
// The DDL text is byte-for-byte the statement text the qualified 0.5.0
// runtime executes (source commits 67fc1422/446b4c93; the schema-creating
// statements are unchanged since), never read from a live mailbox.
//
// Refusal is total and precedes any DDL: an active transaction, an attached
// database or TEMP objects, any existing main catalog object or any existing
// main.user_version all refuse with nothing written. WAL mode is switched
// outside the transaction; the schema, the paused row and the version stamp
// share exactly one owned BEGIN IMMEDIATE transaction, and validation runs
// inside it so a mismatch rolls back instead of leaving a partial schema.
import { ManagerControlError } from '../src/messaging/manager-controls.js';
import { assertActivationCatalog } from '../src/messaging/activation-schema.js';
import { applyRunSchemaDDL } from '../src/messaging/crew-runs.js';
import { applyRunModeDDL } from '../src/messaging/run-mode.js';

class FreshCrewMailboxError extends ManagerControlError {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'FreshCrewMailboxError';
    this.code = code;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

// ------------------------------------------------------------- frozen v1 DDL

// src/messaging/server.js openDatabase: the mail ledger and its indices.
const CORE_MAIL_SQL = `
    CREATE TABLE IF NOT EXISTS mail (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      from_session TEXT NOT NULL,
      from_agent TEXT,
      from_title TEXT,
      from_dir TEXT,
      to_session TEXT NOT NULL,
      to_title TEXT,
      text TEXT NOT NULL,
      reply_to TEXT,
      kind TEXT NOT NULL DEFAULT 'send',
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      lease_until INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      delivered_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_mail_status ON mail(status);
    CREATE INDEX IF NOT EXISTS idx_mail_to ON mail(to_session);
    CREATE INDEX IF NOT EXISTS idx_mail_reply ON mail(reply_to);
  `;

// The two additive mail columns, exactly as the runtime applies them in
// order on an empty catalog; ALTER TABLE rewrites the stored CREATE text,
// so the sequence must match runtime initialization exactly.
const CORE_MAIL_ALTER_CONVERSATION_SQL = 'ALTER TABLE mail ADD COLUMN conversation_id TEXT';
const CORE_MAIL_ALTER_RETRY_SQL = 'ALTER TABLE mail ADD COLUMN next_retry_at INTEGER NOT NULL DEFAULT 0';

// src/messaging/server.js openDatabase: conversations, turns, workers and
// crew_ask_replies with their indices.
const CORE_REST_SQL = `
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      from_session TEXT NOT NULL,
      from_title TEXT,
      to_session TEXT NOT NULL,
      to_title TEXT,
      state TEXT NOT NULL DEFAULT 'waiting',
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_conv_to ON conversations(to_session, state);
    CREATE TABLE IF NOT EXISTS turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      sender_session TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_turns_conv ON turns(conversation_id, seq);
    CREATE TABLE IF NOT EXISTS workers (
      session_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      title TEXT,
      role TEXT,
      manager TEXT NOT NULL,
      hired_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      last_task_at INTEGER,
      fired_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_workers_manager ON workers(manager, status);
    CREATE TABLE IF NOT EXISTS crew_ask_replies (
      request_id TEXT PRIMARY KEY,
      from_session TEXT NOT NULL,
      to_session TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `;

const CORE_TURNS_UNIQ_SQL = `CREATE UNIQUE INDEX IF NOT EXISTS idx_turns_uniq ON turns(conversation_id, seq)`;

// src/messaging/store-utils.js ensureWaitsSchema.
const CORE_WAITS_SQL = `
    CREATE TABLE IF NOT EXISTS waits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      waiter TEXT NOT NULL,
      target TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_waits_waiter ON waits(waiter);
  `;

// src/messaging/assignments.js createSchema, verbatim.
const ASSIGNMENTS_SQL = `
    CREATE TABLE IF NOT EXISTS assignments (
      id TEXT PRIMARY KEY,
      manager_session TEXT NOT NULL,
      worker_session TEXT NOT NULL,
      worker_name TEXT NOT NULL,
      text TEXT NOT NULL,
      status TEXT NOT NULL,
      current_attempt_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_assignments_worker ON assignments(worker_session, created_at);
    CREATE INDEX IF NOT EXISTS idx_assignments_manager ON assignments(manager_session, created_at);

    CREATE TABLE IF NOT EXISTS assignment_attempts (
      id TEXT PRIMARY KEY,
      assignment_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      worker_session TEXT NOT NULL,
      manager_session TEXT NOT NULL,
      state TEXT NOT NULL,
      text TEXT NOT NULL,
      retry_of_attempt_id TEXT,
      idempotency_source TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(assignment_id, revision),
      UNIQUE(manager_session, idempotency_source, idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS idx_assignment_attempts_assignment ON assignment_attempts(assignment_id, revision);

    CREATE TABLE IF NOT EXISTS assignment_reports (
      id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL,
      assignment_id TEXT NOT NULL,
      worker_session TEXT NOT NULL,
      state TEXT NOT NULL,
      text TEXT,
      applied INTEGER NOT NULL,
      idempotency_source TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(attempt_id, idempotency_source, idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS idx_assignment_reports_attempt ON assignment_reports(attempt_id, created_at);

    CREATE TABLE IF NOT EXISTS assignment_reviews (
      id TEXT PRIMARY KEY,
      assignment_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL UNIQUE,
      manager_session TEXT NOT NULL,
      decision TEXT NOT NULL,
      text TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_assignment_reviews_assignment ON assignment_reviews(assignment_id, created_at);

    CREATE TABLE IF NOT EXISTS assignment_closures (
      id TEXT PRIMARY KEY,
      assignment_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL UNIQUE,
      manager_session TEXT NOT NULL,
      prior_assignment_status TEXT NOT NULL,
      prior_attempt_state TEXT NOT NULL,
      text TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_assignment_closures_assignment ON assignment_closures(assignment_id, created_at);

    CREATE TABLE IF NOT EXISTS assignment_outbox (
      id TEXT PRIMARY KEY,
      assignment_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      mail_id TEXT NOT NULL,
      recipient_session TEXT NOT NULL,
      status TEXT NOT NULL,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      admitted_at INTEGER,
      superseded_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_assignment_outbox_status ON assignment_outbox(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_assignment_outbox_mail ON assignment_outbox(mail_id);
    CREATE INDEX IF NOT EXISTS idx_assignment_outbox_attempt ON assignment_outbox(attempt_id, kind);

    -- The legacy mail row remains the native admission record. This trigger is
    -- the single sync point: delivered => admitted, failed => failed, every
    -- other state => pending. No payload copy or competing retry loop.
    CREATE TRIGGER IF NOT EXISTS trg_assignment_outbox_mail_status
    AFTER UPDATE OF status, last_error, delivered_at ON mail
    WHEN EXISTS (SELECT 1 FROM assignment_outbox WHERE mail_id = NEW.id)
    BEGIN
      UPDATE assignment_outbox
      SET status = CASE NEW.status
            WHEN 'delivered' THEN 'admitted'
            WHEN 'failed' THEN 'failed'
            ELSE 'pending'
          END,
          last_error = CASE WHEN NEW.status = 'failed' THEN NEW.last_error ELSE NULL END,
          admitted_at = CASE WHEN NEW.status = 'delivered'
            THEN COALESCE(NEW.delivered_at, CAST(strftime('%s','now') AS INTEGER) * 1000)
            ELSE NULL
          END,
          updated_at = COALESCE(NEW.delivered_at, CAST(strftime('%s','now') AS INTEGER) * 1000)
      WHERE mail_id = NEW.id;
    END;
  `;

// src/messaging/requests.js ensureSchema, verbatim. The mail table exists
// before this runs, so the admission trigger is installed exactly as the
// runtime factory does on a fresh mailbox.
const REQUESTS_SQL = `
    CREATE TABLE IF NOT EXISTS request_dispatches (
      dispatch_id TEXT PRIMARY KEY,
      from_session TEXT NOT NULL,
      from_agent TEXT,
      from_title TEXT,
      from_dir TEXT,
      call_key TEXT,
      idempotency_key TEXT,
      payload_json TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      text_chars INTEGER NOT NULL,
      recipient_count INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_request_dispatches_idem
      ON request_dispatches(from_session, idempotency_key)
      WHERE idempotency_key IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_request_dispatches_call
      ON request_dispatches(from_session, call_key)
      WHERE call_key IS NOT NULL;

    CREATE TABLE IF NOT EXISTS request_items (
      request_id TEXT PRIMARY KEY,
      dispatch_id TEXT NOT NULL,
      from_session TEXT NOT NULL,
      to_session TEXT NOT NULL,
      to_title TEXT,
      mail_id TEXT NOT NULL UNIQUE,
      position INTEGER NOT NULL,
      answer_total INTEGER,
      answer_state TEXT NOT NULL DEFAULT 'awaiting',
      answered_at INTEGER,
      admission_state TEXT NOT NULL DEFAULT 'pending',
      admitted_at INTEGER,
      admission_error TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE(dispatch_id, to_session),
      UNIQUE(dispatch_id, position)
    );
    CREATE INDEX IF NOT EXISTS idx_request_items_dispatch
      ON request_items(dispatch_id, position);

    CREATE TABLE IF NOT EXISTS request_parts (
      request_id TEXT NOT NULL,
      part INTEGER NOT NULL,
      total INTEGER NOT NULL,
      text TEXT NOT NULL,
      text_chars INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (request_id, part)
    );
  `;

const REQUESTS_TRIGGER_SQL = `
      CREATE TRIGGER IF NOT EXISTS trg_request_items_admission
      AFTER UPDATE OF status, last_error, delivered_at ON mail
      FOR EACH ROW
      BEGIN
        UPDATE request_items
           SET admission_state = CASE
                 WHEN NEW.status = 'delivered' THEN 'admitted'
                 WHEN NEW.status = 'failed' THEN 'failed'
                 ELSE 'pending'
               END,
               admitted_at = CASE
                 WHEN NEW.status = 'delivered' THEN COALESCE(NEW.delivered_at, admitted_at)
                 ELSE admitted_at
               END,
               admission_error = CASE
                 WHEN NEW.status = 'delivered' THEN NULL
                 ELSE NEW.last_error
               END
         WHERE mail_id = NEW.id;
      END;
  `;

// ------------------------------------------------------------ refusal checks

function readVersion(db) {
  try {
    const row = db.prepare('PRAGMA main.user_version').get();
    const version = Number(row?.user_version);
    return Number.isInteger(version) ? version : Number.NaN;
  } catch (error) {
    throw new FreshCrewMailboxError('FRESH_READ_FAILED',
      'Session Crew fresh mailbox bootstrap could not read PRAGMA main.user_version. Nothing was created.', { cause: error });
  }
}

function mainHasObjects(db) {
  try {
    return db.prepare('SELECT 1 FROM main.sqlite_schema LIMIT 1').get() !== undefined;
  } catch (error) {
    throw new FreshCrewMailboxError('FRESH_READ_FAILED',
      'Session Crew fresh mailbox bootstrap could not read the main schema inventory. Nothing was created.', { cause: error });
  }
}

// The unqualified runtime DDL below addresses owner tables directly: only a
// single fresh main database with no TEMP objects is a valid target.
function requireSingleMainSchema(db) {
  try {
    const attached = db.prepare('PRAGMA database_list').all().some(row => row.name !== 'main' && row.name !== 'temp');
    const shadow = db.prepare('SELECT 1 FROM temp.sqlite_schema LIMIT 1').get();
    if (attached || shadow) {
      throw new FreshCrewMailboxError('FRESH_UNSAFE_CONNECTION',
        'Session Crew fresh mailbox bootstrap requires one main database with no TEMP objects or attachments. Nothing was created.');
    }
  } catch (error) {
    if (error instanceof FreshCrewMailboxError) throw error;
    throw new FreshCrewMailboxError('FRESH_READ_FAILED',
      'Session Crew fresh mailbox bootstrap could not inspect the connection layout. Nothing was created.', { cause: error });
  }
}

// A fresh mailbox is empty: no object of any type may already exist in main.
function requireEmptyMain(db) {
  if (mainHasObjects(db)) {
    throw new FreshCrewMailboxError('FRESH_CATALOG_NOT_EMPTY',
      'Session Crew fresh mailbox bootstrap requires an empty main catalog. The existing catalog is unchanged.');
  }
}

function requireVersionZero(db) {
  const version = readVersion(db);
  if (version !== 0) {
    throw new FreshCrewMailboxError('FRESH_VERSION_PRESENT',
      `Session Crew fresh mailbox bootstrap requires main.user_version 0 on an unformatted catalog; found ${version}. Nothing was created and the existing version is unchanged.`);
  }
}

function beginFailed(error) {
  const text = String(error?.message ?? error);
  if (/cannot start a transaction within a transaction/i.test(text)) {
    return new FreshCrewMailboxError('FRESH_NESTED_TRANSACTION',
      'Session Crew fresh mailbox bootstrap must own its transaction; another transaction is already open on this handle. Nothing was created.', { cause: error });
  }
  const busy = error?.code === 'SQLITE_BUSY' || error?.errcode === 5 ||
    /database is locked|database table is locked|\bbusy\b/i.test(text);
  return new FreshCrewMailboxError(busy ? 'FRESH_BUSY' : 'FRESH_BEGIN_FAILED',
    busy
      ? 'Session Crew fresh mailbox bootstrap could not acquire the write transaction; the target file must be exclusively owned and unlocked. Nothing was created.'
      : 'Session Crew fresh mailbox bootstrap could not begin its write transaction. Nothing was created.', { cause: error });
}

// ------------------------------------------------------------ in-transaction

function requireSinglePausedRow(db) {
  const rows = db.prepare('SELECT id, mode FROM main.crew_run_mode LIMIT 2').all();
  if (rows.length !== 1 || rows[0]?.id !== 1 || rows[0]?.mode !== 'paused') {
    throw new FreshCrewMailboxError('FRESH_VALIDATION_FAILED',
      'Session Crew fresh mailbox bootstrap did not produce exactly one paused run-mode policy row. The transaction was rolled back.');
  }
}

function requireQuickCheckOk(db) {
  const rows = db.prepare('PRAGMA main.quick_check(1)').all();
  if (rows.length !== 1 || rows[0]?.quick_check !== 'ok') {
    throw new FreshCrewMailboxError('FRESH_VALIDATION_FAILED',
      'Session Crew fresh mailbox bootstrap failed SQLite quick_check.');
  }
}

/**
 * Synchronously initialize the exact frozen schema-2 Session Crew catalog on
 * a caller-opened `node:sqlite` handle of a newly created, exclusively owned
 * database file.
 *
 * Refuses (before any DDL) an active transaction, an attached database or
 * TEMP objects, any existing main catalog object and any existing
 * main.user_version; a refusal changes nothing. WAL mode is switched outside
 * the transaction; the schema, the single paused run-mode row and the
 * user_version 2 stamp share one owned BEGIN IMMEDIATE transaction, and the
 * exact pinned activation catalog plus quick_check are verified inside it so
 * any mismatch rolls back. Returns frozen metadata only:
 * { from: 0, to: 2, mode: 'paused', journalMode: 'wal' }.
 */
export function initializeFreshCrewMailbox(db) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('initializeFreshCrewMailbox requires a caller-opened node:sqlite database handle.');
  }
  if (db.isTransaction === true) {
    throw new FreshCrewMailboxError('FRESH_NESTED_TRANSACTION',
      'Session Crew fresh mailbox bootstrap must own its transaction; another transaction is already open on this handle. Nothing was created.');
  }
  requireSingleMainSchema(db);
  requireEmptyMain(db);
  requireVersionZero(db);

  // WAL switching happens outside the schema transaction, exactly as the
  // runtime does before any catalog DDL.
  db.exec('PRAGMA journal_mode = WAL');
  const journalMode = String(db.prepare('PRAGMA main.journal_mode').get()?.journal_mode ?? '');
  if (journalMode !== 'wal') {
    throw new FreshCrewMailboxError('FRESH_WAL_FAILED',
      `Session Crew fresh mailbox bootstrap could not switch the new database to WAL mode (reported "${journalMode}"). Nothing further was created.`);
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

    // Every decision below is made under the bootstrap-owned write lock.
    requireEmptyMain(db);
    requireVersionZero(db);

    // v1 core, exactly the statement text the runtime executes on a fresh
    // mailbox, in the same order (mail, its additive columns, then the rest).
    db.exec(CORE_MAIL_SQL);
    db.exec(CORE_MAIL_ALTER_CONVERSATION_SQL);
    db.exec(CORE_MAIL_ALTER_RETRY_SQL);
    db.exec(CORE_REST_SQL);
    db.exec(CORE_TURNS_UNIQ_SQL);
    db.exec(CORE_WAITS_SQL);

    // The run-mode owner's DDL plus the single paused policy row, exactly as
    // normal runtime initialization applies it (makeRunMode initialize).
    applyRunModeDDL(db);

    // Assignment and request coordination storage, exactly as the runtime
    // factories create it on a fresh mailbox.
    db.exec(ASSIGNMENTS_SQL);
    db.exec(REQUESTS_SQL);
    db.exec(REQUESTS_TRIGGER_SQL);

    // The v2 run tables and indices, exactly as the run owner's shared
    // primitive applies them (this is also what offline adoption runs).
    applyRunSchemaDDL(db);

    requireSinglePausedRow(db);

    // Version stamp last, inside the same transaction.
    db.exec('PRAGMA main.user_version = 2');
    if (readVersion(db) !== 2) {
      throw new FreshCrewMailboxError('FRESH_VALIDATION_FAILED',
        'Session Crew fresh mailbox bootstrap could not stamp main.user_version 2 inside its transaction. The transaction was rolled back.');
    }

    // Independent verification against the exact pinned schema-2 activation
    // contract, still inside the transaction so a mismatch cannot survive.
    try {
      assertActivationCatalog(db, 2);
    } catch (error) {
      throw new FreshCrewMailboxError('FRESH_SCHEMA_MISMATCH',
        'Session Crew fresh mailbox bootstrap did not reproduce the exact pinned schema-2 activation catalog.', { cause: error });
    }
    requireQuickCheckOk(db);

    committing = true;
    db.exec('COMMIT');
    owned = false;
  } catch (error) {
    let rolledBack = false;
    if (owned) {
      try { db.exec('ROLLBACK'); rolledBack = true; } catch { /* confirm from the resulting file, not the exception */ }
    }
    if (committing || (owned && !rolledBack)) {
      throw new FreshCrewMailboxError('FRESH_OUTCOME_UNKNOWN',
        'Session Crew fresh mailbox bootstrap could not confirm its final outcome. Reopen the same file and verify its version and complete contents before choosing recovery. Do not replay automatically.', { cause: error });
    }
    if (error instanceof FreshCrewMailboxError || error instanceof ManagerControlError || error instanceof TypeError) throw error;
    throw new FreshCrewMailboxError('FRESH_AMBIGUOUS',
      'Session Crew fresh mailbox bootstrap failed inside its transaction; the transaction was rolled back and the database is left as it was.', { cause: error });
  }

  return Object.freeze({ from: 0, to: 2, mode: 'paused', journalMode: 'wal' });
}

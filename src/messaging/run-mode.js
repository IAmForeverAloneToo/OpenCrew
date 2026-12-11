// Store-wide, durable pause for new Session Crew run work.
//
// This is an additive single-row policy over the existing mailbox. It does not
// cancel, revoke or restart any work. Missing or malformed state fails closed:
// run writes are refused rather than guessing an active mode. Only an operator
// on a local schema-2 stage mailbox may change it through the separate CLI.
import { randomUUID } from 'node:crypto';
import { ManagerControlError } from './manager-controls.js';

export const RUN_MODE_TABLE = 'crew_run_mode';
export const RUN_MODES = Object.freeze(['paused', 'active']);

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const INVALID_MESSAGE = 'Session Crew run mode policy is missing or invalid; run work is refused. No state was created or guessed.';
const PAUSED_MESSAGE = 'Session Crew run mode is paused; new run work is refused until an operator resumes it.';
const CHANGED_MESSAGE = 'Session Crew run mode epoch changed; this run operation was refused. Earlier committed work is unchanged and may require explicit recovery.';
const BUSY_MESSAGE = 'Session Crew run mode storage is busy; retry the operator command.';
const STORAGE_MESSAGE = 'Session Crew run mode storage failed; no state was created or guessed.';

export class RunModeError extends ManagerControlError {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'RunModeError';
    this.code = code;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

function invalid(cause) {
  return new RunModeError('RUN_MODE_INVALID', INVALID_MESSAGE, { cause });
}

function notInitialized() {
  return new RunModeError(
    'RUN_MODE_NOT_INITIALIZED',
    'Session Crew run mode is not initialized in this mailbox; run work is refused. No state was created or guessed.',
  );
}

function paused() {
  return new RunModeError('RUN_MODE_PAUSED', PAUSED_MESSAGE);
}

function changed() {
  return new RunModeError('RUN_MODE_CHANGED', CHANGED_MESSAGE);
}

function storage(error) {
  if (error instanceof RunModeError) return error;
  const busy = error?.code === 'SQLITE_BUSY' || error?.errcode === 5 ||
    /database is locked|database table is locked|\bbusy\b/i.test(String(error?.message ?? ''));
  return new RunModeError(busy ? 'RUN_MODE_BUSY' : 'RUN_MODE_STORAGE',
    busy ? BUSY_MESSAGE : STORAGE_MESSAGE, { cause: error });
}

function rollback(db) {
  try { db.exec('ROLLBACK'); } catch { /* keep the original failure */ }
}

function beginOwned(db) {
  try {
    db.exec('BEGIN IMMEDIATE');
    return true;
  } catch (error) {
    if (/cannot start a transaction within a transaction/i.test(String(error?.message ?? error))) {
      throw new RunModeError(
        'RUN_MODE_TRANSACTION',
        'Session Crew run mode cannot start its own transaction inside another open transaction; no state was changed.',
        { cause: error },
      );
    }
    throw storage(error);
  }
}

function validateRows(rows) {
  if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.id !== 1) throw invalid();
  const row = rows[0];
  if (!RUN_MODES.includes(row.mode)) throw invalid();
  if (typeof row.epoch !== 'string' || !UUID_V4.test(row.epoch)) throw invalid();
  if (!Number.isSafeInteger(row.updated_at) || row.updated_at < 0) throw invalid();
  return Object.freeze({ mode: row.mode, epoch: row.epoch, updatedAt: row.updated_at });
}

function hasTable(db) {
  try {
    return Boolean(db.prepare(
      `SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`
    ).get(RUN_MODE_TABLE));
  } catch (error) {
    throw storage(error);
  }
}

function readRow(db) {
  if (!hasTable(db)) throw notInitialized();
  let rows;
  try {
    rows = db.prepare(`SELECT id, mode, epoch, updated_at FROM ${RUN_MODE_TABLE} LIMIT 2`).all();
  } catch (error) {
    throw invalid(error);
  }
  return validateRows(rows);
}

function initializeMode(db) {
  let owned = false;
  try {
    owned = beginOwned(db);
    ensureModeState(db);
    db.exec('COMMIT');
    owned = false;
  } catch (error) {
    if (owned) rollback(db);
    throw storage(error);
  }
  return readRow(db);
}

// Mode-table DDL plus the single paused policy row, exactly as normal runtime
// initialization applies it. Runs only inside a caller-owned transaction.
function ensureModeState(db) {
  // Preserve the SQL literal's whitespace as stored by prior schema-2 builds.
  db.exec(`
      CREATE TABLE IF NOT EXISTS ${RUN_MODE_TABLE} (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        mode TEXT NOT NULL CHECK (mode IN ('paused', 'active')),
        epoch TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
  let rows;
  try {
    rows = db.prepare(`SELECT id, mode, epoch, updated_at FROM ${RUN_MODE_TABLE} LIMIT 2`).all();
  } catch (error) {
    throw invalid(error);
  }
  if (rows.length === 0) {
    db.prepare(`INSERT INTO ${RUN_MODE_TABLE} (id, mode, epoch, updated_at) VALUES (1, 'paused', ?, ?)`)
      .run(randomUUID(), Date.now());
  } else {
    validateRows(rows);
  }
}

function setMode(db, mode) {
  if (!RUN_MODES.includes(mode)) {
    throw new RunModeError('RUN_MODE_INVALID_MODE', '"mode" must be "paused" or "active".');
  }
  let owned = false;
  try {
    owned = beginOwned(db);
    const current = readRow(db);
    if (current.mode === mode) {
      db.exec('COMMIT');
      owned = false;
      return current;
    }
    const next = Object.freeze({ mode, epoch: randomUUID(), updatedAt: Date.now() });
    const result = db.prepare(
      `UPDATE ${RUN_MODE_TABLE} SET mode=?, epoch=?, updated_at=? WHERE id=1`
    ).run(next.mode, next.epoch, next.updatedAt);
    if (Number(result.changes) !== 1) throw invalid();
    db.exec('COMMIT');
    owned = false;
    return next;
  } catch (error) {
    if (owned) rollback(db);
    throw storage(error);
  }
}

function beginMode(db) {
  const current = readRow(db);
  if (current.mode !== 'active') throw paused();
  return current.epoch;
}

function requireEpochMode(db, epoch) {
  const current = readRow(db);
  if (current.mode !== 'active') throw paused();
  if (typeof epoch !== 'string' || !UUID_V4.test(epoch) || epoch !== current.epoch) throw changed();
  return true;
}

/**
 * Private run-mode policy over an injected mailbox connection.
 *
 * `initialize` is additive and defaults to paused only when the table/row is
 * absent. It never repairs malformed state. `read`, `begin`, `requireEpoch` and
 * `set` are synchronous so they can run inside a caller's write transaction.
 */
export function makeRunMode(db, options = {}) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('makeRunMode requires a SQLite database handle.');
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('makeRunMode options must be an object.');
  }
  const keys = Object.keys(options);
  if (keys.some(key => key !== 'initialize')) {
    throw new TypeError(`makeRunMode accepts only "initialize"; got ${keys.join(', ')}.`);
  }
  const initialize = options.initialize === undefined ? false : options.initialize;
  if (typeof initialize !== 'boolean') throw new TypeError('"initialize" must be a boolean.');

  if (initialize) initializeMode(db);

  return Object.freeze({
    read: () => readRow(db),
    begin: () => beginMode(db),
    requireEpoch: epoch => requireEpochMode(db, epoch),
    set: mode => setMode(db, mode),
  });
}

// The run-mode owner's single schema object name. Offline adoption refuses any
// pre-existing object carrying this name, of any object type and letter case.
export const RUN_MODE_SCHEMA_OBJECTS = Object.freeze([RUN_MODE_TABLE]);

/**
 * Apply the run-mode table DDL and the single paused policy row inside a
 * caller-owned transaction.
 *
 * Structural guard: this primitive never begins its own transaction and
 * refuses to run outside one, so no caller (adoption included) can let the
 * run-mode state slip into autocommit or nest inside another transaction. It
 * executes exactly the DDL and paused default that normal runtime
 * initialization executes.
 */
export function applyRunModeDDL(db) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('applyRunModeDDL requires a SQLite database handle.');
  }
  if (db.isTransaction !== true) {
    throw new RunModeError(
      'RUN_MODE_TRANSACTION',
      'Session Crew run mode DDL requires an open caller transaction; it never starts its own and never autocommits.',
    );
  }
  ensureModeState(db);
}

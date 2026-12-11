// Immutable file-byte catalog and deterministic framing for Session Crew
// playbook file outputs (checkpoint 8a, store/packet lane).
//
// This module is a scoped storage and framing library only. It registers no
// tools, resolves no host identity, dispatches no mail, approves nothing and
// performs no IO of its own: no path, live file, API, evidence, config or
// credential access. Everything it stores arrives as plain values on one
// injected SQLite handle, and the only caller-supplied display text is the
// trusted validated plan output label (already constrained by
// ./definitions.js readOutput); the store re-applies the same bound and path
// refusal so a label can never smuggle a filesystem locator.
//
// createPlaybookFileStore({db, initialize}) returns synchronous put() and
// read(). One immutable byte BLOB is stored per exact
// (runID, stepID, generation, assignmentID, attemptID, worker) key in an
// additive catalog. Max 16 KiB decoded per file, canonical padded standard
// base64 only (a zero-byte file is the canonical empty string ''). Every read
// recomputes the SHA-256 and byte length from the stored BLOB before
// exposure; any mismatch is a refusal, never a repair. One file exists per
// attempt: an exact identical replay performs no write, and anything that
// differs (bytes, label or key) is a conflict that preserves the original row.
//
// put() must run inside a caller-owned open write transaction, so the trusted
// controller's authority checks and the immutable-byte row commit together.
// Called without an open transaction it refuses (fail closed). Initialization
// creates the owned tables only at first trusted absence; an existing partial
// or malformed schema is an explicit error, never a repair path.
//
// frameFileProofs(files) renders verified store entries into one
// deterministic single-line JSON object
// {"format":"session-crew-file-proofs","version":1,"files":[...]} carrying the
// exact source run/step/generation/assignment/attempt/worker identifiers,
// label, digest, byte length and canonical base64 bytes of each file, in input
// order. The framed aggregate is bounded to 32 KiB UTF-8 bytes; oversized
// input is rejected whole, never truncated. The frame is checked against the
// shared tracked-mail header sanitizer and refused if it would be altered. It
// is a proof payload only: it delivers nothing and authorizes nothing.
//
// Hashes detect content differences and anchor exact bytes; they do not
// establish authenticity, completion or a legal chain of custody. The DDL
// checks and immutability triggers defend against ordinary application writes
// and accidental schema drift. They are not a security boundary against a
// privileged database process that can drop or redefine schema.
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { ManagerControlError } from '../manager-controls.js';
import { quotedPeerBody } from '../peer-text.js';

const FILES_TABLE = 'crew_playbook_files';
const TRIGGER_UPDATE = 'crew_playbook_files_immutable_update';
const TRIGGER_DELETE = 'crew_playbook_files_immutable_delete';
const TRIGGER_REPLACE = 'crew_playbook_files_immutable_replace';

// Exact per-file decoded bound: 16 KiB. Canonical padded standard base64 of
// at most this many bytes is at most 21,848 characters.
const MAX_FILE_BYTES = 16 * 1024;
const MAX_BASE64_CHARS = 21_848;

// Exact framed aggregate bound: 32 KiB = 32,768 UTF-8 bytes. An aggregate that
// would exceed it is rejected whole; nothing is truncated or silently
// omitted.
const MAX_FRAME_BYTES = 32 * 1024;

// The workflow contract caps step dependencies at 47 (definitions.js
// MAX_DEPENDENCIES); a wider file set is malformed input, not a bigger frame.
const MAX_FRAME_FILES = 47;

// Mirrors ./definitions.js readLabel: the plan output label bound.
const MAX_LABEL_INPUT_CHARS = 4096;
const MAX_LABEL_CHARS = 120;

// The frozen graph dispatch model has exactly two generations: the original
// claim (1) and one terminal replacement (2) per step. Any other value cannot
// be provenance from the trusted dispatch state and is refused.
const MIN_GENERATION = 1;
const MAX_GENERATION = 2;

const RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const SESSION_ID = /^ses_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const LEDGER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RUN_ID = /^pbgraph_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Logical step slug, or the physical replacement-generation form the graph
// dispatch layer stores (slug + '#g<digits>'); the numeric generation column
// stays authoritative and is validated separately.
const STEP_ID = /^[a-z][a-z0-9_-]{0,31}(?:#g[1-9][0-9]{0,3})?$/;
const DIGEST = /^[0-9a-f]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

const FACTORY_KEYS = ['db', 'initialize'];
const PUT_KEYS = [
  'runID', 'stepID', 'generation', 'assignmentID', 'attemptID', 'worker', 'label', 'contentBase64',
];
const READ_KEYS = ['runID', 'stepID', 'generation', 'assignmentID', 'attemptID', 'worker'];
const ENTRY_KEYS = [
  'runID', 'stepID', 'generation', 'assignmentID', 'attemptID', 'worker',
  'label', 'bytes', 'sha256', 'contentBase64',
];

const FILES_TABLE_DDL = `
  CREATE TABLE main.${FILES_TABLE} (
    run_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    assignment_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    worker TEXT NOT NULL,
    label TEXT NOT NULL,
    content BLOB NOT NULL,
    byte_length INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, step_id, generation, assignment_id, attempt_id, worker),
    UNIQUE (attempt_id)
  )
`;
const EXPECTED_FILES_TABLE_DDL = `
  CREATE TABLE ${FILES_TABLE} (
    run_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    assignment_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    worker TEXT NOT NULL,
    label TEXT NOT NULL,
    content BLOB NOT NULL,
    byte_length INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, step_id, generation, assignment_id, attempt_id, worker),
    UNIQUE (attempt_id)
  )
`;
const TRIGGER_UPDATE_DDL = `
  CREATE TRIGGER main.${TRIGGER_UPDATE}
  BEFORE UPDATE ON main.${FILES_TABLE}
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook files are immutable');
  END
`;
const TRIGGER_DELETE_DDL = `
  CREATE TRIGGER main.${TRIGGER_DELETE}
  BEFORE DELETE ON main.${FILES_TABLE}
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook files are append-only');
  END
`;
const EXPECTED_TRIGGER_UPDATE_DDL = `
  CREATE TRIGGER ${TRIGGER_UPDATE}
  BEFORE UPDATE ON main.${FILES_TABLE}
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook files are immutable');
  END
`;
const EXPECTED_TRIGGER_DELETE_DDL = `
  CREATE TRIGGER ${TRIGGER_DELETE}
  BEFORE DELETE ON main.${FILES_TABLE}
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook files are append-only');
  END
`;
// REPLACE can delete a conflicting row without firing DELETE triggers when
// recursive_triggers is off. The insertion itself must be fenced as well.
const EXPECTED_TRIGGER_REPLACE_DDL = `
  CREATE TRIGGER ${TRIGGER_REPLACE}
  BEFORE INSERT ON main.${FILES_TABLE}
  WHEN EXISTS (SELECT 1 FROM main.${FILES_TABLE} WHERE attempt_id=NEW.attempt_id)
  BEGIN
    SELECT RAISE(ABORT, 'crew playbook files are immutable');
  END
`;
const TRIGGER_REPLACE_DDL = EXPECTED_TRIGGER_REPLACE_DDL.replace('CREATE TRIGGER ', 'CREATE TRIGGER main.');

const EXPECTED_FILES_COLUMNS = Object.freeze([
  Object.freeze({ name: 'run_id', type: 'TEXT', notnull: 1, pk: 1 }),
  Object.freeze({ name: 'step_id', type: 'TEXT', notnull: 1, pk: 2 }),
  Object.freeze({ name: 'generation', type: 'INTEGER', notnull: 1, pk: 3 }),
  Object.freeze({ name: 'assignment_id', type: 'TEXT', notnull: 1, pk: 4 }),
  Object.freeze({ name: 'attempt_id', type: 'TEXT', notnull: 1, pk: 5 }),
  Object.freeze({ name: 'worker', type: 'TEXT', notnull: 1, pk: 6 }),
  Object.freeze({ name: 'label', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'content', type: 'BLOB', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'byte_length', type: 'INTEGER', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'sha256', type: 'TEXT', notnull: 1, pk: 0 }),
  Object.freeze({ name: 'created_at', type: 'INTEGER', notnull: 1, pk: 0 }),
]);

function controlError(message, code) {
  const error = new ManagerControlError(message);
  if (code) error.code = code;
  return error;
}

function invalid(message) {
  return controlError(message, 'PLAYBOOK_FILE_INVALID_INPUT');
}

function tooLarge() {
  return controlError(
    `The playbook file exceeds the exact ${MAX_FILE_BYTES}-byte limit; nothing was truncated or written.`,
    'PLAYBOOK_FILE_TOO_LARGE',
  );
}

function conflict(detail) {
  return controlError(
    `A playbook file already exists for that exact attempt${detail ? `: ${detail}` : ''}; the stored original was preserved unchanged and no new row was written.`,
    'PLAYBOOK_FILE_CONFLICT',
  );
}

function storedDrift() {
  return controlError(
    'A stored playbook file failed integrity validation; no file content was exposed and no repair was attempted.',
    'PLAYBOOK_FILE_STORED_DRIFT',
  );
}

function schemaError(detail) {
  return controlError(
    `Session Crew playbook file storage is missing, partial or malformed${detail ? `: ${detail}` : ''}. Explicit initialization in a trusted stage is required; no repair was attempted.`,
    'PLAYBOOK_FILE_SCHEMA_INVALID',
  );
}

function notInTransaction() {
  return controlError(
    'Session Crew playbook file puts require the caller-owned open write transaction, so controller authority and the immutable file row commit together; none was open and nothing was written.',
    'PLAYBOOK_FILE_NOT_IN_TRANSACTION',
  );
}

function frameInvalid(message) {
  return controlError(message, 'PLAYBOOK_FILE_FRAME_INVALID');
}

function frameTooLarge(bytes) {
  return controlError(
    `The framed playbook file proofs are ${bytes} UTF-8 bytes, over the exact ${MAX_FRAME_BYTES}-byte aggregate limit; nothing was truncated or silently omitted.`,
    'PLAYBOOK_FILE_FRAME_TOO_LARGE',
  );
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Accepts only enumerable plain data properties with no extra keys, so
// accessors, proxies, symbols and injected fields (for example a raw user
// grant, role or path) can never smuggle data through a trusted shape.
function readPlainRecord(value, allowed, label) {
  if (!isPlainObject(value)) throw invalid(`${label} must be a plain object.`);
  const out = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'symbol') throw invalid(`${label} must not contain symbol properties.`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) throw invalid(`${label} has an unreadable property.`);
    if (descriptor.get || descriptor.set || !Object.hasOwn(descriptor, 'value')) {
      throw invalid(`${label}.${key} must be plain data, not an accessor.`);
    }
    if (!descriptor.enumerable) throw invalid(`${label}.${key} must be an enumerable plain data property.`);
    if (!allowed.includes(key)) throw invalid(`${label} has unsupported property "${key}".`);
    out[key] = descriptor.value;
  }
  return out;
}

function requireKeys(record, required, label) {
  for (const key of required) {
    if (!Object.hasOwn(record, key)) throw invalid(`${label} is missing required property "${key}".`);
  }
}

function assertWellFormedUnicode(value, label) {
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

function readRunID(value, label) {
  if (typeof value !== 'string' || !RUN_ID.test(value)) {
    throw invalid(`${label} must be the exact playbook graph run ID returned by prepare.`);
  }
  return value;
}

function readStepID(value, label) {
  if (typeof value !== 'string' || RESERVED_IDS.has(value) || !STEP_ID.test(value)) {
    throw invalid(`${label} must be a lowercase playbook step identifier (optionally with its #g generation suffix) and must not be reserved.`);
  }
  return value;
}

function readGeneration(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) ||
      value < MIN_GENERATION || value > MAX_GENERATION) {
    throw invalid(`${label} must be generation ${MIN_GENERATION} or ${MAX_GENERATION} from the trusted graph dispatch state.`);
  }
  return value;
}

function readLedgerID(value, prefix, label) {
  if (typeof value !== 'string' || !value.startsWith(`${prefix}_`) || !LEDGER_ID.test(value.slice(prefix.length + 1))) {
    throw invalid(`${label} must be an exact ${prefix}_ ledger identifier from the trusted assignment store.`);
  }
  return value;
}

function readWorkerID(value, label) {
  if (typeof value !== 'string' || value.length > 128 || !SESSION_ID.test(value)) {
    throw invalid(`${label} must be an exact full native worker session ID beginning with ses_.`);
  }
  return value;
}

// Mirrors ./definitions.js readLabel plus its output path refusal, so the
// only accepted display text stays the trusted validated plan output label.
function readLabel(value, label) {
  if (typeof value !== 'string' || value.length > MAX_LABEL_INPUT_CHARS) {
    throw invalid(`${label} must be a short string.`);
  }
  assertWellFormedUnicode(value, label);
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(value)) {
    throw invalid(`${label} must be a single line without control characters.`);
  }
  const trimmed = value.trim();
  if (!trimmed) throw invalid(`${label} must not be empty.`);
  if (trimmed.length > MAX_LABEL_CHARS) throw invalid(`${label} must be at most ${MAX_LABEL_CHARS} characters.`);
  if (/[\\/:]/.test(trimmed) || trimmed === '.' || trimmed === '..' || trimmed.split('/').includes('..')) {
    throw invalid(`${label} must be a logical label, not a path.`);
  }
  return trimmed;
}

// Canonical padded standard base64 only: decode and re-encode must reproduce
// the input exactly, so unpadded, whitespace, URL-safe and trailing-garbage
// variants are all refused. The canonical empty string is the valid zero-byte
// file.
function readCanonicalBase64(value, label) {
  if (typeof value !== 'string') throw invalid(`${label} must be a string.`);
  if (value.length % 4 !== 0) {
    throw invalid(`${label} must be canonical padded standard base64 (its length must be a multiple of 4).`);
  }
  if (value.length > MAX_BASE64_CHARS) throw tooLarge();
  if (!BASE64.test(value)) {
    throw invalid(`${label} must use only the standard base64 alphabet with optional trailing padding.`);
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > MAX_FILE_BYTES) throw tooLarge();
  if (bytes.toString('base64') !== value) {
    throw invalid(`${label} is not canonical padded standard base64; re-encoding the decoded bytes reproduces a different string.`);
  }
  return bytes;
}

function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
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
        'Session Crew playbook file storage cannot start its own transaction inside another open transaction; no state was changed.',
        'PLAYBOOK_FILE_TRANSACTION_OPEN',
      );
    }
    throw error;
  }
}

function rollback(db) {
  try { db.exec('ROLLBACK'); } catch { /* keep the original failure */ }
}

// put() must join the caller-owned write transaction. A handle that exposes
// an inTransaction flag is trusted first; otherwise a BEGIN probe detects an
// open transaction without leaving any state behind.
function insideTransaction(db) {
  if (typeof db.inTransaction === 'boolean') return db.inTransaction;
  let began = false;
  try {
    began = beginOwned(db, 'IMMEDIATE');
  } catch (error) {
    if (error?.code === 'PLAYBOOK_FILE_TRANSACTION_OPEN') return true;
    throw error;
  }
  if (began) rollback(db);
  return false;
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
  const filesTable = db.prepare(`SELECT type, sql FROM main.sqlite_master WHERE name=?`).get(FILES_TABLE);
  if (!filesTable) {
    throw controlError(
      'Session Crew playbook file storage is not initialized in this mailbox. Initialize it explicitly in a trusted stage.',
      'PLAYBOOK_FILE_NOT_INITIALIZED',
    );
  }
  if (filesTable.type !== 'table') throw schemaError('the reserved playbook files name is not a table');
  if (normalizeDDL(filesTable.sql) !== normalizeDDL(EXPECTED_FILES_TABLE_DDL)) {
    throw schemaError('playbook files table DDL does not match the owned definition');
  }
  assertColumns(db, FILES_TABLE, EXPECTED_FILES_COLUMNS);

  const triggers = db.prepare(
    `SELECT name, sql FROM main.sqlite_master WHERE type='trigger' AND tbl_name=? ORDER BY name`
  ).all(FILES_TABLE);
  if (!Array.isArray(triggers) || triggers.length !== 3) {
    throw schemaError('playbook file immutability triggers are missing or unexpected');
  }
  const expectedTriggers = new Map([
    [TRIGGER_UPDATE, EXPECTED_TRIGGER_UPDATE_DDL],
    [TRIGGER_DELETE, EXPECTED_TRIGGER_DELETE_DDL],
    [TRIGGER_REPLACE, EXPECTED_TRIGGER_REPLACE_DDL],
  ]);
  for (const trigger of triggers) {
    const expected = expectedTriggers.get(trigger.name);
    if (!expected || normalizeDDL(trigger.sql) !== normalizeDDL(expected)) {
      throw schemaError('playbook file immutability trigger DDL does not match the owned definition');
    }
    expectedTriggers.delete(trigger.name);
  }
  if (expectedTriggers.size !== 0) throw schemaError('playbook file immutability triggers are missing');
}

// Additive first-absence initialization only: each object is created only when
// absent, then the complete schema is verified. An existing partial or
// malformed layout is an explicit error, never a repair.
function initializeSchema(db) {
  let owned = false;
  try {
    owned = beginOwned(db, 'IMMEDIATE');
    if (!db.prepare(`SELECT 1 FROM main.sqlite_master WHERE name=?`).get(FILES_TABLE)) {
      db.exec(FILES_TABLE_DDL);
      db.exec(TRIGGER_UPDATE_DDL);
      db.exec(TRIGGER_DELETE_DDL);
      db.exec(TRIGGER_REPLACE_DDL);
    }
    assertSchema(db);
    db.exec('COMMIT');
    owned = false;
  } catch (error) {
    if (owned) rollback(db);
    throw error;
  }
}

function rowToEntry(row) {
  return {
    runID: row.run_id,
    stepID: row.step_id,
    generation: row.generation,
    assignmentID: row.assignment_id,
    attemptID: row.attempt_id,
    worker: row.worker,
    label: row.label,
    bytes: row.byte_length,
    sha256: row.sha256,
    contentBase64: Buffer.from(row.content).toString('base64'),
  };
}

// Recomputes the digest and length from the stored BLOB
// and compares them to the stored columns before any exposure. A stored row
// that cannot re-verify fails closed as tampered storage.
function verifyStoredRow(row) {
  if (!row || typeof row !== 'object') throw storedDrift();
  if (typeof row.run_id !== 'string' || typeof row.step_id !== 'string' ||
      typeof row.generation !== 'number' || !Number.isSafeInteger(row.generation) ||
      typeof row.assignment_id !== 'string' || typeof row.attempt_id !== 'string' ||
      typeof row.worker !== 'string' || typeof row.label !== 'string' ||
      !(row.content instanceof Uint8Array) || row.content.byteLength > MAX_FILE_BYTES ||
      typeof row.byte_length !== 'number' || !Number.isSafeInteger(row.byte_length) ||
      typeof row.sha256 !== 'string' || typeof row.created_at !== 'number' ||
      !Number.isSafeInteger(row.created_at)) {
    throw storedDrift();
  }
  if (row.content.byteLength !== row.byte_length || sha256Bytes(row.content) !== row.sha256) {
    throw storedDrift();
  }
  try {
    if (readLabel(row.label, 'stored label') !== row.label) throw storedDrift();
  } catch { throw storedDrift(); }
}

export function createPlaybookFileStore(options) {
  const record = readPlainRecord(options, FACTORY_KEYS, 'createPlaybookFileStore');
  const db = record.db;
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('createPlaybookFileStore requires a SQLite database handle.');
  }
  let initialize = false;
  if (Object.hasOwn(record, 'initialize')) {
    if (typeof record.initialize !== 'boolean') {
      throw new TypeError('createPlaybookFileStore initialize must be a boolean.');
    }
    initialize = record.initialize;
  }

  if (initialize) initializeSchema(db);
  else assertSchema(db);

  const insertFile = db.prepare(
    `INSERT INTO main.${FILES_TABLE}
      (run_id, step_id, generation, assignment_id, attempt_id, worker, label, content, byte_length, sha256, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const selectByTuple = db.prepare(
    `SELECT * FROM main.${FILES_TABLE}
      WHERE run_id=? AND step_id=? AND generation=? AND assignment_id=? AND attempt_id=? AND worker=?`
  );
  const selectByAttempt = db.prepare(
    `SELECT * FROM main.${FILES_TABLE} WHERE attempt_id=?`
  );

  function put(input) {
    const request = readPlainRecord(input, PUT_KEYS, 'put input');
    requireKeys(request, PUT_KEYS, 'put input');
    const runID = readRunID(request.runID, '"runID"');
    const stepID = readStepID(request.stepID, '"stepID"');
    const generation = readGeneration(request.generation, '"generation"');
    const assignmentID = readLedgerID(request.assignmentID, 'asg', '"assignmentID"');
    const attemptID = readLedgerID(request.attemptID, 'att', '"attemptID"');
    const worker = readWorkerID(request.worker, '"worker"');
    const label = readLabel(request.label, '"label"');
    const bytes = readCanonicalBase64(request.contentBase64, '"contentBase64"');
    const sha256 = sha256Bytes(bytes);

    // The immutable-byte row must commit inside the caller-owned write
    // transaction together with the controller's authority checks. Without an
    // open transaction the write is refused, never auto-committed.
    if (!insideTransaction(db)) throw notInTransaction();

    const existing = selectByAttempt.get(attemptID);
    if (existing) {
      // One immutable file per attempt: an existing row for this attempt is
      // either an exact identical replay (no write) or a conflict that
      // preserves the original.
      verifyStoredRow(existing);
      const identicalBytes = bytes.equals(existing.content);
      const identical = existing.run_id === runID &&
        existing.step_id === stepID &&
        existing.generation === generation &&
        existing.assignment_id === assignmentID &&
        existing.worker === worker &&
        existing.label === label &&
        identicalBytes &&
        existing.byte_length === bytes.length &&
        existing.sha256 === sha256;
      if (!identical) {
        throw conflict(existing.attempt_id === attemptID && existing.worker !== worker
          ? 'that attempt already has an immutable file bound to a different worker'
          : identicalBytes
            ? 'that attempt already has an immutable file with a different key or label'
            : 'that attempt already has an immutable file with different bytes');
      }
      return Object.freeze(rowToEntry(existing));
    }
    insertFile.run(
      runID, stepID, generation, assignmentID, attemptID, worker, label,
      bytes, bytes.length, sha256, Date.now(),
    );

    const row = selectByTuple.get(runID, stepID, generation, assignmentID, attemptID, worker) ?? null;
    verifyStoredRow(row);
    return Object.freeze(rowToEntry(row));
  }

  function read(input) {
    const request = readPlainRecord(input, READ_KEYS, 'read input');
    requireKeys(request, READ_KEYS, 'read input');
    const runID = readRunID(request.runID, '"runID"');
    const stepID = readStepID(request.stepID, '"stepID"');
    const generation = readGeneration(request.generation, '"generation"');
    const assignmentID = readLedgerID(request.assignmentID, 'asg', '"assignmentID"');
    const attemptID = readLedgerID(request.attemptID, 'att', '"attemptID"');
    const worker = readWorkerID(request.worker, '"worker"');

    // Absence and outer ownership mismatch are indistinguishable by design:
    // a read that does not name every exact key component of the immutable
    // row returns null, never a partial or borrowed entry.
    const row = selectByTuple.get(runID, stepID, generation, assignmentID, attemptID, worker) ?? null;
    if (row === null) return null;
    verifyStoredRow(row);
    return Object.freeze(rowToEntry(row));
  }

  return Object.freeze({ put, read });
}

function readEntryArray(value) {
  if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    throw frameInvalid('files must be a plain array.');
  }
  if (value.length > MAX_FRAME_FILES) {
    throw frameInvalid(`files must contain at most ${MAX_FRAME_FILES} entries, one per workflow step dependency.`);
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'symbol') throw frameInvalid('files must not contain symbol properties.');
    if (key !== 'length') {
      if (!/^(?:0|[1-9][0-9]*)$/.test(key)) throw frameInvalid('files must not contain named properties.');
      const index = Number(key);
      if (!Number.isSafeInteger(index) || index < 0 || index >= value.length) {
        throw frameInvalid('files has an invalid array index.');
      }
    }
  }
  const out = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) throw frameInvalid('files must not contain array holes.');
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) {
      throw frameInvalid(`files[${index}] must be an enumerable plain data entry.`);
    }
    out.push(descriptor.value);
  }
  return out;
}

// Validates one public entry shape and recomputes its digest and length from
// the base64 bytes; a corrupted returned shape never qualifies.
function readFrameEntry(entry, index) {
  const label = `files[${index}]`;
  const record = readPlainRecord(entry, ENTRY_KEYS, label);
  requireKeys(record, ENTRY_KEYS, label);
  readRunID(record.runID, `${label} "runID"`);
  readStepID(record.stepID, `${label} "stepID"`);
  readGeneration(record.generation, `${label} "generation"`);
  readLedgerID(record.assignmentID, 'asg', `${label} "assignmentID"`);
  readLedgerID(record.attemptID, 'att', `${label} "attemptID"`);
  readWorkerID(record.worker, `${label} "worker"`);
  if (readLabel(record.label, `${label} "label"`) !== record.label) throw frameInvalid(`${label} carries a noncanonical label.`);
  const bytes = readCanonicalBase64(record.contentBase64, `${label} "contentBase64"`);
  if (typeof record.bytes !== 'number' || !Number.isSafeInteger(record.bytes) || record.bytes !== bytes.length) {
    throw frameInvalid(`${label} "bytes" must be the exact decoded byte length of "contentBase64".`);
  }
  if (typeof record.sha256 !== 'string' || !DIGEST.test(record.sha256)) {
    throw frameInvalid(`${label} "sha256" must be a lowercase 64-character hex digest.`);
  }
  if (record.sha256 !== sha256Bytes(bytes)) {
    throw frameInvalid(`${label} "sha256" does not hash its own "contentBase64" bytes; the byte anchor is untruthful.`);
  }
  return record;
}

export function frameFileProofs(files) {
  const list = readEntryArray(files);
  const verified = [];
  const seenAttempts = new Set();
  for (const [index, entry] of list.entries()) {
    // Inner validation failures are surfaced as frame input errors: the
    // store-facing codes never leak through the public framing seam.
    let record;
    try {
      record = readFrameEntry(entry, index);
    } catch (error) {
      if (error?.code === 'PLAYBOOK_FILE_INVALID_INPUT' || error?.code === 'PLAYBOOK_FILE_TOO_LARGE') {
        throw frameInvalid(error.message);
      }
      throw error;
    }
    if (seenAttempts.has(record.attemptID)) {
      throw frameInvalid(`attempt ${record.attemptID} appears more than once in the file set; each source attempt must appear exactly once.`);
    }
    seenAttempts.add(record.attemptID);
    verified.push(record);
  }

  // Deterministic single-line JSON with fixed key order: the same verified
  // input always produces byte-identical output, and a recipient can recover
  // every exact field with one JSON.parse.
  const payload = {
    format: 'session-crew-file-proofs',
    version: 1,
    files: verified.map(file => ({
      runID: file.runID,
      stepID: file.stepID,
      generation: file.generation,
      assignmentID: file.assignmentID,
      attemptID: file.attemptID,
      worker: file.worker,
      label: file.label,
      bytes: file.bytes,
      sha256: file.sha256,
      contentBase64: file.contentBase64,
    })),
  };
  const frame = JSON.stringify(payload)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

  const byteLength = Buffer.byteLength(frame, 'utf8');
  if (byteLength > MAX_FRAME_BYTES) throw frameTooLarge(byteLength);
  if (quotedPeerBody(frame) !== frame) {
    throw frameInvalid('Tracked mail would alter a playbook file proof frame; nothing was framed or dispatched.');
  }
  return frame;
}

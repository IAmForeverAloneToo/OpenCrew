// Session Crew 0.4 mailbox cutover rehearsal fixture.
//
// Offline qualification evidence for the operator migration procedure; it is
// not shipped with the plugin, registers no tool, performs no host, login or
// network access and never starts, stops or installs anything. The fixture
// owns one synthetic migration stage below a single approved temporary
// fixture root (a fake synthetic user profile):
//
//   <root>/AppData/Local/Temp/opencode/legacy-mail     legacy runtime mailbox (schema 1)
//   <root>/AppData/Local/Temp/opencode/candidate-mail  candidate runtime mailbox (schema 2)
//   <root>/snapshots/v1-retained/mailbox.db            retained pre-cutover v1 backup
//   <root>/.crew-migration-journal.jsonl               append-only dot journal
//
// The dot journal records only state, digests and file identities, never row
// bodies or credentials. The fixture never replaces, resumes or restores a
// database: prepare is one-shot, a flushed cutover intent is irreversible, and
// any missing, torn or malformed journal fails closed with the artifacts
// retained for examination. Legacy source and candidate may only be used
// while the coordinator has stopped the private service; the fixture itself
// never shuts down or starts anything.
//
// Frozen contract:
//   createMigrationFixture(root) -> {
//     legacyDir, candidateDir,
//     inspect() -> { state: 'legacy'|'prepared'|'forward-only', ...metadata },
//     async prepare(),
//     armCutover(),
//     select(target) -> { directory, schemaVersion },
//     pauseCurrent(),
//   }
//
// `root` must be an explicitly absolute, existing, unique, direct nonlinked
// child of the approved Temp/opencode base created by the orchestrator or
// test. There are no arbitrary path parameters, environment overrides or
// installer bypasses: select accepts only the fixed target strings "legacy"
// and "current".
import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, statSync, writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { ManagerControlError } from '../src/messaging/manager-controls.js';
import { makeRunMode, RUN_MODE_TABLE } from '../src/messaging/run-mode.js';
import { RUN_SCHEMA_OBJECTS } from '../src/messaging/crew-runs.js';
import { adoptMailboxV1 } from './session-crew-mailbox-adoption.mjs';
import { assertMailboxPreserved, fingerprintMailbox } from './session-crew-mailbox-fingerprint.mjs';

export const MIGRATION_FIXTURE_PREFIX = 'crew-migration-fixture-';
export const MIGRATION_DB_NAME = 'mailbox.db';
export const MIGRATION_JOURNAL_NAME = '.crew-migration-journal.jsonl';
export const MIGRATION_INTENT_SEAL_NAME = '.crew-migration-cutover.json';
export const MIGRATION_RETAINED_DIR = join('snapshots', 'v1-retained');

// The only approved location for qualification fixtures (AGENTS.md).
const TEMP_BASE = resolve(join(process.env.LOCALAPPDATA ?? process.env.TEMP, 'Temp', 'opencode'));
const DB_SIDECARS = Object.freeze(['-wal', '-shm', '-journal']);
const PROFILE_DIRS = Object.freeze([join('.config', 'opencode'), '.local']);
const LEGACY_DIR_SEGMENTS = Object.freeze(['AppData', 'Local', 'Temp', 'opencode', 'legacy-mail']);
const CANDIDATE_DIR_SEGMENTS = Object.freeze(['AppData', 'Local', 'Temp', 'opencode', 'candidate-mail']);

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX64 = /^[0-9a-f]{64}$/;

const PREPARED_KEYS = Object.freeze([
  'adoptedFingerprint', 'at', 'candidate', 'fixtureId', 'legacyFingerprint',
  'mode', 'modeEpoch', 'original', 'retained', 'schemaFrom', 'schemaTo', 'type',
]);
const INTENT_KEYS = Object.freeze(['at', 'current', 'fixtureId', 'type']);
const FILE_PROOF_KEYS = Object.freeze(['digest', 'identity']);
const IDENTITY_KEYS = Object.freeze(['dev', 'ino']);

// The run-owned objects a prepared candidate must hold, with their object type.
const EXPECTED_RUN_OBJECTS = new Map([
  ...RUN_SCHEMA_OBJECTS.map(name => [name, name.startsWith('idx_') ? 'index' : 'table']),
  [RUN_MODE_TABLE, 'table'],
]);

export class MigrationFixtureError extends ManagerControlError {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'MigrationFixtureError';
    this.code = code;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

// ---------------------------------------------------------------- path guards

// Every component of the absolute path, from the filesystem root down, must
// be a real directory on disk: no symbolic link may redirect any part of the
// fixture stage.
function guardComponents(target, label) {
  const absolute = resolve(target);
  if (!isAbsolute(absolute)) {
    throw new MigrationFixtureError('MIGRATION_FIXTURE_ROOT', `${label} must be an absolute path: ${target}`);
  }
  const parts = [];
  for (let current = absolute; ;) {
    parts.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const component of parts.reverse()) {
    let info;
    try {
      info = lstatSync(component);
    } catch (error) {
      throw new MigrationFixtureError('MIGRATION_PATH_MISSING',
        `${label} has a path component that is not present on disk: ${component}`, { cause: error });
    }
    if (info.isSymbolicLink()) {
      throw new MigrationFixtureError('MIGRATION_NOT_PLAIN',
        `${label} has a symbolic-link path component; the fixture only works on plain nonlinked directories: ${component}`);
    }
  }
}

function createPlainChain(root, directory) {
  const relative = directory.slice(root.length + 1);
  let step = root;
  for (const part of relative.split(sep)) {
    step = join(step, part);
    if (!lstatSync(step, { throwIfNoEntry: false })) mkdirSync(step);
    requirePlainDirectory(step, 'fixture directory');
  }
}

function requirePlainDirectory(directory, label) {
  let link, info;
  try {
    link = lstatSync(directory);
    info = statSync(directory);
  } catch (error) {
    throw new MigrationFixtureError('MIGRATION_FILE_MISSING', `${label} is missing: ${directory}`, { cause: error });
  }
  if (link.isSymbolicLink() || !info.isDirectory()) {
    throw new MigrationFixtureError('MIGRATION_NOT_PLAIN',
      `${label} must be one plain, nonlinked directory: ${directory}`);
  }
  return info;
}

// One plain file: not a symbolic link, not a hardlink alias of anything.
function requirePlainFile(file, label) {
  let info;
  try {
    // NTFS file IDs on the qualification host already exceed 2^53. Do not
    // obtain the identity from Number-valued stats and stringify it later.
    info = lstatSync(file, { bigint: true });
  } catch (error) {
    throw new MigrationFixtureError('MIGRATION_FILE_MISSING', `${label} is missing: ${file}`, { cause: error });
  }
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1n) {
    throw new MigrationFixtureError('MIGRATION_NOT_PLAIN',
      `${label} must be one plain, nonlinked file (no symlink or hardlink alias): ${file}`);
  }
  return info;
}

// The SQLite WAL/SHM/rollback-journal sidecars, when present, must themselves
// be plain nonlinked files.
function requirePlainSidecars(directory, label) {
  for (const sidecar of DB_SIDECARS) {
    const file = join(directory, MIGRATION_DB_NAME + sidecar);
    if (lstatSync(file, { throwIfNoEntry: false })) requirePlainFile(file, `${label} ${sidecar} sidecar`);
  }
}

// A live -wal/-shm/-journal means the private service has not stopped or the
// database is otherwise not quiesced; the procedure refuses to proceed.
function requireQuiesced(directory, label) {
  for (const sidecar of DB_SIDECARS) {
    const file = join(directory, MIGRATION_DB_NAME + sidecar);
    if (lstatSync(file, { throwIfNoEntry: false })) {
      throw new MigrationFixtureError('MIGRATION_NOT_QUIESCED',
        `${label} still holds ${MIGRATION_DB_NAME}${sidecar}; the private service must be stopped and the database quiesced before this step: ${file}`);
    }
  }
}

function readEntries(directory, label) {
  requirePlainDirectory(directory, label);
  return readdirSync(directory);
}

function requireEmptyDirectory(directory, label) {
  const entries = readEntries(directory, label);
  if (entries.length) {
    throw new MigrationFixtureError('MIGRATION_CONFLICTING_ARTIFACTS',
      `${label} must be empty before prepare; the unexpected artifact(s) are retained for examination: ${entries.join(', ')}`);
  }
}

const digestFile = file => createHash('sha256').update(readFileSync(file)).digest('hex');
function identityOf(info) {
  if (typeof info.dev !== 'bigint' || typeof info.ino !== 'bigint' || info.dev < 0n || info.ino <= 0n) {
    throw new MigrationFixtureError('MIGRATION_IDENTITY_UNAVAILABLE', 'SQLite file identity could not be read exactly; no mailbox branch was authorized.');
  }
  return { dev: String(info.dev), ino: String(info.ino) };
}

function requireSameIdentity(actual, expected, label) {
  if (actual.dev !== expected.dev || actual.ino !== expected.ino) {
    throw new MigrationFixtureError('MIGRATION_DRIFT',
      `${label} no longer has the recorded file identity; it was replaced by a different file. The replacement is retained for examination and nothing is authorized.`);
  }
}

function openDatabase(file, label, { readOnly = false } = {}) {
  try {
    return readOnly ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(file);
  } catch (error) {
    throw new MigrationFixtureError('MIGRATION_DB_OPEN',
      `${label} could not be opened as a SQLite database: ${file}`, { cause: error });
  }
}

function readSchemaVersion(db, file, label) {
  try {
    const version = Number(db.prepare('PRAGMA main.user_version').get()?.user_version);
    return Number.isInteger(version) ? version : Number.NaN;
  } catch (error) {
    throw new MigrationFixtureError('MIGRATION_DB_READ',
      `${label} could not be read: ${file}`, { cause: error });
  }
}

// ------------------------------------------------------------- dot journal

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value, keys, label) {
  if (!isPlainObject(value)) {
    throw new MigrationFixtureError('MIGRATION_JOURNAL_MALFORMED', `${label} is not a JSON object.`);
  }
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new MigrationFixtureError('MIGRATION_JOURNAL_MALFORMED',
      `${label} has unexpected field(s): ${actual.join(', ') || '(none)'}`);
  }
  return true;
}

function validateFileProof(proof, label) {
  exactKeys(proof, FILE_PROOF_KEYS, label);
  if (typeof proof.digest !== 'string' || !HEX64.test(proof.digest)) {
    throw new MigrationFixtureError('MIGRATION_JOURNAL_MALFORMED', `${label}.digest is not a sha-256 hex digest.`);
  }
  exactKeys(proof.identity, IDENTITY_KEYS, `${label}.identity`);
  if (typeof proof.identity.dev !== 'string' || !/^(?:0|[1-9]\d{0,19})$/.test(proof.identity.dev) ||
    typeof proof.identity.ino !== 'string' || !/^[1-9]\d{0,19}$/.test(proof.identity.ino)) {
    throw new MigrationFixtureError('MIGRATION_JOURNAL_MALFORMED', `${label}.identity is not an exact decimal dev/ino pair.`);
  }
}

function validateRecord(record, index, fixtureId) {
  const label = `journal record ${index + 1}`;
  if (!isPlainObject(record)) {
    throw new MigrationFixtureError('MIGRATION_JOURNAL_MALFORMED', `${label} is not a JSON object.`);
  }
  if (record.type === 'prepared') {
    exactKeys(record, PREPARED_KEYS, label);
    if (record.fixtureId !== fixtureId) {
      throw new MigrationFixtureError('MIGRATION_JOURNAL_MALFORMED',
        `${label} belongs to fixture "${record.fixtureId}", not "${fixtureId}".`);
    }
    if (!Number.isSafeInteger(record.at) || record.at <= 0) {
      throw new MigrationFixtureError('MIGRATION_JOURNAL_MALFORMED', `${label}.at is not a timestamp.`);
    }
    if (record.schemaFrom !== 1 || record.schemaTo !== 2 || record.mode !== 'paused') {
      throw new MigrationFixtureError('MIGRATION_JOURNAL_MALFORMED',
        `${label} does not describe a paused schema 1 -> 2 preparation.`);
    }
    if (typeof record.modeEpoch !== 'string' || !UUID_V4.test(record.modeEpoch)) {
      throw new MigrationFixtureError('MIGRATION_JOURNAL_MALFORMED', `${label}.modeEpoch is not a run-mode epoch.`);
    }
    if (typeof record.legacyFingerprint !== 'string' || !HEX64.test(record.legacyFingerprint) ||
      typeof record.adoptedFingerprint !== 'string' || !HEX64.test(record.adoptedFingerprint)) {
      throw new MigrationFixtureError('MIGRATION_JOURNAL_MALFORMED', `${label} fingerprints are not sha-256 hex digests.`);
    }
    validateFileProof(record.original, `${label}.original`);
    validateFileProof(record.retained, `${label}.retained`);
    validateFileProof(record.candidate, `${label}.candidate`);
    return 'prepared';
  }
  if (record.type === 'cutover-intent') {
    exactKeys(record, INTENT_KEYS, label);
    if (record.fixtureId !== fixtureId) {
      throw new MigrationFixtureError('MIGRATION_JOURNAL_MALFORMED',
        `${label} belongs to fixture "${record.fixtureId}", not "${fixtureId}".`);
    }
    if (!Number.isSafeInteger(record.at) || record.at <= 0) {
      throw new MigrationFixtureError('MIGRATION_JOURNAL_MALFORMED', `${label}.at is not a timestamp.`);
    }
    validateFileProof(record.current, `${label}.current`);
    return 'cutover-intent';
  }
  throw new MigrationFixtureError('MIGRATION_JOURNAL_MALFORMED', `${label} has unknown type "${record.type}".`);
}

// Append-only, flushed. The prepared record creates the journal exclusively;
// later records append. A record is only observable to the state machine
// after its bytes are flushed to disk.
function appendJournalRecord(journalPath, record, { create }) {
  const line = `${JSON.stringify(record)}\n`;
  let fd;
  try {
    fd = openSync(journalPath, create ? 'ax' : 'a');
  } catch (error) {
    throw new MigrationFixtureError('MIGRATION_JOURNAL_CONFLICT',
      `The migration journal could not be ${create ? 'created' : 'appended to'}: ${journalPath}`, { cause: error });
  }
  try {
    if (writeSync(fd, line) !== Buffer.byteLength(line)) throw new Error('Incomplete durable record write.');
    fsyncSync(fd);
  } catch (error) {
    throw new MigrationFixtureError('MIGRATION_JOURNAL_WRITE',
      `The migration journal could not be flushed durably: ${journalPath}`, { cause: error });
  } finally {
    try { closeSync(fd); } catch { /* the flush itself already succeeded or failed */ }
  }
}

// ------------------------------------------------------------------ fixture

/**
 * Create the frozen cutover-rehearsal fixture for one approved root.
 *
 * The root must already exist as a unique, absolute, direct nonlinked child
 * of Temp/opencode named crew-migration-fixture-*; the caller (orchestrator
 * or test) created it. The root is either empty (a fresh stage) or already
 * holds exactly this fixture's known layout (a reopen for recovery after
 * prepare or arm); anything else is a conflicting artifact retained for
 * examination. No layout path may be a link, before or after creation. The
 * fixture creates the synthetic profile layout below the root and never
 * writes anywhere else.
 */
export function createMigrationFixture(root) {
  if (typeof root !== 'string' || !root.trim()) {
    throw new TypeError('createMigrationFixture requires the absolute path of the fixture root.');
  }
  if (!isAbsolute(root)) {
    throw new MigrationFixtureError('MIGRATION_FIXTURE_ROOT',
      `The fixture root must be an explicitly absolute path, not relative: ${root}`);
  }
  const absolute = resolve(root);
  const name = basename(absolute);
  if (dirname(absolute).toLowerCase() !== TEMP_BASE.toLowerCase() || absolute === TEMP_BASE) {
    throw new MigrationFixtureError('MIGRATION_FIXTURE_ROOT',
      `The fixture root must be a direct child of the approved fixture base ${TEMP_BASE}: ${absolute}`);
  }
  if (!name.startsWith(MIGRATION_FIXTURE_PREFIX) || name === MIGRATION_FIXTURE_PREFIX) {
    throw new MigrationFixtureError('MIGRATION_FIXTURE_ROOT',
      `The fixture root must be named ${MIGRATION_FIXTURE_PREFIX}<unique suffix>: ${absolute}`);
  }
  guardComponents(absolute, 'fixture root');
  requirePlainDirectory(absolute, 'fixture root');

  // The synthetic user profile the stage lives in.
  const legacyDir = join(absolute, ...LEGACY_DIR_SEGMENTS);
  const candidateDir = join(absolute, ...CANDIDATE_DIR_SEGMENTS);
  const snapshotsDir = join(absolute, 'snapshots');
  const journalPath = join(absolute, MIGRATION_JOURNAL_NAME);
  const sealPath = join(absolute, MIGRATION_INTENT_SEAL_NAME);
  const layoutDirs = [legacyDir, candidateDir, snapshotsDir, ...PROFILE_DIRS.map(p => join(absolute, p))];

  // A nonempty root is only acceptable when every entry already belongs to
  // this fixture's own known layout: the same stage is reopened for recovery
  // after prepare or arm. Unknown entries are conflicting artifacts.
  const knownDirectories = new Set(['.cache', '.config', '.local', 'AppData', 'snapshots', 'synthetic-project',
    'package-v1', 'package-v2', 'package-recovery', 'source-v031']);
  const knownFiles = new Set([MIGRATION_JOURNAL_NAME, MIGRATION_INTENT_SEAL_NAME, 'qualification-progress.jsonl', 'migration-qualification.json']);
  const knownEntries = new Set([...knownDirectories, ...knownFiles]);
  const unknown = readdirSync(absolute).filter(entry => !knownEntries.has(entry));
  if (unknown.length) {
    throw new MigrationFixtureError('MIGRATION_CONFLICTING_ARTIFACTS',
      `The fixture root holds unexpected entr${unknown.length === 1 ? 'y' : 'ies'} outside the known migration layout; retained for examination: ${unknown.join(', ')}`);
  }
  for (const entry of readdirSync(absolute)) {
    if (knownDirectories.has(entry)) requirePlainDirectory(join(absolute, entry), 'fixture directory');
    else requirePlainFile(join(absolute, entry), 'fixture receipt');
  }
  for (const directory of layoutDirs) createPlainChain(absolute, directory);
  const fixtureId = name;

  // The journal and artifacts together decide the state. A missing journal
  // with migration artifacts present fails closed: the procedure never
  // guesses whether a cutover intent already existed.
  function loadJournalState() {
    requirePlainDirectory(absolute, 'fixture root');
    guardComponents(absolute, 'fixture root');
    readEntries(candidateDir, 'candidate mailbox directory');
    readEntries(snapshotsDir, 'offline snapshot directory');
    // Only artifacts a prepare itself would have created make the state
    // unprovable; a mere stray file is a conflicting artifact for prepare.
    const sealed = lstatSync(sealPath, { throwIfNoEntry: false });
    const artifacts = lstatSync(join(candidateDir, MIGRATION_DB_NAME), { throwIfNoEntry: false }) ||
      lstatSync(join(absolute, MIGRATION_RETAINED_DIR, MIGRATION_DB_NAME), { throwIfNoEntry: false }) || sealed;
    if (!lstatSync(journalPath, { throwIfNoEntry: false })) {
      if (artifacts) {
        throw new MigrationFixtureError('MIGRATION_JOURNAL_MISSING',
          `The migration journal is missing while migration artifacts exist; the state cannot be proven and every action fails closed. The artifacts are retained for examination: ${journalPath}`);
      }
      return { state: 'legacy', records: [], prepared: null };
    }
    requirePlainFile(journalPath, 'migration journal');
    const raw = readFileSync(journalPath, 'utf8');
    if (raw === '') {
      throw new MigrationFixtureError('MIGRATION_JOURNAL_MALFORMED',
        `The migration journal is empty; the state cannot be proven and every action fails closed: ${journalPath}`);
    }
    if (!raw.endsWith('\n')) {
      throw new MigrationFixtureError('MIGRATION_JOURNAL_TORN',
        `The migration journal ends mid-record; the state cannot be proven and every action fails closed: ${journalPath}`);
    }
    const types = [];
    const records = [];
    const lines = raw.slice(0, -1).split('\n');
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) {
        throw new MigrationFixtureError('MIGRATION_JOURNAL_MALFORMED',
          `The migration journal has a blank record at line ${index + 1}: ${journalPath}`);
      }
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        throw new MigrationFixtureError('MIGRATION_JOURNAL_MALFORMED',
          `The migration journal record at line ${index + 1} is not valid JSON: ${journalPath}`, { cause: error });
      }
      types.push(validateRecord(parsed, index, fixtureId));
      records.push(parsed);
    }
    if (types[0] !== 'prepared' || types.length > 2 ||
      (types.length === 2 && types[1] !== 'cutover-intent')) {
      throw new MigrationFixtureError('MIGRATION_JOURNAL_MALFORMED',
        `The migration journal does not hold the exact prepared [-> cutover-intent] sequence: ${journalPath}`);
    }
    if (sealed) {
      requirePlainFile(sealPath, 'cutover intent seal');
      let intent;
      const serialized = readFileSync(sealPath, 'utf8');
      try {
        if (!serialized.endsWith('\n')) throw new Error('truncated seal');
        intent = JSON.parse(serialized);
      } catch (error) {
        throw new MigrationFixtureError('MIGRATION_JOURNAL_TORN', 'The cutover intent seal is incomplete; neither branch may be selected.', { cause: error });
      }
      if (validateRecord(intent, 1, fixtureId) !== 'cutover-intent' ||
        intent.current.digest !== records[0].candidate.digest ||
        intent.current.identity.dev !== records[0].candidate.identity.dev || intent.current.identity.ino !== records[0].candidate.identity.ino ||
        (types.length === 2 && JSON.stringify(intent) !== JSON.stringify(records[1]))) {
        throw new MigrationFixtureError('MIGRATION_JOURNAL_MALFORMED', 'The cutover intent and recorded mailbox do not agree. Neither branch may be selected.');
      }
      // The sealed intent is persisted before the append, so never reopen
      // legacy if a process exited between the two, or a complete tail was lost.
      return { state: 'forward-only', records: [records[0], intent], prepared: records[0] };
    }
    if (types.length === 2) {
      throw new MigrationFixtureError('MIGRATION_JOURNAL_MISSING', 'The journal contains an intent without its cutover seal. Neither branch may be selected.');
    }
    return { state: 'prepared', records, prepared: records[0] };
  }

  function inspect() {
    const { state, records, prepared } = loadJournalState();
    return Object.freeze({
      state,
      fixtureId,
      legacyDirectory: legacyDir,
      currentDirectory: candidateDir,
      journal: journalPath,
      legacyDatabasePresent: existsSync(join(legacyDir, MIGRATION_DB_NAME)),
      currentDatabasePresent: existsSync(join(candidateDir, MIGRATION_DB_NAME)),
      records: Object.freeze(records.map(record => Object.freeze({ type: record.type, at: record.at }))),
      prepared: prepared ? Object.freeze({
        schemaFrom: prepared.schemaFrom,
        schemaTo: prepared.schemaTo,
        mode: prepared.mode,
        modeEpoch: prepared.modeEpoch,
        originalDigest: prepared.original.digest,
        retainedDigest: prepared.retained.digest,
        candidateDigest: prepared.candidate.digest,
        legacyFingerprint: prepared.legacyFingerprint,
        adoptedFingerprint: prepared.adoptedFingerprint,
      }) : null,
    });
  }

  function validateCopy(file, label, sourceFingerprint) {
    const db = openDatabase(file, label);
    try {
      const copyFingerprint = fingerprintMailbox(db);
      if (copyFingerprint.version !== 1 || copyFingerprint.sha256 !== sourceFingerprint.sha256) {
        throw new MigrationFixtureError('MIGRATION_DRIFT',
          `The ${label} does not hold the exact complete typed content of the quiesced source. The artifacts are retained for examination.`);
      }
    } catch (error) {
      if (error instanceof MigrationFixtureError) throw error;
      throw new MigrationFixtureError('MIGRATION_PREPARE_VALIDATION',
        `The ${label} failed complete typed fingerprint validation: ${error?.message ?? error}. The artifacts are retained for examination.`, { cause: error });
    } finally {
      db.close();
    }
  }

  function requireRunObjects(db) {
    const actual = new Map(db.prepare('SELECT name, type FROM main.sqlite_master').all()
      .map(row => [String(row.name), String(row.type)]));
    for (const [name, type] of EXPECTED_RUN_OBJECTS) {
      if (actual.get(name) !== type) {
        throw new MigrationFixtureError('MIGRATION_PREPARE_VALIDATION',
          `The adopted candidate does not hold the run schema object ${name}. The artifacts are retained for examination.`);
      }
    }
  }

  async function prepare() {
    const loaded = loadJournalState();
    if (loaded.state !== 'legacy') {
      throw new MigrationFixtureError('MIGRATION_ALREADY_PREPARED',
        `The fixture is already in state "${loaded.state}"; prepare is one-shot and never replaces, resumes or restores a previous migration. Inspect the journal and artifacts instead.`);
    }

    const legacyDb = join(legacyDir, MIGRATION_DB_NAME);
    const candidateDb = join(candidateDir, MIGRATION_DB_NAME);
    const retainedDb = join(absolute, MIGRATION_RETAINED_DIR, MIGRATION_DB_NAME);

    const legacyStat = requirePlainFile(legacyDb, 'legacy mailbox database');
    guardComponents(legacyDb, 'legacy mailbox database');
    requireQuiesced(legacyDir, 'legacy mailbox directory');
    requireEmptyDirectory(candidateDir, 'candidate mailbox directory');
    requireEmptyDirectory(snapshotsDir, 'offline snapshot directory');

    // One read-only connection reads the complete typed fingerprint of the
    // quiesced source and then performs both SQLite online backups.
    let sourceFingerprint;
    let source = null;
    try {
      source = openDatabase(legacyDb, 'legacy mailbox database', { readOnly: true });
      const version = readSchemaVersion(source, legacyDb, 'legacy mailbox database');
      if (version !== 1) {
        throw new MigrationFixtureError('MIGRATION_SCHEMA',
          `The legacy mailbox must be exact schema version 1 before prepare; found ${version}. Nothing was migrated.`);
      }
      sourceFingerprint = fingerprintMailbox(source);
    } catch (error) {
      if (error instanceof MigrationFixtureError) throw error;
      throw new MigrationFixtureError('MIGRATION_PREPARE_VALIDATION',
        `The legacy mailbox failed complete typed fingerprint validation: ${error?.message ?? error}. Nothing was migrated.`, { cause: error });
    }
    try {
      // First the retained v1 backup, then the distinct candidate copy.
      mkdirSync(dirname(retainedDb), { recursive: true });
      await backup(source, retainedDb);
      validateCopy(retainedDb, 'retained v1 backup', sourceFingerprint);
      await backup(source, candidateDb);
      validateCopy(candidateDb, 'candidate v1 copy', sourceFingerprint);
    } finally {
      try { source.close(); } catch { /* the failure above is the original one */ }
    }

    // Atomic adoption on its own handle, then an independent fresh-handle check.
    {
      const db = openDatabase(candidateDb, 'candidate mailbox database');
      try {
        adoptMailboxV1(db);
      } finally {
        db.close();
      }
    }
    let adoptedFingerprint;
    let modeEpoch;
    {
      const db = openDatabase(candidateDb, 'adopted candidate mailbox');
      try {
        const version = readSchemaVersion(db, candidateDb, 'adopted candidate mailbox');
        if (version !== 2) {
          throw new MigrationFixtureError('MIGRATION_PREPARE_VALIDATION',
            `The adopted candidate must be schema version 2; found ${version}. The artifacts are retained for examination.`);
        }
        try {
          adoptedFingerprint = fingerprintMailbox(db);
          assertMailboxPreserved(sourceFingerprint, adoptedFingerprint);
          requireRunObjects(db);
        } catch (error) {
          if (error instanceof MigrationFixtureError) throw error;
          throw new MigrationFixtureError('MIGRATION_PREPARE_VALIDATION',
            `The adopted candidate failed preservation verification: ${error?.message ?? error}. The artifacts are retained for examination.`, { cause: error });
        }
        const mode = makeRunMode(db).read();
        if (mode.mode !== 'paused') {
          throw new MigrationFixtureError('MIGRATION_PREPARE_VALIDATION',
            `The adopted candidate must hold exactly one paused run-mode policy row; found "${mode.mode}". The artifacts are retained for examination.`);
        }
        modeEpoch = mode.epoch;
      } finally {
        db.close();
      }
    }

    appendJournalRecord(journalPath, {
      type: 'prepared',
      fixtureId,
      at: Date.now(),
      schemaFrom: 1,
      schemaTo: 2,
      mode: 'paused',
      modeEpoch,
      legacyFingerprint: sourceFingerprint.sha256,
      adoptedFingerprint: adoptedFingerprint.sha256,
      original: { digest: digestFile(legacyDb), identity: identityOf(legacyStat) },
      retained: { digest: digestFile(retainedDb), identity: identityOf(requirePlainFile(retainedDb, 'retained v1 backup')) },
      candidate: { digest: digestFile(candidateDb), identity: identityOf(requirePlainFile(candidateDb, 'prepared candidate')) },
    }, { create: true });

    return Object.freeze({ from: 1, to: 2, mode: 'paused', modeEpoch, retainedBackup: retainedDb });
  }

  function armCutover() {
    const loaded = loadJournalState();
    if (loaded.state === 'legacy') {
      throw new MigrationFixtureError('MIGRATION_NOT_PREPARED',
        'Nothing has been prepared; a cutover intent requires a completed prepare.');
    }
    if (loaded.state === 'forward-only') {
      throw new MigrationFixtureError('MIGRATION_ALREADY_ARMED',
        'A flushed cutover intent already exists; recovery is forward-only. Never re-arm, restore or re-adopt.');
    }
    const prepared = loaded.prepared;

    // The pre-cutover record is rechecked in full immediately before the
    // intent, so a post-prepare write to the source cannot silently go
    // missing. The original source is verified by file identity and its
    // complete typed fingerprint read through any WAL: the fixture's own
    // read-only verification passes legitimately leave empty -wal/-shm
    // sidecars behind (a read-only close cannot checkpoint or unlink them),
    // and a stopped writer's checkpoint boundary is not logical drift. What
    // is rejected is any committed logical change, including one that still
    // lives only in the WAL. Byte digests are not used for the source
    // because a checkpoint can rewrite the main file without losing data.
    const legacyDb = join(legacyDir, MIGRATION_DB_NAME);
    const retainedDb = join(absolute, MIGRATION_RETAINED_DIR, MIGRATION_DB_NAME);
    guardComponents(legacyDb, 'legacy mailbox database');
    guardComponents(retainedDb, 'retained v1 backup');
    requirePlainSidecars(dirname(retainedDb), 'retained v1 backup directory');
    const legacyStat = requirePlainFile(legacyDb, 'legacy mailbox database');
    requirePlainSidecars(legacyDir, 'legacy mailbox directory');
    requireSameIdentity(identityOf(legacyStat), prepared.original.identity, 'The original legacy mailbox');
    {
      const db = openDatabase(legacyDb, 'legacy mailbox database', { readOnly: true });
      try {
        const version = readSchemaVersion(db, legacyDb, 'legacy mailbox database');
        if (version !== 1) {
          throw new MigrationFixtureError('MIGRATION_DRIFT',
            `The original legacy mailbox must remain schema version 1 before the cutover intent; found ${version}. The artifacts are retained for examination.`);
        }
        try {
          if (fingerprintMailbox(db).sha256 !== prepared.legacyFingerprint) {
            throw new MigrationFixtureError('MIGRATION_DRIFT',
              'The original legacy mailbox changed after prepare; the pre-cutover record would be incomplete. The artifacts are retained for examination.');
          }
        } catch (error) {
          if (error instanceof MigrationFixtureError) throw error;
          throw new MigrationFixtureError('MIGRATION_DRIFT',
            `The original legacy mailbox failed its complete typed fingerprint recheck: ${error?.message ?? error}. The artifacts are retained for examination.`, { cause: error });
        }
      } finally {
        db.close();
      }
    }

    // The retained backup is this fixture's own artifact: file identity,
    // exact bytes and the complete typed fingerprint must all still match.
    const retainedStat = requirePlainFile(retainedDb, 'retained v1 backup');
    requireSameIdentity(identityOf(retainedStat), prepared.retained.identity, 'The retained v1 backup');
    if (digestFile(retainedDb) !== prepared.retained.digest) {
      throw new MigrationFixtureError('MIGRATION_DRIFT',
        'The retained v1 backup changed after prepare; the pre-cutover record would be incomplete. The artifacts are retained for examination.');
    }
    {
      const db = openDatabase(retainedDb, 'retained v1 backup', { readOnly: true });
      try {
        const version = readSchemaVersion(db, retainedDb, 'retained v1 backup');
        if (version !== 1) {
          throw new MigrationFixtureError('MIGRATION_DRIFT',
            `The retained v1 backup must remain schema version 1; found ${version}. The artifacts are retained for examination.`);
        }
        try {
          if (fingerprintMailbox(db).sha256 !== prepared.legacyFingerprint) {
            throw new MigrationFixtureError('MIGRATION_DRIFT',
              'The retained v1 backup no longer matches the prepared complete typed fingerprint. The artifacts are retained for examination.');
          }
        } catch (error) {
          if (error instanceof MigrationFixtureError) throw error;
          throw new MigrationFixtureError('MIGRATION_DRIFT',
            `The retained v1 backup failed its integrity recheck: ${error?.message ?? error}. The artifacts are retained for examination.`, { cause: error });
        }
      } finally {
        db.close();
      }
    }

    const candidateDb = join(candidateDir, MIGRATION_DB_NAME);
    const stat = requirePlainFile(candidateDb, 'current mailbox database');
    guardComponents(candidateDb, 'current mailbox database');
    requireQuiesced(candidateDir, 'current mailbox directory');
    requireSameIdentity(identityOf(stat), prepared.candidate.identity, 'The prepared candidate');
    if (digestFile(candidateDb) !== prepared.candidate.digest) {
      throw new MigrationFixtureError('MIGRATION_DRIFT',
        'The prepared candidate changed after prepare; pre-cutover work is not allowed. The artifacts are retained for examination.');
    }
    {
      const db = openDatabase(candidateDb, 'current mailbox database');
      try {
        const version = readSchemaVersion(db, candidateDb, 'current mailbox database');
        if (version !== 2) {
          throw new MigrationFixtureError('MIGRATION_DRIFT',
            `The current mailbox must be schema version 2 before the cutover intent; found ${version}. The artifacts are retained for examination.`);
        }
        const fingerprint = fingerprintMailbox(db);
        if (fingerprint.sha256 !== prepared.adoptedFingerprint) {
          throw new MigrationFixtureError('MIGRATION_DRIFT',
            'The current mailbox no longer matches the prepared complete typed fingerprint. The artifacts are retained for examination.');
        }
        const mode = makeRunMode(db).read();
        if (mode.mode !== 'paused' || mode.epoch !== prepared.modeEpoch) {
          throw new MigrationFixtureError('MIGRATION_DRIFT',
            'The cutover requires the exact paused run-mode policy recorded at prepare. The artifacts are retained for examination.');
        }
      } finally {
        db.close();
      }
    }
    // An exclusive, flushed seal is independently retained before appending
    // the intent. A shortened journal must not make schema 1 authoritative.
    const intent = {
      type: 'cutover-intent',
      fixtureId,
      at: Date.now(),
      current: { digest: prepared.candidate.digest, identity: prepared.candidate.identity },
    };
    appendJournalRecord(sealPath, intent, { create: true });
    appendJournalRecord(journalPath, intent, { create: false });
    return Object.freeze({
      state: 'forward-only',
      current: Object.freeze({ directory: candidateDir, schemaVersion: 2 }),
    });
  }

  function selectLegacy(prepared, forStart, allowEmptyLegacy) {
    const legacyDb = join(legacyDir, MIGRATION_DB_NAME);
    if (forStart && allowEmptyLegacy && !prepared && !lstatSync(legacyDb, { throwIfNoEntry: false })) {
      requireEmptyDirectory(legacyDir, 'uninitialized legacy mailbox directory');
      return Object.freeze({ directory: legacyDir, schemaVersion: 1, identity: null });
    }
    const stat = requirePlainFile(legacyDb, 'legacy mailbox database');
    guardComponents(legacyDb, 'legacy mailbox database');
    requirePlainSidecars(legacyDir, 'legacy mailbox directory');
    const identity = identityOf(stat);
    if (prepared) requireSameIdentity(identity, prepared.original.identity, 'The original legacy mailbox');
    const db = openDatabase(legacyDb, 'legacy mailbox database', { readOnly: true });
    try {
      const version = readSchemaVersion(db, legacyDb, 'legacy mailbox database');
      if (version !== 1) {
        throw new MigrationFixtureError('MIGRATION_SCHEMA',
          `The legacy mailbox must be exact schema version 1; found ${version}.`);
      }
    } finally {
      db.close();
    }
    requireSameIdentity(identityOf(requirePlainFile(legacyDb, 'legacy mailbox database')), identity, 'The legacy mailbox');
    return Object.freeze({ directory: legacyDir, schemaVersion: 1, ...(forStart && { identity }) });
  }

  function selectCurrent(prepared, forStart) {
    const candidateDb = join(candidateDir, MIGRATION_DB_NAME);
    const stat = requirePlainFile(candidateDb, 'current mailbox database');
    guardComponents(candidateDb, 'current mailbox database');
    requirePlainSidecars(candidateDir, 'current mailbox directory');
    // Exact recorded identity only: legitimate new work may have changed the
    // bytes, so no pre-cutover fingerprint or digest is required here.
    requireSameIdentity(identityOf(stat), prepared.candidate.identity, 'The current mailbox');
    let modeEpoch;
    const db = openDatabase(candidateDb, 'current mailbox database', { readOnly: true });
    try {
      const version = readSchemaVersion(db, candidateDb, 'current mailbox database');
      if (version !== 2) {
        throw new MigrationFixtureError('MIGRATION_DRIFT',
          `The current mailbox must remain schema version 2; found ${version}. The file is retained for examination.`);
      }
      const integrity = db.prepare('PRAGMA main.integrity_check').all();
      if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') {
        throw new MigrationFixtureError('MIGRATION_DRIFT',
          'The current mailbox failed SQLite integrity_check; the file is retained for examination.');
      }
      if (forStart) {
        const mode = makeRunMode(db).read();
        if (mode.mode !== 'paused') throw new MigrationFixtureError('MIGRATION_NOT_PAUSED', 'Pause new run work on the current mailbox before launching the private service.');
        modeEpoch = mode.epoch;
      }
    } finally {
      db.close();
    }
    requireSameIdentity(identityOf(requirePlainFile(candidateDb, 'current mailbox database')), prepared.candidate.identity, 'The current mailbox');
    return Object.freeze({ directory: candidateDir, schemaVersion: 2, ...(forStart && { identity: prepared.candidate.identity, modeEpoch }) });
  }

  function select(target, { forStart = false, allowEmptyLegacy = false } = {}) {
    if (target !== 'legacy' && target !== 'current') {
      throw new TypeError('select accepts only the fixed target strings "legacy" or "current"; arbitrary paths are not a migration target.');
    }
    const loaded = loadJournalState();
    if (target === 'legacy') {
      if (loaded.state === 'forward-only') {
        throw new MigrationFixtureError('MIGRATION_FORWARD_ONLY',
          'A flushed cutover intent exists; the legacy mailbox is refused and is never restored, replaced or re-opened as authoritative. Recovery stays forward-only on the current schema-2 mailbox.');
      }
      return selectLegacy(loaded.prepared, forStart, allowEmptyLegacy);
    }
    if (loaded.state !== 'forward-only') {
      throw new MigrationFixtureError('MIGRATION_NOT_AUTHORIZED',
        'The current schema-2 mailbox is not authorized until prepare has completed and a flushed cutover intent has been recorded.');
    }
    return selectCurrent(loaded.prepared, forStart);
  }

  function pauseCurrent() {
    const loaded = loadJournalState();
    if (loaded.state !== 'forward-only') {
      throw new MigrationFixtureError('MIGRATION_NOT_AUTHORIZED',
        'pauseCurrent may pause only the current schema-2 mailbox, and only after a flushed cutover intent.');
    }
    const prepared = loaded.prepared;
    const candidateDb = join(candidateDir, MIGRATION_DB_NAME);
    const before = requirePlainFile(candidateDb, 'current mailbox database');
    guardComponents(candidateDb, 'current mailbox database');
    requirePlainSidecars(candidateDir, 'current mailbox directory');
    requireSameIdentity(identityOf(before), prepared.candidate.identity, 'The current mailbox');
    let epoch;
    {
      const db = openDatabase(candidateDb, 'current mailbox database');
      try {
        const version = readSchemaVersion(db, candidateDb, 'current mailbox database');
        if (version !== 2) {
          throw new MigrationFixtureError('MIGRATION_DRIFT',
            `The current mailbox must remain schema version 2; found ${version}. The file is retained for examination.`);
        }
        // The real run-mode owner API; idempotent for an already-paused mailbox.
        const paused = makeRunMode(db).set('paused');
        epoch = paused.epoch;
      } finally {
        db.close();
      }
    }
    const after = requirePlainFile(candidateDb, 'current mailbox database');
    requireSameIdentity(identityOf(after), prepared.candidate.identity, 'The current mailbox');
    return Object.freeze({ mode: 'paused', epoch });
  }

  return Object.freeze({
    legacyDir,
    candidateDir,
    inspect,
    prepare,
    armCutover,
    select,
    pauseCurrent,
  });
}

// Session Crew 0.4 activation installer engine (source-only, deepwork crew-04).
//
// Frozen contract (docs in .slim/deepwork/crew-04-activation.md):
//   createActivationInstaller({ home, packageDirectory, expectedManifestSha256,
//                                assertOffline, onBoundary? })
//     -> { preflight(), apply({approval}), recover({approval}), status() }
//
// `home` is injected only by a trusted fixture or by the Windows CLI fixing
// os.homedir(); `packageDirectory` is an absolute trusted artifact whose
// manifest SHA-256 the caller pins together with its qualification proof.
// The known installation is the exact 0.3.1 release (whole-tree manifest
// 78d1fe6b47981ed07659cc748fab229dd86cbc9f5ec3b162b63444ff4e31bc66) and a
// complete inventory. All canonical paths are derived inside `home` only:
//   .config/opencode/plugins/opencode-session-link            live plugin code
//   .local/share/opencode/session-link/mailbox.db             schema-1 mailbox
//   .config/opencode/.session-crew-activation                  durable work area
//
// The engine never starts or stops processes, never auto-resumes run work and
// never touches user config, skills or the native OpenCode database. The
// trusted `assertOffline()` predicate is re-invoked before every cutover step
// and inside the long async sequence (backup). Writers are serialized by a
// lock file whose PID liveness may release only a provably stale holder;
// stale and busy are distinguished, and uncertain scope always stops.
//
// Boundaries (frozen names, red before / green after each durable step):
//   intent, baseline-retired, code-installed, mailbox-committed,
//   permit-published.
//
// Two boot paths: before the permit every 0.4 start is refused by the runtime;
// after the permit this engine's recovery keeps the exact same schema-2
// mailbox by file identity and verified compatible code, may pause run mode,
// never restores the retained backup and never re-adopts. Forward recovery is
// decided by inventory and file identity, never by guessing.
//
// Importing this module has no effect. It is not wired into plugin setup and
// registers no agent tool. `assertOffline` and `onBoundary` are injected
// functions used by the trusted operator entrypoint and by tests only; no
// user-provided environment variable is read for authorization.
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, copyFileSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { ManagerControlError } from '../src/messaging/manager-controls.js';
import { assertActivationCatalog } from '../src/messaging/activation-schema.js';
import { ACTIVATION_PERMIT_NAME, readActivationPermit } from '../src/messaging/activation-permit.js';
import { makeRunMode } from '../src/messaging/run-mode.js';
import { adoptMailboxV1 } from './session-crew-mailbox-adoption.mjs';
import { assertMailboxPreserved, fingerprintMailbox } from './session-crew-mailbox-fingerprint.mjs';

// ------------------------------------------------------------------ constants

export const ACTIVATION_BOUNDARIES = Object.freeze([
  'intent', 'baseline-retired', 'code-installed', 'mailbox-committed', 'permit-published',
]);

// The exact 0.3.1 live baseline established from the qualification docs
// (docs/session-crew-mailbox-migration.md, crew-04-migration). Immutable.
export const BASELINE_V1 = Object.freeze({
  manifestSha256: '78d1fe6b47981ed07659cc748fab229dd86cbc9f5ec3b162b63444ff4e31bc66',
  version: '0.3.1',
  schemaVersion: 1,
  mailboxSchemaVersion: 1,
  profile: 'release',
});

// The opt-in activation package shape (builder flag {activation:true}).
const ACTIVATION_PACKAGE = Object.freeze({
  version: '0.4.0',
  schemaVersion: 1,
  mailboxSchemaVersion: 2,
  profile: 'activation-release',
});
// These non-executable backups were retained by earlier Session Crew fixes.
// They are not members of the release and never enter the new plugin tree.
const ARCHIVAL_BASELINE_FILES = new Set([
  'dist/index.js.bak-pre-audit-20261118',
  'dist/index.js.bak-pre-round2-20261118',
]);

const ACTIVATION_PLUGIN_ID = 'opencode-session-link';
const MANIFEST_NAME = 'session-crew-manifest.json';
const GUI_ENTRY = 'gui-experimental.cjs';
const JOURNAL_NAME = 'journal.jsonl';
const INTENT_NAME = 'intent.json';
const LOCK_NAME = 'installer.lock';
const BACKUP_NAME = 'mailbox-v1-backup.db';
// The plain permit file the activation runtime validates next to the canonical
// default mailbox. Published only after the committed, validated schema-2
// mailbox, with exclusive atomic publication, and never overwritten.
export { ACTIVATION_PERMIT_NAME };

const DB_SIDECARS = Object.freeze(['-wal', '-shm', '-journal']);
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX64 = /^[a-f0-9]{64}$/;
const DECIMAL_ID = /^(?:0|[1-9]\d{0,19})$/;

const INTENT_KEYS = Object.freeze([
  'baselineExtras', 'baselineManifestSha256', 'createdAt', 'mailboxIdentity', 'mailboxPath', 'original',
  'packageDirectory', 'packageSha256', 'planId', 'pluginDirectory', 'schemaFrom', 'schemaTo',
  'type', 'version',
]);
const BOUNDARY_RECORD_KEYS = Object.freeze(['at', 'boundary', 'evidence', 'planId', 'status', 'type']);
const LOCK_KEYS = Object.freeze(['at', 'pid']);
const STABLE_PLAN_KEYS = Object.freeze([
  'baselineManifestSha256', 'mailboxIdentity', 'packageDirectory', 'packageSha256',
  'pluginDirectory', 'schemaFrom', 'schemaTo', 'version',
]);

const WORK_FILES = new Set([JOURNAL_NAME, INTENT_NAME, LOCK_NAME, BACKUP_NAME,
  ...DB_SIDECARS.map(suffix => BACKUP_NAME + suffix)]);
const STAGE_PREFIX = 'staged-';
const RETAINED_PREFIX = 'retained-';

// -------------------------------------------------------------------- errors

export class ActivationEngineError extends ManagerControlError {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'ActivationEngineError';
    this.code = code;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

// ------------------------------------------------------------------- helpers

const sha = value => createHash('sha256').update(value).digest('hex');
const fileDigest = file => sha(readFileSync(file));
const key = value => resolve(value).toLowerCase();

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value, keys, label) {
  if (!isPlainObject(value)) {
    throw new ActivationEngineError('ACTIVATION_WITNESS_MALFORMED', `${label} is not a JSON object.`);
  }
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((k, i) => k !== expected[i])) {
    throw new ActivationEngineError('ACTIVATION_WITNESS_MALFORMED',
      `${label} has unexpected field(s): ${actual.join(', ') || '(none)'}. The artifacts are retained for examination.`);
  }
  return true;
}

// Every component of the absolute path, from the filesystem root down, must
// be a real directory: filesystem protections against accidental aliases,
// not a sandbox.
function guardComponents(target, label) {
  const absolute = resolve(target);
  if (!isAbsolute(absolute)) {
    throw new ActivationEngineError('ACTIVATION_PATH', `${label} must be an absolute path: ${target}`);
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
      throw new ActivationEngineError('ACTIVATION_PATH_MISSING',
        `${label} has a path component that is not present on disk: ${component}`, { cause: error });
    }
    if (info.isSymbolicLink()) {
      throw new ActivationEngineError('ACTIVATION_NOT_PLAIN',
        `${label} has a symbolic-link path component; only plain nonlinked directories are supported: ${component}`);
    }
  }
  return absolute;
}

function requirePlainDirectory(directory, label) {
  let link, info;
  try {
    link = lstatSync(directory);
    info = realpathSync(directory);
  } catch (error) {
    throw new ActivationEngineError('ACTIVATION_FILE_MISSING', `${label} is missing: ${directory}`, { cause: error });
  }
  if (link.isSymbolicLink() || !lstatSync(info).isDirectory()) {
    throw new ActivationEngineError('ACTIVATION_NOT_PLAIN',
      `${label} must be one plain, nonlinked directory: ${directory}`);
  }
  return info;
}

// One plain file: no symlink, no hardlink alias, exact 64-bit identity.
function requirePlainFile(file, label) {
  let info;
  try {
    // NTFS file IDs already exceed 2^53 on the qualification host. Do not
    // obtain the identity from Number-valued stats and stringify it later.
    info = lstatSync(file, { bigint: true });
  } catch (error) {
    throw new ActivationEngineError('ACTIVATION_FILE_MISSING', `${label} is missing: ${file}`, { cause: error });
  }
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1n) {
    throw new ActivationEngineError('ACTIVATION_NOT_PLAIN',
      `${label} must be one plain, nonlinked file (no symlink or hardlink alias): ${file}`);
  }
  return info;
}

function identityOf(info, label) {
  if (typeof info.dev !== 'bigint' || typeof info.ino !== 'bigint' || info.dev < 0n || info.ino <= 0n) {
    throw new ActivationEngineError('ACTIVATION_IDENTITY_UNAVAILABLE',
      `${label}: exact 64-bit file identity could not be read; no activation step was authorized.`);
  }
  return { dev: String(info.dev), ino: String(info.ino) };
}

function requireSameIdentity(actual, expected, label) {
  if (actual.dev !== expected.dev || actual.ino !== expected.ino) {
    throw new ActivationEngineError('ACTIVATION_MAILBOX_REPLACED',
      `${label} no longer has the recorded exact file identity; it was replaced by a different file. ` +
      'The replacement is retained for examination and nothing is authorized.');
  }
}

function requirePlainSidecars(baseFile, label) {
  for (const suffix of DB_SIDECARS) {
    const file = baseFile + suffix;
    if (lstatSync(file, { throwIfNoEntry: false })) requirePlainFile(file, `${label}${suffix} sidecar`);
  }
}

function openDatabase(file, label, { readOnly = false } = {}) {
  try {
    return readOnly ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(file);
  } catch (error) {
    throw new ActivationEngineError('ACTIVATION_DB_OPEN', `${label} could not be opened as a SQLite database: ${file}`, { cause: error });
  }
}

function readSchemaVersion(db) {
  try {
    const version = Number(db.prepare('PRAGMA main.user_version').get()?.user_version);
    return Number.isInteger(version) ? version : Number.NaN;
  } catch (error) {
    throw new ActivationEngineError('ACTIVATION_DB_READ', 'The mailbox schema version could not be read.', { cause: error });
  }
}

// The shared activation catalog: version alone is not evidence that a
// trigger, constraint or unique key is still present, so a malformed catalog
// is refused before any cutover is authorized or the runtime is permitted.
function requireCatalog(db, version) {
  try {
    assertActivationCatalog(db, version);
    if (db.prepare('PRAGMA main.journal_mode').get().journal_mode !== 'wal') {
      throw new Error('the canonical mailbox must already be in WAL mode.');
    }
  } catch (error) {
    throw new ActivationEngineError('ACTIVATION_CATALOG',
      `The ${version === 1 ? 'schema-1 baseline' : 'schema-2 adopted'} mailbox is not the supported activation layout: ${error?.message ?? error}`,
      { cause: error });
  }
}

// ------------------------------------------------------------------ journal

// Append-only, flushed. The first record creates the journal exclusively; a
// record is only observable after its bytes reached the disk.
function appendJournalRecord(journalPath, record, { create }) {
  const line = `${JSON.stringify(record)}\n`;
  let fd;
  try {
    fd = openSync(journalPath, create ? 'ax' : 'a');
  } catch (error) {
    throw new ActivationEngineError('ACTIVATION_JOURNAL_CONFLICT',
      `The activation journal could not be ${create ? 'created' : 'appended to'}: ${journalPath}`, { cause: error });
  }
  try {
    if (writeSync(fd, line) !== Buffer.byteLength(line)) throw new Error('Incomplete durable record write.');
    fsyncSync(fd);
  } catch (error) {
    throw new ActivationEngineError('ACTIVATION_JOURNAL_WRITE',
      `The activation journal could not be flushed durably: ${journalPath}`, { cause: error });
  } finally {
    try { closeSync(fd); } catch { /* the flush itself already succeeded or failed */ }
  }
}

function loadJournalRecords(journalPath) {
  if (!lstatSync(journalPath, { throwIfNoEntry: false })) return [];
  let text;
  try {
    text = readFileSync(journalPath, 'utf8');
  } catch (error) {
    throw new ActivationEngineError('ACTIVATION_JOURNAL_DAMAGED',
      'The activation journal could not be read; the artifacts are retained for examination.', { cause: error });
  }
  const records = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    if (!lines[index]) {
      if (index === lines.length - 1) break; // trailing newline only
      throw new ActivationEngineError('ACTIVATION_JOURNAL_DAMAGED', 'The activation journal holds a torn record.');
    }
    let record;
    try { record = JSON.parse(lines[index]); } catch (error) {
      throw new ActivationEngineError('ACTIVATION_JOURNAL_DAMAGED', 'The activation journal holds a malformed record.', { cause: error });
    }
    exactKeys(record, BOUNDARY_RECORD_KEYS, `journal record ${records.length + 1}`);
    if (record.type !== 'boundary' || !ACTIVATION_BOUNDARIES.includes(record.boundary) ||
      !['red', 'green'].includes(record.status) || !UUID_V4.test(record.planId) ||
      !Number.isSafeInteger(record.at) || record.at <= 0 || !isPlainObject(record.evidence ?? {})) {
      throw new ActivationEngineError('ACTIVATION_JOURNAL_DAMAGED',
        `The activation journal record ${records.length + 1} does not describe a valid boundary step.`);
    }
    records.push(record);
  }
  return records;
}

// ------------------------------------------------------- package verification

// The whole tree must match its pinned manifest: the marker digest, every
// listed entry byte-for-byte with no path escape, and no unlisted file or
// stowaway directory anywhere under the package root.
function verifyPackageTree(directory, expected, label) {
  const markerFile = join(directory, MANIFEST_NAME);
  requirePlainFile(markerFile, `${label} manifest marker`);
  if (key(realpathSync(markerFile)) !== key(markerFile)) {
    throw new ActivationEngineError('ACTIVATION_PACKAGE_MARKER', `The ${label} marker must not be reached through a link.`);
  }
  if (!HEX64.test(expected.manifestSha256)) {
    throw new ActivationEngineError('ACTIVATION_PACKAGE_MANIFEST', 'The expected manifest digest is not a sha-256 hex digest.');
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(markerFile, 'utf8'));
  } catch (error) {
    throw new ActivationEngineError('ACTIVATION_PACKAGE_MANIFEST', `The ${label} manifest is malformed.`, { cause: error });
  }
  if (!isPlainObject(manifest) || !Array.isArray(manifest.files) || !manifest.files.length) {
    throw new ActivationEngineError('ACTIVATION_PACKAGE_MANIFEST', `The ${label} manifest is malformed.`);
  }
  if (manifest.pluginID !== ACTIVATION_PLUGIN_ID || manifest.version !== expected.version ||
    manifest.schemaVersion !== expected.schemaVersion || manifest.mailboxSchemaVersion !== expected.mailboxSchemaVersion ||
    manifest.profile !== expected.profile) {
    throw new ActivationEngineError('ACTIVATION_PACKAGE_FIELDS',
      `The ${label} manifest fields do not match the pinned release (version ${expected.version}, profile ${expected.profile},` +
      ` schema ${expected.schemaVersion}, mailbox schema ${expected.mailboxSchemaVersion}).`);
  }
  if (fileDigest(markerFile) !== expected.manifestSha256) {
    throw new ActivationEngineError('ACTIVATION_PACKAGE_MARKER',
      `The ${label} manifest marker digest does not match the pinned digest.`);
  }
  const listed = new Set();
  for (const entry of manifest.files) {
    if (!isPlainObject(entry) || typeof entry.path !== 'string' || typeof entry.bytes !== 'number' ||
      typeof entry.sha256 !== 'string' || !HEX64.test(entry.sha256)) {
      throw new ActivationEngineError('ACTIVATION_PACKAGE_MANIFEST', `A ${label} manifest entry is malformed.`);
    }
    if (!/^(?:[a-zA-Z][\w-]*\/)*[\w.-]+$/.test(entry.path) || entry.path.split('/').includes('..')) {
      throw new ActivationEngineError('ACTIVATION_PACKAGE_MANIFEST', `A ${label} manifest entry escapes the package: ${entry.path}`);
    }
    if (listed.has(entry.path)) {
      throw new ActivationEngineError('ACTIVATION_PACKAGE_MANIFEST', `Duplicate ${label} manifest entry: ${entry.path}`);
    }
    listed.add(entry.path);
    const file = join(directory, entry.path);
    const stat = requirePlainFile(file, `${label} entry ${entry.path}`);
    if (key(realpathSync(file)) !== key(file)) {
      throw new ActivationEngineError('ACTIVATION_PACKAGE_MANIFEST', `A ${label} entry is reached through a link: ${entry.path}`);
    }
    if (Number(stat.size) !== entry.bytes || fileDigest(file) !== entry.sha256) {
      throw new ActivationEngineError('ACTIVATION_PACKAGE_ENTRY',
        `${label} bytes do not match the manifest: ${entry.path}`);
    }
  }
  const guiEntry = manifest.files.find(entry => entry.path === GUI_ENTRY);
  if (!guiEntry) {
    throw new ActivationEngineError('ACTIVATION_PACKAGE_FIELDS',
      `The ${label} must be a GUI-bearing release package; ${GUI_ENTRY} is missing.`);
  }
  const files = [], directories = [];
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    for (const entry of readdirSync(join(directory, rel), { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const stat = lstatSync(join(directory, childRel));
      if (stat.isSymbolicLink()) {
        throw new ActivationEngineError('ACTIVATION_PACKAGE_INVENTORY', `A ${label} object is a link: ${childRel}`);
      }
      if (stat.isDirectory()) {
        if (key(realpathSync(join(directory, childRel))) !== key(join(directory, childRel))) {
          throw new ActivationEngineError('ACTIVATION_PACKAGE_INVENTORY', `A ${label} directory is reached through a link: ${childRel}`);
        }
        directories.push(childRel);
        stack.push(childRel);
      } else {
        if (!stat.isFile() || stat.nlink !== 1) {
          throw new ActivationEngineError('ACTIVATION_PACKAGE_INVENTORY', `Unexpected ${label} object: ${childRel}`);
        }
        files.push(childRel);
      }
    }
  }
  const allowed = new Set([...listed, MANIFEST_NAME]);
  const archiveExtras = [];
  for (const file of files) {
    if (allowed.has(file)) continue;
    if (expected.manifestSha256 !== BASELINE_V1.manifestSha256 || !ARCHIVAL_BASELINE_FILES.has(file)) {
      throw new ActivationEngineError('ACTIVATION_PACKAGE_INVENTORY', `Unlisted ${label} file: ${file}`);
    }
    const absolute = join(directory, file);
    const stat = requirePlainFile(absolute, `${label} archival file`);
    archiveExtras.push({ path: file, bytes: Number(stat.size), sha256: fileDigest(absolute) });
  }
  for (const directoryRel of directories) {
    if (!files.some(file => file.startsWith(`${directoryRel}/`))) {
      throw new ActivationEngineError('ACTIVATION_PACKAGE_INVENTORY', `Unlisted ${label} directory: ${directoryRel}`);
    }
  }
  return Object.freeze({ version: manifest.version, profile: manifest.profile, manifestSha256: expected.manifestSha256,
    files: manifest.files.length, guiSha256: guiEntry.sha256,
    archiveExtras: archiveExtras.sort((a, b) => a.path.localeCompare(b.path)) });
}

// ---------------------------------------------------------------- lock file

function readLockRecord(lockPath) {
  let record;
  try {
    record = JSON.parse(readFileSync(lockPath, 'utf8'));
  } catch (error) {
    throw new ActivationEngineError('ACTIVATION_LOCK_UNREADABLE',
      'The installer lock could not be read; its holder cannot be identified. Stop and reconcile it by hand.', { cause: error });
  }
  exactKeys(record, LOCK_KEYS, 'installer lock');
  if (!Number.isSafeInteger(record.pid) || record.pid < 1 || !Number.isSafeInteger(record.at) || record.at <= 0) {
    throw new ActivationEngineError('ACTIVATION_LOCK_UNREADABLE', 'The installer lock is malformed; its holder cannot be identified.');
  }
  return record;
}

function writeLockRecord(lockPath) {
  const bytes = `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`;
  const fd = openSync(lockPath, 'wx');
  try {
    if (writeSync(fd, bytes) !== Buffer.byteLength(bytes)) throw new Error('Incomplete lock write.');
    fsyncSync(fd);
  } finally {
    try { closeSync(fd); } catch { /* the write already succeeded or failed */ }
  }
}

// Serialize writers mechanically. A pre-existing lock is only stolen when its
// recorded PID is provably gone (ESRCH); anything else is busy, and a lock
// that cannot be understood is never guessed at.
function acquireInstallerLock(workDir, label) {
  const lockPath = join(workDir, LOCK_NAME);
  try {
    writeLockRecord(lockPath);
    return { lockPath };
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      throw new ActivationEngineError('ACTIVATION_LOCK_FAILED', `${label} could not create its installer lock.`, { cause: error });
    }
  }
  const record = readLockRecord(lockPath);
  let alive = true;
  try {
    process.kill(record.pid, 0);
  } catch (error) {
    if (error?.code === 'ESRCH') alive = false;
    else {
      throw new ActivationEngineError('ACTIVATION_LOCK_BUSY',
        `The recorded installer (PID ${record.pid}) could not be proven stopped; no state was changed.`, { cause: error });
    }
  }
  if (alive) {
    throw new ActivationEngineError('ACTIVATION_LOCK_BUSY',
      `Another activation installer (PID ${record.pid}) appears to be running; no state was changed.`);
  }
  // ESRCH: the holder is provably gone. Re-read so a racing writer that
  // replaced the lock between the two reads is never stolen from.
  if (readLockRecord(lockPath).pid !== record.pid) {
    throw new ActivationEngineError('ACTIVATION_LOCK_BUSY', 'The installer lock changed while it was being examined.');
  }
  unlinkSync(lockPath);
  try {
    writeLockRecord(lockPath);
    return { lockPath };
  } catch (error) {
    throw new ActivationEngineError('ACTIVATION_LOCK_BUSY',
      'The stale installer lock was released but the lock could not be reacquired.', { cause: error });
  }
}

// ------------------------------------------------------------ permit document

function readPermitDocument(permitPath, packageSha256) {
  requirePlainFile(permitPath, 'activation permit');
  try {
    return readActivationPermit({ directory: dirname(permitPath), packageSha256 });
  } catch (error) {
    throw new ActivationEngineError('ACTIVATION_PERMIT_DAMAGED',
      'The activation permit is invalid or for a different package; the artifacts are retained for examination.', { cause: error });
  }
}

// -------------------------------------------------------------------- engine

/**
 * Create the frozen activation installer state API for one home profile.
 *
 * preflight() is synchronous and read-only; it establishes the supported
 * baseline (exact 0.3.1 plugin inventory, schema-1 canonical mailbox with no
 * unconfirmed deliveries or active blocking waits, exact activation package)
 * and returns the plan digest as `approval`. apply({approval}) runs the sealed
 * one-shot activation; recover({approval}) continues forward deterministically
 * from any interruption, by inventory and file identity. status() is read-only.
 */
export function createActivationInstaller(options) {
  if (!isPlainObject(options)) throw new TypeError('createActivationInstaller requires an options object.');
  const expectedKeys = new Set(['home', 'packageDirectory', 'expectedManifestSha256', 'assertOffline', 'onBoundary']);
  for (const name of Object.keys(options)) {
    if (!expectedKeys.has(name)) throw new TypeError(`createActivationInstaller accepts only ${[...expectedKeys].join(', ')}.`);
  }
  const { home, packageDirectory, expectedManifestSha256, assertOffline } = options;
  const onBoundary = options.onBoundary === undefined ? null : options.onBoundary;
  if (typeof home !== 'string' || !home.trim() || !isAbsolute(home)) {
    throw new TypeError('createActivationInstaller requires an absolute home path.');
  }
  if (typeof expectedManifestSha256 !== 'string' || !HEX64.test(expectedManifestSha256)) {
    throw new TypeError('createActivationInstaller requires a 64-hex expectedManifestSha256.');
  }
  if (typeof assertOffline !== 'function') {
    throw new TypeError('createActivationInstaller requires a trusted assertOffline() function.');
  }
  if (onBoundary !== null && typeof onBoundary !== 'function') {
    throw new TypeError('createActivationInstaller onBoundary must be a function.');
  }

  const homeAbsolute = guardComponents(home, 'activation home');
  requirePlainDirectory(homeAbsolute, 'activation home');
  if (typeof packageDirectory !== 'string' || !packageDirectory.trim() || !isAbsolute(packageDirectory)) {
    throw new TypeError('createActivationInstaller requires an absolute packageDirectory path.');
  }
  const packageRoot = guardComponents(packageDirectory, 'activation package');
  requirePlainDirectory(packageRoot, 'activation package directory');

  // Canonical paths, derived inside home only.
  const configRoot = join(homeAbsolute, '.config', 'opencode');
  const pluginsRoot = join(configRoot, 'plugins');
  const pluginDirectory = join(pluginsRoot, ACTIVATION_PLUGIN_ID);
  const mailboxDirectory = join(homeAbsolute, '.local', 'share', 'opencode', 'session-link');
  const mailboxPath = join(mailboxDirectory, 'mailbox.db');
  const permitPath = join(mailboxDirectory, ACTIVATION_PERMIT_NAME);
  const workDirectory = join(configRoot, '.session-crew-activation');
  const journalPath = join(workDirectory, JOURNAL_NAME);
  const intentPath = join(workDirectory, INTENT_NAME);
  const backupPath = join(workDirectory, BACKUP_NAME);
  // Staging and retained code trees live under the durable work directory
  // (never inside the plugin discovery root), on the same volume as the live
  // plugin code so the cutover rename stays atomic.
  const stageFor = planId => join(workDirectory, STAGE_PREFIX + planId);
  const retainedFor = planId => join(workDirectory, RETAINED_PREFIX + planId);

  // The trusted offline predicate. It throws when offline is not established.
  // Only the documented synchronous true (or an undefined confirmation) is
  // accepted: a returned Promise or any other truthy object is a pending, not
  // verified, quiescence and is refused. Called before every cutover step,
  // inside the long async sequence, and immediately before the permit write.
  const requireOffline = () => {
    const result = assertOffline();
    if (result !== true && result !== undefined) {
      throw new ActivationEngineError('ACTIVATION_NOT_OFFLINE',
        'The trusted offline predicate did not synchronously confirm the profile is offline; no state was changed.');
    }
  };

  const activationExpectation = Object.freeze({ ...ACTIVATION_PACKAGE, manifestSha256: expectedManifestSha256 });
  const baselineExpectation = Object.freeze({ ...BASELINE_V1 });

  const verifyActivationPackage = () => verifyPackageTree(packageRoot, activationExpectation, 'activation package');
  const verifyBaselinePlugin = () => verifyPackageTree(pluginDirectory, baselineExpectation, 'installed baseline package');

  // -------------------------------------------------------------- state reads

  function readSealedIntent() {
    if (!lstatSync(intentPath, { throwIfNoEntry: false })) return null;
    requirePlainFile(intentPath, 'sealed activation intent');
    let intent;
    try {
      intent = JSON.parse(readFileSync(intentPath, 'utf8'));
    } catch (error) {
      throw new ActivationEngineError('ACTIVATION_INTENT_DAMAGED',
        'The sealed activation intent could not be parsed; the artifacts are retained for examination.', { cause: error });
    }
    exactKeys(intent, INTENT_KEYS, 'sealed activation intent');
    if (intent.type !== 'activation-intent' || intent.version !== 1 || !UUID_V4.test(intent.planId) ||
      !Number.isSafeInteger(intent.createdAt) || intent.createdAt <= 0 ||
      !isAbsolute(intent.pluginDirectory) || !isAbsolute(intent.packageDirectory) || !isAbsolute(intent.mailboxPath) ||
      !HEX64.test(intent.packageSha256) || intent.packageSha256 !== expectedManifestSha256 ||
      !HEX64.test(intent.baselineManifestSha256) || intent.baselineManifestSha256 !== BASELINE_V1.manifestSha256 ||
      intent.schemaFrom !== 1 || intent.schemaTo !== 2) {
      throw new ActivationEngineError('ACTIVATION_INTENT_DAMAGED', 'The sealed activation intent is not the exact version-1 shape.');
    }
    if (!isPlainObject(intent.original) || !HEX64.test(intent.original.digest ?? '') ||
      !HEX64.test(intent.original.fingerprint ?? '') || !isPlainObject(intent.mailboxIdentity) ||
      typeof intent.mailboxIdentity.dev !== 'string' || !DECIMAL_ID.test(intent.mailboxIdentity.dev) ||
      typeof intent.mailboxIdentity.ino !== 'string' || !/^[1-9]\d{0,19}$/.test(intent.mailboxIdentity.ino)) {
      throw new ActivationEngineError('ACTIVATION_INTENT_DAMAGED',
        'The sealed activation intent does not hold exact identity and fingerprint proofs.');
    }
    if (!Array.isArray(intent.baselineExtras) || intent.baselineExtras.some(item => !isPlainObject(item) ||
      !ARCHIVAL_BASELINE_FILES.has(item.path) || !Number.isSafeInteger(item.bytes) || item.bytes < 0 ||
      typeof item.sha256 !== 'string' || !HEX64.test(item.sha256)) ||
      new Set(intent.baselineExtras.map(item => item.path)).size !== intent.baselineExtras.length) {
      throw new ActivationEngineError('ACTIVATION_INTENT_DAMAGED', 'The sealed archived baseline inventory is invalid.');
    }
    return intent;
  }

  function workDirEntries() {
    if (!lstatSync(workDirectory, { throwIfNoEntry: false })) return [];
    requirePlainDirectory(workDirectory, 'activation work directory');
    return readdirSync(workDirectory);
  }

  // Engine-owned code trees under the durable work directory, outside plugin
  // discovery. Any tree of a different plan, or any unexpected engine-prefixed
  // entry, is uncertain scope.
  function planSiblings(planId) {
    const found = { stage: null, retained: null, foreign: [] };
    if (!lstatSync(workDirectory, { throwIfNoEntry: false })) return found;
    for (const entry of readdirSync(workDirectory)) {
      if (entry === STAGE_PREFIX + planId) found.stage = entry;
      else if (entry === RETAINED_PREFIX + planId) found.retained = entry;
      else if (entry.startsWith(STAGE_PREFIX) || entry.startsWith(RETAINED_PREFIX)) found.foreign.push(entry);
    }
    return found;
  }

  function requireNoForeignSiblings(planId) {
    const siblings = planSiblings(planId ?? '');
    if (siblings.foreign.length) {
      throw new ActivationEngineError('ACTIVATION_CONFLICTING_ARTIFACTS',
        `The activation work directory holds code trees of another plan; retained for examination: ${siblings.foreign.join(', ')}`);
    }
    return siblings;
  }

  function peekPermit() {
    return { exists: Boolean(lstatSync(permitPath, { throwIfNoEntry: false })), path: permitPath };
  }

  // ------------------------------------------------------- mailbox inspection

  function inspectMailboxReadOnly() {
    const stat = requirePlainFile(mailboxPath, 'canonical mailbox database');
    const identity = identityOf(stat, 'canonical mailbox database');
    requirePlainSidecars(mailboxPath, 'canonical mailbox database');
    let db;
    try {
      db = openDatabase(mailboxPath, 'canonical mailbox database', { readOnly: true });
    } catch (error) {
      throw new ActivationEngineError('ACTIVATION_MAILBOX_UNREADABLE',
        'The canonical mailbox could not be opened read-only. Let SQLite settle the stopped writers and retry.', { cause: error });
    }
    try {
      const version = readSchemaVersion(db);
      const fingerprint = fingerprintMailbox(db);
      return { version, fingerprint, identity };
    } catch (error) {
      throw new ActivationEngineError('ACTIVATION_MAILBOX_VERIFY_FAILED',
        `The canonical mailbox failed its complete typed fingerprint validation: ${error?.message ?? error}`, { cause: error });
    } finally {
      try { db.close(); } catch { /* the failure above is the original one */ }
    }
  }

  // No unconfirmed deliveries and no active blocking waits. Deliveries cover
  // both tracked assignment outbox rows and any legacy mail currently held in
  // the 'delivering' state, including mail with no outbox row at all.
  function requireQuiescentWork(db) {
    let deliveries, delivering, waits;
    try {
      deliveries = Number(db.prepare(
        `SELECT COUNT(*) n FROM assignment_outbox WHERE status <> 'admitted' AND superseded_at IS NULL`,
      ).get()?.n);
      delivering = Number(db.prepare(`SELECT COUNT(*) n FROM mail WHERE status = 'delivering'`).get()?.n);
      waits = Number(db.prepare(`SELECT COUNT(*) n FROM waits WHERE expires_at > ?`).get(Date.now())?.n);
    } catch (error) {
      throw new ActivationEngineError('ACTIVATION_MAILBOX_VERIFY_FAILED',
        'The mailbox delivery and wait ledger could not be read.', { cause: error });
    }
    const unconfirmed = Math.max(0, deliveries) + Math.max(0, delivering);
    if (unconfirmed > 0 || waits > 0) {
      throw new ActivationEngineError('ACTIVATION_WORK_IN_FLIGHT',
        `The mailbox still holds ${unconfirmed} unconfirmed delivery(ies), including mail in the delivering state,` +
        ` and ${waits} active blocking wait(s); hand off or resolve them before the offline activation.`);
    }
    return { deliveries: unconfirmed, waits };
  }

  // The Windows service can exit without deleting WAL/SHM files. Do not
  // delete any sidecar: require SQLite to checkpoint the stopped source, then
  // prove the complete logical contents did not change. After the settle the
  // sidecars must be gone; the engine never unlinks them itself.
  function settleMailbox() {
    const stat = requirePlainFile(mailboxPath, 'canonical mailbox database');
    const identity = identityOf(stat, 'canonical mailbox database');
    requirePlainSidecars(mailboxPath, 'canonical mailbox database');
    let version, fingerprint;
    let db;
    try {
      db = openDatabase(mailboxPath, 'canonical mailbox database');
    } catch (error) {
      throw new ActivationEngineError('ACTIVATION_MAILBOX_UNREADABLE',
        'The canonical mailbox could not be opened for settlement.', { cause: error });
    }
    try {
      const before = fingerprintMailbox(db);
      const row = db.prepare('PRAGMA main.wal_checkpoint(TRUNCATE)').get();
      if (row?.busy !== 0) {
        throw new ActivationEngineError('ACTIVATION_NOT_QUIESCED',
          'SQLite could not checkpoint the stopped mailbox; leave it unchanged and stop.');
      }
      const after = fingerprintMailbox(db);
      if (after.version !== before.version || after.sha256 !== before.sha256) {
        throw new ActivationEngineError('ACTIVATION_CHECKPOINT_DRIFT',
          'Checkpointing the stopped mailbox changed its complete logical contents; leave it unchanged and stop.');
      }
      version = after.version;
      fingerprint = after;
    } catch (error) {
      if (error instanceof ActivationEngineError) throw error;
      throw new ActivationEngineError('ACTIVATION_MAILBOX_VERIFY_FAILED',
        `The stopped mailbox failed settlement: ${error?.message ?? error}`, { cause: error });
    } finally {
      try { db.close(); } catch { /* the failure above is the original one */ }
    }
    for (const suffix of DB_SIDECARS) {
      if (lstatSync(mailboxPath + suffix, { throwIfNoEntry: false })) {
        throw new ActivationEngineError('ACTIVATION_NOT_QUIESCED',
          `An unsettled mailbox sidecar remains (${suffix}); do not delete it or continue.`);
      }
    }
    return { version, fingerprint, identity };
  }

  // ------------------------------------------------------------------ intent

  function stablePlanOf(intent) {
    return {
      version: 1,
      pluginDirectory,
      packageDirectory: packageRoot,
      packageSha256: expectedManifestSha256,
      baselineManifestSha256: BASELINE_V1.manifestSha256,
      baselineExtras: intent.baselineExtras,
      schemaFrom: 1,
      schemaTo: 2,
      mailboxIdentity: { dev: intent.mailboxIdentity.dev, ino: intent.mailboxIdentity.ino },
      // The approval binds the exact baseline logical content: changed rows on
      // the same file identity cannot reuse an earlier approval. Recovery
      // compares against the fingerprint saved in the sealed intent.
      originalFingerprint: intent.original.fingerprint,
    };
  }

  const approvalOf = intent => sha(JSON.stringify(stablePlanOf(intent)));

  function buildIntentDocument(mailbox, baseline) {
    return {
      type: 'activation-intent',
      version: 1,
      planId: randomUUID(),
      createdAt: Date.now(),
      pluginDirectory,
      packageDirectory: packageRoot,
      packageSha256: expectedManifestSha256,
      baselineManifestSha256: BASELINE_V1.manifestSha256,
      baselineExtras: baseline.archiveExtras,
      schemaFrom: 1,
      schemaTo: 2,
      mailboxPath,
      mailboxIdentity: { dev: mailbox.identity.dev, ino: mailbox.identity.ino },
      original: { digest: fileDigest(mailboxPath), fingerprint: mailbox.fingerprint.sha256 },
    };
  }

  // One-flushed sealed intent: a single exclusive write, flushed once, then
  // read back and verified before anything else happens.
  function sealIntent(intent) {
    const bytes = `${JSON.stringify(intent)}\n`;
    let fd;
    try {
      fd = openSync(intentPath, 'wx');
    } catch (error) {
      throw new ActivationEngineError('ACTIVATION_INTENT_EXISTS',
        'The activation intent already exists; a new plan was never sealed. Use recover with the recorded approval.', { cause: error });
    }
    try {
      if (writeSync(fd, bytes) !== Buffer.byteLength(bytes)) throw new Error('Incomplete durable intent write.');
      fsyncSync(fd);
    } catch (error) {
      throw new ActivationEngineError('ACTIVATION_INTENT_WRITE',
        'The activation intent could not be flushed durably.', { cause: error });
    } finally {
      try { closeSync(fd); } catch { /* the flush itself already succeeded or failed */ }
    }
    const sealed = readSealedIntent();
    if (JSON.stringify(sealed) !== JSON.stringify(intent)) {
      throw new ActivationEngineError('ACTIVATION_INTENT_WRITE',
        'The sealed activation intent did not read back identically; the artifacts are retained for examination.');
    }
  }

  // ---------------------------------------------------------------- boundary

  function boundary(boundaryName, status, planId, evidence) {
    const record = {
      type: 'boundary', boundary: boundaryName, status, planId,
      at: Date.now(), evidence: isPlainObject(evidence) ? evidence : null,
    };
    appendJournalRecord(journalPath, record, { create: !lstatSync(journalPath, { throwIfNoEntry: false }) });
    if (onBoundary) onBoundary(boundaryName, Object.freeze({ ...record }));
  }

  function boundaryStates(planId) {
    const states = {};
    for (const record of loadJournalRecords(journalPath)) {
      if (record.planId !== planId) {
        throw new ActivationEngineError('ACTIVATION_JOURNAL_DAMAGED',
          'The activation journal holds a record of another plan; the artifacts are retained for examination.');
      }
      states[record.boundary] = record.status;
    }
    return states;
  }

  // Best-effort directory flush. Windows cannot fsync a directory through the
  // Node file API; every file write is still individually flushed and verified
  // by full re-reads at every re-entry.
  function syncDirectoryBestEffort(directory) {
    try {
      const fd = openSync(directory, 'r');
      try { fsyncSync(fd); } finally { closeSync(fd); }
    } catch { /* file fsyncs plus verified re-reads carry the durability */ }
  }

  function removeGuardedTree(target, label) {
    const stack = [target];
    while (stack.length) {
      const current = stack.pop();
      const info = lstatSync(current, { throwIfNoEntry: false });
      if (!info) continue;
      if (info.isSymbolicLink()) {
        throw new ActivationEngineError('ACTIVATION_CONFLICTING_ARTIFACTS',
          `${label} holds a link; refusing to remove it: ${current}`);
      }
      if (info.isDirectory()) {
        for (const entry of readdirSync(current, { withFileTypes: true })) stack.push(join(current, entry.name));
      } else if (!info.isFile()) {
        throw new ActivationEngineError('ACTIVATION_CONFLICTING_ARTIFACTS', `${label} holds a non-plain object: ${current}`);
      }
    }
    rmSync(target, { recursive: true });
  }

  // Copy the verified package tree into a fresh same-volume staging
  // directory under the durable work directory, outside plugin discovery.
  // Every copied file is flushed before the atomic rename.
  function stagePackage(planId) {
    const stage = stageFor(planId);
    if (lstatSync(stage, { throwIfNoEntry: false })) removeGuardedTree(stage, 'activation staging directory');
    mkdirSync(stage);
    const stack = [''];
    while (stack.length) {
      const rel = stack.pop();
      for (const entry of readdirSync(join(packageRoot, rel), { withFileTypes: true })) {
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        const info = lstatSync(join(packageRoot, childRel));
        if (info.isSymbolicLink() || info.isDirectory()) {
          if (info.isDirectory()) {
            mkdirSync(join(stage, childRel));
            stack.push(childRel);
            continue;
          }
          throw new ActivationEngineError('ACTIVATION_PACKAGE_INVENTORY', `The activation package holds a link: ${childRel}`);
        }
        const target = join(stage, childRel);
        copyFileSync(join(packageRoot, childRel), target);
        const fd = openSync(target, 'r+');
        try { fsyncSync(fd); } finally { closeSync(fd); }
      }
    }
    syncDirectoryBestEffort(stage);
    return stage;
  }

  // ------------------------------------------------------- forward boundaries

  // 1) Retire the exact 0.3.1 baseline to its retained tree under the durable
  //    work directory, outside plugin discovery. The retained tree is
  //    preserved forever and never restored.
  function ensureBaselineRetired(intent) {
    const verifyRetired = directory => {
      const baseline = verifyPackageTree(directory, baselineExpectation, 'retained baseline package');
      if (JSON.stringify(baseline.archiveExtras) !== JSON.stringify(intent.baselineExtras)) {
        throw new ActivationEngineError('ACTIVATION_BASELINE_DRIFT', 'The archived baseline files do not match the sealed plan; no recovery was assumed.');
      }
      return baseline;
    };
    const retained = retainedFor(intent.planId);
    requireNoForeignSiblings(intent.planId);
    const pluginPresent = lstatSync(pluginDirectory, { throwIfNoEntry: false });
    if (pluginPresent) {
      requirePlainDirectory(pluginDirectory, 'installed plugin directory');
      let shape;
      try {
        shape = { kind: 'baseline', ...verifyBaselinePlugin() };
      } catch {
        shape = verifyActivationPackageOn(pluginDirectory);
      }
      if (shape.kind === 'baseline') {
        if (JSON.stringify(shape.archiveExtras) !== JSON.stringify(intent.baselineExtras)) {
          throw new ActivationEngineError('ACTIVATION_BASELINE_DRIFT', 'The baseline archive files changed since approval.');
        }
        if (lstatSync(retained, { throwIfNoEntry: false })) {
          throw new ActivationEngineError('ACTIVATION_AMBIGUOUS',
            'Both the live plugin directory and its retained baseline exist; the state cannot be decided. Stop and reconcile.');
        }
        requireOffline();
        boundary('baseline-retired', 'red', intent.planId);
        renameSync(pluginDirectory, retained);
        syncDirectoryBestEffort(pluginsRoot);
        verifyRetired(retained);
        if (lstatSync(pluginDirectory, { throwIfNoEntry: false })) {
          throw new ActivationEngineError('ACTIVATION_AMBIGUOUS',
            'The live plugin directory still exists after retirement; the state cannot be decided.');
        }
        boundary('baseline-retired', 'green', intent.planId, {
          manifestSha256: BASELINE_V1.manifestSha256, files: shape.files, retained: basename(retained),
        });
        return;
      }
      // Activation code already in place: a legitimate recovered state only
      // with its retained baseline sibling present and exact.
      if (!lstatSync(retained, { throwIfNoEntry: false })) {
        throw new ActivationEngineError('ACTIVATION_AMBIGUOUS',
          'Activation code is installed without a retained baseline; the state cannot be decided. Stop and reconcile.');
      }
      verifyRetired(retained);
      boundary('baseline-retired', 'green', intent.planId, {
        manifestSha256: BASELINE_V1.manifestSha256, files: shape.files, retained: basename(retained), recovered: true,
      });
      return;
    }
    if (!lstatSync(retained, { throwIfNoEntry: false })) {
      throw new ActivationEngineError('ACTIVATION_AMBIGUOUS',
        'Neither the live plugin directory nor its retained baseline exists; the state cannot be decided. Stop and reconcile.');
    }
    const shape = verifyRetired(retained);
    boundary('baseline-retired', 'green', intent.planId, {
      manifestSha256: BASELINE_V1.manifestSha256, files: shape.files, retained: basename(retained), recovered: true,
    });
  }

  function verifyActivationPackageOn(directory) {
    const summary = verifyPackageTree(directory, activationExpectation, 'installed activation package');
    return { kind: 'activation', files: summary.files, guiSha256: summary.guiSha256 };
  }

  // 2) Install the verified activation package through a same-volume staging
  //    sibling and one atomic rename; re-read full hashes at every re-entry.
  function ensureCodeInstalled(intent) {
    const stage = stageFor(intent.planId);
    requireNoForeignSiblings(intent.planId);
    const pluginPresent = lstatSync(pluginDirectory, { throwIfNoEntry: false });
    if (pluginPresent) {
      requirePlainDirectory(pluginDirectory, 'installed plugin directory');
      try {
        const shape = verifyActivationPackageOn(pluginDirectory);
        boundary('code-installed', 'green', intent.planId, {
          manifestSha256: expectedManifestSha256, files: shape.files, guiSha256: shape.guiSha256, recovered: true,
        });
        return;
      } catch (error) {
        // Installed bytes that are neither the exact activation package nor
        // (checked by the caller order) the baseline are uncertain scope.
        if (!lstatSync(retainedFor(intent.planId), { throwIfNoEntry: false })) {
          throw new ActivationEngineError('ACTIVATION_AMBIGUOUS',
            'The installed plugin tree is neither the exact baseline nor the exact activation package; stop and reconcile.', { cause: error });
        }
        throw error;
      }
    }
    if (!lstatSync(retainedFor(intent.planId), { throwIfNoEntry: false })) {
      throw new ActivationEngineError('ACTIVATION_AMBIGUOUS',
        'The baseline has not been retired; the activation code cannot be installed. Stop and reconcile.');
    }
    // Re-read the source package bytes now; the pinned digest must still hold.
    const source = verifyActivationPackage();
    requireOffline();
    boundary('code-installed', 'red', intent.planId, { manifestSha256: expectedManifestSha256 });
    const staged = stagePackage(intent.planId);
    verifyPackageTree(staged, activationExpectation, 'staged activation package');
    requireOffline();
    renameSync(staged, pluginDirectory);
    syncDirectoryBestEffort(pluginsRoot);
    const installed = verifyActivationPackageOn(pluginDirectory);
    boundary('code-installed', 'green', intent.planId, {
      manifestSha256: expectedManifestSha256, files: installed.files, guiSha256: installed.guiSha256,
    });
  }

  function verifyRetainedBackup(intent, expectedFingerprint) {
    if (!lstatSync(backupPath, { throwIfNoEntry: false })) return { valid: false, absent: true };
    const stat = requirePlainFile(backupPath, 'retained v1 backup');
    requirePlainSidecars(backupPath, 'retained v1 backup');
    const identity = identityOf(stat, 'retained v1 backup');
    let db;
    try {
      db = openDatabase(backupPath, 'retained v1 backup', { readOnly: true });
    } catch (error) {
      return { valid: false, reason: error };
    }
    try {
      const version = readSchemaVersion(db);
      const fingerprint = fingerprintMailbox(db);
      if (version !== 1 || fingerprint.sha256 !== expectedFingerprint) return { valid: false, reason: null };
      return { valid: true, identity, fingerprint };
    } catch (error) {
      return { valid: false, reason: error };
    } finally {
      try { db.close(); } catch { /* validity is decided by the caller */ }
    }
  }

  // 3) Adopt the mailbox in place, inside one SQLite transaction, with the
  //    retained v1 backup preserved and every legacy row and schema object
  //    compared. Pre/post file identity is enforced exactly.
  async function ensureMailboxCommitted(intent) {
    if (peekPermit().exists) {
      // Post-permit: the mailbox belongs to the published plan. The permit
      // stage below re-verifies identity, code, catalog and pauses run mode
      // as needed. New committed data is retained; the retained v1 backup is
      // never restored and the mailbox is never re-adopted.
      return;
    }
    const settled = settleMailbox();
    requireSameIdentity(settled.identity, intent.mailboxIdentity, 'The canonical mailbox');
    if (settled.version === 1) {
      // Fresh cutover: the mailbox must still hold the sealed baseline
      // logical content and no in-flight work.
      if (settled.fingerprint.sha256 !== intent.original.fingerprint) {
        throw new ActivationEngineError('ACTIVATION_BASELINE_CHANGED',
          'The schema-1 mailbox no longer matches the complete logical fingerprint sealed in the intent; stop and reconcile.');
      }
      let work;
      let source;
      try {
        source = openDatabase(mailboxPath, 'canonical mailbox database', { readOnly: true });
        work = requireQuiescentWork(source);
        // Malformed catalog is refused before the cutover is authorized.
        requireCatalog(source, 1);
      } catch (error) {
        if (error instanceof ActivationEngineError) throw error;
        throw new ActivationEngineError('ACTIVATION_MAILBOX_VERIFY_FAILED',
          'The mailbox could not be verified before adoption.', { cause: error });
      } finally {
        try { source?.close(); } catch { /* the failure above is the original one */ }
      }
      requireOffline();
      boundary('mailbox-committed', 'red', intent.planId, { deliveries: work.deliveries, waits: work.waits });
      let backupProof = verifyRetainedBackup(intent, settled.fingerprint.sha256);
      if (!backupProof.valid && !backupProof.absent) {
        // A torn backup is a private derived artifact of this plan: the
        // source is still verified intact, so it is deterministically
        // re-derived. The source itself is never touched here.
        requirePlainFile(backupPath, 'retained v1 backup');
        removeGuardedTree(backupPath, 'retained v1 backup');
      }
      if (!backupProof.valid) {
        const sourceHandle = openDatabase(mailboxPath, 'canonical mailbox database', { readOnly: true });
        try {
          await backup(sourceHandle, backupPath);
        } catch (error) {
          throw new ActivationEngineError('ACTIVATION_BACKUP_FAILED',
            'The retained v1 backup could not be created; the mailbox is unchanged.', { cause: error });
        } finally {
          try { sourceHandle.close(); } catch { /* the failure above is the original one */ }
        }
        // Re-read after the long async step and re-establish the offline predicate.
        requireOffline();
        backupProof = verifyRetainedBackup(intent, settled.fingerprint.sha256);
        if (!backupProof.valid) {
          throw new ActivationEngineError('ACTIVATION_BACKUP_FAILED',
            'The retained v1 backup did not verify against the complete typed source fingerprint.');
        }
      }
      const backupDigest = fileDigest(backupPath);
      // In-place adoption owns exactly one transaction. Any uncertain commit
      // is re-read from the file by the next recovery pass, never replayed.
      requireOffline();
      let db;
      try {
        db = openDatabase(mailboxPath, 'canonical mailbox database');
      } catch (error) {
        throw new ActivationEngineError('ACTIVATION_DB_OPEN',
          'The canonical mailbox could not be opened for adoption; nothing was migrated.', { cause: error });
      }
      try {
        adoptMailboxV1(db);
      } catch (error) {
        throw new ActivationEngineError('ACTIVATION_ADOPTION_FAILED', error?.message ?? String(error), { cause: error });
      } finally {
        try { db.close(); } catch { /* the adoption outcome is re-read from the file */ }
      }
      requireOffline();
      return verifyAdoptedMailbox(intent, 'green', { backupDigest, backupIdentity: backupProof.identity });
    }
    if (settled.version === 2) {
      // Recovered pre-permit state: legitimate only if the exact original is
      // preserved versus the retained snapshot and the mode is paused. Never
      // restored, never re-adopted.
      const backupProof = verifyRetainedBackup(intent, intent.original.fingerprint);
      if (!backupProof.valid) {
        throw new ActivationEngineError('ACTIVATION_SNAPSHOT_MISSING',
          'The schema-2 mailbox was recovered but the retained v1 snapshot is missing or does not verify; ' +
          'preservation cannot be proven. Stop and reconcile.');
      }
      let db;
      try {
        db = openDatabase(mailboxPath, 'adopted mailbox', { readOnly: true });
      } catch (error) {
        throw new ActivationEngineError('ACTIVATION_MAILBOX_VERIFY_FAILED',
          'The recovered mailbox could not be opened for verification.', { cause: error });
      }
      try {
        // The adopted catalog must still be the exact supported layout
        // before this recovery is accepted as legitimate.
        requireCatalog(db, 2);
        assertMailboxPreserved(backupProof.fingerprint, settled.fingerprint);
        const mode = makeRunMode(db).read();
        if (mode.mode !== 'paused') {
          throw new ActivationEngineError('ACTIVATION_RECOVERY_NOT_PAUSED',
            'The recovered pre-permit mailbox is not paused; only an exact paused recovery is legitimate.');
        }
      } catch (error) {
        if (error instanceof ActivationEngineError) throw error;
        throw new ActivationEngineError('ACTIVATION_MAILBOX_VERIFY_FAILED',
          `The recovered mailbox failed preservation verification: ${error?.message ?? error}`, { cause: error });
      } finally {
        try { db.close(); } catch { /* the failure above is the original one */ }
      }
      boundary('mailbox-committed', 'green', intent.planId, {
        backupDigest: fileDigest(backupPath), backupIdentity: backupProof.identity,
        originalFingerprint: intent.original.fingerprint, adoptedFingerprint: settled.fingerprint.sha256,
        mode: 'paused', recovered: true,
      });
      return;
    }
    throw new ActivationEngineError('ACTIVATION_UNSUPPORTED_SCHEMA',
      `The canonical mailbox is schema version ${settled.version}; only exact versions 1 and 2 are supported here.`);
  }

  function verifyAdoptedMailbox(intent, status, evidence) {
    const stat = requirePlainFile(mailboxPath, 'canonical mailbox database');
    const identity = identityOf(stat, 'canonical mailbox database');
    requireSameIdentity(identity, intent.mailboxIdentity, 'The adopted mailbox');
    let db;
    try {
      db = openDatabase(mailboxPath, 'adopted mailbox', { readOnly: true });
    } catch (error) {
      throw new ActivationEngineError('ACTIVATION_MAILBOX_VERIFY_FAILED',
        'The adopted mailbox could not be reopened for verification.', { cause: error });
    }
    try {
      const version = readSchemaVersion(db);
      if (version !== 2) {
        throw new ActivationEngineError('ACTIVATION_ADOPTION_FAILED',
          `The adopted mailbox is schema version ${version}, not 2. Re-read the state and use recover.`);
      }
      requireCatalog(db, 2);
      const fingerprint = fingerprintMailbox(db);
      const originalProof = verifyRetainedBackup(intent, intent.original.fingerprint);
      if (!originalProof.valid) {
        throw new ActivationEngineError('ACTIVATION_SNAPSHOT_MISSING',
          'The retained v1 snapshot no longer verifies; preservation of the adopted mailbox cannot be proven.');
      }
      assertMailboxPreserved(originalProof.fingerprint, fingerprint);
      const mode = makeRunMode(db).read();
      if (mode.mode !== 'paused') {
        throw new ActivationEngineError('ACTIVATION_ADOPTION_FAILED',
          'The adopted mailbox does not hold exactly one paused run-mode policy row.');
      }
      boundary('mailbox-committed', status, intent.planId, {
        ...evidence, originalFingerprint: intent.original.fingerprint,
        adoptedFingerprint: fingerprint.sha256, mode: 'paused',
      });
      return { fingerprint };
    } catch (error) {
      if (error instanceof ActivationEngineError) throw error;
      throw new ActivationEngineError('ACTIVATION_MAILBOX_VERIFY_FAILED',
        `The adopted mailbox failed verification: ${error?.message ?? error}`, { cause: error });
    } finally {
      try { db.close(); } catch { /* the failure above is the original one */ }
    }
  }

  // 4) Publish the plain permit last, exclusively and atomically, exactly
  //    {version:1, planId, packageSha256, mailboxIdentity:{dev,ino}}.
  function ensurePermitPublished(intent) {
    const expectedPermit = {
      version: 1,
      planId: intent.planId,
      packageSha256: expectedManifestSha256,
      mailboxIdentity: { dev: intent.mailboxIdentity.dev, ino: intent.mailboxIdentity.ino },
    };
    const permitBytes = JSON.stringify(expectedPermit);
    const present = lstatSync(permitPath, { throwIfNoEntry: false });
    if (present) {
      const document = readPermitDocument(permitPath, expectedManifestSha256);
      if (JSON.stringify(document) !== permitBytes) {
        throw new ActivationEngineError('ACTIVATION_PERMIT_CONFLICT',
          'The activation permit exists with different content; it is never overwritten. Stop and reconcile.');
      }
      verifyPermittedState(intent, document);
      return;
    }
    // Prerequisites re-read fresh: adopted schema-2 paused mailbox, exact
    // activation code, exact file identity.
    const stat = requirePlainFile(mailboxPath, 'canonical mailbox database');
    requireSameIdentity(identityOf(stat, 'canonical mailbox database'), intent.mailboxIdentity, 'The canonical mailbox');
    let db;
    try {
      db = openDatabase(mailboxPath, 'adopted mailbox', { readOnly: true });
    } catch (error) {
      throw new ActivationEngineError('ACTIVATION_MAILBOX_VERIFY_FAILED',
        'The mailbox could not be reopened before permit publication.', { cause: error });
    }
    try {
      const version = readSchemaVersion(db);
      let mode = null;
      try { mode = makeRunMode(db).read().mode; } catch { mode = null; }
      if (version !== 2 || mode !== 'paused') {
        throw new ActivationEngineError('ACTIVATION_PERMIT_PRECONDITION',
          'The permit may only be published after the committed, validated, paused schema-2 mailbox.');
      }
      // The committed catalog must be the exact supported layout before the
      // runtime is authorized by the permit.
      requireCatalog(db, 2);
    } finally {
      try { db.close(); } catch { /* the failure above is the original one */ }
    }
    verifyActivationPackageOn(pluginDirectory);
    const temporary = `${permitPath}.tmp-${intent.planId}`;
    requireOffline();
    if (lstatSync(temporary, { throwIfNoEntry: false })) {
      requirePlainFile(temporary, 'activation permit staging file');
      if (readFileSync(temporary, 'utf8') !== permitBytes) removeGuardedTree(temporary, 'activation permit staging file');
    }
    if (!lstatSync(temporary, { throwIfNoEntry: false })) {
      let fd;
      try {
        fd = openSync(temporary, 'wx');
      } catch (error) {
        throw new ActivationEngineError('ACTIVATION_PERMIT_WRITE',
          'The activation permit staging file could not be created.', { cause: error });
      }
      try {
        if (writeSync(fd, permitBytes) !== Buffer.byteLength(permitBytes)) throw new Error('Incomplete permit write.');
        fsyncSync(fd);
      } catch (error) {
        throw new ActivationEngineError('ACTIVATION_PERMIT_WRITE',
          'The activation permit could not be flushed durably.', { cause: error });
      } finally {
        try { closeSync(fd); } catch { /* the flush itself already succeeded or failed */ }
      }
    }
    requireOffline();
    boundary('permit-published', 'red', intent.planId, { packageSha256: expectedManifestSha256 });
    renameSync(temporary, permitPath);
    syncDirectoryBestEffort(mailboxDirectory);
    const published = readPermitDocument(permitPath, expectedManifestSha256);
    if (JSON.stringify(published) !== permitBytes) {
      throw new ActivationEngineError('ACTIVATION_PERMIT_WRITE',
        'The published activation permit did not read back identically; the artifacts are retained for examination.');
    }
    boundary('permit-published', 'green', intent.planId, {
      permitDigest: sha(permitBytes), packageSha256: expectedManifestSha256, mailboxIdentity: expectedPermit.mailboxIdentity,
    });
    verifyPermittedState(intent, published);
  }

  // After the permit: recovery keeps the exact same schema-2 mailbox by
  // identity and verified compatible code, retains new data, and may pause an
  // active run mode. It never restores the backup and never re-adopts.
  function verifyPermittedState(intent, permit) {
    if (permit.planId !== intent.planId || permit.packageSha256 !== expectedManifestSha256 ||
      permit.mailboxIdentity.dev !== intent.mailboxIdentity.dev || permit.mailboxIdentity.ino !== intent.mailboxIdentity.ino) {
      throw new ActivationEngineError('ACTIVATION_PERMIT_CONFLICT',
        'The published permit does not match the sealed plan; the artifacts are retained for examination.');
    }
    const stat = requirePlainFile(mailboxPath, 'canonical mailbox database');
    requireSameIdentity(identityOf(stat, 'canonical mailbox database'), permit.mailboxIdentity, 'The permitted mailbox');
    verifyActivationPackageOn(pluginDirectory);
    let db;
    try {
      db = openDatabase(mailboxPath, 'permitted mailbox', { readOnly: true });
    } catch (error) {
      throw new ActivationEngineError('ACTIVATION_MAILBOX_VERIFY_FAILED',
        'The permitted mailbox could not be reopened.', { cause: error });
    }
    let mode;
    try {
      if (readSchemaVersion(db) !== 2) {
        throw new ActivationEngineError('ACTIVATION_PERMIT_CONFLICT',
          'The permitted mailbox is not schema version 2; the permit is not a valid witness for it.');
      }
      // Recovery and the runtime are authorized only by the exact supported
      // schema-2 catalog; a malformed catalog is refused here.
      requireCatalog(db, 2);
      try { mode = makeRunMode(db).read().mode; } catch (error) {
        throw new ActivationEngineError('ACTIVATION_MAILBOX_VERIFY_FAILED',
          'The permitted mailbox run mode could not be read.', { cause: error });
      }
    } finally {
      try { db.close(); } catch { /* the failure above is the original one */ }
    }
    if (mode !== 'paused') {
      // Recovery always pauses; already committed work is retained untouched.
      requireOffline();
      boundary('permit-published', 'red', intent.planId, { pausing: mode });
      let handle;
      try {
        handle = openDatabase(mailboxPath, 'permitted mailbox');
      } catch (error) {
        throw new ActivationEngineError('ACTIVATION_DB_OPEN',
          'The permitted mailbox could not be opened for pausing.', { cause: error });
      }
      try {
        makeRunMode(handle).set('paused');
      } catch (error) {
        throw new ActivationEngineError('ACTIVATION_MAILBOX_VERIFY_FAILED',
          `The permitted mailbox could not be paused: ${error?.message ?? error}`, { cause: error });
      } finally {
        try { handle.close(); } catch { /* the failure above is the original one */ }
      }
      mode = 'paused';
    }
    boundary('permit-published', 'green', intent.planId, {
      permitDigest: sha(JSON.stringify(permit)), packageSha256: expectedManifestSha256,
      mailboxIdentity: permit.mailboxIdentity, mode: 'paused', recovered: true,
    });
  }

  // -------------------------------------------------------------- entrypoints

  function validateApproval(approval) {
    if (typeof approval !== 'string' || !HEX64.test(approval)) {
      throw new ActivationEngineError('ACTIVATION_APPROVAL_INVALID',
        'Provide the 64-hex plan digest returned by preflight as the approval.');
    }
    return approval;
  }

  function finalSummary(intent) {
    const permit = readPermitDocument(permitPath, expectedManifestSha256);
    return Object.freeze({
      planId: intent.planId,
      approval: approvalOf(intent),
      boundaries: boundaryStates(intent.planId),
      plugin: 'activation-0.4.0',
      retained: retainedFor(intent.planId),
      backup: backupPath,
      permit: { path: permitPath, packageSha256: permit.packageSha256, mailboxIdentity: permit.mailboxIdentity },
    });
  }

  function preflight() {
    // Read-only: no lock, no offline assertion, no writes anywhere.
    const pkg = verifyActivationPackage();
    requirePlainDirectory(configRoot, 'opencode config directory');
    requirePlainDirectory(pluginsRoot, 'opencode plugins directory');
    requirePlainDirectory(mailboxDirectory, 'canonical mailbox directory');
    const intent = readSealedIntent();
    if (intent) {
      const mailbox = inspectMailboxReadOnly();
      requireSameIdentity(mailbox.identity, intent.mailboxIdentity, 'The canonical mailbox');
      return Object.freeze({
        approval: approvalOf(intent),
        resuming: Object.freeze({
          boundaries: boundaryStates(intent.planId),
          permitPublished: peekPermit().exists,
          planId: intent.planId,
        }),
      });
    }
    if (peekPermit().exists) {
      throw new ActivationEngineError('ACTIVATION_AMBIGUOUS',
        'An activation permit exists without a sealed intent; the state cannot be decided. Stop and reconcile.');
    }
    const work = workDirEntries();
    const unexpected = work.filter(entry => !WORK_FILES.has(entry) &&
      !entry.startsWith(STAGE_PREFIX) && !entry.startsWith(RETAINED_PREFIX));
    if (unexpected.length) {
      throw new ActivationEngineError('ACTIVATION_CONFLICTING_ARTIFACTS',
        `The activation work directory holds unexpected artifacts; retained for examination: ${unexpected.join(', ')}`);
    }
    const durable = work.filter(entry => entry !== LOCK_NAME);
    if (durable.length && !(durable.length === 1 && durable[0] === JOURNAL_NAME)) {
      throw new ActivationEngineError('ACTIVATION_AMBIGUOUS',
        'Activation work artifacts exist without a sealed intent; the state cannot be decided. Stop and reconcile.');
    }
    // A journal holding only an interrupted first red record is a resumable
    // state; its shape is validated when read, and recover re-seals it.
    if (durable.length) loadJournalRecords(journalPath);
    requireNoForeignSiblings('');
    const baseline = verifyBaselinePlugin();
    const mailbox = inspectMailboxReadOnly();
    if (mailbox.version !== 1) {
      throw new ActivationEngineError('ACTIVATION_UNSUPPORTED_BASELINE',
        `The supported baseline is an exact 0.3.1 installation with a schema-1 mailbox; found schema version ${mailbox.version}.`);
    }
    let quiescent;
    let db;
    try {
      db = openDatabase(mailboxPath, 'canonical mailbox database', { readOnly: true });
      quiescent = requireQuiescentWork(db);
      // The supported baseline includes the exact 0.3.1 catalog; a malformed
      // catalog is refused before the plan is offered for approval.
      requireCatalog(db, 1);
    } finally {
      try { db?.close(); } catch { /* the failure above is the original one */ }
    }
    const intentPreview = buildIntentDocument(mailbox, baseline);
    return Object.freeze({
      approval: approvalOf(intentPreview),
      baseline: Object.freeze({
        plugin: Object.freeze({ version: BASELINE_V1.version, manifestSha256: BASELINE_V1.manifestSha256, files: baseline.files, archiveExtras: baseline.archiveExtras }),
        mailbox: Object.freeze({
          schemaVersion: mailbox.version,
          identity: mailbox.identity,
          digest: intentPreview.original.digest,
          fingerprint: mailbox.fingerprint.sha256,
          deliveries: quiescent.deliveries,
          waits: quiescent.waits,
        }),
      }),
      package: pkg,
    });
  }

  async function withInstallerLock(run) {
    requireOffline();
    requirePlainDirectory(configRoot, 'opencode config directory');
    const workExisted = Boolean(lstatSync(workDirectory, { throwIfNoEntry: false }));
    if (!workExisted) mkdirSync(workDirectory);
    requirePlainDirectory(workDirectory, 'activation work directory');
    guardComponents(workDirectory, 'activation work directory');
    acquireInstallerLock(workDirectory, 'apply/recover');
    try {
      requireOffline();
      return await run();
    } finally {
      // Only ever remove our own lock, and only a work directory this run
      // created and left with no durable artifacts. Cleanup never masks the
      // original outcome; a leftover lock is handled by stale-holder rules.
      try {
        const lockPath = join(workDirectory, LOCK_NAME);
        let ours = false;
        try { ours = readLockRecord(lockPath).pid === process.pid; } catch { ours = false; }
        if (ours) {
          unlinkSync(lockPath);
          if (!workExisted && readdirSync(workDirectory).length === 0) {
            requirePlainDirectory(workDirectory, 'activation work directory');
            rmdirSync(workDirectory);
          }
        }
      } catch { /* keep the original outcome; the artifacts stay examinable */ }
    }
  }

  async function apply({ approval } = {}) {
    validateApproval(approval);
    return withInstallerLock(async () => {
      verifyActivationPackage();
      const intent = readSealedIntent();
      if (intent) {
        throw new ActivationEngineError('ACTIVATION_APPLY_IN_FLIGHT',
          'An activation plan is already sealed for this profile; use recover with its recorded approval.');
      }
      if (peekPermit().exists) {
        throw new ActivationEngineError('ACTIVATION_APPLY_IN_FLIGHT',
          'The activation permit is already published; use recover to re-verify or pause.');
      }
      // The installer lock this run just created is not a plan artifact.
      const work = workDirEntries().filter(entry => entry !== LOCK_NAME);
      if (work.length) {
        throw new ActivationEngineError('ACTIVATION_AMBIGUOUS',
          `Activation work artifacts exist without a sealed intent (${work.join(', ')}); use recover to continue or reconcile the interrupted plan.`);
      }
      requireNoForeignSiblings('');
      // Supported baseline, established fresh before any cutover.
      const baseline = verifyBaselinePlugin();
      const mailbox = inspectMailboxReadOnly();
      if (mailbox.version !== 1) {
        throw new ActivationEngineError('ACTIVATION_UNSUPPORTED_BASELINE',
          `The supported baseline is an exact 0.3.1 installation with a schema-1 mailbox; found schema version ${mailbox.version}.`);
      }
      let db;
      try {
        db = openDatabase(mailboxPath, 'canonical mailbox database', { readOnly: true });
        requireQuiescentWork(db);
        requireCatalog(db, 1);
      } finally {
        try { db?.close(); } catch { /* the failure above is the original one */ }
      }
      const sealed = buildIntentDocument(mailbox, baseline);
      if (approvalOf(sealed) !== approval) {
        throw new ActivationEngineError('ACTIVATION_APPROVAL_MISMATCH',
          'The approval does not match the plan digest for the current baseline and package; nothing was changed.');
      }
      requireOffline();
      boundary('intent', 'red', sealed.planId, { packageSha256: expectedManifestSha256 });
      sealIntent(sealed);
      boundary('intent', 'green', sealed.planId, {
        approval, packageSha256: expectedManifestSha256, mailboxIdentity: sealed.mailboxIdentity,
        originalFingerprint: sealed.original.fingerprint,
      });
      await ensureBaselineRetired(sealed);
      await ensureCodeInstalled(sealed);
      await ensureMailboxCommitted(sealed);
      ensurePermitPublished(sealed);
      return finalSummary(sealed);
    });
  }

  async function recover({ approval } = {}) {
    validateApproval(approval);
    return withInstallerLock(async () => {
      verifyActivationPackage();
      let intent = readSealedIntent();
      if (!intent) {
        if (peekPermit().exists) {
          throw new ActivationEngineError('ACTIVATION_AMBIGUOUS',
            'An activation permit exists without a sealed intent; the state cannot be decided. Stop and reconcile.');
        }
        // The installer lock this run just created is not a plan artifact.
        const work = workDirEntries().filter(entry => entry !== LOCK_NAME);
        if (work.length && !(work.length === 1 && work[0] === JOURNAL_NAME)) {
          throw new ActivationEngineError('ACTIVATION_AMBIGUOUS',
            `Activation artifacts exist without a sealed intent; retained for examination: ${work.join(', ')}`);
        }
        if (planSiblings('').foreign.length) {
          throw new ActivationEngineError('ACTIVATION_AMBIGUOUS',
            'Activation code trees exist without a sealed intent; stop and reconcile.');
        }
        const baseline = verifyBaselinePlugin();
        const mailbox = inspectMailboxReadOnly();
        if (mailbox.version !== 1) {
          throw new ActivationEngineError('ACTIVATION_UNSUPPORTED_BASELINE',
            `The baseline mailbox is not schema version 1; found schema version ${mailbox.version}.`);
        }
        let db;
        try {
          db = openDatabase(mailboxPath, 'canonical mailbox database', { readOnly: true });
          requireQuiescentWork(db);
          requireCatalog(db, 1);
        } finally {
          try { db?.close(); } catch { /* the failure above is the original one */ }
        }
        if (!work.length) {
          // Nothing to recover: verify the untouched baseline still matches the
          // approval so the operator sees the exact plan it approves.
          const approvalNow = approvalOf(buildIntentDocument(mailbox, baseline));
          if (approvalNow !== approval) {
            throw new ActivationEngineError('ACTIVATION_APPROVAL_MISMATCH',
              'The approval does not match the current untouched baseline; nothing was recovered.');
          }
          return Object.freeze({ recovered: false, phase: 'clean-baseline', approval });
        }
        // A previous apply was interrupted between its first red journal
        // record and the one-flush intent seal. No cutover could have
        // started, and the journal's own red record names the exact plan:
        // deterministically re-seal that same plan forward.
        const records = loadJournalRecords(journalPath);
        const planIds = new Set(records.map(record => record.planId));
        const resealable = records.length > 0 && planIds.size === 1 &&
          records.every(record => record.boundary === 'intent' && record.status === 'red');
        if (!resealable) {
          throw new ActivationEngineError('ACTIVATION_AMBIGUOUS',
            'The activation journal shows progress without a sealed intent; the witness is damaged. Stop and reconcile.');
        }
        intent = { ...buildIntentDocument(mailbox, baseline), planId: records[0].planId };
        if (approvalOf(intent) !== approval) {
          throw new ActivationEngineError('ACTIVATION_APPROVAL_MISMATCH',
            'The approval does not match the plan of the interrupted activation; nothing was changed.');
        }
        requireOffline();
        sealIntent(intent);
        boundary('intent', 'green', intent.planId, {
          approval, packageSha256: expectedManifestSha256, mailboxIdentity: intent.mailboxIdentity,
          originalFingerprint: intent.original.fingerprint, resealed: true,
        });
      }
      if (approvalOf(intent) !== approval) {
        throw new ActivationEngineError('ACTIVATION_APPROVAL_MISMATCH',
          'The approval does not match the sealed activation plan; nothing was changed.');
      }
      await ensureBaselineRetired(intent);
      await ensureCodeInstalled(intent);
      await ensureMailboxCommitted(intent);
      ensurePermitPublished(intent);
      return Object.freeze({ ...finalSummary(intent), recovered: true });
    });
  }

  function status() {
    // Read-only inventory report; never acquires the lock, never writes.
    const intent = readSealedIntent();
    const permitPresent = peekPermit().exists;
    let plugin = 'absent';
    if (lstatSync(pluginDirectory, { throwIfNoEntry: false })) {
      try {
        verifyPackageTree(pluginDirectory, baselineExpectation, 'installed baseline package');
        plugin = 'baseline-0.3.1';
      } catch {
        verifyActivationPackageOn(pluginDirectory);
        plugin = 'activation-0.4.0';
      }
    }
    let mailbox = { readable: false };
    try {
      const stat = requirePlainFile(mailboxPath, 'canonical mailbox database');
      const identity = identityOf(stat, 'canonical mailbox database');
      const db = openDatabase(mailboxPath, 'canonical mailbox database', { readOnly: true });
      try {
        const version = readSchemaVersion(db);
        let mode = null;
        if (version === 2) {
          try { mode = makeRunMode(db).read().mode; } catch { mode = 'unavailable'; }
        }
        mailbox = { readable: true, schemaVersion: version, identity, mode };
      } finally {
        try { db.close(); } catch { /* the report above is the original one */ }
      }
    } catch { /* reported as unreadable */ }
    let lock = null;
    if (lstatSync(join(workDirectory, LOCK_NAME), { throwIfNoEntry: false })) {
      try {
        const record = readLockRecord(join(workDirectory, LOCK_NAME));
        let stale = false;
        try { process.kill(record.pid, 0); } catch (error) { stale = error?.code === 'ESRCH'; }
        lock = { pid: record.pid, stale };
      } catch (error) {
        lock = { unreadable: true, error: error.code ?? 'ACTIVATION_LOCK_UNREADABLE' };
      }
    }
    return Object.freeze({
      home: homeAbsolute,
      plugin,
      mailbox,
      permit: permitPresent ? 'published' : 'absent',
      intent: intent ? { planId: intent.planId, createdAt: intent.createdAt, approval: approvalOf(intent) } : null,
      boundaries: intent ? boundaryStates(intent.planId) : {},
      lock,
      work: workDirEntries(),
      siblings: planSiblings(intent?.planId ?? ''),
    });
  }

  return Object.freeze({ preflight, apply, recover, status });
}

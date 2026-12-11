// Session Crew handoff-only cutover engine (deepwork crew-handoff-release,
// checkpoint 2 engine lane).
//
// Frozen contract:
//   createHandoffCutover({ home, packageDirectory, expectedManifestSha256,
//                           assertOffline, onBoundary? })
//     -> { preflight(action), apply({ action, approval }) }
//
// `home` is the exact plain absolute home whose canonical profile paths are
// operated on (no qualification-home shape and no real-home refusal: this
// engine exists for the separately approved Windows maintenance step):
//   .config/opencode/plugins/opencode-session-link        live plugin code
//   .local/share/opencode/session-link/mailbox.db         adopted schema-2 mailbox
//   .local/share/opencode/session-link/activation.json    original 0.4 permit (never written)
//   .local/share/opencode/session-link/supervision-release.json
//     the installed v2 supervision permit (swapped, never blind-replaced)
//   .config/opencode/.session-crew-handoff                 durable work area
//   .config/opencode/.session-crew-activation/installer.lock
//     the shared exclusive installer lock (same as the production cutover)
//
// The known baseline is the exact installed 0.5.0 supervision release
// (whole-tree manifest 07de07646a25477d21b9787d2c9d4e529099ee08b74e896b5f33c85ba9ca202b);
// the candidate is the handoff-only 0.5.1 package (manifest schema 2, mailbox
// schema 2, profile supervision-release) pinned by the caller's digest. This
// engine is keyless: no operator key, qualification receipt or signed grant is
// an input, and any supervision-grant.json already present in the mailbox
// directory refuses both actions (reconcile it through its owner first).
//
// The engine never starts or stops processes and never writes the SQLite
// mailbox: no DDL, no row change, no PRAGMA change, no sidecar deletion, no
// backup restore, on upgrade or rollback alike. Every mailbox read is
// read-only, over the one non-aliased bigint file identity, cross-checked
// against both permits. The original activation.json is byte-identical
// throughout; its digest is sealed in the intent and re-verified at every
// step.
//
// apply({action:'upgrade',approval}) stages the verified candidate outside
// plugin discovery, retires the exact 0.5.0 tree to a retained sibling,
// installs the candidate through atomic same-volume renames, and only then
// swaps the permit: the exact old permit bytes are retained first (one atomic
// rename) and the new permit is the canonical
// canonicalProductionSupervisionPermit of the same record with only
// packageSha256 replaced, published through a flushed no-replace link. Every
// step is idempotent: an interrupted upgrade (renames, staged bytes, permit
// publication, two-link publication pair) resumes to completion with the same
// approval while the sealed original logical fingerprint is unchanged.
//
// apply({action:'rollback',approval}) is the conservative same-file return to
// the exact 0.5.0 bytes on the same schema-2 keyless mailbox: the latest
// logical rows (added and updated alike) are preserved, the installed
// candidate is retained as rejected- evidence, the current permit bytes are
// archived and the exact old permit bytes restored, and the sealed plan is
// archived as retracted evidence. Approvals are state-of-mailbox-bound: the
// digest binds the current complete logical fingerprint, so a mailbox that
// changed after preflight refuses the older approval. The rollback proves its
// own no-write guarantee by requiring the latest full logical fingerprint
// unchanged immediately before and after it.
//
// Boundaries (append-only journal evidence, red before / green after each
// durable step):
//   intent, code-staged, baseline-retired, code-installed, permit-published
//   (forward) and baseline-returned, permit-restored, plan-retracted
//   (conservative return).
//
// Importing this module has no effect. It is not a CLI, is not wired into
// plugin setup and registers no agent tool. `assertOffline` and `onBoundary`
// are injected functions used by the trusted maintenance runner and by tests
// only; `assertOffline` is a machine-proven boundary, never a CLI argument.
// The exclusive installer lock is the shared activation lock; a live lock
// holder is never stolen (clear refusal), and a provably dead one is archived
// only through the existing gated reclamation mechanism.
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, copyFileSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, readSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ManagerControlError } from '../src/messaging/manager-controls.js';
import { assertActivationCatalog } from '../src/messaging/activation-schema.js';
import { readActivationPermit } from '../src/messaging/activation-permit.js';
import { makeRunMode } from '../src/messaging/run-mode.js';
import {
  SUPERVISION_RELEASE_MAILBOX_SCHEMA_VERSION, SUPERVISION_RELEASE_MANIFEST_SCHEMA_VERSION,
  SUPERVISION_RELEASE_PROFILE, SUPERVISION_RELEASE_VERSION as BASELINE_PACKAGE_VERSION,
} from '../src/messaging/release-profile.js';
import {
  SUPERVISION_BASELINE_MANIFEST_SHA256, SUPERVISION_RELEASE_NAME,
} from '../src/messaging/supervision-release-guard.js';
import {
  canonicalProductionSupervisionPermit, readProductionSupervisionPermit,
} from '../src/messaging/supervision/production-permit.js';
import { GRANT_NAME } from '../src/messaging/supervision/grant.js';
import { fingerprintMailbox } from './session-crew-mailbox-fingerprint.mjs';

// ------------------------------------------------------------------ constants

export const HANDOFF_BOUNDARIES = Object.freeze([
  'intent', 'code-staged', 'baseline-retired', 'code-installed', 'permit-published',
  'baseline-returned', 'permit-restored', 'plan-retracted',
]);

// The exact installed 0.5.0 supervision release this cutover is staged against.
export const HANDOFF_BASELINE_MANIFEST_SHA256 = '07de07646a25477d21b9787d2c9d4e529099ee08b74e896b5f33c85ba9ca202b';
export const HANDOFF_BASELINE = Object.freeze({
  manifestSha256: HANDOFF_BASELINE_MANIFEST_SHA256,
  version: BASELINE_PACKAGE_VERSION,
  schemaVersion: SUPERVISION_RELEASE_MANIFEST_SCHEMA_VERSION,
  mailboxSchemaVersion: SUPERVISION_RELEASE_MAILBOX_SCHEMA_VERSION,
  profile: SUPERVISION_RELEASE_PROFILE,
});

// The handoff-only candidate shape; only the manifest digest is injected per
// plan (pinned by the caller together with its proof).
export const HANDOFF_VERSION = '0.5.1';

const PLUGIN_ID = 'opencode-session-link';
const MANIFEST_NAME = 'session-crew-manifest.json';
const GUI_ENTRY = 'gui-experimental.cjs';
const JOURNAL_NAME = 'journal.jsonl';
const INTENT_NAME = 'intent.json';
const LOCK_NAME = 'installer.lock';
const RECLAIM_LOCK_NAME = 'installer-reclaim.lock';
const WORK_DIRECTORY_NAME = '.session-crew-handoff';
// The shared exclusive lock directory across activation, RC, production and
// handoff writers. This engine adds only installer.lock there and keeps every
// other artifact (journal, intent, permit evidence, reclaim gate) inside its
// own work root.
const ACTIVATION_LOCK_DIRECTORY_NAME = '.session-crew-activation';

const DB_SIDECARS = Object.freeze(['-wal', '-shm', '-journal']);
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX64 = /^[a-f0-9]{64}$/;
const DECIMAL_ID = /^(?:0|[1-9]\d{0,19})$/;
const ACTIONS = Object.freeze(['upgrade', 'rollback']);

const INTENT_KEYS = Object.freeze([
  'activationPermitSha256', 'baselineManifestSha256', 'createdAt', 'mailboxIdentity', 'mailboxPath',
  'original', 'packageDirectory', 'packageSha256', 'planId', 'pluginDirectory',
  'supervisionPermitSha256', 'type', 'version',
]);
const INTENT_TYPE = 'handoff-cutover-intent';
const BOUNDARY_RECORD_KEYS = Object.freeze(['at', 'boundary', 'evidence', 'planId', 'status', 'type']);
const LOCK_KEYS = Object.freeze(['at', 'pid']);

const STAGE_PREFIX = 'staged-';
const RETAINED_PREFIX = 'retained-';
const REJECTED_PREFIX = 'rejected-';
const RETRACTED_PREFIX = 'retracted-';
const ABANDONED_PREFIX = 'abandoned-';
const PERMIT_PREFIX = 'permit-';
const ACTIVE_TREE_PREFIXES = Object.freeze([STAGE_PREFIX, RETAINED_PREFIX]);
const HISTORY_PREFIXES = Object.freeze([REJECTED_PREFIX, RETRACTED_PREFIX, ABANDONED_PREFIX, PERMIT_PREFIX]);
const WORK_FILE_NAMES = Object.freeze([JOURNAL_NAME, INTENT_NAME, RECLAIM_LOCK_NAME]);

// -------------------------------------------------------------------- errors

export class HandoffCutoverError extends ManagerControlError {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'HandoffCutoverError';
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
    throw new HandoffCutoverError('HANDOFF_WITNESS_MALFORMED', `${label} is not a JSON object.`);
  }
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((k, i) => k !== expected[i])) {
    throw new HandoffCutoverError('HANDOFF_WITNESS_MALFORMED',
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
    throw new HandoffCutoverError('HANDOFF_PATH', `${label} must be an absolute path: ${target}`);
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
      throw new HandoffCutoverError('HANDOFF_PATH_MISSING',
        `${label} has a path component that is not present on disk: ${component}`, { cause: error });
    }
    if (info.isSymbolicLink()) {
      throw new HandoffCutoverError('HANDOFF_NOT_PLAIN',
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
    throw new HandoffCutoverError('HANDOFF_FILE_MISSING', `${label} is missing: ${directory}`, { cause: error });
  }
  if (link.isSymbolicLink() || !lstatSync(info).isDirectory()) {
    throw new HandoffCutoverError('HANDOFF_NOT_PLAIN',
      `${label} must be one plain, nonlinked directory: ${directory}`);
  }
  return info;
}

// One plain file: no symlink, no hardlink alias, exact 64-bit identity.
function requirePlainFile(file, label) {
  let info;
  try {
    // NTFS file IDs already exceed 2^53 on the maintenance host. Do not
    // obtain the identity from Number-valued stats and stringify it later.
    info = lstatSync(file, { bigint: true });
  } catch (error) {
    throw new HandoffCutoverError('HANDOFF_FILE_MISSING', `${label} is missing: ${file}`, { cause: error });
  }
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1n) {
    throw new HandoffCutoverError('HANDOFF_NOT_PLAIN',
      `${label} must be one plain, nonlinked file (no symlink or hardlink alias): ${file}`);
  }
  return info;
}

function identityOf(info, label) {
  if (typeof info.dev !== 'bigint' || typeof info.ino !== 'bigint' || info.dev < 0n || info.ino <= 0n) {
    throw new HandoffCutoverError('HANDOFF_IDENTITY_UNAVAILABLE',
      `${label}: exact 64-bit file identity could not be read; no cutover step was authorized.`);
  }
  return { dev: String(info.dev), ino: String(info.ino) };
}

function requireSameIdentity(actual, expected, label) {
  if (actual.dev !== expected.dev || actual.ino !== expected.ino) {
    throw new HandoffCutoverError('HANDOFF_MAILBOX_REPLACED',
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

function readSchemaVersion(db) {
  try {
    const version = Number(db.prepare('PRAGMA main.user_version').get()?.user_version);
    return Number.isInteger(version) ? version : Number.NaN;
  } catch (error) {
    throw new HandoffCutoverError('HANDOFF_DB_READ', 'The mailbox schema version could not be read.', { cause: error });
  }
}

// The shared activation catalog: version alone is not evidence that a trigger,
// constraint or unique key is still present, so a malformed catalog is
// refused before any cutover is authorized.
function requireCatalog(db, version) {
  try {
    assertActivationCatalog(db, version);
    if (db.prepare('PRAGMA main.journal_mode').get().journal_mode !== 'wal') {
      throw new Error('the canonical mailbox must already be in WAL mode.');
    }
  } catch (error) {
    throw new HandoffCutoverError('HANDOFF_CATALOG',
      `The schema-${version} mailbox is not the supported activation layout: ${error?.message ?? error}`,
      { cause: error });
  }
}

// ------------------------------------------------------------------ journal

// Append-only, flushed. The first record creates the journal exclusively; a
// record is only observable after its bytes reached the disk.
function appendJournalRecord(journalPath, record, { create }) {
  const line = `${JSON.stringify(record)}\n`;
  const previous = create ? null : requirePlainFile(journalPath, 'existing cutover journal');
  let fd;
  try {
    fd = openSync(journalPath, create ? 'ax' : 'a');
  } catch (error) {
    throw new HandoffCutoverError('HANDOFF_JOURNAL_CONFLICT',
      `The handoff cutover journal could not be ${create ? 'created' : 'appended to'}: ${journalPath}`, { cause: error });
  }
  try {
    const descriptor = fstatSync(fd, { bigint: true });
    if (!descriptor.isFile() || descriptor.nlink !== 1n ||
      (previous && (String(previous.ino) !== String(descriptor.ino) || String(previous.dev) !== String(descriptor.dev))) ||
      key(realpathSync(journalPath)) !== key(journalPath)) throw new Error('The journal file changed before its append.');
    if (writeSync(fd, line) !== Buffer.byteLength(line)) throw new Error('Incomplete durable record write.');
    fsyncSync(fd);
  } catch (error) {
    throw new HandoffCutoverError('HANDOFF_JOURNAL_WRITE',
      `The handoff cutover journal could not be flushed durably: ${journalPath}`, { cause: error });
  } finally {
    try { closeSync(fd); } catch { /* the flush itself already succeeded or failed */ }
  }
}

function loadJournalRecords(journalPath) {
  if (!lstatSync(journalPath, { throwIfNoEntry: false })) return [];
  let text;
  try {
    requirePlainFile(journalPath, 'cutover journal');
    text = readFileSync(journalPath, 'utf8');
  } catch (error) {
    throw new HandoffCutoverError('HANDOFF_JOURNAL_DAMAGED',
      'The handoff cutover journal could not be read; the artifacts are retained for examination.', { cause: error });
  }
  if (text && !text.endsWith('\n')) throw new HandoffCutoverError('HANDOFF_JOURNAL_DAMAGED', 'The handoff cutover journal ends with an incomplete record.');
  const records = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    if (!lines[index]) {
      if (index === lines.length - 1) break; // trailing newline only
      throw new HandoffCutoverError('HANDOFF_JOURNAL_DAMAGED', 'The handoff cutover journal holds a torn record.');
    }
    let record;
    try { record = JSON.parse(lines[index]); } catch (error) {
      throw new HandoffCutoverError('HANDOFF_JOURNAL_DAMAGED', 'The handoff cutover journal holds a malformed record.', { cause: error });
    }
    exactKeys(record, BOUNDARY_RECORD_KEYS, `journal record ${records.length + 1}`);
    if (record.type !== 'boundary' || !HANDOFF_BOUNDARIES.includes(record.boundary) ||
      !['red', 'green'].includes(record.status) || !UUID_V4.test(record.planId) ||
      !Number.isSafeInteger(record.at) || record.at <= 0 || !isPlainObject(record.evidence ?? {})) {
      throw new HandoffCutoverError('HANDOFF_JOURNAL_DAMAGED',
        `The handoff cutover journal record ${records.length + 1} does not describe a valid boundary step.`);
    }
    records.push(record);
  }
  return records;
}

// ------------------------------------------------------- package verification

// The whole tree must match its pinned manifest: the marker digest, every
// listed entry byte-for-byte with no path escape, and no unlisted file or
// stowaway directory anywhere under the package root. Unknown bytes are
// refused, never guessed at.
function verifyPackageTree(directory, expected, label) {
  const markerFile = join(directory, MANIFEST_NAME);
  requirePlainFile(markerFile, `${label} manifest marker`);
  if (key(realpathSync(markerFile)) !== key(markerFile)) {
    throw new HandoffCutoverError('HANDOFF_PACKAGE_MARKER', `The ${label} marker must not be reached through a link.`);
  }
  if (!HEX64.test(expected.manifestSha256)) {
    throw new HandoffCutoverError('HANDOFF_PACKAGE_MANIFEST', 'The expected manifest digest is not a sha-256 hex digest.');
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(markerFile, 'utf8'));
  } catch (error) {
    throw new HandoffCutoverError('HANDOFF_PACKAGE_MANIFEST', `The ${label} manifest is malformed.`, { cause: error });
  }
  if (!isPlainObject(manifest) || !Array.isArray(manifest.files) || !manifest.files.length) {
    throw new HandoffCutoverError('HANDOFF_PACKAGE_MANIFEST', `The ${label} manifest is malformed.`);
  }
  if (Object.keys(manifest).sort().join(',') !== 'displayName,files,mailboxSchemaVersion,pluginID,profile,schemaVersion,version') {
    throw new HandoffCutoverError('HANDOFF_PACKAGE_FIELDS', `The ${label} manifest does not have the exact release fields.`);
  }
  if (manifest.pluginID !== PLUGIN_ID || manifest.version !== expected.version ||
    manifest.schemaVersion !== expected.schemaVersion || manifest.mailboxSchemaVersion !== expected.mailboxSchemaVersion ||
    manifest.profile !== expected.profile) {
    throw new HandoffCutoverError('HANDOFF_PACKAGE_FIELDS',
      `The ${label} manifest fields do not match the pinned release (version ${expected.version}, profile ${expected.profile},` +
      ` schema ${expected.schemaVersion}, mailbox schema ${expected.mailboxSchemaVersion}).`);
  }
  if (fileDigest(markerFile) !== expected.manifestSha256) {
    throw new HandoffCutoverError('HANDOFF_PACKAGE_MARKER',
      `The ${label} manifest marker digest does not match the pinned digest.`);
  }
  const listed = new Set();
  for (const entry of manifest.files) {
    if (!isPlainObject(entry) || typeof entry.path !== 'string' || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 ||
      typeof entry.sha256 !== 'string' || !HEX64.test(entry.sha256)) {
      throw new HandoffCutoverError('HANDOFF_PACKAGE_MANIFEST', `A ${label} manifest entry is malformed.`);
    }
    if (!/^(?:[a-zA-Z][\w-]*\/)*[\w.-]+$/.test(entry.path) || entry.path.split('/').includes('..')) {
      throw new HandoffCutoverError('HANDOFF_PACKAGE_MANIFEST', `A ${label} manifest entry escapes the package: ${entry.path}`);
    }
    if (listed.has(entry.path)) {
      throw new HandoffCutoverError('HANDOFF_PACKAGE_MANIFEST', `Duplicate ${label} manifest entry: ${entry.path}`);
    }
    listed.add(entry.path);
    const file = join(directory, entry.path);
    const stat = requirePlainFile(file, `${label} entry ${entry.path}`);
    if (key(realpathSync(file)) !== key(file)) {
      throw new HandoffCutoverError('HANDOFF_PACKAGE_MANIFEST', `A ${label} entry is reached through a link: ${entry.path}`);
    }
    if (Number(stat.size) !== entry.bytes || fileDigest(file) !== entry.sha256) {
      throw new HandoffCutoverError('HANDOFF_PACKAGE_ENTRY',
        `${label} bytes do not match the manifest: ${entry.path}`);
    }
  }
  const guiEntry = manifest.files.find(entry => entry.path === GUI_ENTRY);
  if (!guiEntry) {
    throw new HandoffCutoverError('HANDOFF_PACKAGE_FIELDS',
      `The ${label} must be a GUI-bearing release package; ${GUI_ENTRY} is missing.`);
  }
  if (!['index.js', 'dist/index.js', 'package.json'].every(name => listed.has(name)) ||
      new Set([...listed].map(name => name.toLowerCase())).size !== listed.size) {
    throw new HandoffCutoverError('HANDOFF_PACKAGE_FIELDS', `The ${label} is missing a required entry or contains a path alias.`);
  }
  const files = [], directories = [];
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    for (const entry of readdirSync(join(directory, rel), { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const stat = lstatSync(join(directory, childRel));
      if (stat.isSymbolicLink()) {
        throw new HandoffCutoverError('HANDOFF_PACKAGE_INVENTORY', `A ${label} object is a link: ${childRel}`);
      }
      if (stat.isDirectory()) {
        if (key(realpathSync(join(directory, childRel))) !== key(join(directory, childRel))) {
          throw new HandoffCutoverError('HANDOFF_PACKAGE_INVENTORY', `A ${label} directory is reached through a link: ${childRel}`);
        }
        directories.push(childRel);
        stack.push(childRel);
      } else {
        if (!stat.isFile() || stat.nlink !== 1) {
          throw new HandoffCutoverError('HANDOFF_PACKAGE_INVENTORY', `Unexpected ${label} object: ${childRel}`);
        }
        files.push(childRel);
      }
    }
  }
  const allowed = new Set([...listed, MANIFEST_NAME]);
  for (const file of files) {
    if (!allowed.has(file)) {
      throw new HandoffCutoverError('HANDOFF_PACKAGE_INVENTORY', `Unlisted ${label} file: ${file}`);
    }
  }
  for (const directoryRel of directories) {
    if (!files.some(file => file.startsWith(`${directoryRel}/`))) {
      throw new HandoffCutoverError('HANDOFF_PACKAGE_INVENTORY', `Unlisted ${label} directory: ${directoryRel}`);
    }
  }
  return Object.freeze({ version: manifest.version, profile: manifest.profile,
    manifestSha256: expected.manifestSha256, files: manifest.files.length, guiSha256: guiEntry.sha256 });
}

// ---------------------------------------------------------------- lock file

function readLockRecord(lockPath) {
  let record;
  try {
    const stat = requirePlainFile(lockPath, 'cutover lock');
    if (stat.size > 4096) throw new Error('Oversized cutover lock');
    record = JSON.parse(readFileSync(lockPath, 'utf8'));
  } catch (error) {
    throw new HandoffCutoverError('HANDOFF_LOCK_UNREADABLE',
      'The cutover lock could not be read; its holder cannot be identified. Stop and reconcile it by hand.', { cause: error });
  }
  exactKeys(record, LOCK_KEYS, 'cutover lock');
  if (!Number.isSafeInteger(record.pid) || record.pid < 1 || !Number.isSafeInteger(record.at) || record.at <= 0) {
    throw new HandoffCutoverError('HANDOFF_LOCK_UNREADABLE', 'The cutover lock is malformed; its holder cannot be identified.');
  }
  return record;
}

function writeLockRecord(lockPath) {
  const bytes = `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`;
  const fd = openSync(lockPath, 'wx');
  try {
    if (writeSync(fd, bytes) !== Buffer.byteLength(bytes)) throw new Error('Incomplete lock write.');
    fsyncSync(fd);
    const { dev, ino } = fstatSync(fd, { bigint: true });
    return { lockPath, dev, ino };
  } finally {
    try { closeSync(fd); } catch { /* the write already succeeded or failed */ }
  }
}

function lockMatches({ lockPath, dev, ino }) {
  const stat = lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
  return stat?.isFile() === true && !stat.isSymbolicLink() && stat.nlink === 1n && stat.dev === dev && stat.ino === ino;
}

// The existing proven reclamation mechanism, unchanged: a live holder is
// never stolen (clear refusal with nothing moved), and a provably dead holder
// (ESRCH) is archived only while holding a separate exclusive reclaim gate,
// so no two engines can advance from the same stale observation. The
// exclusive installer lock lives in `lockDirectory` (the shared activation
// work directory); the reclaim gate and archived stale locks stay inside this
// protocol's own `artifactsDirectory`.
function acquireCutoverLock(lockDirectory, artifactsDirectory, label) {
  const lockPath = join(lockDirectory, LOCK_NAME);
  const reclaimPath = join(artifactsDirectory, RECLAIM_LOCK_NAME);
  if (lstatSync(reclaimPath, { throwIfNoEntry: false })) {
    throw new HandoffCutoverError('HANDOFF_LOCK_BUSY', 'A lock reclamation gate exists. Stop and reconcile it before retrying.');
  }
  try {
    return writeLockRecord(lockPath);
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      throw new HandoffCutoverError('HANDOFF_LOCK_FAILED', `${label} could not create its cutover lock.`, { cause: error });
    }
  }
  let gate;
  try {
    gate = writeLockRecord(reclaimPath);
  } catch (error) {
    throw new HandoffCutoverError('HANDOFF_LOCK_BUSY',
      'Another lock reclamation is present or could not be established. Stop and reconcile it before retrying.', { cause: error });
  }
  try {
    const stale = lstatSync(lockPath, { bigint: true });
    const record = readLockRecord(lockPath);
    let dead = false;
    try { process.kill(record.pid, 0); }
    catch (error) { dead = error?.code === 'ESRCH'; }
    if (!dead) throw new HandoffCutoverError('HANDOFF_LOCK_BUSY',
      `The recorded cutover engine (PID ${record.pid}) could not be proven stopped; no code was moved.`);
    if (JSON.stringify(readLockRecord(lockPath)) !== JSON.stringify(record) || !lockMatches({ lockPath, dev: stale.dev, ino: stale.ino })) {
      throw new HandoffCutoverError('HANDOFF_LOCK_BUSY', 'The cutover lock changed while it was being examined.');
    }
    renameSync(lockPath, join(artifactsDirectory, `retracted-lock-${randomUUID()}.json`));
    try { return writeLockRecord(lockPath); }
    catch (error) { throw new HandoffCutoverError('HANDOFF_LOCK_BUSY', 'The stale lock was archived, but this process could not obtain new ownership.', { cause: error }); }
  } finally {
    // Never steal the reclamation gate itself. A crash while holding it
    // leaves a manual reconciliation case, not an ambiguous dual writer.
    if (lockMatches(gate)) unlinkSync(reclaimPath);
  }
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

// -------------------------------------------------------------------- engine

/**
 * Create the frozen handoff-only cutover state API for one home.
 *
 * preflight(action) is synchronous and read-only: it establishes the
 * supported state for that exact action (the installed 0.5.0 baseline, the
 * paused quiescent schema-2 keyless mailbox, both intact permits, the exact
 * candidate package for 'upgrade') and returns the plan digest as `approval`
 * together with a `state` report. apply({action,approval}) runs the sealed
 * one-shot step for that action and resumes interrupted steps idempotently
 * with the same approval.
 */
export function createHandoffCutover(options) {
  if (!isPlainObject(options)) throw new TypeError('createHandoffCutover requires an options object.');
  const expectedKeys = new Set(['home', 'packageDirectory', 'expectedManifestSha256', 'assertOffline', 'onBoundary']);
  for (const name of Object.keys(options)) {
    if (!expectedKeys.has(name)) throw new TypeError(`createHandoffCutover accepts only ${[...expectedKeys].join(', ')}.`);
  }
  const { home, packageDirectory, expectedManifestSha256, assertOffline } = options;
  const onBoundary = options.onBoundary === undefined ? null : options.onBoundary;
  if (typeof home !== 'string' || !home.trim() || !isAbsolute(home)) {
    throw new TypeError('createHandoffCutover requires an absolute home path.');
  }
  if (typeof expectedManifestSha256 !== 'string' || !HEX64.test(expectedManifestSha256)) {
    throw new TypeError('createHandoffCutover requires a 64-hex expectedManifestSha256.');
  }
  if (typeof assertOffline !== 'function') {
    throw new TypeError('createHandoffCutover requires a trusted assertOffline() function.');
  }
  if (onBoundary !== null && typeof onBoundary !== 'function') {
    throw new TypeError('createHandoffCutover onBoundary must be a function.');
  }

  // Canonical paths, derived inside home only.
  const homeAbsolute = guardComponents(home, 'handoff cutover home');
  requirePlainDirectory(homeAbsolute, 'handoff cutover home');
  if (typeof packageDirectory !== 'string' || !packageDirectory.trim() || !isAbsolute(packageDirectory)) {
    throw new TypeError('createHandoffCutover requires an absolute packageDirectory path.');
  }
  const packageRoot = guardComponents(packageDirectory, 'handoff candidate package');
  requirePlainDirectory(packageRoot, 'handoff candidate package directory');

  const configRoot = join(homeAbsolute, '.config', 'opencode');
  const pluginsRoot = join(configRoot, 'plugins');
  const pluginDirectory = join(pluginsRoot, PLUGIN_ID);
  const mailboxDirectory = join(homeAbsolute, '.local', 'share', 'opencode', 'session-link');
  const mailboxPath = join(mailboxDirectory, 'mailbox.db');
  const activationPermitPath = join(mailboxDirectory, 'activation.json');
  const permitPath = join(mailboxDirectory, SUPERVISION_RELEASE_NAME);
  const grantPath = join(mailboxDirectory, GRANT_NAME);
  const workDirectory = join(configRoot, WORK_DIRECTORY_NAME);
  const lockDirectory = join(configRoot, ACTIVATION_LOCK_DIRECTORY_NAME);

  // The candidate package must never be the live plugin tree itself: staging
  // copies bytes out of it before anything moves.
  {
    const separator = sep.toLowerCase();
    const strictlyUnder = (parent, child) => {
      const p = key(parent), c = key(child);
      return c.length > p.length && c.startsWith(p) && c.slice(p.length).startsWith(separator);
    };
    if (key(packageRoot) === key(pluginDirectory) || strictlyUnder(pluginDirectory, packageRoot) ||
      strictlyUnder(packageRoot, pluginDirectory)) {
      throw new HandoffCutoverError('HANDOFF_PACKAGE_LOCATION',
        'The handoff candidate package must be a directory outside the live plugin tree.');
    }
  }

  const baselineExpectation = Object.freeze({ ...HANDOFF_BASELINE });
  const candidateExpectation = Object.freeze({
    manifestSha256: expectedManifestSha256, version: HANDOFF_VERSION,
    schemaVersion: SUPERVISION_RELEASE_MANIFEST_SCHEMA_VERSION,
    mailboxSchemaVersion: SUPERVISION_RELEASE_MAILBOX_SCHEMA_VERSION,
    profile: SUPERVISION_RELEASE_PROFILE,
  });

  const journalPath = join(workDirectory, JOURNAL_NAME);
  const intentPath = join(workDirectory, INTENT_NAME);
  // Staging, retained, rejected and retracted trees live under the durable
  // work directory (never inside the plugin discovery root), on the same
  // volume as the live plugin code so cutover renames stay atomic.
  const stageFor = planId => join(workDirectory, STAGE_PREFIX + planId);
  const retainedFor = planId => join(workDirectory, RETAINED_PREFIX + planId);
  const rejectedFor = planId => join(workDirectory, REJECTED_PREFIX + planId);
  const retractedFor = planId => join(workDirectory, RETRACTED_PREFIX + planId + '.json');
  const abandonedFor = planId => join(workDirectory, ABANDONED_PREFIX + planId);
  // Permit evidence inside the protected work root: the retained exact 0.5.0
  // permit bytes, the archived 0.5.1 permit bytes and the archived staging
  // file of an interrupted publication.
  const permitRetainedFor = planId => join(workDirectory, `${PERMIT_PREFIX}retained-${planId}.json`);
  const permitRetractedFor = planId => join(workDirectory, `${PERMIT_PREFIX}retracted-${planId}.json`);
  const permitTmpRetractedFor = planId => join(workDirectory, `${PERMIT_PREFIX}tmp-retracted-${planId}.json`);
  const permitTemporaryFor = planId => `${permitPath}.tmp-${planId}`;
  let heldLock;

  const verifyBaselinePlugin = () => verifyPackageTree(pluginDirectory, baselineExpectation, 'installed 0.5.0 baseline package');
  const verifyCandidatePackage = () => verifyPackageTree(packageRoot, candidateExpectation, 'handoff candidate package');
  const verifyInstalledCandidate = () => verifyPackageTree(pluginDirectory, candidateExpectation, 'installed handoff candidate');

  // The trusted offline predicate. It throws when offline is not established.
  // Only the documented synchronous true (or an undefined confirmation) is
  // accepted; called before every cutover step and before the permit swap.
  const requireOffline = () => {
    const result = assertOffline();
    if (result !== true && result !== undefined) {
      throw new HandoffCutoverError('HANDOFF_NOT_OFFLINE',
        'The trusted offline predicate did not synchronously confirm the profile is offline; no state was changed.');
    }
    if (heldLock && !lockMatches(heldLock)) {
      throw new HandoffCutoverError('HANDOFF_LOCK_BUSY', 'The exact cutover lock changed; no further file moves were made.');
    }
  };

  // -------------------------------------------------------------- state reads

  function workDirEntries() {
    if (!lstatSync(workDirectory, { throwIfNoEntry: false })) return [];
    requirePlainDirectory(workDirectory, 'handoff cutover work directory');
    return readdirSync(workDirectory);
  }

  function activeTrees(entries) {
    return entries.filter(entry => ACTIVE_TREE_PREFIXES.some(prefix => entry.startsWith(prefix)));
  }

  function requireNoForeignActiveTrees(planId) {
    for (const entry of activeTrees(workDirEntries())) {
      if (!ACTIVE_TREE_PREFIXES.some(prefix => entry === prefix + planId)) {
        throw new HandoffCutoverError('HANDOFF_CONFLICTING_ARTIFACTS',
          `The cutover work directory holds active code trees of another plan; retained for examination: ${entry}`);
      }
    }
  }

  function requireNoUnexpectedEntries() {
    const unexpected = workDirEntries().filter(entry =>
      !WORK_FILE_NAMES.includes(entry) &&
      !ACTIVE_TREE_PREFIXES.some(prefix => entry.startsWith(prefix)) &&
      !HISTORY_PREFIXES.some(prefix => entry.startsWith(prefix)));
    if (unexpected.length) {
      throw new HandoffCutoverError('HANDOFF_CONFLICTING_ARTIFACTS',
        `The cutover work directory holds unexpected artifacts; retained for examination: ${unexpected.join(', ')}`);
    }
  }

  // ---------------------------------------------------- mailbox and permits

  // No unconfirmed deliveries and no active blocking waits. Deliveries cover
  // both tracked assignment outbox rows and pending/in-flight legacy mail,
  // including mail with no outbox row at all. Count each mail ID once.
  function requireQuiescentWork(db) {
    let unconfirmed, waits;
    try {
      unconfirmed = Number(db.prepare(
        `SELECT COUNT(*) n FROM (
           SELECT mail_id AS id FROM assignment_outbox WHERE status <> 'admitted' AND superseded_at IS NULL
           UNION SELECT id FROM mail WHERE status IN ('pending','delivering')
         )`,
      ).get()?.n);
      waits = Number(db.prepare(`SELECT COUNT(*) n FROM waits WHERE expires_at > ?`).get(Date.now())?.n);
    } catch (error) {
      throw new HandoffCutoverError('HANDOFF_MAILBOX_VERIFY_FAILED',
        'The mailbox delivery and wait ledger could not be read.', { cause: error });
    }
    if (!Number.isSafeInteger(unconfirmed) || !Number.isSafeInteger(waits) || unconfirmed < 0 || waits < 0) {
      throw new HandoffCutoverError('HANDOFF_MAILBOX_VERIFY_FAILED', 'The delivery or wait count could not be verified.');
    }
    if (unconfirmed > 0 || waits > 0) {
      throw new HandoffCutoverError('HANDOFF_WORK_IN_FLIGHT',
        `The mailbox still holds ${unconfirmed} unconfirmed delivery(ies), including pending or delivering mail,` +
        ` and ${waits} active blocking wait(s); hand off or resolve them before the offline cutover.`);
    }
    return { deliveries: unconfirmed, waits };
  }

  // Complete read-only verification of the canonical mailbox. The engine
  // never writes it: no DDL, no row change, no PRAGMA change, no sidecar
  // deletion, no backup restore. A paused run policy and no in-flight work
  // are required, or the step reports and refuses.
  function inspectVerifiedMailbox() {
    const stat = requirePlainFile(mailboxPath, 'canonical mailbox database');
    const identity = identityOf(stat, 'canonical mailbox database');
    requirePlainSidecars(mailboxPath, 'canonical mailbox database');
    let db;
    try {
      db = new DatabaseSync(mailboxPath, { readOnly: true });
    } catch (error) {
      throw new HandoffCutoverError('HANDOFF_MAILBOX_UNREADABLE',
        'The canonical mailbox could not be opened read-only. Let SQLite settle the stopped writers and retry.', { cause: error });
    }
    try {
      const version = readSchemaVersion(db);
      if (version !== 2) {
        throw new HandoffCutoverError('HANDOFF_UNSUPPORTED_SCHEMA',
          `The canonical mailbox is schema version ${version}; the handoff cutover requires the exact adopted schema-2 mailbox.`);
      }
      requireCatalog(db, 2);
      let mode;
      try {
        mode = makeRunMode(db).read();
      } catch (error) {
        throw new HandoffCutoverError('HANDOFF_MAILBOX_VERIFY_FAILED',
          `The mailbox run mode could not be read: ${error?.message ?? error}`, { cause: error });
      }
      if (mode.mode !== 'paused') {
        throw new HandoffCutoverError('HANDOFF_NOT_PAUSED',
          `The mailbox run mode is "${mode.mode}"; the handoff cutover requires a ready paused mailbox. ` +
          'Pause it through the operator path and retry; no state was changed.');
      }
      const quiescent = requireQuiescentWork(db);
      const fingerprint = fingerprintMailbox(db);
      return { identity, fingerprint, mode: mode.mode, quiescent };
    } catch (error) {
      if (error instanceof HandoffCutoverError) throw error;
      throw new HandoffCutoverError('HANDOFF_MAILBOX_VERIFY_FAILED',
        `The canonical mailbox failed its complete typed fingerprint validation: ${error?.message ?? error}`, { cause: error });
    } finally {
      try { db.close(); } catch { /* the failure above is the original one */ }
    }
  }

  // The original 0.4 activation permit: never written, never weakened. Its
  // exact byte digest is part of the sealed plan, and it must still bind the
  // exact 0.4 release manifest to this exact mailbox file.
  function inspectActivationPermit() {
    let stat;
    try {
      stat = requirePlainFile(activationPermitPath, 'original activation permit');
    } catch (error) {
      throw new HandoffCutoverError('HANDOFF_ACTIVATION_PERMIT',
        'The original 0.4 activation permit is missing or not a plain file; the rollback path it protects is not ' +
        'reconcilable. Nothing was changed.', { cause: error });
    }
    if (stat.size === 0 || stat.size > 4096) {
      throw new HandoffCutoverError('HANDOFF_ACTIVATION_PERMIT',
        'The original 0.4 activation permit is not the published size; nothing was changed.');
    }
    let permit;
    try {
      permit = readActivationPermit({ directory: mailboxDirectory, packageSha256: SUPERVISION_BASELINE_MANIFEST_SHA256 });
    } catch (error) {
      throw new HandoffCutoverError('HANDOFF_ACTIVATION_PERMIT',
        'The original 0.4 activation permit is missing or invalid; the rollback path it protects is not reconcilable. ' +
        'Nothing was changed.', { cause: error });
    }
    return { digest: fileDigest(activationPermitPath), permit };
  }

  function requireActivationPermitIntact(intent) {
    if (fileDigest(activationPermitPath) !== intent.activationPermitSha256) {
      throw new HandoffCutoverError('HANDOFF_ACTIVATION_PERMIT',
        'The original activation.json bytes changed since the plan was sealed; it must stay byte-identical. ' +
        'The artifacts are retained for examination.');
    }
    const permit = readActivationPermit({ directory: mailboxDirectory, packageSha256: SUPERVISION_BASELINE_MANIFEST_SHA256 });
    requireSameIdentity(permit.mailboxIdentity, intent.mailboxIdentity, 'The activation permit mailbox');
  }

  // Both permits of the installed 0.5.0 profile, cross-checked against the
  // one exact physical mailbox identity: the intact 0.4 activation permit
  // and the supervision permit that must pin the exact 0.5.0 baseline
  // package, the activation permit bytes and this exact mailbox.
  function inspectPermits(mailboxIdentity) {
    const activation = inspectActivationPermit();
    let record;
    try {
      record = readProductionSupervisionPermit({ directory: mailboxDirectory, packageSha256: HANDOFF_BASELINE_MANIFEST_SHA256 });
    } catch (error) {
      throw new HandoffCutoverError('HANDOFF_PERMIT',
        'The installed supervision permit is missing or does not pin the exact 0.5.0 baseline package; ' +
        'nothing was changed.', { cause: error });
    }
    requireSameIdentity(record.mailboxIdentity, mailboxIdentity, 'The supervision permit mailbox');
    requireSameIdentity(activation.permit.mailboxIdentity, mailboxIdentity, 'The activation permit mailbox');
    if (activation.digest !== record.activationPermitSha256) {
      throw new HandoffCutoverError('HANDOFF_PERMIT',
        'The installed supervision permit does not pin the intact activation permit bytes; nothing was changed.');
    }
    return { activation, supervision: { record, digest: fileDigest(permitPath) } };
  }

  // A supervision grant is never a cutover input in this keyless lane: its
  // owner reconciles it first, and both actions refuse while one exists.
  function requireGrantAbsent(phase) {
    if (lstatSync(grantPath, { throwIfNoEntry: false })) {
      throw new HandoffCutoverError('HANDOFF_GRANT_PRESENT',
        `A supervision grant is already present in the mailbox directory (${phase}); this keyless cutover never ` +
        'activates, supersedes or archives an existing grant. Reconcile it through its owning control first.');
    }
  }

  // At a clean baseline with no sealed plan, only a permit pinning this exact
  // handoff candidate makes the state undecidable. Any other foreign or
  // unknown bytes are refused by the permit readers below with their exact
  // codes, never guessed at.
  function requireBaselinePermitOnly() {
    const peek = peekPermit();
    if (peek.present && peek.pins === 'handoff-0.5.1') {
      throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
        'A supervision permit pinning the handoff candidate is published without a sealed plan; ' +
        'the state cannot be decided. Stop and reconcile.');
    }
  }

  // The sealed 0.5.0 permit record: the retained exact bytes when the swap
  // already ran, otherwise the live permit must still hold them.
  function sealedPermitRecord(intent) {
    const retained = permitRetainedFor(intent.planId);
    if (lstatSync(retained, { throwIfNoEntry: false })) {
      requirePlainFile(retained, 'retained supervision permit');
      const bytes = readFileSync(retained);
      if (sha(bytes) !== intent.supervisionPermitSha256) {
        throw new HandoffCutoverError('HANDOFF_PERMIT_CONFLICT',
          'The retained supervision permit bytes do not match the sealed plan; stop and reconcile.');
      }
      return JSON.parse(bytes.toString('utf8'));
    }
    if (!lstatSync(permitPath, { throwIfNoEntry: false })) {
      throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
        'Neither a live supervision permit nor the retained plan bytes exist; the state cannot be decided. Stop and reconcile.');
    }
    const bytes = readFileSync(permitPath);
    if (sha(bytes) !== intent.supervisionPermitSha256) {
      throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
        'The live supervision permit does not hold the sealed plan bytes and no retained copy exists; stop and reconcile.');
    }
    return JSON.parse(bytes.toString('utf8'));
  }

  // The new 0.5.1 permit bytes: the canonical permit of the same record with
  // only packageSha256 replaced. Every other field and the whole action of
  // the permit are preserved identically.
  const newPermitBytesOf = intent => canonicalProductionSupervisionPermit({
    ...sealedPermitRecord(intent), packageSha256: expectedManifestSha256,
  });

  // Classify the live permit against the sealed plan. Unknown or foreign
  // bytes are refused, never guessed at.
  function permitState(intent) {
    const temporary = permitTemporaryFor(intent.planId);
    const tmpStat = lstatSync(temporary, { bigint: true, throwIfNoEntry: false });
    const liveStat = lstatSync(permitPath, { bigint: true, throwIfNoEntry: false });
    if (liveStat && tmpStat && liveStat.isFile() && tmpStat.isFile() &&
      liveStat.nlink === 2n && tmpStat.nlink === 2n &&
      liveStat.dev === tmpStat.dev && liveStat.ino === tmpStat.ino) {
      if (!readFileSync(permitPath).equals(newPermitBytesOf(intent))) {
        throw new HandoffCutoverError('HANDOFF_PERMIT_CONFLICT',
          'The interrupted publication pair holds unknown bytes; stop and reconcile.');
      }
      return { kind: 'pair' };
    }
    if (liveStat && (liveStat.isSymbolicLink() || !liveStat.isFile() || liveStat.nlink !== 1n)) {
      throw new HandoffCutoverError('HANDOFF_PERMIT_NOT_PLAIN',
        'The live supervision permit is not one plain, nonlinked file; stop and reconcile.');
    }
    if (tmpStat && (tmpStat.isSymbolicLink() || !tmpStat.isFile() || tmpStat.nlink !== 1n)) {
      throw new HandoffCutoverError('HANDOFF_PERMIT_NOT_PLAIN',
        'The supervision permit staging file is not one plain, nonlinked file; stop and reconcile.');
    }
    if (!liveStat) {
      if (!lstatSync(permitRetainedFor(intent.planId), { throwIfNoEntry: false })) {
        throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
          'No live supervision permit and no retained plan bytes exist; the state cannot be decided. Stop and reconcile.');
      }
      return { kind: 'missing' };
    }
    const bytes = readFileSync(permitPath);
    const digest = sha(bytes);
    if (digest === intent.supervisionPermitSha256) {
      readProductionSupervisionPermit({ directory: mailboxDirectory, packageSha256: HANDOFF_BASELINE_MANIFEST_SHA256 });
      return { kind: 'baseline' };
    }
    if (digest === sha(newPermitBytesOf(intent))) {
      readProductionSupervisionPermit({ directory: mailboxDirectory, packageSha256: expectedManifestSha256 });
      if (!lstatSync(permitRetainedFor(intent.planId), { throwIfNoEntry: false })) {
        throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
          'The 0.5.1 permit is live without its retained 0.5.0 bytes; the exact old permit cannot be restored. Stop and reconcile.');
      }
      return { kind: 'candidate' };
    }
    throw new HandoffCutoverError('HANDOFF_PERMIT_UNKNOWN',
      'The live supervision permit holds unknown bytes; it is never overwritten. Stop and reconcile. ' +
      'The artifacts are retained for examination.');
  }

  // Best-effort read-only peek for state reports.
  function peekPermit() {
    if (!lstatSync(permitPath, { throwIfNoEntry: false })) return { present: false };
    try {
      readProductionSupervisionPermit({ directory: mailboxDirectory, packageSha256: HANDOFF_BASELINE_MANIFEST_SHA256 });
      return { present: true, pins: 'baseline-0.5.0' };
    } catch { /* try the candidate pin */ }
    try {
      readProductionSupervisionPermit({ directory: mailboxDirectory, packageSha256: expectedManifestSha256 });
      return { present: true, pins: 'handoff-0.5.1' };
    } catch { /* reported as unknown */ }
    return { present: true, pins: 'unknown' };
  }

  function peekPlugin() {
    if (!lstatSync(pluginDirectory, { throwIfNoEntry: false })) return 'absent';
    try {
      verifyBaselinePlugin();
      return 'baseline-0.5.0';
    } catch { /* try the candidate */ }
    try {
      verifyInstalledCandidate();
      return 'handoff-0.5.1';
    } catch { /* reported as unknown */ }
    return 'unknown';
  }

  // ------------------------------------------------------------------ intent

  const stablePlanOf = (action, intent, fingerprint) => ({
    action,
    version: 1,
    pluginDirectory,
    packageDirectory: packageRoot,
    packageSha256: expectedManifestSha256,
    baselineManifestSha256: HANDOFF_BASELINE_MANIFEST_SHA256,
    mailboxIdentity: { dev: intent.mailboxIdentity.dev, ino: intent.mailboxIdentity.ino },
    activationPermitSha256: intent.activationPermitSha256,
    supervisionPermitSha256: intent.supervisionPermitSha256,
    // The approval binds the exact current logical content of the mailbox:
    // changed rows on the same file identity cannot reuse an earlier approval.
    fingerprint,
  });

  const approvalOf = (action, intent, fingerprint) => sha(JSON.stringify(stablePlanOf(action, intent, fingerprint)));

  function validateSealedFingerprint(fingerprint, label) {
    if (!isPlainObject(fingerprint) || fingerprint.version !== 2 || !HEX64.test(fingerprint.sha256 ?? '') ||
      !Array.isArray(fingerprint.schema) || !Array.isArray(fingerprint.tables) ||
      fingerprint.schema.some(item => !isPlainObject(item) || typeof item.name !== 'string' ||
        typeof item.type !== 'string' || typeof item.table !== 'string' || !HEX64.test(item.sha256 ?? '')) ||
      fingerprint.tables.some(item => !isPlainObject(item) || typeof item.name !== 'string' ||
        !Number.isSafeInteger(item.rows) || item.rows < 0 || !HEX64.test(item.sha256 ?? ''))) {
      throw new HandoffCutoverError('HANDOFF_INTENT_DAMAGED',
        `The sealed ${label} does not hold an exact schema-2 logical fingerprint.`);
    }
    return true;
  }

  function readSealedIntent() {
    if (!lstatSync(intentPath, { throwIfNoEntry: false })) return null;
    requirePlainFile(intentPath, 'sealed handoff cutover intent');
    let intent;
    try {
      intent = JSON.parse(readFileSync(intentPath, 'utf8'));
    } catch (error) {
      throw new HandoffCutoverError('HANDOFF_INTENT_DAMAGED',
        'The sealed handoff cutover intent could not be parsed; the artifacts are retained for examination.', { cause: error });
    }
    exactKeys(intent, INTENT_KEYS, 'sealed handoff cutover intent');
    if (intent.type !== INTENT_TYPE || intent.version !== 1 || !UUID_V4.test(intent.planId) ||
      !Number.isSafeInteger(intent.createdAt) || intent.createdAt <= 0 ||
      !isAbsolute(intent.pluginDirectory) || !isAbsolute(intent.packageDirectory) || !isAbsolute(intent.mailboxPath) ||
      !HEX64.test(intent.packageSha256) || intent.packageSha256 !== expectedManifestSha256 ||
      !HEX64.test(intent.baselineManifestSha256) || intent.baselineManifestSha256 !== HANDOFF_BASELINE_MANIFEST_SHA256) {
      throw new HandoffCutoverError('HANDOFF_INTENT_DAMAGED', 'The sealed handoff cutover intent is not the exact version-1 shape.');
    }
    if (!isPlainObject(intent.original) || !HEX64.test(intent.original.digest ?? '') ||
      !isPlainObject(intent.original.fingerprint) ||
      !isPlainObject(intent.mailboxIdentity) ||
      typeof intent.mailboxIdentity.dev !== 'string' || !DECIMAL_ID.test(intent.mailboxIdentity.dev) ||
      typeof intent.mailboxIdentity.ino !== 'string' || !DECIMAL_ID.test(intent.mailboxIdentity.ino) ||
      !HEX64.test(intent.activationPermitSha256 ?? '') || !HEX64.test(intent.supervisionPermitSha256 ?? '')) {
      throw new HandoffCutoverError('HANDOFF_INTENT_DAMAGED',
        'The sealed handoff cutover intent does not hold exact identity and fingerprint proofs.');
    }
    validateSealedFingerprint(intent.original.fingerprint, 'handoff cutover intent');
    return intent;
  }

  // One-flushed sealed intent: a single exclusive write, flushed once, then
  // read back and verified before any code or permit swap happens.
  function sealIntent(intent) {
    const bytes = `${JSON.stringify(intent)}\n`;
    let fd;
    try {
      fd = openSync(intentPath, 'wx');
    } catch (error) {
      throw new HandoffCutoverError('HANDOFF_INTENT_EXISTS',
        'The handoff cutover intent already exists; a new plan was never sealed. Roll the sealed plan back with its recorded approval.', { cause: error });
    }
    try {
      if (writeSync(fd, bytes) !== Buffer.byteLength(bytes)) throw new Error('Incomplete durable intent write.');
      fsyncSync(fd);
    } catch (error) {
      throw new HandoffCutoverError('HANDOFF_INTENT_WRITE',
        'The handoff cutover intent could not be flushed durably.', { cause: error });
    } finally {
      try { closeSync(fd); } catch { /* the flush itself already succeeded or failed */ }
    }
    const sealed = readSealedIntent();
    if (JSON.stringify(sealed) !== JSON.stringify(intent)) {
      throw new HandoffCutoverError('HANDOFF_INTENT_WRITE',
        'The sealed handoff cutover intent did not read back identically; the artifacts are retained for examination.');
    }
  }

  const buildIntentDocument = (_baseline, mailbox, permits) => ({
    type: INTENT_TYPE,
    version: 1,
    planId: randomUUID(),
    createdAt: Date.now(),
    pluginDirectory,
    packageDirectory: packageRoot,
    packageSha256: expectedManifestSha256,
    baselineManifestSha256: HANDOFF_BASELINE_MANIFEST_SHA256,
    mailboxPath,
    mailboxIdentity: { dev: mailbox.identity.dev, ino: mailbox.identity.ino },
    original: { digest: fileDigest(mailboxPath), fingerprint: mailbox.fingerprint },
    activationPermitSha256: permits.activation.digest,
    supervisionPermitSha256: permits.supervision.digest,
  });

  // ---------------------------------------------------------------- boundary

  function boundary(boundaryName, status, planId, evidence) {
    const record = {
      type: 'boundary', boundary: boundaryName, status, planId,
      at: Date.now(), evidence: isPlainObject(evidence) ? evidence : null,
    };
    appendJournalRecord(journalPath, record, { create: !lstatSync(journalPath, { throwIfNoEntry: false }) });
    if (onBoundary) onBoundary(boundaryName, Object.freeze({ ...record }));
  }

  // The journal is append-only evidence and may hold records of several
  // sequential plans; boundary states of one plan filter by its identifier.
  function boundaryStates(planId) {
    const states = {};
    for (const record of loadJournalRecords(journalPath)) {
      if (record.planId === planId) states[record.boundary] = record.status;
    }
    return states;
  }

  function inspectPreservedTree(target, label) {
    const stack = [target];
    while (stack.length) {
      const current = stack.pop();
      const info = lstatSync(current, { throwIfNoEntry: false });
      if (!info) continue;
      if (info.isSymbolicLink()) {
        throw new HandoffCutoverError('HANDOFF_CONFLICTING_ARTIFACTS',
          `${label} holds a link; refusing to move it: ${current}`);
      }
      if (info.isDirectory()) {
        for (const entry of readdirSync(current, { withFileTypes: true })) stack.push(join(current, entry.name));
      } else if (!info.isFile() || info.nlink !== 1) {
        throw new HandoffCutoverError('HANDOFF_CONFLICTING_ARTIFACTS', `${label} holds a non-plain object: ${current}`);
      }
    }
  }

  // Copy the verified candidate tree into a fresh same-volume staging
  // directory under the durable work directory, outside plugin discovery.
  // Every copied file is flushed before the atomic rename.
  function stagePackage(planId) {
    const stage = stageFor(planId);
    if (lstatSync(stage, { throwIfNoEntry: false })) throw new HandoffCutoverError('HANDOFF_AMBIGUOUS', 'The proposed stage already exists; no existing bytes were replaced.');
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
          throw new HandoffCutoverError('HANDOFF_PACKAGE_INVENTORY', `The handoff candidate holds a link: ${childRel}`);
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

  // 1) Stage the verified candidate outside plugin discovery, before any
  //    destructive step. Idempotent: an existing staged tree is re-verified
  //    byte-for-byte, and no new stage is created once the candidate is
  //    already installed.
  function ensureCodeStaged(intent) {
    requireNoForeignActiveTrees(intent.planId);
    requireOffline();
    boundary('code-staged', 'red', intent.planId, { packageSha256: expectedManifestSha256 });
    fenceMailbox(intent, intent.original.fingerprint);
    const stage = stageFor(intent.planId);
    if (lstatSync(stage, { throwIfNoEntry: false })) {
      requirePlainDirectory(stage, 'handoff staging directory');
      verifyPackageTree(stage, candidateExpectation, 'staged handoff candidate');
    } else if (!(lstatSync(pluginDirectory, { throwIfNoEntry: false }) &&
                 lstatSync(retainedFor(intent.planId), { throwIfNoEntry: false }))) {
      const staged = stagePackage(intent.planId);
      const stagedShape = verifyPackageTree(staged, candidateExpectation, 'staged handoff candidate');
      syncDirectoryBestEffort(workDirectory);
      boundary('code-staged', 'green', intent.planId, {
        packageSha256: expectedManifestSha256, files: stagedShape.files, staged: basename(staged),
      });
      return;
    }
    syncDirectoryBestEffort(workDirectory);
    boundary('code-staged', 'green', intent.planId, { packageSha256: expectedManifestSha256, resumed: true });
  }

  // 2) Retire the exact 0.5.0 baseline to its retained tree under the durable
  //    work directory, outside plugin discovery. The retained tree is the
  //    only source rollback may ever restore. Idempotent.
  function ensureBaselineRetired(intent) {
    requireNoForeignActiveTrees(intent.planId);
    requireOffline();
    boundary('baseline-retired', 'red', intent.planId, { baselineManifestSha256: HANDOFF_BASELINE_MANIFEST_SHA256 });
    const retained = retainedFor(intent.planId);
    const live = lstatSync(pluginDirectory, { throwIfNoEntry: false });
    if (live) requirePlainDirectory(pluginDirectory, 'installed plugin directory');
    let kind = null, baselineError = null, candidateError = null;
    if (live) {
      try {
        verifyBaselinePlugin();
        kind = 'baseline';
      } catch (error) {
        baselineError = error;
        try {
          verifyInstalledCandidate();
          kind = 'candidate';
        } catch (error2) {
          candidateError = error2;
        }
      }
      if (!kind) {
        throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
          'The installed plugin tree is neither the exact 0.5.0 baseline nor the exact handoff candidate; ' +
          'stop and reconcile. The artifacts are retained for examination.',
          { cause: candidateError ?? baselineError });
      }
    }
    if (kind === 'baseline') {
      if (lstatSync(retained, { throwIfNoEntry: false })) {
        throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
          'Both the live 0.5.0 plugin directory and its retained baseline exist; the state cannot be decided. Stop and reconcile.');
      }
      fenceMailbox(intent, intent.original.fingerprint);
      renameSync(pluginDirectory, retained);
      syncDirectoryBestEffort(pluginsRoot);
      verifyPackageTree(retained, baselineExpectation, 'retained 0.5.0 baseline package');
      if (lstatSync(pluginDirectory, { throwIfNoEntry: false })) {
        throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
          'The live plugin directory still exists after retirement; the state cannot be decided.');
      }
      boundary('baseline-retired', 'green', intent.planId, {
        baselineManifestSha256: HANDOFF_BASELINE_MANIFEST_SHA256, retained: basename(retained),
      });
      return;
    }
    // Either the candidate is already installed, or the live directory is
    // absent and only the exact retained baseline may complete the return.
    if (!lstatSync(retained, { throwIfNoEntry: false })) {
      throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
        'The handoff candidate is installed without its retained 0.5.0 baseline; the exact code cannot be returned. Stop and reconcile.');
    }
    requirePlainDirectory(retained, 'retained 0.5.0 baseline package');
    verifyPackageTree(retained, baselineExpectation, 'retained 0.5.0 baseline package');
    boundary('baseline-retired', 'green', intent.planId, {
      baselineManifestSha256: HANDOFF_BASELINE_MANIFEST_SHA256, resumed: true,
    });
  }

  // 3) Install the verified candidate through one atomic same-volume rename;
  //    re-read full hashes after the rename. Idempotent.
  function ensureCodeInstalled(intent) {
    requireNoForeignActiveTrees(intent.planId);
    if (lstatSync(pluginDirectory, { throwIfNoEntry: false })) {
      requirePlainDirectory(pluginDirectory, 'installed plugin directory');
      verifyInstalledCandidate();
      boundary('code-installed', 'green', intent.planId, { packageSha256: expectedManifestSha256, resumed: true });
      return;
    }
    if (!lstatSync(retainedFor(intent.planId), { throwIfNoEntry: false })) {
      throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
        'The 0.5.0 baseline has not been retired; the candidate cannot be installed. Stop and reconcile.');
    }
    const stage = stageFor(intent.planId);
    if (!lstatSync(stage, { throwIfNoEntry: false })) {
      throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
        'The staged handoff candidate is missing; the state cannot be decided. Stop and reconcile.');
    }
    requirePlainDirectory(stage, 'handoff staging directory');
    verifyPackageTree(stage, candidateExpectation, 'staged handoff candidate');
    requireOffline();
    boundary('code-installed', 'red', intent.planId, { packageSha256: expectedManifestSha256 });
    fenceMailbox(intent, intent.original.fingerprint);
    renameSync(stage, pluginDirectory);
    syncDirectoryBestEffort(pluginsRoot);
    const installed = verifyInstalledCandidate();
    boundary('code-installed', 'green', intent.planId, {
      packageSha256: expectedManifestSha256, files: installed.files, guiSha256: installed.guiSha256,
    });
  }

  // --------------------------------------------------------------- the permit

  // Publication uses a no-replace link from a flushed temporary file. If the
  // process dies before removing the temporary link, the two exact owned
  // names identify one file; both the forward resume and the rollback
  // normalize the pair before anything else touches the permit.
  function isPermitPublicationPair(intent) {
    const permitBytes = newPermitBytesOf(intent);
    const temporary = permitTemporaryFor(intent.planId);
    const a = lstatSync(temporary, { bigint: true, throwIfNoEntry: false });
    const b = lstatSync(permitPath, { bigint: true, throwIfNoEntry: false });
    if (!a || !b || a.nlink !== 2n || b.nlink !== 2n || a.dev !== b.dev || a.ino !== b.ino ||
      !a.isFile() || !b.isFile() || a.size > 4096n) return false;
    return key(realpathSync(temporary)) === key(temporary) && key(realpathSync(permitPath)) === key(permitPath) &&
      readFileSync(temporary).equals(permitBytes) && readFileSync(permitPath).equals(permitBytes);
  }

  // 4) Swap the permit last, only over the verified completed code cutover:
  //    retain the exact old permit bytes first (one atomic rename), then
  //    publish the canonical 0.5.1 permit through a flushed no-replace
  //    link. Idempotent across every interruption point.
  function ensurePermitPublished(intent) {
    const state = permitState(intent);
    if (state.kind === 'candidate' || state.kind === 'pair') {
      if (state.kind === 'pair') {
        const temporary = permitTemporaryFor(intent.planId);
        fenceMailbox(intent, intent.original.fingerprint);
        if (!isPermitPublicationPair(intent)) {
          throw new HandoffCutoverError('HANDOFF_PERMIT_CONFLICT', 'The interrupted publication pair changed.');
        }
        unlinkSync(temporary); // Only the duplicate name, not the permit bytes.
        syncDirectoryBestEffort(mailboxDirectory);
      }
      verifyCompletedState(intent);
      if (boundaryStates(intent.planId)['permit-published'] !== 'green') {
        boundary('permit-published', 'green', intent.planId, {
          permitDigest: sha(newPermitBytesOf(intent)), packageSha256: expectedManifestSha256, resumed: true,
        });
      }
      return { published: true };
    }
    if (state.kind === 'baseline' && lstatSync(permitRetainedFor(intent.planId), { throwIfNoEntry: false })) {
      throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
        'Both the live 0.5.0 permit and its retained copy exist; the state cannot be decided. Stop and reconcile.');
    }
    // Prerequisites re-read fresh: exact candidate code, byte-identical
    // activation permit, same-mailbox exact identity, unchanged sealed
    // logical content, still paused, no grant.
    verifyInstalledCandidate();
    requireActivationPermitIntact(intent);
    const stat = requirePlainFile(mailboxPath, 'canonical mailbox database');
    requireSameIdentity(identityOf(stat, 'canonical mailbox database'), intent.mailboxIdentity, 'The canonical mailbox');
    const mailbox = inspectVerifiedMailbox();
    if (mailbox.fingerprint.sha256 !== intent.original.fingerprint.sha256) {
      throw new HandoffCutoverError('HANDOFF_BASELINE_CHANGED',
        'The schema-2 mailbox no longer matches the complete logical fingerprint sealed in the intent; stop and reconcile.');
    }
    requireGrantAbsent('publication');
    const permitBytes = newPermitBytesOf(intent);
    const temporary = permitTemporaryFor(intent.planId);
    const retained = permitRetainedFor(intent.planId);
    if (lstatSync(temporary, { throwIfNoEntry: false })) {
      requirePlainFile(temporary, 'supervision permit staging file');
      if (!readFileSync(temporary).equals(permitBytes)) {
        throw new HandoffCutoverError('HANDOFF_AMBIGUOUS', 'The permit staging file holds unknown bytes and was retained.');
      }
    } else {
      let fd;
      try {
        fd = openSync(temporary, 'wx');
      } catch (error) {
        throw new HandoffCutoverError('HANDOFF_PERMIT_WRITE',
          'The supervision permit staging file could not be created.', { cause: error });
      }
      try {
        if (writeSync(fd, permitBytes) !== permitBytes.length) throw new Error('Incomplete permit write.');
        fsyncSync(fd);
      } catch (error) {
        throw new HandoffCutoverError('HANDOFF_PERMIT_WRITE',
          'The supervision permit could not be flushed durably.', { cause: error });
      } finally {
        try { closeSync(fd); } catch { /* the flush itself already succeeded or failed */ }
      }
    }
    requireOffline();
    boundary('permit-published', 'red', intent.planId, { packageSha256: expectedManifestSha256 });
    fenceMailbox(intent, intent.original.fingerprint);
    // Retain the exact old permit bytes first: one atomic rename keeps the
    // exact bytes and file identity for the same-file rollback.
    if (lstatSync(retained, { throwIfNoEntry: false })) {
      if (fileDigest(retained) !== intent.supervisionPermitSha256) {
        throw new HandoffCutoverError('HANDOFF_PERMIT_CONFLICT', 'The retained permit bytes do not match the sealed plan.');
      }
      if (lstatSync(permitPath, { throwIfNoEntry: false })) {
        throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
          'Both the retained permit and a live permit exist; the state cannot be decided. Stop and reconcile.');
      }
    } else {
      const before = fileDigest(permitPath);
      if (before !== intent.supervisionPermitSha256) {
        throw new HandoffCutoverError('HANDOFF_PERMIT_CONFLICT', 'The live permit changed before the swap; nothing was published.');
      }
      renameSync(permitPath, retained);
      syncDirectoryBestEffort(mailboxDirectory);
      syncDirectoryBestEffort(workDirectory);
      if (fileDigest(retained) !== before) {
        throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
          'The retained supervision permit does not hold the exact retained bytes; stop and reconcile.');
      }
    }
    fenceMailbox(intent, intent.original.fingerprint);
    if (lstatSync(permitPath, { throwIfNoEntry: false })) {
      throw new HandoffCutoverError('HANDOFF_PERMIT_CONFLICT', 'A permit appeared during publication; nothing was overwritten.');
    }
    requirePlainFile(temporary, 'supervision permit staging file');
    if (!readFileSync(temporary).equals(permitBytes)) {
      throw new HandoffCutoverError('HANDOFF_PERMIT_CONFLICT', 'The staged permit changed before publication. Nothing was published.');
    }
    try { linkSync(temporary, permitPath); }
    catch (error) {
      if (error?.code === 'EEXIST') throw new HandoffCutoverError('HANDOFF_PERMIT_CONFLICT', 'A published permit already exists. Nothing was overwritten.', { cause: error });
      throw error;
    }
    syncDirectoryBestEffort(mailboxDirectory);
    if (!isPermitPublicationPair(intent)) throw new HandoffCutoverError('HANDOFF_PERMIT_CONFLICT', 'The two publication links do not match the exact sealed permit.');
    unlinkSync(temporary); // Only the duplicate name, not the permit bytes.
    syncDirectoryBestEffort(mailboxDirectory);
    readProductionSupervisionPermit({ directory: mailboxDirectory, packageSha256: expectedManifestSha256 });
    verifyCompletedState(intent);
    boundary('permit-published', 'green', intent.planId, {
      permitDigest: sha(permitBytes), packageSha256: expectedManifestSha256,
      previousPermitSha256: intent.supervisionPermitSha256,
    });
    return { published: true };
  }

  // After the swap: the completed cutover is re-verified by inventory,
  // identity, both permits and the unchanged sealed logical fingerprint. The
  // engine itself never resumes or re-admits anything.
  function verifyCompletedState(intent) {
    verifyInstalledCandidate();
    const stat = requirePlainFile(mailboxPath, 'canonical mailbox database');
    requireSameIdentity(identityOf(stat, 'canonical mailbox database'), intent.mailboxIdentity, 'The permitted mailbox');
    requireActivationPermitIntact(intent);
    if (permitState(intent).kind !== 'candidate') {
      throw new HandoffCutoverError('HANDOFF_PERMIT_CONFLICT',
        'The published supervision permit is not this plan\'s 0.5.1 permit; stop and reconcile.');
    }
    const mailbox = inspectVerifiedMailbox();
    if (mailbox.fingerprint.sha256 !== intent.original.fingerprint.sha256) {
      throw new HandoffCutoverError('HANDOFF_BASELINE_CHANGED',
        'The mailbox no longer matches the complete logical fingerprint sealed in the intent; stop and reconcile.');
    }
  }

  // ----------------------------------------------------- conservative return

  // The current paused mailbox, whatever legitimate work the 0.5.1 runtime
  // recorded: same exact file identity, schema 2 with the supported catalog,
  // paused, no in-flight work, intact original activation permit. Added and
  // updated rows are accepted as the latest state; nothing is restored and no
  // historical preservation is claimed from the sealed fingerprint here. The
  // engine compares the latest full logical fingerprint immediately around
  // the rollback to prove the rollback itself wrote nothing.
  function verifyCurrentMailbox(intent) {
    const mailbox = inspectVerifiedMailbox();
    requireSameIdentity(mailbox.identity, intent.mailboxIdentity, 'The canonical mailbox');
    requireActivationPermitIntact(intent);
    return mailbox;
  }

  function fenceMailbox(intent, fingerprint) {
    requireOffline();
    const current = verifyCurrentMailbox(intent);
    if (current.fingerprint.sha256 !== fingerprint.sha256) {
      throw new HandoffCutoverError('HANDOFF_BASELINE_CHANGED', 'The mailbox changed during the offline switch. Stop and reconcile before moving more code.');
    }
    requireOffline();
  }

  // Return the exact retained 0.5.0 code to the live plugin directory.
  // Unknown installed bytes are refused, never moved blind; the installed
  // candidate is retained as a rejected- evidence tree, never deleted.
  function ensureBaselineReturned(intent, fence) {
    const retained = retainedFor(intent.planId);
    const rejected = rejectedFor(intent.planId);
    const pluginPresent = lstatSync(pluginDirectory, { throwIfNoEntry: false });
    if (pluginPresent) {
      requirePlainDirectory(pluginDirectory, 'installed plugin directory');
      let kind = null, baselineError = null, candidateError = null;
      try {
        verifyBaselinePlugin();
        kind = 'baseline';
      } catch (error) {
        baselineError = error;
        try {
          verifyInstalledCandidate();
          kind = 'candidate';
        } catch (error2) {
          candidateError = error2;
        }
      }
      if (!kind) {
        throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
          'The installed plugin tree is neither the exact 0.5.0 baseline nor the exact handoff candidate; ' +
          'stop and reconcile. The artifacts are retained for examination.',
          { cause: candidateError ?? baselineError });
      }
      if (kind === 'baseline') {
        if (lstatSync(retained, { throwIfNoEntry: false })) {
          throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
            'Both the live 0.5.0 plugin directory and its retained baseline exist; the state cannot be decided. Stop and reconcile.');
        }
        return { action: 'none', rejected: lstatSync(rejected, { throwIfNoEntry: false }) ? rejected : null };
      }
      if (!lstatSync(retained, { throwIfNoEntry: false })) {
        throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
          'The handoff candidate is installed without its retained 0.5.0 baseline; the exact code cannot be returned. Stop and reconcile.');
      }
      requirePlainDirectory(retained, 'retained 0.5.0 baseline package');
      verifyPackageTree(retained, baselineExpectation, 'retained 0.5.0 baseline package');
      if (lstatSync(rejected, { throwIfNoEntry: false })) {
        throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
          'The rollback evidence destination already exists. The installed code and retained evidence were left in place. Stop and reconcile.');
      }
      requireOffline();
      boundary('baseline-returned', 'red', intent.planId, { rejected: basename(rejected) });
      fence();
      renameSync(pluginDirectory, rejected);
      fence();
      renameSync(retained, pluginDirectory);
      syncDirectoryBestEffort(pluginsRoot);
      verifyBaselinePlugin();
      boundary('baseline-returned', 'green', intent.planId, {
        rejected: basename(rejected), baselineManifestSha256: HANDOFF_BASELINE_MANIFEST_SHA256,
      });
      return { action: 'returned', rejected };
    }
    // The live plugin directory is absent: an interruption between the two
    // renames of the retirement or of the return itself. Only the exact
    // retained baseline may complete it.
    if (!lstatSync(retained, { throwIfNoEntry: false })) {
      throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
        'The live plugin directory is missing and no retained 0.5.0 baseline exists; the state cannot be decided. Stop and reconcile.');
    }
    requirePlainDirectory(retained, 'retained 0.5.0 baseline package');
    verifyPackageTree(retained, baselineExpectation, 'retained 0.5.0 baseline package');
    requireOffline();
    boundary('baseline-returned', 'red', intent.planId, { recovered: true });
    fence();
    renameSync(retained, pluginDirectory);
    syncDirectoryBestEffort(pluginsRoot);
    verifyBaselinePlugin();
    boundary('baseline-returned', 'green', intent.planId, { recovered: true });
    return { action: 'returned', rejected: lstatSync(rejected, { throwIfNoEntry: false }) ? rejected : null };
  }

  // Read-only precheck of everything ensurePermitRestored would touch: a
  // permit that is present but not exactly this plan's, or a staging file
  // with unknown bytes, must stop the rollback before any code moves.
  function precheckPermitForRestore(intent) {
    const permitBytes = newPermitBytesOf(intent); // also validates the sealed record
    const temporary = permitTemporaryFor(intent.planId);
    const retained = permitRetainedFor(intent.planId);
    const archive = permitRetractedFor(intent.planId);
    const tmpArchive = permitTmpRetractedFor(intent.planId);
    if (lstatSync(tmpArchive, { throwIfNoEntry: false }) && lstatSync(temporary, { throwIfNoEntry: false })) {
      throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
        'The permit staging file and its retracted archive both exist. Nothing was removed.');
    }
    const state = permitState(intent);
    if (state.kind === 'candidate' && lstatSync(archive, { throwIfNoEntry: false })) {
      throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
        'Both the live 0.5.1 permit and its retracted archive exist. Nothing was removed.');
    }
    if (state.kind === 'baseline' && lstatSync(retained, { throwIfNoEntry: false })) {
      throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
        'Both a restored 0.5.0 permit and its retained copy exist. Nothing was removed.');
    }
    if (lstatSync(temporary, { throwIfNoEntry: false }) &&
      !readFileSync(temporary).equals(permitBytes)) {
      throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
        'The supervision permit staging file holds unknown bytes; stop and reconcile. Nothing was removed.');
    }
  }

  // Archive the current 0.5.1 permit bytes as inert evidence and restore the
  // exact retained 0.5.0 permit bytes (same file identity, one atomic rename
  // each). Idempotent across every interruption point; unknown bytes and
  // existing destinations are refused.
  function ensurePermitRestored(intent, fence) {
    const permitBytes = newPermitBytesOf(intent);
    const temporary = permitTemporaryFor(intent.planId);
    const retained = permitRetainedFor(intent.planId);
    const archive = permitRetractedFor(intent.planId);
    const tmpArchive = permitTmpRetractedFor(intent.planId);
    // Normalize an interrupted publication pair first: both names are one
    // file with the exact new permit bytes.
    if (lstatSync(temporary, { throwIfNoEntry: false }) && lstatSync(permitPath, { throwIfNoEntry: false }) &&
        isPermitPublicationPair(intent)) {
      fence();
      if (!isPermitPublicationPair(intent)) {
        throw new HandoffCutoverError('HANDOFF_PERMIT_CONFLICT', 'The interrupted publication pair changed.');
      }
      unlinkSync(temporary); // Only the duplicate name, not the permit bytes.
      syncDirectoryBestEffort(mailboxDirectory);
    }
    // A leftover single-link staging file with the exact bytes is archived.
    if (lstatSync(temporary, { throwIfNoEntry: false })) {
      requirePlainFile(temporary, 'supervision permit staging file');
      if (!readFileSync(temporary).equals(permitBytes)) {
        throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
          'The supervision permit staging file holds unknown bytes; stop and reconcile. Nothing was removed.');
      }
      if (lstatSync(tmpArchive, { throwIfNoEntry: false })) {
        throw new HandoffCutoverError('HANDOFF_AMBIGUOUS', 'Permit staging archive already exists.');
      }
      fence();
      renameSync(temporary, tmpArchive);
      syncDirectoryBestEffort(mailboxDirectory);
    }
    const state = permitState(intent);
    if (state.kind === 'baseline') {
      // The permit was never swapped, or the exact old bytes are already
      // back; nothing is moved twice.
      if (lstatSync(retained, { throwIfNoEntry: false })) {
        throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
          'Both a live 0.5.0 permit and its retained copy exist; the state cannot be decided. Stop and reconcile.');
      }
      if (boundaryStates(intent.planId)['permit-restored'] !== 'green') {
        boundary('permit-restored', 'green', intent.planId, { restored: false });
      }
      return { restored: false };
    }
    // kind === 'candidate' or 'missing': the exact old bytes must come back.
    requirePlainFile(retained, 'retained supervision permit');
    if (fileDigest(retained) !== intent.supervisionPermitSha256) {
      throw new HandoffCutoverError('HANDOFF_PERMIT_CONFLICT', 'The retained permit bytes do not match the sealed plan.');
    }
    requireOffline();
    boundary('permit-restored', 'red', intent.planId, { permitDigest: sha(permitBytes) });
    fence();
    if (state.kind === 'candidate') {
      if (lstatSync(archive, { throwIfNoEntry: false })) {
        throw new HandoffCutoverError('HANDOFF_AMBIGUOUS', 'Permit archive already exists.');
      }
      const before = fileDigest(permitPath);
      if (before !== sha(permitBytes)) {
        throw new HandoffCutoverError('HANDOFF_PERMIT_CONFLICT', 'The permit bytes changed before archival.');
      }
      // One atomic rename keeps the exact 0.5.1 bytes and file identity.
      renameSync(permitPath, archive);
      syncDirectoryBestEffort(mailboxDirectory);
      syncDirectoryBestEffort(workDirectory);
      if (fileDigest(archive) !== before) {
        throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
          'The archived supervision permit does not hold the exact archived bytes; stop and reconcile.');
      }
    }
    fence();
    if (!lstatSync(permitPath, { throwIfNoEntry: false })) {
      renameSync(retained, permitPath);
      syncDirectoryBestEffort(workDirectory);
      syncDirectoryBestEffort(mailboxDirectory);
    }
    if (fileDigest(permitPath) !== intent.supervisionPermitSha256) {
      throw new HandoffCutoverError('HANDOFF_PERMIT_CONFLICT',
        'The restored supervision permit does not hold the exact sealed 0.5.0 bytes; stop and reconcile.');
    }
    readProductionSupervisionPermit({ directory: mailboxDirectory, packageSha256: HANDOFF_BASELINE_MANIFEST_SHA256 });
    if (lstatSync(retained, { throwIfNoEntry: false })) {
      throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
        'The retained permit copy still exists after the restore; the state cannot be decided.');
    }
    boundary('permit-restored', 'green', intent.planId, {
      restored: true, permitSha256: intent.supervisionPermitSha256, archive: basename(archive),
    });
    return { restored: true };
  }

  // Archive the sealed intent under its retracted name: evidence is preserved
  // byte-exact and never deleted, while the profile returns to a state where
  // a fresh plan can be sealed.
  function ensurePlanRetracted(intent, fence) {
    const archive = retractedFor(intent.planId);
    if (lstatSync(archive, { throwIfNoEntry: false })) {
      throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
        'A retracted intent archive already exists for this plan; the state cannot be decided. Stop and reconcile.');
    }
    requireOffline();
    boundary('plan-retracted', 'red', intent.planId, {});
    fence();
    renameSync(intentPath, archive);
    syncDirectoryBestEffort(workDirectory);
    if (lstatSync(intentPath, { throwIfNoEntry: false }) || !lstatSync(archive, { throwIfNoEntry: false })) {
      throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
        'The sealed intent was not archived exactly; the state cannot be decided.');
    }
    if (readFileSync(archive, 'utf8').trim() !== JSON.stringify(intent)) {
      throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
        'The archived intent bytes do not match the sealed plan; stop and reconcile.');
    }
    boundary('plan-retracted', 'green', intent.planId, { archive: basename(archive) });
    return archive;
  }

  function returnToBaseline(intent) {
    requireNoUnexpectedEntries();
    requireNoForeignActiveTrees(intent.planId);
    loadJournalRecords(journalPath);
    // 1) The current paused mailbox is verified first: if it is not the
    //    exact same schema-2 file, or the original permit is not intact,
    //    the rollback reports and moves no code at all. The latest full
    //    logical fingerprint (including authorized candidate work) is
    //    captured here.
    const before = verifyCurrentMailbox(intent);
    const fence = () => fenceMailbox(intent, before.fingerprint);
    // 2) A published permit of this plan, and any leftover staging file, are
    //    validated read-only before any code moves: an unknown permit means
    //    the state cannot be decided and nothing is changed.
    precheckPermitForRestore(intent);
    const stage = stageFor(intent.planId);
    const abandoned = abandonedFor(intent.planId);
    if (lstatSync(stage, { throwIfNoEntry: false })) {
      requirePlainDirectory(stage, 'handoff staging directory');
      inspectPreservedTree(stage, 'handoff staging directory');
      if (lstatSync(abandoned, { throwIfNoEntry: false })) {
        throw new HandoffCutoverError('HANDOFF_AMBIGUOUS', 'Both staged and abandoned candidate trees exist. No tree was overwritten.');
      }
    }
    // 3) Restore only the exact retained 0.5.0 code.
    const returned = ensureBaselineReturned(intent, fence);
    // 4) Retain incomplete staging evidence outside plugin discovery too.
    if (lstatSync(stage, { throwIfNoEntry: false })) {
      fence();
      renameSync(stage, abandoned);
      syncDirectoryBestEffort(workDirectory);
    }
    // 5) Archive the current 0.5.1 permit bytes and restore the exact old
    //    permit bytes.
    const permit = ensurePermitRestored(intent, fence);
    // 6) Archive the sealed plan as retracted evidence.
    const archive = ensurePlanRetracted(intent, fence);
    verifyBaselinePlugin();
    // 7) The rollback wrote nothing: the same exact file identity and the
    //    exact same latest full logical fingerprint immediately after it.
    const after = inspectVerifiedMailbox();
    requireSameIdentity(after.identity, intent.mailboxIdentity, 'The restored 0.5.0 mailbox');
    if (JSON.stringify(after.fingerprint) !== JSON.stringify(before.fingerprint)) {
      throw new HandoffCutoverError('HANDOFF_MAILBOX_CHANGED_BY_ROLLBACK',
        'The mailbox logical contents changed while the 0.5.0 code was being returned; stop and reconcile. ' +
        'The artifacts are retained for examination.');
    }
    return Object.freeze({
      rolledBack: true,
      phase: 'returned-to-0.5.0',
      approval: approvalOf('rollback', intent, after.fingerprint.sha256),
      planId: intent.planId,
      boundaries: boundaryStates(intent.planId),
      plugin: 'baseline-0.5.0',
      rejected: returned.rejected,
      permitRestored: permit.restored,
      mailbox: Object.freeze({
        identity: after.identity,
        latestFingerprint: after.fingerprint.sha256,
        unchangedAcrossRollback: true,
        mode: 'paused',
      }),
      archive,
    });
  }

  // -------------------------------------------------------------- entrypoints

  function validateAction(action) {
    if (!ACTIONS.includes(action)) {
      throw new TypeError(`The handoff cutover action must be one of ${ACTIONS.join(', ')}.`);
    }
    return action;
  }

  function validateApproval(approval) {
    if (typeof approval !== 'string' || !HEX64.test(approval)) {
      throw new HandoffCutoverError('HANDOFF_APPROVAL_INVALID',
        'Provide the 64-hex plan digest returned by preflight as the approval.');
    }
    return approval;
  }

  function requireForwardAllowed(intent) {
    const states = boundaryStates(intent.planId);
    if (['baseline-returned', 'permit-restored', 'plan-retracted'].some(name => Object.hasOwn(states, name))) {
      throw new HandoffCutoverError('HANDOFF_ROLLBACK_IN_PROGRESS',
        'Rollback has already started for this plan. Keep OpenCode closed and run rollback preflight to finish the return; do not reapply upgrade.');
    }
  }

  // Verify the untouched baseline state of a home with no plan in flight and
  // return its intent preview (used by preflight and by the no-plan rollback).
  function verifyCleanBaseline() {
    requireBaselinePermitOnly();
    requireNoUnexpectedEntries();
    if (activeTrees(workDirEntries()).length) {
      throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
        'Active cutover code trees exist without a sealed intent; stop and reconcile.');
    }
    const baseline = verifyBaselinePlugin();
    const mailbox = inspectVerifiedMailbox();
    const permits = inspectPermits(mailbox.identity);
    return { baseline, mailbox, permits, preview: buildIntentDocument(baseline, mailbox, permits) };
  }

  function preflight(action) {
    validateAction(action);
    // Read-only: no lock, no offline assertion, no writes anywhere.
    const intent = readSealedIntent();
    if (action === 'upgrade') {
      if (intent) {
        requireForwardAllowed(intent);
        const mailbox = inspectVerifiedMailbox();
        requireSameIdentity(mailbox.identity, intent.mailboxIdentity, 'The canonical mailbox');
        return Object.freeze({
          action,
          approval: approvalOf('upgrade', intent, intent.original.fingerprint.sha256),
          state: Object.freeze({
            phase: 'resuming',
            planId: intent.planId,
            boundaries: Object.freeze(boundaryStates(intent.planId)),
            permit: Object.freeze(peekPermit()),
            plugin: peekPlugin(),
          }),
        });
      }
      const pkg = verifyCandidatePackage();
      requirePlainDirectory(configRoot, 'opencode config directory');
      requirePlainDirectory(pluginsRoot, 'opencode plugins directory');
      requirePlainDirectory(mailboxDirectory, 'canonical mailbox directory');
      requireGrantAbsent('preflight');
      const clean = verifyCleanBaseline();
      return Object.freeze({
        action,
        approval: approvalOf('upgrade', clean.preview, clean.mailbox.fingerprint.sha256),
        state: Object.freeze({
          phase: 'fresh',
          baseline: Object.freeze({
            plugin: Object.freeze({
              version: HANDOFF_BASELINE.version,
              manifestSha256: HANDOFF_BASELINE.manifestSha256,
              files: clean.baseline.files,
            }),
            mailbox: Object.freeze({
              schemaVersion: 2,
              identity: clean.mailbox.identity,
              digest: clean.preview.original.digest,
              fingerprint: clean.mailbox.fingerprint.sha256,
              deliveries: clean.mailbox.quiescent.deliveries,
              waits: clean.mailbox.quiescent.waits,
              mode: clean.mailbox.mode,
            }),
            activationPermit: Object.freeze({
              digest: clean.permits.activation.digest,
              packageSha256: clean.permits.activation.permit.packageSha256,
              planId: clean.permits.activation.permit.planId,
            }),
            supervisionPermit: Object.freeze({
              digest: clean.permits.supervision.digest,
              packageSha256: clean.permits.supervision.record.packageSha256,
              planId: clean.permits.supervision.record.planId,
              operatorPublicKey: clean.permits.supervision.record.operatorPublicKey,
            }),
          }),
          package: pkg,
        }),
      });
    }
    // action === 'rollback'
    if (intent) {
      const mailbox = inspectVerifiedMailbox();
      requireSameIdentity(mailbox.identity, intent.mailboxIdentity, 'The canonical mailbox');
      return Object.freeze({
        action,
        approval: approvalOf('rollback', intent, mailbox.fingerprint.sha256),
        state: Object.freeze({
          phase: 'rolling-back',
          planId: intent.planId,
          boundaries: Object.freeze(boundaryStates(intent.planId)),
          permit: Object.freeze(peekPermit()),
          plugin: peekPlugin(),
        }),
      });
    }
    requireGrantAbsent('preflight');
    const clean = verifyCleanBaseline();
    const records = workDirEntries().includes(JOURNAL_NAME) ? loadJournalRecords(journalPath) : [];
    const planIds = new Set(records.map(record => record.planId));
    const resealable = records.length > 0 && planIds.size === 1 &&
      records.every(record => record.boundary === 'intent' && record.status === 'red');
    return Object.freeze({
      action,
      approval: approvalOf('rollback', clean.preview, clean.mailbox.fingerprint.sha256),
      state: Object.freeze({
        phase: resealable ? 'interrupted-seal' : 'at-baseline',
        ...(resealable ? { planId: records[0].planId } : {}),
        boundaries: Object.freeze({}),
        permit: Object.freeze(peekPermit()),
        plugin: peekPlugin(),
      }),
    });
  }

  async function withCutoverLock(run) {
    requireOffline();
    requirePlainDirectory(configRoot, 'opencode config directory');
    const workExisted = Boolean(lstatSync(workDirectory, { throwIfNoEntry: false }));
    if (!workExisted) mkdirSync(workDirectory);
    requirePlainDirectory(workDirectory, 'handoff cutover work directory');
    guardComponents(workDirectory, 'handoff cutover work directory');
    // The exclusive installer lock lives in the shared activation work
    // directory; it is verified plain before use and never removed together
    // with the work root.
    const lockExisted = Boolean(lstatSync(lockDirectory, { throwIfNoEntry: false }));
    if (!lockExisted) mkdirSync(lockDirectory);
    requirePlainDirectory(lockDirectory, 'installer lock directory');
    guardComponents(lockDirectory, 'installer lock directory');
    const lock = acquireCutoverLock(lockDirectory, workDirectory, 'apply');
    heldLock = lock;
    try {
      requireOffline();
      return await run();
    } finally {
      // Only ever remove our own lock, and only a work directory this run
      // created and left with no durable artifacts. Cleanup never masks the
      // original outcome; a leftover lock is handled by stale-holder rules.
      try {
        if (lockMatches(lock)) {
          unlinkSync(lock.lockPath);
          if (!workExisted && readdirSync(workDirectory).length === 0) {
            requirePlainDirectory(workDirectory, 'handoff cutover work directory');
            rmdirSync(workDirectory);
          }
        }
      } catch { /* keep the original outcome; the artifacts stay examinable */ }
      finally { heldLock = undefined; }
    }
  }

  function finalSummary(intent) {
    return Object.freeze({
      applied: true,
      phase: 'upgraded-to-0.5.1',
      approval: approvalOf('upgrade', intent, intent.original.fingerprint.sha256),
      planId: intent.planId,
      boundaries: Object.freeze(boundaryStates(intent.planId)),
      plugin: 'handoff-0.5.1',
      retained: retainedFor(intent.planId),
      permit: Object.freeze({
        path: permitPath,
        packageSha256: expectedManifestSha256,
        preserved: 'identical-fields-except-packageSha256',
        previousPermit: Object.freeze({
          retained: permitRetainedFor(intent.planId),
          sha256: intent.supervisionPermitSha256,
        }),
      }),
      mailbox: Object.freeze({
        identity: intent.mailboxIdentity,
        fingerprint: intent.original.fingerprint.sha256,
        unchangedAcrossUpgrade: true,
        mode: 'paused',
      }),
      activationPermit: 'byte-identical',
    });
  }

  function resumeForward(intent) {
    ensureCodeStaged(intent);
    ensureBaselineRetired(intent);
    ensureCodeInstalled(intent);
    ensurePermitPublished(intent);
  }

  async function apply({ action, approval } = {}) {
    validateAction(action);
    validateApproval(approval);
    return withCutoverLock(async () => {
      const intent = readSealedIntent();
      if (action === 'upgrade') {
        if (intent) {
          requireForwardAllowed(intent);
          // Idempotent resume of the sealed plan with its recorded approval.
          if (approvalOf('upgrade', intent, intent.original.fingerprint.sha256) !== approval) {
            throw new HandoffCutoverError('HANDOFF_APPROVAL_MISMATCH',
              'The approval does not match the sealed handoff cutover plan; nothing was changed.');
          }
          resumeForward(intent);
          return finalSummary(intent);
        }
        // A fresh upgrade: refuse to start over an unreconciled permit.
        requireBaselinePermitOnly();
        requireGrantAbsent('upgrade');
        verifyCandidatePackage();
        requireNoUnexpectedEntries();
        loadJournalRecords(journalPath);
        if (activeTrees(workDirEntries()).length) {
          throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
            'Active cutover code trees exist without a sealed intent; stop and reconcile.');
        }
        // Supported baseline, established fresh before any cutover.
        const baseline = verifyBaselinePlugin();
        const mailbox = inspectVerifiedMailbox();
        const permits = inspectPermits(mailbox.identity);
        const sealed = buildIntentDocument(baseline, mailbox, permits);
        if (approvalOf('upgrade', sealed, mailbox.fingerprint.sha256) !== approval) {
          throw new HandoffCutoverError('HANDOFF_APPROVAL_MISMATCH',
            'The approval does not match the plan digest for the current baseline and candidate; nothing was changed.');
        }
        requireOffline();
        boundary('intent', 'red', sealed.planId, { packageSha256: expectedManifestSha256 });
        fenceMailbox(sealed, sealed.original.fingerprint);
        sealIntent(sealed);
        boundary('intent', 'green', sealed.planId, {
          approval, packageSha256: expectedManifestSha256, mailboxIdentity: sealed.mailboxIdentity,
          originalFingerprint: sealed.original.fingerprint.sha256,
          activationPermitSha256: sealed.activationPermitSha256,
          supervisionPermitSha256: sealed.supervisionPermitSha256,
        });
        resumeForward(sealed);
        return finalSummary(sealed);
      }
      // action === 'rollback'
      if (intent) {
        requireGrantAbsent('rollback');
        // The approval binds the current latest logical fingerprint of the
        // mailbox: a state that changed after preflight refuses the older
        // approval before anything moves.
        const current = inspectVerifiedMailbox();
        requireSameIdentity(current.identity, intent.mailboxIdentity, 'The canonical mailbox');
        if (approvalOf('rollback', intent, current.fingerprint.sha256) !== approval) {
          throw new HandoffCutoverError('HANDOFF_APPROVAL_MISMATCH',
            'The approval does not match the current state of the mailbox bound plan; nothing was rolled back.');
        }
        return returnToBaseline(intent);
      }
      // No sealed plan: either an untouched baseline, or a previous apply was
      // interrupted between its first red journal record and the one-flush
      // intent seal. No cutover step could have started in the latter case.
      requireBaselinePermitOnly();
      const durable = workDirEntries().filter(entry => entry !== LOCK_NAME);
      if (activeTrees(durable).length) {
        throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
          `Active cutover code trees exist without a sealed intent; retained for examination: ${activeTrees(durable).join(', ')}`);
      }
      const unexpected = durable.filter(entry => entry !== JOURNAL_NAME &&
        !HISTORY_PREFIXES.some(prefix => entry.startsWith(prefix)));
      if (unexpected.length) {
        throw new HandoffCutoverError('HANDOFF_AMBIGUOUS',
          `Cutover artifacts exist without a sealed intent; retained for examination: ${unexpected.join(', ')}`);
      }
      requireGrantAbsent('rollback');
      const baseline = verifyBaselinePlugin();
      const mailbox = inspectVerifiedMailbox();
      const permits = inspectPermits(mailbox.identity);
      const preview = buildIntentDocument(baseline, mailbox, permits);
      if (approvalOf('rollback', preview, mailbox.fingerprint.sha256) !== approval) {
        throw new HandoffCutoverError('HANDOFF_APPROVAL_MISMATCH',
          'The approval does not match the current untouched baseline; nothing was recovered.');
      }
      const records = durable.includes(JOURNAL_NAME) ? loadJournalRecords(journalPath) : [];
      const planIds = new Set(records.map(record => record.planId));
      const resealable = records.length > 0 && planIds.size === 1 &&
        records.every(record => record.boundary === 'intent' && record.status === 'red');
      if (!resealable) {
        // No plan in flight: prior plans are already retracted history.
        return Object.freeze({ rolledBack: false, phase: 'at-baseline', approval });
      }
      // The journal's own red record names the exact plan: deterministically
      // re-seal that same plan, then return it (nothing happened) so the
      // profile is exactly back at the 0.5.0 baseline.
      const resealed = { ...preview, planId: records[0].planId };
      requireOffline();
      sealIntent(resealed);
      boundary('intent', 'green', resealed.planId, {
        approval, packageSha256: expectedManifestSha256, mailboxIdentity: resealed.mailboxIdentity,
        originalFingerprint: resealed.original.fingerprint.sha256,
        activationPermitSha256: resealed.activationPermitSha256,
        supervisionPermitSha256: resealed.supervisionPermitSha256,
        resealed: true,
      });
      return returnToBaseline(resealed);
    });
  }

  return Object.freeze({ preflight, apply });
}

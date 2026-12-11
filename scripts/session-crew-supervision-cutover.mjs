// Session Crew supervision cutover engine (source-only, deepwork
// crew-supervision-release, phase 2 engine lane).
//
// Frozen contract (docs in .slim/deepwork/crew-supervision-release.md):
//   createSupervisionCutover({ home, packageDirectory, expectedManifestSha256,
//                              assertOffline, onBoundary? })
//     -> { preflight(), apply({approval}), recover({approval}), status() }
//
// `home` is the exact private qualification home
//   .../Temp/opencode/sc-activation-qualification-[A-Za-z0-9]+/home
// and `packageDirectory` is an absolute trusted candidate artifact under the
// same qualification fixture root (never inside the home itself). The known
// installation is the exact 0.4 activation release (whole-tree manifest
// 4c79161f6aa452c7b8b8209e2c0686b4c60c42fa5ad953a3990c28c5618a8495); the
// candidate is version 0.5.0-rc.1, profile supervision-cutover-qualification,
// manifest schema 2, mailbox schema 2. Canonical paths under `home` only:
//   .config/opencode/plugins/opencode-session-link       live plugin code
//   .local/share/opencode/session-link/mailbox.db        adopted schema-2 mailbox
//   .local/share/opencode/session-link/activation.json   original 0.4 permit
//   .local/share/opencode/session-link/supervision-release.json
//     the secondary candidate marker (published last, retracted by recovery)
//   .config/opencode/.session-crew-supervision            durable work area
//
// The engine never starts or stops processes, never launches or authorizes a
// supervisor, never writes the SQLite mailbox (no DDL, no row change, no
// PRAGMA change, no sidecar deletion, no backup restore) and never changes the
// original activation.json: its exact byte digest is sealed in the intent and
// re-verified at every step. apply() is the one-shot forward cutover: stage the
// verified candidate outside plugin discovery, retire the exact 0.4 tree to a
// retained sibling, install the candidate through atomic same-volume renames,
// then publish the secondary marker last. recover() is the conservative
// return to 0.4, never a forward auto-resume: it requires the same exact
// mailbox file identity, the intact original permit and the exact retained
// baseline package, and it accepts the LATEST paused logical state whatever
// legitimate work the candidate recorded (added rows and updated rows alike;
// nothing is rolled back, restored or re-admitted). Because no historical
// row preservation can be claimed from the sealed pre-cutover fingerprint
// after authorized new work, recovery instead proves its own no-write
// guarantee: it takes the latest full logical fingerprint immediately before
// the rollback and requires it unchanged immediately after it. The sealed
// original fingerprint remains evidence of the pre-cutover state and is
// enforced only while apply() runs (before the marker is published). The
// installed candidate is moved to a rejected- evidence tree, the marker is
// revoked last, and the sealed intent is archived as retracted evidence. A
// paused run policy and no pending deliveries or active waits are required
// before every state-changing step; otherwise the engine reports and
// changes nothing.
//
// Boundaries (frozen names, red before / green after each durable step):
//   intent, code-staged, baseline-retired, code-installed, marker-published
//   (forward) and baseline-returned, marker-retracted, plan-retracted
//   (conservative return). The journal is append-only evidence and may hold
//   records of several sequential plans; only a sealed intent authorizes work.
//
// Importing this module has no effect. It is not a CLI, is not wired into
// plugin setup and registers no agent tool. `assertOffline` and `onBoundary`
// are injected functions used by the trusted qualification runner and by
// tests only.
//
// Phase 3 adds the production cutover engine on the same proven file-step
// machinery (one internal engine, two sealed configurations):
//   createProductionSupervisionCutover({ home, packageDirectory,
//     expectedManifestSha256, operatorPublicKey, qualificationSha256,
//     assertOffline, onBoundary? }) -> { preflight(), apply({approval}),
//     recover({approval}), status() }
// It cuts the exact qualified 0.5.0 supervision-release package (profile
// supervision-release, manifest schema 2, mailbox schema 2) over the exact
// installed 0.4 baseline on any plain absolute home (the RC qualification
// home guard stays on the RC factory only). Differences from RC, all
// sealed into the plan:
//   - durable work root .config/opencode/.session-crew-supervision-production
//     (journal, intent, staged/retained/rejected/retracted evidence), fully
//     distinct from the RC root, so neither protocol pollutes the other;
//   - the exclusive installer lock is the SHARED
//     .config/opencode/.session-crew-activation/installer.lock (plain
//     directories and lock identity verified), serializing legitimate writers
//     across versions; every other lock artifact (reclaim gate, archived
//     stale locks) stays inside the production work root;
//   - the plan additionally binds the verified qualification receipt bytes
//     hash and the canonical operator Ed25519 SPKI (published for review with
//     its sha-256 fingerprint), and the published release marker is the
//     canonical supervision-release.json v2 permit (published last, never
//     in place of the original activation.json);
//   - safe grant default: a supervision-grant.json already present in the
//     mailbox directory refuses the cutover and the publication; the engine
//     never writes or replaces a grant (exclusive grant publication is the
//     operator control's alone). On recovery the CURRENT grant bytes and
//     identity - even stale or invalid - are archived into the protected
//     work tree as inert evidence, with edits and archive collisions
//     refused at the exact boundaries.
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, copyFileSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, readSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ManagerControlError } from '../src/messaging/manager-controls.js';
import { assertActivationCatalog } from '../src/messaging/activation-schema.js';
import { readActivationPermit } from '../src/messaging/activation-permit.js';
import { makeRunMode } from '../src/messaging/run-mode.js';
import {
  SUPERVISION_CUTOVER_MAILBOX_SCHEMA_VERSION, SUPERVISION_CUTOVER_MANIFEST_SCHEMA_VERSION,
  SUPERVISION_CUTOVER_PROFILE, SUPERVISION_CUTOVER_VERSION, SUPERVISION_RELEASE_MAILBOX_SCHEMA_VERSION,
  SUPERVISION_RELEASE_MANIFEST_SCHEMA_VERSION, SUPERVISION_RELEASE_PROFILE,
  SUPERVISION_RELEASE_VERSION as SUPERVISION_RELEASE_PACKAGE_VERSION,
} from '../src/messaging/release-profile.js';
import {
  SUPERVISION_BASELINE_MANIFEST_SHA256, SUPERVISION_RELEASE_NAME, SUPERVISION_RELEASE_VERSION,
  isSupervisionQualificationHome, readSupervisionCutoverPermit,
} from '../src/messaging/supervision-release-guard.js';
import {
  canonicalProductionSupervisionPermit, readProductionSupervisionPermit, validateOperatorPublicKey,
} from '../src/messaging/supervision/production-permit.js';
import { GRANT_NAME, MAX_GRANT_BYTES, publicKeyFingerprint } from '../src/messaging/supervision/grant.js';
import { fingerprintMailbox } from './session-crew-mailbox-fingerprint.mjs';

// ------------------------------------------------------------------ constants

export const SUPERVISION_BOUNDARIES = Object.freeze([
  'intent', 'code-staged', 'baseline-retired', 'code-installed', 'marker-published',
  'baseline-returned', 'marker-retracted', 'plan-retracted',
]);

// The production cutover adds one boundary: the current supervision grant is
// archived as inert evidence between the baseline return and the retraction
// of the v2 permit.
export const PRODUCTION_SUPERVISION_BOUNDARIES = Object.freeze([
  'intent', 'code-staged', 'baseline-retired', 'code-installed', 'marker-published',
  'baseline-returned', 'grant-archived', 'marker-retracted', 'plan-retracted',
]);

// The exact installed 0.4 activation release this cutover is staged against.
export const BASELINE_0_4 = Object.freeze({
  manifestSha256: SUPERVISION_BASELINE_MANIFEST_SHA256,
  version: '0.4.0',
  schemaVersion: 1,
  mailboxSchemaVersion: 2,
  profile: 'activation-release',
});

// The frozen supervision cutover candidate shape; only the manifest digest is
// injected per plan (pinned by the caller together with its proof).
const CANDIDATE_0_5 = Object.freeze({
  version: SUPERVISION_CUTOVER_VERSION,
  schemaVersion: SUPERVISION_CUTOVER_MANIFEST_SCHEMA_VERSION,
  mailboxSchemaVersion: SUPERVISION_CUTOVER_MAILBOX_SCHEMA_VERSION,
  profile: SUPERVISION_CUTOVER_PROFILE,
});

// The production supervision release candidate shape; only the manifest
// digest is injected per plan, pinned together with the qualification
// receipt and the operator SPKI.
const PRODUCTION_0_5 = Object.freeze({
  version: SUPERVISION_RELEASE_PACKAGE_VERSION,
  schemaVersion: SUPERVISION_RELEASE_MANIFEST_SCHEMA_VERSION,
  mailboxSchemaVersion: SUPERVISION_RELEASE_MAILBOX_SCHEMA_VERSION,
  profile: SUPERVISION_RELEASE_PROFILE,
});

const PLUGIN_ID = 'opencode-session-link';
const MANIFEST_NAME = 'session-crew-manifest.json';
const GUI_ENTRY = 'gui-experimental.cjs';
const JOURNAL_NAME = 'journal.jsonl';
const INTENT_NAME = 'intent.json';
const LOCK_NAME = 'installer.lock';
const RECLAIM_LOCK_NAME = 'installer-reclaim.lock';
const WORK_DIRECTORY_NAME = '.session-crew-supervision';
const PRODUCTION_WORK_DIRECTORY_NAME = '.session-crew-supervision-production';
// The shared exclusive lock directory across activation, RC and production
// writers. Production adds only installer.lock and preserves the activation
// protocol's existing archives and journal in that directory.
const ACTIVATION_LOCK_DIRECTORY_NAME = '.session-crew-activation';
export const SUPERVISION_MARKER_NAME = SUPERVISION_RELEASE_NAME;
export const SUPERVISION_GRANT_FILE_NAME = GRANT_NAME;
export { SUPERVISION_BASELINE_MANIFEST_SHA256 };

const DB_SIDECARS = Object.freeze(['-wal', '-shm', '-journal']);
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX64 = /^[a-f0-9]{64}$/;
const DECIMAL_ID = /^(?:0|[1-9]\d{0,19})$/;

const INTENT_KEYS = Object.freeze([
  'activationPermitSha256', 'baselineManifestSha256', 'createdAt', 'mailboxIdentity', 'mailboxPath',
  'original', 'packageDirectory', 'packageSha256', 'planId', 'pluginDirectory', 'type', 'version',
]);
// The production intent additionally pins the operator SPKI and the
// qualification receipt bytes hash.
const PRODUCTION_INTENT_KEYS = Object.freeze([
  'activationPermitSha256', 'baselineManifestSha256', 'createdAt', 'mailboxIdentity', 'mailboxPath',
  'operatorPublicKey', 'original', 'packageDirectory', 'packageSha256', 'planId', 'pluginDirectory',
  'qualificationSha256', 'type', 'version',
]);
const PRODUCTION_INTENT_TYPE = 'production-supervision-cutover-intent';
const BOUNDARY_RECORD_KEYS = Object.freeze(['at', 'boundary', 'evidence', 'planId', 'status', 'type']);
const LOCK_KEYS = Object.freeze(['at', 'pid']);
const STABLE_PLAN_KEYS = Object.freeze([
  'activationPermitSha256', 'baselineManifestSha256', 'mailboxIdentity', 'originalFingerprint',
  'packageDirectory', 'packageSha256', 'pluginDirectory', 'version',
]);

const STAGE_PREFIX = 'staged-';
const RETAINED_PREFIX = 'retained-';
const REJECTED_PREFIX = 'rejected-';
const RETRACTED_PREFIX = 'retracted-';
const ACTIVE_TREE_PREFIXES = Object.freeze([STAGE_PREFIX, RETAINED_PREFIX]);
const ABANDONED_PREFIX = 'abandoned-';
const HISTORY_PREFIXES = Object.freeze([REJECTED_PREFIX, RETRACTED_PREFIX, ABANDONED_PREFIX]);
const WORK_FILE_NAMES = Object.freeze([JOURNAL_NAME, INTENT_NAME, LOCK_NAME, RECLAIM_LOCK_NAME]);

// -------------------------------------------------------------------- errors

export class SupervisionEngineError extends ManagerControlError {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'SupervisionEngineError';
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
    throw new SupervisionEngineError('SUPERVISION_WITNESS_MALFORMED', `${label} is not a JSON object.`);
  }
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((k, i) => k !== expected[i])) {
    throw new SupervisionEngineError('SUPERVISION_WITNESS_MALFORMED',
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
    throw new SupervisionEngineError('SUPERVISION_PATH', `${label} must be an absolute path: ${target}`);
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
      throw new SupervisionEngineError('SUPERVISION_PATH_MISSING',
        `${label} has a path component that is not present on disk: ${component}`, { cause: error });
    }
    if (info.isSymbolicLink()) {
      throw new SupervisionEngineError('SUPERVISION_NOT_PLAIN',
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
    throw new SupervisionEngineError('SUPERVISION_FILE_MISSING', `${label} is missing: ${directory}`, { cause: error });
  }
  if (link.isSymbolicLink() || !lstatSync(info).isDirectory()) {
    throw new SupervisionEngineError('SUPERVISION_NOT_PLAIN',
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
    throw new SupervisionEngineError('SUPERVISION_FILE_MISSING', `${label} is missing: ${file}`, { cause: error });
  }
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1n) {
    throw new SupervisionEngineError('SUPERVISION_NOT_PLAIN',
      `${label} must be one plain, nonlinked file (no symlink or hardlink alias): ${file}`);
  }
  return info;
}

function identityOf(info, label) {
  if (typeof info.dev !== 'bigint' || typeof info.ino !== 'bigint' || info.dev < 0n || info.ino <= 0n) {
    throw new SupervisionEngineError('SUPERVISION_IDENTITY_UNAVAILABLE',
      `${label}: exact 64-bit file identity could not be read; no cutover step was authorized.`);
  }
  return { dev: String(info.dev), ino: String(info.ino) };
}

function requireSameIdentity(actual, expected, label) {
  if (actual.dev !== expected.dev || actual.ino !== expected.ino) {
    throw new SupervisionEngineError('SUPERVISION_MAILBOX_REPLACED',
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
    throw new SupervisionEngineError('SUPERVISION_DB_READ', 'The mailbox schema version could not be read.', { cause: error });
  }
}

// The shared activation catalog: version alone is not evidence that a
// trigger, constraint or unique key is still present, so a malformed catalog
// is refused before any cutover is authorized.
function requireCatalog(db, version) {
  try {
    assertActivationCatalog(db, version);
    if (db.prepare('PRAGMA main.journal_mode').get().journal_mode !== 'wal') {
      throw new Error('the canonical mailbox must already be in WAL mode.');
    }
  } catch (error) {
    throw new SupervisionEngineError('SUPERVISION_CATALOG',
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
    throw new SupervisionEngineError('SUPERVISION_JOURNAL_CONFLICT',
      `The supervision cutover journal could not be ${create ? 'created' : 'appended to'}: ${journalPath}`, { cause: error });
  }
  try {
    const descriptor = fstatSync(fd, { bigint: true });
    if (!descriptor.isFile() || descriptor.nlink !== 1n ||
      (previous && (String(previous.ino) !== String(descriptor.ino) || String(previous.dev) !== String(descriptor.dev))) ||
      key(realpathSync(journalPath)) !== key(journalPath)) throw new Error('The journal file changed before its append.');
    if (writeSync(fd, line) !== Buffer.byteLength(line)) throw new Error('Incomplete durable record write.');
    fsyncSync(fd);
  } catch (error) {
    throw new SupervisionEngineError('SUPERVISION_JOURNAL_WRITE',
      `The supervision cutover journal could not be flushed durably: ${journalPath}`, { cause: error });
  } finally {
    try { closeSync(fd); } catch { /* the flush itself already succeeded or failed */ }
  }
}

function loadJournalRecords(journalPath, boundaries = SUPERVISION_BOUNDARIES) {
  if (!lstatSync(journalPath, { throwIfNoEntry: false })) return [];
  let text;
  try {
    requirePlainFile(journalPath, 'cutover journal');
    text = readFileSync(journalPath, 'utf8');
  } catch (error) {
    throw new SupervisionEngineError('SUPERVISION_JOURNAL_DAMAGED',
      'The supervision cutover journal could not be read; the artifacts are retained for examination.', { cause: error });
  }
  if (text && !text.endsWith('\n')) throw new SupervisionEngineError('SUPERVISION_JOURNAL_DAMAGED', 'The supervision cutover journal ends with an incomplete record.');
  const records = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    if (!lines[index]) {
      if (index === lines.length - 1) break; // trailing newline only
      throw new SupervisionEngineError('SUPERVISION_JOURNAL_DAMAGED', 'The supervision cutover journal holds a torn record.');
    }
    let record;
    try { record = JSON.parse(lines[index]); } catch (error) {
      throw new SupervisionEngineError('SUPERVISION_JOURNAL_DAMAGED', 'The supervision cutover journal holds a malformed record.', { cause: error });
    }
    exactKeys(record, BOUNDARY_RECORD_KEYS, `journal record ${records.length + 1}`);
    if (record.type !== 'boundary' || !boundaries.includes(record.boundary) ||
      !['red', 'green'].includes(record.status) || !UUID_V4.test(record.planId) ||
      !Number.isSafeInteger(record.at) || record.at <= 0 || !isPlainObject(record.evidence ?? {})) {
      throw new SupervisionEngineError('SUPERVISION_JOURNAL_DAMAGED',
        `The supervision cutover journal record ${records.length + 1} does not describe a valid boundary step.`);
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
    throw new SupervisionEngineError('SUPERVISION_PACKAGE_MARKER', `The ${label} marker must not be reached through a link.`);
  }
  if (!HEX64.test(expected.manifestSha256)) {
    throw new SupervisionEngineError('SUPERVISION_PACKAGE_MANIFEST', 'The expected manifest digest is not a sha-256 hex digest.');
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(markerFile, 'utf8'));
  } catch (error) {
    throw new SupervisionEngineError('SUPERVISION_PACKAGE_MANIFEST', `The ${label} manifest is malformed.`, { cause: error });
  }
  if (!isPlainObject(manifest) || !Array.isArray(manifest.files) || !manifest.files.length) {
    throw new SupervisionEngineError('SUPERVISION_PACKAGE_MANIFEST', `The ${label} manifest is malformed.`);
  }
  if (Object.keys(manifest).sort().join(',') !== 'displayName,files,mailboxSchemaVersion,pluginID,profile,schemaVersion,version') {
    throw new SupervisionEngineError('SUPERVISION_PACKAGE_FIELDS', `The ${label} manifest does not have the exact release fields.`);
  }
  if (manifest.pluginID !== PLUGIN_ID || manifest.version !== expected.version ||
    manifest.schemaVersion !== expected.schemaVersion || manifest.mailboxSchemaVersion !== expected.mailboxSchemaVersion ||
    manifest.profile !== expected.profile) {
    throw new SupervisionEngineError('SUPERVISION_PACKAGE_FIELDS',
      `The ${label} manifest fields do not match the pinned release (version ${expected.version}, profile ${expected.profile},` +
      ` schema ${expected.schemaVersion}, mailbox schema ${expected.mailboxSchemaVersion}).`);
  }
  if (fileDigest(markerFile) !== expected.manifestSha256) {
    throw new SupervisionEngineError('SUPERVISION_PACKAGE_MARKER',
      `The ${label} manifest marker digest does not match the pinned digest.`);
  }
  const listed = new Set();
  for (const entry of manifest.files) {
    if (!isPlainObject(entry) || typeof entry.path !== 'string' || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 ||
      typeof entry.sha256 !== 'string' || !HEX64.test(entry.sha256)) {
      throw new SupervisionEngineError('SUPERVISION_PACKAGE_MANIFEST', `A ${label} manifest entry is malformed.`);
    }
    if (!/^(?:[a-zA-Z][\w-]*\/)*[\w.-]+$/.test(entry.path) || entry.path.split('/').includes('..')) {
      throw new SupervisionEngineError('SUPERVISION_PACKAGE_MANIFEST', `A ${label} manifest entry escapes the package: ${entry.path}`);
    }
    if (listed.has(entry.path)) {
      throw new SupervisionEngineError('SUPERVISION_PACKAGE_MANIFEST', `Duplicate ${label} manifest entry: ${entry.path}`);
    }
    listed.add(entry.path);
    const file = join(directory, entry.path);
    const stat = requirePlainFile(file, `${label} entry ${entry.path}`);
    if (key(realpathSync(file)) !== key(file)) {
      throw new SupervisionEngineError('SUPERVISION_PACKAGE_MANIFEST', `A ${label} entry is reached through a link: ${entry.path}`);
    }
    if (Number(stat.size) !== entry.bytes || fileDigest(file) !== entry.sha256) {
      throw new SupervisionEngineError('SUPERVISION_PACKAGE_ENTRY',
        `${label} bytes do not match the manifest: ${entry.path}`);
    }
  }
  const guiEntry = manifest.files.find(entry => entry.path === GUI_ENTRY);
  if (!guiEntry) {
    throw new SupervisionEngineError('SUPERVISION_PACKAGE_FIELDS',
      `The ${label} must be a GUI-bearing release package; ${GUI_ENTRY} is missing.`);
  }
  if (!['index.js', 'dist/index.js', 'package.json'].every(name => listed.has(name)) ||
      new Set([...listed].map(name => name.toLowerCase())).size !== listed.size) {
    throw new SupervisionEngineError('SUPERVISION_PACKAGE_FIELDS', `The ${label} is missing a required entry or contains a path alias.`);
  }
  const files = [], directories = [];
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    for (const entry of readdirSync(join(directory, rel), { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const stat = lstatSync(join(directory, childRel));
      if (stat.isSymbolicLink()) {
        throw new SupervisionEngineError('SUPERVISION_PACKAGE_INVENTORY', `A ${label} object is a link: ${childRel}`);
      }
      if (stat.isDirectory()) {
        if (key(realpathSync(join(directory, childRel))) !== key(join(directory, childRel))) {
          throw new SupervisionEngineError('SUPERVISION_PACKAGE_INVENTORY', `A ${label} directory is reached through a link: ${childRel}`);
        }
        directories.push(childRel);
        stack.push(childRel);
      } else {
        if (!stat.isFile() || stat.nlink !== 1) {
          throw new SupervisionEngineError('SUPERVISION_PACKAGE_INVENTORY', `Unexpected ${label} object: ${childRel}`);
        }
        files.push(childRel);
      }
    }
  }
  const allowed = new Set([...listed, MANIFEST_NAME]);
  for (const file of files) {
    if (!allowed.has(file)) {
      throw new SupervisionEngineError('SUPERVISION_PACKAGE_INVENTORY', `Unlisted ${label} file: ${file}`);
    }
  }
  for (const directoryRel of directories) {
    if (!files.some(file => file.startsWith(`${directoryRel}/`))) {
      throw new SupervisionEngineError('SUPERVISION_PACKAGE_INVENTORY', `Unlisted ${label} directory: ${directoryRel}`);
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
    throw new SupervisionEngineError('SUPERVISION_LOCK_UNREADABLE',
      'The cutover lock could not be read; its holder cannot be identified. Stop and reconcile it by hand.', { cause: error });
  }
  exactKeys(record, LOCK_KEYS, 'cutover lock');
  if (!Number.isSafeInteger(record.pid) || record.pid < 1 || !Number.isSafeInteger(record.at) || record.at <= 0) {
    throw new SupervisionEngineError('SUPERVISION_LOCK_UNREADABLE', 'The cutover lock is malformed; its holder cannot be identified.');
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

// Serialize reclamation separately from normal wx ownership. No two readers
// may advance from the same stale observation and remove a new holder's lock.
// The exclusive lock lives in `lockDirectory` (the shared activation work
// directory across protocols); the reclaim gate and archived stale locks stay
// inside this protocol's own `artifactsDirectory` so no foreign work root is
// ever polluted.
function acquireCutoverLock(lockDirectory, artifactsDirectory, label) {
  const lockPath = join(lockDirectory, LOCK_NAME);
  const reclaimPath = join(artifactsDirectory, RECLAIM_LOCK_NAME);
  if (lstatSync(reclaimPath, { throwIfNoEntry: false })) {
    throw new SupervisionEngineError('SUPERVISION_LOCK_BUSY', 'A lock reclamation gate exists. Stop and reconcile it before retrying.');
  }
  try {
    return writeLockRecord(lockPath);
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      throw new SupervisionEngineError('SUPERVISION_LOCK_FAILED', `${label} could not create its cutover lock.`, { cause: error });
    }
  }
  let gate;
  try {
    gate = writeLockRecord(reclaimPath);
  } catch (error) {
    throw new SupervisionEngineError('SUPERVISION_LOCK_BUSY',
      'Another lock reclamation is present or could not be established. Stop and reconcile it before retrying.', { cause: error });
  }
  try {
    const stale = lstatSync(lockPath, { bigint: true });
    const record = readLockRecord(lockPath);
    let dead = false;
    try { process.kill(record.pid, 0); }
    catch (error) { dead = error?.code === 'ESRCH'; }
    if (!dead) throw new SupervisionEngineError('SUPERVISION_LOCK_BUSY',
      `The recorded cutover engine (PID ${record.pid}) could not be proven stopped; no code was moved.`);
    if (JSON.stringify(readLockRecord(lockPath)) !== JSON.stringify(record) || !lockMatches({ lockPath, dev: stale.dev, ino: stale.ino })) {
      throw new SupervisionEngineError('SUPERVISION_LOCK_BUSY', 'The cutover lock changed while it was being examined.');
    }
    renameSync(lockPath, join(artifactsDirectory, `retracted-lock-${randomUUID()}.json`));
    try { return writeLockRecord(lockPath); }
    catch (error) { throw new SupervisionEngineError('SUPERVISION_LOCK_BUSY', 'The stale lock was archived, but this process could not obtain new ownership.', { cause: error }); }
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
 * Create the frozen supervision cutover state API for one private
 * qualification home.
 *
 * preflight() is synchronous and read-only; it establishes the supported
 * baseline (exact 0.4 plugin inventory, paused quiescent schema-2 mailbox,
 * intact original activation.json, exact candidate package under the same
 * qualification fixture root) and returns the plan digest as `approval`.
 * apply({approval}) runs the sealed one-shot forward cutover and publishes
 * the secondary supervision-release marker last. recover({approval}) is the
 * conservative return to the exact retained 0.4 code; it never auto-resumes
 * the forward plan, retains additive candidate work in place and revokes the
 * marker last. status() is read-only.
 */
export function createSupervisionCutover(options) {
  if (!isPlainObject(options)) throw new TypeError('createSupervisionCutover requires an options object.');
  const expectedKeys = new Set(['home', 'packageDirectory', 'expectedManifestSha256', 'assertOffline', 'onBoundary']);
  for (const name of Object.keys(options)) {
    if (!expectedKeys.has(name)) throw new TypeError(`createSupervisionCutover accepts only ${[...expectedKeys].join(', ')}.`);
  }
  const { home, packageDirectory, expectedManifestSha256, assertOffline } = options;
  const onBoundary = options.onBoundary === undefined ? null : options.onBoundary;
  if (typeof home !== 'string' || !home.trim() || !isAbsolute(home)) {
    throw new TypeError('createSupervisionCutover requires an absolute home path.');
  }
  if (typeof expectedManifestSha256 !== 'string' || !HEX64.test(expectedManifestSha256)) {
    throw new TypeError('createSupervisionCutover requires a 64-hex expectedManifestSha256.');
  }
  if (typeof assertOffline !== 'function') {
    throw new TypeError('createSupervisionCutover requires a trusted assertOffline() function.');
  }
  if (onBoundary !== null && typeof onBoundary !== 'function') {
    throw new TypeError('createSupervisionCutover onBoundary must be a function.');
  }

  // Only the exact private qualification home shape is eligible; the current
  // real home is refused redundantly, even if it ever matched the shape.
  if (!isSupervisionQualificationHome(home)) {
    throw new SupervisionEngineError('SUPERVISION_HOME_NOT_QUALIFIED',
      `The supervision cutover operates only on the exact private qualification home under ` +
      `Temp/opencode/sc-activation-qualification-*/home; ${home} is not eligible.`);
  }
  const homeAbsolute = guardComponents(home, 'supervision qualification home');
  requirePlainDirectory(homeAbsolute, 'supervision qualification home');
  if (key(homeAbsolute) === key(resolve(homedir()))) {
    throw new SupervisionEngineError('SUPERVISION_HOME_NOT_QUALIFIED',
      'The current real home is never a supervision qualification profile; no state was changed.');
  }
  if (typeof packageDirectory !== 'string' || !packageDirectory.trim() || !isAbsolute(packageDirectory)) {
    throw new TypeError('createSupervisionCutover requires an absolute packageDirectory path.');
  }
  const packageRoot = guardComponents(packageDirectory, 'supervision candidate package');
  requirePlainDirectory(packageRoot, 'supervision candidate package directory');
  const fixtureRoot = dirname(homeAbsolute);
  const separator = sep.toLowerCase();
  const strictlyUnder = (parent, child) => {
    const p = key(parent), c = key(child);
    return c.length > p.length && c.startsWith(p) && c.slice(p.length).startsWith(separator);
  };
  if (!strictlyUnder(fixtureRoot, packageRoot) || key(packageRoot) === key(homeAbsolute) || strictlyUnder(homeAbsolute, packageRoot)) {
    throw new SupervisionEngineError('SUPERVISION_PACKAGE_LOCATION',
      'The supervision candidate package must live strictly inside the same qualification fixture root ' +
      'as the home, and never inside the qualification home itself.');
  }

  // Canonical paths, derived inside home only.
  const configRoot = join(homeAbsolute, '.config', 'opencode');
  const pluginsRoot = join(configRoot, 'plugins');
  const pluginDirectory = join(pluginsRoot, PLUGIN_ID);
  const mailboxDirectory = join(homeAbsolute, '.local', 'share', 'opencode', 'session-link');
  const mailboxPath = join(mailboxDirectory, 'mailbox.db');
  const activationPermitPath = join(mailboxDirectory, 'activation.json');
  const markerPath = join(mailboxDirectory, SUPERVISION_MARKER_NAME);
  const workDirectory = join(configRoot, WORK_DIRECTORY_NAME);

  const expectedMarkerOf = intent => ({
    version: SUPERVISION_RELEASE_VERSION,
    planId: intent.planId,
    baselineManifestSha256: BASELINE_0_4.manifestSha256,
    packageSha256: expectedManifestSha256,
    mailboxIdentity: { dev: intent.mailboxIdentity.dev, ino: intent.mailboxIdentity.ino },
  });

  const stablePlanOf = intent => ({
    version: 1,
    pluginDirectory,
    packageDirectory: packageRoot,
    packageSha256: expectedManifestSha256,
    baselineManifestSha256: BASELINE_0_4.manifestSha256,
    mailboxIdentity: { dev: intent.mailboxIdentity.dev, ino: intent.mailboxIdentity.ino },
    activationPermitSha256: intent.activationPermitSha256,
    // The approval binds the exact baseline logical content: changed rows
    // on the same file identity cannot reuse an earlier approval.
    originalFingerprint: intent.original.fingerprint.sha256,
  });

  const buildIntentDocument = (baseline, mailbox, permit) => ({
    type: 'supervision-cutover-intent',
    version: 1,
    planId: randomUUID(),
    createdAt: Date.now(),
    pluginDirectory,
    packageDirectory: packageRoot,
    packageSha256: expectedManifestSha256,
    baselineManifestSha256: BASELINE_0_4.manifestSha256,
    mailboxPath,
    mailboxIdentity: { dev: mailbox.identity.dev, ino: mailbox.identity.ino },
    original: { digest: fileDigest(mailboxPath), fingerprint: mailbox.fingerprint },
    activationPermitSha256: permit.digest,
  });

  return buildCutoverEngine(Object.freeze({
    homeAbsolute,
    configRoot,
    pluginsRoot,
    pluginDirectory,
    mailboxDirectory,
    mailboxPath,
    activationPermitPath,
    markerPath,
    workDirectory,
    // The RC engine keeps its exclusive lock inside its own work root.
    lockDirectory: workDirectory,
    packageRoot,
    expectedManifestSha256,
    baselineExpectation: Object.freeze({ ...BASELINE_0_4 }),
    candidateExpectation: Object.freeze({ ...CANDIDATE_0_5, manifestSha256: expectedManifestSha256 }),
    boundaries: SUPERVISION_BOUNDARIES,
    assertOffline,
    onBoundary,
    candidateLabel: 'supervision-0.5.0-rc.1',
    intentType: 'supervision-cutover-intent',
    intentKeys: INTENT_KEYS,
    stablePlanOf,
    buildIntentDocument,
    validateIntentExtras: () => {},
    markerBytesOf: intent => Buffer.from(JSON.stringify(expectedMarkerOf(intent)), 'utf8'),
    readMarkerDocument: () => {
      try {
        return readSupervisionCutoverPermit({ directory: mailboxDirectory, packageSha256: expectedManifestSha256 });
      } catch (error) {
        throw new SupervisionEngineError('SUPERVISION_MARKER_INVALID',
          'The supervision release marker is missing or invalid; the artifacts are retained for examination.', { cause: error });
      }
    },
    requireMarkerMatchesPlan: (document, intent) => {
      if (document.planId !== intent.planId ||
        document.packageSha256 !== expectedManifestSha256 ||
        document.baselineManifestSha256 !== BASELINE_0_4.manifestSha256 ||
        document.mailboxIdentity.dev !== intent.mailboxIdentity.dev ||
        document.mailboxIdentity.ino !== intent.mailboxIdentity.ino) {
        throw new SupervisionEngineError('SUPERVISION_MARKER_CONFLICT',
          'The published supervision release marker does not match the sealed plan; it is never overwritten. Stop and reconcile.');
      }
    },
    finalSummaryOf: (intent, facts) => Object.freeze({
      planId: intent.planId,
      approval: facts.approval,
      boundaries: facts.boundaries,
      plugin: 'supervision-0.5.0-rc.1',
      retained: facts.retained,
      marker: Object.freeze({
        path: markerPath, planId: intent.planId,
        packageSha256: expectedManifestSha256,
        baselineManifestSha256: BASELINE_0_4.manifestSha256,
        mailboxIdentity: { dev: intent.mailboxIdentity.dev, ino: intent.mailboxIdentity.ino },
      }),
      mailbox: Object.freeze({
        identity: intent.mailboxIdentity,
        fingerprint: intent.original.fingerprint.sha256,
        mode: 'paused',
      }),
      activationPermit: 'byte-identical',
    }),
    decorateFreshPreflight: report => report,
    decorateRecoveryResult: summary => summary,
    statusExtras: () => ({}),
    // The RC engine has no supervision grant concept at all.
    peekGrant: () => ({ exists: false, path: null }),
    requireGrantAbsent: () => {},
    precheckGrantForArchive: () => {},
    ensureGrantArchived: () => ({ archived: false }),
    grantStatus: () => 'absent',
  }));
}

// The one shared file-step engine core. Both factories seal every difference
// (paths, release expectations, marker/intent shapes, grant policy, report
// decorations) into the spec and run this same proven machinery; nothing
// protocol-specific may branch in here beyond the injected hooks.
function buildCutoverEngine(spec) {
  const {
    homeAbsolute, configRoot, pluginsRoot, pluginDirectory, mailboxDirectory, mailboxPath,
    activationPermitPath, markerPath, workDirectory, lockDirectory, packageRoot,
    expectedManifestSha256, baselineExpectation, candidateExpectation, boundaries,
    assertOffline, onBoundary, intentType, intentKeys, buildIntentDocument, validateIntentExtras,
    stablePlanOf, markerBytesOf, readMarkerDocument, requireMarkerMatchesPlan, finalSummaryOf,
    decorateFreshPreflight, decorateRecoveryResult, statusExtras, candidateLabel,
    peekGrant, requireGrantAbsent, precheckGrantForArchive, ensureGrantArchived, grantStatus,
  } = spec;

  const journalPath = join(workDirectory, JOURNAL_NAME);
  const intentPath = join(workDirectory, INTENT_NAME);
  // Staging, retained, rejected and retracted trees live under the durable
  // work directory (never inside the plugin discovery root), on the same
  // volume as the live plugin code so cutover renames stay atomic.
  const stageFor = planId => join(workDirectory, STAGE_PREFIX + planId);
  const retainedFor = planId => join(workDirectory, RETAINED_PREFIX + planId);
  const rejectedFor = planId => join(workDirectory, REJECTED_PREFIX + planId);
  const retractedFor = planId => join(workDirectory, RETRACTED_PREFIX + planId + '.json');
  let heldLock;

  // The trusted offline predicate. It throws when offline is not established.
  // Only the documented synchronous true (or an undefined confirmation) is
  // accepted; called before every cutover step and before the marker write.
  const requireOffline = () => {
    const result = assertOffline();
    if (result !== true && result !== undefined) {
      throw new SupervisionEngineError('SUPERVISION_NOT_OFFLINE',
        'The trusted offline predicate did not synchronously confirm the profile is offline; no state was changed.');
    }
    if (heldLock && !lockMatches(heldLock)) {
      throw new SupervisionEngineError('SUPERVISION_LOCK_BUSY', 'The exact cutover lock changed; no further file moves were made.');
    }
  };

  const verifyBaselinePlugin = () => verifyPackageTree(pluginDirectory, baselineExpectation, 'installed 0.4 baseline package');
  const verifyCandidatePackage = () => verifyPackageTree(packageRoot, candidateExpectation, 'supervision candidate package');
  const verifyInstalledCandidate = () => verifyPackageTree(pluginDirectory, candidateExpectation, 'installed supervision candidate');

  // -------------------------------------------------------------- state reads

  function workDirEntries() {
    if (!lstatSync(workDirectory, { throwIfNoEntry: false })) return [];
    requirePlainDirectory(workDirectory, 'supervision cutover work directory');
    return readdirSync(workDirectory);
  }

  function activeTrees(entries) {
    return entries.filter(entry => ACTIVE_TREE_PREFIXES.some(prefix => entry.startsWith(prefix)));
  }

  function requireNoForeignActiveTrees(planId) {
    for (const entry of activeTrees(workDirEntries())) {
      if (!ACTIVE_TREE_PREFIXES.some(prefix => entry === prefix + planId)) {
        throw new SupervisionEngineError('SUPERVISION_CONFLICTING_ARTIFACTS',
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
      throw new SupervisionEngineError('SUPERVISION_CONFLICTING_ARTIFACTS',
        `The cutover work directory holds unexpected artifacts; retained for examination: ${unexpected.join(', ')}`);
    }
  }

  function peekMarker() {
    return { exists: Boolean(lstatSync(markerPath, { throwIfNoEntry: false })), path: markerPath };
  }

  // ---------------------------------------------------- mailbox and permit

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
      throw new SupervisionEngineError('SUPERVISION_MAILBOX_VERIFY_FAILED',
        'The mailbox delivery and wait ledger could not be read.', { cause: error });
    }
    if (!Number.isSafeInteger(unconfirmed) || !Number.isSafeInteger(waits) || unconfirmed < 0 || waits < 0) {
      throw new SupervisionEngineError('SUPERVISION_MAILBOX_VERIFY_FAILED', 'The delivery or wait count could not be verified.');
    }
    if (unconfirmed > 0 || waits > 0) {
      throw new SupervisionEngineError('SUPERVISION_WORK_IN_FLIGHT',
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
      throw new SupervisionEngineError('SUPERVISION_MAILBOX_UNREADABLE',
        'The canonical mailbox could not be opened read-only. Let SQLite settle the stopped writers and retry.', { cause: error });
    }
    try {
      const version = readSchemaVersion(db);
      if (version !== 2) {
        throw new SupervisionEngineError('SUPERVISION_UNSUPPORTED_SCHEMA',
          `The canonical mailbox is schema version ${version}; the supervision cutover requires the exact adopted schema-2 mailbox.`);
      }
      requireCatalog(db, 2);
      let mode;
      try {
        mode = makeRunMode(db).read();
      } catch (error) {
        throw new SupervisionEngineError('SUPERVISION_MAILBOX_VERIFY_FAILED',
          `The mailbox run mode could not be read: ${error?.message ?? error}`, { cause: error });
      }
      if (mode.mode !== 'paused') {
        throw new SupervisionEngineError('SUPERVISION_NOT_PAUSED',
          `The mailbox run mode is "${mode.mode}"; the supervision cutover requires a ready paused mailbox. ` +
          'Pause it through the operator path and retry; no state was changed.');
      }
      const quiescent = requireQuiescentWork(db);
      const fingerprint = fingerprintMailbox(db);
      return { identity, fingerprint, mode: mode.mode, quiescent };
    } catch (error) {
      if (error instanceof SupervisionEngineError) throw error;
      throw new SupervisionEngineError('SUPERVISION_MAILBOX_VERIFY_FAILED',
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
      throw new SupervisionEngineError('SUPERVISION_ACTIVATION_PERMIT',
        'The original 0.4 activation permit is missing or not a plain file; the rollback path it protects is not ' +
        'reconcilable. Nothing was changed.', { cause: error });
    }
    if (stat.size === 0 || stat.size > 4096) {
      throw new SupervisionEngineError('SUPERVISION_ACTIVATION_PERMIT',
        'The original 0.4 activation permit is not the published size; nothing was changed.');
    }
    let permit;
    try {
      permit = readActivationPermit({ directory: mailboxDirectory, packageSha256: BASELINE_0_4.manifestSha256 });
    } catch (error) {
      throw new SupervisionEngineError('SUPERVISION_ACTIVATION_PERMIT',
        'The original 0.4 activation permit is missing or invalid; the rollback path it protects is not reconcilable. ' +
        'Nothing was changed.', { cause: error });
    }
    return { digest: fileDigest(activationPermitPath), permit };
  }

  function requirePermitIntact(permit, intent, mailboxIdentity) {
    if (permit.digest !== intent.activationPermitSha256) {
      throw new SupervisionEngineError('SUPERVISION_ACTIVATION_PERMIT',
        'The original activation.json bytes changed since the plan was sealed; it must stay byte-identical. ' +
        'The artifacts are retained for examination.');
    }
    if (permit.permit.mailboxIdentity.dev !== mailboxIdentity.dev ||
      permit.permit.mailboxIdentity.ino !== mailboxIdentity.ino) {
      throw new SupervisionEngineError('SUPERVISION_ACTIVATION_PERMIT',
        'The original activation permit no longer pins this exact mailbox file; nothing was changed.');
    }
  }

  // ------------------------------------------------------------------ intent

  const approvalOf = intent => sha(JSON.stringify(stablePlanOf(intent)));

  function validateSealedFingerprint(fingerprint, label) {
    if (!isPlainObject(fingerprint) || fingerprint.version !== 2 || !HEX64.test(fingerprint.sha256 ?? '') ||
      !Array.isArray(fingerprint.schema) || !Array.isArray(fingerprint.tables) ||
      fingerprint.schema.some(item => !isPlainObject(item) || typeof item.name !== 'string' ||
        typeof item.type !== 'string' || typeof item.table !== 'string' || !HEX64.test(item.sha256 ?? '')) ||
      fingerprint.tables.some(item => !isPlainObject(item) || typeof item.name !== 'string' ||
        !Number.isSafeInteger(item.rows) || item.rows < 0 || !HEX64.test(item.sha256 ?? ''))) {
      throw new SupervisionEngineError('SUPERVISION_INTENT_DAMAGED',
        `The sealed ${label} does not hold an exact schema-2 logical fingerprint.`);
    }
    return true;
  }

  function readSealedIntent() {
    if (!lstatSync(intentPath, { throwIfNoEntry: false })) return null;
    requirePlainFile(intentPath, 'sealed supervision cutover intent');
    let intent;
    try {
      intent = JSON.parse(readFileSync(intentPath, 'utf8'));
    } catch (error) {
      throw new SupervisionEngineError('SUPERVISION_INTENT_DAMAGED',
        'The sealed supervision cutover intent could not be parsed; the artifacts are retained for examination.', { cause: error });
    }
    exactKeys(intent, intentKeys, 'sealed supervision cutover intent');
    if (intent.type !== intentType || intent.version !== 1 || !UUID_V4.test(intent.planId) ||
      !Number.isSafeInteger(intent.createdAt) || intent.createdAt <= 0 ||
      !isAbsolute(intent.pluginDirectory) || !isAbsolute(intent.packageDirectory) || !isAbsolute(intent.mailboxPath) ||
      !HEX64.test(intent.packageSha256) || intent.packageSha256 !== expectedManifestSha256 ||
      !HEX64.test(intent.baselineManifestSha256) || intent.baselineManifestSha256 !== BASELINE_0_4.manifestSha256) {
      throw new SupervisionEngineError('SUPERVISION_INTENT_DAMAGED', 'The sealed supervision cutover intent is not the exact version-1 shape.');
    }
    if (!isPlainObject(intent.original) || !HEX64.test(intent.original.digest ?? '') ||
      !isPlainObject(intent.original.fingerprint) ||
      !isPlainObject(intent.mailboxIdentity) ||
      typeof intent.mailboxIdentity.dev !== 'string' || !DECIMAL_ID.test(intent.mailboxIdentity.dev) ||
      typeof intent.mailboxIdentity.ino !== 'string' || !DECIMAL_ID.test(intent.mailboxIdentity.ino) ||
      !HEX64.test(intent.activationPermitSha256 ?? '')) {
      throw new SupervisionEngineError('SUPERVISION_INTENT_DAMAGED',
        'The sealed supervision cutover intent does not hold exact identity and fingerprint proofs.');
    }
    // Protocol-specific sealed facts (production pins the operator SPKI and
    // the qualification receipt hash) are validated by the factory hook.
    validateIntentExtras(intent);
    validateSealedFingerprint(intent.original.fingerprint, 'supervision cutover intent');
    return intent;
  }

  // One-flushed sealed intent: a single exclusive write, flushed once, then
  // read back and verified before anything else happens.
  function sealIntent(intent) {
    const bytes = `${JSON.stringify(intent)}\n`;
    let fd;
    try {
      fd = openSync(intentPath, 'wx');
    } catch (error) {
      throw new SupervisionEngineError('SUPERVISION_INTENT_EXISTS',
        'The supervision cutover intent already exists; a new plan was never sealed. Use recover with the recorded approval.', { cause: error });
    }
    try {
      if (writeSync(fd, bytes) !== Buffer.byteLength(bytes)) throw new Error('Incomplete durable intent write.');
      fsyncSync(fd);
    } catch (error) {
      throw new SupervisionEngineError('SUPERVISION_INTENT_WRITE',
        'The supervision cutover intent could not be flushed durably.', { cause: error });
    } finally {
      try { closeSync(fd); } catch { /* the flush itself already succeeded or failed */ }
    }
    const sealed = readSealedIntent();
    if (JSON.stringify(sealed) !== JSON.stringify(intent)) {
      throw new SupervisionEngineError('SUPERVISION_INTENT_WRITE',
        'The sealed supervision cutover intent did not read back identically; the artifacts are retained for examination.');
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

  // The journal is append-only evidence and may hold records of several
  // sequential plans; boundary states of one plan filter by its identifier.
  function boundaryStates(planId) {
    const states = {};
    for (const record of loadJournalRecords(journalPath, boundaries)) {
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
        throw new SupervisionEngineError('SUPERVISION_CONFLICTING_ARTIFACTS',
          `${label} holds a link; refusing to move it: ${current}`);
      }
      if (info.isDirectory()) {
        for (const entry of readdirSync(current, { withFileTypes: true })) stack.push(join(current, entry.name));
      } else if (!info.isFile() || info.nlink !== 1) {
        throw new SupervisionEngineError('SUPERVISION_CONFLICTING_ARTIFACTS', `${label} holds a non-plain object: ${current}`);
      }
    }
  }

  // Copy the verified candidate tree into a fresh same-volume staging
  // directory under the durable work directory, outside plugin discovery.
  // Every copied file is flushed before the atomic rename.
  function stagePackage(planId) {
    const stage = stageFor(planId);
    if (lstatSync(stage, { throwIfNoEntry: false })) throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS', 'The proposed stage already exists; no existing bytes were replaced.');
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
          throw new SupervisionEngineError('SUPERVISION_PACKAGE_INVENTORY', `The supervision candidate holds a link: ${childRel}`);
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
  //    destructive step. The staged tree is verified byte-for-byte.
  function ensureCodeStaged(intent) {
    requireNoForeignActiveTrees(intent.planId);
    requireOffline();
    boundary('code-staged', 'red', intent.planId, { packageSha256: expectedManifestSha256 });
    fenceMailbox(intent, intent.original.fingerprint);
    const staged = stagePackage(intent.planId);
    const stagedShape = verifyPackageTree(staged, candidateExpectation, 'staged supervision candidate');
    syncDirectoryBestEffort(workDirectory);
    boundary('code-staged', 'green', intent.planId, {
      packageSha256: expectedManifestSha256, files: stagedShape.files, staged: basename(staged),
    });
  }

  // 2) Retire the exact 0.4 baseline to its retained tree under the durable
  //    work directory, outside plugin discovery. The retained tree is the
  //    only source recovery may ever restore.
  function ensureBaselineRetired(intent) {
    requireNoForeignActiveTrees(intent.planId);
    requirePlainDirectory(pluginDirectory, 'installed plugin directory');
    const baseline = verifyBaselinePlugin();
    requireOffline();
    boundary('baseline-retired', 'red', intent.planId, { baselineManifestSha256: BASELINE_0_4.manifestSha256 });
    const retained = retainedFor(intent.planId);
    if (lstatSync(retained, { throwIfNoEntry: false })) {
      throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
        'A retained baseline already exists for this plan; the state cannot be decided. Stop and reconcile.');
    }
    fenceMailbox(intent, intent.original.fingerprint);
    renameSync(pluginDirectory, retained);
    syncDirectoryBestEffort(pluginsRoot);
    verifyPackageTree(retained, baselineExpectation, 'retained 0.4 baseline package');
    if (lstatSync(pluginDirectory, { throwIfNoEntry: false })) {
      throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
        'The live plugin directory still exists after retirement; the state cannot be decided.');
    }
    boundary('baseline-retired', 'green', intent.planId, {
      baselineManifestSha256: BASELINE_0_4.manifestSha256, files: baseline.files, retained: basename(retained),
    });
  }

  // 3) Install the verified candidate through one atomic same-volume rename;
  //    re-read full hashes after the rename.
  function ensureCodeInstalled(intent) {
    requireNoForeignActiveTrees(intent.planId);
    if (lstatSync(pluginDirectory, { throwIfNoEntry: false })) {
      throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
        'The live plugin directory already holds code before the candidate install; stop and reconcile.');
    }
    if (!lstatSync(retainedFor(intent.planId), { throwIfNoEntry: false })) {
      throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
        'The 0.4 baseline has not been retired; the candidate cannot be installed. Stop and reconcile.');
    }
    const stage = stageFor(intent.planId);
    if (!lstatSync(stage, { throwIfNoEntry: false })) stagePackage(intent.planId);
    verifyPackageTree(stage, candidateExpectation, 'staged supervision candidate');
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

  // --------------------------------------------------------------- the marker

  // Publication uses a no-replace link from a flushed temporary file. If the
  // process dies before removing the temporary link, the two exact owned
  // names identify one file. Runtime intentionally refuses the two-link
  // state, and recovery may normalize it before archiving the marker.
  // The exact published bytes come from the factory hook: the canonical v1
  // marker shape for RC, the canonical v2 permit shape for production.
  function isPublicationPair(intent) {
    const markerBytes = markerBytesOf(intent);
    const temporary = `${markerPath}.tmp-${intent.planId}`;
    const a = lstatSync(temporary, { bigint: true, throwIfNoEntry: false });
    const b = lstatSync(markerPath, { bigint: true, throwIfNoEntry: false });
    if (!a || !b || a.nlink !== 2n || b.nlink !== 2n || a.dev !== b.dev || a.ino !== b.ino || !a.isFile() || !b.isFile() || a.size > 4096n) return false;
    return key(realpathSync(temporary)) === key(temporary) && key(realpathSync(markerPath)) === key(markerPath) &&
      readFileSync(temporary).equals(markerBytes) && readFileSync(markerPath).equals(markerBytes);
  }

  // 4) Publish the secondary supervision-release marker last, exclusively and
  //    atomically, only over the verified completed cutover.
  function ensureMarkerPublished(intent) {
    const markerBytes = markerBytesOf(intent);
    const present = lstatSync(markerPath, { throwIfNoEntry: false });
    if (present) {
      const document = readMarkerDocument();
      requireMarkerMatchesPlan(document, intent);
      verifyCompletedState(intent);
      return;
    }
    // Prerequisites re-read fresh: exact candidate code, byte-identical
    // activation permit, same-mailbox exact identity and unchanged logical
    // content, still paused.
    verifyInstalledCandidate();
    const permit = inspectActivationPermit();
    requirePermitIntact(permit, intent, intent.mailboxIdentity);
    const stat = requirePlainFile(mailboxPath, 'canonical mailbox database');
    requireSameIdentity(identityOf(stat, 'canonical mailbox database'), intent.mailboxIdentity, 'The canonical mailbox');
    const mailbox = inspectVerifiedMailbox();
    if (mailbox.fingerprint.sha256 !== intent.original.fingerprint.sha256) {
      throw new SupervisionEngineError('SUPERVISION_BASELINE_CHANGED',
        'The schema-2 mailbox no longer matches the complete logical fingerprint sealed in the intent; stop and reconcile.');
    }
    // Safe grant default: no supervision grant may exist at publication time.
    // A grant that appeared after the plan was sealed is never activated or
    // superseded opportunistically; it must be reconciled first.
    requireGrantAbsent('publication');
    const temporary = `${markerPath}.tmp-${intent.planId}`;
    requireOffline();
    if (lstatSync(temporary, { throwIfNoEntry: false })) {
      requirePlainFile(temporary, 'supervision marker staging file');
      if (!readFileSync(temporary).equals(markerBytes)) {
        throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS', 'The marker staging file holds unknown bytes and was retained.');
      }
    }
    if (!lstatSync(temporary, { throwIfNoEntry: false })) {
      let fd;
      try {
        fd = openSync(temporary, 'wx');
      } catch (error) {
        throw new SupervisionEngineError('SUPERVISION_MARKER_WRITE',
          'The supervision marker staging file could not be created.', { cause: error });
      }
      try {
        if (writeSync(fd, markerBytes) !== markerBytes.length) throw new Error('Incomplete marker write.');
        fsyncSync(fd);
      } catch (error) {
        throw new SupervisionEngineError('SUPERVISION_MARKER_WRITE',
          'The supervision marker could not be flushed durably.', { cause: error });
      } finally {
        try { closeSync(fd); } catch { /* the flush itself already succeeded or failed */ }
      }
    }
    requireOffline();
    boundary('marker-published', 'red', intent.planId, { packageSha256: expectedManifestSha256 });
    fenceMailbox(intent, intent.original.fingerprint);
    if (lstatSync(markerPath, { throwIfNoEntry: false })) {
      throw new SupervisionEngineError('SUPERVISION_MARKER_CONFLICT', 'A marker appeared during publication; nothing was overwritten.');
    }
    requirePlainFile(temporary, 'supervision marker staging file');
    if (!readFileSync(temporary).equals(markerBytes)) {
      throw new SupervisionEngineError('SUPERVISION_MARKER_CONFLICT', 'The staged marker changed before publication. Nothing was published.');
    }
    try { linkSync(temporary, markerPath); }
    catch (error) {
      if (error?.code === 'EEXIST') throw new SupervisionEngineError('SUPERVISION_MARKER_CONFLICT', 'A published marker already exists. Nothing was overwritten.', { cause: error });
      throw error;
    }
    syncDirectoryBestEffort(mailboxDirectory);
    boundary('marker-published', 'red', intent.planId, { linkEstablished: true });
    fenceMailbox(intent, intent.original.fingerprint);
    if (!isPublicationPair(intent)) throw new SupervisionEngineError('SUPERVISION_MARKER_CONFLICT', 'The two publication links do not match the exact sealed marker.');
    unlinkSync(temporary); // Only the duplicate name, not the marker bytes.
    syncDirectoryBestEffort(mailboxDirectory);
    const published = readMarkerDocument();
    requireMarkerMatchesPlan(published, intent);
    boundary('marker-published', 'green', intent.planId, {
      markerDigest: sha(markerBytes), packageSha256: expectedManifestSha256,
      baselineManifestSha256: BASELINE_0_4.manifestSha256, mailboxIdentity: intent.mailboxIdentity,
    });
    verifyCompletedState(intent);
  }

  // After the marker: the completed cutover is re-verified by inventory and
  // identity. The engine itself never resumes or re-admits anything; a
  // running candidate keeps its own paused policy.
  function verifyCompletedState(intent) {
    verifyInstalledCandidate();
    const stat = requirePlainFile(mailboxPath, 'canonical mailbox database');
    requireSameIdentity(identityOf(stat, 'canonical mailbox database'), intent.mailboxIdentity, 'The permitted mailbox');
    const permit = inspectActivationPermit();
    requirePermitIntact(permit, intent, intent.mailboxIdentity);
    inspectVerifiedMailbox();
  }

  // ----------------------------------------------------- conservative recovery

  // The current paused mailbox, whatever legitimate work the candidate
  // recorded: same exact file identity, schema 2 with the supported catalog,
  // paused, no in-flight work, intact original activation permit. Added and
  // updated rows are accepted as the latest state; nothing is restored and no
  // historical preservation is claimed from the sealed fingerprint here. The
  // caller compares the latest full logical fingerprint immediately around
  // the rollback to prove the rollback itself wrote nothing.
  function verifyCurrentMailbox(intent) {
    const mailbox = inspectVerifiedMailbox();
    requireSameIdentity(mailbox.identity, intent.mailboxIdentity, 'The canonical mailbox');
    const permit = inspectActivationPermit();
    requirePermitIntact(permit, intent, mailbox.identity);
    return mailbox;
  }

  function fenceMailbox(intent, fingerprint) {
    requireOffline();
    const current = verifyCurrentMailbox(intent);
    if (current.fingerprint.sha256 !== fingerprint.sha256) {
      throw new SupervisionEngineError('SUPERVISION_BASELINE_CHANGED', 'The mailbox changed during the offline switch. Stop and reconcile before moving more code.');
    }
    requireOffline();
  }

  // Return the exact retained 0.4 code to the live plugin directory. Unknown
  // installed bytes are refused, never moved blind; the installed candidate
  // is retained as a rejected- evidence tree, never deleted.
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
        throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
          'The installed plugin tree is neither the exact 0.4 baseline nor the exact supervision candidate; ' +
          'stop and reconcile. The artifacts are retained for examination.',
          { cause: candidateError ?? baselineError });
      }
      if (kind === 'baseline') {
        if (lstatSync(retained, { throwIfNoEntry: false })) {
          throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
            'Both the live 0.4 plugin directory and its retained baseline exist; the state cannot be decided. Stop and reconcile.');
        }
        return { action: 'none', rejected: lstatSync(rejected, { throwIfNoEntry: false }) ? rejected : null };
      }
      if (!lstatSync(retained, { throwIfNoEntry: false })) {
        throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
          'The supervision candidate is installed without its retained 0.4 baseline; the exact code cannot be returned. Stop and reconcile.');
      }
      requirePlainDirectory(retained, 'retained 0.4 baseline package');
      verifyPackageTree(retained, baselineExpectation, 'retained 0.4 baseline package');
      requireOffline();
      boundary('baseline-returned', 'red', intent.planId, { rejected: basename(rejected) });
      fence();
      renameSync(pluginDirectory, rejected);
      fence();
      renameSync(retained, pluginDirectory);
      syncDirectoryBestEffort(pluginsRoot);
      verifyBaselinePlugin();
      boundary('baseline-returned', 'green', intent.planId, {
        rejected: basename(rejected), baselineManifestSha256: BASELINE_0_4.manifestSha256,
      });
      return { action: 'returned', rejected };
    }
    // The live plugin directory is absent: an interruption between the two
    // renames of the retirement or of the return itself. Only the exact
    // retained baseline may complete it.
    if (!lstatSync(retained, { throwIfNoEntry: false })) {
      throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
        'The live plugin directory is missing and no retained 0.4 baseline exists; the state cannot be decided. Stop and reconcile.');
    }
    requirePlainDirectory(retained, 'retained 0.4 baseline package');
    verifyPackageTree(retained, baselineExpectation, 'retained 0.4 baseline package');
    requireOffline();
    boundary('baseline-returned', 'red', intent.planId, { recovered: true });
    fence();
    renameSync(retained, pluginDirectory);
    syncDirectoryBestEffort(pluginsRoot);
    verifyBaselinePlugin();
    boundary('baseline-returned', 'green', intent.planId, { recovered: true });
    return { action: 'returned', rejected: lstatSync(rejected, { throwIfNoEntry: false }) ? rejected : null };
  }

  // Read-only precheck of everything ensureMarkerRetracted would touch: a
  // marker that is present but not exactly this plan's, or a staging file
  // with unknown bytes, must stop recovery before any code moves.
  function precheckMarkerForRetraction(intent) {
    const markerBytes = markerBytesOf(intent);
    const temporary = `${markerPath}.tmp-${intent.planId}`;
    if (isPublicationPair(intent)) {
      if (lstatSync(join(workDirectory, `retracted-marker-${intent.planId}.json`), { throwIfNoEntry: false })) {
        throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS', 'Publication links and the retracted marker archive both exist.');
      }
      return;
    }
    if (lstatSync(temporary, { throwIfNoEntry: false })) {
      requirePlainFile(temporary, 'supervision marker staging file');
      if (!readFileSync(temporary).equals(markerBytes) || lstatSync(join(workDirectory, `retracted-marker-temp-${intent.planId}.json`), { throwIfNoEntry: false })) {
        throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
          'The supervision marker staging file holds unknown bytes or an archive collision exists; stop and reconcile.');
      }
    }
    if (!lstatSync(markerPath, { throwIfNoEntry: false })) return;
    if (lstatSync(join(workDirectory, `retracted-marker-${intent.planId}.json`), { throwIfNoEntry: false })) {
      throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS', 'A published marker and its retracted archive both exist. Nothing was removed.');
    }
    const document = readMarkerDocument();
    requireMarkerMatchesPlan(document, intent);
    if (!readFileSync(markerPath).equals(markerBytesOf(intent))) throw new SupervisionEngineError('SUPERVISION_MARKER_CONFLICT', 'The marker bytes changed; code and marker were left in place.');
  }

  // Revoke the secondary marker last, only after the exact 0.4 code is back.
  // Retain the marker bytes outside the mailbox; an archived marker cannot
  // authorize startup. Unknown bytes and existing destinations are refused.
  function ensureMarkerRetracted(intent, fence) {
    const markerBytes = markerBytesOf(intent);
    const temporary = `${markerPath}.tmp-${intent.planId}`;
    if (isPublicationPair(intent)) {
      fence();
      if (!isPublicationPair(intent)) throw new SupervisionEngineError('SUPERVISION_MARKER_CONFLICT', 'The interrupted publication pair changed.');
      unlinkSync(temporary); // Both names were verified as the same file.
      syncDirectoryBestEffort(mailboxDirectory);
    }
    if (lstatSync(temporary, { throwIfNoEntry: false })) {
      requirePlainFile(temporary, 'supervision marker staging file');
      if (!readFileSync(temporary).equals(markerBytes)) {
        throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
          'The supervision marker staging file holds unknown bytes; stop and reconcile. Nothing was removed.');
      }
      fence();
      const target = join(workDirectory, `retracted-marker-temp-${intent.planId}.json`);
      if (lstatSync(target, { throwIfNoEntry: false })) throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS', 'Marker staging archive already exists.');
      renameSync(temporary, target);
      syncDirectoryBestEffort(mailboxDirectory);
    }
    if (!lstatSync(markerPath, { throwIfNoEntry: false })) {
      const archive = join(workDirectory, `retracted-marker-${intent.planId}.json`);
      if (!lstatSync(archive, { throwIfNoEntry: false })) return { retracted: false };
      requirePlainFile(archive, 'retracted marker archive');
      if (fileDigest(archive) !== sha(markerBytes)) throw new SupervisionEngineError('SUPERVISION_MARKER_CONFLICT', 'The retracted marker archive changed.');
      return { retracted: true };
    }
    const document = readMarkerDocument();
    requireMarkerMatchesPlan(document, intent);
    requireOffline();
    boundary('marker-retracted', 'red', intent.planId, { markerDigest: sha(markerBytes) });
    fence();
    const target = join(workDirectory, `retracted-marker-${intent.planId}.json`);
    if (lstatSync(target, { throwIfNoEntry: false })) throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS', 'Marker archive already exists.');
    const before = fileDigest(markerPath);
    requireMarkerMatchesPlan(readMarkerDocument(), intent);
    if (before !== sha(markerBytes)) throw new SupervisionEngineError('SUPERVISION_MARKER_CONFLICT', 'The marker bytes changed before archival.');
    renameSync(markerPath, target);
    syncDirectoryBestEffort(mailboxDirectory);
    syncDirectoryBestEffort(workDirectory);
    if (fileDigest(target) !== before) throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS', 'The archived marker no longer matches its original bytes.');
    if (lstatSync(markerPath, { throwIfNoEntry: false })) {
      throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
        'The supervision release marker still exists after retraction; the state cannot be decided.');
    }
    boundary('marker-retracted', 'green', intent.planId, { markerDigest: before, archive: basename(target) });
    return { retracted: true };
  }

  // Archive the sealed intent under its retracted name: evidence is preserved
  // byte-exact and never deleted, while the profile returns to a state where
  // a fresh plan can be sealed.
  function ensurePlanRetracted(intent, fence) {
    const archive = retractedFor(intent.planId);
    if (lstatSync(archive, { throwIfNoEntry: false })) {
      throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
        'A retracted intent archive already exists for this plan; the state cannot be decided. Stop and reconcile.');
    }
    requireOffline();
    boundary('plan-retracted', 'red', intent.planId, {});
    fence();
    renameSync(intentPath, archive);
    syncDirectoryBestEffort(workDirectory);
    if (lstatSync(intentPath, { throwIfNoEntry: false }) || !lstatSync(archive, { throwIfNoEntry: false })) {
      throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
        'The sealed intent was not archived exactly; the state cannot be decided.');
    }
    if (readFileSync(archive, 'utf8').trim() !== JSON.stringify(intent)) {
      throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
        'The archived intent bytes do not match the sealed plan; stop and reconcile.');
    }
    boundary('plan-retracted', 'green', intent.planId, { archive: basename(archive) });
    return archive;
  }

  function returnToBaseline(intent) {
    requireNoUnexpectedEntries();
    requireNoForeignActiveTrees(intent.planId);
    loadJournalRecords(journalPath, boundaries);
    // 1) The current paused mailbox is verified first: if it is not the
    //    exact same schema-2 file, or the original permit is not intact,
    //    recovery reports and moves no code at all. The latest full logical
    //    fingerprint (including authorized candidate work) is captured here.
    const before = verifyCurrentMailbox(intent);
    const fence = () => fenceMailbox(intent, before.fingerprint);
    // 2) A published marker of this plan, and any leftover staging file, are
    //    validated read-only before any code moves: an unknown marker means
    //    the state cannot be decided and nothing is changed. The current
    //    supervision grant (when one exists) is likewise proven plain,
    //    bounded, exactly readable and free of an archive collision before
    //    any code moves.
    precheckMarkerForRetraction(intent);
    precheckGrantForArchive(intent);
    const stage = stageFor(intent.planId);
    const abandoned = join(workDirectory, ABANDONED_PREFIX + intent.planId);
    if (lstatSync(stage, { throwIfNoEntry: false })) {
      requirePlainDirectory(stage, 'supervision staging directory');
      inspectPreservedTree(stage, 'supervision staging directory');
      if (lstatSync(abandoned, { throwIfNoEntry: false })) {
        throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS', 'Both staged and abandoned candidate trees exist. No tree was overwritten.');
      }
    }
    // 3) Restore only the exact retained 0.4 code.
    const returned = ensureBaselineReturned(intent, fence);
    // 4) Retain incomplete staging evidence outside plugin discovery too.
    if (lstatSync(stage, { throwIfNoEntry: false })) {
      fence();
      renameSync(stage, abandoned);
      syncDirectoryBestEffort(workDirectory);
    }
    // 5) Archive the current supervision grant (exact bytes and identity,
    //    even stale or invalid) into the protected work tree as inert
    //    evidence; nothing is validated, replaced or deleted blindly.
    const grant = ensureGrantArchived(intent, fence, boundary, requireOffline);
    // 6) Revoke the marker last.
    const marker = ensureMarkerRetracted(intent, fence);
    // 7) Archive the sealed plan as retracted evidence.
    const archive = ensurePlanRetracted(intent, fence);
    verifyBaselinePlugin();
    // 8) The rollback wrote nothing: the same exact file identity and the
    //    exact same latest full logical fingerprint immediately after it.
    const after = inspectVerifiedMailbox();
    requireSameIdentity(after.identity, intent.mailboxIdentity, 'The restored 0.4 mailbox');
    if (JSON.stringify(after.fingerprint) !== JSON.stringify(before.fingerprint)) {
      throw new SupervisionEngineError('SUPERVISION_MAILBOX_CHANGED_BY_ROLLBACK',
        'The mailbox logical contents changed while the 0.4 code was being returned; stop and reconcile. ' +
        'The artifacts are retained for examination.');
    }
    return decorateRecoveryResult(Object.freeze({
      recovered: true,
      phase: 'returned-to-0.4.0',
      approval: approvalOf(intent),
      planId: intent.planId,
      boundaries: boundaryStates(intent.planId),
      plugin: 'baseline-0.4.0',
      rejected: returned.rejected,
      markerRetracted: marker.retracted,
      mailbox: Object.freeze({
        identity: after.identity,
        latestFingerprint: after.fingerprint.sha256,
        unchangedAcrossRollback: true,
        mode: 'paused',
      }),
      archive,
    }), { grant });
  }

  // -------------------------------------------------------------- entrypoints

  function validateApproval(approval) {
    if (typeof approval !== 'string' || !HEX64.test(approval)) {
      throw new SupervisionEngineError('SUPERVISION_APPROVAL_INVALID',
        'Provide the 64-hex plan digest returned by preflight as the approval.');
    }
    return approval;
  }

  function finalSummary(intent) {
    return finalSummaryOf(intent, {
      approval: approvalOf(intent),
      boundaries: boundaryStates(intent.planId),
      retained: retainedFor(intent.planId),
    });
  }

  function preflight() {
    // Read-only: no lock, no offline assertion, no writes anywhere.
    const pkg = verifyCandidatePackage();
    requirePlainDirectory(configRoot, 'opencode config directory');
    requirePlainDirectory(pluginsRoot, 'opencode plugins directory');
    requirePlainDirectory(mailboxDirectory, 'canonical mailbox directory');
    const intent = readSealedIntent();
    if (intent) {
      const mailbox = inspectVerifiedMailbox();
      requireSameIdentity(mailbox.identity, intent.mailboxIdentity, 'The canonical mailbox');
      return Object.freeze({
        approval: approvalOf(intent),
        resuming: Object.freeze({
          boundaries: boundaryStates(intent.planId),
          markerPublished: peekMarker().exists,
          planId: intent.planId,
        }),
      });
    }
    if (peekMarker().exists) {
      throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
        'A supervision release marker exists without a sealed intent; the state cannot be decided. Stop and reconcile.');
    }
    requireNoUnexpectedEntries();
    if (activeTrees(workDirEntries()).length) {
      throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
        'Active cutover code trees exist without a sealed intent; stop and reconcile.');
    }
    // A supervision grant already present is a state to reconcile by hand,
    // never a cutover input: no plan is offered while one exists.
    requireGrantAbsent('preflight');
    const baseline = verifyBaselinePlugin();
    const mailbox = inspectVerifiedMailbox();
    const permit = inspectActivationPermit();
    requirePermitIntact(permit, { activationPermitSha256: permit.digest }, mailbox.identity);
    const intentPreview = buildIntentDocument(baseline, mailbox, permit);
    return decorateFreshPreflight(Object.freeze({
      approval: approvalOf(intentPreview),
      baseline: Object.freeze({
        plugin: Object.freeze({ version: BASELINE_0_4.version, manifestSha256: BASELINE_0_4.manifestSha256, files: baseline.files }),
        mailbox: Object.freeze({
          schemaVersion: 2,
          identity: mailbox.identity,
          digest: intentPreview.original.digest,
          fingerprint: mailbox.fingerprint.sha256,
          deliveries: mailbox.quiescent.deliveries,
          waits: mailbox.quiescent.waits,
          mode: mailbox.mode,
        }),
        activationPermit: Object.freeze({ digest: permit.digest, packageSha256: permit.permit.packageSha256, planId: permit.permit.planId }),
      }),
      package: pkg,
    }), { baseline, mailbox, permit, intentPreview });
  }

  async function withCutoverLock(run) {
    requireOffline();
    requirePlainDirectory(configRoot, 'opencode config directory');
    const workExisted = Boolean(lstatSync(workDirectory, { throwIfNoEntry: false }));
    if (!workExisted) mkdirSync(workDirectory);
    requirePlainDirectory(workDirectory, 'supervision cutover work directory');
    guardComponents(workDirectory, 'supervision cutover work directory');
    // The exclusive installer lock lives in its own directory (for the
    // production engine, the shared activation work directory); it is
    // verified plain before use and never removed together with the work
    // root when the two differ.
    const lockExisted = Boolean(lstatSync(lockDirectory, { throwIfNoEntry: false }));
    if (!lockExisted) mkdirSync(lockDirectory);
    requirePlainDirectory(lockDirectory, 'installer lock directory');
    if (key(lockDirectory) !== key(workDirectory)) guardComponents(lockDirectory, 'installer lock directory');
    const lock = acquireCutoverLock(lockDirectory, workDirectory, 'apply/recover');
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
            requirePlainDirectory(workDirectory, 'supervision cutover work directory');
            rmdirSync(workDirectory);
          }
        }
      } catch { /* keep the original outcome; the artifacts stay examinable */ }
      finally { heldLock = undefined; }
    }
  }

  async function apply({ approval } = {}) {
    validateApproval(approval);
    return withCutoverLock(async () => {
      if (readSealedIntent()) {
        throw new SupervisionEngineError('SUPERVISION_APPLY_IN_FLIGHT',
          'A supervision cutover plan is already sealed for this profile; use recover with its recorded approval for the conservative return.');
      }
      if (peekMarker().exists) {
        throw new SupervisionEngineError('SUPERVISION_APPLY_IN_FLIGHT',
          'The supervision release marker is already published; use recover for the conservative return to 0.4.');
      }
      // Safe grant default: no cutover starts while any supervision grant
      // exists in the mailbox directory.
      requireGrantAbsent('cutover');
      verifyCandidatePackage();
      requireNoUnexpectedEntries();
      loadJournalRecords(journalPath, boundaries);
      if (activeTrees(workDirEntries()).length) {
        throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
          'Active cutover code trees exist without a sealed intent; use recover to continue or reconcile the interrupted plan.');
      }
      // Supported baseline, established fresh before any cutover.
      const baseline = verifyBaselinePlugin();
      const mailbox = inspectVerifiedMailbox();
      const permit = inspectActivationPermit();
      requirePermitIntact(permit, { activationPermitSha256: permit.digest }, mailbox.identity);
      const sealed = buildIntentDocument(baseline, mailbox, permit);
      if (approvalOf(sealed) !== approval) {
        throw new SupervisionEngineError('SUPERVISION_APPROVAL_MISMATCH',
          'The approval does not match the plan digest for the current baseline and candidate; nothing was changed.');
      }
      requireOffline();
      boundary('intent', 'red', sealed.planId, { packageSha256: expectedManifestSha256 });
      fenceMailbox(sealed, sealed.original.fingerprint);
      sealIntent(sealed);
      boundary('intent', 'green', sealed.planId, {
        approval, packageSha256: expectedManifestSha256, mailboxIdentity: sealed.mailboxIdentity,
        originalFingerprint: sealed.original.fingerprint.sha256, activationPermitSha256: sealed.activationPermitSha256,
      });
      ensureCodeStaged(sealed);
      ensureBaselineRetired(sealed);
      ensureCodeInstalled(sealed);
      ensureMarkerPublished(sealed);
      return finalSummary(sealed);
    });
  }

  async function recover({ approval } = {}) {
    validateApproval(approval);
    return withCutoverLock(async () => {
      // The conservative return needs no candidate bytes; the sealed plan
      // already pins everything recovery may touch.
      let intent = readSealedIntent();
      if (!intent) {
        if (peekMarker().exists) {
          throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
            'A supervision release marker exists without a sealed intent; the state cannot be decided. Stop and reconcile.');
        }
        const durable = workDirEntries().filter(entry => entry !== LOCK_NAME);
        if (activeTrees(durable).length) {
          throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
            `Active cutover code trees exist without a sealed intent; retained for examination: ${activeTrees(durable).join(', ')}`);
        }
        const unexpected = durable.filter(entry => entry !== JOURNAL_NAME &&
          !HISTORY_PREFIXES.some(prefix => entry.startsWith(prefix)));
        if (unexpected.length) {
          throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
            `Cutover artifacts exist without a sealed intent; retained for examination: ${unexpected.join(', ')}`);
        }
        const baseline = verifyBaselinePlugin();
        const mailbox = inspectVerifiedMailbox();
        const permit = inspectActivationPermit();
        requirePermitIntact(permit, { activationPermitSha256: permit.digest }, mailbox.identity);
        const preview = buildIntentDocument(baseline, mailbox, permit);
        if (approvalOf(preview) !== approval) {
          throw new SupervisionEngineError('SUPERVISION_APPROVAL_MISMATCH',
            'The approval does not match the current untouched baseline; nothing was recovered.');
        }
        const records = durable.includes(JOURNAL_NAME) ? loadJournalRecords(journalPath, boundaries) : [];
        const planIds = new Set(records.map(record => record.planId));
        const resealable = records.length > 0 && planIds.size === 1 &&
          records.every(record => record.boundary === 'intent' && record.status === 'red');
        if (!resealable) {
          // No plan in flight: prior plans are already retracted history.
          return Object.freeze({ recovered: false, phase: 'clean-baseline', approval });
        }
        // A previous apply was interrupted between its first red journal
        // record and the one-flush intent seal. No cutover step could have
        // started, and the journal's own red record names the exact plan:
        // deterministically re-seal that same plan, then return it (nothing
        // happened) so the profile is exactly back at the 0.4 baseline.
        intent = { ...preview, planId: records[0].planId };
        requireOffline();
        sealIntent(intent);
        boundary('intent', 'green', intent.planId, {
          approval, packageSha256: expectedManifestSha256, mailboxIdentity: intent.mailboxIdentity,
          originalFingerprint: intent.original.fingerprint.sha256, activationPermitSha256: intent.activationPermitSha256,
          resealed: true,
        });
      } else if (approvalOf(intent) !== approval) {
        throw new SupervisionEngineError('SUPERVISION_APPROVAL_MISMATCH',
          'The approval does not match the sealed supervision cutover plan; nothing was changed.');
      }
      return returnToBaseline(intent);
    });
  }

  function status() {
    // Read-only inventory report; never acquires the lock, never writes.
    const intent = readSealedIntent();
    const markerPresent = peekMarker().exists;
    let plugin = 'absent';
    if (lstatSync(pluginDirectory, { throwIfNoEntry: false })) {
      try {
        verifyBaselinePlugin();
        plugin = 'baseline-0.4.0';
      } catch {
        try {
          verifyInstalledCandidate();
          plugin = candidateLabel;
        } catch {
          plugin = 'unknown';
        }
      }
    }
    let mailbox = { readable: false };
    try {
      const stat = requirePlainFile(mailboxPath, 'canonical mailbox database');
      const identity = identityOf(stat, 'canonical mailbox database');
      requirePlainSidecars(mailboxPath, 'canonical mailbox database');
      const db = new DatabaseSync(mailboxPath, { readOnly: true });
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
    let activationPermit = 'absent';
    try {
      inspectActivationPermit();
      activationPermit = 'intact';
    } catch { /* reported as absent or invalid */ }
    let lock = null;
    if (lstatSync(join(lockDirectory, LOCK_NAME), { throwIfNoEntry: false })) {
      try {
        const record = readLockRecord(join(lockDirectory, LOCK_NAME));
        let stale = false;
        try { process.kill(record.pid, 0); } catch (error) { stale = error?.code === 'ESRCH'; }
        lock = { pid: record.pid, stale };
      } catch (error) {
        lock = { unreadable: true, error: error.code ?? 'SUPERVISION_LOCK_UNREADABLE' };
      }
    }
    return Object.freeze({
      home: homeAbsolute,
      plugin,
      mailbox,
      activationPermit,
      marker: markerPresent ? 'published' : 'absent',
      intent: intent ? { planId: intent.planId, createdAt: intent.createdAt, approval: approvalOf(intent) } : null,
      boundaries: intent ? boundaryStates(intent.planId) : {},
      lock,
      work: workDirEntries(),
      ...statusExtras(),
    });
  }

  return Object.freeze({ preflight, apply, recover, status });
}

// ------------------------------------------------------- production cutover

/**
 * Create the production supervision cutover state API for one home.
 *
 * The exact qualified 0.5.0 supervision-release package (profile
 * supervision-release, manifest schema 2, mailbox schema 2) is cut over the
 * exact installed 0.4 activation release on any plain absolute home; the
 * private RC qualification-home shape guard stays on the RC factory only.
 * The trusted internal entry injects `assertOffline` (a machine-proven
 * boundary, never a CLI argument), the pinned candidate manifest digest, the
 * canonical operator Ed25519 SPKI and the verified qualification receipt
 * bytes hash; all four are sealed into the intent and the approval digest.
 *
 * preflight() is synchronous and read-only and additionally publishes the
 * operator key's sha-256 SPKI fingerprint for review. apply({approval}) is
 * the sealed one-shot forward cutover that publishes the canonical
 * supervision-release.json v2 permit last; it refuses to start, and the
 * publication refuses to run, while any supervision grant is already present
 * in the mailbox directory (safe default: no opportunistic activation, no
 * superseding). The engine never writes or replaces a grant. recover() is
 * the conservative code-only return to 0.4: the mailbox and the original
 * activation permit are never written, current latest logical rows are
 * preserved as-is, and the v2 permit plus the current grant (exact bytes and
 * identity, even stale or invalid) are archived into the protected
 * production work tree. status() is read-only.
 */
export function createProductionSupervisionCutover(options) {
  if (!isPlainObject(options)) throw new TypeError('createProductionSupervisionCutover requires an options object.');
  const expectedKeys = new Set(['home', 'packageDirectory', 'expectedManifestSha256', 'operatorPublicKey',
    'qualificationSha256', 'assertOffline', 'onBoundary']);
  for (const name of Object.keys(options)) {
    if (!expectedKeys.has(name)) throw new TypeError(`createProductionSupervisionCutover accepts only ${[...expectedKeys].join(', ')}.`);
  }
  const { home, packageDirectory, expectedManifestSha256, operatorPublicKey = null, qualificationSha256, assertOffline } = options;
  const onBoundary = options.onBoundary === undefined ? null : options.onBoundary;
  if (typeof home !== 'string' || !home.trim() || !isAbsolute(home)) {
    throw new TypeError('createProductionSupervisionCutover requires an absolute home path.');
  }
  if (typeof expectedManifestSha256 !== 'string' || !HEX64.test(expectedManifestSha256)) {
    throw new TypeError('createProductionSupervisionCutover requires a 64-hex expectedManifestSha256.');
  }
  if (typeof qualificationSha256 !== 'string' || !HEX64.test(qualificationSha256)) {
    throw new TypeError('createProductionSupervisionCutover requires a 64-hex qualificationSha256.');
  }
  if (typeof assertOffline !== 'function') {
    throw new TypeError('createProductionSupervisionCutover requires a trusted assertOffline() function.');
  }
  if (onBoundary !== null && typeof onBoundary !== 'function') {
    throw new TypeError('createProductionSupervisionCutover onBoundary must be a function.');
  }
  // The operator key is validated exactly as the published permit validates
  // it: one canonical unpadded base64url Ed25519 SPKI DER string, nothing
  // else. The production-permit error propagates with its own code.
  if (operatorPublicKey !== null) validateOperatorPublicKey(operatorPublicKey);
  const operatorFingerprint = operatorPublicKey === null ? null : publicKeyFingerprint(operatorPublicKey);

  const homeAbsolute = guardComponents(home, 'production supervision home');
  requirePlainDirectory(homeAbsolute, 'production supervision home');
  if (typeof packageDirectory !== 'string' || !packageDirectory.trim() || !isAbsolute(packageDirectory)) {
    throw new TypeError('createProductionSupervisionCutover requires an absolute packageDirectory path.');
  }
  const packageRoot = guardComponents(packageDirectory, 'production supervision candidate package');
  requirePlainDirectory(packageRoot, 'production supervision candidate package directory');

  // Canonical paths, derived inside home only.
  const configRoot = join(homeAbsolute, '.config', 'opencode');
  const pluginsRoot = join(configRoot, 'plugins');
  const pluginDirectory = join(pluginsRoot, PLUGIN_ID);
  const mailboxDirectory = join(homeAbsolute, '.local', 'share', 'opencode', 'session-link');
  const mailboxPath = join(mailboxDirectory, 'mailbox.db');
  const activationPermitPath = join(mailboxDirectory, 'activation.json');
  const markerPath = join(mailboxDirectory, SUPERVISION_MARKER_NAME);
  const workDirectory = join(configRoot, PRODUCTION_WORK_DIRECTORY_NAME);
  // The shared exclusive installer lock: one plain file, common to the
  // activation, RC and production protocols, so legitimate writers across
  // versions serialize on it. Existing activation artifacts stay untouched;
  // other production artifacts stay inside the production work root.
  const lockDirectory = join(configRoot, ACTIVATION_LOCK_DIRECTORY_NAME);
  const grantPath = join(mailboxDirectory, GRANT_NAME);
  const grantArchiveFor = planId => join(workDirectory, `retracted-grant-${planId}.json`);

  // ------------------------------------------------------ supervision grant

  const grantNode = (file = grantPath) => {
    try {
      return lstatSync(file, { bigint: true });
    } catch (error) {
      throw new SupervisionEngineError('SUPERVISION_GRANT_UNREADABLE',
        'The current supervision grant could not be inspected; stop and reconcile before rolling back.', { cause: error });
    }
  };

  const sameGrantNode = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

  // A bounded plain exact read of the current grant: one plain nonlinked
  // file, never larger than the frozen grant bound, with its identity pinned
  // before, during and after the read. The contents are never validated:
  // even a stale or invalid grant is exact evidence.
  function readGrantForArchive(file = grantPath) {
    const node = grantNode(file);
    if (node.isSymbolicLink() || !node.isFile() || node.nlink !== 1n || key(realpathSync(file)) !== key(file)) {
      throw new SupervisionEngineError('SUPERVISION_GRANT_NOT_PLAIN',
        'The current supervision grant must be one plain, nonlinked file before it can be archived; stop and reconcile.');
    }
    if (node.size < 1n || node.size > BigInt(MAX_GRANT_BYTES)) {
      throw new SupervisionEngineError('SUPERVISION_GRANT_SIZE',
        'The current supervision grant is empty or exceeds the bounded grant size; stop and reconcile.');
    }
    const bytes = Buffer.alloc(Number(node.size));
    let fd;
    try {
      fd = openSync(file, 'r');
      if (!sameGrantNode(node, fstatSync(fd, { bigint: true }))) throw new Error('The supervision grant changed before its read.');
      for (let offset = 0; offset < bytes.length;) {
        const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (read === 0) throw new Error('The supervision grant was truncated.');
        offset += read;
      }
      if (!sameGrantNode(node, fstatSync(fd, { bigint: true })) || !sameGrantNode(node, grantNode(file))) {
        throw new Error('The supervision grant changed while being read.');
      }
    } catch (error) {
      if (error instanceof SupervisionEngineError) throw error;
      throw new SupervisionEngineError('SUPERVISION_GRANT_UNREADABLE',
        'The current supervision grant could not be read exactly; stop and reconcile.', { cause: error });
    } finally {
      if (fd !== undefined) { try { closeSync(fd); } catch { /* the original refusal stands */ } }
    }
    return { bytes, node };
  }

  function peekGrant() {
    return { exists: Boolean(lstatSync(grantPath, { throwIfNoEntry: false })), path: grantPath };
  }

  function requireGrantAbsent(phase) {
    if (lstatSync(grantPath, { throwIfNoEntry: false })) {
      throw new SupervisionEngineError('SUPERVISION_GRANT_PRESENT',
        `A supervision grant is already present in the mailbox directory (${phase}); the safe default never activates ` +
        'or supersedes an existing grant. Reconcile it through the bounded operator archival path first.');
    }
  }

  function precheckGrantForArchive(intent) {
    if (!lstatSync(grantPath, { throwIfNoEntry: false })) {
      return verifyPriorArchive(intent);
    }
    // Read-only: proves the grant is plain, bounded and exactly readable
    // before any code moves, and that no archive of this plan's grant
    // already exists, so recovery never moves code in front of an
    // undecidable archive collision.
    if (lstatSync(grantArchiveFor(intent.planId), { throwIfNoEntry: false })) {
      throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
        'Both the current supervision grant and its retracted archive exist; the state cannot be decided. Stop and reconcile.');
    }
    readGrantForArchive();
  }

  const grantProof = ({ bytes, node }) => ({ grantDigest: sha(bytes), grantIdentity: { dev: String(node.dev), ino: String(node.ino) } });

  function verifyPriorArchive(intent) {
    const archive = grantArchiveFor(intent.planId);
    const prior = loadJournalRecords(join(workDirectory, JOURNAL_NAME), PRODUCTION_SUPERVISION_BOUNDARIES)
      .findLast(row => row.planId === intent.planId && row.boundary === 'grant-archived');
    const present = Boolean(lstatSync(archive, { throwIfNoEntry: false }));
    if (!present && !prior) return null;
    if (!present || !prior) {
      throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS', 'The archived grant or its durable journal record is missing. Stop and reconcile.');
    }
    const proof = grantProof(readGrantForArchive(archive));
    if (prior.evidence?.grantDigest !== proof.grantDigest || prior.evidence?.grantIdentity?.dev !== proof.grantIdentity.dev ||
        prior.evidence?.grantIdentity?.ino !== proof.grantIdentity.ino) {
      throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS', 'The archived grant does not match the bytes and identity in the journal. Stop and reconcile.');
    }
    return { proof, prior, archive };
  }

  function ensureGrantArchived(intent, fence, boundary, requireOffline) {
    const archive = grantArchiveFor(intent.planId);
    const sourcePresent = Boolean(lstatSync(grantPath, { throwIfNoEntry: false }));
    const archivePresent = Boolean(lstatSync(archive, { throwIfNoEntry: false }));
    if (!sourcePresent) {
      const prior = verifyPriorArchive(intent);
      if (prior?.prior.status === 'red') {
        fence();
        boundary('grant-archived', 'green', intent.planId, { ...prior.proof, archive: basename(prior.archive) });
      }
      return { archived: Boolean(prior) };
    }
    if (archivePresent) {
      throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
        'Both the current supervision grant and its retracted archive exist; the state cannot be decided. Stop and reconcile.');
    }
    const current = readGrantForArchive();
    requireOffline();
    const proof = grantProof(current);
    boundary('grant-archived', 'red', intent.planId, proof);
    fence();
    // Grant edits at the exact boundary: the same exact file must still hold
    // the same bytes, or nothing is archived at all.
    const rechecked = readGrantForArchive();
    if (!rechecked.bytes.equals(current.bytes) || rechecked.node.dev !== current.node.dev || rechecked.node.ino !== current.node.ino) {
      throw new SupervisionEngineError('SUPERVISION_GRANT_CHANGED',
        'The supervision grant changed while the rollback was being prepared; stop and reconcile. Nothing was archived.');
    }
    requireOffline();
    if (lstatSync(archive, { throwIfNoEntry: false })) {
      throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS', 'The grant archive appeared during rollback. No existing file was replaced.');
    }
    // One atomic rename keeps the exact bytes and the exact file identity.
    renameSync(grantPath, archive);
    syncDirectoryBestEffort(mailboxDirectory);
    syncDirectoryBestEffort(workDirectory);
    const archived = lstatSync(archive, { bigint: true });
    if (String(archived.dev) !== String(current.node.dev) || String(archived.ino) !== String(current.node.ino) ||
      fileDigest(archive) !== sha(current.bytes)) {
      throw new SupervisionEngineError('SUPERVISION_AMBIGUOUS',
        'The archived supervision grant does not hold the exact archived bytes and identity; stop and reconcile.');
    }
    boundary('grant-archived', 'green', intent.planId, { ...proof, archive: basename(archive) });
    return { archived: true };
  }

  const grantStatus = () => (lstatSync(grantPath, { throwIfNoEntry: false }) ? 'present' : 'absent');

  // ------------------------------------------------- plan, permit and report

  const productionMarkerOf = intent => ({
    version: 2,
    planId: intent.planId,
    baselineManifestSha256: BASELINE_0_4.manifestSha256,
    packageSha256: expectedManifestSha256,
    mailboxIdentity: { dev: intent.mailboxIdentity.dev, ino: intent.mailboxIdentity.ino },
    activationPermitSha256: intent.activationPermitSha256,
    operatorPublicKey,
  });

  const stablePlanOf = intent => ({
    version: 1,
    pluginDirectory,
    packageDirectory: packageRoot,
    packageSha256: expectedManifestSha256,
    baselineManifestSha256: BASELINE_0_4.manifestSha256,
    mailboxIdentity: { dev: intent.mailboxIdentity.dev, ino: intent.mailboxIdentity.ino },
    activationPermitSha256: intent.activationPermitSha256,
    // The approval binds the exact baseline logical content: changed rows
    // on the same file identity cannot reuse an earlier approval.
    originalFingerprint: intent.original.fingerprint.sha256,
    operatorPublicKey,
    qualificationSha256,
  });

  const buildIntentDocument = (baseline, mailbox, permit) => ({
    type: PRODUCTION_INTENT_TYPE,
    version: 1,
    planId: randomUUID(),
    createdAt: Date.now(),
    pluginDirectory,
    packageDirectory: packageRoot,
    packageSha256: expectedManifestSha256,
    baselineManifestSha256: BASELINE_0_4.manifestSha256,
    mailboxPath,
    mailboxIdentity: { dev: mailbox.identity.dev, ino: mailbox.identity.ino },
    original: { digest: fileDigest(mailboxPath), fingerprint: mailbox.fingerprint },
    activationPermitSha256: permit.digest,
    operatorPublicKey,
    qualificationSha256,
  });

  const validateIntentExtras = intent => {
    if (intent.operatorPublicKey !== operatorPublicKey || intent.qualificationSha256 !== qualificationSha256) {
      throw new SupervisionEngineError('SUPERVISION_INTENT_DAMAGED',
        "The sealed production supervision intent does not pin this plan's operator key and qualification receipt.");
    }
  };

  const markerBytesOf = intent => canonicalProductionSupervisionPermit(productionMarkerOf(intent));

  const readMarkerDocument = () => {
    try {
      return readProductionSupervisionPermit({ directory: mailboxDirectory, packageSha256: expectedManifestSha256 });
    } catch (error) {
      throw new SupervisionEngineError('SUPERVISION_MARKER_INVALID',
        'The production supervision permit is missing or invalid; the artifacts are retained for examination.', { cause: error });
    }
  };

  const requireMarkerMatchesPlan = (document, intent) => {
    if (document.planId !== intent.planId ||
      document.packageSha256 !== expectedManifestSha256 ||
      document.baselineManifestSha256 !== BASELINE_0_4.manifestSha256 ||
      document.mailboxIdentity.dev !== intent.mailboxIdentity.dev ||
      document.mailboxIdentity.ino !== intent.mailboxIdentity.ino ||
      document.activationPermitSha256 !== intent.activationPermitSha256 ||
      document.operatorPublicKey !== operatorPublicKey) {
      throw new SupervisionEngineError('SUPERVISION_MARKER_CONFLICT',
        'The published production supervision permit does not match the sealed plan; it is never overwritten. Stop and reconcile.');
    }
  };

  const finalSummaryOf = (intent, facts) => Object.freeze({
    planId: intent.planId,
    approval: facts.approval,
    boundaries: facts.boundaries,
    plugin: 'supervision-0.5.0',
    retained: facts.retained,
    marker: Object.freeze({
      path: markerPath, planId: intent.planId,
      packageSha256: expectedManifestSha256,
      baselineManifestSha256: BASELINE_0_4.manifestSha256,
      mailboxIdentity: { dev: intent.mailboxIdentity.dev, ino: intent.mailboxIdentity.ino },
      activationPermitSha256: intent.activationPermitSha256,
      operatorPublicKey,
    }),
    mailbox: Object.freeze({
      identity: intent.mailboxIdentity,
      fingerprint: intent.original.fingerprint.sha256,
      mode: 'paused',
    }),
    activationPermit: 'byte-identical',
    operatorPublicKey,
    operatorPublicKeyFingerprint: operatorFingerprint,
    qualificationSha256,
  });

  const decorateFreshPreflight = (report, facts) => Object.freeze({
    ...report,
    // The new SPKI is published together with its sha-256 fingerprint for
    // out-of-band operator review before any approval is used.
    operator: Object.freeze({ publicKey: operatorPublicKey, spkiFingerprint: operatorFingerprint }),
    qualification: Object.freeze({ receiptSha256: qualificationSha256 }),
  });

  const decorateRecoveryResult = (summary, { grant }) => Object.freeze({ ...summary, grantArchived: grant.archived });

  const statusExtras = () => ({ grant: grantStatus() });

  return buildCutoverEngine(Object.freeze({
    homeAbsolute,
    configRoot,
    pluginsRoot,
    pluginDirectory,
    mailboxDirectory,
    mailboxPath,
    activationPermitPath,
    markerPath,
    workDirectory,
    lockDirectory,
    packageRoot,
    expectedManifestSha256,
    baselineExpectation: Object.freeze({ ...BASELINE_0_4 }),
    candidateExpectation: Object.freeze({ ...PRODUCTION_0_5, manifestSha256: expectedManifestSha256 }),
    boundaries: PRODUCTION_SUPERVISION_BOUNDARIES,
    assertOffline,
    onBoundary,
    candidateLabel: 'supervision-0.5.0',
    intentType: PRODUCTION_INTENT_TYPE,
    intentKeys: PRODUCTION_INTENT_KEYS,
    stablePlanOf,
    buildIntentDocument,
    validateIntentExtras,
    markerBytesOf,
    readMarkerDocument,
    requireMarkerMatchesPlan,
    finalSummaryOf,
    decorateFreshPreflight,
    decorateRecoveryResult,
    statusExtras,
    peekGrant,
    requireGrantAbsent,
    precheckGrantForArchive,
    ensureGrantArchived,
    grantStatus,
  }));
}

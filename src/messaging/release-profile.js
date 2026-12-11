// Release profile discovery for the Session Crew runtime.
//
// A built plugin package carries session-crew-manifest.json next to its dist/
// directory. The runtime uses that manifest to answer one question before any
// log or database side effect: is this exact code tree the activation package
// (profile "activation-release", version 0.4.0, manifest schema 1, mailbox
// schema 2), and if so, are its bytes still exactly the ones the installer
// published the permit for?
//
// A development source tree has no manifest next to src/, so every lookup
// returns null there and the ordinary stage fence keeps applying unchanged.
// This is a startup identity check, not an OS sandbox: it protects against
// accidental aliases and tampered files, not against a hostile process.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MANIFEST_NAME = 'session-crew-manifest.json';
export const ACTIVATION_PROFILE = 'activation-release';
export const ACTIVATION_VERSION = '0.4.0';
export const ACTIVATION_MANIFEST_SCHEMA_VERSION = 1;
export const ACTIVATION_MAILBOX_SCHEMA_VERSION = 2;
export const SUPERVISION_CUTOVER_PROFILE = 'supervision-cutover-qualification';
export const SUPERVISION_CUTOVER_VERSION = '0.5.0-rc.1';
export const SUPERVISION_CUTOVER_MANIFEST_SCHEMA_VERSION = 2;
export const SUPERVISION_CUTOVER_MAILBOX_SCHEMA_VERSION = 2;
export const SUPERVISION_RELEASE_PROFILE = 'supervision-release';
export const SUPERVISION_RELEASE_VERSION = '0.5.0';
export const SUPERVISION_RELEASE_MANIFEST_SCHEMA_VERSION = 2;
export const SUPERVISION_RELEASE_MAILBOX_SCHEMA_VERSION = 2;

const DIST_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const SHA256_HEX = /^[0-9a-f]{64}$/;
// Relative, forward-slash package paths only: no absolute paths, no "..".
const MANIFEST_PATH = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/i;

export class ReleaseProfileError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'ReleaseProfileError';
    this.code = code;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

function fail(code, message, options = {}) {
  throw new ReleaseProfileError(code, message, options);
}

function manifestPathFor(distDirectory = DIST_DIRECTORY) {
  return join(distDirectory, '..', MANIFEST_NAME);
}

function isPlainFile(node) {
  return node.isFile() && !node.isSymbolicLink() && node.nlink === 1;
}

const pathKey = file => process.platform === 'win32' ? resolve(file).toLowerCase() : resolve(file);

/**
 * Read and validate the release manifest adjacent to a dist directory
 * (defaults to this module's own dist directory). Returns null when no
 * manifest exists there (development source tree). Any manifest that exists
 * but is linked, unreadable, malformed or self-inconsistent is an error: a
 * package that carries a broken manifest must be refused, not silently
 * treated as a development tree. Read-only; used by tests with an injected
 * directory, by the runtime with its own.
 */
export function readReleaseProfile(distDirectory = DIST_DIRECTORY) {
  const manifestPath = manifestPathFor(distDirectory);
  let node;
  try {
    node = lstatSync(manifestPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    fail('RELEASE_MANIFEST_UNREADABLE', `The release manifest ${manifestPath} could not be inspected.`, { cause: error });
  }
  if (!isPlainFile(node) || pathKey(realpathSync(manifestPath)) !== pathKey(manifestPath) || node.size > 256 * 1024) {
    fail('RELEASE_MANIFEST_NOT_PLAIN', `The release manifest ${manifestPath} is not a plain regular file.`);
  }
  let bytes;
  try {
    bytes = readFileSync(manifestPath);
  } catch (error) {
    fail('RELEASE_MANIFEST_UNREADABLE', `The release manifest ${manifestPath} could not be read.`, { cause: error });
  }
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    fail('RELEASE_MANIFEST_MALFORMED', `The release manifest ${manifestPath} is not valid JSON.`, { cause: error });
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    fail('RELEASE_MANIFEST_MALFORMED', `The release manifest ${manifestPath} must be a JSON object.`);
  }
  const keys = Object.keys(manifest);
  const expected = ['displayName', 'pluginID', 'version', 'schemaVersion', 'mailboxSchemaVersion', 'profile', 'files'];
  if (keys.some(key => !expected.includes(key)) || expected.some(key => !(key in manifest))) {
    fail('RELEASE_MANIFEST_SHAPE', `The release manifest ${manifestPath} must have exactly the fields ${expected.join(', ')}.`);
  }
  if (manifest.pluginID !== 'opencode-session-link') {
    fail('RELEASE_MANIFEST_IDENTITY', `The release manifest ${manifestPath} names plugin ${JSON.stringify(manifest.pluginID)}.`);
  }
  if (typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(manifest.version)) {
    fail('RELEASE_MANIFEST_SHAPE', `The release manifest ${manifestPath} has an invalid version.`);
  }
  if (!Number.isInteger(manifest.schemaVersion) || !Number.isInteger(manifest.mailboxSchemaVersion)) {
    fail('RELEASE_MANIFEST_SHAPE', `The release manifest ${manifestPath} has non-integer schema versions.`);
  }
  if (typeof manifest.profile !== 'string' || !manifest.profile) {
    fail('RELEASE_MANIFEST_SHAPE', `The release manifest ${manifestPath} has an invalid profile.`);
  }
  if (!Array.isArray(manifest.files) || !manifest.files.length || !manifest.files.every(entry =>
    entry !== null && typeof entry === 'object' && !Array.isArray(entry) &&
    typeof entry.path === 'string' && MANIFEST_PATH.test(entry.path) &&
    typeof entry.sha256 === 'string' && SHA256_HEX.test(entry.sha256) &&
    Number.isSafeInteger(entry.bytes) && entry.bytes >= 0) ||
    new Set(manifest.files.map(entry => entry.path.toLowerCase())).size !== manifest.files.length) {
    fail('RELEASE_MANIFEST_SHAPE', `The release manifest ${manifestPath} has an invalid files inventory.`);
  }
  return Object.freeze({
    manifestPath,
    packageDirectory: dirname(manifestPath),
    displayName: manifest.displayName,
    pluginID: manifest.pluginID,
    version: manifest.version,
    schemaVersion: manifest.schemaVersion,
    mailboxSchemaVersion: manifest.mailboxSchemaVersion,
    profile: manifest.profile,
    files: Object.freeze([...manifest.files]),
    manifestSha256: createHash('sha256').update(bytes).digest('hex'),
  });
}

/**
 * The activation profile of this exact code tree, or null when this is not an
 * activation package (development source tree, dev or core-qualification
 * builds stay on the ordinary stage fence). A manifest that claims the
 * activation profile but does not pin the frozen activation values is refused.
 */
export function readActivationProfile(distDirectory = DIST_DIRECTORY) {
  const manifest = readReleaseProfile(distDirectory);
  if (!manifest || manifest.profile !== ACTIVATION_PROFILE) return null;
  if (manifest.version !== ACTIVATION_VERSION) {
    fail('ACTIVATION_PROFILE_VERSION', `The activation package manifest declares version ${manifest.version}; the activation runtime is exactly ${ACTIVATION_VERSION}.`);
  }
  if (manifest.schemaVersion !== ACTIVATION_MANIFEST_SCHEMA_VERSION) {
    fail('ACTIVATION_PROFILE_SCHEMA', `The activation package manifest declares manifest schema ${manifest.schemaVersion}; expected ${ACTIVATION_MANIFEST_SCHEMA_VERSION}.`);
  }
  if (manifest.mailboxSchemaVersion !== ACTIVATION_MAILBOX_SCHEMA_VERSION) {
    fail('ACTIVATION_PROFILE_SCHEMA', `The activation package manifest declares mailbox schema ${manifest.mailboxSchemaVersion}; expected ${ACTIVATION_MAILBOX_SCHEMA_VERSION}.`);
  }
  return manifest;
}

/**
 * The supervision cutover candidate profile of this exact code tree, or null
 * when this is not a supervision-cutover package (development source tree,
 * dev, activation or stage builds keep their own fences). A manifest that
 * claims the supervision-cutover profile but does not pin the frozen
 * candidate values is refused. The candidate keeps mailbox schema 2 and the
 * same adopted mailbox; only the manifest schema advances to 2.
 */
export function readSupervisionCutoverProfile(distDirectory = DIST_DIRECTORY) {
  const manifest = readReleaseProfile(distDirectory);
  if (!manifest || manifest.profile !== SUPERVISION_CUTOVER_PROFILE) return null;
  if (manifest.version !== SUPERVISION_CUTOVER_VERSION) {
    fail('SUPERVISION_PROFILE_VERSION', `The supervision cutover package manifest declares version ${manifest.version}; the candidate runtime is exactly ${SUPERVISION_CUTOVER_VERSION}.`);
  }
  if (manifest.schemaVersion !== SUPERVISION_CUTOVER_MANIFEST_SCHEMA_VERSION) {
    fail('SUPERVISION_PROFILE_SCHEMA', `The supervision cutover package manifest declares manifest schema ${manifest.schemaVersion}; expected ${SUPERVISION_CUTOVER_MANIFEST_SCHEMA_VERSION}.`);
  }
  if (manifest.mailboxSchemaVersion !== SUPERVISION_CUTOVER_MAILBOX_SCHEMA_VERSION) {
    fail('SUPERVISION_PROFILE_SCHEMA', `The supervision cutover package manifest declares mailbox schema ${manifest.mailboxSchemaVersion}; expected ${SUPERVISION_CUTOVER_MAILBOX_SCHEMA_VERSION}.`);
  }
  return manifest;
}

/**
 * The production supervision release profile of this exact code tree, or null
 * when this is not a supervision-release package (development source tree,
 * dev, core-qualification, activation, stage or cutover builds keep their own
 * fences). A manifest that claims the supervision-release profile but does
 * not pin the frozen production values is refused. The release keeps mailbox
 * schema 2 on the same adopted mailbox; the exact 0.4 runtime must still be
 * able to read it.
 */
export function readSupervisionReleaseProfile(distDirectory = DIST_DIRECTORY) {
  const manifest = readReleaseProfile(distDirectory);
  if (!manifest || manifest.profile !== SUPERVISION_RELEASE_PROFILE) return null;
  if (manifest.version !== SUPERVISION_RELEASE_VERSION) {
    fail('SUPERVISION_PROFILE_VERSION', `The supervision release package manifest declares version ${manifest.version}; the production runtime is exactly ${SUPERVISION_RELEASE_VERSION}.`);
  }
  if (manifest.schemaVersion !== SUPERVISION_RELEASE_MANIFEST_SCHEMA_VERSION) {
    fail('SUPERVISION_PROFILE_SCHEMA', `The supervision release package manifest declares manifest schema ${manifest.schemaVersion}; expected ${SUPERVISION_RELEASE_MANIFEST_SCHEMA_VERSION}.`);
  }
  if (manifest.mailboxSchemaVersion !== SUPERVISION_RELEASE_MAILBOX_SCHEMA_VERSION) {
    fail('SUPERVISION_PROFILE_SCHEMA', `The supervision release package manifest declares mailbox schema ${manifest.mailboxSchemaVersion}; expected ${SUPERVISION_RELEASE_MAILBOX_SCHEMA_VERSION}.`);
  }
  return manifest;
}

/**
 * Re-read and verify every file the manifest lists: each entry must exist as a
 * plain regular file and hash to exactly the recorded sha256 and byte length.
 * Together with the permit's manifest pin this proves the running code is the
 * exact compatible package the installer activated, not just a manifest that
 * still says so. Read-only: never writes, repairs or quarantines.
 */
export function verifyManifestFiles(manifest) {
  if (!manifest || typeof manifest.packageDirectory !== 'string' || !Array.isArray(manifest.files)) {
    throw new TypeError('verifyManifestFiles requires a release profile from readReleaseProfile().');
  }
  const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
  for (const entry of manifest.files) {
    const path = join(manifest.packageDirectory, entry.path);
    let node;
    try {
      node = lstatSync(path);
    } catch (error) {
      fail('RELEASE_MANIFEST_FILE', `The packaged file ${entry.path} is missing; the package is incomplete.`, { cause: error });
    }
    if (!isPlainFile(node) || pathKey(realpathSync(path)) !== pathKey(path)) {
      fail('RELEASE_MANIFEST_FILE', `The packaged file ${entry.path} is not a plain regular file.`);
    }
    let bytes;
    try {
      bytes = readFileSync(path);
    } catch (error) {
      fail('RELEASE_MANIFEST_FILE', `The packaged file ${entry.path} could not be read.`, { cause: error });
    }
    if (bytes.length !== entry.bytes || sha256(bytes) !== entry.sha256) {
      fail('RELEASE_MANIFEST_FILE', `The packaged file ${entry.path} does not match the release manifest; the package bytes changed after the manifest was written.`);
    }
  }
  return true;
}

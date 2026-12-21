// Release profile discovery for the OpenCrew runtime.
//
// A built plugin package carries opencrew-manifest.json next to its dist/
// directory. The runtime uses that manifest to answer one question before any
// log or database side effect: is this code tree an installed release, and
// are its bytes still exactly the ones the build wrote?
//
// A development source tree has no manifest next to src/, so every lookup
// returns null there and the ordinary stage fence keeps applying unchanged.
// This is a startup identity check, not an OS sandbox: it protects against
// accidental aliases and tampered files, not against a hostile process.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MANIFEST_NAME = 'opencrew-manifest.json';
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

// A file is in place when its real path is its folder's real path plus its
// own name. The folder may itself be reached another way (a junction, a
// symlinked or redirected profile, a Windows 8.3 short name such as
// C:\Users\FIRSTN~1): only a link at the file itself, or inside the package,
// is refused.
function inPlace(file, packageDirectory, relativePath) {
  const realPackage = realpathSync.native(packageDirectory);
  return pathKey(realpathSync.native(file)) === pathKey(join(realPackage, ...relativePath.split('/')));
}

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
  if (!isPlainFile(node) || !inPlace(manifestPath, dirname(manifestPath), MANIFEST_NAME) || node.size > 256 * 1024) {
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
  if (manifest.pluginID !== 'opencrew') {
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
 * Re-read and verify every file the manifest lists: each entry must exist as a
 * plain regular file and hash to exactly the recorded sha256 and byte length.
 * This proves the running code is the exact package the installer built, not
 * just a manifest that still says so. Read-only: never writes, repairs or
 * quarantines.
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
    if (!isPlainFile(node) || !inPlace(path, manifest.packageDirectory, entry.path)) {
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

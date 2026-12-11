// Secondary supervision-release marker for the 0.5.0-rc.1 cutover candidate.
//
// The marker is published next to the adopted mailbox after (never instead
// of) the 0.4 activation permit, and binds three exact things together: the
// frozen 0.4 baseline package (by its exact manifest SHA-256), the cutover
// candidate package (by its manifest SHA-256), and one exact mailbox file
// (by bigint decimal dev/ino identity). It is not an enrollment, a human
// approval, or an authorization to supervise anyone: it only lets the
// candidate runtime and the offline cutover engine agree that this exact
// private qualification mailbox was staged from that exact baseline for that
// exact candidate.
//
// The frozen shape is:
//   { "version": 1,
//     "planId": "<installer plan identifier, UUID v4>",
//     "baselineManifestSha256": "<sha256 of the installed 0.4
//                                 session-crew-manifest.json bytes>",
//     "packageSha256": "<sha256 of the candidate
//                       session-crew-manifest.json bytes>",
//     "mailboxIdentity": { "dev": "<decimal>", "ino": "<decimal>" } }
// No additional or missing fields; `version` is the number 1.
//
// This module never writes, never repairs and never guesses. Every failure
// is a throw: the caller refuses startup (or refuses to continue the
// cutover plan) instead of migrating, creating or downgrading anything.
//
// The qualification-home check is a startup fence against accidental
// live/default use, not an OS sandbox: it protects against accidental
// aliases and misdirected homes, not against a hostile process.
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const SUPERVISION_RELEASE_NAME = 'supervision-release.json';
export const SUPERVISION_RELEASE_VERSION = 1;
// The marker is a few hundred bytes; anything larger is not the published file.
export const SUPERVISION_RELEASE_MAX_BYTES = 4096;
// The exact installed 0.4 activation package manifest this release candidate
// is staged against. The original activation.json must still pin this digest.
export const SUPERVISION_BASELINE_MANIFEST_SHA256 = '4c79161f6aa452c7b8b8209e2c0686b4c60c42fa5ad953a3990c28c5618a8495';
// The exact private qualification home layout the candidate may ever run in:
// .../Temp/opencode/sc-activation-qualification-[A-Za-z0-9]+/home
// (on non-Windows systems the approved base is <tmpdir>/opencode, so the
// segment directly above "opencode" is tmp or T).
export const SUPERVISION_QUALIFICATION_PARENT = /^sc-activation-qualification-[A-Za-z0-9]+$/;

const DECIMAL_STRING = /^(?:0|[1-9][0-9]{0,19})$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const PLAN_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class SupervisionReleaseError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'SupervisionReleaseError';
    this.code = code;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

function fail(code, message, options = {}) {
  throw new SupervisionReleaseError(code, message, options);
}

function isPlainFile(node) {
  return node.isFile() && !node.isSymbolicLink() && node.nlink === 1;
}

// Exact top-level key set of the frozen marker shape.
const MARKER_KEYS = Object.freeze(['baselineManifestSha256', 'mailboxIdentity', 'packageSha256', 'planId', 'version']);
const IDENTITY_KEYS = Object.freeze(['dev', 'ino']);

function decimalIdentity(value, field) {
  if (typeof value !== 'string' || !DECIMAL_STRING.test(value) || (field === 'ino' && value === '0')) {
    fail('SUPERVISION_RELEASE_IDENTITY', `The supervision release marker mailboxIdentity.${field} must be a canonical decimal string.`);
  }
  let asBigInt;
  try { asBigInt = BigInt(value); } catch (error) {
    fail('SUPERVISION_RELEASE_IDENTITY', `The supervision release marker mailboxIdentity.${field} is not a bigint decimal identity.`, { cause: error });
  }
  if (String(asBigInt) !== value) {
    fail('SUPERVISION_RELEASE_IDENTITY', `The supervision release marker mailboxIdentity.${field} is not the canonical decimal form of its bigint value.`);
  }
  return value;
}

function sameKeys(object, expected) {
  const keys = Object.keys(object).sort();
  return keys.length === expected.length && keys.every((key, index) => key === expected[index]);
}

/**
 * Read and validate the published supervision-release marker.
 *
 * @param {object} options
 * @param {string} options.directory Mailbox directory holding
 *   supervision-release.json next to mailbox.db (for the candidate runtime
 *   this is always the redirected private qualification mailbox directory,
 *   never the default real profile and never an alternative data env).
 * @param {string} options.packageSha256 SHA-256 (lowercase hex) the marker
 *   must pin: the SHA-256 of the running candidate package's
 *   session-crew-manifest.json bytes. A marker naming any other candidate
 *   package is refused.
 * @returns {Readonly<{version:number,planId:string,baselineManifestSha256:string,
 *   packageSha256:string,mailboxIdentity:Readonly<{dev:string,ino:string}>}>}
 *   validated marker
 * @throws {SupervisionReleaseError} on any missing, linked, unsafe,
 *   oversized, malformed, extra-field, non-canonical, wrong-baseline or
 *   mismatched-package marker.
 */
export function readSupervisionCutoverPermit(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('readSupervisionCutoverPermit requires an options object.');
  }
  const keys = Object.keys(options);
  if (keys.some(key => key !== 'directory' && key !== 'packageSha256')) {
    throw new TypeError(`readSupervisionCutoverPermit accepts only "directory" and "packageSha256"; got ${keys.join(', ')}.`);
  }
  const { directory, packageSha256 } = options;
  if (typeof directory !== 'string' || !directory.trim()) {
    throw new TypeError('readSupervisionCutoverPermit requires a marker "directory".');
  }
  if (typeof packageSha256 !== 'string' || !SHA256_HEX.test(packageSha256)) {
    throw new TypeError('readSupervisionCutoverPermit requires a 64-character lowercase-hex "packageSha256" to pin the candidate package.');
  }

  const markerPath = join(directory, SUPERVISION_RELEASE_NAME);
  let node;
  try {
    node = lstatSync(markerPath);
  } catch (error) {
    fail('SUPERVISION_RELEASE_MISSING', `The supervision release marker ${markerPath} is missing; candidate startup is refused and nothing was created.`, { cause: error });
  }
  if (!isPlainFile(node)) {
    fail('SUPERVISION_RELEASE_NOT_PLAIN', `The supervision release marker ${markerPath} is not a plain, single-link regular file; candidate startup is refused.`);
  }
  if (node.size === 0 || node.size > SUPERVISION_RELEASE_MAX_BYTES) {
    fail('SUPERVISION_RELEASE_SIZE', `The supervision release marker ${markerPath} is empty or exceeds the size limit.`);
  }
  let bytes;
  try {
    bytes = readFileSync(markerPath);
  } catch (error) {
    fail('SUPERVISION_RELEASE_UNREADABLE', `The supervision release marker ${markerPath} could not be read.`, { cause: error });
  }
  if (bytes.length === 0 || bytes.length > SUPERVISION_RELEASE_MAX_BYTES) {
    fail('SUPERVISION_RELEASE_SIZE', `The supervision release marker ${markerPath} is empty or larger than ${SUPERVISION_RELEASE_MAX_BYTES} bytes.`);
  }
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    fail('SUPERVISION_RELEASE_MALFORMED', `The supervision release marker ${markerPath} is not valid JSON.`, { cause: error });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail('SUPERVISION_RELEASE_SHAPE', `The supervision release marker ${markerPath} must be a JSON object.`);
  }
  if (!sameKeys(parsed, MARKER_KEYS)) {
    fail('SUPERVISION_RELEASE_SHAPE', `The supervision release marker ${markerPath} must have exactly the fields version, planId, baselineManifestSha256, packageSha256 and mailboxIdentity.`);
  }
  if (parsed.version !== SUPERVISION_RELEASE_VERSION) {
    fail('SUPERVISION_RELEASE_VERSION', `The supervision release marker ${markerPath} must be version ${SUPERVISION_RELEASE_VERSION}.`);
  }
  if (typeof parsed.planId !== 'string' || !PLAN_UUID_V4.test(parsed.planId)) {
    fail('SUPERVISION_RELEASE_PLAN', `The supervision release marker ${markerPath} has an invalid planId.`);
  }
  if (typeof parsed.baselineManifestSha256 !== 'string' || !SHA256_HEX.test(parsed.baselineManifestSha256)) {
    fail('SUPERVISION_RELEASE_BASELINE', `The supervision release marker ${markerPath} has an invalid baselineManifestSha256.`);
  }
  if (parsed.baselineManifestSha256 !== SUPERVISION_BASELINE_MANIFEST_SHA256) {
    fail('SUPERVISION_RELEASE_BASELINE_MISMATCH', `The supervision release marker ${markerPath} pins baseline ${parsed.baselineManifestSha256}, but this candidate is staged against the exact 0.4 baseline ${SUPERVISION_BASELINE_MANIFEST_SHA256}.`);
  }
  if (typeof parsed.packageSha256 !== 'string' || !SHA256_HEX.test(parsed.packageSha256)) {
    fail('SUPERVISION_RELEASE_PACKAGE', `The supervision release marker ${markerPath} has an invalid packageSha256.`);
  }
  const identity = parsed.mailboxIdentity;
  if (identity === null || typeof identity !== 'object' || Array.isArray(identity) || !sameKeys(identity, IDENTITY_KEYS)) {
    fail('SUPERVISION_RELEASE_IDENTITY', `The supervision release marker ${markerPath} must have mailboxIdentity with exactly dev and ino.`);
  }
  const dev = decimalIdentity(identity.dev, 'dev');
  const ino = decimalIdentity(identity.ino, 'ino');
  if (parsed.packageSha256 !== packageSha256) {
    fail('SUPERVISION_RELEASE_PACKAGE_MISMATCH', `The supervision release marker ${markerPath} pins candidate package ${parsed.packageSha256}, but the running candidate package manifest hashes to ${packageSha256}. Incompatible package; startup is refused.`);
  }
  return Object.freeze({
    version: SUPERVISION_RELEASE_VERSION,
    planId: parsed.planId,
    baselineManifestSha256: parsed.baselineManifestSha256,
    packageSha256: parsed.packageSha256,
    mailboxIdentity: Object.freeze({ dev, ino }),
  });
}

function plainDirectoryAt(path) {
  let node;
  try {
    node = lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return false;
  }
  return Boolean(node && node.isDirectory() && !node.isSymbolicLink());
}

/**
 * Exact path-shape and plain-component check for the only home the
 * supervision cutover candidate may ever run in:
 *   .../Temp/opencode/sc-activation-qualification-[A-Za-z0-9]+/home
 * The final three components (the opencode base directory, the
 * qualification directory and the home itself) must exist as plain
 * directories, never links or aliases. Every other home — including the
 * default real profile and every development stage mailbox — is rejected.
 * Read-only and total: it returns false rather than throwing, so the
 * offline cutover engine can import and call it directly.
 */
export function isSupervisionQualificationHome(home) {
  if (typeof home !== 'string' || !isAbsolute(home)) return false;
  let normalized;
  try {
    normalized = resolve(home);
    const actual = resolve(realpathSync(normalized));
    if (process.platform === 'win32' ? actual.toLowerCase() !== normalized.toLowerCase() : actual !== normalized) return false;
  } catch {
    return false;
  }
  const parts = normalized.split(/[\\/]+/).filter(Boolean);
  if (parts.length < 4) return false;
  const [tempSegment, opencode, qualification, homeName] = parts.slice(-4);
  if (homeName !== 'home') return false;
  if (!SUPERVISION_QUALIFICATION_PARENT.test(qualification)) return false;
  if (process.platform === 'win32') {
    if (tempSegment.toLowerCase() !== 'temp' || opencode.toLowerCase() !== 'opencode') return false;
  } else if ((tempSegment !== 'tmp' && tempSegment !== 'T') || opencode !== 'opencode') {
    return false;
  }
  // Plain components only: the opencode base, the qualification directory
  // and the home itself must be real directories, not links or aliases.
  let current = normalized;
  for (let depth = 0; depth < 3; depth++) {
    if (!plainDirectoryAt(current)) return false;
    current = dirname(current);
  }
  return true;
}

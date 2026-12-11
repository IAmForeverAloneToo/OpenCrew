// Shared activation permit reader for the Session Crew 0.4 activation lane.
//
// The permit is the last artifact a guarded installer publishes: a tiny plain
// JSON file that binds one exact package (by manifest SHA-256) to one exact
// mailbox (by file identity, decimal strings from bigint stats). Both the
// activation runtime (src/messaging/server.js) and the installer tooling read
// it through this module so the accepted shape is defined exactly once.
//
// This reader never writes, never repairs and never guesses. Every failure is
// a throw: the caller refuses startup (or refuses to continue the plan)
// instead of migrating, creating or downgrading anything.
//
// The supported shape is:
//   { "version": 1,
//     "planId": "<installer plan identifier>",
//     "packageSha256": "<sha256 of session-crew-manifest.json bytes>",
//     "mailboxIdentity": { "dev": "<decimal>", "ino": "<decimal>" } }
// No additional or missing fields; `version` is the number 1.
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const ACTIVATION_PERMIT_NAME = 'activation.json';
export const ACTIVATION_PERMIT_VERSION = 1;
// The permit is a few hundred bytes; anything larger is not the published file.
export const ACTIVATION_PERMIT_MAX_BYTES = 4096;

// Canonical decimal form only: "0", or digits without leading zeros. Values
// must round-trip through BigInt so identity can never be spoofed by a
// non-canonical spelling of the same number.
const DECIMAL_STRING = /^(?:0|[1-9][0-9]{0,19})$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const PLAN_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONTROL_CHARS = /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u;

export class ActivationPermitError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'ActivationPermitError';
    this.code = code;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

function fail(code, message, options = {}) {
  throw new ActivationPermitError(code, message, options);
}

function isPlainFile(node) {
  return node.isFile() && !node.isSymbolicLink() && node.nlink === 1;
}

// Exact top-level key set of the frozen permit shape.
const PERMIT_KEYS = Object.freeze(['mailboxIdentity', 'packageSha256', 'planId', 'version']);
const IDENTITY_KEYS = Object.freeze(['dev', 'ino']);

function decimalIdentity(value, field) {
  if (typeof value !== 'string' || !DECIMAL_STRING.test(value) || (field === 'ino' && value === '0')) {
    fail('ACTIVATION_PERMIT_IDENTITY', `The activation permit mailboxIdentity.${field} must be a canonical decimal string.`);
  }
  let asBigInt;
  try { asBigInt = BigInt(value); } catch (error) {
    fail('ACTIVATION_PERMIT_IDENTITY', `The activation permit mailboxIdentity.${field} is not a bigint decimal identity.`, { cause: error });
  }
  if (String(asBigInt) !== value) {
    fail('ACTIVATION_PERMIT_IDENTITY', `The activation permit mailboxIdentity.${field} is not the canonical decimal form of its bigint value.`);
  }
  return value;
}

function sameKeys(object, expected) {
  const keys = Object.keys(object).sort();
  return keys.length === expected.length && keys.every((key, index) => key === expected[index]);
}

/**
 * Read and validate the published activation permit.
 *
 * @param {object} options
 * @param {string} options.directory Mailbox directory holding activation.json
 *   (for the activation runtime this is always the canonical default mailbox
 *   directory, never an alternative data env).
 * @param {string} options.packageSha256 SHA-256 (lowercase hex) the permit must
 *   pin: the SHA-256 of the running package's session-crew-manifest.json
 *   bytes. A permit naming any other package is refused.
 * @returns {Readonly<{version:number,planId:string,packageSha256:string,
 *   mailboxIdentity:Readonly<{dev:string,ino:string}>}>} validated permit
 * @throws {ActivationPermitError} on any missing, linked, oversized,
 *   malformed, extra-field, non-canonical or incompatible permit.
 */
export function readActivationPermit(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('readActivationPermit requires an options object.');
  }
  const keys = Object.keys(options);
  if (keys.some(key => key !== 'directory' && key !== 'packageSha256')) {
    throw new TypeError(`readActivationPermit accepts only "directory" and "packageSha256"; got ${keys.join(', ')}.`);
  }
  const { directory, packageSha256 } = options;
  if (typeof directory !== 'string' || !directory.trim()) {
    throw new TypeError('readActivationPermit requires a permit "directory".');
  }
  if (typeof packageSha256 !== 'string' || !SHA256_HEX.test(packageSha256)) {
    throw new TypeError('readActivationPermit requires a 64-character lowercase-hex "packageSha256" to pin the package.');
  }

  const permitPath = join(directory, ACTIVATION_PERMIT_NAME);
  let node;
  try {
    node = lstatSync(permitPath);
  } catch (error) {
    fail('ACTIVATION_PERMIT_MISSING', `The activation permit ${permitPath} is missing; activation startup is refused and nothing was created.`, { cause: error });
  }
  if (!isPlainFile(node)) {
    fail('ACTIVATION_PERMIT_NOT_PLAIN', `The activation permit ${permitPath} is not a plain, single-link regular file; activation startup is refused.`);
  }
  if (node.size === 0 || node.size > ACTIVATION_PERMIT_MAX_BYTES) {
    fail('ACTIVATION_PERMIT_SIZE', `The activation permit ${permitPath} is empty or exceeds the size limit.`);
  }
  let bytes;
  try {
    bytes = readFileSync(permitPath);
  } catch (error) {
    fail('ACTIVATION_PERMIT_UNREADABLE', `The activation permit ${permitPath} could not be read.`, { cause: error });
  }
  if (bytes.length === 0 || bytes.length > ACTIVATION_PERMIT_MAX_BYTES) {
    fail('ACTIVATION_PERMIT_SIZE', `The activation permit ${permitPath} is empty or larger than ${ACTIVATION_PERMIT_MAX_BYTES} bytes.`);
  }
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    fail('ACTIVATION_PERMIT_MALFORMED', `The activation permit ${permitPath} is not valid JSON.`, { cause: error });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail('ACTIVATION_PERMIT_SHAPE', `The activation permit ${permitPath} must be a JSON object.`);
  }
  if (!sameKeys(parsed, PERMIT_KEYS)) {
    fail('ACTIVATION_PERMIT_SHAPE', `The activation permit ${permitPath} must have exactly the fields version, planId, packageSha256 and mailboxIdentity.`);
  }
  if (parsed.version !== ACTIVATION_PERMIT_VERSION) {
    fail('ACTIVATION_PERMIT_VERSION', `The activation permit ${permitPath} must be version ${ACTIVATION_PERMIT_VERSION}.`);
  }
  if (typeof parsed.planId !== 'string' || !PLAN_UUID_V4.test(parsed.planId)) {
    fail('ACTIVATION_PERMIT_PLAN', `The activation permit ${permitPath} has an invalid planId.`);
  }
  if (typeof parsed.packageSha256 !== 'string' || !SHA256_HEX.test(parsed.packageSha256)) {
    fail('ACTIVATION_PERMIT_PACKAGE', `The activation permit ${permitPath} has an invalid packageSha256.`);
  }
  const identity = parsed.mailboxIdentity;
  if (identity === null || typeof identity !== 'object' || Array.isArray(identity) || !sameKeys(identity, IDENTITY_KEYS)) {
    fail('ACTIVATION_PERMIT_IDENTITY', `The activation permit ${permitPath} must have mailboxIdentity with exactly dev and ino.`);
  }
  const dev = decimalIdentity(identity.dev, 'dev');
  const ino = decimalIdentity(identity.ino, 'ino');
  if (parsed.packageSha256 !== packageSha256) {
    fail('ACTIVATION_PERMIT_PACKAGE_MISMATCH', `The activation permit ${permitPath} pins package ${parsed.packageSha256}, but the running package manifest hashes to ${packageSha256}. Incompatible package; startup is refused.`);
  }
  return Object.freeze({
    version: ACTIVATION_PERMIT_VERSION,
    planId: parsed.planId,
    packageSha256: parsed.packageSha256,
    mailboxIdentity: Object.freeze({ dev, ino }),
  });
}

// Production supervision permit (supervision-release.json v2) for the
// Session Crew 0.5.0 supervision-release runtime.
//
// The permit is published next to the adopted mailbox by the separately
// approved installer, after (never instead of) the original 0.4 activation
// permit. It binds, in one exact plain file: the frozen 0.4 baseline package
// (by its manifest SHA-256), this exact production package (by its manifest
// SHA-256), one exact mailbox file (by bigint decimal dev/ino identity), the
// whole-file SHA-256 of the unchanged original activation.json, and the
// optional canonical operator Ed25519 public key (SPKI) that signed-grant
// authority is verified against. Null means manual-only. The key never comes from a grant envelope, a tool, an
// environment variable or any public input.
//
// The frozen v2 wire shape is:
//   { "version": 2,
//     "planId": "<installer plan identifier, UUID v4>",
//     "baselineManifestSha256": "<sha256 of the installed 0.4
//                                 session-crew-manifest.json bytes>",
//     "packageSha256": "<sha256 of this production
//                       session-crew-manifest.json bytes>",
//     "mailboxIdentity": { "dev": "<decimal>", "ino": "<decimal>" },
//     "activationPermitSha256": "<sha256 of the whole original
//                                 activation.json file bytes>",
//     "operatorPublicKey": null or "<unpadded base64url Ed25519 SPKI DER>" }
// No additional or missing fields; `version` is the number 2. The candidate
// v1 marker shape is incompatible and refused, never migrated.
//
// This module never writes, never repairs and never guesses. Every failure
// is a throw: the caller refuses startup instead of migrating, creating or
// downgrading anything.
import { createPublicKey } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  SUPERVISION_BASELINE_MANIFEST_SHA256, SUPERVISION_RELEASE_MAX_BYTES, SUPERVISION_RELEASE_NAME,
} from '../supervision-release-guard.js';

export const PRODUCTION_SUPERVISION_PERMIT_VERSION = 2;
// Canonical unpadded base64url of the 44-byte Ed25519 SPKI DER is 59 chars.
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const ED25519_SPKI_BYTES = 44;

const DECIMAL_STRING = /^(?:0|[1-9][0-9]{0,19})$/;
const MAX_UINT64 = 18_446_744_073_709_551_615n;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const PLAN_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class ProductionSupervisionPermitError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'ProductionSupervisionPermitError';
    this.code = code;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

function fail(code, message, options = {}) {
  throw new ProductionSupervisionPermitError(code, message, options);
}

function isPlainFile(node) {
  return node.isFile() && !node.isSymbolicLink() && node.nlink === 1n;
}
const stat = path => lstatSync(path, { bigint: true });
const key = path => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
const sameFile = (a, b) => isPlainFile(b) && a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
  a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

// Exact top-level key set of the frozen v2 permit shape.
const PERMIT_KEYS = Object.freeze([
  'activationPermitSha256', 'baselineManifestSha256', 'mailboxIdentity', 'operatorPublicKey',
  'packageSha256', 'planId', 'version',
]);
const IDENTITY_KEYS = Object.freeze(['dev', 'ino']);

function sameKeys(object, expected) {
  const keys = Object.keys(object).sort();
  return keys.length === expected.length && keys.every((key, index) => key === expected[index]);
}

function decimalIdentity(value, field) {
  if (typeof value !== 'string' || !DECIMAL_STRING.test(value) || (field === 'ino' && value === '0')) {
    fail('PRODUCTION_PERMIT_IDENTITY', `The production supervision permit mailboxIdentity.${field} must be a canonical decimal string.`);
  }
  let asBigInt;
  try { asBigInt = BigInt(value); } catch (error) {
    fail('PRODUCTION_PERMIT_IDENTITY', `The production supervision permit mailboxIdentity.${field} is not a bigint decimal identity.`, { cause: error });
  }
  if (String(asBigInt) !== value || asBigInt > MAX_UINT64) {
    fail('PRODUCTION_PERMIT_IDENTITY', `The production supervision permit mailboxIdentity.${field} is not the canonical decimal form of its bigint value.`);
  }
  return value;
}

// Strictly validates and returns the canonical operator Ed25519 public key.
// Only a canonical unpadded base64url SPKI DER string is accepted: the key is
// selected out-of-band by the operator and pinned by the installer, never by
// the grant or any public input.
export function validateOperatorPublicKey(key) {
  if (typeof key !== 'string' || key.length === 0 || key.length !== 59 || !BASE64URL.test(key)) {
    fail('PRODUCTION_PERMIT_KEY', 'operatorPublicKey must be canonical unpadded base64url for an Ed25519 SPKI public key.');
  }
  const der = Buffer.from(key, 'base64url');
  if (der.length !== ED25519_SPKI_BYTES || der.toString('base64url') !== key) {
    fail('PRODUCTION_PERMIT_KEY', 'operatorPublicKey must be unpadded base64url of Ed25519 SPKI DER bytes.');
  }
  let object;
  try {
    object = createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch (error) {
    fail('PRODUCTION_PERMIT_KEY', 'operatorPublicKey is not a valid SPKI SubjectPublicKeyInfo.', { cause: error });
  }
  if (object.asymmetricKeyType !== 'ed25519') {
    fail('PRODUCTION_PERMIT_KEY', 'operatorPublicKey must be an Ed25519 public key.');
  }
  const canonical = object.export({ format: 'der', type: 'spki' });
  if (canonical.length !== der.length || !canonical.equals(der)) {
    fail('PRODUCTION_PERMIT_KEY', 'operatorPublicKey must be canonical Ed25519 SPKI DER.');
  }
  return key;
}

// Validate the exact frozen v2 shape and return a fresh frozen record.
function normalizePermit(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    fail('PRODUCTION_PERMIT_SHAPE', 'The production supervision permit must be a JSON object.');
  }
  if (!sameKeys(input, PERMIT_KEYS)) {
    fail('PRODUCTION_PERMIT_SHAPE', 'The production supervision permit must have exactly the fields version, planId, baselineManifestSha256, packageSha256, mailboxIdentity, activationPermitSha256 and operatorPublicKey.');
  }
  if (input.version !== PRODUCTION_SUPERVISION_PERMIT_VERSION) {
    fail('PRODUCTION_PERMIT_VERSION', `The production supervision permit must be version ${PRODUCTION_SUPERVISION_PERMIT_VERSION}.`);
  }
  if (typeof input.planId !== 'string' || !PLAN_UUID_V4.test(input.planId)) {
    fail('PRODUCTION_PERMIT_PLAN', 'The production supervision permit has an invalid planId.');
  }
  if (typeof input.baselineManifestSha256 !== 'string' || !SHA256_HEX.test(input.baselineManifestSha256)) {
    fail('PRODUCTION_PERMIT_BASELINE', 'The production supervision permit has an invalid baselineManifestSha256.');
  }
  if (input.baselineManifestSha256 !== SUPERVISION_BASELINE_MANIFEST_SHA256) {
    fail('PRODUCTION_PERMIT_BASELINE_MISMATCH', `The production supervision permit pins baseline ${input.baselineManifestSha256}, but this runtime is staged against the exact 0.4 baseline ${SUPERVISION_BASELINE_MANIFEST_SHA256}.`);
  }
  if (typeof input.packageSha256 !== 'string' || !SHA256_HEX.test(input.packageSha256)) {
    fail('PRODUCTION_PERMIT_PACKAGE', 'The production supervision permit has an invalid packageSha256.');
  }
  if (typeof input.activationPermitSha256 !== 'string' || !SHA256_HEX.test(input.activationPermitSha256)) {
    fail('PRODUCTION_PERMIT_ACTIVATION', 'The production supervision permit has an invalid activationPermitSha256.');
  }
  const identity = input.mailboxIdentity;
  if (identity === null || typeof identity !== 'object' || Array.isArray(identity) || !sameKeys(identity, IDENTITY_KEYS)) {
    fail('PRODUCTION_PERMIT_IDENTITY', 'The production supervision permit must have mailboxIdentity with exactly dev and ino.');
  }
  const dev = decimalIdentity(identity.dev, 'dev');
  const ino = decimalIdentity(identity.ino, 'ino');
  // Explicit null is a manual-only installation, not an absent or
  // unverified trust pin. Every other value must pass the same SPKI check.
  const operatorPublicKey = input.operatorPublicKey === null ? null : validateOperatorPublicKey(input.operatorPublicKey);
  return Object.freeze({
    version: PRODUCTION_SUPERVISION_PERMIT_VERSION,
    planId: input.planId,
    baselineManifestSha256: input.baselineManifestSha256,
    packageSha256: input.packageSha256,
    mailboxIdentity: Object.freeze({ dev, ino }),
    activationPermitSha256: input.activationPermitSha256,
    operatorPublicKey,
  });
}

/**
 * Canonical emit helper: validate the exact frozen v2 shape and return its
 * canonical compact UTF-8 JSON bytes. The installer hashes and publishes
 * exactly these bytes; the reader also requires the canonical representation
 * so duplicate keys, aliases and ambiguous encodings cannot pin a signer.
 *
 * @param {object} input permit record ({version:2, planId,
 *   baselineManifestSha256, packageSha256, mailboxIdentity:{dev,ino},
 *   activationPermitSha256, operatorPublicKey})
 * @returns {Buffer} canonical compact JSON encoding
 * @throws {ProductionSupervisionPermitError} on any invalid, extra-field,
 *   non-canonical or unsupported input.
 */
export function canonicalProductionSupervisionPermit(input) {
  const normalized = normalizePermit(input);
  return Buffer.from(JSON.stringify(normalized), 'utf8');
}

/**
 * Read and validate the published production supervision permit.
 *
 * @param {object} options
 * @param {string} options.directory Mailbox directory holding
 *   supervision-release.json next to mailbox.db (for the production runtime
 *   this is always the canonical default mailbox directory of the current
 *   home, never an alternative data env).
 * @param {string} options.packageSha256 SHA-256 (lowercase hex) the permit
 *   must pin: the SHA-256 of the running production package's
 *   session-crew-manifest.json bytes. A permit naming any other package is
 *   refused.
 * @returns {Readonly<{version:number,planId:string,baselineManifestSha256:string,
 *   packageSha256:string,mailboxIdentity:Readonly<{dev:string,ino:string}>,
 *   activationPermitSha256:string,operatorPublicKey:string|null}>} validated permit
 * @throws {ProductionSupervisionPermitError} on any missing, linked, unsafe,
 *   oversized, malformed, extra-field, non-canonical, wrong-baseline,
 *   wrong-version or mismatched-package permit.
 */
export function readProductionSupervisionPermit(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('readProductionSupervisionPermit requires an options object.');
  }
  const keys = Object.keys(options);
  if (keys.some(key => key !== 'directory' && key !== 'packageSha256')) {
    throw new TypeError(`readProductionSupervisionPermit accepts only "directory" and "packageSha256"; got ${keys.join(', ')}.`);
  }
  const { directory, packageSha256 } = options;
  if (typeof directory !== 'string' || !isAbsolute(directory)) {
    throw new TypeError('readProductionSupervisionPermit requires an absolute permit "directory".');
  }
  if (typeof packageSha256 !== 'string' || !SHA256_HEX.test(packageSha256)) {
    throw new TypeError('readProductionSupervisionPermit requires a 64-character lowercase-hex "packageSha256" to pin the production package.');
  }

  const permitPath = join(directory, SUPERVISION_RELEASE_NAME);
  let node;
  try {
    node = stat(permitPath);
  } catch (error) {
    fail('PRODUCTION_PERMIT_MISSING', `The production supervision permit ${permitPath} is missing; production startup is refused and nothing was created.`, { cause: error });
  }
  if (!isPlainFile(node) || key(realpathSync(permitPath)) !== key(permitPath)) {
    fail('PRODUCTION_PERMIT_NOT_PLAIN', `The production supervision permit ${permitPath} is not a plain, single-link regular file; production startup is refused.`);
  }
  if (node.size === 0n || node.size > BigInt(SUPERVISION_RELEASE_MAX_BYTES)) {
    fail('PRODUCTION_PERMIT_SIZE', `The production supervision permit ${permitPath} is empty or exceeds the size limit.`);
  }
  const bytes = Buffer.alloc(Number(node.size));
  let fd;
  try {
    fd = openSync(permitPath, 'r');
    if (!sameFile(node, fstatSync(fd, { bigint: true }))) throw new Error('The permit changed before open.');
    for (let offset = 0; offset < bytes.length;) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (n === 0) throw new Error('The permit was truncated.');
      offset += n;
    }
    if (!sameFile(node, fstatSync(fd, { bigint: true })) || !sameFile(node, stat(permitPath))) throw new Error('The permit changed while being read.');
  } catch (error) {
    fail('PRODUCTION_PERMIT_UNREADABLE', `The production supervision permit ${permitPath} could not be read.`, { cause: error });
  } finally { if (fd !== undefined) closeSync(fd); }
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    fail('PRODUCTION_PERMIT_MALFORMED', `The production supervision permit ${permitPath} is not valid JSON.`, { cause: error });
  }
  const normalized = normalizePermit(parsed);
  if (!Buffer.from(JSON.stringify(normalized), 'utf8').equals(bytes)) {
    fail('PRODUCTION_PERMIT_MALFORMED', 'The production supervision permit does not match the canonical installer bytes.');
  }
  if (normalized.packageSha256 !== packageSha256) {
    fail('PRODUCTION_PERMIT_PACKAGE_MISMATCH', `The production supervision permit ${permitPath} pins production package ${normalized.packageSha256}, but the running package manifest hashes to ${packageSha256}. Incompatible package; startup is refused.`);
  }
  return normalized;
}

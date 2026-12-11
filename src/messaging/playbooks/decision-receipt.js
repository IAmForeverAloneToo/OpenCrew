// OpenCrew graph decision receipt: an optional, source-only verification
// seam for checkpoint 8b, separate from the accepted supervision grant in
// ../supervision/grant.js (no runtime import crosses that boundary). This
// module only verifies: it never signs, performs no IO, holds no database or
// CLI surface, reads no host paths, configuration or key material of its
// own, and is not wired into any host tool, installer, packaging or default
// setup — a caller must adopt it explicitly with its own pinned key. The
// signing private key stays outside this runtime on the operator side.
//
// A valid receipt proves exactly one thing: the holder of the pinned Ed25519
// key signed this precise accept-or-decline decision for these pinned outputs
// (run, package, physical mailbox, candidate digest). Verification alone does
// not assert unrestricted same-user security, it grants no capability by
// itself, no agent can draft or publish from this prototype, and no key is
// mandatory: without a pinned public key there is nothing to verify.
//
// There is no read-time expiry: an old authentic decision stays valid for the
// same pinned outputs. Only a decision dated after the caller-supplied clock
// is rejected, because a future decision cannot have been made yet.
import { KeyObject, createPublicKey, verify as verifySignature } from 'node:crypto';
import { types } from 'node:util';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const RUN_ID = new RegExp(`^pbgraph_${UUID_V4.source.slice(1)}`);
const MAILBOX_ID = /^(?:0|[1-9][0-9]{0,19})$/;
const MAX_UINT64 = 18_446_744_073_709_551_615n;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

// Fixed contract order of the payload fields.
const PAYLOAD_FIELDS = ['version', 'purpose', 'decisionID', 'runID', 'packageSha256',
  'mailboxIdentity', 'candidateSha256', 'decision', 'decidedAt'];
// Exactly what the trusted caller must pin; nothing else may vary.
const EXPECTED_FIELDS = ['runID', 'packageSha256', 'mailboxIdentity', 'candidateSha256'];
const OPTION_FIELDS = ['publicKey', 'expected', 'now'];

// Frozen signing domain from before the OpenCrew rename: existing receipts are
// signed over it, so it must not change.
export const DECISION_PURPOSE = 'session-crew/graph-decision-v1';
export const MAX_DECISION_RECEIPT_BYTES = 2048;
const ED25519_SPKI_BYTES = 44;
const ED25519_SIGNATURE_BYTES = 64;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const byteLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteLength').get;
const byteOffset = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteOffset').get;
const backingBuffer = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'buffer').get;

const isString = value => typeof value === 'string';
const isPlainRecord = value => {
  if (value === null || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
function plainKeys(value) {
  const keys = Reflect.ownKeys(value);
  return keys.every(key => {
    if (typeof key !== 'string') return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor?.enumerable && Object.hasOwn(descriptor, 'value');
  }) ? keys : null;
}

function readMailboxIdentity(value, label) {
  const keys = isPlainRecord(value) ? plainKeys(value) : null;
  if (!keys || keys.length !== 2 || !keys.includes('dev') || !keys.includes('ino')) {
    throw new Error(`${label} must be a plain record carrying exactly dev and ino.`);
  }
  const { dev, ino } = value;
  if (!isString(dev) || !MAILBOX_ID.test(dev) || !isString(ino) || !MAILBOX_ID.test(ino) ||
      BigInt(dev) > MAX_UINT64 || ino === '0' || BigInt(ino) > MAX_UINT64) {
    throw new Error(`${label} dev/ino must be canonical uint64 decimal strings with nonzero ino, not JSON numbers.`);
  }
  return { dev, ino };
}

// Strictly validates and returns the payload as a fresh plain record in the
// canonical contract field order. Own properties only: no extra fields, no
// symbol properties, plain records at every level.
function normalizePayload(input) {
  if (!isPlainRecord(input)) throw new Error('Decision payload must be a plain record.');
  const keys = plainKeys(input);
  if (!keys || keys.length !== PAYLOAD_FIELDS.length || !PAYLOAD_FIELDS.every(f => keys.includes(f))) {
    throw new Error(`Decision payload must carry exactly the contract fields: ${PAYLOAD_FIELDS.join(', ')}.`);
  }
  const { version, purpose, decisionID, runID, packageSha256, mailboxIdentity,
    candidateSha256, decision, decidedAt } = input;
  if (version !== 1) throw new Error('Decision payload version must be 1.');
  if (purpose !== DECISION_PURPOSE) {
    throw new Error(`Decision payload purpose must be "${DECISION_PURPOSE}".`);
  }
  if (!isString(decisionID) || !UUID_V4.test(decisionID)) {
    throw new Error('decisionID must be a lowercase UUID v4.');
  }
  if (!isString(runID) || !RUN_ID.test(runID)) {
    throw new Error('runID must match pbgraph_[uuid v4].');
  }
  if (!isString(packageSha256) || !SHA256_HEX.test(packageSha256)) {
    throw new Error('packageSha256 must be a lowercase SHA-256 hex digest.');
  }
  const mailbox = readMailboxIdentity(mailboxIdentity, 'Decision payload mailboxIdentity');
  if (!isString(candidateSha256) || !SHA256_HEX.test(candidateSha256)) {
    throw new Error('candidateSha256 must be a lowercase SHA-256 hex digest.');
  }
  if (decision !== 'accept' && decision !== 'decline') {
    throw new Error('decision must be exactly "accept" or "decline".');
  }
  if (!Number.isSafeInteger(decidedAt) || decidedAt < 0) {
    throw new Error('decidedAt must be a safe integer of UTC milliseconds.');
  }
  return { version, purpose, decisionID, runID, packageSha256, mailboxIdentity: mailbox,
    candidateSha256, decision, decidedAt };
}

// Validates the trusted caller's pinned expectations: exact run, package,
// physical mailbox and candidate digest. Nothing here is taken from the
// receipt; the receipt must match all of it.
function normalizeExpected(input) {
  if (!isPlainRecord(input)) throw new Error('expected must be a plain record.');
  const keys = plainKeys(input);
  if (!keys || keys.length !== EXPECTED_FIELDS.length || !EXPECTED_FIELDS.every(f => keys.includes(f))) {
    throw new Error(`expected must carry exactly: ${EXPECTED_FIELDS.join(', ')}.`);
  }
  const { runID, packageSha256, mailboxIdentity, candidateSha256 } = input;
  if (!isString(runID) || !RUN_ID.test(runID)) {
    throw new Error('expected runID must match pbgraph_[uuid v4].');
  }
  if (!isString(packageSha256) || !SHA256_HEX.test(packageSha256)) {
    throw new Error('expected packageSha256 must be a lowercase SHA-256 hex digest.');
  }
  if (!isString(candidateSha256) || !SHA256_HEX.test(candidateSha256)) {
    throw new Error('expected candidateSha256 must be a lowercase SHA-256 hex digest.');
  }
  const mailbox = readMailboxIdentity(mailboxIdentity, 'expected mailboxIdentity');
  return { runID, packageSha256, mailboxIdentity: mailbox, candidateSha256 };
}

// Strictly validates and returns the pinned Ed25519 public key. Only a
// Node public KeyObject or a canonical unpadded base64url SPKI DER string is
// accepted; the key never comes from the receipt itself, so a receipt cannot
// substitute its own key.
function pinnedPublicKey(key) {
  if (types.isProxy(key)) throw new Error('Pinned key must not be a proxy.');
  if (isString(key)) {
    if (key.length === 0 || key.length > 59 || !BASE64URL.test(key)) {
      throw new Error('Pinned key string must be canonical unpadded base64url for an Ed25519 SPKI public key.');
    }
    const der = Buffer.from(key, 'base64url');
    if (der.toString('base64url') !== key || der.length !== ED25519_SPKI_BYTES) {
      throw new Error('Pinned key string must be unpadded base64url of Ed25519 SPKI DER bytes.');
    }
    let object;
    try {
      object = createPublicKey({ key: der, format: 'der', type: 'spki' });
    } catch {
      throw new Error('Pinned key string is not a valid SPKI SubjectPublicKeyInfo.');
    }
    if (object.asymmetricKeyType !== 'ed25519') throw new Error('Pinned key must be an Ed25519 public key.');
    const canonical = object.export({ format: 'der', type: 'spki' });
    if (canonical.length !== der.length || !canonical.equals(der)) {
      throw new Error('Pinned key string must be canonical Ed25519 SPKI DER.');
    }
    return object;
  }
  if (key instanceof KeyObject) {
    if (key.type !== 'public') throw new Error('Pinned key must be a public key.');
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('Pinned key must be an Ed25519 public key.');
    return key;
  }
  throw new Error('Pinned key must be an Ed25519 public KeyObject or a canonical unpadded base64url SPKI DER string.');
}

// Verifies decision-receipt bytes against a pinned Ed25519 public key and the
// trusted caller's exact expectations. Pure and synchronous: no IO, no state,
// no clock of its own. Throws on any issue — non-canonical bytes, duplicate
// or reordered or extra fields, invalid UTF-8 or a BOM, an invalid or
// mismatched signature, a future decision date, or any deviation from the
// pinned run, package, physical mailbox or candidate digest. Fails closed.
// There is no read-time expiry: an old authentic decision for the same
// pinned outputs stays valid. On success returns the frozen decision payload
// in canonical field order; `decision` distinguishes accept from decline.
export function verifyDecisionReceipt(bytes, options) {
  const optionKeys = isPlainRecord(options) ? plainKeys(options) : null;
  if (!optionKeys || optionKeys.length !== OPTION_FIELDS.length || !OPTION_FIELDS.every(key => optionKeys.includes(key))) {
    throw new Error('Supply only plain data fields for the pinned public key, the expected outputs and the current time.');
  }
  const { publicKey, expected, now } = options;
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('now must be a safe integer of UTC milliseconds.');
  const key = pinnedPublicKey(publicKey);
  const pinned = normalizeExpected(expected);
  if (!types.isUint8Array(bytes)) throw new Error('Receipt bytes must be a Buffer or Uint8Array.');
  const length = byteLength.call(bytes);
  if (length === 0) throw new Error('Receipt bytes are empty.');
  if (length > MAX_DECISION_RECEIPT_BYTES) {
    throw new Error(`Receipt bytes exceed MAX_DECISION_RECEIPT_BYTES (${MAX_DECISION_RECEIPT_BYTES}).`);
  }
  const buffer = backingBuffer.call(bytes);
  if (types.isSharedArrayBuffer(buffer)) throw new Error('Receipt bytes must not use shared memory.');
  const raw = Buffer.from(new Uint8Array(buffer, byteOffset.call(bytes), length));
  if (raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF) {
    throw new Error('Receipt bytes must not begin with a UTF-8 byte order mark.');
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    throw new Error('Receipt bytes are not valid UTF-8.');
  }
  let envelope;
  try {
    envelope = JSON.parse(text);
  } catch {
    throw new Error('Receipt bytes are not JSON.');
  }
  const envelopeKeys = isPlainRecord(envelope) ? plainKeys(envelope) : null;
  if (!envelopeKeys || envelopeKeys.length !== 2 ||
      !envelopeKeys.includes('payload') || !envelopeKeys.includes('signature')) {
    throw new Error('Signed envelope must be a plain record carrying exactly payload and signature.');
  }
  const normalized = normalizePayload(envelope.payload);
  const signature = envelope.signature;
  if (!isString(signature) || !BASE64URL.test(signature)) {
    throw new Error('Signature must be unpadded base64url.');
  }
  const sigBytes = Buffer.from(signature, 'base64url');
  if (sigBytes.length !== ED25519_SIGNATURE_BYTES || sigBytes.toString('base64url') !== signature) {
    throw new Error('Signature must encode exactly 64 bytes.');
  }
  // Canonical round-trip: the bytes must be exactly the canonical compact
  // UTF-8 JSON of { payload, signature } in that order. This defeats
  // duplicate keys, reordered or hidden fields, whitespace and trailing bytes.
  if (!Buffer.from(JSON.stringify({ payload: normalized, signature }), 'utf8').equals(raw)) {
    throw new Error('Receipt bytes are not the canonical compact encoding of the signed envelope.');
  }
  // Ed25519 is SHA-less: the digest argument is null and the algorithm is
  // fully determined by the pinned key. The envelope carries no algorithm
  // field to confuse.
  let valid = false;
  try {
    valid = verifySignature(null, Buffer.from(JSON.stringify(normalized), 'utf8'), key, sigBytes);
  } catch {
    throw new Error('Signature verification failed.');
  }
  if (!valid) throw new Error('Signature verification failed.');
  if (normalized.decidedAt > now) throw new Error('Decision date is in the future of the supplied clock.');
  if (normalized.runID !== pinned.runID) throw new Error('Receipt runID does not match the expected run.');
  if (normalized.packageSha256 !== pinned.packageSha256) {
    throw new Error('Receipt packageSha256 does not match the expected package.');
  }
  if (normalized.mailboxIdentity.dev !== pinned.mailboxIdentity.dev ||
      normalized.mailboxIdentity.ino !== pinned.mailboxIdentity.ino) {
    throw new Error('Receipt mailboxIdentity does not match the expected physical mailbox.');
  }
  if (normalized.candidateSha256 !== pinned.candidateSha256) {
    throw new Error('Receipt candidateSha256 does not match the expected candidate digest.');
  }
  Object.freeze(normalized.mailboxIdentity);
  return Object.freeze(normalized);
}

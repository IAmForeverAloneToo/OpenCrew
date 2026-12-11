// Session Crew supervisor grant wire contract: canonical payload encoding,
// trust-pin key fingerprinting and signed-grant parsing for the fixed
// fictional-text review round. Source-only and generic: this module reads no
// host paths, configuration or key material of its own. The runtime never
// signs — operators sign on a separate trusted machine, and this module only
// verifies against an installer-controlled trust pin. Path semantic equality
// and authorDigest comparison are the manager runtime lane, not this parser.
import { KeyObject, createHash, createPublicKey, verify as verifySignature } from 'node:crypto';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const RUN_ID = /^run_[a-z0-9-]{1,96}$/;
const SESSION_ID = /^ses_[a-zA-Z0-9_-]{1,127}$/;
const MAILBOX_ID = /^(?:0|[1-9][0-9]{0,19})$/;
const MAX_UINT64 = 18_446_744_073_709_551_615n;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/;
const NATIVE_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/;

const PAYLOAD_FIELDS = ['version', 'purpose', 'grantID', 'packageSha256', 'mailboxIdentity',
  'epoch', 'runID', 'manager', 'projectID', 'directory', 'authorDigest', 'issuedAt', 'expiresAt'];

const LIFETIME_MAX_MS = 86_400_000; // inclusive maximum signed lifetime
const ED25519_SPKI_BYTES = 44;
const ED25519_SIGNATURE_BYTES = 64;

export const GRANT_NAME = 'supervision-grant.json';
export const MAX_GRANT_BYTES = 8192;

const isString = value => typeof value === 'string';
const isPlainRecord = value => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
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

// Strictly validates and returns the payload as a fresh plain record in the
// canonical contract field order. Own properties only: no extra fields, no
// symbol properties, plain records at every level.
function normalizePayload(input) {
  if (!isPlainRecord(input)) throw new Error('Grant payload must be a plain record.');
  const keys = plainKeys(input);
  if (!keys || keys.length !== PAYLOAD_FIELDS.length || !PAYLOAD_FIELDS.every(f => keys.includes(f))) {
    throw new Error(`Grant payload must carry exactly the contract fields: ${PAYLOAD_FIELDS.join(', ')}.`);
  }
  const { version, purpose, grantID, packageSha256, mailboxIdentity, epoch,
    runID, manager, projectID, directory, authorDigest, issuedAt, expiresAt } = input;
  if (version !== 1) throw new Error('Grant payload version must be 1.');
  if (purpose !== 'session-crew/fixed-review-v1') {
    throw new Error('Grant payload purpose must be "session-crew/fixed-review-v1".');
  }
  if (!isString(grantID) || !UUID_V4.test(grantID)) throw new Error('grantID must be a lowercase UUID v4.');
  if (!isString(epoch) || !UUID_V4.test(epoch)) throw new Error('epoch must be a lowercase UUID v4.');
  if (!isString(packageSha256) || !SHA256_HEX.test(packageSha256)) {
    throw new Error('packageSha256 must be a lowercase SHA-256 hex digest.');
  }
  if (!isString(authorDigest) || !SHA256_HEX.test(authorDigest)) {
    throw new Error('authorDigest must be a lowercase SHA-256 hex digest.');
  }
  const mailboxKeys = isPlainRecord(mailboxIdentity) ? plainKeys(mailboxIdentity) : null;
  if (!mailboxKeys || mailboxKeys.length !== 2 ||
      !mailboxKeys.includes('dev') || !mailboxKeys.includes('ino')) {
    throw new Error('mailboxIdentity must be a plain record carrying exactly dev and ino.');
  }
  const { dev, ino } = mailboxIdentity;
  if (!isString(dev) || !MAILBOX_ID.test(dev) || !isString(ino) || !MAILBOX_ID.test(ino) ||
      BigInt(dev) > MAX_UINT64 || ino === '0' || BigInt(ino) > MAX_UINT64) {
    throw new Error('Mailbox dev/ino must be canonical uint64 decimal strings with nonzero ino, not JSON numbers.');
  }
  if (!isString(runID) || !RUN_ID.test(runID)) {
    throw new Error('runID must match run_[a-z0-9-]{1,96}.');
  }
  if (!isString(manager) || !SESSION_ID.test(manager)) {
    throw new Error('manager must match ses_[a-zA-Z0-9_-]{1,127}.');
  }
  if (!isString(projectID) || projectID.length < 1 || projectID.length > 200 || CONTROLS.test(projectID)) {
    throw new Error('projectID must be a bounded string without control characters.');
  }
  if (!isString(directory) || directory.length < 1 || directory.length > 2048 ||
      CONTROLS.test(directory) || !NATIVE_ABSOLUTE.test(directory)) {
    throw new Error('directory must be a native absolute path of at most 2048 characters without control characters.');
  }
  if (!Number.isSafeInteger(issuedAt) || issuedAt < 0) {
    throw new Error('issuedAt must be a safe integer of UTC milliseconds.');
  }
  if (!Number.isSafeInteger(expiresAt) || expiresAt < 0) {
    throw new Error('expiresAt must be a safe integer of UTC milliseconds.');
  }
  const lifetime = expiresAt - issuedAt;
  if (lifetime < 1) throw new Error('Grant lifetime must be positive.');
  if (lifetime > LIFETIME_MAX_MS) throw new Error('Grant lifetime exceeds the 24-hour maximum.');
  return { version, purpose, grantID, packageSha256, mailboxIdentity: { dev, ino }, epoch,
    runID, manager, projectID, directory, authorDigest, issuedAt, expiresAt };
}

// Strictly validates and returns the trust-pin Ed25519 public key. Only a
// Node public KeyObject or a canonical unpadded base64url SPKI DER string is
// accepted; the key never comes from the grant itself.
function trustPin(key) {
  if (isString(key)) {
    if (key.length === 0 || key.length > 59 || !BASE64URL.test(key)) {
      throw new Error('Trust pin string must be canonical unpadded base64url for an Ed25519 SPKI public key.');
    }
    const der = Buffer.from(key, 'base64url');
    if (der.toString('base64url') !== key || der.length !== ED25519_SPKI_BYTES) {
      throw new Error('Trust pin string must be unpadded base64url of Ed25519 SPKI DER bytes.');
    }
    let object;
    try {
      object = createPublicKey({ key: der, format: 'der', type: 'spki' });
    } catch {
      throw new Error('Trust pin string is not a valid SPKI SubjectPublicKeyInfo.');
    }
    if (object.asymmetricKeyType !== 'ed25519') throw new Error('Trust pin must be an Ed25519 public key.');
    const canonical = object.export({ format: 'der', type: 'spki' });
    if (canonical.length !== der.length || !canonical.equals(der)) {
      throw new Error('Trust pin string must be canonical Ed25519 SPKI DER.');
    }
    return object;
  }
  if (key instanceof KeyObject) {
    if (key.type !== 'public') throw new Error('Trust pin must be a public key.');
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('Trust pin must be an Ed25519 public key.');
    return key;
  }
  throw new Error('Trust pin must be an Ed25519 public KeyObject or a canonical unpadded base64url SPKI DER string.');
}

export function canonicalGrantPayload(input) {
  return Buffer.from(JSON.stringify(normalizePayload(input)), 'utf8');
}

export function publicKeyFingerprint(key) {
  const object = trustPin(key);
  const der = object.export({ format: 'der', type: 'spki' });
  return createHash('sha256').update(der).digest('hex');
}

// Parses and fully validates bounded signed-grant file bytes against the
// installer-controlled trust pin. Throws on any issue: non-canonical bytes,
// duplicate keys, extra or hidden fields, an invalid or mismatched
// signature, or a grant outside its active time window. Fails closed.
export function parseSignedGrant(bytes, options) {
  if (!isPlainRecord(options)) throw new Error('Supply the trust pin and the current time.');
  const { publicKey, now } = options;
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('now must be a safe integer of UTC milliseconds.');
  const key = trustPin(publicKey);
  if (!(bytes instanceof Uint8Array)) throw new Error('Grant bytes must be a Buffer or Uint8Array.');
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (raw.byteLength === 0) throw new Error('Grant bytes are empty.');
  if (raw.byteLength > MAX_GRANT_BYTES) throw new Error(`Grant bytes exceed MAX_GRANT_BYTES (${MAX_GRANT_BYTES}).`);
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    throw new Error('Grant bytes are not valid UTF-8.');
  }
  let envelope;
  try {
    envelope = JSON.parse(text);
  } catch {
    throw new Error('Grant bytes are not JSON.');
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
  const payloadBytes = Buffer.from(JSON.stringify(normalized), 'utf8');
  // Canonical round-trip: the file bytes must be exactly the canonical
  // compact UTF-8 JSON of { payload, signature }. This defeats duplicate
  // keys, reordered or hidden fields, whitespace and trailing bytes.
  if (!Buffer.from(JSON.stringify({ payload: normalized, signature }), 'utf8').equals(raw)) {
    throw new Error('Grant bytes are not the canonical compact encoding of the signed envelope.');
  }
  let valid = false;
  try {
    valid = verifySignature(null, payloadBytes, key, sigBytes);
  } catch {
    throw new Error('Signature verification failed.');
  }
  if (!valid) throw new Error('Signature verification failed.');
  if (!(normalized.issuedAt <= now && now < normalized.expiresAt)) {
    throw new Error('Grant is not active: issuedAt must be at or before now, and now before expiresAt.');
  }
  Object.freeze(normalized.mailboxIdentity);
  return Object.freeze(normalized);
}

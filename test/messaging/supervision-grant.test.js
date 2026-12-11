// Contract tests: Session Crew supervisor grant — canonical payload bytes,
// trust-pin fingerprinting and strict signed-grant parsing. Ephemeral
// synthetic Ed25519 keypairs only; the runtime module never signs, so test
// fixtures are signed locally. No files, hosts, installs or live paths.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import test from 'node:test';
import { GRANT_NAME, MAX_GRANT_BYTES, canonicalGrantPayload, parseSignedGrant, publicKeyFingerprint }
  from '../../src/messaging/supervision/grant.js';

const PURPOSE = 'session-crew/fixed-review-v1';
const ISSUED_AT = 1_700_000_000_000;

const validPayload = () => ({
  version: 1,
  purpose: PURPOSE,
  grantID: '123e4567-e89b-42d3-a456-426614174000',
  packageSha256: 'ab'.repeat(32),
  mailboxIdentity: { dev: '48879', ino: '1298743' },
  epoch: '223e4567-e89b-42d3-a456-426614174111',
  runID: 'run_fixed-review-1',
  manager: 'ses_crew_manager',
  projectID: 'synthetic-crew-project',
  directory: 'C:\\crew\\runs\\synthetic',
  authorDigest: 'cd'.repeat(32),
  issuedAt: ISSUED_AT,
  expiresAt: ISSUED_AT + 3_600_000,
});

function signedEnvelopeBytes(payload, privateKey) {
  const payloadJson = canonicalGrantPayload(payload).toString('utf8');
  const signature = cryptoSign(null, Buffer.from(payloadJson, 'utf8'), privateKey).toString('base64url');
  return Buffer.from(JSON.stringify({ payload: JSON.parse(payloadJson), signature }), 'utf8');
}

const pair = () => generateKeyPairSync('ed25519');
const spkiB64u = publicKey => publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');

test('exports the grant file name and byte bound', () => {
  assert.equal(GRANT_NAME, 'supervision-grant.json');
  assert.equal(MAX_GRANT_BYTES, 8192);
});

test('canonicalGrantPayload returns exact canonical field-order UTF-8 bytes', () => {
  const bytes = canonicalGrantPayload(validPayload());
  assert.ok(Buffer.isBuffer(bytes));
  assert.equal(bytes.toString('utf8'), '{"version":1,"purpose":"session-crew/fixed-review-v1",'
    + '"grantID":"123e4567-e89b-42d3-a456-426614174000","packageSha256":"' + 'ab'.repeat(32) + '",'
    + '"mailboxIdentity":{"dev":"48879","ino":"1298743"},'
    + '"epoch":"223e4567-e89b-42d3-a456-426614174111","runID":"run_fixed-review-1",'
    + '"manager":"ses_crew_manager","projectID":"synthetic-crew-project",'
    + '"directory":"C:\\\\crew\\\\runs\\\\synthetic","authorDigest":"' + 'cd'.repeat(32) + '",'
    + '"issuedAt":1700000000000,"expiresAt":1700003600000}');
  const text = bytes.toString('utf8');
  const order = ['version', 'purpose', 'grantID', 'packageSha256', 'mailboxIdentity', 'epoch',
    'runID', 'manager', 'projectID', 'directory', 'authorDigest', 'issuedAt', 'expiresAt'];
  let at = -1;
  for (const field of order) {
    const next = text.indexOf(`"${field}":`);
    assert.ok(next > at, `field ${field} must appear in ascending canonical order`);
    at = next;
  }
});

test('canonicalGrantPayload normalizes input given in non-canonical key order', () => {
  const shuffled = validPayload();
  const rebuilt = {};
  for (const key of Object.keys(shuffled).reverse()) rebuilt[key] = shuffled[key];
  rebuilt.mailboxIdentity = { ino: '1298743', dev: '48879' };
  assert.deepEqual(canonicalGrantPayload(rebuilt), canonicalGrantPayload(validPayload()));
});

const mutations = [
  ['version 2', p => { p.version = 2; }],
  ['version as string', p => { p.version = '1'; }],
  ['unknown purpose', p => { p.purpose = 'session-crew/fixed-review-v2'; }],
  ['empty purpose', p => { p.purpose = ''; }],
  ['grantID uppercase', p => { p.grantID = '123E4567-E89B-42D3-A456-426614174000'; }],
  ['grantID not v4', p => { p.grantID = '123e4567-e89b-12d3-a456-426614174000'; }],
  ['grantID wrong variant', p => { p.grantID = '123e4567-e89b-42d3-c456-426614174000'; }],
  ['packageSha256 uppercase', p => { p.packageSha256 = 'AB'.repeat(32); }],
  ['packageSha256 short', p => { p.packageSha256 = 'ab'.repeat(31); }],
  ['packageSha256 long', p => { p.packageSha256 = 'ab'.repeat(32) + 'a'; }],
  ['packageSha256 non-hex', p => { p.packageSha256 = 'g'.repeat(64); }],
  ['authorDigest non-hex', p => { p.authorDigest = 'zz'.repeat(32); }],
  ['authorDigest short', p => { p.authorDigest = 'cd'.repeat(20); }],
  ['epoch not a uuid', p => { p.epoch = 'not-a-uuid'; }],
  ['epoch as number', p => { p.epoch = 42; }],
  ['mailbox dev as JSON number', p => { p.mailboxIdentity.dev = 48879; }],
  ['mailbox ino with non-digits', p => { p.mailboxIdentity.ino = '12a8743'; }],
  ['mailbox dev empty', p => { p.mailboxIdentity.dev = ''; }],
  ['mailbox missing ino', p => { delete p.mailboxIdentity.ino; }],
  ['mailbox extra field', p => { p.mailboxIdentity.extra = '1'; }],
  ['mailbox as array', p => { p.mailboxIdentity = ['48879', '1298743']; }],
  ['runID wrong prefix', p => { p.runID = 'task_1'; }],
  ['runID uppercase', p => { p.runID = 'run_Fixed-1'; }],
  ['runID too long', p => { p.runID = 'run_' + 'a'.repeat(97); }],
  ['manager wrong prefix', p => { p.manager = 'mgr_crew'; }],
  ['manager too long', p => { p.manager = 'ses_' + 'x'.repeat(128); }],
  ['projectID empty', p => { p.projectID = ''; }],
  ['projectID control character', p => { p.projectID = 'synthetic\nproject'; }],
  ['projectID too long', p => { p.projectID = 'x'.repeat(201); }],
  ['directory relative', p => { p.directory = 'crew/runs/synthetic'; }],
  ['directory drive-relative', p => { p.directory = 'C:crew\\runs'; }],
  ['directory NUL byte', p => { p.directory = 'C:\\crew\u0000\\runs'; }],
  ['directory control character', p => { p.directory = 'C:\\crew\truns'; }],
  ['directory too long', p => { p.directory = 'C:\\' + 'x'.repeat(2046); }],
  ['directory non-string', p => { p.directory = 7; }],
  ['issuedAt as string', p => { p.issuedAt = String(ISSUED_AT); }],
  ['issuedAt fractional', p => { p.issuedAt = ISSUED_AT + 0.5; }],
  ['issuedAt negative', p => { p.issuedAt = -1; }],
  ['issuedAt beyond safe integer', p => { p.issuedAt = Number.MAX_SAFE_INTEGER + 1; }],
  ['expiresAt beyond safe integer', p => { p.expiresAt = Number.MAX_SAFE_INTEGER + 1; }],
  ['issuedAt equal to expiresAt', p => { p.expiresAt = p.issuedAt; }],
  ['expiresAt before issuedAt', p => { p.expiresAt = p.issuedAt - 1; }],
  ['lifetime above 24 hours', p => { p.expiresAt = p.issuedAt + 86_400_001; }],
  ['extra top-level field', p => { p.extra = 'hidden'; }],
  ['missing top-level field', p => { delete p.runID; }],
  ['symbol property', p => { Object.defineProperty(p, Symbol('extra'), { value: 1, enumerable: false }); }],
  ['array payload', () => []],
  ['null payload', () => null],
  ['string payload', () => 'grant'],
];

for (const [label, mutate] of mutations) {
  test(`canonicalGrantPayload rejects ${label}`, () => {
    const payload = validPayload();
    const replacement = mutate(payload);
    assert.throws(() => canonicalGrantPayload(replacement !== undefined ? replacement : payload));
  });
}

test('lifetime of exactly 24 hours is accepted (inclusive maximum)', () => {
  const payload = validPayload();
  payload.expiresAt = payload.issuedAt + 86_400_000;
  assert.doesNotThrow(() => canonicalGrantPayload(payload));
});

test('directory of exactly 2048 characters is accepted', () => {
  const payload = validPayload();
  payload.directory = 'C:\\' + 'a'.repeat(2045);
  assert.equal(payload.directory.length, 2048);
  assert.doesNotThrow(() => canonicalGrantPayload(payload));
});

test('parseSignedGrant round-trips a valid grant and returns a frozen payload', () => {
  const keys = pair();
  const bytes = signedEnvelopeBytes(validPayload(), keys.privateKey);
  const parsed = parseSignedGrant(bytes, { publicKey: keys.publicKey, now: ISSUED_AT + 1_000 });
  assert.deepEqual(parsed, validPayload());
  assert.ok(Object.isFrozen(parsed));
  assert.ok(Object.isFrozen(parsed.mailboxIdentity));
  assert.throws(() => { parsed.directory = 'C:\\elsewhere'; }, TypeError);
  assert.throws(() => { parsed.mailboxIdentity.dev = '1'; }, TypeError);
});

test('parseSignedGrant accepts a Uint8Array view into a larger buffer', () => {
  const keys = pair();
  const bytes = signedEnvelopeBytes(validPayload(), keys.privateKey);
  const padded = Buffer.concat([Buffer.alloc(3), bytes, Buffer.alloc(5)]);
  const view = new Uint8Array(padded.buffer, padded.byteOffset + 3, bytes.byteLength);
  const parsed = parseSignedGrant(view, { publicKey: keys.publicKey, now: ISSUED_AT });
  assert.equal(parsed.runID, 'run_fixed-review-1');
});

test('parseSignedGrant verifies against a trust pin supplied as canonical SPKI base64url', () => {
  const keys = pair();
  const bytes = signedEnvelopeBytes(validPayload(), keys.privateKey);
  const parsed = parseSignedGrant(bytes, { publicKey: spkiB64u(keys.publicKey), now: ISSUED_AT });
  assert.equal(parsed.grantID, validPayload().grantID);
});

test('publicKeyFingerprint is identical for KeyObject and canonical SPKI base64url', () => {
  const keys = pair();
  const fromObject = publicKeyFingerprint(keys.publicKey);
  const fromString = publicKeyFingerprint(spkiB64u(keys.publicKey));
  assert.match(fromObject, /^[0-9a-f]{64}$/);
  assert.equal(fromObject, fromString);
  const other = pair();
  assert.notEqual(publicKeyFingerprint(other.publicKey), fromObject);
  assert.equal(publicKeyFingerprint(keys.publicKey), fromObject);
});

test('publicKeyFingerprint rejects non-Ed25519 and non-canonical key material', () => {
  const ed = pair();
  const rsaPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rawSeedB64u = ed.publicKey.export({ format: 'jwk' }).x;
  assert.throws(() => publicKeyFingerprint(ed.privateKey), /public key/);
  assert.throws(() => publicKeyFingerprint(rsaPair.publicKey), /Ed25519/);
  assert.throws(() => publicKeyFingerprint(spkiB64u(rsaPair.publicKey)), /Ed25519/);
  assert.throws(() => publicKeyFingerprint(rawSeedB64u), /SPKI DER bytes/);
  assert.throws(() => publicKeyFingerprint(spkiB64u(ed.publicKey) + '='), /canonical unpadded base64url/);
  assert.throws(() => publicKeyFingerprint(spkiB64u(ed.publicKey) + '!'), /canonical unpadded base64url/);
  assert.throws(() => publicKeyFingerprint(''), /canonical unpadded base64url/);
  assert.throws(() => publicKeyFingerprint(42), /Trust pin/);
  assert.throws(() => publicKeyFingerprint(null), /Trust pin/);
});

test('parseSignedGrant rejects a signature made by a different key (key mismatch)', () => {
  const signer = pair();
  const verifier = pair();
  const bytes = signedEnvelopeBytes(validPayload(), signer.privateKey);
  assert.throws(() => parseSignedGrant(bytes, { publicKey: verifier.publicKey, now: ISSUED_AT }),
    /Signature verification failed/);
});

test('parseSignedGrant rejects a tampered payload', () => {
  const keys = pair();
  const bytes = signedEnvelopeBytes(validPayload(), keys.privateKey);
  const text = bytes.toString('utf8');
  const tampered = Buffer.from(text.replace('synthetic-crew-project', 'synthetic-crew-projecX'), 'utf8');
  assert.throws(() => parseSignedGrant(tampered, { publicKey: keys.publicKey, now: ISSUED_AT }));
});

test('parseSignedGrant rejects non-canonical envelope encodings', () => {
  const keys = pair();
  const good = signedEnvelopeBytes(validPayload(), keys.privateKey);
  const text = good.toString('utf8');
  const opts = { publicKey: keys.publicKey, now: ISSUED_AT };
  assert.throws(() => parseSignedGrant(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), good]), opts), /canonical/);
  assert.throws(() => parseSignedGrant(Buffer.from(text + '\n', 'utf8'), opts), /canonical/);
  assert.throws(() => parseSignedGrant(Buffer.from(' ' + text, 'utf8'), opts), /canonical/);
  assert.throws(() => parseSignedGrant(Buffer.from(text.replace(/":/g, '": '), 'utf8'), opts), /canonical/);
  assert.throws(() => parseSignedGrant(Buffer.from(`{"signature":${text.slice(text.indexOf('"signature"'))}`, 'utf8'), opts));
  assert.throws(() => parseSignedGrant(Buffer.from(text.slice(0, -1) + ',"extra":1}', 'utf8'), opts));
  assert.throws(() => parseSignedGrant(Buffer.from(text.slice(0, -1) + `,"signature":"${'A'.repeat(86)}"}`, 'utf8'), opts),
    /canonical/);
  const payloadDup = text.replace('"version":1,', '"version":1,"version":1,');
  assert.throws(() => parseSignedGrant(Buffer.from(payloadDup, 'utf8'), opts), /canonical/);
  assert.throws(() => parseSignedGrant(Buffer.from('[]', 'utf8'), opts), /envelope/);
  assert.throws(() => parseSignedGrant(Buffer.from('"grant"', 'utf8'), opts), /envelope/);
});

test('parseSignedGrant rejects malformed signatures', () => {
  const keys = pair();
  const payloadJson = canonicalGrantPayload(validPayload()).toString('utf8');
  const signature = cryptoSign(null, Buffer.from(payloadJson, 'utf8'), keys.privateKey);
  const envelope = (sigText) => Buffer.from(
    JSON.stringify({ payload: JSON.parse(payloadJson), signature: sigText }), 'utf8');
  assert.throws(() => parseSignedGrant(envelope(signature.toString('base64url') + '='), { publicKey: keys.publicKey, now: ISSUED_AT }),
    /unpadded|64 bytes/);
  assert.throws(() => parseSignedGrant(envelope(signature.toString('base64')), { publicKey: keys.publicKey, now: ISSUED_AT }));
  assert.throws(() => parseSignedGrant(envelope(signature.subarray(0, 32).toString('base64url')), { publicKey: keys.publicKey, now: ISSUED_AT }),
    /64 bytes/);
  assert.throws(() => parseSignedGrant(envelope(signature.subarray(0, 63).toString('base64url')), { publicKey: keys.publicKey, now: ISSUED_AT }));
  assert.throws(() => parseSignedGrant(envelope(1), { publicKey: keys.publicKey, now: ISSUED_AT }));
});

test('parseSignedGrant enforces the active time window and fails closed', () => {
  const keys = pair();
  const bytes = signedEnvelopeBytes(validPayload(), keys.privateKey);
  const opts = { publicKey: keys.publicKey };
  assert.throws(() => parseSignedGrant(bytes), /current time/);
  assert.throws(() => parseSignedGrant(bytes, {}), /now must be a safe integer/);
  assert.throws(() => parseSignedGrant(bytes, { publicKey: keys.publicKey }), /now must be a safe integer/);
  assert.throws(() => parseSignedGrant(bytes, { publicKey: keys.publicKey, now: 'now' }), /now must be a safe integer/);
  assert.throws(() => parseSignedGrant(bytes, { publicKey: keys.publicKey, now: ISSUED_AT + 0.5 }), /now must be a safe integer/);
  assert.throws(() => parseSignedGrant(bytes, { publicKey: keys.publicKey, now: -1 }), /now must be a safe integer/);
  assert.throws(() => parseSignedGrant(bytes, { now: ISSUED_AT }), /Trust pin/);
  assert.throws(() => parseSignedGrant(bytes, { publicKey: keys.privateKey, now: ISSUED_AT }), /public key/);
  assert.throws(() => parseSignedGrant(bytes, { ...opts, now: ISSUED_AT - 1 }), /not active/);
  assert.doesNotThrow(() => parseSignedGrant(bytes, { ...opts, now: ISSUED_AT }));
  assert.doesNotThrow(() => parseSignedGrant(bytes, { ...opts, now: ISSUED_AT + 3_600_000 - 1 }));
  assert.throws(() => parseSignedGrant(bytes, { ...opts, now: ISSUED_AT + 3_600_000 }), /not active/);
  assert.throws(() => parseSignedGrant(bytes, { ...opts, now: ISSUED_AT + 3_600_001 }), /not active/);
});

test('parseSignedGrant accepts a grant signed for exactly 24 hours', () => {
  const keys = pair();
  const payload = validPayload();
  payload.expiresAt = payload.issuedAt + 86_400_000;
  const bytes = signedEnvelopeBytes(payload, keys.privateKey);
  assert.doesNotThrow(() => parseSignedGrant(bytes, { publicKey: keys.publicKey, now: payload.issuedAt }));
  assert.throws(() => parseSignedGrant(bytes, { publicKey: keys.publicKey, now: payload.expiresAt }), /not active/);
});

test('parseSignedGrant bounds and validates the byte input', () => {
  const keys = pair();
  const opts = { publicKey: keys.publicKey, now: ISSUED_AT };
  assert.throws(() => parseSignedGrant(Buffer.alloc(0), opts), /empty/);
  assert.throws(() => parseSignedGrant(Buffer.alloc(MAX_GRANT_BYTES + 1, 0x20), opts), /MAX_GRANT_BYTES/);
  assert.throws(() => parseSignedGrant('{"payload":1}', opts), /Buffer or Uint8Array/);
  assert.throws(() => parseSignedGrant(Buffer.from([0xff, 0xfe]), opts), /UTF-8/);
  assert.throws(() => parseSignedGrant(Buffer.from('{"payload":', 'utf8'), opts), /JSON/);
});

test('parse fields carry exact UTF-8 path and mailbox content', () => {
  const keys = pair();
  const payload = validPayload();
  payload.directory = 'C:\\crew\\секрет\\run-①';
  payload.projectID = 'synthétique-προϊόν';
  const bytes = signedEnvelopeBytes(payload, keys.privateKey);
  const parsed = parseSignedGrant(bytes, { publicKey: keys.publicKey, now: ISSUED_AT });
  assert.equal(parsed.directory, 'C:\\crew\\секрет\\run-①');
  assert.equal(parsed.projectID, 'synthétique-προϊόν');
  const canonical = canonicalGrantPayload(payload).toString('utf8');
  assert.ok(canonical.includes('секрет'));
  assert.ok(Buffer.byteLength(canonical) > canonical.length);
});

test('native absolute directory forms parse; case handling is not the parser lane', () => {
  const keys = pair();
  for (const directory of ['C:\\crew\\runs', 'C:/crew/runs', '\\\\fileserver\\crew\\runs',
    '/var/lib/crew/runs', 'C:\\CrEw\\RuNs']) {
    const payload = validPayload();
    payload.directory = directory;
    const bytes = signedEnvelopeBytes(payload, keys.privateKey);
    const parsed = parseSignedGrant(bytes, { publicKey: keys.publicKey, now: ISSUED_AT });
    assert.equal(parsed.directory, directory);
  }
});

test('mailbox identity stays exact decimal text through the round trip', () => {
  const keys = pair();
  const payload = validPayload();
  payload.mailboxIdentity = { dev: '0', ino: '9007199254740993' };
  const bytes = signedEnvelopeBytes(payload, keys.privateKey);
  const parsed = parseSignedGrant(bytes, { publicKey: keys.publicKey, now: ISSUED_AT });
  assert.equal(parsed.mailboxIdentity.ino, '9007199254740993');
  assert.ok(typeof parsed.mailboxIdentity.ino === 'string');
  for (const ambiguous of [{ dev: '00', ino: '1' }, { dev: '0', ino: '0' }, { dev: '0', ino: '18446744073709551616' }]) {
    assert.throws(() => canonicalGrantPayload({ ...payload, mailboxIdentity: ambiguous }), /decimal/);
  }
});

test('non-enumerable input and accessors are not own data fields in the signing contract', () => {
  const hidden = Object.defineProperty(validPayload(), 'untrusted', { value: 1 });
  const getter = Object.defineProperty(validPayload(), 'manager', { get: () => assert.fail('do not invoke getters') });
  assert.throws(() => canonicalGrantPayload(hidden), /exactly/);
  assert.throws(() => canonicalGrantPayload(getter), /exactly/);
});

// Synthetic contract tests for the Session Crew graph decision receipt
// verification seam (checkpoint 8b, source-only and unwired). No live
// OpenCode database, plugin, host, session, mailbox, file, API, evidence,
// config or credential access, and no real operator keys: every Ed25519 key
// pair is generated independently in memory as a test fixture only.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign as signBytes } from 'node:crypto';
import test from 'node:test';
import * as decisionReceipt from '../../src/messaging/playbooks/decision-receipt.js';

const { verifyDecisionReceipt, DECISION_PURPOSE, MAX_DECISION_RECEIPT_BYTES } = decisionReceipt;

const NOW = 1_800_000_000_000;
const DAY_MS = 86_400_000;

function newRunID() {
  return `pbgraph_${randomUUID()}`;
}

function newDigest(seed) {
  return Array.from({ length: 64 }, (_, index) =>
    '0123456789abcdef'[(seed.charCodeAt(index % seed.length) + index) % 16]).join('');
}

function basePayload(overrides = {}) {
  return {
    version: 1,
    purpose: DECISION_PURPOSE,
    decisionID: randomUUID(),
    runID: newRunID(),
    packageSha256: newDigest('package-seed'),
    mailboxIdentity: { dev: '2049', ino: '17605477609832341002' },
    candidateSha256: newDigest('candidate-seed'),
    decision: 'accept',
    decidedAt: NOW - 3_600_000,
    ...overrides,
  };
}

function canonicalEnvelope(payload, signature) {
  return Buffer.from(JSON.stringify({ payload, signature }), 'utf8');
}

function signPayload(payload, privateKey) {
  const payloadBytes = Buffer.from(JSON.stringify(payload), 'utf8');
  return signBytes(null, payloadBytes, privateKey).toString('base64url');
}

function makeReceipt(payload, privateKey) {
  return canonicalEnvelope(payload, signPayload(payload, privateKey));
}

function baseExpected(payload) {
  return {
    runID: payload.runID,
    packageSha256: payload.packageSha256,
    mailboxIdentity: { ...payload.mailboxIdentity },
    candidateSha256: payload.candidateSha256,
  };
}

function verify(bytes, key, expected, now = NOW) {
  return verifyDecisionReceipt(bytes, { publicKey: key, expected, now });
}

test('the seam exports only the verify entry point and its two contract constants', () => {
  assert.deepEqual(Object.keys(decisionReceipt).sort(),
    ['DECISION_PURPOSE', 'MAX_DECISION_RECEIPT_BYTES', 'verifyDecisionReceipt']);
  assert.equal(DECISION_PURPOSE, 'session-crew/graph-decision-v1');
  assert.ok(Number.isInteger(MAX_DECISION_RECEIPT_BYTES) && MAX_DECISION_RECEIPT_BYTES > 0);
});

test('an authentic accept receipt authorizes exactly the pinned outputs', () => {
  const pinned = generateKeyPairSync('ed25519');
  const payload = basePayload();
  const receipt = verify(makeReceipt(payload, pinned.privateKey), pinned.publicKey, baseExpected(payload));
  assert.equal(receipt.decision, 'accept');
  assert.deepEqual(receipt, payload);
  assert.ok(Object.isFrozen(receipt));
  assert.ok(Object.isFrozen(receipt.mailboxIdentity));
});

test('the pinned key may be supplied as a canonical base64url SPKI string', () => {
  const pinned = generateKeyPairSync('ed25519');
  const payload = basePayload();
  const spki = pinned.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  const receipt = verify(makeReceipt(payload, pinned.privateKey), spki, baseExpected(payload));
  assert.equal(receipt.decisionID, payload.decisionID);
  assert.throws(() => verify(makeReceipt(payload, pinned.privateKey), spki + '=', baseExpected(payload)), /base64url|public key/);
});

test('a declined receipt verifies but stays a distinct declined decision', () => {
  const pinned = generateKeyPairSync('ed25519');
  const payload = basePayload({ decision: 'decline' });
  const receipt = verify(makeReceipt(payload, pinned.privateKey), pinned.publicKey, baseExpected(payload));
  assert.equal(receipt.decision, 'decline');
  assert.notEqual(receipt.decision, 'accept');
});

test('an old authentic decision stays valid: there is no read-time expiry', () => {
  const pinned = generateKeyPairSync('ed25519');
  const payload = basePayload({ decidedAt: NOW - 400 * DAY_MS });
  assert.equal(verify(makeReceipt(payload, pinned.privateKey), pinned.publicKey, baseExpected(payload)).decision, 'accept');
  const ancient = basePayload({ decidedAt: 0 });
  assert.equal(verify(makeReceipt(ancient, pinned.privateKey), pinned.publicKey, baseExpected(ancient)).decision, 'accept');
});

test('a decision dated in the future of the supplied clock is rejected', () => {
  const pinned = generateKeyPairSync('ed25519');
  const payload = basePayload({ decidedAt: NOW + 1 });
  assert.throws(() => verify(makeReceipt(payload, pinned.privateKey), pinned.publicKey, baseExpected(payload)), /future/);
});

test('a negative or non-integer decision date is rejected', () => {
  const pinned = generateKeyPairSync('ed25519');
  const negative = basePayload({ decidedAt: -1 });
  assert.throws(() => verify(makeReceipt(negative, pinned.privateKey), pinned.publicKey, baseExpected(negative)), /safe integer/);
  const asString = basePayload({ decidedAt: `${NOW - 1000}` });
  assert.throws(() => verify(makeReceipt(asString, pinned.privateKey), pinned.publicKey, baseExpected(asString)), /safe integer/);
});

test('tampered payload or signature bytes fail verification', () => {
  const pinned = generateKeyPairSync('ed25519');
  const payload = basePayload();
  const authentic = makeReceipt(payload, pinned.privateKey);
  // Same-length mutation inside packageSha256: still canonical JSON, so only
  // the signature check can catch it.
  const tamperedPackage = Buffer.from(authentic);
  const at = tamperedPackage.indexOf(payload.packageSha256.slice(1), tamperedPackage.indexOf('"packageSha256"'));
  tamperedPackage[at] = tamperedPackage[at] === 0x30 ? 0x31 : 0x30;
  assert.throws(() => verify(tamperedPackage, pinned.publicKey, baseExpected(payload)), /verification failed/);
  // Same-length mutation inside the decisionID, again caught only by the signature.
  const tamperedID = Buffer.from(authentic);
  const idAt = tamperedID.indexOf(payload.decisionID.slice(1), tamperedID.indexOf('"decisionID"'));
  tamperedID[idAt] = tamperedID[idAt] === 0x61 ? 0x62 : 0x61;
  assert.throws(() => verify(tamperedID, pinned.publicKey, baseExpected(payload)), /verification failed/);
  // Mutate decoded bytes, then re-encode. Changing the last encoded character
  // could merely disturb unused bits and fail the encoding gate instead.
  const signature = Buffer.from(JSON.parse(authentic.toString('utf8')).signature, 'base64url');
  signature[0] ^= 1;
  const tamperedSignature = canonicalEnvelope(payload, signature.toString('base64url'));
  assert.throws(() => verify(tamperedSignature, pinned.publicKey, baseExpected(payload)), /verification failed/);
  // A signature made over a non-canonical encoding of the same payload.
  const spaced = Buffer.from(`{ "payload": ${JSON.stringify(payload)}, "signature": "${signPayload(payload, pinned.privateKey)}" }`, 'utf8');
  assert.throws(() => verify(spaced, pinned.publicKey, baseExpected(payload)), /canonical/);
});

test('a key other than the pinned key cannot produce an acceptable receipt', () => {
  const pinned = generateKeyPairSync('ed25519');
  const attacker = generateKeyPairSync('ed25519');
  const payload = basePayload();
  // Signed by the attacker, verified against the pinned key.
  assert.throws(() => verify(makeReceipt(payload, attacker.privateKey), pinned.publicKey, baseExpected(payload)), /verification failed/);
  // Signed by the pinned key, but verified against the attacker's key.
  assert.throws(() => verify(makeReceipt(payload, pinned.privateKey), attacker.publicKey, baseExpected(payload)), /verification failed/);
});

test('the pinned key itself is strictly validated', () => {
  const pinned = generateKeyPairSync('ed25519');
  const payload = basePayload();
  const bytes = makeReceipt(payload, pinned.privateKey);
  const expected = baseExpected(payload);
  assert.throws(() => verify(bytes, pinned.privateKey, expected), /public key/);
  const otherCurve = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  assert.throws(() => verify(bytes, otherCurve.publicKey, expected), /Ed25519/);
  assert.throws(() => verify(bytes, 'not-a-key', expected), /base64url/);
  assert.throws(() => verify(bytes, 42, expected), /KeyObject/);
  const der = pinned.publicKey.export({ format: 'der', type: 'spki' });
  assert.throws(() => verify(bytes, der.subarray(1).toString('base64url'), expected), /SPKI DER bytes/);
});

test('an existing supervision grant cannot be replayed as a decision receipt', () => {
  const pinned = generateKeyPairSync('ed25519');
  // Synthetic stand-in for the sibling fixed-review grant payload, signed by
  // the same operator key: the receipt contract rejects the field set and
  // purpose before any signature or expectation is even considered.
  const grant = {
    version: 1,
    purpose: 'session-crew/fixed-review-v1',
    grantID: randomUUID(),
    packageSha256: newDigest('grant-package'),
    mailboxIdentity: { dev: '2049', ino: '17605477609832341002' },
    epoch: randomUUID(),
    runID: 'run_fixed_review',
    manager: 'ses_pb_grant_manager',
    projectID: 'synthetic-project',
    directory: 'C:\\synthetic\\mailbox',
    authorDigest: newDigest('author'),
    issuedAt: NOW - 60_000,
    expiresAt: NOW + 3_600_000,
  };
  const bytes = makeReceipt(grant, pinned.privateKey);
  assert.throws(() => verify(bytes, pinned.publicKey, baseExpected(basePayload())), /contract fields/);
  const wrongPurpose = basePayload({ purpose: 'session-crew/fixed-review-v1' });
  assert.throws(() => verify(makeReceipt(wrongPurpose, pinned.privateKey), pinned.publicKey, baseExpected(wrongPurpose)), /purpose/);
});

test('every pinned expectation must match exactly', () => {
  const pinned = generateKeyPairSync('ed25519');
  const payload = basePayload();
  const bytes = makeReceipt(payload, pinned.privateKey);
  const expected = baseExpected(payload);
  assert.throws(() => verify(bytes, pinned.publicKey, { ...expected, runID: newRunID() }), /runID/);
  assert.throws(() => verify(bytes, pinned.publicKey, { ...expected, packageSha256: newDigest('other-package') }), /package/);
  assert.throws(() => verify(bytes, pinned.publicKey, { ...expected, candidateSha256: newDigest('other-candidate') }), /candidate/);
  assert.throws(() => verify(bytes, pinned.publicKey, { ...expected, mailboxIdentity: { dev: '2050', ino: expected.mailboxIdentity.ino } }), /mailbox/);
  assert.throws(() => verify(bytes, pinned.publicKey, { ...expected, mailboxIdentity: { dev: expected.mailboxIdentity.dev, ino: '17605477609832341003' } }), /mailbox/);
});

test('a syntactically plausible non-v4 graph ID is refused even if signed by the pinned key', () => {
  const pinned = generateKeyPairSync('ed25519');
  const payload = basePayload({ runID:'pbgraph_00000000-0000-1000-8000-000000000001' });
  assert.throws(() => verify(makeReceipt(payload,pinned.privateKey),pinned.publicKey,baseExpected(payload)), /uuid v4/);
});

test('verification refuses callbacks from option and expectation shapes before consulting a trust pin', () => {
  const pinned = generateKeyPairSync('ed25519');
  const payload = basePayload(), bytes = makeReceipt(payload,pinned.privateKey);
  const ordinary = {publicKey:pinned.publicKey,expected:baseExpected(payload),now:NOW};
  let touched = 0;
  const getter = {...ordinary,get publicKey(){ touched++; return pinned.publicKey; }};
  assert.throws(() => verifyDecisionReceipt(bytes,getter), /plain data/);
  const proxied = new Proxy(ordinary.expected,{ getPrototypeOf(){ touched++; return Object.prototype; } });
  assert.throws(() => verifyDecisionReceipt(bytes,{...ordinary,expected:proxied}), /plain record/);
  assert.equal(touched,0);
});

test('receipt bytes cannot be backed by shared mutable memory', () => {
  const pinned = generateKeyPairSync('ed25519');
  const payload = basePayload(), bytes = makeReceipt(payload,pinned.privateKey);
  const shared = new Uint8Array(new SharedArrayBuffer(bytes.length));
  shared.set(bytes);
  assert.throws(() => verify(shared,pinned.publicKey,baseExpected(payload)), /shared/i);
});

test('a malformed expected record from the caller is rejected before verification', () => {
  const pinned = generateKeyPairSync('ed25519');
  const payload = basePayload();
  const bytes = makeReceipt(payload, pinned.privateKey);
  const expected = baseExpected(payload);
  const { runID, packageSha256, mailboxIdentity, candidateSha256 } = expected;
  assert.throws(() => verify(bytes, pinned.publicKey, { runID }), /expected must carry exactly/);
  assert.throws(() => verify(bytes, pinned.publicKey, { ...expected, extra: 1 }), /expected must carry exactly/);
  assert.throws(() => verify(bytes, pinned.publicKey, { ...expected, mailboxIdentity: { dev: 2049, ino: mailboxIdentity.ino } }), /JSON numbers/);
  assert.throws(() => verify(bytes, pinned.publicKey, { ...expected, mailboxIdentity: { dev: '02049', ino: mailboxIdentity.ino } }), /canonical uint64/);
  assert.throws(() => verify(bytes, pinned.publicKey, { ...expected, mailboxIdentity: { dev: mailboxIdentity.dev, ino: '0' } }), /nonzero ino/);
  assert.throws(() => verify(bytes, pinned.publicKey, { ...expected, packageSha256: packageSha256.toUpperCase() }), /hex digest/);
  assert.throws(() => verify(bytes, pinned.publicKey, null), /plain record/);
  assert.throws(() => verifyDecisionReceipt(bytes, { publicKey: pinned.publicKey, expected, now: -1 }), /now must be/);
  assert.throws(() => verifyDecisionReceipt(bytes, { publicKey: pinned.publicKey, expected, now: 'now' }), /now must be/);
});

test('non-canonical encodings are rejected: order, whitespace, duplicates, extras, BOM, UTF-8', () => {
  const pinned = generateKeyPairSync('ed25519');
  const payload = basePayload();
  const signature = signPayload(payload, pinned.privateKey);
  const expected = baseExpected(payload);
  const publicKey = pinned.publicKey;
  // Reordered envelope keys.
  assert.throws(() => verify(Buffer.from(JSON.stringify({ signature, payload }), 'utf8'), publicKey, expected), /canonical/);
  // Reordered payload fields.
  const reordered = { decision: payload.decision, decidedAt: payload.decidedAt, version: 1, purpose: DECISION_PURPOSE,
    decisionID: payload.decisionID, runID: payload.runID, packageSha256: payload.packageSha256,
    mailboxIdentity: payload.mailboxIdentity, candidateSha256: payload.candidateSha256 };
  assert.throws(() => verify(canonicalEnvelope(reordered, signPayload(reordered, pinned.privateKey)), publicKey, expected), /canonical/);
  // Whitespace inside otherwise valid JSON.
  assert.throws(() => verify(Buffer.from(`{ "payload" : ${JSON.stringify(payload)} , "signature" : "${signature}" }`, 'utf8'), publicKey, expected), /canonical/);
  // Duplicate payload key: JSON.parse keeps the last, so the canonical round-trip fails.
  const duplicate = `{"payload":${JSON.stringify({ ...payload, decision: 'decline' })},"payload":${JSON.stringify(payload)},"signature":"${signature}"}`;
  assert.throws(() => verify(Buffer.from(duplicate, 'utf8'), publicKey, expected), /canonical/);
  // Extra payload field.
  const extra = basePayload({ note: 'hidden' });
  assert.throws(() => verify(canonicalEnvelope(extra, signPayload(extra, pinned.privateKey)), publicKey, expected), /contract fields/);
  // Extra envelope field.
  const extraEnvelope = Buffer.from(JSON.stringify({ payload, signature, alg: 'EdDSA' }), 'utf8');
  assert.throws(() => verify(extraEnvelope, publicKey, expected), /exactly payload and signature/);
  // A UTF-8 byte order mark.
  const bom = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), canonicalEnvelope(payload, signature)]);
  assert.throws(() => verify(bom, publicKey, expected), /byte order mark/);
  // Invalid UTF-8 bytes.
  const broken = Buffer.concat([canonicalEnvelope(payload, signature).subarray(0, 20), Buffer.from([0xFF]), canonicalEnvelope(payload, signature).subarray(21)]);
  assert.throws(() => verify(broken, publicKey, expected), /UTF-8/);
  // Trailing bytes after the canonical envelope.
  assert.throws(() => verify(Buffer.concat([canonicalEnvelope(payload, signature), Buffer.from(' ')]), publicKey, expected), /canonical/);
  // Mailbox identity as JSON numbers instead of decimal strings.
  const numericMailbox = basePayload({ mailboxIdentity: { dev: 2049, ino: 42 } });
  assert.throws(() => verify(makeReceipt(numericMailbox, pinned.privateKey), publicKey, baseExpected(payload)), /JSON numbers/);
});

test('the signature encoding itself is strictly bounded', () => {
  const pinned = generateKeyPairSync('ed25519');
  const payload = basePayload();
  const signature = signPayload(payload, pinned.privateKey);
  const expected = baseExpected(payload);
  const publicKey = pinned.publicKey;
  // Padded base64url.
  assert.throws(() => verify(canonicalEnvelope(payload, signature + '='), publicKey, expected), /unpadded/);
  // 63 bytes instead of 64.
  const shortSig = Buffer.from(signature, 'base64url').subarray(0, 63).toString('base64url');
  assert.throws(() => verify(canonicalEnvelope(payload, shortSig), publicKey, expected), /64 bytes/);
  // 65 bytes instead of 64.
  const longSig = Buffer.concat([Buffer.from(signature, 'base64url'), Buffer.from([0])]).toString('base64url');
  assert.throws(() => verify(canonicalEnvelope(payload, longSig), publicKey, expected), /64 bytes/);
});

test('receipt bytes are strictly size-bounded and must be byte input', () => {
  const pinned = generateKeyPairSync('ed25519');
  const payload = basePayload();
  const expected = baseExpected(payload);
  const authentic = makeReceipt(payload, pinned.privateKey);
  assert.ok(authentic.byteLength <= MAX_DECISION_RECEIPT_BYTES);
  const oversized = Buffer.concat([authentic, Buffer.alloc(MAX_DECISION_RECEIPT_BYTES, 0x20)]);
  assert.throws(() => verify(oversized, pinned.publicKey, expected), new RegExp(`MAX_DECISION_RECEIPT_BYTES \\(${MAX_DECISION_RECEIPT_BYTES}\\)`));
  assert.throws(() => verify(Buffer.alloc(0), pinned.publicKey, expected), /empty/);
  assert.throws(() => verify('not bytes', pinned.publicKey, expected), /Uint8Array/);
  assert.throws(() => verifyDecisionReceipt(authentic, null), /plain data fields for the pinned public key/);
});

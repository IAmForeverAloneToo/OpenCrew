// Offline operator signer for the Session Crew supervisor grant
// (docs/session-crew-supervision-grant.md). A deliberately small standalone
// tool for a separate trusted machine/account that OpenCode cannot reach:
// it reads no OpenCode state, profile or default paths, opens no mailbox or
// database, provisions nothing, and has no network access at all.
//
// The operator key is an explicit unencrypted Ed25519 PKCS#8 PEM file that
// must be protected by that separate machine/account. The tool never
// generates keys, never accepts a password on the command line or from the
// environment, and never uploads key material; encrypted PKCS#8 is refused
// outright rather than prompted for.
//
// Canonicalization, the public trust pin and the envelope boundary rules are
// owned by src/messaging/supervision/grant.js. This tool refuses anything
// that file would not reproduce byte for byte: exact operands only (no
// flags, no command aliases, no default paths), plain single-link bounded
// input files, canonical compact payload bytes, the exact {payload,signature}
// envelope, never an existing output file, and never a grant outside its
// active time window on this machine's clock. On success the only emitted
// values are public: the canonical SPKI base64url pin and its SHA-256
// fingerprint.
import { createPrivateKey, createPublicKey, sign as signBytes } from 'node:crypto';
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MAX_GRANT_BYTES, canonicalGrantPayload, parseSignedGrant, publicKeyFingerprint } from '../src/messaging/supervision/grant.js';

const maxPayloadBytes = MAX_GRANT_BYTES - 128; // the envelope overhead stays within the grant byte bound
const maxKeyBytes = 16384;
const usage = [
  'Usage:',
  '  session-crew-sign-grant.mjs sign <canonical-payload-file> <operator-ed25519-pkcs8-pem-file> <new-grant-file>',
  '  session-crew-sign-grant.mjs public <operator-key-file>',
  'Exact operands only: no flags, no command aliases, no default paths.'
].join('\n');

const fail = message => { throw new Error(message); };
const plain = stat => stat.isFile() && stat.nlink === 1n;
const sameFile = (before, after) => plain(after) && before.dev === after.dev && before.ino === after.ino &&
  before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;

// Plain single-link bounded input only. The given path must already be the
// real path — no symlink or hard-link aliases of the file, no link or
// short-name aliases among its parent directories — and at most bound+1
// bytes are ever read, even if the file grows during the check.
function readPlainBoundedFile(path, bound) {
  if (typeof path !== 'string' || !path.trim()) fail('Provide an explicit input file path.');
  if (path.startsWith('-')) fail('Flags are not accepted; provide plain file paths only.');
  if (realpathSync(path) !== resolve(path)) fail('The input path must be the real path, not a link or name alias.');
  const stats = lstatSync(path, { bigint: true });
  if (!stats.isFile()) fail('The input must be a plain file, not a link or directory.');
  if (!plain(stats)) fail('The input must have exactly one link; aliases are refused.');
  if (stats.size > BigInt(bound)) fail(`The input exceeds the ${bound}-byte bound.`);
  const handle = openSync(path, 'r');
  try {
    if (!sameFile(stats, fstatSync(handle, { bigint: true }))) fail('The input file changed before reading; nothing was signed.');
    const buffer = Buffer.alloc(bound + 1);
    let total = 0;
    for (;;) {
      const read = readSync(handle, buffer, total, bound + 1 - total, total);
      if (read === 0) break;
      total += read;
    }
    if (total > bound) fail(`The input exceeds the ${bound}-byte bound.`);
    if (BigInt(total) !== stats.size || !sameFile(stats, fstatSync(handle, { bigint: true })) ||
      !sameFile(stats, lstatSync(path, { bigint: true }))) fail('The input file changed while reading; nothing was accepted.');
    return buffer.subarray(0, total);
  } finally {
    closeSync(handle);
  }
}

// Exactly one PEM block and nothing else; encrypted key material is refused,
// never decrypted. latin1 keeps header bytes visible without UTF-8 repair.
function singlePem(buffer, header, footer) {
  const text = buffer.toString('latin1');
  if (/ENCRYPTED PRIVATE KEY|Proc-Type:/.test(text)) fail('Encrypted keys are refused; this tool reads no passwords.');
  if (text.indexOf(header) !== 0 || text.lastIndexOf(footer) === -1) {
    fail('The key file must contain exactly one PEM block.');
  }
  if (text.indexOf(header) !== text.lastIndexOf(header) || text.indexOf(footer) !== text.lastIndexOf(footer) ||
      text.slice(text.lastIndexOf(footer) + footer.length).trim() !== '') {
    fail('The key file must contain exactly one PEM block and no other content.');
  }
  return text;
}

function ed25519PrivateOperatorKey(buffer) {
  const pem = singlePem(buffer, '-----BEGIN PRIVATE KEY-----', '-----END PRIVATE KEY-----');
  let key;
  try { key = createPrivateKey(pem); } catch { fail('The key file is not a readable unencrypted PKCS#8 key.'); }
  if (key.asymmetricKeyType !== 'ed25519') fail('The operator key must be an Ed25519 key.');
  return key;
}

// For the public pin, either the operator's private PKCS#8 file or an SPKI
// public key file is acceptable; both yield the same canonical SPKI pin.
function ed25519OperatorKey(buffer) {
  const text = buffer.toString('latin1');
  if (text.startsWith('-----BEGIN PRIVATE KEY-----')) return createPublicKey(ed25519PrivateOperatorKey(buffer));
  if (text.startsWith('-----BEGIN PUBLIC KEY-----')) {
    const pem = singlePem(buffer, '-----BEGIN PUBLIC KEY-----', '-----END PUBLIC KEY-----');
    let key;
    try { key = createPublicKey(pem); } catch { fail('The key file is not a readable public key.'); }
    if (key.asymmetricKeyType !== 'ed25519') fail('The operator key must be an Ed25519 key.');
    return key;
  }
  fail('The operator key must be an unencrypted Ed25519 PKCS#8 (or SPKI public) PEM file.');
}

// The payload file must already be the exact canonical compact UTF-8 JSON
// bytes of the normalized payload. Anything else — reordered fields,
// whitespace, a trailing newline, extra or duplicate properties, hidden
// fields, or values the grant contract rejects — is refused, not repaired.
function canonicalPayload(buffer) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch { fail('The payload file is not valid UTF-8.'); }
  let parsed;
  try { parsed = JSON.parse(text); } catch { fail('The payload file is not valid JSON.'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('The payload must be a JSON object.');
  const canonical = canonicalGrantPayload(parsed);
  if (Buffer.compare(canonical, buffer) !== 0) fail('The payload file is not the exact canonical compact JSON form.');
  return { normalized: JSON.parse(canonical.toString('utf8')), canonical };
}

// Both values are public: the canonical SPKI base64url the installer pins,
// and its SHA-256 fingerprint. Fingerprinting the emitted string itself
// proves it round-trips through the verifier's trust-pin parser.
function publicPin(publicKey) {
  const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  return [spki, publicKeyFingerprint(spki)];
}

function signGrant(payloadPath, keyPath, outputPath) {
  const { normalized, canonical } = canonicalPayload(readPlainBoundedFile(payloadPath, maxPayloadBytes));
  const privateKey = ed25519PrivateOperatorKey(readPlainBoundedFile(keyPath, maxKeyBytes));
  const publicKey = createPublicKey(privateKey);
  const signature = signBytes(null, canonical, privateKey).toString('base64url');
  const envelope = Buffer.from(JSON.stringify({ payload: normalized, signature }), 'utf8');
  // Write only an envelope the shared verifier fully accepts right now:
  // canonical bytes, a valid signature, and an active time window on this
  // machine's clock. An expired or not-yet-active grant is never written.
  const verified = parseSignedGrant(envelope, { publicKey, now: Date.now() });
  if (Buffer.compare(canonicalGrantPayload(verified), canonical) !== 0) {
    fail('The built envelope did not round-trip to the canonical payload.');
  }
  if (typeof outputPath !== 'string' || !outputPath.trim()) fail('Provide an explicit new grant file.');
  const parent = dirname(resolve(outputPath));
  if (realpathSync(parent) !== parent) fail('The output parent must be the real directory, not a link or name alias.');
  if (existsSync(outputPath)) fail('Refusing to overwrite an existing grant file.');
  try {
    writeFileSync(outputPath, envelope, { flag: 'wx', flush: true });
  } catch (error) {
    if (error?.code === 'EEXIST') fail('Refusing to overwrite an existing grant file.');
    throw error;
  }
  // A truncated or otherwise mismatched write is never reported as success.
  if (!readPlainBoundedFile(outputPath, MAX_GRANT_BYTES).equals(envelope)) {
    fail('The written grant file does not match the signed envelope.');
  }
  return publicPin(publicKey);
}

// On success the only thing either command may emit is the public trust pin
// above. Refusals print one reason line to stderr; never key material or
// payload bytes.
export function main(argv) {
  if (!Array.isArray(argv) || argv.length === 0 || argv.some(argument => typeof argument === 'string' && argument.startsWith('-'))) {
    console.error(usage);
    return 2;
  }
  const [command, ...operands] = argv;
  try {
    if (command === 'sign' && operands.length === 3) {
      for (const value of signGrant(operands[0], operands[1], operands[2])) console.log(value);
      return 0;
    }
    if (command === 'public' && operands.length === 1) {
      for (const value of publicPin(ed25519OperatorKey(readPlainBoundedFile(operands[0], maxKeyBytes)))) console.log(value);
      return 0;
    }
  } catch (error) {
    console.error(String(error?.message ?? error));
    return 1;
  }
  console.error(usage);
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}

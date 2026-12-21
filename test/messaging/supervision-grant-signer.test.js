import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, verify as verifyBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { canonicalGrantPayload, parseSignedGrant, publicKeyFingerprint } from '../../src/messaging/supervision/grant.js';

const script = fileURLToPath(new URL('../../scripts/opencrew-sign-grant.mjs', import.meta.url));

function stage(t) {
  const base = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : join(tmpdir(), 'opencode');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(join(base, 'supervision-grant-signer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  return dir;
}

// Synthetic runtime-generated keys only. These are not real operator keys;
// the private PKCS#8 exists only inside this test's own directory and is
// removed with it.
const operatorKeyPair = () => generateKeyPairSync('ed25519');
const spkiOf = pair => pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');

function makePayload(directory, overrides = {}) {
  const issuedAt = Date.now() - 60_000;
  return {
    version: 1,
    purpose: 'opencrew/fixed-review-v1',
    grantID: randomUUID(),
    packageSha256: '1f'.repeat(32),
    mailboxIdentity: { dev: '2049', ino: '12345678901234567' },
    epoch: randomUUID(),
    runID: 'run_fixed-review',
    manager: 'ses_operator_bound',
    projectID: 'synthetic',
    directory,
    authorDigest: '2e'.repeat(32),
    issuedAt,
    expiresAt: issuedAt + 3_600_000,
    ...overrides
  };
}

function writePayload(dir, payload) {
  const file = join(dir, 'payload.json');
  fs.writeFileSync(file, JSON.stringify(payload));
  return file;
}

function writePrivateKey(dir, pair) {
  const file = join(dir, 'operator-pkcs8.pem');
  fs.writeFileSync(file, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  return file;
}

function run(args) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  assert.equal(result.error, undefined, 'The signer process must start.');
  return result;
}

test('sign writes the exact canonical envelope and emits only the public SPKI pin and fingerprint', t => {
  const dir = stage(t);
  const pair = operatorKeyPair();
  const payload = makePayload(dir);
  const grantFile = join(dir, 'grant.json');
  const result = run(['sign', writePayload(dir, payload), writePrivateKey(dir, pair), grantFile]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const lines = result.stdout.split('\n').filter(Boolean);
  assert.equal(lines.length, 2);
  assert.equal(lines[0], spkiOf(pair));
  assert.equal(lines[1], publicKeyFingerprint(pair.publicKey));
  const envelope = fs.readFileSync(grantFile, 'utf8');
  assert(!envelope.endsWith('\n') && !envelope.includes('\n'));
  assert.equal(JSON.stringify(JSON.parse(envelope)), envelope);
  assert.deepEqual(Object.keys(JSON.parse(envelope)), ['payload', 'signature']);
  const verified = parseSignedGrant(fs.readFileSync(grantFile), { publicKey: pair.publicKey, now: Date.now() });
  const canonical = canonicalGrantPayload(payload);
  assert.equal(JSON.stringify(verified), canonical.toString('utf8'));
  const { signature } = JSON.parse(envelope);
  assert(verifyBytes(null, canonical, pair.publicKey, Buffer.from(signature, 'base64url')));
});

test('sign refuses a grant that is expired or not yet active at signing time', t => {
  const dir = stage(t);
  const pair = operatorKeyPair();
  const keyFile = writePrivateKey(dir, pair);
  const expiredFile = writePayload(dir, makePayload(dir, {
    issuedAt: Date.now() - 7_200_000, expiresAt: Date.now() - 3_600_000
  }));
  let grantFile = join(dir, 'grant-expired.json');
  let result = run(['sign', expiredFile, keyFile, grantFile]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /active/i);
  assert(!fs.existsSync(grantFile));
  const futureFile = writePayload(dir, makePayload(dir, {
    issuedAt: Date.now() + 3_600_000, expiresAt: Date.now() + 7_200_000
  }));
  grantFile = join(dir, 'grant-future.json');
  result = run(['sign', futureFile, keyFile, grantFile]);
  assert.notEqual(result.status, 0);
  assert(!fs.existsSync(grantFile));
});

test('sign never overwrites an existing output file', t => {
  const dir = stage(t);
  const pair = operatorKeyPair();
  const grantFile = join(dir, 'grant.json');
  fs.writeFileSync(grantFile, 'sentinel');
  const result = run(['sign', writePayload(dir, makePayload(dir)), writePrivateKey(dir, pair), grantFile]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /overwrite/);
  assert.equal(fs.readFileSync(grantFile, 'utf8'), 'sentinel');
});

test('the CLI refuses flags, command aliases and inexact operands', t => {
  const dir = stage(t);
  const grantFile = join(dir, 'grant.json');
  const cases = [
    [], ['--help'], ['-h'], ['sign'], ['sign', 'a', 'b'], ['sign', 'a', 'b', 'c', 'd'],
    ['sign', '-p', 'a', 'b', 'c'], ['public'], ['public', 'a', 'b'], ['sig', 'a', 'b', 'c'],
    ['SIGN', 'a', 'b', 'c'], ['pub', 'a']
  ];
  for (const args of cases) {
    const result = run(args);
    assert.notEqual(result.status, 0, JSON.stringify(args));
    assert.equal(result.stdout.trim(), '');
  }
  assert(!fs.existsSync(grantFile));
});

test('noncanonical or truncated payload files are refused, not repaired', t => {
  const dir = stage(t);
  const pair = operatorKeyPair();
  const keyFile = writePrivateKey(dir, pair);
  const payload = makePayload(dir);
  const reordered = {};
  for (const key of Object.keys(payload).reverse()) reordered[key] = payload[key];
  const canonical = JSON.stringify(payload);
  const variants = [
    '\uFEFF' + canonical,
    canonical + '\n',
    JSON.stringify(payload, null, 2),
    JSON.stringify({ ...payload, extra: 1 }),
    JSON.stringify(reordered),
    canonical.replace('"version":1,', '"version":1,"version":1,'),
    JSON.stringify({ ...payload, version: 2 }),
    JSON.stringify({ ...payload, expiresAt: payload.issuedAt + 25 * 3_600_000 }),
    canonical.slice(0, canonical.length - 20)
  ];
  variants.forEach((text, index) => {
    const payloadFile = join(dir, `payload-${index}.json`);
    fs.writeFileSync(payloadFile, text);
    const grantFile = join(dir, `grant-${index}.json`);
    const result = run(['sign', payloadFile, keyFile, grantFile]);
    assert.notEqual(result.status, 0, text.slice(0, 40));
    assert(!fs.existsSync(grantFile));
    assert(!result.stderr.includes(payload.grantID));
    assert(!result.stderr.includes(payload.directory));
  });
});

test('non-Ed25519 and encrypted operator keys are refused without leaking key bytes', t => {
  const dir = stage(t);
  const pair = operatorKeyPair();
  const payloadFile = writePayload(dir, makePayload(dir));
  const grantFile = join(dir, 'grant.json');
  const rsaFile = join(dir, 'rsa-pkcs8.pem');
  fs.writeFileSync(rsaFile, generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' }));
  let result = run(['sign', payloadFile, rsaFile, grantFile]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Ed25519/);
  const encryptedFile = join(dir, 'encrypted-pkcs8.pem');
  fs.writeFileSync(encryptedFile, pair.privateKey.export({
    type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'synthetic-test-only'
  }));
  result = run(['sign', payloadFile, encryptedFile, grantFile]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ncrypted/);
  for (const output of [result.stdout, result.stderr]) {
    assert(!output.includes('BEGIN'));
    assert(!output.includes('PRIVATE KEY'));
  }
  assert(!fs.existsSync(grantFile));
});

test('public emits only the SPKI pin and fingerprint, from the private or the public key file', t => {
  const dir = stage(t);
  const pair = operatorKeyPair();
  const expected = [spkiOf(pair), publicKeyFingerprint(pair.publicKey)];
  let result = run(['public', writePrivateKey(dir, pair)]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.split('\n').filter(Boolean), expected);
  assert.equal(result.stderr, '');
  const publicFile = join(dir, 'operator-spki.pem');
  fs.writeFileSync(publicFile, pair.publicKey.export({ type: 'spki', format: 'pem' }));
  result = run(['public', publicFile]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.split('\n').filter(Boolean), expected);
});

test('file-link, parent-alias and directory inputs are refused', t => {
  const dir = stage(t);
  const pair = operatorKeyPair();
  const payloadFile = writePayload(dir, makePayload(dir));
  const keyFile = writePrivateKey(dir, pair);
  let grantFile = join(dir, 'grant.json');
  const linked = join(dir, 'payload-linked.json');
  fs.linkSync(payloadFile, linked);
  let result = run(['sign', linked, keyFile, grantFile]);
  assert.notEqual(result.status, 0);
  assert(!fs.existsSync(grantFile));
  // The original now carries a second link as well, so it is refused too.
  result = run(['sign', payloadFile, keyFile, grantFile]);
  assert.notEqual(result.status, 0);
  fs.rmSync(linked);
  const alias = join(dir, 'parent-alias');
  try { fs.symlinkSync(dir, alias, 'junction'); } catch { /* without a Windows junction privilege, the file-link cases cover aliases */ }
  if (fs.existsSync(alias)) {
    result = run(['sign', join(alias, 'payload.json'), keyFile, grantFile]);
    assert.notEqual(result.status, 0);
    assert(!fs.existsSync(grantFile));
    fs.rmSync(alias);
  }
  const symlinked = join(dir, 'payload-symlink.json');
  try { fs.symlinkSync(payloadFile, symlinked); } catch { /* needs a Windows privilege; the junction case covers parent aliases */ }
  if (fs.existsSync(symlinked)) {
    result = run(['sign', symlinked, keyFile, grantFile]);
    assert.notEqual(result.status, 0);
    fs.rmSync(symlinked);
  }
  // With the aliases removed, the plain single-link file signs normally.
  result = run(['sign', payloadFile, keyFile, grantFile]);
  assert.equal(result.status, 0, result.stderr);
  grantFile = join(dir, 'grant-directory.json');
  result = run(['sign', dir, keyFile, grantFile]);
  assert.notEqual(result.status, 0);
  assert(!fs.existsSync(grantFile));
});

test('oversized input is refused before anything is read or written', t => {
  const dir = stage(t);
  const pair = operatorKeyPair();
  const payloadFile = join(dir, 'payload.json');
  fs.writeFileSync(payloadFile, JSON.stringify(makePayload(dir)) + ' '.repeat(9000));
  const grantFile = join(dir, 'grant.json');
  const result = run(['sign', payloadFile, writePrivateKey(dir, pair), grantFile]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /bound/);
  assert(!fs.existsSync(grantFile));
});

test('sign refuses an aliased output parent and leaves the target directory untouched', t => {
  const dir = stage(t), target = join(dir, 'original'), alias = join(dir, 'alias');
  const input = writePayload(dir, makePayload(dir)), key = writePrivateKey(dir, operatorKeyPair());
  fs.mkdirSync(target);
  fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const refused = run(['sign', input, key, join(alias, 'grant.json')]);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /output parent/);
  assert.deepEqual(fs.readdirSync(target), []);
  const control = run(['sign', input, key, join(target, 'grant.json')]);
  assert.equal(control.status, 0, control.stderr);
});

test('the signer cannot silently sign a different valid draft swapped in at open', t => {
  const dir = stage(t), first = makePayload(dir), second = makePayload(dir);
  const input = writePayload(dir, first), key = writePrivateKey(dir, operatorKeyPair()), out = join(dir, 'grant.json');
  const changed = join(dir, 'replacement.json');
  fs.writeFileSync(changed, canonicalGrantPayload(second));
  const scriptURL = new URL('../../scripts/opencrew-sign-grant.mjs', import.meta.url).href;
  const program = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const [input, key, out, changed] = process.argv.slice(1), open = fs.openSync;
    let replaced = false;
    fs.openSync = (file, ...options) => {
      if (!replaced && file === input) {
        fs.renameSync(input, input + '.held');
        fs.renameSync(changed, input);
        replaced = true;
      }
      return open(file, ...options);
    };
    syncBuiltinESMExports();
    const { main } = await import(${JSON.stringify(scriptURL)});
    const result = main(['sign', input, key, out]);
    process.exit(!replaced ? 22 : result);
  `;
  const child = spawnSync(process.execPath, ['--input-type=module','-e',program,input,key,out,changed],
    { encoding: 'utf8', timeout: 15_000, windowsHide: true });
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /changed before reading/);
  assert(!fs.existsSync(out));
  assert.equal(fs.readFileSync(input).toString('utf8'), canonicalGrantPayload(second).toString('utf8'));
});

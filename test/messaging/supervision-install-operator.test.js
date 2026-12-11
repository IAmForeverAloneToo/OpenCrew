import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import test from 'node:test';
import { parseSupervisionInstallArgs, runProductionInstaller } from '../../scripts/session-crew-install-supervision.mjs';
import { assertDefaultProductionWindowsProfile, assertProductionRegistration } from '../../scripts/session-crew-production-machine.mjs';
import {
  CUTOVER_PROOF_CHECKS, makeProductionInstallProof, PRODUCTION_HOST, PRODUCTION_INSTALL_SOURCE_FILES, PRODUCTION_MANIFEST,
  readProductionInstallProof, validateProductionInstallProof,
} from '../../scripts/session-crew-production-proof.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const pin = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
const approval = 'a'.repeat(64), qualificationSha256 = 'b'.repeat(64);
function fixture(t) {
  const base = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : join(tmpdir(), 'opencode');
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'crew-install-operator-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'), config = join(home, '.config', 'opencode');
  mkdirSync(config, { recursive: true });
  const pkg = join(root, 'package'), proof = join(root, 'proof.json');
  const args = action => [action, '--package', pkg, '--proof', proof, '--operator-public-key', pin,
    ...(action === 'preflight' ? [] : ['--approve', approval])];
  return { home, config, pkg, proof, args };
}

test('only explicit package, receipt, operator public key and required approved digest are parsed', t => {
  const f = fixture(t);
  assert.equal(parseSupervisionInstallArgs(f.args('preflight')).packageDirectory, f.pkg);
  const keyless = f.args('preflight').slice(0, -2);
  assert.equal(parseSupervisionInstallArgs(keyless).operatorPublicKey, null);
  assert.equal(parseSupervisionInstallArgs(['recover', ...keyless.slice(1), '--approve', approval]).operatorPublicKey, null);
  assert.equal(parseSupervisionInstallArgs(f.args('recover')).approval, approval);
  for (const flag of ['--home', '--force', '--online', '--private-key', '--profile', '--operator-public-key']) {
    assert.throws(() => parseSupervisionInstallArgs([...f.args('preflight'), flag, 'synthetic']), /Usage/);
  }
  assert.throws(() => parseSupervisionInstallArgs(f.args('apply').slice(0,-2)), /Usage/);
  assert.throws(() => parseSupervisionInstallArgs([...f.args('preflight'), '--approve', approval]), /Usage/);
  assert.throws(() => parseSupervisionInstallArgs([...f.args('preflight').slice(0,-1), 'untrusted-store']), /SPKI/);
});

test('unproven offline state blocks every command before any other reader or engine invocation', async t => {
  const f = fixture(t);
  for (const action of ['preflight', 'apply', 'recover']) {
    for (const assumeOffline of [() => false, async () => true, () => { throw new Error('OpenCode is still running'); }]) {
      let touched = false;
      const tripwire = () => { touched = true; throw new Error('late gate ran'); };
      await assert.rejects(runProductionInstaller(f.args(action), { resolveHome: () => f.home,
        assumeOffline, readProof: tripwire, verifyRegistration: tripwire, verifyBinary: tripwire, loadEngine: tripwire }), /not proven offline|still running/);
      assert.equal(touched, false);
    }
  }
});

test('a qualified switch passes exact pinned bindings only and rechecks offline after loading the engine', async t => {
  const f = fixture(t), checks = [], calls = [];
  const deps = {
    resolveHome: () => f.home,
    assumeOffline: home => { assert.equal(home, f.home); checks.push('offline'); },
    readProof: file => { assert.equal(file, f.proof); checks.push('proof'); return { manifestSha256: PRODUCTION_MANIFEST, hostSha256: PRODUCTION_HOST, qualificationSha256 }; },
    verifyRegistration: home => { assert.equal(home, f.home); checks.push('registration'); },
    verifyBinary: sha => { assert.equal(sha, PRODUCTION_HOST); checks.push('binary'); },
    loadEngine: async () => ({ createProductionSupervisionCutover(opts) {
      checks.push('engine');
      const { assertOffline, ...rest } = opts;
      assert.deepEqual(rest, { home: f.home, packageDirectory: f.pkg, operatorPublicKey: pin, expectedManifestSha256: PRODUCTION_MANIFEST, qualificationSha256 });
      return {
        preflight() { assertOffline(); calls.push('preflight'); return { approval }; },
        async apply(opts) { assertOffline(); calls.push(opts.approval); return { phase: 'installed' }; },
      };
    } }),
  };
  assert.match((await runProductionInstaller(f.args('preflight'), deps)).operatorKeyFingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(checks, ['offline','proof','registration','binary','offline','engine','offline']);
  assert.deepEqual(await runProductionInstaller(f.args('apply'), deps), { phase: 'installed' });
  assert.deepEqual(calls, ['preflight',approval]);
  let offline = true;
  await assert.rejects(runProductionInstaller(f.args('apply'), { ...deps, assumeOffline: () => offline,
    loadEngine: async () => { offline = false; return { createProductionSupervisionCutover() { assert.fail('no late switch allowed'); } }; } }), /not proven offline/);
});

test('the proof binds a completed production installer rehearsal, not a runtime receipt or a different source', t => {
  const f = fixture(t), sourceSha256 = 'f'.repeat(64);
  const proof = makeProductionInstallProof({ sourceSha256, sourceCommit: 'd'.repeat(40), checks: [...CUTOVER_PROOF_CHECKS] });
  const accepted = validateProductionInstallProof(proof, sourceSha256);
  assert.equal(accepted.manifestSha256, PRODUCTION_MANIFEST);
  assert.throws(() => validateProductionInstallProof(proof, 'e'.repeat(64)), /source does not match/);
  for (const changed of [{ ...proof, checks: [...proof.checks].reverse() }, { ...proof, kind: 'runtime' },
    { ...proof, synthetic: false }, { ...proof, complete: false }, { ...proof, hostSha256: 'c'.repeat(64) }]) {
    assert.throws(() => validateProductionInstallProof(changed, sourceSha256), /installer proof refused/);
  }
  writeFileSync(f.proof, `\ufeff${JSON.stringify(proof)}\n`);
  assert.throws(() => readProductionInstallProof(f.proof), /exact canonical proof bytes/);
});

test('the installer proof includes local imports and dynamic package or fixture readers', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const inputs = new Set(PRODUCTION_INSTALL_SOURCE_FILES);
  for (const required of ['scripts/build-session-crew.mjs', 'src/messaging/server.js', 'src/messaging/worker-placement.js',
    'src/messaging/hire-policy.js', 'src/messaging/stage-mailbox.js', 'src/messaging/gui-experimental.cjs',
    'src/messaging/supervision/production-host.js', 'docs/session-crew-supervision-release-package.md',
    'skills/session-link-manager/SKILL.md', 'LICENSE', 'package.json']) assert(inputs.has(required), required);
  for (const name of inputs) {
    if (!/\.[cm]?js$/.test(name)) continue;
    const source = readFileSync(join(root, name), 'utf8');
    const localImports = /^\s*import\s*['"](\.{1,2}\/[^'"\r\n]+)['"]|\b(?:from\s*|import\s*\(\s*)['"](\.{1,2}\/[^'"\r\n]+)['"]/gm;
    for (const entry of source.matchAll(localImports)) {
      const target = posix.normalize(posix.join(posix.dirname(name), entry[1] ?? entry[2]));
      // Generated dist imports in the builder template are covered by the
      // package manifest, not separate files in this source tree.
      if (existsSync(join(root, target))) assert(inputs.has(target), `${name} imports an unsealed file: ${target}`);
    }
  }
});

test('default machine authority refuses alternate stores and ambiguous registration without echoing config', t => {
  const f = fixture(t), env = { USERPROFILE: f.home, LOCALAPPDATA: join(f.home, 'AppData', 'Local') };
  assert.doesNotThrow(() => assertDefaultProductionWindowsProfile(f.home, { env, platform: 'win32' }));
  assert.throws(() => assertDefaultProductionWindowsProfile(f.home, { env: { ...env, OPENCODE_DB: join(f.home, 'wrong.db') }, platform: 'win32' }), /noncanonical/);
  const conf = join(f.config, 'opencode.jsonc'), declared = pathToFileURL(join(f.config,'plugins','opencode-session-link')).href;
  writeFileSync(conf, JSON.stringify({ plugin: [declared], synthetic: { credential: 'untrusted text not emitted' } }));
  assert.doesNotThrow(() => assertProductionRegistration(f.home));
  writeFileSync(conf, JSON.stringify({ plugin: [declared, 'opencode-session-link'], synthetic: 'untrusted text not emitted' }));
  assert.throws(() => assertProductionRegistration(f.home), error => /Cannot confirm/.test(error.message) && !error.message.includes('untrusted text'));
});

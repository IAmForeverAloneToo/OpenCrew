import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { hasExactLocalRegistration, parseActivationArgs, runActivationOperator } from '../../scripts/session-crew-install-v2.mjs';
import { ACTIVATION_CHECKS, ACTIVATION_HOST_VERSION, ACTIVATION_PROOF_KIND, validateActivationProof } from '../../scripts/session-crew-activation-proof.mjs';

const candidate = path.resolve('synthetic-release'), proofFile = path.resolve('synthetic-proof.json');
const args = ['--package', candidate, '--proof', proofFile];
const sourceSha256 = 'a'.repeat(64), manifestSha256 = 'b'.repeat(64), approval = 'c'.repeat(64), hostSha256 = 'e'.repeat(64);

test('operator parsing never permits mutation without an exact approval or arbitrary profile flags', () => {
  assert.deepEqual(parseActivationArgs(['--help']), { action: 'help' });
  assert.deepEqual(parseActivationArgs(['preflight', ...args]), { action: 'preflight', packageDirectory: candidate, proofPath: proofFile });
  assert.deepEqual(parseActivationArgs(['recover', ...args, '--approve', approval]), { action: 'recover', packageDirectory: candidate, proofPath: proofFile, approval });
  for (const input of [
    ['apply', ...args], ['recover', ...args, '--approve', 'yes'], ['apply', ...args, '--approve', approval, '--home', candidate],
    ['apply', ...args, '--approve', approval, '--force', 'true'], ['apply', ...args, '--approve', approval, '--package', candidate],
    ['preflight', ...args, '--approve', approval], ['preflight', '--package', 'relative', '--proof', proofFile],
    ['rollback', ...args, '--approve', approval], ['apply', ...args, '--approve'],
  ]) assert.throws(() => parseActivationArgs(input), /Usage:/);
});

test('activation proof binds the exact ordered checks, package digest and installer source', () => {
  const good = { kind: ACTIVATION_PROOF_KIND, version: 1, hostVersion: ACTIVATION_HOST_VERSION, synthetic: true, complete: true,
    manifestSha256, sourceSha256, hostSha256, checks: ACTIVATION_CHECKS.slice() };
  assert.deepEqual(validateActivationProof(good, sourceSha256), { manifestSha256, sourceSha256, hostSha256 });
  for (const change of [
    { complete: false }, { synthetic: false }, { version: 2 }, { kind: 'test-only' }, { hostVersion: '2.2.7' },
    { checks: ACTIVATION_CHECKS.slice(0, -1) }, { checks: ACTIVATION_CHECKS.slice().reverse() }, { manifestSha256: [manifestSha256] },
    { sourceSha256: 'd'.repeat(64) }, { hostSha256: '' },
  ]) assert.throws(() => validateActivationProof({ ...good, ...change }, sourceSha256), /proof refused/);
  assert.throws(() => validateActivationProof(good, 'd'.repeat(64)), /installer source differs/);
});

test('local registration verification projects only a boolean and tolerates JSONC comments and trailing commas', () => {
  const folder = path.resolve('synthetic', 'plugins', 'opencode-session-link');
  const url = pathToFileURL(folder).href;
  const raw = `{
    // surrounding app config must be left untouched
    "mcp": {"local":{"key":"synthetic-not-a-key /* inside string */ https://example.invalid"}},
    "plugin": [[${JSON.stringify(url)}, {"option":true,}], /* permitted comment */ "other-package",],
  }`;
  assert.equal(hasExactLocalRegistration(raw, folder), true);
  assert.equal(hasExactLocalRegistration(raw, candidate), false);
  for (const config of [
    { plugin: [url, url] }, { plugin: [url, 'opencode-session-link@latest'] }, { plugin: [url, 'npm:opencode-session-link@latest'] },
    { plugin: [url], plugins: [url] }, { plugin: ['other-package'] }, { plugin: url },
  ]) assert.equal(hasExactLocalRegistration(JSON.stringify(config), folder), false);
  assert.equal(hasExactLocalRegistration('{"key":"synthetic-secret-do-not-log",', folder), false);
});

test('operator commands verify proof, host and registration before the migration engine is loaded', async () => {
  const events = [], home = path.resolve('synthetic', 'home');
  const config = {
    loadProof(file) { assert.equal(file, proofFile); events.push('proof'); return { manifestSha256, hostSha256 }; },
    resolveHome() { return home; },
    assumeOffline(dir) { assert.equal(dir, home); events.push('offline'); },
    verifyRegistration(dir) { assert.equal(dir, home); events.push('register'); },
    verifyBundledBinary(digest) { assert.equal(digest, hostSha256); events.push('host'); },
    async loadEngine() {
      events.push('engine');
      return { createActivationInstaller(injected) {
        assert.equal(injected.home, home);
        assert.equal(injected.packageDirectory, candidate);
        assert.equal(injected.expectedManifestSha256, manifestSha256);
        return {
          preflight() { return { approval }; },
          apply(given) { assert.deepEqual(given, { approval }); injected.assertOffline(); return { installed: true }; },
          recover(given) { assert.deepEqual(given, { approval }); injected.assertOffline(); return { paused: true }; },
        };
      } };
    },
  };
  assert.deepEqual(await runActivationOperator(['preflight', ...args], config), { approval });
  assert.deepEqual(events.splice(0), ['proof', 'offline', 'register', 'host', 'engine']);
  assert.deepEqual(await runActivationOperator(['apply', ...args, '--approve', approval], config), { installed: true });
  assert.deepEqual(events.splice(0), ['proof', 'offline', 'register', 'host', 'engine', 'offline']);
  assert.deepEqual(await runActivationOperator(['recover', ...args, '--approve', approval], config), { paused: true });
  assert.deepEqual(events.splice(0), ['proof', 'offline', 'register', 'host', 'engine', 'offline']);
  await assert.rejects(runActivationOperator(['apply', ...args, '--approve', approval], {
    ...config, assumeOffline() { throw new Error('OpenCode still running'); }, loadEngine() { assert.fail('cannot import the engine'); },
  }), /still running/);
  assert.deepEqual(events, ['proof']);
});

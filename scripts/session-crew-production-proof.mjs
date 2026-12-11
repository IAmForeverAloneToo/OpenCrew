// A local qualification receipt is a consistency gate, not an approval or a
// signature. In particular, the Phase 2 runtime receipt cannot arm cutover.
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PRODUCTION_MANIFEST = '07de07646a25477d21b9787d2c9d4e529099ee08b74e896b5f33c85ba9ca202b';
export const HANDOFF_MANIFEST_SHA256 = 'e2fe09e5c5b609a510f3f7bcbf1bf906cb220c1987aa4a00a4098f043fe0143c';
export const PRODUCTION_HOST = 'b54a65ca290ace6770d2aaa02df9319b98886c242a7fa0b68d2c45439e7862b4';
export const PRODUCTION_HOST_VERSION = '2.2.5';
export const RUNTIME_PROOF_SHA256 = '2058d4413292604bb3ba64b75c89e26ca64a38e2724bd897d3aa5710b841bf40';
export const CUTOVER_PROOF_KIND = 'session-crew-windows-signed-cutover';
export const CUTOVER_PROOF_CHECKS = Object.freeze([
  'interrupted-code-switch-recovery',
  'running-host-refuses-all-installer-operations',
  'exact-same-file-paused-cutover',
  'default-inert-host',
  'signed-operator-publication-and-single-admission',
  'operator-pause-retains-work',
  'code-only-return-on-latest-mailbox',
  'exact-baseline-reopens-latest-state-without-replay',
  'keyless-install-allows-manual-runs-and-code-only-return',
  'final-readback-and-all-fixture-services-stopped',
]);

const HEX = /^[a-f0-9]{64}$/;
const REV = /^[a-f0-9]{40}$/;
const root = fileURLToPath(new URL('../', import.meta.url));
const sha = value => createHash('sha256').update(value).digest('hex');
const key = value => process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value);
const ordinary = st => st.isFile() && !st.isSymbolicLink() && st.nlink === 1n;
const same = (a, b) => ordinary(b) && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

// Keep this list explicit. For a change to an installer, verification helper
// or authorization reader, require a fresh integrated rehearsal.
export const PRODUCTION_INSTALL_SOURCE_FILES = Object.freeze([
  'LICENSE',
  'package.json',
  'docs/session-crew-supervision-release-package.md',
  'skills/session-link-manager/SKILL.md',
  'scripts/build-session-crew.mjs',
  'scripts/session-crew-install-supervision.mjs',
  'scripts/session-crew-production-proof.mjs',
  'scripts/session-crew-production-machine.mjs',
  'scripts/session-crew-production-native-session.mjs',
  'scripts/session-crew-sign-grant.mjs',
  'scripts/session-crew-supervision-control.mjs',
  'scripts/session-crew-supervision-cutover.mjs',
  'scripts/session-crew-install-v2.mjs',
  'scripts/session-crew-live-run-mode.mjs',
  'scripts/session-crew-activation-engine.mjs',
  'scripts/session-crew-activation-proof.mjs',
  'scripts/session-crew-activation-native.mjs',
  'scripts/session-crew-cutover-native-fixture.mjs',
  'scripts/session-crew-mailbox-fingerprint.mjs',
  'scripts/session-crew-mailbox-adoption.mjs',
  'scripts/verify-session-crew-production-install.mjs',
  'src/messaging/activation-permit.js',
  'src/messaging/activation-schema.js',
  'src/messaging/assignments.js',
  'src/messaging/crew-board.js',
  'src/messaging/crew-panel.js',
  'src/messaging/crew-runs.js',
  'src/messaging/delivery.js',
  'src/messaging/gui-experimental.cjs',
  'src/messaging/hire-policy.js',
  'src/messaging/manager-controls.js',
  'src/messaging/peer-text.js',
  'src/messaging/release-profile.js',
  'src/messaging/requests.js',
  'src/messaging/run-mode.js',
  'src/messaging/server.js',
  'src/messaging/stage-mailbox.js',
  'src/messaging/standalone-hire.js',
  'src/messaging/store-utils.js',
  'src/messaging/supervision-release-guard.js',
  'src/messaging/worker-model.js',
  'src/messaging/worker-placement.js',
  'src/messaging/supervision/author-plan.js',
  'src/messaging/supervision/authority.js',
  'src/messaging/supervision/grant.js',
  'src/messaging/supervision/grant-file.js',
  'src/messaging/supervision/production-catalog.js',
  'src/messaging/supervision/production-host.js',
  'src/messaging/supervision/production-permit.js',
  'src/messaging/supervision/run-supervisor.js',
  'test/messaging/supervision-production-cutover.test.js',
  'test/messaging/supervision-control.test.js',
  'test/messaging/production-native-session.test.js',
  'test/messaging/supervision-install-operator.test.js',
  'test/messaging/fixtures/crew-v031-package.mjs',
].sort());

export function productionInstallerSourceDigest() {
  return sha(JSON.stringify(PRODUCTION_INSTALL_SOURCE_FILES.map(name => [name, sha(readFileSync(join(root, name)))])));
}

export function readPlainQualificationBytes(file, max = 128 * 1024) {
  if (typeof file !== 'string' || !isAbsolute(file) || !Number.isSafeInteger(max) || max < 1 || max > 4 * 1024 * 1024) {
    throw new Error('Provide an absolute path to a bounded plain file.');
  }
  const at = resolve(file), before = lstatSync(at, { bigint: true });
  if (!ordinary(before) || before.size < 1n || before.size > BigInt(max) || key(at) !== key(realpathSync(at))) {
    throw new Error('The input is not a bounded, plain, single-link file.');
  }
  const fd = openSync(at, 'r'), bytes = Buffer.alloc(Number(before.size));
  try {
    if (!same(before, fstatSync(fd, { bigint: true }))) throw new Error('The input changed before opening.');
    for (let offset = 0; offset < bytes.length;) {
      const size = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (size === 0) throw new Error('The input was truncated.');
      offset += size;
    }
    if (!same(before, fstatSync(fd, { bigint: true })) || !same(before, lstatSync(at, { bigint: true }))) throw new Error('The input changed while reading.');
    return bytes;
  } finally { closeSync(fd); }
}

function fail(message) { throw new Error(`Supervision installer proof refused: ${message}`); }

// Stable ordered format; the complete fixture does not make this file until
// the entire proof finishes successfully. Same-user forgery is out of scope.
export function makeProductionInstallProof({ sourceSha256, sourceCommit, checks, runtimeProofSha256 = RUNTIME_PROOF_SHA256,
  manifestSha256 = PRODUCTION_MANIFEST, hostSha256 = PRODUCTION_HOST }) {
  const proof = { kind: CUTOVER_PROOF_KIND, version: 1, complete: true, synthetic: true, hostVersion: PRODUCTION_HOST_VERSION,
    manifestSha256, hostSha256, runtimeProofSha256, sourceCommit, sourceSha256, checks };
  validateProductionInstallProof(proof, sourceSha256);
  return proof;
}

export function validateProductionInstallProof(proof, sourceSha256) {
  if (!proof || typeof proof !== 'object' || Array.isArray(proof) ||
      Object.keys(proof).sort().join(',') !== 'checks,complete,hostSha256,hostVersion,kind,manifestSha256,runtimeProofSha256,sourceCommit,sourceSha256,synthetic,version' ||
      proof.kind !== CUTOVER_PROOF_KIND || proof.version !== 1 || proof.complete !== true || proof.synthetic !== true ||
      proof.hostVersion !== PRODUCTION_HOST_VERSION || proof.manifestSha256 !== PRODUCTION_MANIFEST || proof.hostSha256 !== PRODUCTION_HOST ||
      proof.runtimeProofSha256 !== RUNTIME_PROOF_SHA256) fail('the separate completed installer rehearsal for this exact release and host is required.');
  if (typeof sourceSha256 !== 'string' || !HEX.test(sourceSha256) || proof.sourceSha256 !== sourceSha256 ||
      typeof proof.sourceCommit !== 'string' || !REV.test(proof.sourceCommit)) fail('the installer source does not match the qualified source.');
  if (!Array.isArray(proof.checks) || proof.checks.length !== CUTOVER_PROOF_CHECKS.length ||
      !CUTOVER_PROOF_CHECKS.every((check, i) => proof.checks[i] === check)) fail('the required ordered rehearsal checks are incomplete or differ.');
  return Object.freeze({ manifestSha256: proof.manifestSha256, hostSha256: proof.hostSha256, sourceSha256, sourceCommit: proof.sourceCommit });
}

export function readProductionInstallProof(file) {
  let bytes, proof;
  try {
    bytes = readPlainQualificationBytes(file);
    proof = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!bytes.equals(Buffer.from(JSON.stringify(proof) + '\n', 'utf8'))) throw new Error('noncanonical');
  } catch { fail('could not read exact canonical proof bytes.'); }
  return Object.freeze({ ...validateProductionInstallProof(proof, productionInstallerSourceDigest()), qualificationSha256: sha(bytes) });
}

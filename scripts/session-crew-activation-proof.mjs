// Same-user qualification receipts are consistency gates, not signatures.
// The package manifest and the local installer source must both match.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ACTIVATION_PROOF_KIND = 'session-crew-windows-activation';
export const ACTIVATION_HOST_VERSION = '2.2.5';
export const ACTIVATION_CHECKS = Object.freeze([
  'interrupted-install-recovery-tests',
  'exact-legacy-package-on-private-host',
  'activation-runtime-refuses-unprepared-mailbox',
  'active-host-refuses-install',
  'verified-backup-and-exact-offline-install',
  'exact-activation-package-starts-paused',
  'new-work-and-native-admission',
  'same-mailbox-forward-recovery',
  'final-native-readback-and-clean-stop',
]);

const SHA = /^[a-f0-9]{64}$/;
const files = [
  'scripts/session-crew-install-v2.mjs', 'scripts/session-crew-activation-proof.mjs',
  'scripts/session-crew-activation-engine.mjs', 'scripts/session-crew-mailbox-adoption.mjs',
  'scripts/session-crew-mailbox-fingerprint.mjs', 'scripts/verify-session-crew-activation.mjs',
  'scripts/session-crew-activation-native.mjs', 'src/messaging/activation-permit.js', 'src/messaging/activation-schema.js',
  'src/messaging/run-mode.js', 'src/messaging/crew-runs.js', 'src/messaging/manager-controls.js',
  'test/messaging/crew-activation-install.test.js', 'test/messaging/fixtures/crew-v031-package.mjs',
];
const root = fileURLToPath(new URL('../', import.meta.url));
const sha = value => createHash('sha256').update(value).digest('hex');

export function activationSourceDigest() {
  const optional = ['scripts/session-crew-activation-store.mjs'].filter(name => existsSync(path.join(root, name)));
  return sha(JSON.stringify([...files, ...optional].sort().map(name => [name, sha(readFileSync(path.join(root, name)))])));
}

function receiptError(message) {
  throw new Error(`Activation qualification proof refused: ${message}`);
}

export function validateActivationProof(proof, sourceSha256) {
  if (!proof || typeof proof !== 'object' || Array.isArray(proof) ||
      typeof proof.manifestSha256 !== 'string' || !SHA.test(proof.manifestSha256) ||
      typeof proof.hostSha256 !== 'string' || !SHA.test(proof.hostSha256) || proof.kind !== ACTIVATION_PROOF_KIND ||
      proof.version !== 1 || proof.hostVersion !== ACTIVATION_HOST_VERSION ||
      proof.complete !== true || proof.synthetic !== true) receiptError('an exact, completed Windows rehearsal is required.');
  if (proof.sourceSha256 !== sourceSha256 || !SHA.test(sourceSha256)) receiptError('installer source differs from the qualified source.');
  if (!Array.isArray(proof.checks) || proof.checks.length !== ACTIVATION_CHECKS.length ||
      !ACTIVATION_CHECKS.every((id, i) => proof.checks[i] === id)) receiptError('the required ordered checks are incomplete or changed.');
  return Object.freeze({ manifestSha256: proof.manifestSha256, sourceSha256: proof.sourceSha256, hostSha256: proof.hostSha256 });
}

export function readActivationProof(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) receiptError('provide an absolute receipt path.');
  let document;
  try {
    const normalized = path.resolve(file);
    const stat = lstatSync(normalized);
    const key = p => process.platform === 'win32' ? p.toLowerCase() : p;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 128 * 1024 ||
        key(realpathSync(normalized)) !== key(normalized)) receiptError('the receipt must be a plain, single-link file.');
    document = JSON.parse(readFileSync(normalized, 'utf8'));
  } catch { receiptError('could not read a valid receipt.'); } // Never log raw JSON.
  return validateActivationProof(document, activationSourceDigest());
}

// Exact local native witness for this one Windows code-only release.
// A receipt is a consistency check, not a signature or permission to install.
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { HANDOFF_MANIFEST_SHA256, PRODUCTION_HOST, PRODUCTION_MANIFEST, readPlainQualificationBytes } from './session-crew-production-proof.mjs';
export { HANDOFF_MANIFEST_SHA256 };

export const HANDOFF_CHECKS = Object.freeze([
  '0.5.1 changes only handoff code and package version; the current GUI and skill bytes are unchanged',
  'exact 0.5.0 booted keyless and recorded an original assignment and blocker',
  'offline upgrade changed the package and permit only; exact 0.5.1 served the previous GUI',
  'handoff replay after native restart admitted no duplicate; late old work stayed historical and quiet',
  'exact 0.5.0 reopened the same latest mailbox with both post-upgrade reports and accepted new work',
]);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const sha = input => createHash('sha256').update(input).digest('hex');
const hex = /^[a-f0-9]{64}$/;
const proofKeys='baseline checks complete hostSha256 mailboxMode manifestFiles manifestSha256 nativeAdmissions ownedProcessesExited phase simulation sourceSha256 synthetic'.split(' ');
export const HANDOFF_QUALIFICATION_SOURCE_FILES = Object.freeze([
  'scripts/build-session-crew-handoff-release.mjs', 'scripts/session-crew-handoff-cutover.mjs',
  'scripts/session-crew-install-handoff.mjs', 'scripts/session-crew-handoff-proof.mjs',
  'scripts/session-crew-handoff-window.mjs',
  'scripts/session-crew-supervision-control.mjs', 'scripts/session-crew-live-run-mode.mjs',
  'scripts/session-crew-production-native-session.mjs',
  'scripts/session-crew-mailbox-fingerprint.mjs', 'scripts/session-crew-mailbox-adoption.mjs', 'scripts/session-crew-production-machine.mjs',
  'scripts/session-crew-production-proof.mjs', 'scripts/session-crew-install-v2.mjs',
  'scripts/session-crew-activation-proof.mjs', 'scripts/session-crew-activation-engine.mjs', 'scripts/session-crew-rollout-readback.mjs',
  'scripts/session-crew-activation-native.mjs', 'scripts/session-crew-cutover-native-fixture.mjs',
  'scripts/verify-session-crew-handoff-release.mjs', 'test/messaging/fixtures/crew-v031-package.mjs',
  'src/messaging/activation-permit.js', 'src/messaging/activation-schema.js', 'src/messaging/crew-runs.js',
  'src/messaging/assignments.js', 'src/messaging/crew-board.js', 'src/messaging/peer-text.js',
  'src/messaging/supervision/author-plan.js', 'src/messaging/supervision/authority.js',
  'src/messaging/stage-mailbox.js', 'src/messaging/run-mode.js', 'src/messaging/manager-controls.js',
  'src/messaging/release-profile.js', 'src/messaging/supervision-release-guard.js',
  'src/messaging/supervision/production-permit.js', 'src/messaging/supervision/grant.js',
].sort());

export function handoffSourceSeal() {
  return sha(JSON.stringify(HANDOFF_QUALIFICATION_SOURCE_FILES.map(file => [file, sha(readFileSync(join(root,file)))])));
}

export function readHandoffProof(file, digest) {
  if (typeof digest !== 'string' || !hex.test(digest) || typeof file !== 'string' || basename(file) !== 'handoff-release-qualification.json') {
    throw new Error('Use the exact handoff release qualification receipt and its SHA-256.');
  }
  const bytes=readPlainQualificationBytes(file,16_384);
  if(sha(bytes)!==digest)throw new Error('Handoff qualification receipt SHA-256 differs.');
  let r;
  try { r=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(bytes)); }
  catch { throw new Error('Handoff qualification receipt is unreadable.'); }
  if(!r||Object.keys(r).sort().join(' ')!==proofKeys.join(' ')||r.complete!==true||r.synthetic!==true||r.simulation!==true||r.phase!=='complete'||
      r.baseline!==PRODUCTION_MANIFEST||r.hostSha256!==PRODUCTION_HOST||r.manifestSha256!==HANDOFF_MANIFEST_SHA256||
      r.manifestFiles!==34||r.mailboxMode!=='paused'||r.nativeAdmissions!==5||r.ownedProcessesExited!==6||
      JSON.stringify(r.checks)!==JSON.stringify(HANDOFF_CHECKS)||r.sourceSha256!==handoffSourceSeal()) {
    throw new Error('The exact Windows handoff switch and rollback rehearsal is required for these source bytes.');
  }
  return Object.freeze({ manifestSha256:r.manifestSha256, hostSha256:r.hostSha256 });
}

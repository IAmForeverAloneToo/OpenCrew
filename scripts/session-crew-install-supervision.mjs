#!/usr/bin/env node
// Operator-only, offline code switch. Never stops or starts OpenCode.
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { publicKeyFingerprint } from '../src/messaging/supervision/grant.js';
import { validateOperatorPublicKey } from '../src/messaging/supervision/production-permit.js';
import { readProductionInstallProof, PRODUCTION_MANIFEST, PRODUCTION_HOST } from './session-crew-production-proof.mjs';
import { assertProductionRegistration, assertProductionWindowsOffline, assertQualifiedProductionBinary } from './session-crew-production-machine.mjs';

const SHA = /^[a-f0-9]{64}$/;
const methods = new Set(['preflight', 'apply', 'recover']);
const flags = Object.freeze({ '--package': 'packageDirectory', '--proof': 'proofPath', '--operator-public-key': 'operatorPublicKey', '--approve': 'approval' });
const usage = [
  'Usage: node scripts/session-crew-install-supervision.mjs preflight|apply|recover',
  '  --package <absolute release directory> --proof <absolute installer receipt>',
  '  --operator-public-key <public Ed25519 SPKI base64url> (optional; omit for manual runs only)',
  '  --approve <fresh 64-character preflight digest> (apply or recover only)',
  'Close Desktop, TUI and the OpenCode service first. This command never restarts them or reads a private key.',
].join('\n');

export function parseSupervisionInstallArgs(argv) {
  if (!Array.isArray(argv) || argv.some(value => typeof value !== 'string')) throw new Error(usage);
  if (argv.length === 1 && argv[0] === '--help') return { action: 'help' };
  const [action, ...args] = argv;
  if (!methods.has(action) || args.length % 2) throw new Error(usage);
  const result = { action };
  for (let i = 0; i < args.length; i += 2) {
    const field = flags[args[i]], value = args[i + 1];
    if (!Object.hasOwn(flags, args[i]) || Object.hasOwn(result, field) || !value || value.startsWith('--')) throw new Error(usage);
    result[field] = value;
  }
  if (!result.proofPath || !isAbsolute(result.proofPath) || !result.packageDirectory || !isAbsolute(result.packageDirectory) ||
      (action === 'preflight' ? result.approval !== undefined : !SHA.test(result.approval ?? ''))) throw new Error(usage);
  if (result.operatorPublicKey === undefined) result.operatorPublicKey = null;
  else validateOperatorPublicKey(result.operatorPublicKey);
  return Object.freeze(result);
}

// Injection is only for code-owned fixtures. The executable uses defaults
// and accepts no home, online, force, profile or unqualified proof bypass.
export async function runProductionInstaller(argv, {
  resolveHome = homedir, readProof = readProductionInstallProof, assumeOffline = assertProductionWindowsOffline,
  verifyRegistration = assertProductionRegistration, verifyBinary = assertQualifiedProductionBinary,
  loadEngine = () => import('./session-crew-supervision-cutover.mjs'),
} = {}) {
  const opts = parseSupervisionInstallArgs(argv);
  if (opts.action === 'help') return usage;
  const home = resolveHome();
  const offline = () => {
    const result = assumeOffline(home);
    if (result !== undefined && result !== true) throw new Error('OpenCode is not proven offline. Nothing was changed.');
    return true;
  };
  offline();
  const proof = readProof(opts.proofPath);
  if (proof?.manifestSha256 !== PRODUCTION_MANIFEST || proof?.hostSha256 !== PRODUCTION_HOST || !SHA.test(proof.qualificationSha256 ?? '')) {
    throw new Error('The separate installer rehearsal for this exact package and host is required.');
  }
  verifyRegistration(home);
  verifyBinary(proof.hostSha256);
  const { createProductionSupervisionCutover } = await loadEngine();
  // Recheck after the only awaited import, then keep every offline fence
  // synchronous in the shared engine.
  offline();
  const engine = createProductionSupervisionCutover({ home, packageDirectory: opts.packageDirectory,
    operatorPublicKey: opts.operatorPublicKey, expectedManifestSha256: proof.manifestSha256,
    qualificationSha256: proof.qualificationSha256, assertOffline: offline });
  if (opts.action === 'preflight') {
    const result = await engine.preflight();
    return { ...result, supervisionConfigured: opts.operatorPublicKey !== null,
      operatorKeyFingerprint: opts.operatorPublicKey === null ? null : publicKeyFingerprint(opts.operatorPublicKey) };
  }
  return engine[opts.action]({ approval: opts.approval });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const result = await runProductionInstaller(process.argv.slice(2));
    console.log(typeof result === 'string' ? result : JSON.stringify(result));
  } catch (error) { console.error(`Session Crew 0.5: ${error?.message ?? 'Installer refused.'}`); process.exitCode = 1; }
}

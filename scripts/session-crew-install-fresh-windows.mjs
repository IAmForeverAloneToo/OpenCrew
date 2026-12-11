#!/usr/bin/env node
// Offline operator entry point for a blank Windows OpenCode profile. No
// restart, arbitrary target home, package downloads, or existing-config merge.
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createFreshCrewInstaller } from './session-crew-fresh-install.mjs';
import { initializeFreshCrewMailbox } from './session-crew-fresh-mailbox.mjs';
import { assertProductionWindowsOffline, assertQualifiedProductionBinary } from './session-crew-production-machine.mjs';

const usage = [
  'Session Crew fresh Windows install (requires OpenCode Desktop 2.2.5 and Node 24.20+).',
  '  node scripts/session-crew-install-fresh-windows.mjs preflight --package <absolute released package directory>',
  '  node scripts/session-crew-install-fresh-windows.mjs apply --package <same directory> --approve <preflight approval>',
  'Close OpenCode before either command. Existing profiles are refused, not converted.',
].join('\n');

export function parseFreshWindowsInstallArgs(argv) {
  if (!Array.isArray(argv) || !argv.every(value => typeof value === 'string')) throw new Error(usage);
  if (argv.length === 1 && argv[0] === '--help') return Object.freeze({action:'help'});
  const [action, ...args] = argv;
  if (!['preflight','apply'].includes(action) || args.length !== (action==='preflight'?2:4)) throw new Error(usage);
  const seen = new Map();
  for (let index=0;index<args.length;index+=2) {
    const field=args[index], value=args[index+1];
    if (!['--package','--approve'].includes(field)||seen.has(field)||!value||value.startsWith('--')) throw new Error(usage);
    seen.set(field,value);
  }
  const packageDirectory=seen.get('--package'), approval=seen.get('--approve');
  if (!packageDirectory || !isAbsolute(packageDirectory) || (action==='apply' ? !/^[a-f0-9]{64}$/.test(approval??'') : approval!==undefined)) {
    throw new Error(usage);
  }
  return Object.freeze({action,packageDirectory,...(approval?{approval}:{})});
}

export async function runFreshWindowsInstaller(argv, {
  resolveHome=homedir, verifyBinary=assertQualifiedProductionBinary, assertOffline=assertProductionWindowsOffline,
  makeInstaller=createFreshCrewInstaller, initializeMailbox=initializeFreshCrewMailbox,
}={}) {
  const opts=parseFreshWindowsInstallArgs(argv);
  if (opts.action==='help') return usage;
  const home=resolveHome();
  // Validate the supported service before any installer call. The engine's
  // injected offline fence is repeated at its mutation boundaries.
  verifyBinary();
  const result=assertOffline(home);
  if (result!==undefined&&result!==true) throw new Error('OpenCode is not proven offline. No install is permitted.');
  const engine=makeInstaller({home,packageDirectory:opts.packageDirectory,assertOffline,initializeMailbox});
  return opts.action==='preflight' ? engine.preflight() : engine.apply({approval:opts.approval});
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const result=await runFreshWindowsInstaller(process.argv.slice(2));
    console.log(typeof result==='string'?result:JSON.stringify(result));
  } catch (error) {
    console.error(`Session Crew fresh install: ${error?.message??'Installer refused.'}`);
    process.exitCode=1;
  }
}

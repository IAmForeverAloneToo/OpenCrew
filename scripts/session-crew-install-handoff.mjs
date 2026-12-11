#!/usr/bin/env node
// Operator-only offline entry. No operator key or profile override. Do not
// launch/stop OpenCode here; the separately confirmed handoff console does it.
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHandoffCutover } from './session-crew-handoff-cutover.mjs';
import { readHandoffProof } from './session-crew-handoff-proof.mjs';
import { assertProductionRegistration, assertProductionWindowsOffline, assertQualifiedProductionBinary } from './session-crew-production-machine.mjs';

const hex=/^[a-f0-9]{64}$/;
const usage='Usage: node scripts/session-crew-install-handoff.mjs preflight|apply upgrade|rollback <absolute-package> <absolute-receipt> <receipt-sha256> [fresh-approval-for-apply]';
export async function runHandoffInstaller(argv, {
  getHome=homedir, checkOffline=assertProductionWindowsOffline, readProof=readHandoffProof,
  checkRegistration=assertProductionRegistration, checkBinary=assertQualifiedProductionBinary, createEngine=createHandoffCutover,
}={}) {
  if(argv.length===1&&argv[0]==='--help')return usage;
  const [method,action,packageDirectory,proofPath,proofDigest,approval]=argv;
  if(!['preflight','apply'].includes(method)||!['upgrade','rollback'].includes(action)||
      typeof packageDirectory!=='string'||!isAbsolute(packageDirectory)||typeof proofPath!=='string'||!isAbsolute(proofPath)||!hex.test(proofDigest??'')||
      (method==='preflight'?argv.length!==5:argv.length!==6||!hex.test(approval??'')))throw new Error(usage);
  const home=getHome();
  const assertOffline=()=>{
    const result=checkOffline(home);
    if(result!==undefined&&result!==true)throw new Error('OpenCode is not proven offline. Nothing was changed.');
    return true;
  };
  assertOffline();
  const proof=readProof(proofPath,proofDigest);
  checkRegistration(home);
  checkBinary(proof.hostSha256);
  const engine=createEngine({home,packageDirectory,expectedManifestSha256:proof.manifestSha256,assertOffline});
  const plan=engine.preflight(action);
  if(method==='preflight')return plan;
  if(plan.approval!==approval)throw new Error('Preflight approval no longer matches the exact paused mailbox and code switch.');
  return engine.apply({action,approval});
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{const result=await runHandoffInstaller(process.argv.slice(2));console.log(typeof result==='string'?result:JSON.stringify(result));}
  catch(error){console.error(`Session Crew handoff release: ${error?.message??'Installer refused.'}`);process.exitCode=1;}
}

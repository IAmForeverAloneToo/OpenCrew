import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { runHandoffInstaller } from '../../scripts/session-crew-install-handoff.mjs';
import { HANDOFF_MANIFEST_SHA256 } from '../../scripts/session-crew-handoff-proof.mjs';
import { PRODUCTION_HOST } from '../../scripts/session-crew-production-proof.mjs';

const home=path.resolve('synthetic-handoff-installer-test');
const packageDirectory=path.join(home,'artifact'), proofPath=path.join(home,'handoff-release-qualification.json');
const proofDigest='a'.repeat(64), approval='b'.repeat(64);
function fixture(){
  const seen=[];
  const seams={getHome:()=>home,checkOffline:h=>{assert.equal(h,home);seen.push('offline');},
    readProof:(file,digest)=>{assert.equal(file,proofPath);assert.equal(digest,proofDigest);seen.push('proof');
      return {hostSha256:PRODUCTION_HOST,manifestSha256:HANDOFF_MANIFEST_SHA256};},
    checkRegistration:h=>{assert.equal(h,home);seen.push('registration');},
    checkBinary:host=>{assert.equal(host,PRODUCTION_HOST);seen.push('binary');},
    createEngine:({home:engineHome,packageDirectory:dir,expectedManifestSha256,assertOffline})=>{
      assert.equal(engineHome,home);assert.equal(dir,packageDirectory);assert.equal(expectedManifestSha256,HANDOFF_MANIFEST_SHA256);
      return {preflight(action){assertOffline();seen.push('preflight:'+action);return {approval};},
        apply({action,approval:approved}){assertOffline();assert.equal(approved,approval);seen.push('apply:'+action);return {action,approval:approved};}};
    }};
  return { seen,seams,argv:[packageDirectory,proofPath,proofDigest] };
}
test('operator entry passes the exact action and its fresh offline-approved digest to apply', async ()=>{
  const {seen,seams,argv}=fixture();
  assert.deepEqual(await runHandoffInstaller(['preflight','upgrade',...argv],seams),{approval});
  assert.deepEqual(await runHandoffInstaller(['apply','rollback',...argv,approval],seams),{action:'rollback',approval});
  assert.deepEqual(seen,['offline','proof','registration','binary','offline','preflight:upgrade',
    'offline','proof','registration','binary','offline','preflight:rollback','offline','apply:rollback']);
});
test('malformed flags, a running host and a stale digest do not reach the offline switch', async ()=>{
  const {seen,seams,argv}=fixture();
  await assert.rejects(runHandoffInstaller(['apply','upgrade',...argv,approval,'--force'],seams),/Usage/);
  assert.deepEqual(seen,[]);
  const running={...seams,checkOffline:()=>{throw new Error('OpenCode is still running.');}};
  await assert.rejects(runHandoffInstaller(['apply','upgrade',...argv,approval],running),/still running/);
  assert.deepEqual(seen,[]);
  await assert.rejects(runHandoffInstaller(['apply','upgrade',...argv,'c'.repeat(64)],seams),/approval no longer matches/);
  assert.deepEqual(seen,['offline','proof','registration','binary','offline','preflight:upgrade']);
});

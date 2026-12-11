// Private Windows rehearsal of the exact handoff package and code-only return.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { buildHandoffRelease } from './build-session-crew-handoff-release.mjs';
import { createHandoffCutover } from './session-crew-handoff-cutover.mjs';
import { createCutoverFixture, fixtureFileIdentity, settleFixtureMailbox, V040_MANIFEST, withFixtureDb } from './session-crew-cutover-native-fixture.mjs';
import { fingerprintMailbox } from './session-crew-mailbox-fingerprint.mjs';
import { handoffSourceSeal, HANDOFF_CHECKS, HANDOFF_MANIFEST_SHA256 } from './session-crew-handoff-proof.mjs';
import { canonicalProductionSupervisionPermit } from '../src/messaging/supervision/production-permit.js';

assert.equal(process.argv.length, 2, 'Only the private synthetic profile is supported.');
const qualified = path.join(process.env.LOCALAPPDATA,'OpenCode','SessionCrew','qualified','0.5.0-67fc1422','package');
const root = fs.mkdtempSync(path.join(process.env.LOCALAPPDATA,'Temp','opencode','sc-activation-qualification-'));
const BASE = '07de07646a25477d21b9787d2c9d4e529099ee08b74e896b5f33c85ba9ca202b';
const manifestName = 'session-crew-manifest.json';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const hash = file => sha(fs.readFileSync(file));
const manifest = directory => JSON.parse(fs.readFileSync(path.join(directory,manifestName),'utf8'));
const pass = index => { const label=HANDOFF_CHECKS[index];assert.equal(index,receipt.checks.length);receipt.checks.push(label);console.log('PASS',label); };
async function wait(read,label) {
  const finish = Date.now()+25_000;
  do { const value = await read(); if(value) return value; await delay(125); } while(Date.now()<finish);
  throw new Error(`Private handoff release test timed out: ${label}.`);
}
const receipt = { complete:false, synthetic:true, simulation:true, baseline:BASE, checks:[] };
let fixture, phase = 'build';
try {
  receipt.sourceSha256=handoffSourceSeal();
  const candidate = buildHandoffRelease({ baselineDirectory:qualified, outputDirectory:path.join(root,'candidate') });
  assert.equal(candidate.manifestSha256,HANDOFF_MANIFEST_SHA256);
  receipt.manifestSha256 = candidate.manifestSha256;
  const oldManifest = manifest(qualified), newManifest = manifest(candidate.directory);
  assert.equal(hash(path.join(qualified,manifestName)),BASE);
  assert.equal(hash(path.join(candidate.directory,manifestName)),candidate.manifestSha256);
  assert.equal(newManifest.version,'0.5.1');
  assert.equal(newManifest.mailboxSchemaVersion,2);
  const oldHashes = new Map(oldManifest.files.map(f=>[f.path,f.sha256]));
  assert.deepEqual(newManifest.files.filter(f=>oldHashes.get(f.path)!==f.sha256).map(f=>f.path).sort(),
    ['dist/assignments.js','dist/release-profile.js','package.json']);
  pass(0);

  phase='baseline';
  fixture = await createCutoverFixture(root);
  const { host, manager, workers:[original,replacement,afterRollback] }=fixture;
  receipt.hostSha256=host.hostSha256;
  const v04 = path.join(root,'retained-v04-fixture');
  host.assertOffline();
  fs.renameSync(host.plugin,v04);
  fs.cpSync(qualified,host.plugin,{recursive:true,force:false,errorOnExist:true});
  const initialPermit=canonicalProductionSupervisionPermit({version:2,planId:randomUUID(),baselineManifestSha256:V040_MANIFEST,
    packageSha256:BASE,mailboxIdentity:fixture.identity,activationPermitSha256:fixture.permitHash,operatorPublicKey:null});
  const permitPath=path.join(path.dirname(host.mailbox),'supervision-release.json');
  fs.writeFileSync(permitPath,initialPermit,{flag:'wx',flush:true});
  const verifyPermit=async digest=>{
    const { readProductionSupervisionPermit }=await import(pathToFileURL(path.join(host.plugin,'dist/supervision/production-permit.js')));
    const current=readProductionSupervisionPermit({directory:path.dirname(host.mailbox),packageSha256:digest});
    assert.equal(current.operatorPublicKey,null);
    assert.deepEqual(current.mailboxIdentity,fixture.identity);
    assert.equal(current.activationPermitSha256,fixture.permitHash);
  };
  await fixture.start('installed',oldManifest);
  const read = fn => withFixtureDb(host.mailbox,fn);
  const inbox = () => withFixtureDb(host.database,d=>d.prepare(`SELECT id,session_id FROM session_inbox WHERE id GLOB 'msg_session_link_*'
    UNION ALL SELECT id,session_id FROM session_message WHERE type='synthetic' AND id GLOB 'msg_session_link_*'`).all());
  const mail = () => read(d=>d.prepare('SELECT id,to_session,status,attempts FROM mail ORDER BY id').all());
  function admissions(count) {
    const rows=inbox(), expected=mail();
    assert.equal(expected.length,count); assert.equal(rows.length,count);
    assert.equal(new Set(rows.map(r=>r.id)).size,count);
    for(const m of expected){assert.equal(m.status,'delivered');assert.equal(m.attempts,1);assert(rows.some(r=>r.id==='msg_session_link_'+sha(m.id)&&r.session_id===m.to_session));}
  }
  const state=()=>read(d=>d.prepare('SELECT mode,epoch FROM crew_run_mode').get());
  const attempt=worker=>read(d=>d.prepare('SELECT id,current_attempt_id attempt,status FROM assignments WHERE worker_session=?').get(worker));
  const originalMode=state(); assert.equal(originalMode.mode,'paused');
  await fixture.tools(host.plugin,async({db,invoke})=>{
    const add=db.prepare("INSERT INTO workers(session_id,name,manager,hired_at,status) VALUES(?,?,?,?,'active')");
    for(const [i,id] of [original,replacement,afterRollback].entries())add.run(id,`Fixture-${i}`,manager,Date.now());
    await invoke('assign',{worker:original,text:'Synthetic source assignment',idempotency_key:'source'});
    const id=attempt(original).attempt;
    await invoke('report',{attempt_id:id,state:'picked_up'},original);
    await invoke('report',{attempt_id:id,state:'blocked',text:'Synthetic blocker in source work'},original);
  });
  admissions(2);
  const originalAttempt=attempt(original).attempt;
  await host.stop();
  const originalLedger=settleFixtureMailbox(host);
  pass(1);

  phase='upgrade';
  const engine=createHandoffCutover({home:host.home,packageDirectory:candidate.directory,expectedManifestSha256:candidate.manifestSha256,assertOffline:host.assertOffline});
  const switchCode=async action=>engine.apply({action,approval:engine.preflight(action).approval});
  await switchCode('upgrade');
  assert.deepEqual(read(fingerprintMailbox),originalLedger);
  assert.deepEqual(fixtureFileIdentity(host.mailbox),fixture.identity);
  await verifyPermit(candidate.manifestSha256);
  await fixture.start('installed',newManifest);
  assert.deepEqual(state(),originalMode);
  pass(2);

  phase='handoff';
  const request={worker:replacement,text:'Complete the synthetic replacement assignment',handoff_of:originalAttempt,handoff_reason:'Original worker is blocked.'};
  await fixture.tools(host.plugin,async({invoke})=>{
    const result=await invoke('assign',request);
    assert(result.content.includes(attempt(replacement).attempt));
  });
  admissions(3);
  const handoff=attempt(replacement);
  await host.stop();
  const afterHandoff=settleFixtureMailbox(host);
  await fixture.start('installed',newManifest);
  assert.deepEqual(read(fingerprintMailbox),afterHandoff);
  await fixture.tools(host.plugin,async({invoke})=>{
    assert.match((await invoke('assign',request)).content,/Handoff already recorded/);
    const late=await invoke('report',{attempt_id:originalAttempt,state:'submitted',text:'Late synthetic original report'},original);
    assert.match(late.content,/did not change the current assignment/);
    await invoke('report',{attempt_id:handoff.attempt,state:'picked_up'},replacement);
    await invoke('report',{attempt_id:handoff.attempt,state:'submitted',text:'Synthetic replacement result'},replacement);
  });
  admissions(4);
  assert.deepEqual({...attempt(replacement)},{id:handoff.id,attempt:handoff.attempt,status:'submitted'});
  assert.equal(attempt(original).status,'closed');
  assert.equal(read(d=>d.prepare("SELECT applied FROM assignment_reports WHERE attempt_id=? AND state='submitted'").get(originalAttempt).applied),0);
  await wait(()=>host.panel('crewState',manager),'real read-only panel route');
  pass(3);

  phase='rollback';
  await host.stop();
  const latest=settleFixtureMailbox(host);
  assert.notDeepEqual(latest,originalLedger,'the rollback control must contain new post-upgrade work');
  await switchCode('rollback');
  assert.equal(hash(path.join(host.plugin,manifestName)),BASE);
  assert.deepEqual(fs.readFileSync(permitPath),initialPermit);
  await verifyPermit(BASE);
  assert.deepEqual(read(fingerprintMailbox),latest);
  await fixture.start('installed',oldManifest);
  assert.deepEqual(state(),originalMode);
  assert.deepEqual(fixtureFileIdentity(host.mailbox),fixture.identity);
  assert.deepEqual(read(fingerprintMailbox),latest);
  admissions(4);
  await fixture.tools(host.plugin,async({invoke})=>{
    await invoke('assign',{worker:afterRollback,text:'Synthetic work after rollback',idempotency_key:'later'});
  });
  admissions(5);
  pass(4);
  receipt.nativeAdmissions=5;
  receipt.mailboxMode='paused';
  receipt.manifestFiles=newManifest.files.length;
  assert.equal(handoffSourceSeal(),receipt.sourceSha256,'Rehearsal source changed while running.');
  phase='complete';
} finally {
  if(fixture){await fixture.host.stop();fixture.host.assertOffline();for(const pid of fixture.pids)assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});receipt.ownedProcessesExited=fixture.pids.length;}
  receipt.complete=phase==='complete';
  receipt.phase=phase;
  fs.writeFileSync(path.join(root,'handoff-release-qualification.json'),JSON.stringify(receipt,null,2)+'\n',{flag:'wx',flush:true});
  console.log(JSON.stringify({root,...receipt}));
}

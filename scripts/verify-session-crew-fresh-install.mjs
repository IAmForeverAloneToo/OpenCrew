// Exact released package and real Windows service, but only an owned synthetic
// profile. Neither this verifier nor the engine runs OpenCode in the live home.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createFreshCrewInstaller } from './session-crew-fresh-install.mjs';
import { initializeFreshCrewMailbox } from './session-crew-fresh-mailbox.mjs';
import { createActivationNativeHarness } from './session-crew-activation-native.mjs';
import { connectPlaybookDrive } from './session-crew-playbook-drive.mjs';
import { qualifyFixtureToolCall } from './session-crew-native-harness.mjs';
import { PRODUCTION_HOST, PRODUCTION_MANIFEST } from './session-crew-production-proof.mjs';
import { fingerprintMailbox } from './session-crew-mailbox-fingerprint.mjs';
import { assertActivationCatalog } from '../src/messaging/activation-schema.js';
import { makeRunMode } from '../src/messaging/run-mode.js';

assert.equal(process.argv.length,2,'The fresh installer verifier accepts no target paths.');
const base=path.join(process.env.LOCALAPPDATA,'Temp','opencode');
const root=fs.mkdtempSync(path.join(base,'sc-activation-qualification-'));
const archive=path.join(process.env.LOCALAPPDATA,'OpenCode','SessionCrew','qualified','0.5.0-67fc1422','package');
const host=createActivationNativeHarness(root);
assert.equal(host.hostSha256,PRODUCTION_HOST);
const config=path.join(host.home,'.config','opencode','opencode.json');
const hash=value=>createHash('sha256').update(value).digest('hex');
const receipt={complete:false,synthetic:true,hostSha256:host.hostSha256,manifestSha256:PRODUCTION_MANIFEST,checks:[],toolCalls:[],pids:[]};
const pass=label=>{receipt.checks.push(label);console.log('PASS',label);};
let drive,phase='private home';
const makeInstaller=()=>createFreshCrewInstaller({home:host.home,packageDirectory:archive,assertOffline:host.assertOffline,initializeMailbox:initializeFreshCrewMailbox});

function readMailbox(fn) {
  const db=new DatabaseSync(host.mailbox,{readOnly:true});
  try {return fn(db);} finally {db.close();}
}

async function invoke(manager,name,input) {
  const text=`Private fresh install ${randomUUID()}. Invoke ${name}.`;
  await host.playbookPrompt(manager,text);
  await drive.useTool(name,input);
  await drive.answer('Private fresh install fixture turn finished.');
  const deadline=Date.now()+18000;
  while(Date.now()<deadline){
    const messages=await host.playbookMessages(manager);
    const anchor=messages.findIndex(row=>row.type==='user'&&row.text===text);
    if(anchor>=0){
      const newer=messages.slice(0,anchor).reverse();
      const idle=newer.findIndex(row=>row.type==='idle');
      if(idle>=0){
        const calls=newer.slice(0,idle).flatMap(row=>row.content??[]).filter(item=>item.type==='tool');
        const {actual,ambient}=qualifyFixtureToolCall(calls,name,input);
        assert.equal(ambient.length,0);
        receipt.toolCalls.push({name,sessionID:manager,callID:actual.id,messageID:messages[anchor].id,inputSha256:hash(JSON.stringify(input))});
        return (actual.state.content??[]).map(item=>item.text??'').join('\n')||actual.state.error;
      }
    }
    await delay(125);
  }
  throw new Error(`The exact ${name} call and following idle were not both observed.`);
}

try {
  receipt.pids.push(await host.qualifyHome());
  host.assertOffline();
  // The home probe used one disposable registration. Only retire that exact
  // fixture file after the proven service stop, then leave the profile blank.
  host.retireHomeProbeConfig();
  assert(!fs.existsSync(host.plugin)&&!fs.existsSync(host.mailbox)&&!fs.existsSync(config));
  phase='fresh install';
  const installer=makeInstaller();
  const planned=await installer.preflight();
  assert.match(planned.approval,/^[a-f0-9]{64}$/);
  assert(!fs.existsSync(host.plugin)&&!fs.existsSync(host.mailbox)&&!fs.existsSync(config));
  await installer.apply({approval:planned.approval});
  const physical=fs.lstatSync(host.mailbox,{bigint:true});
  const registration=fs.readFileSync(config);
  const packageFile=path.join(host.plugin,'session-crew-manifest.json');
  const manifestBytes=fs.readFileSync(packageFile);
  assert.equal(hash(manifestBytes),PRODUCTION_MANIFEST);
  const manifest=JSON.parse(manifestBytes);
  assert.equal(manifest.files.length,34);
  for(const entry of manifest.files) assert.equal(hash(fs.readFileSync(path.join(host.plugin,entry.path))),entry.sha256);
  const activation=fs.readFileSync(path.join(path.dirname(host.mailbox),'activation.json'));
  const permit=JSON.parse(fs.readFileSync(path.join(path.dirname(host.mailbox),'supervision-release.json')));
  assert.equal(permit.packageSha256,PRODUCTION_MANIFEST);
  assert.equal(permit.activationPermitSha256,hash(activation));
  assert.equal(permit.operatorPublicKey,null);
  assert.deepEqual(permit.mailboxIdentity,{dev:String(physical.dev),ino:String(physical.ino)});
  assert.deepEqual(JSON.parse(activation).mailboxIdentity,permit.mailboxIdentity);
  readMailbox(db=>{
    assertActivationCatalog(db,2);
    assert.equal(db.prepare('PRAGMA main.journal_mode').get().journal_mode,'wal');
    assert.equal(db.prepare('SELECT mode FROM main.crew_run_mode').get().mode,'paused');
    for(const table of ['workers','assignments','mail','crew_runs']) assert.equal(db.prepare(`SELECT count(*) AS n FROM main.${table}`).get().n,0);
  });
  pass('fresh profile received only the exact keyless release and a blank paused schema-2 mailbox');

  phase='native first use';
  const gui=hash(fs.readFileSync(path.join(host.plugin,'gui-experimental.cjs')));
  receipt.pids.push(await host.start('fresh-installed'));
  await host.pluginState('active',gui);
  drive=await connectPlaybookDrive(host);
  const manager=(await host.createSession('Activation fixture fresh install manager')).id;
  const workers=[];
  for(let i=1;i<=3;i++)workers.push((await host.createSession(`Activation fixture fresh install worker ${i}`)).id);
  // Root workers are synthetic fixture enrolments. No worker is dispatched
  // by the use check; native run preparation is an actual tool mutation.
  const db=new DatabaseSync(host.mailbox);
  try {
    const seed=db.prepare("INSERT INTO main.workers(session_id,name,manager,hired_at,status) VALUES(?,?,?,?,'active')");
    for(const [i,worker] of workers.entries())seed.run(worker,`fixture-${i+1}`,manager,Date.now());
  } finally {db.close();}
  const input={brief:'Prepare a fictional exhibit caption review.',
    workers:workers.map((worker,i)=>({worker,output:`Draft ${i+1}`})),idempotency_key:'fresh-install-use'};
  assert.match(await invoke(manager,'session_link_run_start',input),/^Error:.*paused/i);
  assert.equal(readMailbox(db=>db.prepare('SELECT count(*) AS n FROM main.crew_runs').get().n),0);
  const setFixtureMode=mode=>{
    const control=new DatabaseSync(host.mailbox);
    try { makeRunMode(control).set(mode); } finally {control.close();}
  };
  setFixtureMode('active');
  let result;
  try {result=await invoke(manager,'session_link_run_start',input);} finally {setFixtureMode('paused');}
  assert(!/^Error:/i.test(result),result);
  const run=readMailbox(db=>db.prepare('SELECT id,manager_session FROM main.crew_runs').all());
  assert.equal(run.length,1);
  assert.equal(run[0].manager_session,manager);
  assert(result.includes(run[0].id));
  assert.equal(readMailbox(db=>db.prepare('SELECT count(*) AS n FROM main.mail').get().n),0);
  assert(fs.readFileSync(config).equals(registration));
  pass('the real service loaded the installer registration, denied a paused run, and prepared one exact run after fixture-only resume');

  phase='native restart and existing-profile refusal';
  drive.close();drive=undefined;
  assert.equal(await host.stop(),receipt.pids.at(-1));
  host.assertOffline();
  const beforeRefusal=readMailbox(fingerprintMailbox);
  await assert.rejects(async()=>makeInstaller().preflight(),/exist|fresh|blank|already/i);
  await assert.rejects(async()=>makeInstaller().apply({approval:planned.approval}),/exist|fresh|blank|already/i);
  assert.deepEqual(readMailbox(fingerprintMailbox),beforeRefusal);
  assert(fs.readFileSync(packageFile).equals(manifestBytes));
  assert(fs.readFileSync(config).equals(registration));
  receipt.pids.push(await host.start('fresh-installed'));
  await host.pluginState('active',gui);
  drive=await connectPlaybookDrive(host);
  assert((await invoke(manager,'session_link_run',{run_id:run[0].id})).includes(run[0].id));
  assert.deepEqual(readMailbox(db=>db.prepare('SELECT id,manager_session FROM main.crew_runs').all()),run);
  assert.equal(readMailbox(db=>db.prepare('SELECT count(*) AS n FROM main.mail').get().n),0);
  assert.equal(readMailbox(db=>db.prepare('SELECT mode FROM main.crew_run_mode').get().mode),'paused');
  const reopened=fs.lstatSync(host.mailbox,{bigint:true});
  assert.equal(reopened.dev,physical.dev);assert.equal(reopened.ino,physical.ino);
  assert(fs.readFileSync(config).equals(registration));
  receipt.runID=run[0].id;
  pass('service restart reopened the same physical mailbox and exact prepared run with no resend; a second install was refused');
  phase='complete';
} finally {
  drive?.close();await host.stop();host.assertOffline();
  for(const pid of receipt.pids)assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  receipt.complete=phase==='complete';receipt.phase=phase;
  fs.writeFileSync(path.join(root,'fresh-install-qualification.json'),JSON.stringify(receipt,null,2)+'\n',{flag:'wx',flush:true});
  console.log(JSON.stringify({root,complete:receipt.complete,phase,checks:receipt.checks.length,toolCalls:receipt.toolCalls.length}));
}

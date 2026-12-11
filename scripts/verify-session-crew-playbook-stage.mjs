// Chat-to-inbox proof on the actual private Windows 2.2.5 service. Only
// synthetic sessions, synthetic provider events and the owned SQLite files.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { buildSessionCrew } from './build-session-crew.mjs';
import { createActivationNativeHarness } from './session-crew-activation-native.mjs';
import { connectPlaybookDrive } from './session-crew-playbook-drive.mjs';
import { qualifyFixtureToolCall } from './session-crew-native-harness.mjs';
import { makeRunMode } from '../src/messaging/run-mode.js';

assert.equal(process.argv.length,2,'Private synthetic qualification takes no live paths.');
const root=fs.mkdtempSync(path.join(process.env.LOCALAPPDATA,'Temp','opencode','sc-activation-qualification-'));
const host=createActivationNativeHarness(root);
const receipt={complete:false,synthetic:true,hostSha256:host.hostSha256,checks:[],toolCalls:[],pids:[]};
const sha=x=>createHash('sha256').update(x).digest('hex');
const pass=label=>{receipt.checks.push(label);console.log('PASS',label);};
let drive,db,phase='package';
try {
  const {manifest}=buildSessionCrew(host.playbookPackage,{playbookStage:true});
  assert.equal(manifest.profile,'playbook-stage');
  assert(!manifest.files.some(f=>/gui-experimental|SKILL\.md/.test(f.path)));
  for(const f of manifest.files)assert.equal(sha(fs.readFileSync(path.join(host.playbookPackage,f.path))),f.sha256);
  receipt.manifestSha256=sha(fs.readFileSync(path.join(host.playbookPackage,'session-crew-manifest.json')));
  phase='private host';
  receipt.pids.push(await host.qualifyHome());
  receipt.pids.push(await host.start('playbooks'));
  await host.pluginState('active');
  drive=await connectPlaybookDrive(host);
  const manager=await host.createSession('Activation fixture text workflow manager');
  const worker=await host.createSession('Activation fixture text workflow worker');
  const outsider=await host.createSession('Activation fixture other text workflow manager');
  const mailbox=path.join(host.playbookDirectory,'mailbox.db');
  db=new DatabaseSync(mailbox);db.exec('PRAGMA busy_timeout=5000');
  assert.equal(db.prepare('PRAGMA main.user_version').get().user_version,2);
  db.prepare("INSERT INTO workers(session_id,name,manager,hired_at,status) VALUES(?,?,?,?,'active')")
    .run(worker.id,'fixture-writer',manager.id,Date.now());
  const mode=makeRunMode(db);mode.set('paused');
  const count=table=>Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
  const sizes=()=>['assignments','assignment_attempts','assignment_outbox','mail'].map(count);
  assert.deepEqual(sizes(),[0,0,0,0]);
  async function invoke(sessionID,name,input) {
    const text=`Synthetic text-workflow fixture ${randomUUID()}. Invoke ${name}.`;
    await host.playbookPrompt(sessionID,text);
    await drive.useTool(name,input);
    await drive.answer('Private fixture turn finished.');
    const limit=Date.now()+18_000;
    while(Date.now()<limit){
      const messages=await host.playbookMessages(sessionID);
      const index=messages.findIndex(row=>row.type==='user'&&row.text===text);
      if(index>=0){
        const newer=messages.slice(0,index).reverse();
        const idle=newer.findIndex(row=>row.type==='idle');
        if(idle>=0){
          const calls=newer.slice(0,idle).flatMap(row=>row.content??[]).filter(item=>item.type==='tool');
          const {actual,ambient}=qualifyFixtureToolCall(calls,name,input);
          assert.equal(ambient.length,0);
          receipt.toolCalls.push({sessionID,tool:name,messageID:messages[index].id,callID:actual.id,status:actual.state.status});
          return (actual.state.content??[]).map(p=>p.text??'').join('\n')||actual.state.error;
        }
      }
      await delay(125);
    }
    throw new Error(`No exact native tool receipt and idle for ${name}.`);
  }
  pass('actual OpenCode 2.2.5 loaded the stage without a public provider');

  phase='save and prepare';
  const save=(k,id,definition,expectedRevision=0)=>({kind:k,id,expectedRevision,definition});
  const team={label:'Catalogue writing team',roles:[{id:'writer',agent:'build'}]};
  const workflow={label:'Catalogue copy',steps:[{id:'draft',role:'writer',kind:'work',
    instructions:'Write one sentence about the fictional Cloud Garden notebook.',dependsOn:[],output:{kind:'text',label:'Catalogue line'}}],acceptance:'human'};
  for(const input of [save('team','catalogue-team',team),save('workflow','catalogue-copy',workflow)]){
    const saved=JSON.parse(await invoke(manager.id,'session_link_playbook_save',input));
    assert.equal(saved.id,input.id);assert.equal(saved.revision,1);assert.match(saved.digest,/^[a-f0-9]{64}$/);
  }
  const prepare={action:'prepare',team:{id:'catalogue-team',revision:1},workflow:{id:'catalogue-copy',revision:1},worker:worker.id,
    idempotency_key:'native-one-text-task',brief:'Keep it friendly and under 20 words.'};
  const prepared=JSON.parse(await invoke(manager.id,'session_link_playbook_run',prepare));
  assert(typeof prepared.runID==='string'&&prepared.runID.length>0);
  const lookup={action:'read',run_id:prepared.runID};
  const initial=JSON.parse(await invoke(manager.id,'session_link_playbook_run',lookup));
  assert.equal(initial.runID,prepared.runID);
  const revised={...workflow,steps:[{...workflow.steps[0],instructions:'This newer revision must not be sent by the existing run.'}]};
  const edit=JSON.parse(await invoke(manager.id,'session_link_playbook_save',save('workflow','catalogue-copy',revised,1)));
  assert.equal(edit.revision,2);
  assert.deepEqual(sizes(),[0,0,0,0]);
  pass('native save, prepare, read and later edit created no assignment, attempt, outbox or mail');

  phase='negative authorizations';
  mode.set('active');
  const bad=await invoke(outsider.id,'session_link_playbook_run',{action:'advance',run_id:prepared.runID});
  assert.equal(bad,'Error: No playbook run with that exact run ID belongs to this manager; no run state was returned or changed.');
  mode.set('paused');
  const advance={action:'advance',run_id:prepared.runID};
  assert(/paused/i.test(await invoke(manager.id,'session_link_playbook_run',advance)));
  assert.deepEqual(sizes(),[0,0,0,0]);
  pass('another native manager and paused dispatch could not create work');

  phase='dispatch';
  mode.set('active');
  const sent=JSON.parse(await invoke(manager.id,'session_link_playbook_run',advance));
  assert.equal(sent.runID,prepared.runID);
  const first=db.prepare('SELECT id,current_attempt_id,manager_session,worker_session,text FROM assignments').get();
  assert.equal(first.manager_session,manager.id);
  assert.equal(first.worker_session,worker.id);
  assert(first.text.includes(workflow.steps[0].instructions)&&first.text.includes(prepare.brief));
  assert(!first.text.includes(revised.steps[0].instructions));
  assert.deepEqual(sizes(),[1,1,1,1]);
  let mail;
  const limit=Date.now()+10_000;
  while(Date.now()<limit){mail=db.prepare('SELECT id,status,attempts,to_session FROM mail').get();if(mail?.status==='delivered')break;await delay(120);}
  assert.equal(mail.status,'delivered');assert.equal(mail.to_session,worker.id);assert.equal(mail.attempts,1);
  const inbox=new DatabaseSync(host.database,{readOnly:true});
  try{
    const msg=inbox.prepare('SELECT session_id,delivery FROM session_inbox WHERE id=?').get(`msg_session_link_${sha(mail.id)}`);
    assert.equal(msg.session_id,worker.id);assert.equal(msg.delivery,'queue');
  }finally{inbox.close();}
  await invoke(manager.id,'session_link_playbook_run',advance);
  assert.deepEqual(sizes(),[1,1,1,1]);
  assert.deepEqual(db.prepare('SELECT id,current_attempt_id,manager_session,worker_session,text FROM assignments').get(),first);
  assert.equal(db.prepare('SELECT attempts FROM mail WHERE id=?').get(mail.id).attempts,1);
  mode.set('paused');
  receipt.assignmentID=first.id;
  receipt.attemptID=first.current_attempt_id;
  pass('one explicit advance created one tracked task and exact native inbox item; repeat did not resend');
  phase='complete';
} finally {
  db?.close();drive?.close();await host.stop();host.assertOffline();
  for(const pid of receipt.pids)assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  receipt.complete=phase==='complete';receipt.phase=phase;
  fs.writeFileSync(path.join(root,'playbook-stage-qualification.json'),JSON.stringify(receipt,null,2)+'\n',{flag:'wx',flush:true});
  console.log(JSON.stringify({root,complete:receipt.complete,phase,checks:receipt.checks,toolCalls:receipt.toolCalls.length}));
}

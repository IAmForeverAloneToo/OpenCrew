// Native chat-to-ledger proof in the private Windows 2.2.5 synthetic service.
// The only writes outside OpenCode's tools are fixture worker enrolments and
// the terminal receipt in the owned qualification directory.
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
import { createOrganizationBudget } from '../src/messaging/organization/budget.js';

const queueQualification=process.argv.length===3&&process.argv[2]==='--queue';
const budgetQualification=process.argv.length===3&&process.argv[2]==='--budget';
const alertsQualification=process.argv.length===3&&process.argv[2]==='--alerts';
const scheduleQualification=process.argv.length===3&&process.argv[2]==='--schedule';
assert(process.argv.length===2||queueQualification||budgetQualification||alertsQualification||scheduleQualification,'Private organization qualification takes no live paths.');
const root=fs.mkdtempSync(path.join(process.env.LOCALAPPDATA,'Temp','opencode','sc-activation-qualification-'));
const host=createActivationNativeHarness(root);
const receipt={complete:false,synthetic:true,queueQualification,budgetQualification,alertsQualification,scheduleQualification,hostSha256:host.hostSha256,checks:[],toolCalls:[],pids:[]};
const sha=x=>createHash('sha256').update(x).digest('hex');
const pass=label=>{receipt.checks.push(label);console.log('PASS',label);};
let db,drive,phase='build';
try {
  const {manifest}=buildSessionCrew(host.playbookPackage,{playbookStage:true,organizationStage:true,
    organizationBudgetStage:budgetQualification||scheduleQualification,organizationAlertsStage:alertsQualification||scheduleQualification,
    organizationScheduleStage:scheduleQualification});
  assert.equal(manifest.profile,'playbook-stage');
  assert(!manifest.files.some(file=>/gui-experimental|SKILL\.md|decision-witness/.test(file.path)));
  for(const f of manifest.files) assert.equal(sha(fs.readFileSync(path.join(host.playbookPackage,f.path))),f.sha256);
  receipt.manifestSha256=sha(fs.readFileSync(path.join(host.playbookPackage,'session-crew-manifest.json')));
  phase='private native service';
  receipt.pids.push(await host.qualifyHome());
  receipt.pids.push(await host.start('playbooks'));
  await host.pluginState('active');
  drive=await connectPlaybookDrive(host);
  const roles={};
  for(const role of ['owner','delegate','outside','owner-worker','delegate-worker','outside-worker']) roles[role]=(await host.createSession(`Activation fixture organization ${role}`)).id;
  const {owner,delegate,outside}=roles;
  const mailbox=path.join(host.playbookDirectory,'mailbox.db');
  db=new DatabaseSync(mailbox);
  db.exec('PRAGMA busy_timeout=5000');
  assert.equal(db.prepare('PRAGMA main.user_version').get().user_version,2);
  const addWorker=db.prepare("INSERT INTO workers(session_id,name,manager,hired_at,status) VALUES(?,?,?,?,'active')");
  for(const [role,manager] of [['delegate',owner],['owner-worker',owner],['delegate-worker',delegate],['outside-worker',outside]]) {
    addWorker.run(roles[role],`fixture-${role}`,manager,Date.now());
  }

  async function invoke(sessionID,name,input) {
    const text=`Private organization fixture ${randomUUID()}. Invoke ${name}.`;
    await host.playbookPrompt(sessionID,text);
    await drive.useTool(name,input);
    await drive.answer('Private fixture turn finished.');
    return (await observe(sessionID,row=>row.type==='user'&&row.text===text,[{name,input}]))[0];
  }
  async function observe(sessionID,matches,expected) {
    const deadline=Date.now()+18_000;
    while(Date.now()<deadline){
      const messages=await host.playbookMessages(sessionID);
      const index=messages.findIndex(matches);
      if(index>=0){
        const newer=messages.slice(0,index).reverse();
        const idle=newer.findIndex(row=>row.type==='idle');
        if(idle>=0){
          const calls=newer.slice(0,idle).flatMap(row=>row.content??[]).filter(item=>item.type==='tool');
          assert.equal(calls.length,expected.length);
          return expected.map(({name,input},indexInTurn)=>{
            const {actual,ambient}=qualifyFixtureToolCall([calls[indexInTurn]],name,input);
            assert.equal(ambient.length,0);
            receipt.toolCalls.push({sessionID,tool:name,messageID:messages[index].id,callID:actual.id,
              inputSha256:sha(JSON.stringify(input)),status:actual.state.status});
            return (actual.state.content??[]).map(p=>p.text??'').join('\n')||actual.state.error;
          });
        }
      }
      await delay(125);
    }
    throw new Error(`Missing exact native tool receipt and idle for ${expected.map(call=>call.name).join(', ')}.`);
  }
  const goal=(actor,input)=>invoke(actor,'session_link_goal',input);
  const view=async(actor,input)=>JSON.parse(await goal(actor,input));
  const refused=text=>assert.match(text,/^(?:Error:|null$)/i);
  const rows=table=>db.prepare(`SELECT * FROM main.${table} ORDER BY rowid`).all();
  const workProof=()=>['workers','assignments','assignment_attempts','assignment_outbox','mail','crew_playbook_runs'].map(table=>sha(JSON.stringify(rows(table))));
  function inboxProof(){
    const native=new DatabaseSync(host.database,{readOnly:true});
    try { return native.prepare("SELECT id, session_id FROM session_inbox WHERE id GLOB 'msg_session_link_*' ORDER BY id").all(); }
    finally { native.close(); }
  }
  async function settleAssignments(expected){
    const deadline=Date.now()+10_000;
    while(Date.now()<deadline){
      const mail=rows('mail');
      if(mail.length===expected&&mail.every(row=>row.status==='delivered'&&row.attempts===1)){
        assert.deepEqual(inboxProof().map(row=>row.id).sort(),mail.map(row=>'msg_session_link_'+sha(row.id)).sort());
        return;
      }
      await delay(120);
    }
    throw new Error('Private assignment admission did not settle exactly once.');
  }
  async function restartSameMailbox(beforeStart,expected='active'){
    const priorPid=receipt.pids.at(-1);
    const physical=fs.lstatSync(mailbox,{bigint:true});
    drive?.close();drive=undefined;db.close();db=undefined;
    assert.equal(await host.stop(),priorPid);
    host.assertOffline();assert.throws(()=>process.kill(priorPid,0),{code:'ESRCH'});
    beforeStart?.(physical);
    const nextPid=await host.start('playbooks');assert.notEqual(nextPid,priorPid);receipt.pids.push(nextPid);
    await host.pluginState(expected);
    if(expected==='active')drive=await connectPlaybookDrive(host);
    db=new DatabaseSync(mailbox);db.exec('PRAGMA busy_timeout=5000');
    const reopened=fs.lstatSync(mailbox,{bigint:true});
    assert.equal(reopened.ino,physical.ino);assert.equal(reopened.dev,physical.dev);
  }
  if(scheduleQualification){
    phase='native schedule absent or paused';
    const {goalID:goal_id}=await view(owner,{action:'create',title:'Fictional scheduled work',brief:'One synthetic queue occurrence.',idempotency_key:'schedule-goal'});
    const {jobID:job_id}=JSON.parse(await invoke(owner,'session_link_queue',{
      action:'enqueue',goal_id,text:'Draft one fictional exhibit label on the private fixture.',idempotency_key:'schedule-first',
    }));
    const worker=roles['owner-worker'];
    const info=await host.sessionInfo(owner);
    const enrollment={occurrenceID:'sched_'+randomUUID(),projectID:info.projectID,directory:path.resolve(info.location.directory).toLowerCase(),
      goalID:goal_id,jobID:job_id,manager:owner,worker,dueAt:Date.now()};
    const noDispatch=()=>{
      assert.deepEqual(rows('crew_org_queue_claims'),[]);
      assert.deepEqual(rows('assignments'),[]);
      assert.deepEqual(rows('crew_org_budget_reservations'),[]);
      assert.deepEqual(rows('mail'),[]);assert.deepEqual(inboxProof(),[]);
    };
    makeRunMode(db).set('active');
    await delay(800);
    noDispatch();
    assert.equal(db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='crew_org_schedule_starts'").get(),undefined);
    makeRunMode(db).set('paused');
    const enrollmentFile=path.join(host.playbookDirectory,'organization-schedule-enrollment.json');
    const permitText=(physical,ino=String(physical.ino))=>JSON.stringify({version:1,mailboxIdentity:{dev:String(physical.dev),ino},enrollment})+'\n';
    await restartSameMailbox(physical=>{
      fs.writeFileSync(enrollmentFile,permitText(physical,'0'),{flag:'wx',flush:true});
    },'failed');
    noDispatch();
    assert.equal(db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='crew_org_schedule_starts'").get(),undefined);
    await restartSameMailbox(physical=>{
      const fixture=fs.lstatSync(enrollmentFile);
      assert(fixture.isFile()&&!fixture.isSymbolicLink()&&fixture.nlink===1);
      assert.equal(fs.readFileSync(enrollmentFile,'utf8'),permitText(physical,'0'));
      fs.writeFileSync(enrollmentFile,permitText(physical),{flag:'w',flush:true});
    });
    await delay(800);
    noDispatch();
    assert.deepEqual(rows('crew_org_schedule_starts'),[]);
    pass('no enrollment or a paused clock admitted nothing; a mismatched mailbox identity refused startup');

    phase='native schedule due and restart';
    makeRunMode(db).set('active');
    await settleAssignments(1);
    const starts=rows('crew_org_schedule_starts'), bindings=rows('crew_org_schedule_bindings');
    const claims=rows('crew_org_queue_claims'), reservations=rows('crew_org_budget_reservations');
    assert.equal(starts.length,1);assert.equal(bindings.length,1);assert.equal(claims.length,1);assert.equal(reservations.length,1);
    const [claim]=claims;
    assert.equal(claim.job_id,job_id);assert.equal(claim.manager_session,owner);assert.equal(claim.worker_session,worker);
    assert.equal(starts[0].occurrence_id,enrollment.occurrenceID);assert.equal(bindings[0].occurrence_id,enrollment.occurrenceID);
    assert.equal(bindings[0].run_key,claim.run_key);assert.equal(reservations[0].run_key,claim.run_key);
    assert.equal(rows('mail')[0].to_session,worker);assert.equal(rows('mail')[0].attempts,1);
    assert.equal(rows('assignment_outbox').length,1);
    pass('the opted-in clock admitted exactly one ordinary scoped queue claim and reused its budget reservation');
    const before=workProof(), inboxBefore=inboxProof();
    await restartSameMailbox();
    await delay(800);
    assert.deepEqual(rows('crew_org_schedule_starts'),starts);assert.deepEqual(rows('crew_org_schedule_bindings'),bindings);
    assert.deepEqual(rows('crew_org_queue_claims'),claims);assert.deepEqual(rows('crew_org_budget_reservations'),reservations);
    assert.deepEqual(workProof(),before);assert.deepEqual(inboxProof(),inboxBefore);
    makeRunMode(db).set('paused');
    receipt.scheduleProof={occurrenceID:enrollment.occurrenceID,goal_id,job_id,runKey:claim.run_key,worker,inboxID:inboxBefore[0].id};
    pass('same-file service restart retained the original occurrence and inbox ID without replay or worker wake');
    phase='complete';
  }else if(alertsQualification){
    phase='native passive queue notice';
    const {goalID:goal_id}=await view(owner,{action:'create',title:'Fictional alert proof',brief:'Synthetic notice fixture.',idempotency_key:'alert-goal'});
    await view(owner,{action:'delegate',goal_id,manager:delegate});
    const queue=(actor,input)=>invoke(actor,'session_link_queue',{goal_id,...input});
    const text='Synthetic task body that may not appear in a notice.';
    const {jobID:job_id}=JSON.parse(await queue(owner,{action:'enqueue',text,idempotency_key:'alert-first'}));
    const alert=(actor,action)=>invoke(actor,'session_link_queue_alert',{action,goal_id,job_id});
    assert.equal(JSON.parse(await alert(owner,'read')),null);
    assert.equal(JSON.parse(await alert(owner,'inspect')),null);
    assert.deepEqual(rows('crew_org_queue_alerts'),[]);
    makeRunMode(db).set('active');
    const worker=roles['owner-worker'];
    const claimed=JSON.parse(await queue(owner,{action:'claim',job_id,worker}));
    await settleAssignments(1);
    const nativeID='msg_session_link_'+sha(rows('mail')[0].id);
    const picked={attempt_id:claimed.attemptID,state:'picked_up'};
    await host.playbookPromote(worker,nativeID);
    await drive.useTool('session_link_report',picked);
    await drive.answer('The synthetic label draft remains unfinished.');
    await observe(worker,row=>row.type==='synthetic'&&row.id===nativeID,[{name:'session_link_report',input:picked}]);
    const native=await host.sessionInfo(worker);
    const assignment=db.prepare('SELECT id,status,updated_at FROM main.assignments WHERE id=?').get(claimed.assignmentID);
    assert.equal(assignment.status,'picked_up');
    assert(Number.isSafeInteger(native.time.idle)&&native.time.idle>=assignment.updated_at&&(!native.time.busy||native.time.busy<native.time.idle));
    const before={work:workProof(),inbox:inboxProof(),workerMessages:sha(JSON.stringify(await host.playbookMessages(worker)))};
    await delay(Math.max(1, assignment.updated_at+300-Date.now()));
    assert.equal(JSON.parse(await alert(owner,'read')),null,'read alone must not make an alert');
    assert.equal(JSON.parse(await alert(delegate,'inspect')),null,'delegation cannot inspect another claimer’s notices');
    assert.equal(JSON.parse(await alert(outside,'read')),null);
    pass('an exact current attempt was admitted and picked up; read-only and unrelated observers created no notice');
    const one=JSON.parse(await alert(owner,'inspect'));
    assert.equal(one.reason,'worker-idle-no-progress');
    assert.equal(one.goalID,goal_id);assert.equal(one.jobID,job_id);
    assert.equal(one.assignmentID,claimed.assignmentID);assert.equal(one.attemptID,claimed.attemptID);
    assert(Number.isSafeInteger(one.observedAt)&&one.observedAt>=assignment.updated_at+250);
    assert(typeof one.nextAction==='string'&&one.nextAction.length>0);
    assert(!JSON.stringify(one).includes(text));
    assert.deepEqual(JSON.parse(await alert(owner,'inspect')),one);
    assert.deepEqual(JSON.parse(await alert(owner,'read')),one);
    const notices=rows('crew_org_queue_alerts');assert.equal(notices.length,1);
    const unchanged=async()=>{
      assert.deepEqual(workProof(),before.work);assert.deepEqual(inboxProof(),before.inbox);
      assert.equal(sha(JSON.stringify(await host.playbookMessages(worker))),before.workerMessages);
    };
    await unchanged();
    pass('inspection recorded one useful exact-attempt notice without a dispatch, mailbox event or worker turn');
    makeRunMode(db).set('paused');
    await restartSameMailbox();
    assert.deepEqual(JSON.parse(await alert(owner,'read')),one);
    assert.deepEqual(JSON.parse(await alert(owner,'inspect')),one);
    assert.deepEqual(rows('crew_org_queue_alerts'),notices);
    await unchanged();
    receipt.alertProof={notice:one,worker};
    pass('the same passive notice survived service restart without reposting or waking anyone');
    phase='complete';
  }else if(budgetQualification){
    phase='native budget qualification';
    const {projectID}=await host.sessionInfo(owner);
    const getBudget=()=>{
      const handle=new DatabaseSync(mailbox,{readOnly:true});
      try {
        return createOrganizationBudget({db:handle,projectID,limitUnits:10,estimateUnits:7,
          lookupAssignment(){throw new Error('This is a read-only budget projection.');}}).read();
      } finally {handle.close();}
    };
    const {goalID:goal_id}=await view(owner,{action:'create',title:'Synthetic budget fixture',brief:'Short fictional exhibit labels.',idempotency_key:'budget-goal'});
    await view(owner,{action:'delegate',goal_id,manager:delegate});
    const queue=(actor,input)=>invoke(actor,'session_link_queue',{goal_id,...input});
    const first=JSON.parse(await queue(owner,{action:'enqueue',text:'Write a fictional introduction.',idempotency_key:'budget-first'}));
    const second=JSON.parse(await queue(delegate,{action:'enqueue',text:'Write a fictional caption.',idempotency_key:'budget-second'}));
    assert.equal(first.state,'queued');assert.equal(second.state,'queued');
    assert.equal(rows('crew_org_queue_slot_policy')[0].max_slots,2);
    assert.deepEqual(rows('mail'),[]);
    const blank=getBudget();
    assert.equal(blank.availableUnits,10);assert.equal(blank.unsettledCount,0);
    makeRunMode(db).set('active');
    const ownClaim=JSON.parse(await queue(owner,{action:'claim',job_id:first.jobID,worker:roles['owner-worker']}));
    assert.equal(ownClaim.slotHeld,true);
    await settleAssignments(1);
    const spent=getBudget();
    assert.equal(spent.availableUnits,3);
    assert.equal(spent.outstandingEstimateUnits,7);
    assert.equal(spent.recordedActualUnits,0);
    assert.equal(spent.unsettledCount,1);
    pass('the first native queue dispatch reserved seven estimated units and recorded no observed usage');
    const before=workProof(), inboxBefore=inboxProof();
    const claims=rows('crew_org_queue_claims');
    assert.equal(claims.length,1);
    const next={action:'claim',job_id:second.jobID,worker:roles['delegate-worker']};
    assert.match(await queue(delegate,next),/^Error:.*budget/i);
    const listed=JSON.parse(await queue(delegate,{action:'list'}));
    assert.equal(listed.items.find(row=>row.jobID===second.jobID).state,'queued');
    assert.deepEqual(rows('crew_org_queue_claims'),claims);
    assert.deepEqual(getBudget(),spent);
    assert.deepEqual(workProof(),before);assert.deepEqual(inboxProof(),inboxBefore);
    pass('an eligible different worker had capacity but insufficient budget; the second claim, slot and mail were not recorded');
    await restartSameMailbox();
    assert.deepEqual(getBudget(),spent);
    assert.match(await queue(delegate,next),/^Error:.*budget/i);
    assert.deepEqual(rows('crew_org_queue_claims'),claims);
    assert.deepEqual(workProof(),before);assert.deepEqual(inboxProof(),inboxBefore);
    makeRunMode(db).set('paused');
    receipt.budgetProof={jobIDs:[first.jobID,second.jobID],heldAttemptID:ownClaim.attemptID,budget:spent};
    pass('restart preserved the exact unknown reservation and one inbox admission, without replaying work');
    phase='complete';
  }else if(queueQualification){
    phase='queue preparation';
    const token=await view(owner,{action:'create',title:'Synthetic label queue',brief:'Two short benign labels.',idempotency_key:'fixture-queue-goal'});
    const goal_id=token.goalID;
    await view(owner,{action:'delegate',goal_id,manager:delegate});
    const callQueue=(id,input)=>invoke(id,'session_link_queue',{goal_id,...input});
    const queued=async (id,input)=>JSON.parse(await callQueue(id,input));
    const prepare=(key,text)=>queued(owner,{action:'enqueue',idempotency_key:key,text});
    const first=await prepare('first','Write one fictional gallery label.');
    const second=await prepare('second','Write a second fictional gallery label.');
    assert.deepEqual(await prepare('first','Write one fictional gallery label.'),first);
    assert.equal(first.state,'queued');assert.equal(second.state,'queued');
    const winner={action:'claim',job_id:first.jobID,worker:roles['owner-worker']};
    const contender={action:'claim',job_id:first.jobID,worker:roles['delegate-worker']};
    const secondClaim={...contender,job_id:second.jobID};
    makeRunMode(db).set('paused');
    assert.match(await callQueue(owner,winner),/paused/i);
    refused(await callQueue(outside,{action:'claim',job_id:first.jobID,worker:roles['outside-worker']}));
    assert.deepEqual(rows('mail'),[]);
    makeRunMode(db).set('active');
    pass('creating and reading queued drafts sent nothing; pause and unrelated manager could not claim work');

    phase='queue claim and restart';
    const won=await queued(owner,winner);
    await settleAssignments(1);
    assert(won.slotHeld);
    await callQueue(delegate,contender);
    await callQueue(delegate,secondClaim);
    const nativeID=id=>'msg_session_link_'+sha(id);
    const before=workProof(),inboxBefore=inboxProof();
    assert.equal(inboxBefore.length,1);
    assert.equal(rows('assignments').length,1);
    await restartSameMailbox();
    const {items}=await queued(owner,{action:'list'});
    const known=items.find(item=>item.jobID===first.jobID);
    assert.equal(known.state,'admitted');assert.equal(known.slotHeld,true);
    assert.equal(known.assignmentID,rows('assignments')[0].id);
    assert.equal(known.attemptID,rows('assignments')[0].current_attempt_id);
    assert.match(await callQueue(owner,{action:'reconcile',job_id:first.jobID}),/slot was not released/i);
    await callQueue(delegate,secondClaim);
    assert.deepEqual(workProof(),before);assert.deepEqual(inboxProof(),inboxBefore);
    pass('two managers could not create a second claim or exhaust capacity twice; restart preserved the exact one admission and held slot');

    phase='queue submission and next capacity';
    const worker=roles['owner-worker'];
    const assignmentMail=rows('mail')[0];
    const message=nativeID(assignmentMail.id);
    const picked={attempt_id:known.attemptID,state:'picked_up'};
    const submitted={attempt_id:known.attemptID,state:'submitted',text:'A fictional label: Blue glass bowl.'};
    await host.playbookPromote(worker,message);
    await drive.useTool('session_link_report',picked);
    await drive.useTool('session_link_report',submitted);
    await drive.answer('Fictional label submitted.');
    await observe(worker,row=>row.type==='synthetic'&&row.id===message,[{name:'session_link_report',input:picked},{name:'session_link_report',input:submitted}]);
    const report=db.prepare("SELECT id,created_at,text FROM main.assignment_reports WHERE attempt_id=? AND state='submitted' AND applied=1").get(known.attemptID);
    assert.equal(report?.text,submitted.text);
    const native=await host.sessionInfo(worker);
    assert(Number.isSafeInteger(native.time.idle)&&native.time.idle>=report.created_at&&(!native.time.busy||native.time.busy<native.time.idle));
    let notice;
    const deadline=Date.now()+10_000;
    while(Date.now()<deadline){
      notice=rows('mail').find(row=>row.id!==assignmentMail.id&&row.to_session===owner&&row.status==='delivered');
      if(notice)break;
      await delay(120);
    }
    assert(notice);
    const noticeID=nativeID(notice.id);
    await host.playbookPromote(owner,noticeID);
    await drive.answer('The receipt was read without claiming new work.');
    await observe(owner,row=>row.type==='synthetic'&&row.id===noticeID,[]);
    const release={action:'reconcile',job_id:first.jobID};
    const released=await queued(owner,release);
    assert.equal(released.state,'released');assert.equal(released.slotHeld,false);
    assert.deepEqual(await queued(owner,release),released);
    const next=await queued(delegate,secondClaim);
    assert.equal(next.slotHeld,true);
    assert.equal(rows('assignments').length,2);
    const ids=rows('mail').map(row=>row.id);
    assert.equal(ids.length,3);
    assert.equal(new Set(ids).size,3);
    assert(rows('mail').every(row=>row.status==='delivered'&&row.attempts===1));
    assert.deepEqual(inboxProof().map(row=>row.id),[nativeID(ids.at(-1))]);
    const nativeDB=new DatabaseSync(host.database,{readOnly:true});
    try {
      const persisted=nativeDB.prepare('SELECT session_id,type FROM main.session_message WHERE id=?');
      assert.deepEqual({...persisted.get(message)},{session_id:worker,type:'synthetic'});
      assert.deepEqual({...persisted.get(noticeID)},{session_id:owner,type:'synthetic'});
      assert.equal(persisted.get(nativeID(ids.at(-1))),undefined);
    } finally {nativeDB.close();}
    makeRunMode(db).set('paused');
    receipt.queueProof={goal_id,jobIDs:[first.jobID,second.jobID],originalAttempt:known.attemptID,reportID:report.id,nativeIdle:native.time.idle};
    pass('exact applied submission and native idle released one slot; only then did the next manager claim and admit the other job');
    phase='complete';
  }else{
  phase='goal founding and grant';
  const create={action:'create',title:'Collect public exhibit label drafts',brief:'Synthetic organization fixture; no exhibit is being published.',idempotency_key:'fixture-goal'};
  const initial=await view(owner,create);
  assert.match(initial.goalID,/^goal_[a-f0-9-]+$/);
  const goal_id=initial.goalID;
  assert.equal(initial.ownerSessionID,owner);
  assert.deepEqual(await view(owner,create),initial);
  refused(await goal(owner,{...create,title:'Different goal'}));
  const read={action:'read',goal_id};
  const absentBefore=await goal(outside,read);
  const absentUnknown=await goal(outside,{...read,goal_id:'goal_00000000-0000-4000-8000-000000000000'});
  assert.equal(absentBefore,absentUnknown);
  assert.equal(JSON.parse(absentBefore),null);
  assert.equal(await view(delegate,read),null);
  refused(await goal(owner,{action:'delegate',goal_id,manager:outside}));
  const firstGrant=await view(owner,{action:'delegate',goal_id,manager:delegate});
  assert.match(firstGrant.grantID,/^grant_[a-f0-9-]+$/);
  assert.equal(firstGrant.managerSessionID,delegate);
  assert.equal(firstGrant.active,true);
  refused(await goal(delegate,{action:'delegate',goal_id,manager:roles['delegate-worker']}));
  assert.equal((await view(delegate,read)).goal.goalID,goal_id);
  assert.deepEqual((await view(delegate,read)).grants,[]);
  assert.deepEqual(rows('mail'),[]);
  pass('a manager shared one exact goal with their own active delegate without waking anyone or granting onward delegation');

  phase='real tracked work';
  const assign=(actor,worker,key)=>invoke(actor,'session_link_assign',{worker,text:'Collect a synthetic exhibit label draft.',idempotency_key:key});
  refused(await assign(owner,roles['delegate-worker'],'must-not-send'));
  for(const [actor,worker,key] of [[owner,roles['owner-worker'],'owner-draft'],[delegate,roles['delegate-worker'],'delegate-draft'],[outside,roles['outside-worker'],'outside-draft']]){
    assert(!/^Error:/i.test(await assign(actor,worker,key)));
  }
  await settleAssignments(3);
  const own=(actor)=>{const a=rows('assignments').filter(row=>row.manager_session===actor);assert.equal(a.length,1);return a[0].id;};
  const [ownerWork,delegateWork,outsideWork]=[owner,delegate,outside].map(own);
  const team={label:'Synthetic label team',roles:[{id:'writer',agent:'build'}]};
  const definition={label:'Synthetic exhibit label',acceptance:'human',steps:[{id:'draft',role:'writer',kind:'work',instructions:'Draft one fictional exhibit label.',dependsOn:[],output:{kind:'text',label:'label'}}]};
  for(const [kind,id,data] of [['team','label-team',team],['workflow','label-flow',definition]]){
    assert.equal(JSON.parse(await invoke(delegate,'session_link_playbook_save',{kind,id,definition:data,expectedRevision:0})).revision,1);
  }
  const run=JSON.parse(await invoke(delegate,'session_link_playbook_run',{action:'prepare',team:{id:'label-team',revision:1},workflow:{id:'label-flow',revision:1},
    worker:roles['delegate-worker'],idempotency_key:'fixture-label-run',brief:'No work is sent for link verification.'}));
  assert.match(run.runID,/^pbrun_/);
  const before=workProof(), inboxBefore=inboxProof();
  const link=(actor,kind,id)=>goal(actor,{action:'link',goal_id,kind,id});
  refused(await link(outside,'assignment',outsideWork));
  refused(await link(delegate,'assignment',ownerWork));
  refused(await link(owner,'assignment',delegateWork));
  refused(await link(owner,'run',run.runID));
  for(const [actor,kind,id] of [[owner,'assignment',ownerWork],[delegate,'assignment',delegateWork],[delegate,'run',run.runID]]){
    const result=JSON.parse(await link(actor,kind,id));
    assert.deepEqual(result,{kind,id,managerSessionID:actor});
    assert.deepEqual(JSON.parse(await link(actor,kind,id)),result);
  }
  const visible=await view(owner,read);
  assert.equal(visible.links.length,3);
  const delegateView=await view(delegate,read);
  assert.deepEqual(delegateView.links.map(row=>row.id).sort(),[delegateWork,run.runID].sort());
  assert.deepEqual(delegateView.grants,[]);
  assert.deepEqual(workProof(),before);
  assert.deepEqual(inboxProof(),inboxBefore);
  pass('both managers linked only their own exact work, with bounded visibility; goal actions did not send, move, or alter native work');

  phase='restart and revoke';
  await restartSameMailbox();
  assert.deepEqual(await view(delegate,read),delegateView);
  assert.deepEqual(await view(owner,read),visible);
  const revoke={action:'revoke',goal_id,grant_id:firstGrant.grantID};
  refused(await goal(delegate,revoke));
  assert.equal((await view(owner,revoke)).active,false);
  assert.equal(await view(delegate,read),null);
  const renewed=await view(owner,{action:'delegate',goal_id,manager:delegate});
  assert.notEqual(renewed.grantID,firstGrant.grantID);
  await goal(owner,revoke);
  assert.deepEqual(await view(delegate,read),delegateView);
  assert.deepEqual(workProof(),before);
  assert.deepEqual(inboxProof(),inboxBefore);
  await invoke(owner,'session_link_fire',{worker:delegate});
  assert.notEqual(db.prepare('SELECT status FROM main.workers WHERE session_id=?').get(delegate).status,'active');
  assert.equal(await view(delegate,read),null);
  assert.equal((await view(owner,read)).links.length,3);
  assert.deepEqual(inboxProof(),inboxBefore);
  receipt.goalID=goal_id;receipt.grantIDs=[firstGrant.grantID,renewed.grantID];receipt.workIDs=[ownerWork,delegateWork,run.runID];
  pass('same-file restart preserved grants and links; revocation and retirement closed access, while a stale revoke did not touch the new grant');
  phase='complete';
  }
} finally {
  db?.close();drive?.close();await host.stop();host.assertOffline();
  for(const pid of receipt.pids) assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  receipt.complete=phase==='complete';receipt.phase=phase;
  fs.writeFileSync(path.join(root,'organization-qualification.json'),JSON.stringify(receipt,null,2)+'\n',{flag:'wx',flush:true});
  console.log(JSON.stringify({root,complete:receipt.complete,phase,checks:receipt.checks.length,toolCalls:receipt.toolCalls.length}));
}

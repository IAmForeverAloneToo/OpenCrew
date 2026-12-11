import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { manager, queueHarness, secondWorker, worker } from './session-crew-organization-queue-fixture.mjs';
import { makeRunMode } from '../src/messaging/run-mode.js';

const helper=new URL('./session-crew-organization-queue-fixture.mjs',import.meta.url).href;
const tables=['assignments','assignment_attempts','assignment_outbox','mail'];
const snapshot=db=>tables.map(table=>db.prepare(`SELECT * FROM main.${table} ORDER BY rowid`).all());

for(const budgeted of [false,true])for(const mode of ['claim-only','assignment-committed'])test(`queue ${mode} hard exit ${budgeted?'retains budget and ':''}holds capacity without a second send`, {skip:process.platform!=='win32'}, async t=>{
  const settings=budgeted?{budgetPolicy:{limitUnits:10,estimateUnits:7},maxSlots:2}:{};
  const base=path.join(process.env.LOCALAPPDATA,'Temp','opencode');
  const root=fs.mkdtempSync(path.join(base,'crew-org-queue-crash-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const target=path.join(root,'mailbox.db');
  let first,second,goal_id;
  const fresh=new DatabaseSync(target);
  try {
    const {goals,queue}=queueHarness(fresh,{seed:true,...settings});
    ({goalID:goal_id}=await goals.create({title:'Synthetic queue crash test',brief:'No publishing.',idempotency_key:'test'},manager));
    first=await queue.enqueue({goal_id,idempotency_key:'first',text:'One fictional label.'},manager);
    second=await queue.enqueue({goal_id,idempotency_key:'next',text:'A second fictional label.'},manager);
    assert.deepEqual(snapshot(fresh).map(rows=>rows.length),[0,0,0,0]);
  } finally {fresh.close();}
  const physical=fs.lstatSync(target,{bigint:true});
  const child=spawnSync(process.execPath,['--input-type=module','-'],{timeout:12000,encoding:'utf8',input:`
    import fs from 'node:fs';import path from 'node:path';import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';
    import {manager,worker,queueHarness} from ${JSON.stringify(helper)};
    const file=${JSON.stringify(target)};
    const st=fs.lstatSync(file,{bigint:true});
    assert.equal(path.basename(file),'mailbox.db');
    assert.match(path.basename(path.dirname(file)),/^crew-org-queue-crash-.+$/);
    assert.equal(fs.realpathSync(file).toLowerCase(),file.toLowerCase());
    assert(st.isFile()&&st.nlink===1n&&st.dev===${physical.dev}n&&st.ino===${physical.ino}n);
    const db=new DatabaseSync(file);
    const counts=()=>${JSON.stringify(tables)}.map(table=>db.prepare('SELECT count(*) AS n FROM main.'+table).get().n);
    const verify=(expect,code)=>{
      assert.equal(db.isTransaction,false);assert.deepEqual(counts(),expect);
      if(budget){const record=budget.read();assert.equal(record.outstandingEstimateUnits,7);assert.equal(record.unsettledCount,1);}
      process.exit(code);
    };
    const options=${JSON.stringify(mode)}==='claim-only'?{beforeSubmit:()=>verify([0,0,0,0],60)}:{afterCommit:()=>verify([1,1,1,1],61)};
    const {queue,budget}=queueHarness(db,{...options,...${JSON.stringify(settings)}});
    await queue.claim(${JSON.stringify({goal_id,job_id:first.jobID,worker})},manager);
    process.exit(62);
  `});
  const committed=mode==='assignment-committed';
  assert.equal(child.signal,null);
  assert.equal(child.status,committed?61:60,child.stderr);
  const current=fs.lstatSync(target,{bigint:true});
  assert.equal(current.ino,physical.ino);
  assert.equal(current.dev,physical.dev);
  const reopened=new DatabaseSync(target);
  try {
    const before=snapshot(reopened);
    assert.deepEqual(before.map(rows=>rows.length),committed?[1,1,1,1]:[0,0,0,0]);
    const {queue,budget}=queueHarness(reopened,{submitForbidden:true,...settings});
    const check={goal_id,job_id:first.jobID};
    const [view]= (await queue.list({goal_id},manager)).items.filter(item=>item.jobID===first.jobID);
    assert.equal(view.slotHeld,true);
    if(committed){
      assert.equal(view.assignmentID,before[0][0].id);
      assert.equal(view.attemptID,before[1][0].id);
      assert.equal(before[3][0].attempts,0);
    }else{
      assert.equal(view.state,'attention');
      assert(!Object.hasOwn(view,'assignmentID'));
    }
    await assert.rejects(queue.reconcile(check,manager),{code:'ORG_QUEUE_RELEASE_UNPROVEN'});
    await assert.rejects(queue.claim({...check,worker},manager),{code:'ORG_QUEUE_JOB_ALREADY_CLAIMED'});
    if(budget){
      const priorBudget=budget.read();
      assert.equal(priorBudget.unsettledCount,1);
      assert.equal(priorBudget.outstandingEstimateUnits,7);
      assert.equal(priorBudget.availableUnits,3);
      await assert.rejects(queue.claim({goal_id,job_id:second.jobID,worker:secondWorker},manager),/budget/i);
      assert.deepEqual(budget.read(),priorBudget);
      assert.equal(reopened.prepare('SELECT count(*) AS n FROM main.crew_org_queue_claims').get().n,1);
    }else try {
      const next=await queue.claim({goal_id,job_id:second.jobID,worker},manager);
      assert.equal(next.slotHeld,false);
    } catch (error) {
      assert.match(error.message,/slot|already.*worker|capacity/i);
    }
    assert.deepEqual(snapshot(reopened),before);
  } finally {reopened.close();}
});

test('real adapter commit guard refuses a within-project worker move after reservation',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let moved=false;
  const {goals,queue}=queueHarness(db,{
    seed:true,beforeSubmit:()=>{moved=true;},
    readNative:(id,normal)=>id===worker&&moved?{...normal,location:{directory:'C:/another-synthetic-location'}}:normal,
  });
  const {goalID:goal_id}=await goals.create({title:'Worker locality',brief:'Same project with two locations.',idempotency_key:'locality'},manager);
  const job=await queue.enqueue({goal_id,idempotency_key:'work',text:'Synthetic task.'},manager);
  await assert.rejects(queue.claim({goal_id,job_id:job.jobID,worker},manager),{code:'ORG_QUEUE_DISPATCH_UNQUALIFIED'});
  const [claim]=(await queue.list({goal_id},manager)).items;
  assert.equal(moved,true);
  assert.equal(claim.state,'attention');
  assert.equal(claim.slotHeld,true);
  assert.deepEqual(snapshot(db).map(rows=>rows.length),[0,0,0,0]);
});

test('pause then resume during native preflight invalidates the old invocation before reservation',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let switched=false;
  const {goals,queue}=queueHarness(db,{
    seed:true,
    readNative:(id,normal)=>{
      if(id===worker&&!switched){
        const mode=makeRunMode(db);mode.set('paused');mode.set('active');switched=true;
      }
      return normal;
    },
  });
  const {goalID:goal_id}=await goals.create({title:'Pause during lookup',brief:'Synthetic.',idempotency_key:'pause'},manager);
  const job=await queue.enqueue({goal_id,idempotency_key:'work',text:'Synthetic task.'},manager);
  const input={goal_id,job_id:job.jobID,worker};
  await assert.rejects(queue.claim(input,manager),/epoch|changed/i);
  assert.equal(switched,true);
  assert.deepEqual(snapshot(db).map(rows=>rows.length),[0,0,0,0]);
  assert.deepEqual((await queue.list({goal_id},manager)).items,[job]);
  const explicit=await queue.claim(input,manager);
  assert(explicit.slotHeld);
  assert.deepEqual(snapshot(db).map(rows=>rows.length),[1,1,1,1]);
});

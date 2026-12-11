import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { manager, queueHarness, scope, secondWorker, worker } from '../../scripts/opencrew-organization-queue-fixture.mjs';
import { projectHasOrganizationBudget } from '../../src/messaging/organization/budget.js';
import { attachOrganizationStage } from '../../src/messaging/organization/stage-host.js';
import { TMP_ROOT } from '../helpers.js';

const policy = Object.freeze({limitUnits:10,estimateUnits:7});
const tally = db => ['crew_org_queue_claims','assignments','assignment_attempts','assignment_outbox','mail']
  .map(table => db.prepare(`SELECT count(*) AS n FROM main.${table}`).get().n);

async function plan(h) {
  const {goalID:goal_id}=await h.goals.create({title:'Fictional label project',brief:'Synthetic queue test.',idempotency_key:'labels'},manager);
  const [first,second]=await Promise.all(['first','second'].map(key=>h.queue.enqueue({goal_id,text:`Draft the ${key} label.`,idempotency_key:key},manager)));
  return {goal_id,first,second};
}

test('budget-denied queue claim rolls back the claim, its slot and every dispatch row',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const h=queueHarness(db,{seed:true,budgetPolicy:policy,maxSlots:2});
  const {goal_id,first,second}=await plan(h);
  assert.equal(h.budget.read().availableUnits,10);
  const firstClaim=await h.queue.claim({goal_id,job_id:first.jobID,worker},manager);
  const before=h.budget.read();
  assert.equal(before.outstandingEstimateUnits,7);
  assert.equal(before.availableUnits,3);
  assert.equal(before.unsettledCount,1);
  assert.deepEqual(tally(db),[1,1,1,1,1]);
  const contender={goal_id,job_id:second.jobID,worker:secondWorker};
  await assert.rejects(h.queue.claim(contender,manager),/budget/i);
  assert.deepEqual(tally(db),[1,1,1,1,1]);
  assert.deepEqual(h.budget.read(),before);
  assert.deepEqual((await h.queue.list({goal_id},manager)).items.find(row=>row.jobID===second.jobID),second);
  // A measured zero is an observation, not an assumption. It is supplied
  // by this trusted test fixture, never by a worker or claim argument.
  const {run_key:runKey}=db.prepare('SELECT run_key FROM main.crew_org_queue_claims WHERE job_id=?').get(first.jobID);
  h.budget.recordUsage({runKey,assignmentID:firstClaim.assignmentID,attemptID:firstClaim.attemptID,sourceID:'fixture-observation-1',actualUnits:0});
  assert.equal(h.budget.read().unsettledCount,0);
  assert.equal(h.budget.read().availableUnits,10);
  assert.equal((await h.queue.claim(contender,manager)).slotHeld,true);
  assert.deepEqual(tally(db),[2,2,2,2,2]);
});

test('simultaneous claims on separate controllers cannot spend the same last units', {
  skip:process.platform!=='win32', timeout:10000,
},async ()=>{
  const root=mkdtempSync(join(TMP_ROOT, 'crew-budget-contention-'));
  const file=join(root,'mailbox.db');
  const left=new DatabaseSync(file);
  let right;
  const entered=Promise.withResolvers(), resume=Promise.withResolvers();
  let submitting=false, pending;
  try {
    const a=queueHarness(left,{seed:true,budgetPolicy:policy,maxSlots:2,
      beforeSubmit(){submitting=true;},
      async readNative(id,info){
        if(submitting && id===manager){entered.resolve();await resume.promise;}
        return info;
      },
    });
    const {goal_id,first,second}=await plan(a);
    right=new DatabaseSync(file);
    const b=queueHarness(right,{budgetPolicy:policy,maxSlots:2});
    pending=a.queue.claim({goal_id,job_id:first.jobID,worker},manager);
    await Promise.race([entered.promise,pending.then(()=>{throw new Error('The first claim did not encounter the submit barrier.');})]);
    assert.deepEqual(tally(right),[1,0,0,0,0],'the first reservation is durable before any assignment commit');
    assert.equal(b.budget.read().availableUnits,3);
    const input={goal_id,job_id:second.jobID,worker:secondWorker};
    await assert.rejects(b.queue.claim(input,manager),/budget/i);
    assert.deepEqual(tally(right),[1,0,0,0,0],'the refused competitor recorded neither a claim nor an assignment');
    resume.resolve();
    assert.equal((await pending).slotHeld,true);
    assert.deepEqual(tally(right),[1,1,1,1,1]);
    assert.equal(b.budget.read().outstandingEstimateUnits,7);
  } finally {
    resume.resolve();
    if(pending) await pending.catch(()=>{});
    right?.close();left.close();rmSync(root,{recursive:true,force:true});
  }
});

test('crossing a newly installed budget policy inside submit cannot dispatch from a stale unbudgeted controller',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  let budget;
  const h=queueHarness(db,{seed:true,maxSlots:2,beforeSubmit(){budget=h.makeBudget(policy,true);}});
  const {goal_id,first,second}=await plan(h);
  await assert.rejects(h.queue.claim({goal_id,job_id:first.jobID,worker},manager),/budget/i);
  assert.deepEqual(tally(db),[1,0,0,0,0]);
  assert.equal(budget.read().availableUnits,10);
  assert.throws(()=>queueHarness(db,{maxSlots:2}),/budget/i);
  const exact=queueHarness(db,{budgetPolicy:policy,maxSlots:2});
  assert.equal((await exact.queue.claim({goal_id,job_id:second.jobID,worker:secondWorker},manager)).slotHeld,true);
  assert.deepEqual(tally(db),[2,1,1,1,1]);
  assert.equal(exact.budget.read().outstandingEstimateUnits,7);
});

test('an exact worker submission can free capacity without treating unknown cost as zero',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const h=queueHarness(db,{seed:true,budgetPolicy:policy,maxSlots:1,inspectIdle:async()=>true});
  const {goal_id,first,second}=await plan(h);
  const {attemptID}=await h.queue.claim({goal_id,job_id:first.jobID,worker},manager);
  const tool=h.assignment.tools.find(row=>row.name==='opencrew_report');
  await tool.execute({attempt_id:attemptID,state:'picked_up'},{sessionID:worker,messageID:'msg_pick',id:'call_pick'});
  await tool.execute({attempt_id:attemptID,state:'submitted',text:'Synthetic label ready.'},{sessionID:worker,messageID:'msg_done',id:'call_done'});
  assert.equal((await h.queue.reconcile({goal_id,job_id:first.jobID},manager)).slotHeld,false);
  const unknown=h.budget.read();
  assert.equal(unknown.unsettledCount,1);
  assert.equal(unknown.outstandingEstimateUnits,7);
  await assert.rejects(h.queue.claim({goal_id,job_id:second.jobID,worker:secondWorker},manager),/budget/i);
  assert.deepEqual(h.budget.read(),unknown);
  assert.equal(db.prepare('SELECT count(*) AS n FROM main.crew_org_queue_claims').get().n,1);
});

// The shared fixture scope uses a Windows project directory.
test('private stage refuses converting a project between budget variants before writes',{skip:process.platform!=='win32'},t=>{
  for(const budgetOn of [false,true]){
    const db=new DatabaseSync(':memory:');t.after(()=>db.close());
    queueHarness(db,{seed:true,maxSlots:budgetOn?2:1,budgetPolicy:budgetOn?policy:null});
    const args={db,getSessionInfo(){throw new Error('Stage preflight must not look up a session.');},
      context:{location:{directory:scope.directory,project:{id:scope.projectID}}}};
    const before=db.prepare('SELECT total_changes() AS n').get().n;
    const objects=db.prepare('SELECT name,sql FROM main.sqlite_schema ORDER BY name').all();
    assert.throws(()=>attachOrganizationStage(args,{qualifyBudget:!budgetOn}),/cannot change an existing project/);
    assert.deepEqual(db.prepare('SELECT name,sql FROM main.sqlite_schema ORDER BY name').all(),objects);
    assert.equal(db.prepare('SELECT total_changes() AS n').get().n,before);
    assert.equal(projectHasOrganizationBudget(db,scope.projectID),budgetOn);
  }
});

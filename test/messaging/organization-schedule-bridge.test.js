import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { manager, queueHarness, scope, secondWorker, worker } from '../../scripts/opencrew-organization-queue-fixture.mjs';
import { getOrganizationScheduledClaim } from '../../src/messaging/organization/queue.js';
import { createOrganizationSchedules } from '../../src/messaging/organization/schedules.js';
import { makeRunMode } from '../../src/messaging/run-mode.js';
import { TMP_ROOT } from '../helpers.js';

async function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const {queue,goals,budget,assignment} = queueHarness(db,{seed:true,budgetPolicy:{limitUnits:10,estimateUnits:7},maxSlots:2});
  const {goalID:goal_id} = await goals.create({title:'Synthetic schedule bridge',brief:'Fixture only.',idempotency_key:'goal'},manager);
  const {jobID:job_id} = await queue.enqueue({goal_id,text:'Draft a fictional label.',idempotency_key:'job'},manager);
  const count = table => Number(db.prepare(`SELECT COUNT(*) AS count FROM main.${table}`).get().count);
  return {db,queue,budget,assignment,input:{goal_id,job_id,worker},mode:makeRunMode(db),count};
}

const enrollmentFor = input => ({...scope,occurrenceID:'sched_'+randomUUID(),goalID:input.goal_id,jobID:input.job_id,manager,worker,dueAt:1});

test('scheduled binding is inside the queue claim and budget transaction',async t=>{
  const {db,queue,budget,input,mode,count}=await fixture(t);
  const scheduled=getOrganizationScheduledClaim(queue);
  assert.throws(()=>getOrganizationScheduledClaim({...queue}),/exact organization queue/);
  await assert.rejects(queue.claim({...input,bind(){return true;}},manager),/unsupported|allows only|unknown/i);
  let seen;
  await assert.rejects(scheduled(input,manager,{epoch:mode.begin(),bind(ref){
    seen=ref;
    assert.equal(db.isTransaction,true);
    assert.equal(count('crew_org_queue_claims'),1);
    assert.equal(budget.read().outstandingEstimateUnits,7);
    return false;
  },verify(){assert.fail('dispatch must not start');}}),/schedule could not be bound/);
  assert.equal(seen.jobID,input.job_id);
  assert.equal(count('crew_org_queue_claims'),0);
  assert.equal(count('mail'),0);
  assert.equal(budget.read().outstandingEstimateUnits,0);
});

test('expired scheduled epoch cannot reserve even after pause then resume',async t=>{
  const {queue,input,mode,count}=await fixture(t);
  const epoch=mode.begin();
  mode.set('paused');
  mode.set('active');
  await assert.rejects(getOrganizationScheduledClaim(queue)(input,manager,{
    epoch,bind(){assert.fail('stale epoch must not bind');},verify(){assert.fail('must not dispatch');},
  }),/epoch|changed/i);
  assert.equal(count('crew_org_queue_claims'),0);
  assert.equal(count('mail'),0);
});

test('a rejected scheduled commit preserves only the original hold and never dispatches',async t=>{
  const {db,queue,budget,input,mode,count}=await fixture(t);
  let bound;
  const scheduled=getOrganizationScheduledClaim(queue);
  const hooks={epoch:mode.begin(),bind(ref){bound=ref;return true;},verify(ref){
    assert.equal(db.isTransaction,true);
    assert.deepEqual(ref,bound);
    assert.equal(count('assignment_outbox'),0);
    return false;
  }};
  await assert.rejects(scheduled(input,manager,hooks),/schedule binding is not current/);
  assert.equal(count('crew_org_queue_claims'),1);
  assert.equal(budget.read().outstandingEstimateUnits,7);
  assert.equal(count('assignments'),0);
  assert.equal(count('mail'),0);
  await assert.rejects(scheduled(input,manager,hooks),/already.*claim/i);
  assert.equal(count('mail'),0);
});

test('scheduling cannot supply goal authority, worker ownership or bypass the budget',async t=>{
  const {queue,budget,input,mode,count}=await fixture(t);
  const scheduled=getOrganizationScheduledClaim(queue);
  const hooks={epoch:mode.begin(),bind(){assert.fail('a refused claim must not bind');},verify(){assert.fail('must not dispatch');}};
  await assert.rejects(scheduled(input,secondWorker,hooks));
  await assert.rejects(scheduled({...input,worker:manager},manager,hooks));
  assert.equal(count('crew_org_queue_claims'),0);
  await queue.claim(input,manager);
  const next=await queue.enqueue({goal_id:input.goal_id,text:'Draft a second fictional label.',idempotency_key:'next'},manager);
  await assert.rejects(scheduled({goal_id:input.goal_id,job_id:next.jobID,worker:secondWorker},manager,hooks),/budget/i);
  assert.equal(count('crew_org_queue_claims'),1);
  assert.equal(count('mail'),1);
  assert.equal(budget.read().outstandingEstimateUnits,7);
});

test('an in-flight schedule cannot bind a different already-started occurrence for the same job',async t=>{
  const {db,queue,assignment,budget,input,mode,count}=await fixture(t);
  const first=enrollmentFor(input),second=enrollmentFor(input);
  let enrollment=first;
  let calls=0;
  const claim=getOrganizationScheduledClaim(queue);
  const scheduler=createOrganizationSchedules({db,scope,runMode:mode,initialize:true,
    readEnrollment:()=>enrollment,lookupAssignment:assignment.runAdapter.lookup,
    async claimScheduled(payload,actor,hooks){
      if(++calls===2) throw new Error('Synthetic interruption before the queue claim.');
      enrollment=second;
      assert.equal((await scheduler.tick()).state,'attention');
      return claim(payload,actor,hooks);
    },
  });
  const outcome=await scheduler.tick();
  assert.equal(outcome.occurrenceID,first.occurrenceID);
  assert.equal(outcome.runKey,null);
  assert.equal(count('crew_org_schedule_starts'),2);
  assert.equal(count('crew_org_schedule_bindings'),0);
  assert.deepEqual(scheduler.read(),{occurrenceID:second.occurrenceID,state:'attention',runKey:null});
  assert.equal(count('crew_org_queue_claims'),0);
  assert.equal(budget.read().outstandingEstimateUnits,0);
  assert.equal(count('mail'),0);
});

test('schedule readback refuses stale current-attempt metadata and unsafe lookup accessors',async t=>{
  const {db,queue,assignment,input,mode}=await fixture(t);
  const enrollment=enrollmentFor(input);
  let proofOverride=value=>value;
  const scheduler=createOrganizationSchedules({db,scope,runMode:mode,initialize:true,
    readEnrollment:()=>enrollment,claimScheduled:getOrganizationScheduledClaim(queue),
    lookupAssignment:selector=>proofOverride(assignment.runAdapter.lookup(selector)),
  });
  const admitted=await scheduler.tick();
  assert.equal(admitted.state,'admitted');
  proofOverride=value=>({...value,currentAttemptID:'att_'+randomUUID()});
  assert.deepEqual(scheduler.read(),{...admitted,state:'attention'});
  let getterCalled=false;
  proofOverride=value=>({...value,get admissionState(){getterCalled=true;return 'admitted';}});
  assert.deepEqual(scheduler.read(),{...admitted,state:'attention'});
  assert.equal(getterCalled,false);
});

test('two live clock controllers share one durable occurrence while dispatch is in flight',{
  skip:process.platform!=='win32',timeout:10000,
},async ()=>{
  const root=mkdtempSync(join(TMP_ROOT, 'crew-schedule-contention-'));
  const file=join(root,'mailbox.db');
  const left=new DatabaseSync(file);
  const entered=Promise.withResolvers(),resume=Promise.withResolvers();
  let right,pending;
  try {
    const options={budgetPolicy:{limitUnits:10,estimateUnits:7},maxSlots:2};
    const a=queueHarness(left,{...options,seed:true});
    const {goalID:goal_id}=await a.goals.create({title:'Synthetic contention',brief:'Local fixture only.',idempotency_key:'goal'},manager);
    const {jobID:job_id}=await a.queue.enqueue({goal_id,text:'Draft a fictional label.',idempotency_key:'job'},manager);
    const enrollment=enrollmentFor({goal_id,job_id});
    const claim=getOrganizationScheduledClaim(a.queue);
    const scheduler=createOrganizationSchedules({db:left,scope,runMode:makeRunMode(left),initialize:true,
      readEnrollment:()=>enrollment,lookupAssignment:a.assignment.runAdapter.lookup,
      async claimScheduled(...args){entered.resolve();await resume.promise;return claim(...args);},
    });
    right=new DatabaseSync(file);
    const b=queueHarness(right,options);
    let followerClaims=0;
    const follower=createOrganizationSchedules({db:right,scope,runMode:makeRunMode(right),
      readEnrollment:()=>enrollment,lookupAssignment:b.assignment.runAdapter.lookup,
      claimScheduled(){followerClaims++;throw new Error('The losing pulse must not act.');},
    });
    pending=scheduler.tick();
    await Promise.race([entered.promise,pending.then(()=>{throw new Error('The starter did not reach its claimed boundary.');})]);
    assert.deepEqual(await follower.tick(),{occurrenceID:enrollment.occurrenceID,state:'attention',runKey:null});
    assert.equal(b.budget.read().outstandingEstimateUnits,0);
    resume.resolve();
    const admitted=await pending;
    assert.equal(admitted.state,'admitted');
    assert.deepEqual(await follower.tick(),admitted);
    assert.equal(followerClaims,0);
    assert.equal(right.prepare('SELECT COUNT(*) AS n FROM main.mail').get().n,1);
    assert.equal(b.budget.read().outstandingEstimateUnits,7);
  } finally {
    resume.resolve();
    if(pending) await pending.catch(()=>{});
    right?.close();left.close();rmSync(root,{recursive:true,force:true});
  }
});

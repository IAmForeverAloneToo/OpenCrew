import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { makeRunMode } from '../src/messaging/run-mode.js';
import { getOrganizationScheduledClaim } from '../src/messaging/organization/queue.js';
import { createOrganizationSchedules } from '../src/messaging/organization/schedules.js';
import { manager,queueHarness,scope,worker } from './session-crew-organization-queue-fixture.mjs';

const fixtureModule = new URL('./session-crew-organization-queue-fixture.mjs',import.meta.url).href;
const schedulerModule = new URL('../src/messaging/organization/schedules.js',import.meta.url).href;
const queueModule = new URL('../src/messaging/organization/queue.js',import.meta.url).href;
const modeModule = new URL('../src/messaging/run-mode.js',import.meta.url).href;
const settings={budgetPolicy:{limitUnits:10,estimateUnits:7},maxSlots:2};
const tables=['crew_org_schedule_starts','crew_org_schedule_bindings','crew_org_schedule_refusals',
  'crew_org_queue_claims','crew_org_budget_reservations','assignments','assignment_attempts','assignment_outbox','mail'];
const snapshot=db=>tables.map(table=>db.prepare(`SELECT * FROM main.${table} ORDER BY rowid`).all());

for(const point of ['started','bound','outbox']) test(`schedule ${point} hard exit never causes clock replay`,{skip:process.platform!=='win32'},async t=>{
  const root=fs.mkdtempSync(path.join(process.env.LOCALAPPDATA,'Temp','opencode','crew-org-schedule-crash-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const mailbox=path.join(root,'mailbox.db');
  const initial=new DatabaseSync(mailbox);
  let enrollment;
  try{
    const {goals,queue,assignment}=queueHarness(initial,{seed:true,...settings});
    const {goalID}=await goals.create({title:'Synthetic schedule recovery',brief:'No publishing.',idempotency_key:'goal'},manager);
    const {jobID}=await queue.enqueue({goal_id:goalID,text:'One fictional exhibit label.',idempotency_key:'job'},manager);
    enrollment={occurrenceID:'sched_'+randomUUID(),...scope,goalID,jobID,manager,worker,dueAt:1};
    createOrganizationSchedules({db:initial,scope,runMode:makeRunMode(initial),claimScheduled:getOrganizationScheduledClaim(queue),
      lookupAssignment:assignment.runAdapter.lookup,readEnrollment:()=>enrollment,initialize:true});
    assert(snapshot(initial).every(rows=>rows.length===0));
  }finally{initial.close();}
  const physical=fs.lstatSync(mailbox,{bigint:true});
  const expected=point==='started'?[1,0,0,0,0,0,0,0,0]:point==='bound'?[1,1,0,1,1,0,0,0,0]:[1,1,0,1,1,1,1,1,1];
  const child=spawnSync(process.execPath,['--input-type=module','-'],{timeout:12000,encoding:'utf8',input:`
    import fs from 'node:fs';import path from 'node:path';import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';
    import {queueHarness,scope} from ${JSON.stringify(fixtureModule)};
    import {createOrganizationSchedules} from ${JSON.stringify(schedulerModule)};
    import {getOrganizationScheduledClaim} from ${JSON.stringify(queueModule)};
    import {makeRunMode} from ${JSON.stringify(modeModule)};
    const file=${JSON.stringify(mailbox)};
    const stat=fs.lstatSync(file,{bigint:true});
    assert.equal(path.basename(file),'mailbox.db');
    assert.match(path.basename(path.dirname(file)),/^crew-org-schedule-crash-.+$/);
    assert.equal(fs.realpathSync(file).toLowerCase(),file.toLowerCase());
    assert(stat.isFile()&&stat.nlink===1n&&stat.dev===${physical.dev}n&&stat.ino===${physical.ino}n);
    const db=new DatabaseSync(file);
    const terminate=()=>{
      assert.equal(db.isTransaction,false);
      const counts=${JSON.stringify(tables)}.map(table=>db.prepare('SELECT count(*) AS n FROM main.'+table).get().n);
      assert.deepEqual(counts,${JSON.stringify(expected)});
      process.exit(71);
    };
    const point=${JSON.stringify(point)};
    const {queue,assignment}=queueHarness(db,{...${JSON.stringify(settings)},
      ...(point==='bound'?{beforeSubmit:terminate}:point==='outbox'?{afterCommit:terminate}:{})});
    const scheduler=createOrganizationSchedules({db,scope,runMode:makeRunMode(db),
      claimScheduled:point==='started'?terminate:getOrganizationScheduledClaim(queue),
      lookupAssignment:assignment.runAdapter.lookup,readEnrollment:()=>(${JSON.stringify(enrollment)})});
    await scheduler.tick();
    process.exit(72);
  `});
  assert.equal(child.signal,null);
  assert.equal(child.status,71,child.stderr);
  const current=fs.lstatSync(mailbox,{bigint:true});
  assert.equal(current.dev,physical.dev);assert.equal(current.ino,physical.ino);
  const reopened=new DatabaseSync(mailbox);
  try{
    const {assignment,budget}=queueHarness(reopened,{...settings,submitForbidden:true});
    let invoked=0;
    const scheduler=createOrganizationSchedules({db:reopened,scope,runMode:makeRunMode(reopened),
      claimScheduled(){invoked++;assert.fail('schedule replayed a claim after restart');},
      lookupAssignment:assignment.runAdapter.lookup,readEnrollment:()=>enrollment});
    const before=snapshot(reopened);
    assert.deepEqual(before.map(rows=>rows.length),expected);
    const status=scheduler.read();
    assert.equal(status.occurrenceID,enrollment.occurrenceID);
    assert.equal(status.runKey,before[1][0]?.run_key??null);
    assert.equal(status.state,point==='outbox'?'pending':'attention');
    assert.deepEqual(await scheduler.tick(),status);
    assert.deepEqual(await scheduler.tick(),status);
    assert.equal(invoked,0);
    assert.deepEqual(snapshot(reopened),before);
    assert.equal(budget.read().outstandingEstimateUnits,point==='started'?0:7);
  }finally{reopened.close();}
});

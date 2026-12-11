// Shared synthetic fault-test harness. No CLI and no filesystem/log writes.
import assert from 'node:assert/strict';
import { createAssignmentTools } from '../src/messaging/assignments.js';
import { makeRunMode } from '../src/messaging/run-mode.js';
import { createOrganizationGoals, getOrganizationGoalAuthorization } from '../src/messaging/organization/goals.js';
import { createOrganizationQueue } from '../src/messaging/organization/queue.js';
import { createOrganizationBudget } from '../src/messaging/organization/budget.js';
import { initializeSyntheticMailbox } from './session-crew-playbook-graph-crash-fixture.mjs';

export const manager='ses_org_crash_manager';
export const worker='ses_org_crash_worker';
export const secondWorker='ses_org_crash_worker_two';
export const scope=Object.freeze({projectID:'synthetic-org-queue-crash',directory:'C:/synthetic-org-queue-crash'});
const known=[manager,worker,secondWorker];
const info=id=>known.includes(id)?{id,projectID:scope.projectID,location:{directory:scope.directory},time:{created:1,updated:1},title:id}:null;

export function queueHarness(db,{seed=false,beforeSubmit,afterCommit,submitForbidden=false,readNative=info,budgetPolicy=null,maxSlots=1,inspectIdle=async()=>false}={}) {
  db.exec('PRAGMA busy_timeout=5000');
  if(seed){
    initializeSyntheticMailbox(db);
    const insert=db.prepare("INSERT INTO main.workers(session_id,name,manager,hired_at,status) VALUES(?,?,?,?, 'active')");
    insert.run(worker,'synthetic crash worker',manager,1);
    insert.run(secondWorker,'synthetic crash worker two',manager,1);
  }
  const runMode=makeRunMode(db,{initialize:seed});
  if(seed)runMode.set('active');
  const assignment=createAssignmentTools({
    db,runMode,initialize:seed,getSessionInfo:async id=>readNative(id,info(id)),
    insertMail(row){
      db.prepare(`INSERT INTO main.mail(id,created_at,from_session,to_session,text,kind) VALUES(?,?,?,?,?,?)`)
        .run(row.id,row.created_at,row.from_session,row.to_session,row.text,row.kind);
    },
    async admitMail(row){
      assert.equal(db.isTransaction,false);
      if(afterCommit)afterCommit(row);
      db.prepare("UPDATE main.mail SET status='delivered',delivered_at=?,attempts=attempts+1 WHERE id=?").run(Date.now(),row.id);
      return true;
    },
  });
  const allowSession=async id=>info(id)!==null;
  const goals=createOrganizationGoals({db,scope,allowSession,initialize:seed});
  const makeBudget=(policy,initialize=false)=>createOrganizationBudget({db,projectID:scope.projectID,
    lookupAssignment:assignment.runAdapter.lookup,...policy,initialize});
  const budget=budgetPolicy?makeBudget(budgetPolicy,seed):null;
  const queue=createOrganizationQueue({
    db,scope,allowSession,authorizeGoal:getOrganizationGoalAuthorization(goals),runMode,
    assignmentAdapter:{...assignment.runAdapter,async submit(input,epoch,guard){
      assert(!submitForbidden,'a recovered queue claim cannot submit again');
      if(beforeSubmit)beforeSubmit(input);
      return assignment.runAdapter.submit(input,epoch,guard);
    }},
    inspectIdle,verifyManagerInfo:(value,id)=>value?.id===id&&value?.projectID===scope.projectID&&value?.location?.directory===scope.directory,
    maxSlots,initialize:seed,...(budget?{budget}:{}),
  });
  return {goals,queue,budget,makeBudget,assignment};
}

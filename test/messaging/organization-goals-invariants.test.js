import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createOrganizationGoals, getOrganizationGoalAuthorization } from '../../src/messaging/organization/goals.js';

const owner = 'ses_org_owner';
const worker = 'ses_org_worker';
function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec("CREATE TABLE workers(session_id TEXT PRIMARY KEY, manager TEXT, status TEXT); PRAGMA recursive_triggers=OFF");
  db.prepare("INSERT INTO workers VALUES(?,?,'active')").run(worker,owner);
  const options = {db, scope:{projectID:'project-org',directory:'C:/synthetic-org'}, allowSession:async id=>[owner,worker].includes(id), initialize:true};
  return {db,options,goals:createOrganizationGoals(options)};
}
const start = goals => goals.create({title:'Goal',brief:'Brief',idempotency_key:'same'},owner);

test('delegating twice returns the exact active grant, and one revoke closes access', async t => {
  const {goals,db}=fixture(t);
  const {goalID:goal_id}=await start(goals);
  const request={goal_id,manager:worker};
  const first=await goals.delegate(request,owner);
  assert.deepEqual(await goals.delegate(request,owner),first);
  assert.equal(db.prepare('SELECT count(*) AS n FROM main.crew_org_goal_grants').get().n,1);
  await goals.revoke({goal_id,grant_id:first.grantID},owner);
  assert.equal(await goals.read({goal_id},worker),null);
});

test('startup refuses a partial existing catalog rather than recreating missing revocations', async t => {
  const {goals,db,options}=fixture(t);
  const {goalID:goal_id}=await start(goals);
  const grant=await goals.delegate({goal_id,manager:worker},owner);
  await goals.revoke({goal_id,grant_id:grant.grantID},owner);
  db.exec('DROP TABLE main.crew_org_goal_grant_revocations');
  assert.throws(()=>createOrganizationGoals(options),{code:'ORG_GOAL_SCHEMA_INVALID'});
  assert.equal(db.prepare("SELECT name FROM main.sqlite_schema WHERE name='crew_org_goal_grant_revocations'").get(),undefined);
});

test('stored goals cannot be replaced through either unique key with recursive triggers off', async t => {
  const {goals,db}=fixture(t);
  const {goalID:goal_id}=await start(goals);
  const row=db.prepare('SELECT * FROM main.crew_org_goals WHERE id=?').get(goal_id);
  const write=db.prepare('INSERT OR REPLACE INTO main.crew_org_goals VALUES(?,?,?,?,?,?,?,?,?)');
  for(const via of [{...row,idempotency_key:'other'},{...row,id:'goal_00000000-0000-4000-8000-000000000001'}]) {
    assert.throws(()=>write.run(via.id,via.owner_session,via.project_id,via.directory,'Forged title',via.brief,via.idempotency_key,via.payload_hash,via.created_at), /immutable/);
  }
  assert.deepEqual(db.prepare('SELECT * FROM main.crew_org_goals WHERE id=?').get(goal_id),row);
});

test('malformed run selectors cannot dispatch nested methods and lossy Unicode keys cannot alias', async t=>{
  const {goals}=fixture(t);
  const {goalID:goal_id}=await start(goals);
  let invoked=false;
  await assert.rejects(goals.link({goal_id,kind:'run',id:{startsWith(){invoked=true;return true;}}},owner),{code:'ORG_GOAL_INVALID_INPUT'});
  assert.equal(invoked,false);
  await assert.rejects(goals.create({title:'Goal',brief:'Brief',idempotency_key:'bad\ud800'},owner),{code:'ORG_GOAL_INVALID_INPUT'});
});

test('trusted sibling controller authority requires the exact mailbox snapshot and tracks exact revocation', async t=>{
  const {goals,db}=fixture(t);
  const {goalID:goal_id}=await start(goals);
  const grant=await goals.delegate({goal_id,manager:worker},owner);
  assert.throws(()=>getOrganizationGoalAuthorization({...goals}),/exact organization controller/);
  const authorize=getOrganizationGoalAuthorization(goals);
  assert.equal(authorize(goal_id,worker),null);
  const check=(actor)=>{db.exec('BEGIN DEFERRED');try{return authorize(goal_id,actor);}finally{db.exec('ROLLBACK');}};
  assert.equal(check(owner),'owner');
  assert.equal(check(worker),'delegate');
  await goals.revoke({goal_id,grant_id:grant.grantID},owner);
  assert.equal(check(worker),null);
});

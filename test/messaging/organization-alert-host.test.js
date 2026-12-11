import assert from 'node:assert/strict';
import test from 'node:test';
import { createOrganizationAlertTool, makeAlertWorkerInspector } from '../../src/messaging/organization/alerts-stage.js';

test('queue alerts tool passes only exact selectors and host caller, never supplied role or time', async () => {
  const calls=[];
  const controller={inspect:(...arg)=>{calls.push(arg);return null;},read:()=>null};
  const tool=createOrganizationAlertTool(controller);
  const request={action:'inspect',goal_id:'goal_fixture',job_id:'job_fixture'};
  assert.equal((await tool.execute(request,{sessionID:'ses_real_caller'})).content,'null');
  assert.deepEqual(calls,[[{goal_id:'goal_fixture',job_id:'job_fixture'},'ses_real_caller']]);
  for(const input of [{...request,actor:'ses_forged'},{...request,now:9000},{...request,action:'schedule'}]) {
    await assert.rejects(tool.execute(input,{sessionID:'ses_real_caller'}),/alerts require/i);
  }
  await assert.rejects(tool.execute(request,Object.create({sessionID:'ses_inherited'})),/native caller/i);
  let touched=false;
  const forged={...request,get action(){touched=true;return 'inspect';}};
  await assert.rejects(tool.execute(forged,{sessionID:'ses_real_caller'}),/own data property/);
  assert.equal(touched,false);
  assert.equal(calls.length,1);
});

test('alert worker observation does not infer activity from missing, equal or stale native timestamps',async()=>{
  let reply={id:'ses_real_worker',time:{idle:20,busy:19}};
  const inspect=makeAlertWorkerInspector(async()=>reply,(info,worker)=>info?.id===worker&&!info?.time?.archived);
  const input={worker:'ses_real_worker',since:20};
  assert.equal(await inspect(input),'idle');
  for(const time of [{},{idle:20,busy:20},{idle:19,busy:18},{idle:21,busy:'bad'}, {idle:22,archived:1}]) {
    reply={id:input.worker,time};assert.equal(await inspect(input),'unknown');
  }
  reply={id:input.worker,time:{idle:19,busy:21}};
  assert.equal(await inspect(input),'running');
  reply={id:'ses_wrong',time:{idle:20}};
  assert.equal(await inspect(input),'unknown');
  let touched=false;
  reply={id:input.worker,time:{idle:40,get busy(){touched=true;return 41;}}};
  assert.equal(await inspect(input),'unknown');assert.equal(touched,false);
});

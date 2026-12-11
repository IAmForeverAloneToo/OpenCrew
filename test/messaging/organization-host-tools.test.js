import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { buildSessionCrew } from '../../scripts/build-session-crew.mjs';
import { createOrganizationGoalTool, createOrganizationQueueTool, makeOrganizationScope } from '../../src/messaging/organization/host-tools.js';

test('host caller is separate from the delegate target, and action fields cannot select a role', async () => {
  const calls = [];
  const controller = Object.fromEntries(['create','list','read','delegate','revoke','link'].map(key => [key, async (input, actor) => {
    calls.push([key, input, actor]);
    return key === 'read' ? null : {ok:true};
  }]));
  const tool = createOrganizationGoalTool(controller);
  assert.equal(tool.name,'session_link_goal');
  assert.equal(tool.input.additionalProperties,false);
  const call = {sessionID:'ses_issuer'};
  const delegate = {action:'delegate',goal_id:'goal_synthetic',manager:'ses_recipient'};
  assert.deepEqual(await tool.execute(delegate,call),{content:'{"ok":true}'});
  assert.deepEqual(calls,[['delegate',{goal_id:'goal_synthetic',manager:'ses_recipient'},'ses_issuer']]);
  assert(Object.isFrozen(calls[0][1]));
  assert.deepEqual(await tool.execute({action:'read',goal_id:'goal_opaque'},call),{content:'null'});
  for (const input of [
    {...delegate,actor:'ses_recipient'}, {...delegate,scope:'synthetic'},
    {action:'create',title:'T',brief:'B',idempotency_key:'k',manager:'ses_victim'},
    {action:'link',goal_id:'goal_x',kind:'assignment'}, {action:'list',limit:1.5},
    {action:'read',goal_id:'goal_x',grant_id:'grant_y'}, {action:'advance',run_id:'run_x'},
  ]) await assert.rejects(tool.execute(input,call));
  let touched = false;
  const trap = {...delegate};
  Object.defineProperty(trap,'goal_id',{enumerable:true,get(){touched=true;return 'goal_opaque';}});
  await assert.rejects(tool.execute(trap,call), /own enumerable data/);
  await assert.rejects(tool.execute(delegate,new Proxy(call,{get(){touched=true;}})), /exact native caller/);
  await assert.rejects(tool.execute(delegate,Object.create(call)), /exact native caller/);
  assert.equal(touched,false);
  assert.equal(calls.length,2);
});

test('organization scope admits only an exact live root session at this project and location', async () => {
  const directory = resolve('synthetic-organization-location');
  const same = {id:'ses_root',projectID:'project-org',location:{directory},time:{updated:1}};
  let supplied = same;
  let tries = 0;
  const {scope,allowSession} = makeOrganizationScope({
    getSessionInfo: async () => { tries++; return supplied; }, location:{directory,project:{id:'project-org'}},
  });
  assert.equal(scope.projectID,'project-org');
  assert.equal(scope.directory,process.platform==='win32'?directory.toLowerCase():directory);
  assert.equal(await allowSession('ses_root'),true);
  assert.equal(await allowSession('ses_other'),false);
  for(const record of [{...same,parentID:'ses_parent'},{...same,time:{archived:1}},{...same,time:undefined},
    {...same,projectID:'wrong-project'},{...same,location:{directory:resolve(directory,'other')}},null]){
    supplied=record;
    assert.equal(await allowSession('ses_root'),false);
  }
  let touched=false;
  supplied = Object.defineProperty({...same},'parentID',{enumerable:true,get(){touched=true;return null;}});
  assert.equal(await allowSession('ses_root'),false);
  assert.equal(touched,false);
  const before=tries;
  assert.equal(await allowSession('friendly name'),false);
  assert.equal(tries,before);
  const proxy = new Proxy(same,{get(){touched=true;throw new Error('unexpected read');}});
  const direct = makeOrganizationScope({getSessionInfo:()=>proxy,location:{directory,project:{id:'project-org'}}});
  assert.equal(await direct.allowSession('ses_root'),false);
  assert.equal(touched,false);
});

test('queue tool snapshots exact action and host identity, not a claimed actor or slot count', async () => {
  const calls=[];
  const controller=Object.fromEntries(['enqueue','list','claim','reconcile'].map(action=>[action,async (input,actor)=>{
    calls.push({action,input,actor});return null;
  }]));
  const tool=createOrganizationQueueTool(controller);
  const trusted={sessionID:'ses_queue_manager'};
  const own={action:'claim',goal_id:'goal_fixture',job_id:'job_fixture',worker:'ses_queue_worker'};
  assert.equal(tool.name,'session_link_queue');
  assert.deepEqual(await tool.execute(own,trusted),{content:'null'});
  const {action,...input}=own;
  assert.deepEqual(calls,[{action,input,actor:trusted.sessionID}]);
  assert(Object.isFrozen(calls[0].input));
  await assert.rejects(tool.execute({...own,actor:'ses_owner'},trusted),/does not accept/);
  await assert.rejects(tool.execute({...own,maxSlots:99},trusted),/does not accept/);
  await assert.rejects(tool.execute({...own,action:'reconcile'},trusted),/does not accept/);
  assert.equal(calls.length,1);
});

test('queue idle proof must be native, at or after the report, and not precede a later busy turn', async () => {
  const directory=resolve('synthetic-organization-location');
  const id='ses_queue_worker';
  const root={id,projectID:'project-org',location:{directory},time:{}};
  let reply=root;
  const {verifyManagerInfo,inspectIdle}=makeOrganizationScope({getSessionInfo:()=>reply,location:{directory,project:{id:'project-org'}}});
  assert.equal(await inspectIdle(id,100),false);
  for(const time of [{idle:100,busy:99},{idle:121,busy:120},{idle:120}]){
    reply={...root,time};
    assert.equal(verifyManagerInfo(reply,id),true);
    assert.equal(await inspectIdle(id,100),true);
  }
  for(const time of [{idle:99,busy:99},{idle:100,busy:100},{idle:100,busy:101},{idle:100,busy:-1},{idle:'100'},{idle:110,archived:90}]){
    reply={...root,time};
    assert.equal(await inspectIdle(id,100),false);
  }
  reply={...root,time:{idle:110},parentID:'ses_some_other'};
  assert.equal(await inspectIdle(id,100),false);
});

test('organization fixture build requires the explicit keyless playbook profile before any output', {skip:process.platform!=='win32'}, t => {
  const root = mkdtempSync(join(process.env.LOCALAPPDATA,'Temp','opencode','crew-org-build-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const out=join(root,'refused');
  const pin=generateKeyPairSync('ed25519').publicKey.export({format:'der',type:'spki'}).toString('base64url');
  for(const options of [{organizationStage:true},{organizationStage:'true',playbookStage:true},
    {organizationStage:true,playbookStage:true,playbookDecisionStagePublicKey:pin},
    {organizationStage:true,coreOnly:true,playbookStage:true},{organizationBudgetStage:true},
    {organizationBudgetStage:'true',organizationStage:true,playbookStage:true},{organizationAlertsStage:true},
    {organizationAlertsStage:'true',organizationStage:true,playbookStage:true},
    {organizationStage:true,playbookStage:true,organizationScheduleStage:true},
    {organizationScheduleStage:'true'}]){
    assert.throws(()=>buildSessionCrew(out,options),/private keyless playbook stage|private playbook stage|explicit private organization (?:alerts and budget )?stage/);
    assert(!existsSync(out));
  }
  const {manifest}=buildSessionCrew(join(root,'default-stage'),{playbookStage:true});
  assert(!manifest.files.some(entry=>entry.path.startsWith('dist/organization/')));
  assert.equal(manifest.files.length,32);
});

test('only the opt-in private package carries organization goals and refuses the non-fixture home', {skip:process.platform!=='win32'}, t => {
  const root = mkdtempSync(join(process.env.LOCALAPPDATA,'Temp','opencode','crew-org-package-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const plain = buildSessionCrew(join(root,'default-stage'),{playbookStage:true});
  const special = buildSessionCrew(join(root,'organization-stage'),{playbookStage:true,organizationStage:true});
  const existing = new Map(plain.manifest.files.map(file=>[file.path,file.sha256]));
  assert.deepEqual(special.manifest.files.filter(file=>!existing.has(file.path)).map(file=>file.path).sort(),[
    'dist/organization/budget.js','dist/organization/goals.js','dist/organization/host-tools.js','dist/organization/queue.js','dist/organization/stage-host.js',
  ]);
  assert.deepEqual(special.manifest.files.filter(file=>existing.has(file.path)&&existing.get(file.path)!==file.sha256).map(file=>file.path),['index.js']);
  assert.equal(special.manifest.profile,'playbook-stage');
  const budgeted=buildSessionCrew(join(root,'budget-stage'),{playbookStage:true,organizationStage:true,organizationBudgetStage:true});
  const plainOrganization=new Map(special.manifest.files.map(file=>[file.path,file.sha256]));
  assert.deepEqual(budgeted.manifest.files.map(file=>file.path),[...plainOrganization.keys()]);
  assert.deepEqual(budgeted.manifest.files.filter(file=>plainOrganization.get(file.path)!==file.sha256).map(file=>file.path),['index.js']);
  assert.match(readFileSync(join(budgeted.directory,'index.js'),'utf8'),/qualifyBudget: true/);
  assert.doesNotMatch(readFileSync(join(special.directory,'index.js'),'utf8'),/qualifyBudget: true/);
  const alerts=buildSessionCrew(join(root,'alerts-stage'),{playbookStage:true,organizationStage:true,organizationAlertsStage:true});
  assert.deepEqual(alerts.manifest.files.filter(file=>!plainOrganization.has(file.path)).map(file=>file.path).sort(),[
    'dist/organization/alerts-stage.js','dist/organization/alerts.js',
  ]);
  assert.deepEqual(alerts.manifest.files.filter(file=>plainOrganization.has(file.path)&&plainOrganization.get(file.path)!==file.sha256).map(file=>file.path),['index.js']);
  assert.match(readFileSync(join(alerts.directory,'index.js'),'utf8'),/attachOrganizationAlertsStage/);
  const options={playbookStage:true,organizationStage:true,organizationAlertsStage:true,organizationBudgetStage:true};
  const combined=buildSessionCrew(join(root,'alert-budget-stage'),options);
  const scheduled=buildSessionCrew(join(root,'scheduled-stage'),{...options,organizationScheduleStage:true});
  const noSchedule=new Map(combined.manifest.files.map(file=>[file.path,file.sha256]));
  assert.deepEqual(scheduled.manifest.files.filter(file=>!noSchedule.has(file.path)).map(file=>file.path).sort(),[
    'dist/organization/schedules-stage.js','dist/organization/schedules.js',
  ]);
  assert.deepEqual(scheduled.manifest.files.filter(file=>noSchedule.has(file.path)&&noSchedule.get(file.path)!==file.sha256).map(file=>file.path),['index.js']);
  assert.match(readFileSync(join(scheduled.directory,'index.js'),'utf8'),/setupOrganizationScheduleStage/);
  for(const file of special.manifest.files) {
    assert.equal(createHash('sha256').update(readFileSync(join(special.directory,file.path))).digest('hex'),file.sha256);
    assert(!/gui-experimental|SKILL\.md|decision-receipt/.test(file.path));
  }
  const entry=pathToFileURL(join(special.directory,'index.js')).href;
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    const pkg=await import(${JSON.stringify(entry)});
    try { await pkg.setup({}); process.exitCode=4; }
    catch(error) { if(!/dedicated private stage.*No mailbox was opened/.test(error.message)) throw error; console.log('REFUSED'); }
  `],{encoding:'utf8',timeout:8000,env:{SystemRoot:process.env.SystemRoot,HOME:root,USERPROFILE:root,LOCALAPPDATA:root}});
  assert.equal(child.status,0,child.stderr);
  assert.equal(child.stdout.trim(),'REFUSED');
  assert(!existsSync(join(root,'.local')));
});

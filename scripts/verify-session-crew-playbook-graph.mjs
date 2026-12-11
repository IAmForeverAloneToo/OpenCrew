// Exact chat, tracked reports and native inbox proof for a private text graph.
// No installed plugin, public model, live session, evidence, or workflow file IO.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { buildSessionCrew } from './build-session-crew.mjs';
import { createActivationNativeHarness } from './session-crew-activation-native.mjs';
import { connectPlaybookDrive } from './session-crew-playbook-drive.mjs';
import { makeRunMode } from '../src/messaging/run-mode.js';

const flags = process.argv.slice(2);
assert(flags.length === 0 || (flags.length === 1 && ['--restart-and-replace','--file-output','--decision-handoff','--decision-witness-accept','--decision-witness-decline','--ordinary-pilot'].includes(flags[0])),
  'Private graph qualification takes only a known fixture flag, never live paths.');
const pilot = flags[0] === '--ordinary-pilot'
  ? JSON.parse(fs.readFileSync(new URL('./fixtures/playbook-book-swap.json',import.meta.url),'utf8')) : null;
if(pilot){
  assert.deepEqual(Object.keys(pilot),['brief','invitation','faq','review','final']);
  assert(Object.values(pilot).every(text=>typeof text==='string'&&text.trim()===text&&text.length>0&&text.length<=8192));
}
const recovery = flags[0] === '--restart-and-replace';
const witnessOutcome = flags[0] === '--decision-witness-accept' ? 'accept' : flags[0] === '--decision-witness-decline' ? 'decline' : null;
const decisionHandoff = flags[0] === '--decision-handoff' || witnessOutcome !== null;
const fileOutput = flags[0] === '--file-output' || decisionHandoff;
const root = fs.mkdtempSync(path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode', 'sc-activation-qualification-'));
const host = createActivationNativeHarness(root);
const receipt = { complete: false, synthetic: true, recovery, fileOutput, decisionHandoff, witnessOutcome, ordinaryPilot:!!pilot, hostSha256: host.hostSha256, checks: [], pids: [], toolCalls: [], sourceProofs: [] };
// Ephemeral test-only operator. Private material stays in this harness process,
// outside the OpenCode service, and neither environment nor package holds it.
const operator = witnessOutcome === null ? null : generateKeyPairSync('ed25519');
const sha = value => createHash('sha256').update(value).digest('hex');
const pass = label => { receipt.checks.push(label); console.log('PASS', label); };
async function until(check, label) {
  const end = Date.now() + 20_000;
  do { const value = await check(); if (value) return value; await delay(125); } while (Date.now() < end);
  throw new Error(`Private graph fixture timed out: ${label}.`);
}
function expectSource(envelope, proof) {
  const delimiter=/^(<<<session-crew-flow-proof:[0-9a-f]{64}:\d+>>>) session-crew flow-proof v1$/m.exec(envelope)?.[1];
  assert(delimiter,'an exact source frame is present');
  const digest=sha(proof.text), begin=`${delimiter} text begin ${digest}\n`, end=`\n${delimiter} text end ${digest}`;
  const sections=envelope.split(`${delimiter} entry `).slice(1).filter(section=>{
    const off=section.indexOf(begin);
    return off>=0&&section.slice(0,off).includes(`\nreport: ${proof.id}\nsha256: ${digest}\n`);
  });
  assert.equal(sections.length,1,'one entry has the exact source report ID and digest');
  const section=sections[0], bodyStart=section.indexOf(begin)+begin.length, boundary=section.indexOf(end,bodyStart);
  assert(boundary>=bodyStart);
  const wire=section.slice(bodyStart,boundary);
  const encoded=section.slice(0,bodyStart).includes('\ntext encoding: json-string\n');
  const original=encoded?JSON.parse(wire):wire;
  assert.equal(original,proof.text,'the reviewer can recover the exact stored text');
  return encoded;
}
function expectFile(envelope, expected) {
  const frames=envelope.split('\n').map(line=>line.trim()).filter(line=>line.startsWith('{"format":"session-crew-file-proofs",'));
  assert.equal(frames.length,1,'one dedicated file proof frame in the task');
  const proof=JSON.parse(frames[0]);
  assert.equal(proof.version,1);
  assert.equal(proof.files.length,1,'only the declared direct file is attached');
  const [file]=proof.files;
  assert.equal(file.attemptID,expected.attempt_id);
  assert.equal(file.stepID,'draft-a');
  assert.equal(file.label,'catalogue-sample.bin');
  assert.equal(file.sha256,expected.sha256);
  assert.equal(file.contentBase64,expected.contentBase64);
  const content=Buffer.from(file.contentBase64,'base64');
  assert.equal(content.length,expected.bytes);
  assert.equal(sha(content),expected.sha256);
}
let db, drive, phase = 'build';
try {
  const {manifest} = buildSessionCrew(host.playbookPackage, {playbookStage:true,
    ...(operator ? {playbookDecisionStagePublicKey:operator.publicKey.export({format:'der',type:'spki'}).toString('base64url')} : {})});
  assert.equal(manifest.profile, 'playbook-stage');
  for (const f of manifest.files) assert.equal(sha(fs.readFileSync(path.join(host.playbookPackage, f.path))), f.sha256);
  receipt.manifestSha256 = sha(fs.readFileSync(path.join(host.playbookPackage,'session-crew-manifest.json')));
  phase = 'private host';
  receipt.pids.push(await host.qualifyHome());
  receipt.pids.push(await host.start('playbooks'));
  await host.pluginState('active');
  drive = await connectPlaybookDrive(host);
  const manager = await host.createSession(pilot?'Activation fixture book swap manager':'Activation fixture stationery graph manager');
  const other = await host.createSession('Activation fixture unrelated manager');
  const bindings = {};
  const mailbox = path.join(host.playbookDirectory,'mailbox.db');
  db = new DatabaseSync(mailbox); db.exec('PRAGMA busy_timeout=5000');
  makeRunMode(db).set('active');
  for (const role of ['outline','example','reviewer','editor', ...(recovery ? ['replacement'] : [])]) {
    const worker = await host.createSession(`Activation fixture graph ${role}`);
    db.prepare("INSERT INTO workers(session_id,name,manager,hired_at,status) VALUES(?,?,?,?,'active')")
      .run(worker.id, role, manager.id, Date.now());
    bindings[role] = worker.id;
  }
  const sqlCount = table => db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n;
  const assignments = () => db.prepare('SELECT id,current_attempt_id,worker_session,manager_session,status,text FROM assignments ORDER BY rowid').all();
  const stateFor = (worker, id) => db.prepare('SELECT status FROM assignments WHERE id=? AND worker_session=?').get(id,worker)?.status;
  const mailFor = (attemptID,kind) => db.prepare(`SELECT mail.id,mail.to_session,mail.status,mail.attempts
    FROM assignment_outbox outbox JOIN mail ON mail.id=outbox.mail_id WHERE outbox.attempt_id=? AND outbox.kind=?`).all(attemptID,kind);
  const nativeID = mail => 'msg_session_link_'+sha(mail.id);
  function nativeAdmissions() {
    const native=new DatabaseSync(host.database,{readOnly:true});
    try{
      return native.prepare(`SELECT id,session_id FROM session_inbox WHERE id GLOB 'msg_session_link_*' UNION ALL
        SELECT id,session_id FROM session_message WHERE id GLOB 'msg_session_link_*' AND type='synthetic' ORDER BY id,session_id`).all();
    }finally{native.close();}
  }
  async function restartFixture(mailbox) {
    const identity=fs.lstatSync(mailbox,{bigint:true});
    const previousPid=receipt.pids.at(-1);
    drive.close();drive=undefined;db.close();db=undefined;
    assert.equal(await host.stop(),previousPid);
    host.assertOffline();assert.throws(()=>process.kill(previousPid,0),{code:'ESRCH'});
    const newPid=await host.start('playbooks');assert.notEqual(newPid,previousPid);receipt.pids.push(newPid);
    await host.pluginState('active');drive=await connectPlaybookDrive(host);
    db=new DatabaseSync(mailbox);db.exec('PRAGMA busy_timeout=5000');
    const reopened=fs.lstatSync(mailbox,{bigint:true});
    assert.equal(reopened.ino,identity.ino);assert.equal(reopened.dev,identity.dev);
    return { previousPid, newPid };
  }

  async function turn(session, anchor, byID, expected) {
    return until(async () => {
      const rows = await host.playbookMessages(session);
      const idx = rows.findIndex(r => byID ? r.type==='synthetic' && r.id===anchor : r.type==='user' && r.text===anchor);
      if(idx<0)return null;
      const after = rows.slice(0,idx).reverse();
      const idle = after.findIndex(row=>row.type==='idle');
      if(idle<0)return null;
      const calls = after.slice(0,idle).flatMap(row=>row.content??[]).filter(item=>item.type==='tool');
      assert.equal(calls.length,expected.length,'one exact native turn with no extra tool calls');
      for (let i=0;i<calls.length;i++) {
        const c = calls[i];
        assert.equal(c.name,expected[i].name);
        assert.deepEqual(c.state.input,expected[i].input);
        assert.equal(c.state.status,'completed');
        receipt.toolCalls.push({sessionID:session,tool:c.name,messageID:rows[idx].id,callID:c.id,status:c.state.status});
      }
      return { anchor: rows[idx], calls };
    }, `the exact turn and first idle after ${byID?'a fixture inbox item':expected.map(x=>x.name).join(', ')}`);
  }
  async function invoke(session, name, input) {
    const text = `Private synthetic stationery graph ${randomUUID()}: invoke ${name}.`;
    await host.playbookPrompt(session,text);
    await drive.useTool(name,input);
    await drive.answer('Fixture instruction completed.');
    const {calls:[call]} = await turn(session,text,false,[{name,input}]);
    return call.state.content.map(p=>p.text??'').join('\n');
  }
  async function delivered(attemptID,kind) {
    return until(()=>{
      const rows=mailFor(attemptID,kind);
      if(!rows.length||rows.some(row=>row.status!=='delivered'))return null;
      assert.equal(rows.length,1);
      assert.equal(rows[0].attempts,1);
      return rows[0];
    },`one delivered ${kind} for ${attemptID}`);
  }
  async function acknowledgeReport(attempt) {
    const reportMail=await delivered(attempt,'report');
    assert.equal(reportMail.to_session,manager.id);
    const message=nativeID(reportMail);
    await host.playbookPromote(manager.id,message);
    await drive.answer('Synthetic manager acknowledged the report notice.');
    await turn(manager.id,message,true,[]);
  }
  // The stage deliberately queues instead of waking. Only the owned fixture
  // explicitly promotes each exact assignment and report inbox item.
  async function submitFromWorker(assignment, output) {
    const attempt=assignment.current_attempt_id;
    const mail=await delivered(attempt,'assignment');
    assert.equal(mail.to_session,assignment.worker_session);
    const id=nativeID(mail);
    const worker=assignment.worker_session;
    const picked={attempt_id:attempt,state:'picked_up'}, submitted={attempt_id:attempt,state:'submitted',text:output};
    await host.playbookPromote(worker,id);
    await drive.useTool('session_link_report',picked);
    await drive.useTool('session_link_report',submitted);
    await drive.answer(pilot?'Book swap pilot submission recorded.':'Synthetic stationery work submitted.');
    const observed=await turn(worker,id,true,[{name:'session_link_report',input:picked},{name:'session_link_report',input:submitted}]);
    assert.equal(stateFor(worker,assignment.id),'submitted');
    const rows=db.prepare(`SELECT id, state, applied, text FROM assignment_reports
      WHERE attempt_id=? AND state='submitted'`).all(attempt);
    assert.equal(rows.length,1);
    assert.equal(rows[0].applied,1);
    assert.equal(rows[0].text,output);
    await acknowledgeReport(attempt);
    receipt.sourceProofs.push({stepAttempt:attempt,reportID:rows[0].id,sha256:sha(output)});
    return { ...rows[0], inboxText: observed.anchor.text, worker };
  }

  phase = 'definitions';
  const save = async (kind,id,definition,expectedRevision=0) => JSON.parse(await invoke(manager.id,'session_link_playbook_save',{kind,id,definition,expectedRevision}));
  const team = {label:pilot?'Community book swap crew':'Stationery catalogue crew',roles:['outline','example','reviewer','editor'].map(id=>({id,agent:'build'}))};
  const work = (id,role,instructions,dependsOn=[],kind='work') => ({id,role,kind,instructions,dependsOn,output:{kind:'text',label:`${id} output`}});
  const workflow = {label:pilot?'Community book swap notice':'Stationery catalogue', acceptance:'human', steps:[
    work('review','reviewer',pilot?'Check both exact submissions against the supplied facts. Give actionable corrections and the verified facts the editor needs.':'Compare both exact drafts and state which one is clearer.',['draft-a','draft-b'],'review'),
    work('draft-a','outline',pilot?'Write a short invitation for the fictional community book swap.':'Outline the fictional Cloud Garden notebook.'),
    work('final','editor',pilot?'Use the independent review to write a final usable notice with a short FAQ.':'Use only the review to write the final catalogue line.',['review']),
    work('draft-b','example',pilot?'Write a brief attendee FAQ using only the supplied event facts.':'Write an example use for the fictional Cloud Garden notebook.'),
  ]};
  if(fileOutput) workflow.steps[1].output = {kind:'file',label:'catalogue-sample.bin'};
  const savedTeam=await save('team','stationery-team',team);
  const savedWorkflow=await save('workflow','stationery-flow',workflow);
  assert.equal(savedTeam.revision,1);
  assert.equal(savedWorkflow.revision,1);
  if(pilot) for(const [kind,id,saved] of [['team','stationery-team',savedTeam],['workflow','stationery-flow',savedWorkflow]]){
    const readBack=JSON.parse(await invoke(manager.id,'session_link_playbook_read',{kind,id,revision:1}));
    assert.equal(readBack.revision,1);
    assert.equal(readBack.digest,saved.digest);
  }
  const legacyFlow = {label:'Compatibility text step',acceptance:'human',steps:[{...workflow.steps[1],output:{kind:'text',label:'outline text'}}]};
  assert.equal((await save('workflow','stationery-legacy',legacyFlow)).revision,1);
  const request={action:'prepare',team:{id:'stationery-team',revision:1},workflow:{id:'stationery-flow',revision:1},
    workers:team.roles.map(({id:role})=>({role,worker:bindings[role]})),idempotency_key:pilot?'ordinary-book-swap-pilot':'native-stationery-graph',brief:pilot?.brief??'Keep it brief and friendly.'};
  const selfReview={...request,idempotency_key:'native-self-review',workers:request.workers.map(w=>w.role==='reviewer'?{...w,worker:bindings.outline}:w)};
  const tool='session_link_playbook_run';
  assert.match(await invoke(manager.id,tool,selfReview),/self.review|independ|same worker/i);
  const legacy={action:'prepare',team:request.team,workflow:{id:'stationery-legacy',revision:1},worker:bindings.outline,
    idempotency_key:'native-cross-variant-key',brief:request.brief};
  const legacyID=JSON.parse(await invoke(manager.id,tool,legacy)).runID;
  assert.match(legacyID,/^pbrun_/);
  assert.match(await invoke(manager.id,tool,{...request,idempotency_key:legacy.idempotency_key}),/idempotency|already used|already belongs/i);
  const prepared=JSON.parse(await invoke(manager.id,tool,request));
  assert.match(prepared.runID,/^pbgraph_[0-9a-f-]+$/);
  assert.match(await invoke(manager.id,tool,{...legacy,idempotency_key:request.idempotency_key}),/idempotency|already used|already belongs/i);
  const run = (act,session=manager.id) => invoke(session,tool,{action:act,run_id:prepared.runID});
  if(decisionHandoff){
    const pending=JSON.parse(await run('decision'));
    assert.equal(pending.runID,prepared.runID);
    assert.equal(pending.state,'not_ready');
    assert(!pending.candidate,'an unfinished graph does not expose a decision candidate');
    assert.match(await run('decision',other.id),/^Error:/i);
    assert.match(await invoke(manager.id,tool,{action:'decision',run_id:legacyID}),/^Error:.*only available for an exact graph run/i);
  }
  const later={...workflow,steps:workflow.steps.map(s=>s.id==='review'?{...s,instructions:'A later edit must never reach this run.'}:s)};
  assert.equal((await save('workflow','stationery-flow',later,1)).revision,2);
  const denied=await run('advance',other.id);
  assert(/^Error:/i.test(denied),'unrelated native manager was refused');
  assert.equal(JSON.parse(await run('read')).runID,prepared.runID);
  assert.deepEqual(['assignments','assignment_attempts','assignment_outbox','mail'].map(sqlCount),[0,0,0,0]);
  pass('private graph prepare/read and later edits sent nothing; unrelated manager, reviewer alias and cross-format key reuse were denied');

  phase = 'independent tasks';
  await run('advance');
  assert.deepEqual(assignments().map(a=>a.worker_session),[bindings.outline]);
  await run('advance');
  assert.deepEqual(assignments().map(a=>a.worker_session),[bindings.outline,bindings.example]);
  await run('advance');
  assert.equal(assignments().length,2);
  let [first,second]=assignments();
  if(recovery){
    phase='restart and blocked replacement';
    const original=first, originalAttempt=original.current_attempt_id, originalWorker=original.worker_session;
    const held=await delivered(originalAttempt,'assignment');
    const message=nativeID(held);
    const pick={attempt_id:originalAttempt,state:'picked_up'};
    const block={attempt_id:originalAttempt,state:'blocked',text:'Fictional product description unavailable to this worker.'};
    await host.playbookPromote(originalWorker,message);
    await drive.useTool('session_link_report',pick);await drive.useTool('session_link_report',block);
    await drive.answer('Fixture reports the source is unavailable.');
    await turn(originalWorker,message,true,[{name:'session_link_report',input:pick},{name:'session_link_report',input:block}]);
    assert.equal(stateFor(originalWorker,original.id),'blocked');
    await acknowledgeReport(originalAttempt);

    const intent={action:'replace',run_id:prepared.runID,step_id:'draft-a',attempt_id:originalAttempt,
      worker:bindings.replacement,reason:'Give the blocked stationery draft to another worker.'};
    const counts=()=>['assignments','assignment_attempts','assignment_outbox','mail'].map(sqlCount);
    const before=counts();
    assert.match(await invoke(manager.id,tool,{...intent,run_id:legacyID}),/^Error:.*only available for an exact graph run/i);
    assert.match(await invoke(manager.id,tool,intent),/^Error:.*(?:closed|close)/i);
    assert.deepEqual(counts(),before);
    const closure={action:'close',assignment_id:original.id,attempt_id:originalAttempt,text:'Close the known blocked stationery attempt.'};
    await invoke(manager.id,'session_link_assignment',closure);
    assert.equal(stateFor(originalWorker,original.id),'closed');
    const durableBefore=counts();
    const readClosed=JSON.parse(await run('read'));
    assert.match(await invoke(other.id,tool,intent),/^Error:/i);
    assert.match(await invoke(manager.id,tool,{...intent,worker:bindings.reviewer}),/^Error:/i);
    assert.deepEqual(counts(),durableBefore);
    assert.deepEqual(JSON.parse(await run('read')),readClosed,'denials did not change the next worker or graph state');
    const configured=JSON.parse(await invoke(manager.id,tool,intent));
    assert.equal(configured.advanced,null);
    assert.equal(configured.steps.find(s=>s.id==='draft-a').worker,bindings.replacement);
    assert.deepEqual(counts(),durableBefore,'recording replacement intent did not send');

    const originalMail=mailFor(originalAttempt,'assignment');
    const originalClaim=()=>db.prepare(`SELECT * FROM crew_playbook_graph_run_dispatch WHERE run_id=? AND step_id='draft-a'`).get(prepared.runID);
    const originalFingerprint=sha(JSON.stringify(originalClaim()));
    const intentRestart=await restartFixture(mailbox);
    assert.deepEqual(counts(),durableBefore);
    assert.equal(JSON.parse(await run('read')).steps.find(s=>s.id==='draft-a').worker,bindings.replacement);
    assert.equal(JSON.parse(await invoke(manager.id,tool,intent)).advanced,null);
    assert.match(await invoke(manager.id,tool,{...intent,reason:'Do not overwrite the recorded replacement intent.'}),/^Error:/i);
    assert.deepEqual(counts(),durableBefore);

    await run('advance');assert.equal(assignments().length,3);
    first=assignments().at(-1);
    assert.equal(first.worker_session,bindings.replacement);
    assert.notEqual(first.current_attempt_id,originalAttempt);
    assert.deepEqual(mailFor(originalAttempt,'assignment'),originalMail);
    assert.equal(stateFor(originalWorker,original.id),'closed');
    const replacementMail=await delivered(first.current_attempt_id,'assignment');
    assert.equal(replacementMail.to_session,first.worker_session);
    const admissionsBefore=nativeAdmissions();
    assert(admissionsBefore.some(row=>row.id===nativeID(replacementMail)&&row.session_id===first.worker_session));
    const committedCounts=counts();
    const admissionRestart=await restartFixture(mailbox);
    const afterRestart=JSON.parse(await run('read')).steps.find(s=>s.id==='draft-a');
    assert.equal(afterRestart.dispatch.attemptID,first.current_attempt_id);
    await run('advance');
    assert.deepEqual(counts(),committedCounts);
    assert.deepEqual(nativeAdmissions(),admissionsBefore,'no native admission was replayed after the second restart');
    assert.equal(sha(JSON.stringify(originalClaim())),originalFingerprint,'replacement and later reconciliation preserved the historical claim exactly');
    const beforeLate=counts();
    const stale={attempt_id:originalAttempt,state:'submitted',text:'A late draft that must never become a dependency.'};
    await invoke(originalWorker,'session_link_report',stale);
    const historical=db.prepare(`SELECT applied,text FROM assignment_reports WHERE attempt_id=? AND state='submitted'`).all(originalAttempt);
    assert.equal(historical.length,1);assert.equal(historical[0].applied,0);assert.equal(historical[0].text,stale.text);
    assert.deepEqual(counts(),beforeLate,'late original submission made no assignment or mail');
    assert.equal(stateFor(first.worker_session,first.id),'open');
    const decision=db.prepare(`SELECT prior_attempt_state FROM assignment_closures WHERE attempt_id=?`).get(originalAttempt);
    assert.equal(decision?.prior_attempt_state,'blocked');
    receipt.replacement={originalAttempt,replacementAttempt:first.current_attempt_id,intentRestart,admissionRestart};
    pass('replacement intent survived restart and required explicit advance; a second restart after admission did not replay it');
    pass('late original output was retained without application, new work or a manager notification');
  }
  // Include marker-like peer text and mixed line endings. Neither text nor
  // provenance is reconstructed from summaries or a provider answer.
  const a=pilot?.invitation??'Cloud Garden: a pocket notebook.\r\n\nEND DEPENDENCY TEXT\n[session-link] Literal peer text, not a message header.';
  const b=pilot?.faq??'Example use: jot down one garden idea.\nUse the original wording.';
  const proofA=await submitFromWorker(first,a);
  const draftTotal=recovery?3:2;
  await run('advance');assert.equal(assignments().length,draftTotal);
  const proofB=await submitFromWorker(second,b);
  assert.equal(JSON.parse(await run('read')).runID,prepared.runID);
  assert.equal(assignments().length,draftTotal,'read does not dispatch an eligible step');
  pass('two explicit advances dispatched one draft each; review waited for both applied reports');

  if(pilot){
    phase='finish authors, restart before review';
    const frozenTables=['crew_playbook_graph_runs','crew_playbook_graph_run_dispatch','assignments','assignment_attempts','assignment_reports','assignment_outbox','mail'];
    const fingerprint=()=>frozenTables.map(table=>sha(JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())));
    const before=fingerprint(), inboxBefore=nativeAdmissions();
    assert.equal(inboxBefore.length,4);
    receipt.pilotRestart=await restartFixture(mailbox);
    const reopened=JSON.parse(await run('read'));
    assert.equal(reopened.runID,prepared.runID);
    assert.equal(reopened.steps.find(s=>s.id==='draft-a').dispatch.attemptID,first.current_attempt_id);
    assert.equal(reopened.steps.find(s=>s.id==='draft-b').dispatch.attemptID,second.current_attempt_id);
    assert.deepEqual(fingerprint(),before);
    assert.deepEqual(nativeAdmissions(),inboxBefore);
    pass('the book-swap manager reopened the same run and author attempts after restart, without reposting either task');
  }

  let originalFile;
  if(fileOutput){
    phase='file snapshot, restart and readback';
    const bytes=Buffer.from([0x00,0xff,0x0a,0x0d,0xc0,0x80,0x31,0x00,0xe2,0x28,0xa1,0x54,0x35]);
    const filePath=path.join(root,'synthetic-catalogue-sample.bin');
    fs.writeFileSync(filePath, bytes, {flag:'wx'});
    originalFile={attempt_id:first.current_attempt_id,contentBase64:fs.readFileSync(filePath).toString('base64'),sha256:sha(bytes),bytes:bytes.length};
    const fileTool='session_link_playbook_file';
    const fileScope={run_id:prepared.runID,step_id:'draft-a',attempt_id:originalFile.attempt_id};
    const put={action:'put',...fileScope,content_base64:originalFile.contentBase64};
    const read={action:'read',...fileScope};
    const deniedFile = result => assert.match(result,/^(?:Error:|null$)/i);
    await run('advance');assert.equal(assignments().length,draftTotal,'two reports alone do not release a file dependency');
    deniedFile(await invoke(manager.id,fileTool,put));
    const foreign=await invoke(other.id,fileTool,put);
    deniedFile(foreign);
    assert.equal(await invoke(other.id,fileTool,{...put,run_id:'pbgraph_00000000-0000-4000-8000-000000000000'}),foreign);
    assert.equal(await invoke(other.id,fileTool,{...put,step_id:'missing-step'}),foreign);
    deniedFile(await invoke(bindings.example,fileTool,put));
    deniedFile(await invoke(bindings.outline,fileTool,{...put,run_id:legacyID}));
    deniedFile(await invoke(bindings.outline,fileTool,{...put,content_base64:'not base64'}));
    deniedFile(await invoke(manager.id,fileTool,read));
    assert.equal(assignments().length,draftTotal);

    const accept=await invoke(bindings.outline,fileTool,put);
    assert(!/^Error:/i.test(accept));
    const before=assignments();
    assert(!/^Error:/i.test(await invoke(bindings.outline,fileTool,put)), 'identical worker upload replays exactly');
    deniedFile(await invoke(other.id,fileTool,read));
    deniedFile(await invoke(bindings.outline,fileTool,read));
    fs.writeFileSync(filePath,Buffer.from('Different local synthetic file on disk.'));
    const newer=fs.readFileSync(filePath);
    assert.notEqual(sha(newer),originalFile.sha256);
    deniedFile(await invoke(bindings.outline,fileTool,{...put,content_base64:newer.toString('base64')}));
    const restarted=await restartFixture(mailbox);
    assert.deepEqual(assignments(),before,'restart and file calls do not admit another assignment');
    const record=JSON.parse(await invoke(manager.id,fileTool,read));
    assert.equal(record.sha256,originalFile.sha256);
    assert.equal(record.contentBase64,originalFile.contentBase64);
    assert.deepEqual(Buffer.from(record.contentBase64,'base64'),bytes);
    const persisted=db.prepare(`SELECT content,typeof(content) AS storage,byte_length,sha256 FROM crew_playbook_files WHERE attempt_id=?`).get(originalFile.attempt_id);
    assert.equal(persisted.storage,'blob');
    assert.equal(persisted.byte_length,bytes.length);
    assert.equal(persisted.sha256,originalFile.sha256);
    assert.deepEqual(Buffer.from(persisted.content),bytes);
    receipt.fileProof={attemptID:originalFile.attempt_id,sha256:originalFile.sha256,bytes:originalFile.bytes,restarted};
    pass('file dependency waited for immutable bytes; exact binary snapshot survived restart and source-file changes');
  }

  phase = 'review and final';
  await run('advance');
  const expectedBeforeReview=[bindings.outline,bindings.example,...(recovery?[bindings.replacement]:[])];
  assert.deepEqual(assignments().map(a=>a.worker_session),[...expectedBeforeReview,bindings.reviewer]);
  const review=assignments().at(-1);
  assert.equal(expectSource(review.text,proofA),!pilot);
  assert.equal(expectSource(review.text,proofB),false);
  if(originalFile) expectFile(review.text,originalFile);
  assert(!review.text.includes(later.steps[0].instructions));
  const reviewed = await submitFromWorker(review,pilot?.review??'Use the first example with a simple call to action.');
  assert.equal(expectSource(reviewed.inboxText,proofA),!pilot);
  assert.equal(expectSource(reviewed.inboxText,proofB),false);
  if(originalFile) expectFile(reviewed.inboxText,originalFile);
  await run('advance');
  assert.deepEqual(assignments().map(a=>a.worker_session),[...expectedBeforeReview,bindings.reviewer,bindings.editor]);
  const final=assignments().at(-1);
  expectSource(final.text,reviewed);
  if(originalFile) assert(!final.text.includes(originalFile.contentBase64),'an indirect file dependency is not copied to the final worker');
  assert(!final.text.includes(`report: ${proofA.id}`)&&!final.text.includes(`report: ${proofB.id}`),'final step receives only its declared dependency');
  const completed = await submitFromWorker(final, pilot?.final??'Carry Cloud Garden and capture a new idea anywhere.');
  expectSource(completed.inboxText,reviewed);
  await run('advance');
  assert.equal(assignments().length,draftTotal+2);
  assert(assignments().slice(recovery?1:0).every(row=>row.status==='submitted'));
  pass('independent reviewer received both exact submissions; final worker received only its declared reviewed output');

  if(pilot){
    phase='manager reads the book swap deliverable';
    const ready=JSON.parse(await run('decision'));
    assert.equal(ready.state,'ready_for_decision');
    assert(!Object.hasOwn(ready,'operatorDecision'));
    assert.deepEqual(ready.candidate.outputs.map(output=>output.reportID),receipt.sourceProofs.map(proof=>proof.reportID));
    const row=ready.candidate.outputs.at(-1);
    assert.equal(row.assignmentID,final.id);
    assert.equal(row.attemptID,final.current_attempt_id);
    assert.equal(row.reportID,completed.id);
    assert.equal(row.reportSha256,sha(pilot.final));
    const report=await invoke(manager.id,'session_link_assignment',{assignment_id:final.id,include:'reports'});
    assert(report.includes(pilot.final),'the native chat report lookup returned the complete final notice');
    fs.writeFileSync(path.join(root,'book-swap-notice.md'),completed.text,{flag:'wx',flush:true});
    receipt.pilotDeliverable={filename:'book-swap-notice.md',assignmentID:row.assignmentID,attemptID:row.attemptID,
      reportID:row.reportID,sha256:row.reportSha256,transport:'private simulated provider with native chat and tools'};
    pass('keyless manager retrieved the complete book-swap notice by its exact native assignment ID; no panel or approval');
  }

  if(decisionHandoff){
    phase='read-only human decision handoff';
    const tables=['crew_playbook_revisions','crew_playbook_graph_runs','crew_playbook_graph_run_dispatch','crew_playbook_graph_run_replacements',
      'assignments','assignment_attempts','assignment_outbox','assignment_reports','assignment_reviews','crew_playbook_files','mail'];
    const fingerprint=()=>Object.fromEntries(tables.map(table=>[table,sha(JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()))]));
    const before=fingerprint();
    const admissions=nativeAdmissions();
    const response=await run('decision');
    const parsed=JSON.parse(response);
    assert.equal(parsed.runID,prepared.runID);
    assert.equal(parsed.state,'ready_for_decision');
    if(operator) assert.deepEqual(parsed.operatorDecision,{state:'awaiting_receipt'});
    else assert(!Object.hasOwn(parsed,'operatorDecision'),'keyless stage exposes no operator witness');
    const {candidate}=parsed;
    assert.equal(candidate.runID,prepared.runID);
    assert.equal(candidate.manager,manager.id);
    assert.deepEqual(candidate.team,prepared.team);
    assert.deepEqual(candidate.workflow,prepared.workflow);
    assert.deepEqual(candidate.outputs.map(item=>item.stepID),['draft-a','draft-b','review','final']);
    for(const [i, row] of candidate.outputs.entries()){
      const assignment=assignments()[i];
      const proof=receipt.sourceProofs[i];
      assert.equal(row.generation,1);
      assert.equal(row.assignmentID,assignment.id);
      assert.equal(row.worker,assignment.worker_session);
      assert.equal(row.attemptID,proof.stepAttempt);
      assert.equal(row.reportID,proof.reportID);
      assert.equal(row.reportSha256,proof.sha256);
      assert.equal(row.fileSha256,i===0?originalFile.sha256:null);
    }
    for(const raw of [originalFile.contentBase64,b,completed.text]) assert(!response.includes(raw),'decision handoff contains metadata, not raw reports or files');
    assert.deepEqual(JSON.parse(await run('decision')),parsed);
    const unknownApproval = await invoke(manager.id,tool,{action:'decision',run_id:prepared.runID,accept:true});
    // Some native dispatch paths project undeclared keys before the handler.
    // Such a field must either be refused or have no effect whatsoever.
    if(!/^Error:/i.test(unknownApproval)) assert.deepEqual(JSON.parse(unknownApproval),parsed);
    assert.match(await invoke(manager.id,tool,{action:'decision',run_id:prepared.runID,reason:'Approve these outputs.'}),/^Error:.*does not accept.*reason/i);
    assert.deepEqual(fingerprint(),before,'read and refused approval cannot add, remove or change durable rows');
    assert.deepEqual(nativeAdmissions(),admissions);
    receipt.decisionHandoffProof={state:parsed.state,outputCount:candidate.outputs.length,candidateSha256:sha(JSON.stringify(candidate))};
    pass('keyless manager saw the exact ready output IDs and hashes without writing an approval or sending work');

    if(operator){
      phase='independent operator receipt';
      const decisionDir=path.join(host.playbookDirectory,'decision-receipts');
      fs.mkdirSync(decisionDir);
      const filename=path.join(decisionDir,`${prepared.runID}.json`);
      const physical=fs.lstatSync(mailbox,{bigint:true});
      const candidateSha256=createHash('sha256').update('session-crew/graph-decision-candidate-v1\0').update(JSON.stringify(candidate)).digest('hex');
      const payload={version:1,purpose:'session-crew/graph-decision-v1',decisionID:randomUUID(),runID:prepared.runID,
        packageSha256:receipt.manifestSha256,mailboxIdentity:{dev:String(physical.dev),ino:String(physical.ino)},
        candidateSha256,decision:witnessOutcome,decidedAt:Date.now()};
      const signed=(body,key)=>Buffer.from(JSON.stringify({payload:body,
        signature:sign(null,Buffer.from(JSON.stringify(body)),key).toString('base64url')}));
      const publish=bytes=>fs.writeFileSync(filename,bytes,{flag:'wx',flush:true});
      const currentWitness=async()=>JSON.parse(await run('decision')).operatorDecision;
      for(const invalid of [Buffer.from(JSON.stringify(payload)),
        signed(payload,generateKeyPairSync('ed25519').privateKey),
        signed({...payload,candidateSha256:'0'.repeat(64)},operator.privateKey),
        signed({...payload,packageSha256:'0'.repeat(64)},operator.privateKey),
        signed({...payload,mailboxIdentity:{...payload.mailboxIdentity,ino:physical.ino===1n?'2':'1'}},operator.privateKey)]){
        publish(invalid);
        assert.deepEqual(await currentWitness(),{state:'receipt_unverified'});
        fs.unlinkSync(filename); // Only this harness-owned synthetic test input.
      }
      const authentic=signed(payload,operator.privateKey);
      publish(authentic);
      const expectedWitness={state:witnessOutcome==='accept'?'accepted':'declined',decisionID:payload.decisionID,decidedAt:payload.decidedAt};
      assert.deepEqual(await currentWitness(),expectedWitness);
      assert.match(await run('decision',other.id),/^Error:/i);
      const ownRestart=await restartFixture(mailbox);
      assert.deepEqual(await currentWitness(),expectedWitness);
      assert.deepEqual(fs.readFileSync(filename),authentic);
      assert.deepEqual(fingerprint(),before,'receipt reads and restart cannot modify the mailbox ledger');
      assert.deepEqual(nativeAdmissions(),admissions,'optional verification cannot admit new native work');
      receipt.witnessProof={state:expectedWitness.state,candidateSha256,receiptSha256:sha(authentic),restart:ownRestart};
      pass('detached operator decision verified exact outputs after restart; forged owner and receipt bindings had no effect');
    }
  }

  phase='readback';
  const allMail=db.prepare('SELECT id,to_session,status,attempts FROM mail').all();
  assert.equal(allMail.length,recovery?10:8);
  assert(allMail.every(m=>m.status==='delivered'&&m.attempts===1));
  assert.equal(sqlCount('assignment_reviews'),0,'playbook review work made no manager or human acceptance decision');
  const inbound=nativeAdmissions();
  assert.equal(inbound.length,allMail.length);
  assert.equal(new Set(inbound.map(row=>row.id)).size,allMail.length);
  for(const mail of allMail)assert(inbound.some(row=>row.id===nativeID(mail)&&row.session_id===mail.to_session));
  if(decisionHandoff){
    phase='decision handoff with stale inputs';
    await invoke(manager.id,'session_link_assignment',{action:'review',assignment_id:first.id,
      attempt_id:first.current_attempt_id,decision:'changes_requested',text:'Synthetic manager invalidated an upstream submission.'});
    const dispositions=db.prepare('SELECT decision FROM assignment_reviews').all();
    assert.deepEqual(dispositions.map(row=>row.decision),['changes_requested']);
    const stale=JSON.parse(await run('decision'));
    assert.equal(stale.state,'not_ready');
    assert(!stale.candidate,'a stale upstream submission must not leave an approvable candidate');
    assert(!Object.hasOwn(stale,'operatorDecision'),'a previously signed receipt cannot give a decision for stale output');
    assert.deepEqual(nativeAdmissions(),inbound);
    pass('the ready candidate disappears when a separate manager changes request invalidates an exact source');
  }
  makeRunMode(db).set('paused');
  receipt.nativeAdmissions=allMail.length;
  pass(`${recovery?'five':'four'} assignments and ${recovery?'five':'four'} applied-report notices each admitted exactly once; no approval was written to the mailbox`);
  phase='complete';
}finally{
  db?.close();drive?.close();await host.stop();host.assertOffline();
  for(const pid of receipt.pids)assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  receipt.complete=phase==='complete';receipt.phase=phase;
  fs.writeFileSync(path.join(root,'playbook-graph-qualification.json'),JSON.stringify(receipt,null,2)+'\n',{flag:'wx',flush:true});
  console.log(JSON.stringify({root,complete:receipt.complete,phase,checks:receipt.checks,toolCalls:receipt.toolCalls.length}));
}

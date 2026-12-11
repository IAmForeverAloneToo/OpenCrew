// Rehearse the exact staged handoff against a private Windows OpenCode
// service. The package's poller is the only native admission path; the
// stage queues messages without starting models.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { buildSessionCrew } from './build-session-crew.mjs';
import { createActivationNativeHarness } from './session-crew-activation-native.mjs';

assert.equal(process.argv.length, 2, 'Only the private synthetic handoff fixture is supported.');
const base = path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode');
const root = fs.mkdtempSync(path.join(base, 'sc-activation-qualification-'));
const host = createActivationNativeHarness(root), stage = host.stagePackage;
const { manifest } = buildSessionCrew(stage, { supervisionStage: true });
const sha = value => createHash('sha256').update(value).digest('hex');
const file = path.join(stage, 'dist', 'assignments.js');
const assignmentSha256 = sha(fs.readFileSync(file));
assert.equal(assignmentSha256, manifest.files.find(row => row.path === 'dist/assignments.js').sha256);
const { createAssignmentTools } = await import(pathToFileURL(file));
const receipt = { complete: false, synthetic: true, assignmentSha256, hostSha256: host.hostSha256,
  manifestSha256: sha(fs.readFileSync(path.join(stage, 'session-crew-manifest.json'))), checks: [], pids: [] };
const guiHash = manifest.files.find(row => row.path === 'gui-experimental.cjs').sha256;
const check = label => { receipt.checks.push(label); console.log('PASS', label); };
const wait = async (read,label) => {
  const end=Date.now()+18_000;
  do { const value=read(); if(value)return value; await delay(120); } while(Date.now()<end);
  throw new Error(`Private handoff fixture timed out: ${label}.`);
};

let db, stagePhase = 'startup';
try {
  receipt.pids.push(await host.qualifyHome());
  receipt.pids.push(await host.start('supervision'));
  await host.pluginState('active', guiHash);
  const manager = (await host.createSession('Activation fixture handoff manager')).id;
  const original = (await host.createSession('Activation fixture handoff original worker')).id;
  const replacement = (await host.createSession('Activation fixture handoff replacement worker')).id;
  db = new DatabaseSync(path.join(host.stageDirectory,'mailbox.db'));
  db.exec('PRAGMA busy_timeout=3000;');
  const addWorker = db.prepare("INSERT INTO workers(session_id,name,manager,hired_at,status) VALUES (?,?,?,?,'active')");
  addWorker.run(original,'original',manager,Date.now());
  addWorker.run(replacement,'replacement',manager,Date.now());
  const readMail = db.prepare('SELECT id,to_session,status,attempts FROM mail WHERE id=?');
  let held = null, artificialHold = true;
  const a = createAssignmentTools({ db, getSessionInfo:host.sessionInfo, initialize:false,
    insertMail(row) {
      const hold = artificialHold && row.kind === 'task' && row.to_session === replacement;
      db.prepare(`INSERT INTO mail(id,created_at,from_session,from_agent,from_title,from_dir,to_session,to_title,text,reply_to,kind,status,next_retry_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending',?)`).run(row.id,row.created_at,row.from_session,row.from_agent,row.from_title,row.from_dir,
        row.to_session,row.to_title,row.text,row.reply_to??null,row.kind,hold?Date.now()+86_400_000:0);
    },
    async admitMail(row) {
      assert.equal(db.isTransaction,false,'admission happens only after commit');
      if(artificialHold && row.kind==='task' && row.to_session===replacement){
        assert.equal(held,null);held=row.id;
        return { ok:false, status:'pending' };
      }
      await wait(()=>readMail.get(row.id)?.status==='delivered','the actual plugin poller admission');
      return { ok:true,status:'admitted' };
    },
  });
  const invoke = (name,input,sessionID=manager) => a.tools.find(t=>t.name===`session_link_${name}`).execute(input,
    {sessionID,agent:'general',id:`call_${randomUUID()}`,messageID:'msg_handoff_fixture'});
  const snapshot = () => db.prepare(`SELECT (SELECT count(*) FROM assignments) assignments,
    (SELECT count(*) FROM assignment_closures) closures, (SELECT count(*) FROM assignment_attempts) attempts,
    (SELECT count(*) FROM mail) mails`).get();
  const inbox = () => {
    const native = new DatabaseSync(host.database,{readOnly:true});
    try { return native.prepare("SELECT id,session_id FROM session_inbox WHERE id GLOB 'msg_session_link_*'").all(); }
    finally { native.close(); }
  };

  stagePhase='original';
  await invoke('assign',{worker:original,text:'Fictional design review task',idempotency_key:'fixture-original'});
  const first = db.prepare('SELECT id,current_attempt_id attempt FROM assignments WHERE worker_session=?').get(original);
  assert(first?.attempt);
  await invoke('report',{attempt_id:first.attempt,state:'picked_up'},original);
  await invoke('report',{attempt_id:first.attempt,state:'blocked',text:'Synthetic blocker'},original);
  assert.equal(inbox().length,2);
  const request = {worker:replacement,text:'Complete the fictional design review',handoff_of:first.attempt,handoff_reason:'Safe to repeat this read-only review.'};
  await assert.rejects(invoke('assign',request,original),/belongs to this manager/);
  assert.deepEqual({...snapshot()},{assignments:1,closures:0,attempts:1,mails:2});
  check('the original native task and blocker were recorded; a worker cannot hand it off');

  stagePhase='handoff';
  const transfer = await invoke('assign',request);
  assert(held);
  const next = db.prepare('SELECT id,current_attempt_id attempt FROM assignments WHERE worker_session=?').get(replacement);
  assert(next?.attempt && transfer.content.includes(next.id) && transfer.content.includes(next.attempt));
  assert.match(transfer.content,/Admission: pending/);
  assert.deepEqual({...snapshot()},{assignments:2,closures:1,attempts:2,mails:3});
  assert.equal(db.prepare('SELECT status FROM assignments WHERE id=?').get(first.id).status,'closed');
  assert.equal(readMail.get(held).attempts,0);
  assert(!inbox().some(r=>r.id==='msg_session_link_'+sha(held)));
  await host.stop(); host.assertOffline();
  check('handoff committed one closure and one replacement before any native replacement admission');

  stagePhase='restart';
  artificialHold=false;
  assert.equal(db.prepare("UPDATE mail SET next_retry_at=0 WHERE id=? AND status='pending' AND attempts=0").run(held).changes,1);
  receipt.pids.push(await host.start('supervision'));
  await host.pluginState('active',guiHash);
  assert.match((await invoke('assign',request)).content,/Handoff already recorded/);
  await assert.rejects(invoke('assign',{...request,text:'A different handoff request'}),/different details/);
  await wait(()=>readMail.get(held)?.status==='delivered','restarting with the retained replacement mail');
  assert.deepEqual({...snapshot()},{assignments:2,closures:1,attempts:2,mails:3});
  const rows = inbox(), expected = db.prepare('SELECT id,to_session,status,attempts FROM mail').all();
  assert.equal(rows.length,3);
  assert.equal(new Set(rows.map(r=>r.id)).size,3);
  for (const mail of expected) {
    assert(mail.status==='delivered' && mail.attempts===1);
    assert(rows.some(row=>row.id==='msg_session_link_'+sha(mail.id)&&row.session_id===mail.to_session));
  }
  check('restart admitted the retained exact replacement once; replay did not create or send another');

  stagePhase='late-report';
  const late = await invoke('report',{attempt_id:first.attempt,state:'submitted',text:'Late synthetic original result'},original);
  assert.match(late.content,/did not change the current assignment/);
  assert.equal(db.prepare("SELECT applied FROM assignment_reports WHERE attempt_id=? AND state='submitted'").get(first.attempt).applied,0);
  assert.equal(db.prepare('SELECT status FROM assignments WHERE id=?').get(next.id).status,'open');
  assert.equal(inbox().length,3);
  assert.match((await invoke('assignment',{assignment_id:first.id})).content,/Handoff to assignment/);
  assert.doesNotMatch((await invoke('assignment',{assignment_id:first.id},original)).content,/Handoff to assignment/);
  check('late work stays historical without a notification; only the manager sees linked assignments');
  receipt.complete=true;
} finally {
  db?.close();
  await host.stop();host.assertOffline();
  for (const pid of receipt.pids) assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  if (!receipt.complete) receipt.stoppedAt=stagePhase;
  fs.writeFileSync(path.join(root,'assignment-handoff-qualification.json'),JSON.stringify(receipt,null,2)+'\n',{flag:'wx',flush:true});
  console.log(JSON.stringify({root,...receipt}));
}

// Native Windows qualification for the read-only assignment cards. Use an
// isolated Desktop profile, simulated service and synthetic work only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildSessionCrew } from './build-session-crew.mjs';
import { createActivationNativeHarness } from './session-crew-activation-native.mjs';
import { inspectIsolatedAssignmentWindow } from './session-crew-isolated-window.mjs';
import { createAssignmentTools } from '../src/messaging/assignments.js';
import { makeSyntheticDelivery } from '../src/messaging/delivery.js';

assert.deepEqual(process.argv.slice(2), ['--desktop-window'], 'Isolated Desktop launch requires --desktop-window.');
const local = process.env.LOCALAPPDATA, home = process.env.USERPROFILE;
const root = fs.mkdtempSync(path.join(local, 'Temp', 'opencode', 'sc-activation-qualification-'));
const host = createActivationNativeHarness(root);
const { manifest } = buildSessionCrew(host.stagePackage, { supervisionStage: true });
const gui = manifest.files.find(row => row.path === 'gui-experimental.cjs');
const sha = value => createHash('sha256').update(value).digest('hex');
const hash = file => sha(fs.readFileSync(file));
const data = path.join(home, '.local', 'share', 'opencode', 'session-link');
const config = path.join(home, '.config', 'opencode'), live = path.join(config, 'plugins', 'opencode-session-link');
const liveRegistration = path.join(home, '.local', 'state', 'opencode', 'service.json');
const exe = path.join(local, 'Programs', 'ai.opencode.desktop', 'OpenCode.exe');
const pids = [];
const receipt = { complete: false, synthetic: true, stageManifestSha256: hash(path.join(host.stagePackage, 'session-crew-manifest.json')),
  guiSha256: gui.sha256, bundledHostSha256: host.hostSha256 };

function liveWitness() {
  const reg = fs.readFileSync(liveRegistration);
  // Registration may contain credentials. Only hash and PID may leave this function.
  let servicePID;
  try { servicePID = JSON.parse(reg).pid; assert(Number.isSafeInteger(servicePID) && servicePID > 0); }
  catch { throw new Error('Could not verify the current Windows OpenCode service.'); }
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = `
$ErrorActionPreference='Stop'
$server=Get-CimInstance Win32_Process -Filter 'ProcessId=${servicePID}' -Property Name,ParentProcessId,CreationDate
if(!$server -or $server.Name -ine 'opencode-cli.exe'){throw 'Missing live service'}
$desktop=Get-CimInstance Win32_Process -Filter ('ProcessId='+$server.ParentProcessId) -Property Name,ExecutablePath,CreationDate
$expected=Join-Path $env:LOCALAPPDATA 'Programs/ai.opencode.desktop/OpenCode.exe'
if(!$desktop -or $desktop.Name -ine 'OpenCode.exe' -or $desktop.ExecutablePath -ine $expected){throw 'Missing live Desktop'}
$key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\\Classes\\opencode\\shell\\open\\command')
if(!$key){throw 'No existing protocol registration'}
$value=[string]$key.GetValue(''); $quote=[char]34
if($value -ine ($quote+$expected+$quote+' '+$quote+'%1'+$quote)){throw 'Protocol registration points elsewhere; refusing the native fixture'}
$digest=([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($value)))).Replace('-','').ToLowerInvariant()
[pscustomobject]@{desktopPID=[int]$desktop.ProcessId;desktopStart=$desktop.CreationDate.ToString('o');serviceStart=$server.CreationDate.ToString('o');protocolSha256=$digest}|ConvertTo-Json -Compress`;
  let state;
  try {
    state = JSON.parse(execFileSync(ps, ['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(args, 'utf16le').toString('base64')],
      { encoding: 'utf8', timeout: 15_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }));
  } catch { throw new Error('Refusing to open an isolated window: current Desktop, service or protocol registration did not verify.'); }
  const manifestPath = path.join(live, 'session-crew-manifest.json'), manifestSha256 = hash(manifestPath);
  assert.equal(manifestSha256, '07de07646a25477d21b9787d2c9d4e529099ee08b74e896b5f33c85ba9ca202b');
  for (const entry of JSON.parse(fs.readFileSync(manifestPath,'utf8')).files) {
    assert(/^(?:[\w.-]+\/)*[\w.-]+$/.test(entry.path) && !entry.path.split('/').includes('..'));
    assert.equal(hash(path.join(live, entry.path)), entry.sha256);
  }
  const db = new DatabaseSync(path.join(data,'mailbox.db'), { readOnly: true });
  try {
    const mode = db.prepare('SELECT mode,epoch FROM crew_run_mode WHERE id=1').get();
    return { ...state, servicePID, configSha256: hash(path.join(config,'opencode.jsonc')), registrationSha256: sha(reg), manifestSha256, mode };
  } finally { db.close(); }
}

async function seedAssignments() {
  const label = `Activation fixture assignment board ${randomUUID().slice(0,8)}`;
  const manager = (await host.createSession(label)).id;
  const workers = [];
  for (const name of ['Review author', 'Blocked worker', 'Waiting worker']) {
    workers.push({ name, id: (await host.createSession(`Activation fixture ${name}`)).id });
  }
  const db = new DatabaseSync(path.join(host.stageDirectory, 'mailbox.db'));
  const brief = `PRIVATE_FIXTURE_BRIEF_${randomUUID()}`, report = `PRIVATE_FIXTURE_REPORT_${randomUUID()}`;
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const addWorker = db.prepare("INSERT INTO workers (session_id,name,manager,hired_at,status) VALUES (?,?,?,?,'active')");
    for (const worker of workers) addWorker.run(worker.id,worker.name,manager,Date.now());
    const a = createAssignmentTools({ db, getSessionInfo: host.sessionInfo, initialize: false,
      insertMail(row) {
        db.prepare(`INSERT INTO mail (id,created_at,from_session,from_agent,from_title,from_dir,to_session,to_title,text,reply_to,kind,status,attempts,lease_until)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,'delivering',1,?)`).run(row.id,row.created_at,row.from_session,row.from_agent,row.from_title,row.from_dir,
          row.to_session,row.to_title,row.text,row.reply_to??null,row.kind,Date.now()+300000);
      },
      async admitMail(row) {
        // An admitted fixture message is queued but never starts a model turn.
        const delivery = makeSyntheticDelivery(row, row.text);
        await host.deliver(delivery);
        assert.equal(db.prepare("UPDATE mail SET status='delivered',delivered_at=?,lease_until=0 WHERE id=? AND status='delivering' AND attempts=1").run(Date.now(),row.id).changes,1);
        return { ok: true, status: 'admitted' };
      },
    });
    const run = (method,input,id=manager) => a.tools.find(t=>t.name===`session_link_${method}`).execute(input,
      { sessionID:id, agent:'general', id:`call_${randomUUID()}`, messageID:'msg_board_window' });
    const results = [];
    for (const [i,w] of workers.entries()) {
      await run('assign', { worker:w.id, idempotency_key:`fixture-assignment-${i}`, text:brief });
      const stored = db.prepare('SELECT id AS assignment,current_attempt_id AS attempt FROM assignments WHERE manager_session=? AND worker_session=?').get(manager,w.id);
      assert(stored?.attempt);
      if (i<2) {
        await run('report',{attempt_id:stored.attempt,state:'picked_up'},w.id);
        await run('report',{attempt_id:stored.attempt,state:i===0?'submitted':'blocked',text:report},w.id);
      }
      results.push(stored);
    }
    return { label, managerID: manager, review: results[0], blocked:results[1], waiting:results[2], omitted:[brief,report] };
  } finally { db.close(); }
}

function fixtureWitness() {
  const db = new DatabaseSync(path.join(host.stageDirectory,'mailbox.db'), { readOnly: true });
  try { return db.prepare(`SELECT (SELECT count(*) FROM assignments) AS assignments,
    (SELECT count(*) FROM assignment_reports) AS reports, (SELECT count(*) FROM mail) AS mail,
    (SELECT count(*) FROM mail WHERE status='delivered' AND attempts=1) AS onceOnly`).get(); }
  finally { db.close(); }
}

let before;
try {
  before = liveWitness();
  pids.push(await host.qualifyHome());
  pids.push(await host.start('supervision'));
  await host.pluginState('active', gui.sha256);
  const seeded = await seedAssignments(), witness = fixtureWitness();
  const modelCalls = () => {
    const db = new DatabaseSync(host.database, { readOnly: true });
    try { return db.prepare("SELECT count(*) n FROM session_message WHERE type='assistant'").get().n; }
    finally { db.close(); }
  };
  assert.deepEqual({ ...witness }, { assignments:3,reports:4,mail:5,onceOnly:5 });
  const page = await host.panel('crewWorkPage',seeded.managerID);
  assert.equal(page.status,'ok');
  assert.deepEqual(new Set(page.rows.map(row=>row.reason)),new Set(['awaiting_review','blocked']));
  assert(seeded.omitted.every(value=>!JSON.stringify(page).includes(value)));
  assert.equal(sha(await host.guiBundle()),gui.sha256);
  const scope = await host.stageWindowScope();
  assert.notEqual(scope.servicePID,before.servicePID);
  assert.equal(path.resolve(scope.executable).toLowerCase(),path.resolve(exe).toLowerCase());
  assert.deepEqual(liveWitness(),before);
  const result = await inspectIsolatedAssignmentWindow({ ...scope, seeded, cycle:'assignment-cards' });
  assert.throws(()=>process.kill(result.desktopPID,0),{code:'ESRCH'});
  assert.deepEqual(fixtureWitness(),witness);
  assert.equal(modelCalls(),0);
  Object.assign(receipt,result,{ exactWindowRenderVerified:true, fixtureWritesFromPanel:0, modelTurns:0 });
} finally {
  await host.stop(); host.assertOffline();
  for (const pid of pids) assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  try { if(before)assert.deepEqual(liveWitness(),before); }
  catch(error) { receipt.liveStateUnchanged=false; throw error; }
  finally {
    receipt.complete = receipt.exactWindowRenderVerified===true && receipt.liveStateUnchanged!==false;
    if(before && receipt.liveStateUnchanged!==false)receipt.liveStateUnchanged=true;
    fs.writeFileSync(path.join(root,'assignment-board-window-qualification.json'),JSON.stringify(receipt,null,2)+'\n',{flag:'wx',flush:true});
    console.log(JSON.stringify({root,...receipt}));
  }
}

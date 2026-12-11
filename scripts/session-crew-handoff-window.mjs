// One-use Windows maintenance window. The code switch itself is offline and
// remains in the separate installer; this console can outlive the Desktop.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { inspectHandoffPackage } from './build-session-crew-handoff-release.mjs';
import { readHandoffProof } from './session-crew-handoff-proof.mjs';
import { runHandoffInstaller } from './session-crew-install-handoff.mjs';
import { assertDefaultProductionWindowsProfile, assertProductionRegistration, assertProductionWindowsOffline, assertQualifiedProductionBinary } from './session-crew-production-machine.mjs';
import { PRODUCTION_HOST_VERSION, PRODUCTION_MANIFEST, readPlainQualificationBytes } from './session-crew-production-proof.mjs';
import { fingerprintMailbox } from './session-crew-mailbox-fingerprint.mjs';
import { readRolloutDatabase } from './session-crew-rollout-readback.mjs';
import { readProductionSupervisionPermit } from '../src/messaging/supervision/production-permit.js';
import { GRANT_NAME } from '../src/messaging/supervision/grant.js';

const [action,pkg,proofFile,proofHash,receiptDir,self]=process.argv.slice(2);
assert(['check','open'].includes(action)&&process.argv.length===8&&/^ses_[a-zA-Z0-9_-]+$/.test(self));
for(const file of [pkg,proofFile,receiptDir])assert(path.isAbsolute(file));
const home=homedir(), cfg=path.join(home,'.config','opencode');
const exe=path.join(process.env.LOCALAPPDATA,'Programs','ai.opencode.desktop','OpenCode.exe');
const bundled=path.join(path.dirname(exe),'resources','opencode-cli.exe');
const managed=path.join(process.env.APPDATA,'ai.opencode.desktop','cli','2.2.5-x64','opencode-cli.exe');
const opencode=path.join(home,'.local','share','opencode');
const plugin=path.join(cfg,'plugins','opencode-session-link'), mail=path.join(opencode,'session-link');
const mailbox=path.join(mail,'mailbox.db'), native=path.join(opencode,'opencode.db');
const registration=path.join(home,'.local','state','opencode','service.json');
const canonical=p=>path.resolve(p).toLowerCase();
const regular=f=>{ const st=fs.lstatSync(f,{bigint:true}); assert(st.isFile()&&!st.isSymbolicLink()&&st.nlink===1n&&canonical(f)===canonical(fs.realpathSync(f)),'Expected plain Windows file.'); return st; };
const sha=b=>createHash('sha256').update(b).digest('hex');
const hash=f=>{regular(f);return sha(fs.readFileSync(f));};
const identity=f=>{const st=regular(f);return {dev:String(st.dev),ino:String(st.ino)};};
const ledger=()=>readRolloutDatabase(mailbox,fingerprintMailbox);
const register=()=>{
  const bytes=readPlainQualificationBytes(registration,131_072);
  const {pid,url,password}=JSON.parse(bytes.toString('utf8'));
  const parsed=new URL(url);
  assert(Number.isSafeInteger(pid)&&pid>0&&parsed.protocol==='http:'&&parsed.hostname==='127.0.0.1'&&parsed.port&&parsed.pathname==='/'&&!parsed.username&&!parsed.password&&!parsed.search&&!parsed.hash,'Managed service registration is not the expected local endpoint.');
  assert(typeof password==='string'&&password.length>=20&&password.length<=4096,'Managed service authentication is unavailable.');
  return {pid,origin:parsed.origin,authenticatedFetch:async route=>{
    const request=new URL(route,parsed.origin);
    assert(request.origin===parsed.origin&&request.pathname.startsWith('/api/'));
    const response=await fetch(request,{redirect:'error',signal:AbortSignal.timeout(8000),headers:{authorization:'Basic '+Buffer.from(`opencode:${password}`,'utf8').toString('base64')}});
    if(!response.ok)throw new Error(`The verified local service returned HTTP ${response.status}.`);
    const result=await response.json();return result?.data??result;
  }};
};
const tryRegister=()=>fs.lstatSync(registration,{throwIfNoEntry:false})?register():null;
const run=(file,args,timeout=14_000)=>execFileSync(file,args,{encoding:'utf8',timeout,windowsHide:true,stdio:['ignore','pipe','pipe'],maxBuffer:32e6});
const ps=code=>run(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
  ['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(code,'utf16le').toString('base64')]);
const appProcesses=()=>JSON.parse(ps(String.raw`$ErrorActionPreference='Stop'
$rows=@(Get-CimInstance Win32_Process -Property Name,ProcessId,ExecutablePath,CreationDate,CommandLine | Where-Object {
  $_.Name -match '^opencode(?:-[a-z0-9._-]+)?\.exe$' -or ($_.Name -match '^(node|bun|deno|cmd)\.exe$' -and $_.CommandLine -match '(?:^|[\/\s"=:])opencode(?:-cli|\.m?js|\.cmd|\.ps1|\.exe)?(?:$|[\/\s"])')
} | ForEach-Object { @{pid=[int]$_.ProcessId; name=$_.Name; file=$_.ExecutablePath; created=$_.CreationDate.ToUniversalTime().Ticks.ToString()} })
ConvertTo-Json -InputObject $rows -Compress`));
function assertLocalService(row,record,hostHash){
  assert(row?.pid===record?.pid&&row?.name?.toLowerCase()==='opencode-cli.exe'&&typeof row?.file==='string','Expected one exact managed service.');
  assert([canonical(managed),canonical(bundled)].includes(canonical(row.file))&&hash(row.file)===hostHash,'Managed service binary is not the qualified executable.');
  const [actualPort]=new URL(record.origin).port.match(/^\d+$/)??[];assert(actualPort);
  const out=run(path.join(process.env.SystemRoot,'System32','netstat.exe'),['-ano','-p','TCP']);
  const listeners=out.split(/\r?\n/).map(l=>l.trim().split(/\s+/)).filter(a=>a[0]==='TCP'&&a[1]===`127.0.0.1:${actualPort}`&&a[3]==='LISTENING');
  assert(listeners.length===1&&Number(listeners[0][4])===row.pid,'Local listener does not belong to the approved service.');
}
async function checkApi(row,record){
  const api=record.authenticatedFetch;
  const info=await api('/api/info');assert(info.pid===row.pid&&info.version===PRODUCTION_HOST_VERSION,'The local API reached a different service.');
  const dirs=await api('/api/debug/location');assert(Array.isArray(dirs)&&dirs.length<=100,'Cannot verify current OpenCode locations.');
  for(const {directory} of dirs)for(const route of ['/api/form','/api/permission/request']){
    assert(typeof directory==='string'&&path.isAbsolute(directory));
    const list=await api(route+'?'+new URLSearchParams({'location[directory]':directory}));
    assert(Array.isArray(list)&&list.length===0,'An OpenCode permission or form request is pending.');
  }
}
function quiet(except=''){
  readRolloutDatabase(native,db=>{
    assert.equal(db.prepare('SELECT count(*) n FROM session_v2 WHERE id<>? AND time_busy>coalesce(time_idle,0)').get(except).n,0,'Other sessions still have active work.');
    assert.equal(db.prepare("SELECT count(*) n FROM session_inbox WHERE id GLOB 'msg_session_link_*'").get().n,0,'Session Crew still has native inbox messages pending.');
  },{snapshot:true});
  readRolloutDatabase(mailbox,db=>{
    assert.equal(db.prepare('PRAGMA main.user_version').get().user_version,2);
    assert.equal(db.prepare('SELECT mode FROM crew_run_mode').get().mode,'paused','Run mode is not paused.');
    assert.equal(db.prepare("SELECT count(*) n FROM mail WHERE status IN ('pending','delivering')").get().n,0,'A delivery is still unsettled.');
    assert.equal(db.prepare("SELECT count(*) n FROM assignment_outbox WHERE status<>'admitted' AND superseded_at IS NULL").get().n,0,'A tracked delivery is still unsettled.');
    assert.equal(db.prepare('SELECT count(*) n FROM waits WHERE expires_at>?').get(Date.now()).n,0,'A blocking request is still active.');
  },{snapshot:true});
  assert(!fs.lstatSync(path.join(mail,GRANT_NAME),{throwIfNoEntry:false}),'A supervision grant is present.');
}
function stateHashes(){
  const configs=['opencode.jsonc','opencode.json'].filter(name=>fs.lstatSync(path.join(cfg,name),{throwIfNoEntry:false}));
  assert.equal(configs.length,1,'An exact existing OpenCode config file is required.');
  return { configName:configs[0], configSha256:hash(path.join(cfg,configs[0])),
    skillSha256:hash(path.join(cfg,'skills','session-link-manager','SKILL.md')), activationSha256:hash(path.join(mail,'activation.json')) };
}
const packagePermit=sha=>readProductionSupervisionPermit({directory:mail,packageSha256:sha});
function qualified(){
  const proof=readHandoffProof(proofFile,proofHash);
  assertDefaultProductionWindowsProfile(home);
  assertProductionRegistration(home);
  assertQualifiedProductionBinary(proof.hostSha256);
  inspectHandoffPackage(pkg,proof.manifestSha256);
  return proof;
}
async function checkWhileOpen(){
  const proof=qualified();
  const record=register();const rows=appProcesses();
  const services=rows.filter(r=>r.name?.toLowerCase()==='opencode-cli.exe');
  assert.equal(services.length,1,'Expected only one live managed OpenCode service.');
  assert(rows.some(r=>r.name?.toLowerCase()==='opencode.exe'&&r.file&&canonical(r.file)===canonical(exe)),'Desktop is not open from the expected executable.');
  const [service]=services;
  assertLocalService(service,record,proof.hostSha256);await checkApi(service,record);quiet(self);
  inspectHandoffPackage(plugin,PRODUCTION_MANIFEST);
  const p=packagePermit(PRODUCTION_MANIFEST);
  assert.equal(p.operatorPublicKey,null);assert.deepEqual(p.mailboxIdentity,identity(mailbox));
  const before=ledger();assert.equal(ledger().sha256,before.sha256,'Mailbox changed between read-only checks.');
  return {proof,service,registration:{pid:record.pid,origin:record.origin},settings:stateHashes(),rows:before.tables.reduce((n,t)=>n+t.rows,0)};
}
const append=(state,data={})=>fs.appendFileSync(path.join(receiptDir,'rollout.jsonl'),JSON.stringify({time:new Date().toISOString(),state,...data})+'\n',{flush:true});
let phase='pre-check';
try {
  if(action==='open'){
    assert(process.stdin.isTTY,'Use the interactive maintenance window.');
    const st=fs.lstatSync(receiptDir);assert(st.isDirectory()&&!st.isSymbolicLink()&&canonical(fs.realpathSync(receiptDir))===canonical(receiptDir));
    fs.writeFileSync(path.join(receiptDir,'one-use'),String(process.pid),{flag:'wx',flush:true});
  }
  const live=await checkWhileOpen();
  if(action==='check')console.log(JSON.stringify({ready:true,servicePID:live.service.pid,rows:live.rows}));
  else {
    phase='waiting';append(phase,{pid:process.pid,servicePID:live.service.pid,rows:live.rows,expiresAt:new Date(Date.now()+20*60_000).toISOString()});
    console.log('Session Crew 0.5.1 handoff-only update. Quit OpenCode from the tray and close any OpenCode terminals.');
    const read=createInterface({input:process.stdin,output:process.stdout});
    try{assert.equal(await read.question('Type UPGRADE to confirm, or close this window to cancel: ',{signal:AbortSignal.timeout(20*60_000)}),'UPGRADE','Cancelled.');}finally{read.close();}
    phase='checking-shutdown';append(phase);
    const writers=appProcesses();
    assert(writers.length===0||writers.length===1&&writers[0].pid===live.service.pid,'Close Desktop and any OpenCode terminals first.');
    if(writers.length){
      const row=writers[0], record=tryRegister();
      assert.equal(row.created,live.service.created,'The approved service was replaced.');
      assert.equal(record?.pid,live.registration.pid);assert.equal(record?.origin,live.registration.origin);
      assertLocalService(row,record,live.proof.hostSha256);
      // Only this orchestration session was allowed to be in progress before
      // tray quit. Its stored busy marker can outlive the native app window.
      await checkApi(row,record);quiet(self);
      const fresh=register(), now=appProcesses().find(p=>p.pid===row.pid);
      assert(fresh.pid===row.pid&&fresh.origin===record.origin&&now?.created===row.created,'The managed service changed before shutdown.');
      assertLocalService(now,fresh,live.proof.hostSha256);
      run(row.file,['service','stop'],30_000);
      const finish=Date.now()+15_000;
      while(appProcesses().some(x=>x.pid===row.pid)&&Date.now()<finish)await delay(500);
    }
    assertProductionWindowsOffline(home);quiet(self);
    const before=ledger();const settings=stateHashes(), link=identity(mailbox);
    assert.deepEqual(settings,live.settings,'OpenCode settings, skill or activation permit changed during confirmation.');
    const beforePermit=packagePermit(PRODUCTION_MANIFEST);
    const args=['upgrade',pkg,proofFile,proofHash];
    phase='offline-preflight';append(phase);
    const plan=await runHandoffInstaller(['preflight',...args]);
    assert(/^[a-f0-9]{64}$/.test(plan.approval),'Missing state-bound approval.');
    phase='apply';append(phase,{approval:plan.approval});
    await runHandoffInstaller(['apply',...args,plan.approval]);
    phase='verify-offline';append(phase);
    inspectHandoffPackage(plugin,live.proof.manifestSha256);
    const afterPermit=packagePermit(live.proof.manifestSha256);
    assert.equal(afterPermit.operatorPublicKey,null);
    assert.equal(afterPermit.activationPermitSha256,beforePermit.activationPermitSha256);
    assert.deepEqual(afterPermit.mailboxIdentity,link);
    assert.deepEqual(identity(mailbox),link);assert.deepEqual(ledger(),before);assert.deepEqual(stateHashes(),settings);
    assertProductionWindowsOffline(home);quiet(self);
    phase='offline-verified';append(phase,{version:'0.5.1',manifestSha256:live.proof.manifestSha256,mailboxIdentity:link,
      rows:before.tables.reduce((n,t)=>n+t.rows,0),tables:before.tables.length,fingerprint:before.sha256,mode:'paused',supervisionConfigured:false});
    regular(exe);
    const app=spawn(exe,[],{cwd:path.dirname(exe),detached:true,stdio:'ignore'});
    await new Promise((resolve,reject)=>{app.once('spawn',resolve);app.once('error',reject);});app.unref();
    phase='desktop-relaunched';append(phase,{pid:app.pid});
    console.log('Installed and verified offline. Reopen this conversation for final live verification.');
  }
} catch(error){
  const message=error.generatedMessage?'A required verification did not match.':(error.message?.split('\n')[0]??'Unknown error.');
  if(action==='open')append('stopped',{phase,message});
  console.error(`${phase}: ${message}`);
  if(['apply','verify-offline'].includes(phase))console.error('Keep OpenCode closed. Do not restore a mailbox snapshot.');
  else if(['checking-shutdown','offline-preflight'].includes(phase))console.error('No code switch was started. You can reopen OpenCode; report this result before retrying.');
  process.exitCode=1;
}

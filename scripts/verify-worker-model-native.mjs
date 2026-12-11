// Manual, synthetic-only qualification against the paired Windows desktop CLI.
// Pass an explicit staging dir containing candidate/dist and --stage or --installed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { defaultDataDir } from '../src/messaging/legacy-names.js';

const [gateArg, mode] = process.argv.slice(2);
const temp = path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode');
assert(gateArg && ['--stage','--installed'].includes(mode));
const gate = path.resolve(gateArg);
assert(path.dirname(gate).toLowerCase() === temp.toLowerCase() && /^sl-worker-model-[a-f0-9]{8}$/.test(path.basename(gate)));
const stage = mode === '--stage';
const cli = path.join(process.env.APPDATA, 'ai.opencode.desktop', 'cli', '2.2.5-x64', 'opencode-cli.exe');
const api = (method, route, input) => {
  const args = ['api',method,route];
  if (input !== undefined) args.push('--data', JSON.stringify(input));
  const out = execFileSync(cli,args,{ encoding:'utf8',maxBuffer:32e6,timeout:15_000 });
  const value = out.trim() ? JSON.parse(out) : null;
  return value?.data ?? value;
};
const locationQuery = dir => '?' + new URLSearchParams({'location[directory]':dir});
const prior = stage ? null : JSON.parse(fs.readFileSync(path.join(gate,'native-stage.json'),'utf8'));
const root = stage ? fs.mkdtempSync(path.join(gate,'fixture-')) : prior.root;
assert(path.dirname(root) === gate && path.basename(root).startsWith('fixture-'));
const a = path.join(root,'manager-a'), b = path.join(root,'manager-b');
const prefix = stage ? 'slwm_stage_' : 'opencrew_';
const stageID = 'opencrew-worker-model-stage';
const stageDb = path.join(root,'fixture-mail');
const home = process.env.USERPROFILE;
// Set OPENCREW_MANAGER_MODEL and OPENCREW_ALT_MODEL (providerID/modelID) for your OpenCode setup.
const parseModel = (value) => { const [providerID, id] = value.split('/'); return { providerID, id }; };
const managerModel = parseModel(process.env.OPENCREW_MANAGER_MODEL ?? process.env.SESSION_CREW_MANAGER_MODEL ?? 'example-provider/example-model');
const sol = parseModel(process.env.OPENCREW_ALT_MODEL ?? process.env.SESSION_CREW_ALT_MODEL ?? 'example-gateway/example-model-b');
const ref = m => `${m.providerID}/${m.id}`;
const same = (observed, model, variant) => observed?.providerID === model.providerID && observed.id === model.id && (observed.variant ?? 'default') === variant;
const report = { mode, root, pid:api('get','/api/info').pid, checks:[], sessions:[], workerIDs:[] };
const marker = `${stage?'s':'i'}-${randomUUID().slice(0,8)}`;
const configs = [];
const check = (label, value) => { assert(value,label); report.checks.push(label); console.log('PASS',label); };
const session = id => api('get',`/api/session/${id}`);
const messages = id => api('get',`/api/session/${id}/message?limit=150`);
const prompt = (id,text) => api('post',`/api/session/${id}/prompt`,{text,delivery:'queue',resume:true});
const callPattern = new Map();

async function until(lookup,label,ms=45_000) {
  const end = Date.now()+ms;
  do { const found=lookup(); if(found) return found; await delay(350); } while(Date.now()<end);
  throw Error(`Timed out: ${label}`);
}

function setup() {
  for(const dir of [a,b]) fs.mkdirSync(dir,{recursive:true});
  if(!stage) return;
  const dir=path.join(root,'fixture-plugin');fs.mkdirSync(dir);
  for (const file of ['index.js','delivery.js','legacy-names.js','store-utils.js','standalone-hire.js','worker-placement.js','worker-model.js']) fs.copyFileSync(path.join(gate,'candidate','dist',file),path.join(dir,file));
  const entry=path.join(dir,'index.js');
  const original=fs.readFileSync(entry,'utf8');
  const patched=original.replace('const PLUGIN_ID = "opencrew";',`const PLUGIN_ID = "${stageID}";`)
    .replace(/^const DATA_DIR = .*;$/m,`const DATA_DIR = ${JSON.stringify(stageDb)};`)
    .replaceAll('opencrew_',prefix).replaceAll('__opencrew','__slWorkerModelStage');
  assert(patched.includes(`const DATA_DIR = ${JSON.stringify(stageDb)};`));
  fs.writeFileSync(entry,patched);fs.writeFileSync(path.join(dir,'package.json'),'{"type":"module"}\n');
  const config=JSON.stringify({plugin:[pathToFileURL(dir).href]},null,2);
  for(const project of [a,b]) {
    const file=path.join(project,'opencode.jsonc');
    fs.writeFileSync(file,config,{flag:'wx'});configs.push({ file, config });
  }
}

function create(directory,title) {
  const s=api('post','/api/session',{title:`Synthetic worker model test: ${title}`,agent:'general',model:managerModel,location:{directory}});
  report.sessions.push(s.id); return s;
}

async function invoke(id, command, input) {
  const tool=prefix+command;
  await until(()=> {const t=session(id).time;return !(t.busy>(t.idle??0));},'driver idle');
  const receiptToken='RUN_'+randomUUID().slice(0,8);
  const text=`Synthetic test. Call ${tool} exactly once with this JSON: ${JSON.stringify(input)}. Do not change the arguments or use other tools. After the call, reply ${receiptToken}, even if the tool reports an error. Do not retry.`;
  prompt(id,text);
  // The API returns newest first. Only inspect tool calls after this exact
  // user prompt and once that turn is idle. A retry in an earlier turn is
  // never evidence for this call, even if it used the same tool name.
  const turn=await until(()=>{
    const all=messages(id);
    const anchor=all.findIndex(m=>m.type==='user'&&m.text===text);
    if(anchor<0) return;
    const newer=all.slice(0,anchor);
    if(!newer.some(m=>m.type==='idle')) return;
    return {user:all[anchor],newer};
  },tool);
  const calls=turn.newer.flatMap(m=>m.content??[]).filter(p=>p.type==='tool'&&p.name===tool&&['completed','error'].includes(p.state?.status));
  assert(calls.length,`No ${tool} call in turn ${turn.user.id}`);
  for(const call of calls) {
    assert.deepEqual(call.state.input,input,`Unexpected ${tool} arguments in turn ${turn.user.id}`);
    callPattern.set(call.id, { tool, id, message:turn.user.id, input:call.state.input });
  }
  const call=calls.at(-1);
  return (call.state.content??[]).map(c=>c.text??'').join('\n') || call.state.error;
}

let db;
try {
  setup();const mgr=create(a,'manager A'), other=create(b,'manager B');
  if(stage) await until(()=>[a,b].every(d=>api('get','/api/plugin'+locationQuery(d)).some(p=>p.id===stageID&&p.state?.status==='active')),'stage plugin loaded');
  const pathDB=stage?path.join(stageDb,'mailbox.db'):path.join(defaultDataDir(home),'mailbox.db');
  db=new DatabaseSync(pathDB,{readOnly:true});
  const ledger=db.prepare('SELECT session_id,manager,status FROM workers WHERE name=? AND manager=?');
  const track=entry=>{report.sessions.push(entry.session_id);report.workerIDs.push(entry.session_id);return entry.session_id;};
  const mission='Synthetic model control test. Do not use tools or message anyone. Reply exactly WORKER_MODEL_READY and wait.';
  const invalidName=`wm-invalid-${marker}`;
  const invalid=await invoke(mgr.id,'hire',{name:invalidName,mission,model:`${ref(sol)}#invalid-synthetic`});
  check('invalid hire effort rejected before creating a worker',/Effort.*is not available/.test(invalid)&&!ledger.get(invalidName,mgr.id)&&!api('get',`/api/session?search=${invalidName}&limit=15`).some(s=>s.title===`worker: ${invalidName}`));
  const name=`wm-explicit-${marker}`;
  const hired=await invoke(mgr.id,'hire',{name,mission,model:`${ref(sol)}#low`});
  if(!ledger.get(name,mgr.id)) throw Error(hired);
  const child=track(ledger.get(name,mgr.id));
  const original=session(child);
  check('hire records exact model and effort on a standalone worker',!original.parentID&&original.projectID===mgr.projectID&&same(original.model,sol,'low')&&hired.includes('#low'));
  const first=await until(()=>messages(child).find(m=>m.type==='assistant'&&m.content?.some(c=>c.type==='text'&&c.text.includes('WORKER_MODEL_READY'))),'first worker response');
  check('first worker reply uses the requested model and effort',same(first.model,sol,'low'));
  await until(()=>messages(child).some(m=>m.type==='idle'),'worker idle');
  const baseline=messages(child);
  const idleBefore=session(child).time;
  const notManager=await invoke(other.id,'set_model',{worker:child,effort:'xhigh'});
  check('unrelated session cannot change the worker by exact ID',/No active worker/.test(notManager)&&same(session(child).model,sol,'low'));
  const rejected=await invoke(mgr.id,'set_model',{worker:child,effort:'unsupported-synthetic'});
  check('unsupported switch effort leaves the worker unchanged',/Effort.*is not available/.test(rejected)&&same(session(child).model,sol,'low'));
  const effort=await invoke(mgr.id,'set_model',{worker:name,effort:'medium'});
  check('manager can change only effort by worker name',effort.includes('#medium')&&same(session(child).model,sol,'medium'));
  const modelChange=await invoke(mgr.id,'set_model',{worker:child,model:ref(managerModel),variant:'high'});
  check('manager can change both model and effort by full ID',modelChange.includes('#high')&&same(session(child).model,managerModel,'high'));
  const afterSwitch=messages(child);
  const priorIDs=new Set(baseline.map(m=>m.id));
  const newRows=afterSwitch.filter(m=>!priorIDs.has(m.id));
  const idleAfter=session(child).time;
  check('switch adds only native model markers without waking the worker or rewriting prior rows',
    idleBefore.busy===idleAfter.busy&&idleBefore.idle===idleAfter.idle&&
    JSON.stringify(baseline)===JSON.stringify(afterSwitch.filter(m=>priorIDs.has(m.id)))&&
    newRows.length===2&&newRows.every(m=>m.type==='model-switched')&&same(newRows[0].model,managerModel,'high')&&same(newRows[1].model,sol,'medium'));
  const token='AFTER_SWITCH_'+marker.toUpperCase();
  prompt(child,`Reply ${token}. Do not use tools.`);
  const later=await until(()=>messages(child).find(m=>m.type==='assistant'&&m.content?.some(c=>c.type==='text'&&c.text.includes(token))),'post-switch reply');
  check('next provider turn uses the new model and effort',same(later.model,managerModel,'high'));
  const reset=await invoke(mgr.id,'set_model',{worker:name,model:ref(sol)});
  check('model-only switch resets to that model’s default',reset.includes('#default')&&same(session(child).model,sol,'default'));
  const defaultToken='AFTER_DEFAULT_'+marker.toUpperCase();
  prompt(child,`Reply ${defaultToken}. Do not use tools.`);
  const defaultReply=await until(()=>messages(child).find(m=>m.type==='assistant'&&m.content?.some(c=>c.type==='text'&&c.text.includes(defaultToken))),'default-effort reply');
  check('the model’s default effort is used on its next provider turn',same(defaultReply.model,sol,'default'));
  const remoteName=`wm-remote-${marker}`;
  const remoteResult=await invoke(mgr.id,'hire',{name:remoteName,parent:other.id,mission,effort:'high'});
  const row=ledger.get(remoteName,other.id);
  if(!row) throw Error(remoteResult);
  const remote=track(row);
  const remoteInfo=session(remote);
  const agentModel=api('get','/api/agent'+locationQuery(b)).find(a=>a.id==='general').model;
  check('cross-project hire with effort-only resolves the target agent’s model',!remoteInfo.parentID&&remoteInfo.projectID===other.projectID&&same(remoteInfo.model,agentModel,'high'));
  const switched=await invoke(other.id,'set_model',{worker:remote,model:`${ref(sol)}#medium`});
  check('designated manager can set the delegated worker’s model after hire',switched.includes('#medium')&&same(session(remote).model,sol,'medium'));
  await until(()=>{const t=session(remote).time;return Boolean(t.idle&&t.idle>=t.busy);},'remote worker idle');
  api('post',`/api/session/${remote}/move`,{directory:a,delivery:'steer'});
  await until(()=>session(remote).projectID===mgr.projectID,'worker moved to the other existing synthetic project');
  const crossSwitch=await invoke(other.id,'set_model',{worker:remote,effort:'xhigh'});
  check('recorded manager can switch a worker now in a different project',crossSwitch.includes('#xhigh')&&same(session(remote).model,sol,'xhigh'));
  console.log(`NATIVE PASS ${mode} ${report.checks.length}`);
} finally {
  try {
    if(!stage) {
      // Test ledger rows are retained; retire the test workers before archiving.
      for(const id of report.workerIDs) {
        const result=await invoke(report.sessions[0],'fire',{worker:id});
        assert(/fired\./.test(result),result);
      }
    }
  } finally {
    db?.close();
    for(const id of report.sessions) api('patch',`/api/session/${id}`,{archived:true});
    for(const {file,config} of configs) {
      assert.equal(fs.readFileSync(file,'utf8'),config);fs.unlinkSync(file);
    }
    report.calls=[...callPattern.values()];
    fs.writeFileSync(path.join(gate,`native-${stage?'stage':'installed'}.json`),JSON.stringify(report,null,2));
  }
}

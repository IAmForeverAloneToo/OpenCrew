import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { buildSessionCrew } from '../../scripts/build-session-crew.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
test('playbook stage is an exclusive panel-free package that refuses startup outside its private profile', {skip:process.platform!=='win32'}, t=>{
  const root=fs.mkdtempSync(path.join(process.env.LOCALAPPDATA,'Temp','opencode','crew-playbook-stage-test-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const {directory,manifest}=buildSessionCrew(path.join(root,'stage'),{playbookStage:true});
  assert.equal(manifest.profile,'playbook-stage');
  assert.equal(manifest.mailboxSchemaVersion,2);
  const expected=['definitions.js','file-proofs.js','flow-proofs.js','graph-runs.js','host-tools.js','library.js','runs.js','stage-host.js'].map(f=>`dist/playbooks/${f}`);
  assert.deepEqual(manifest.files.filter(f=>f.path.startsWith('dist/playbooks/')).map(f=>f.path).sort(),expected);
  assert(!manifest.files.some(f=>f.path.startsWith('skills/')||f.path==='gui-experimental.cjs'));
  for(const f of manifest.files)assert.equal(sha256(fs.readFileSync(path.join(directory,f.path))),f.sha256);
  for(const mode of ['coreOnly','activation','supervisionStage','supervisionCutover','supervisionRelease']){
    assert.throws(()=>buildSessionCrew(path.join(root,mode),{playbookStage:true,[mode]:true}),/private playbook stage/);
    assert(!fs.existsSync(path.join(root,mode)));
  }
  const home=path.join(root,'home');const local=path.join(home,'AppData','Local');
  const data=path.join(local,'Temp','opencode','crew-playbook-fake');
  fs.mkdirSync(path.dirname(data),{recursive:true});
  const url=pathToFileURL(path.join(directory,'index.js')).href;
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    const entry=await import(${JSON.stringify(url)});
    try { await entry.setup({}); process.exitCode=5; }
    catch(error) { if(!/dedicated private stage.*No mailbox was opened/.test(error.message)) throw error; console.log('REFUSED'); }
  `],{encoding:'utf8',timeout:8000,env:{SystemRoot:process.env.SystemRoot,HOME:home,USERPROFILE:home,LOCALAPPDATA:local,
    OPENCODE_SIMULATE:'1',SESSION_LINK_DATA_DIR:data}});
  assert.equal(child.status,0,child.stderr);
  assert.equal(child.stdout.trim(),'REFUSED');
  assert(!fs.existsSync(data));
  assert(!fs.existsSync(path.join(home,'.local')));
});

test('the operator witness build option validates pins before output and cannot be used outside a private stage', {skip:process.platform!=='win32'},t=>{
  const root=fs.mkdtempSync(path.join(process.env.LOCALAPPDATA,'Temp','opencode','crew-playbook-witness-pin-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const out=path.join(root,'no-build');
  const pair=generateKeyPairSync('ed25519');
  const pin=pair.publicKey.export({format:'der',type:'spki'}).toString('base64url');
  for(const value of ['',null,'A'.repeat(59),pin+'=',`${pin}\n`,pair.publicKey,
    pair.privateKey.export({format:'der',type:'pkcs8'}).toString('base64url')]) {
    assert.throws(()=>buildSessionCrew(out,{playbookStage:true,playbookDecisionStagePublicKey:value}),/canonical Ed25519 SPKI public key/);
    assert(!fs.existsSync(out));
  }
  for(const options of [{},{coreOnly:true},{activation:true},{supervisionRelease:true}]) {
    assert.throws(()=>buildSessionCrew(out,{...options,playbookDecisionStagePublicKey:pin}),/only available in the private playbook stage/);
    assert(!fs.existsSync(out));
  }
});

test('only the explicit private witness artifact carries the three verification modules and the public pin', {skip:process.platform!=='win32'},t=>{
  const root=fs.mkdtempSync(path.join(process.env.LOCALAPPDATA,'Temp','opencode','crew-playbook-witness-tree-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const pin=generateKeyPairSync('ed25519').publicKey.export({format:'der',type:'spki'}).toString('base64url');
  const normal=buildSessionCrew(path.join(root,'normal'),{playbookStage:true});
  const witness=buildSessionCrew(path.join(root,'witness'),{playbookStage:true,playbookDecisionStagePublicKey:pin});
  const repeated=buildSessionCrew(path.join(root,'repeated'),{playbookStage:true,playbookDecisionStagePublicKey:pin});
  assert.deepEqual(witness.manifest,repeated.manifest);
  const normalFiles=new Map(normal.manifest.files.map(f=>[f.path,f.sha256]));
  const added=witness.manifest.files.filter(f=>!normalFiles.has(f.path)).map(f=>f.path).sort();
  assert.deepEqual(added,['decision-candidate.js','decision-receipt.js','decision-witness-stage.js'].map(f=>`dist/playbooks/${f}`));
  const changed=witness.manifest.files.filter(f=>normalFiles.has(f.path)&&normalFiles.get(f.path)!==f.sha256).map(f=>f.path);
  assert.deepEqual(changed,['index.js']);
  assert.equal(witness.manifest.profile,'playbook-stage');
  for(const item of witness.manifest.files)assert.equal(sha256(fs.readFileSync(path.join(witness.directory,item.path))),item.sha256);
  const entry=fs.readFileSync(path.join(witness.directory,'index.js'),'utf8');
  assert(entry.includes(JSON.stringify(pin)));
  assert(!entry.includes('privateKey'));
  const url=pathToFileURL(path.join(witness.directory,'index.js')).href;
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    const entry=await import(${JSON.stringify(url)});
    try { await entry.setup({}); process.exitCode=5; }
    catch(error) { if(!/dedicated private stage.*No mailbox was opened/.test(error.message)) throw error; console.log('REFUSED'); }
  `],{encoding:'utf8',timeout:8000,env:{SystemRoot:process.env.SystemRoot,HOME:root,USERPROFILE:root,LOCALAPPDATA:root}});
  assert.equal(child.status,0,child.stderr);
  assert.equal(child.stdout.trim(),'REFUSED');
  assert(!fs.existsSync(path.join(root,'.local')));
});

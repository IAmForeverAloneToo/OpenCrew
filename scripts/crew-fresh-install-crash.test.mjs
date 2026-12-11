import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createFreshCrewInstaller } from './session-crew-fresh-install.mjs';
import { initializeFreshCrewMailbox } from './session-crew-fresh-mailbox.mjs';

const engine=new URL('./session-crew-fresh-install.mjs',import.meta.url).href;
const bootstrap=new URL('./session-crew-fresh-mailbox.mjs',import.meta.url).href;

for(const [boundary,expected] of [
  ['mailbox-published',[true,false,false]],
  ['package-published',[true,true,false]],
  ['config-published',[true,true,true]],
])test(`fresh hard exit after ${boundary} refuses automatic replay`,{skip:process.platform!=='win32'},async t=>{
  const root=fs.mkdtempSync(path.join(process.env.LOCALAPPDATA,'Temp/opencode/crew-fresh-crash-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const home=path.join(root,'home');fs.mkdirSync(home);
  const packageDirectory=path.join(process.env.LOCALAPPDATA,'OpenCode/SessionCrew/qualified/0.5.0-67fc1422/package');
  const installer=createFreshCrewInstaller({home,packageDirectory,initializeMailbox:initializeFreshCrewMailbox,assertOffline:()=>true});
  const plan=await installer.preflight();
  const child=spawnSync(process.execPath,['--input-type=module','-'],{
    timeout:12000,encoding:'utf8',input:`
      import {createFreshCrewInstaller} from ${JSON.stringify(engine)};
      import {initializeFreshCrewMailbox} from ${JSON.stringify(bootstrap)};
      const installer=createFreshCrewInstaller({home:${JSON.stringify(home)},packageDirectory:${JSON.stringify(packageDirectory)},
        initializeMailbox:initializeFreshCrewMailbox,assertOffline:()=>true,
        onBoundary(name,record){if(name===${JSON.stringify(boundary)}&&record.status==='green')process.exit(71);}});
      await installer.apply({approval:${JSON.stringify(plan.approval)}});
      process.exit(72);
    `,
  });
  assert.equal(child.signal,null);
  assert.equal(child.status,71,child.stderr);
  const dest=[plan.destinations.mailbox,plan.destinations.plugin,plan.destinations.config];
  assert.deepEqual(dest.map(file=>fs.existsSync(file)),expected);
  const mailbox=path.join(dest[0],'mailbox.db');
  const identity=fs.lstatSync(mailbox,{bigint:true});
  const before=fs.readFileSync(mailbox);
  const config=expected[2]?fs.readFileSync(dest[2]):null;
  await assert.rejects(installer.preflight(),/previous fresh-install attempt/);
  await assert.rejects(installer.apply({approval:plan.approval}),/previous fresh-install attempt/);
  assert.deepEqual(dest.map(file=>fs.existsSync(file)),expected);
  assert.equal(fs.lstatSync(mailbox,{bigint:true}).ino,identity.ino);
  assert(fs.readFileSync(mailbox).equals(before));
  if(config)assert(fs.readFileSync(dest[2]).equals(config));
});

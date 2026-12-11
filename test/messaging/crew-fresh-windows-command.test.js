import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { parseFreshWindowsInstallArgs, runFreshWindowsInstaller } from '../../scripts/session-crew-install-fresh-windows.mjs';

const release=resolve('synthetic-crew-qualified-package');
const home=resolve('synthetic-crew-home');
const approval='a'.repeat(64);

test('fresh command has no override for deployment, target home, force, repair, or provider signing',()=>{
  for(const argv of [[],['rollback','--package',release],['preflight','--package','relative'],['apply','--package',release],
    ['apply','--package',release,'--approve','unspecified'],['preflight','--package',release,'--approve',approval],
    ['apply','--package',release,'--approve',approval,'--home',home],['preflight','--package',release,'--force','yes'],
    ['preflight','--operator-public-key',approval],['apply','--package',release,'--package',release]]) {
    assert.throws(()=>parseFreshWindowsInstallArgs(argv),/fresh Windows install/);
  }
  assert.deepEqual(parseFreshWindowsInstallArgs(['apply','--approve',approval,'--package',release]),{action:'apply',approval,packageDirectory:release});
});

test('fresh command proves verified host and offline state before invoking a private engine',async()=>{
  const calls=[];
  const dependencies={
    resolveHome:()=>home,
    verifyBinary(){calls.push('host');},
    assertOffline(value){assert.equal(value,home);calls.push('offline');return true;},
    initializeMailbox(){assert.fail('The CLI must not initialize outside the engine.');},
    makeInstaller(options){
      calls.push('engine');assert.deepEqual(options,{home,packageDirectory:release,assertOffline:dependencies.assertOffline,initializeMailbox:dependencies.initializeMailbox});
      return {preflight(){calls.push('plan');return{approval};},apply(input){calls.push('apply');assert.deepEqual(input,{approval});return{complete:true};}};
    },
  };
  assert.match(await runFreshWindowsInstaller(['--help'],dependencies),/fresh Windows install/);
  assert.deepEqual(calls,[]);
  assert.deepEqual(await runFreshWindowsInstaller(['preflight','--package',release],dependencies),{approval});
  assert.deepEqual(calls,['host','offline','engine','plan']);
  calls.length=0;
  assert.deepEqual(await runFreshWindowsInstaller(['apply','--package',release,'--approve',approval],dependencies),{complete:true});
  assert.deepEqual(calls,['host','offline','engine','apply']);
  calls.length=0;
  for(const [fence,fault] of [['verifyBinary',()=>{throw new Error('bad host');}],['assertOffline',()=>false]]) {
    await assert.rejects(runFreshWindowsInstaller(['apply','--package',release,'--approve',approval],{...dependencies,[fence]:fault}),/bad host|not proven offline/);
    assert(!calls.includes('engine'));
  }
});

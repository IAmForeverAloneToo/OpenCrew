import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { authorizeHire, readHireGrants, resolveHirePermissions } from '../../src/messaging/hire-policy.js';

test('self-hire works without grants, but a third-party hire requires exact trusted delegation and project', () => {
  const rules = readHireGrants({ hireDelegations: [{ caller: 'ses_a', manager: 'ses_b', projectID: 'project_2' }] });
  assert.doesNotThrow(() => authorizeHire([], 'ses_a', 'ses_a', 'project_1'));
  assert.doesNotThrow(() => authorizeHire(rules, 'ses_a', 'ses_b', 'project_2'));
  for (const [caller, manager, project] of [['ses_a', 'ses_b', 'project_1'], ['ses_a', 'ses_b', undefined], ['ses_c', 'ses_b', 'project_2'], ['ses_a', 'ses_c', 'project_2']]) {
    assert.throws(() => authorizeHire(rules, caller, manager, project), /explicit configured delegation/);
  }
  assert.throws(() => readHireGrants({ hireDelegations: [{ caller: '*', manager: 'ses_b', projectID: 'project_2' }] }), /exact/);
});

test('hire policy keeps configured and active agent restrictions and cannot override worker-agent denies with an ask', async () => {
  const dir = resolve('synthetic-policy');
  const rule = (action, effect, resource = '*') => ({ action, effect, resource });
  const policies = {
    caller: [rule('*', 'allow'), rule('archive', 'ask')],
    active: [rule('*', 'allow'), rule('edit', 'deny')],
    manager: [rule('knowledge', 'deny')],
    worker: [rule('archive', 'deny'), rule('write', 'allow')],
  };
  const observed = [];
  const getScope = async () => ({ agent: { async get({ agentID }) {
    observed.push(agentID);
    return { location: { directory: dir }, data: { id: agentID, permissions: policies[agentID] } };
  } } });
  const caller = { agent: 'caller', location: { directory: dir }, permissions: [rule('network', 'deny')] };
  const manager = { agent: 'manager', location: { directory: dir } };
  const rules = await resolveHirePermissions({ getScope, caller, callerAgent: 'active', manager, workerAgent: 'worker' });
  assert.deepEqual(new Set(observed), new Set(Object.keys(policies)));
  assert(rules.every(x => x.effect !== 'allow'));
  for (const r of [rule('*', 'ask'), rule('archive', 'ask'), rule('archive', 'deny'), rule('network', 'deny'), rule('edit', 'deny'), rule('knowledge', 'deny')]) assert(rules.some(x => x.action === r.action && x.resource === r.resource && x.effect === r.effect));
  assert.equal(rules.filter(r => r.action === 'archive').at(-1).effect, 'deny');
  await assert.rejects(resolveHirePermissions({ getScope, caller, manager, workerAgent: 'missing' }), /Could not verify/);
});

test('a session with no stored agent is checked under the agent its call runs as', async () => {
  const dir = resolve('synthetic-policy');
  const rule = (action, effect, resource = '*') => ({ action, effect, resource });
  const policies = { build: [rule('*', 'allow'), rule('edit', 'deny')], general: [rule('*', 'allow')], manager: [rule('knowledge', 'deny')] };
  const observed = [];
  const getScope = async () => ({ agent: { async get({ agentID }) {
    observed.push(agentID);
    return policies[agentID] ? { location: { directory: dir }, data: { id: agentID, permissions: policies[agentID] } } : null;
  } } });
  // `opencode run` without --agent: the session stores no agent, the call runs as build.
  const self = { id: 'ses_self', location: { directory: dir } };
  const rules = await resolveHirePermissions({ getScope, caller: self, callerAgent: 'build', manager: self, workerAgent: 'general' });
  assert.deepEqual(new Set(observed), new Set(['build', 'general']));
  assert(rules.some(r => r.action === 'edit' && r.effect === 'deny'), 'the active agent\'s denies still apply');
  // Same session given as two objects (the manager read separately).
  await resolveHirePermissions({ getScope, caller: self, callerAgent: 'build', manager: { ...self }, workerAgent: 'general' });
  // No agent anywhere: nothing can be checked.
  await assert.rejects(resolveHirePermissions({ getScope, caller: self, manager: self, workerAgent: 'general' }), /Could not identify the calling agent/);
  // A different manager session without an agent is not guessed.
  await assert.rejects(resolveHirePermissions({ getScope, caller: self, callerAgent: 'build', manager: { id: 'ses_other', location: { directory: dir } }, workerAgent: 'general' }),
    /manager session has no agent recorded/);
  // A recorded manager agent is still checked.
  const withManager = await resolveHirePermissions({ getScope, caller: self, callerAgent: 'build', manager: { id: 'ses_other', agent: 'manager', location: { directory: dir } }, workerAgent: 'general' });
  assert(withManager.some(r => r.action === 'knowledge' && r.effect === 'deny'));
});

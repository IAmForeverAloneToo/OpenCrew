import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { authorizeHire, readHireGrants, resolveHirePermissions } from '../../src/messaging/hire-policy.js';
import { restrictWorkerRules } from '../../src/messaging/worker-placement.js';

// OpenCode 2.x: agent rules, then session rules; the last rule whose action
// and resource match decides; no match is ask; a pattern allow never matches
// artifact_publish.
function wildcard(value, pattern) {
  let source = pattern.replaceAll('\\', '/').replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  if (source.endsWith(' .*')) source = `${source.slice(0, -3)}( .*)?`;
  return new RegExp(`^${source}$`, 's').test(value.replaceAll('\\', '/'));
}
const decide = (rules, action, resource) => rules.findLast(r =>
  !(r.effect === 'allow' && r.action !== action && action === 'artifact_publish') &&
  wildcard(action, r.action) && wildcard(resource, r.resource))?.effect;
const effective = (agent, session, action, resource = '*') => decide([...agent, ...session], action, resource) ?? 'ask';
const rank = { allow: 0, ask: 1, deny: 2 };

function agentRules(file) {
  const text = readFileSync(fileURLToPath(new URL(`../../agents/${file}`, import.meta.url)), 'utf8');
  const unquote = v => v.trim().replace(/^"(.*)"$/, '$1');
  return [...text.matchAll(/- action: (.+)\r?\n\s+resource: (.+)\r?\n\s+effect: (\w+)/g)]
    .map(([, action, resource, effect]) => ({ action: unquote(action), resource: unquote(resource), effect }));
}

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
  const worker = policies.worker;
  // The manager agent has no catch-all, so anything it does not name is an ask.
  assert.equal(effective(worker, rules, 'write'), 'ask');
  assert.equal(effective(worker, rules, 'archive'), 'deny', 'an inherited ask never softens the worker agent\'s deny');
  for (const action of ['network', 'edit', 'knowledge']) assert.equal(effective(worker, rules, action), 'deny');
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

test('a worker agent that denies everything but a few tools keeps those tools', async () => {
  const dir = resolve('synthetic-policy');
  const build = [{ action: '*', resource: '*', effect: 'allow' }, { action: 'read', resource: '*.env', effect: 'ask' },
    { action: 'read', resource: '*.env.*', effect: 'ask' }, { action: 'read', resource: '*.env.example', effect: 'allow' },
    { action: 'external_directory', resource: '*', effect: 'ask' }];
  for (const file of ['opencrew-explorer.md', 'opencrew-reviewer.md']) {
    const worker = agentRules(file);
    assert.deepEqual(worker[0], { action: '*', resource: '*', effect: 'deny' });
    const policies = { build, worker };
    const getScope = async () => ({ agent: { async get({ agentID }) {
      return { location: { directory: dir }, data: { id: agentID, permissions: policies[agentID] } };
    } } });
    const manager = { id: 'ses_manager', agent: 'build', location: { directory: dir }, permissions: [{ action: 'shell', resource: 'rm *', effect: 'deny' }] };
    const rules = await resolveHirePermissions({ getScope, caller: manager, callerAgent: 'build', manager, workerAgent: 'worker' });
    assert.notDeepEqual(rules.at(-1), { action: '*', resource: '*', effect: 'deny' }, file);
    for (const [action, resource] of [['read', 'src/a.js'], ['grep', '*'], ['glob', '*'], ['list', '*'], ['shell', 'git log'], ['opencrew_report', '*'], ['read', 'a.env.example']]) {
      assert.equal(effective(worker, rules, action, resource), 'allow', `${file}: ${action} ${resource}`);
    }
    assert.equal(effective(worker, rules, 'read', 'a.env'), 'ask', file);
    assert.equal(effective(worker, rules, 'edit', 'src/a.js'), 'deny', `${file}: still read-only`);
    assert.equal(effective(worker, rules, 'shell', 'rm -rf x'), 'deny', `${file}: the manager session's deny still applies`);
    assert.equal(effective(worker, rules, 'external_directory', '/tmp/x'), 'deny', `${file}: the worker's own deny beats the manager's ask`);
  }
});

test('a manager on a narrow agent hires a worker no wider than itself', () => {
  const narrow = [{ action: '*', resource: '*', effect: 'deny' }, { action: 'read', resource: '*', effect: 'allow' }, { action: 'opencrew_*', resource: '*', effect: 'allow' }];
  const general = [{ action: '*', resource: '*', effect: 'allow' }, { action: 'read', resource: '*.env', effect: 'ask' }];
  const rules = restrictWorkerRules(general, [{ rules: narrow, agent: true }]);
  assert.equal(effective(general, rules, 'read', 'src/a.js'), 'allow');
  assert.equal(effective(general, rules, 'read', 'a.env'), 'ask');
  assert.equal(effective(general, rules, 'opencrew_assign'), 'allow');
  assert.equal(effective(general, rules, 'edit', 'src/a.js'), 'deny');
});

test('worker rules are never looser than the worker agent or any inherited policy', () => {
  let seed = 7;
  const pick = list => { seed = (seed + 0x6D2B79F5) >>> 0; let t = Math.imul(seed ^ (seed >>> 15), seed | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return list[((t ^ (t >>> 14)) >>> 0) % list.length]; };
  const actions = ['*', 'read', 'edit', 'shell', 'artifact_publish', 'opencrew_*', 'opencrew_hire'];
  const resources = ['*', '*.env', '*.env.*', '*.env.example', 'src/*', 'src/a.js', 'git *'];
  const effects = ['allow', 'ask', 'deny'];
  const policy = () => Array.from({ length: pick([0, 1, 2, 3, 4, 5]) }, () => ({ action: pick(actions), resource: pick(resources), effect: pick(effects) }));
  const calls = ['read', 'edit', 'shell', 'artifact_publish', 'opencrew_hire', 'opencrew_x', 'grep']
    .flatMap(action => ['a.env', 'src/a.js', 'a.env.example', 'x', 'src/a.env', 'git', 'git log'].map(resource => [action, resource]));
  let exactChecks = 0;
  for (let round = 0; round < 3000; round++) {
    const worker = [...policy(), ...policy()];
    const sources = Array.from({ length: pick([0, 1, 2, 3]) }, () => ({ rules: policy(), agent: pick([true, false]) }));
    const rules = restrictWorkerRules(worker, sources);
    const simple = [worker, ...sources.map(s => s.rules)].flat().every(r => !/[*?]/.test(r.resource) || r.resource === '*');
    for (const [action, resource] of calls) {
      let want = decide(worker, action, resource) ?? 'ask';
      for (const s of sources) {
        const own = decide(s.rules, action, resource) ?? (s.agent ? 'ask' : 'allow');
        if (rank[own] > rank[want]) want = own;
      }
      const got = effective(worker, rules, action, resource);
      assert(rank[got] >= rank[want], JSON.stringify({ worker, sources, rules, action, resource, got, want }));
      // With plain names and `*` the result is exact, not just safe.
      if (simple && !/[*?]/.test(worker.concat(...sources.map(s => s.rules)).map(r => r.action === '*' ? '' : r.action).join(''))) {
        assert.equal(got, want, JSON.stringify({ worker, sources, rules, action, resource }));
        exactChecks++;
      }
    }
  }
  assert(exactChecks > 1000);
});

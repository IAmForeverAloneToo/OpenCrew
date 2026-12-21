// Model tiers (model-routing.js): option parsing, hiring and assigning by
// tier, budget step-downs, the roster and the panel, on the simulated host.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ATTEMPT, createHost, recordingManager } from './e2e-host.js';
import { readRoutingOptions, routingModelProblem, stepDown } from '../../src/messaging/model-routing.js';
import { readActInput } from '../../src/messaging/crew-panel.js';

const MANAGER = 'ses_manager';
const CHEAP = { providerID: 'acme', id: 'cheap' };
const MID = { providerID: 'acme', id: 'mid' };
const BIG = { providerID: 'acme', id: 'big', variants: [{ id: 'high' }, { id: 'low' }] };
const ROUTING = { light: 'acme/cheap', standard: 'acme/mid', strong: 'acme/big#high' };

async function setup(t, { options = {}, panel = false } = {}) {
  const host = await createHost(t, { label: 'routing', panel, options: { budgetCheckMs: 20, ...options } });
  host.models = [CHEAP, MID, BIG];
  host.defaultModel = MID;
  host.addSession(MANAGER, { title: 'Manager', brain: recordingManager() });
  // Workers take tasks and stay quiet, so nothing races the assertions.
  host.brainFor = () => async () => {};
  await host.start();
  return host;
}

const call = (host, name, input) => host.call(name, input, { sessionID: MANAGER });
async function hire(host, name, extra = {}) {
  const content = await call(host, 'opencrew_hire', { name, mission: `You are ${name}.`, ...extra });
  const id = /\((ses_worker\d+),/.exec(content)?.[1];
  assert(id, `hire failed: ${content}`);
  return { id, content };
}
const modelOf = (host, id) => host.session(id).info.model;
const routeOf = (host, id) => host.row('SELECT * FROM routing_workers WHERE session_id=?', id);

test('options: defaults, routing false, bad entries and role overrides', () => {
  const plain = readRoutingOptions({});
  assert.equal(plain.enabled, true);
  assert.deepEqual(plain.tiers, { light: null, standard: null, strong: null });
  assert.equal(plain.roles['opencrew-reviewer'], 'strong');
  assert.equal(plain.downgradeAt, 0.8);
  assert.deepEqual(plain.warnings, []);
  assert.equal(readRoutingOptions({ routing: false }).enabled, false);
  const odd = readRoutingOptions({ routing: { light: 'not a model', strong: 'acme/big#high', roles: { 'opencrew-explorer': null, build: 'strong', general: 'huge' }, downgradeAt: 2 } });
  assert.equal(odd.tiers.light, null);
  assert.equal(odd.tiers.strong, 'acme/big#high');
  assert.equal(odd.roles['opencrew-explorer'], undefined);
  assert.equal(odd.roles.build, 'strong');
  assert.equal(odd.roles.general, undefined);
  assert.equal(odd.downgradeAt, 0.8);
  assert.equal(odd.warnings.length, 3);
  assert.equal(readRoutingOptions({ routing: { downgradeAt: false } }).downgradeAt, null);
  assert.deepEqual(['light', 'standard', 'strong'].map(stepDown), ['light', 'light', 'standard']);
});

test('with no routing option a plain hire is unchanged', async t => {
  const host = await setup(t);
  const { id, content } = await hire(host, 'plain');
  assert.doesNotMatch(content, /tier/);
  assert.equal(modelOf(host, id), undefined);
  assert.equal(routeOf(host, id), undefined);
});

test('a hire by tier pins the tier model and the roster shows the tier', async t => {
  const host = await setup(t, { options: { routing: ROUTING } });
  const { id, content } = await hire(host, 'checker', { tier: 'light' });
  assert.match(content, /model acme\/cheap#default, light tier/);
  assert.deepEqual(modelOf(host, id), { ...CHEAP, variant: 'default' });
  assert.equal(routeOf(host, id).tier, 'light');
  const { id: strong } = await hire(host, 'judge', { tier: 'strong' });
  assert.deepEqual(modelOf(host, strong), { providerID: 'acme', id: 'big', variant: 'high' });
  const { id: low } = await hire(host, 'judge-lite', { tier: 'strong', effort: 'low' });
  assert.equal(modelOf(host, low).variant, 'low');
  assert.match(await call(host, 'opencrew_workers', {}), /checker \|[^\n]*model: acme\/cheap#default \(session pin, light tier\)/);
  assert.match(await call(host, 'opencrew_hire', { name: 'x', mission: 'm', tier: 'strong', model: 'acme/mid' }), /use model or tier, not both/);
  assert.match(await call(host, 'opencrew_hire', { name: 'x', mission: 'm', tier: 'huge' }), /light, standard or strong/);
});

test('role agents take their tier; a tier with no routing entry uses its role agent model line', async t => {
  const host = await setup(t, { options: { routing: { strong: 'acme/big' } } });
  // Routing sets strong: a reviewer hire is pinned to it.
  const { id: reviewer } = await hire(host, 'rev', { agent: 'opencrew-reviewer' });
  assert.deepEqual(modelOf(host, reviewer), { providerID: 'acme', id: 'big', variant: 'default' });
  assert.equal(routeOf(host, reviewer).source, 'role');
  // No routing entry for light: an explorer hire keeps its agent's own model.
  host.agentModels['opencrew-explorer'] = CHEAP;
  const { id: explorer } = await hire(host, 'exp', { agent: 'opencrew-explorer' });
  assert.equal(modelOf(host, explorer), undefined);
  assert.equal(routeOf(host, explorer).tier, 'light');
  // Naming the light tier for a general worker borrows the explorer's model.
  const { id: general } = await hire(host, 'gen', { tier: 'light' });
  assert.deepEqual(modelOf(host, general), { ...CHEAP, variant: 'default' });
  // A tier with no model anywhere falls back to the default and says so.
  const { content } = await hire(host, 'mid', { tier: 'standard' });
  assert.match(content, /standard tier has no model set, so the agent or project default model is used/);
  // A general worker with no tier is not routed.
  const { id: plain } = await hire(host, 'plain');
  assert.equal(routeOf(host, plain), undefined);
});

test('routing false hides the tier argument and refuses it', async t => {
  const host = await setup(t, { options: { routing: false } });
  const tools = await host.toolsFor(MANAGER);
  assert.equal(tools.opencrew_hire.input.properties.tier, undefined);
  assert.match(await call(host, 'opencrew_hire', { name: 'x', mission: 'm', tier: 'light' }), /tiers are turned off/);
  assert(host.rows('SELECT * FROM workers').length === 0);
});

test('a crew near its budget hires one tier down; an explicit model only gets a note', async t => {
  const host = await setup(t, { options: { routing: ROUTING } });
  const { id: first } = await hire(host, 'first', { tier: 'light' });
  host.session(first).info.cost = 8.5;
  await call(host, 'opencrew_budget', { action: 'set', scope: 'crew', limit_usd: 10, period: 'total' });
  const { id, content } = await hire(host, 'second', { tier: 'strong' });
  assert.match(content, /the crew is at 85% of its budget, so the worker runs on the standard tier instead of strong/i);
  assert.deepEqual(modelOf(host, id), { ...MID, variant: 'default' });
  assert.equal(routeOf(host, id).tier, 'standard');
  assert.equal(routeOf(host, id).asked, 'strong');
  const pinned = await hire(host, 'third', { model: 'acme/big' });
  assert.match(pinned.content, /at 85% of its budget; a lower tier would last longer/);
  assert.equal(routeOf(host, pinned.id), undefined);
});

test('assign with a tier moves the worker to that model before the task arrives', async t => {
  const host = await setup(t, { options: { routing: ROUTING } });
  const tasks = [];
  host.brainFor = () => async (ctx, messages) => {
    for (const m of messages) if (m.kind === 'task') tasks.push({ attempt: ATTEMPT.exec(m.text)?.[1], model: host.session(ctx.sessionID).info.model });
  };
  const { id } = await hire(host, 'fixer', { tier: 'light' });
  const reply = await call(host, 'opencrew_assign', { worker: 'fixer', text: 'Find the race in the poller.', tier: 'strong' });
  assert.match(reply, /asg_/);
  assert.match(reply, /fixer runs on the strong tier: acme\/big#high/);
  await host.until(() => tasks.length === 1, { what: 'the task' });
  assert.equal(tasks[0].model.id, 'big');
  assert.equal(routeOf(host, id).tier, 'strong');
  // Without a tier the worker keeps its model.
  await call(host, 'opencrew_assign', { worker: 'fixer', text: 'And the second one.' });
  assert.equal(modelOf(host, id).id, 'big');
  assert.match(await call(host, 'opencrew_assign', { worker: 'nobody', text: 'x', tier: 'light' }), /no active worker/);
});

test('opencrew_set_model takes a tier; a hand-picked model takes the worker off routing', async t => {
  const host = await setup(t, { options: { routing: ROUTING } });
  const { id } = await hire(host, 'w', { tier: 'light' });
  assert.match(await call(host, 'opencrew_set_model', { worker: 'w', tier: 'standard' }), /w runs on the standard tier: acme\/mid#default\. No turn was interrupted/);
  assert.equal(modelOf(host, id).id, 'mid');
  assert.match(await call(host, 'opencrew_set_model', { worker: 'w', model: 'acme/big' }), /now selects acme\/big#default/);
  assert.equal(routeOf(host, id), undefined);
  assert.match(await call(host, 'opencrew_set_model', { worker: 'w', model: 'acme/big', tier: 'light' }), /model or tier, not both/);
});

test('the budget warning steps a routed worker down one tier, once a month', async t => {
  const host = await setup(t, { options: { routing: ROUTING } });
  const { id } = await hire(host, 'spender', { tier: 'strong' });
  const { id: pinned } = await hire(host, 'pinned', { model: 'acme/big' });
  await call(host, 'opencrew_budget', { action: 'set', limit_usd: 1, period: 'total' });
  host.session(id).info.cost = 0.85;
  host.session(pinned).info.cost = 0.9;
  await host.until(() => host.inbox(MANAGER, 'org_notice').length >= 2, { what: 'two budget warnings' });
  const notices = host.inbox(MANAGER, 'org_notice').map(m => m.text);
  const mine = notices.find(text => text.includes('spender'));
  assert.match(mine, /BUDGET WARNING[^\n]*spender now runs on the standard tier \(acme\/mid#default\) instead of strong\. No reply needed/);
  assert.doesNotMatch(notices.find(text => text.includes('pinned')), /tier/);
  assert.equal(modelOf(host, id).id, 'mid');
  assert.equal(modelOf(host, pinned).id, 'big');
  assert.equal(routeOf(host, id).tier, 'standard');
  // Later checks do not step it again this month.
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(routeOf(host, id).tier, 'standard');
  assert.equal(host.modelSwitches.filter(s => s.sessionID === id).length, 1);
  assert.match(await call(host, 'opencrew_workers', {}), /spender \|[^\n]*standard tier \(asked strong; budget\)/);
});

test('the panel shows tiers and hires or assigns by tier', async t => {
  const host = await setup(t, { panel: true, options: { routing: ROUTING } });
  let request = 0;
  const act = input => host.panelCall('crewAct', { manager: MANAGER, requestID: `req_routing_${++request}`, ...input });
  const hired = await act({ action: 'hire', name: 'panel-hire', text: 'Hello.', tier: 'light' });
  assert.equal(hired.status, 'ok', hired.message);
  const id = /\((ses_worker\d+)/.exec(hired.message)?.[1];
  assert.equal(modelOf(host, id).id, 'cheap');
  const assigned = await act({ action: 'assign', worker: id, text: 'Review the diff.', tier: 'strong' });
  assert.equal(assigned.status, 'ok', assigned.message);
  assert.equal(modelOf(host, id).id, 'big');
  const view = await host.panelCall('crewOverview', { manager: MANAGER });
  assert.equal(view.routing.enabled, true);
  assert.equal(view.routing.tiers.light, 'acme/cheap');
  assert.deepEqual(view.routing.workers[id], { tier: 'strong', asked: 'strong', stepped: false });
  assert.throws(() => readActInput({ manager: MANAGER, action: 'hire', requestID: 'req_routing_x', name: 'n', text: 't', model: 'acme/mid', tier: 'light' }), /not both/);
  assert.throws(() => readActInput({ manager: MANAGER, action: 'assign', requestID: 'req_routing_y', worker: id, text: 't', tier: 'huge' }), /light, standard or strong/);
});

test('routing models are checked against the catalogue: typos, providers and efforts', () => {
  const catalogue = [CHEAP, MID, BIG, { providerID: 'other', id: 'mid' }];
  assert.equal(routingModelProblem('light', 'acme/cheap', catalogue), null);
  assert.equal(routingModelProblem('strong', 'acme/big#high', catalogue), null);
  assert.equal(routingModelProblem('strong', 'acme/big#default', catalogue), null);
  assert.equal(routingModelProblem('light', 'cheap', catalogue), null, 'a bare ID that one provider has');
  assert.equal(routingModelProblem('light', 'acme/cheep', catalogue),
    'routing.light is "acme/cheep", which is not one of OpenCode\'s models; did you mean acme/cheap?');
  assert.match(routingModelProblem('light', 'acmee/cheap', catalogue), /did you mean acme\/cheap\?$/);
  assert.match(routingModelProblem('light', 'zeta/cheap', catalogue), /did you mean acme\/cheap\?$/, 'the same model at another provider');
  assert.match(routingModelProblem('light', 'acme/something-else', catalogue), /not one of OpenCode's models\.$/);
  assert.match(routingModelProblem('standard', 'mid', catalogue), /several providers have; write it as providerID\/modelID/);
  assert.equal(routingModelProblem('strong', 'acme/big#ultra', catalogue),
    'routing.strong asks for effort "ultra", which acme/big does not have (it has: default, high, low).');
});

test('a mistyped routing model is reported at startup and its tier is refused with the reason', async t => {
  const host = await setup(t, { panel: true, options: { routing: { ...ROUTING, light: 'acme/cheep' } } });
  const roster = () => call(host, 'opencrew_workers', {});
  await host.until(async () => /Routing problem/.test(await roster()), { what: 'the startup model check' });
  assert.match(await roster(), /Routing problem: routing\.light is "acme\/cheep", which is not one of OpenCode's models; did you mean acme\/cheap\?/);
  const refused = await call(host, 'opencrew_hire', { name: 'scout', mission: 'You are scout.', tier: 'light' });
  assert.match(refused, /the light tier cannot be used: routing\.light is "acme\/cheep".*did you mean acme\/cheap\?.*fix the routing option in opencode\.json/);
  assert.equal(host.row(`SELECT COUNT(*) n FROM workers`).n, 0, 'nothing was hired');
  // Other tiers work, and a task on the broken tier is refused before it is sent.
  const { id } = await hire(host, 'reviewer', { tier: 'strong' });
  assert.equal(modelOf(host, id).id, 'big');
  assert.match(await call(host, 'opencrew_assign', { worker: id, text: 'Quick check.', tier: 'light' }), /light tier cannot be used.*No assignment was created/);
  assert.equal(host.row(`SELECT COUNT(*) n FROM assignments`).n, 0);
  // The panel's tier list says so.
  const view = await host.panelCall('crewOverview', { manager: MANAGER });
  assert.equal(view.routing.tiers.light, 'acme/cheep (not one of OpenCode\'s models: fix the routing option)');
  assert.equal(view.routing.tiers.strong, 'acme/big#high');
  assert.match(view.routing.problems.light, /did you mean acme\/cheap/);
});

test('correct routing models report no problem', async t => {
  const host = await setup(t, { panel: true, options: { routing: ROUTING } });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.doesNotMatch(await call(host, 'opencrew_workers', {}), /Routing problem/);
  const view = await host.panelCall('crewOverview', { manager: MANAGER });
  assert.equal(view.routing.problems, undefined);
});

test('a routing model whose provider has not loaded yet is checked again, and only the last try reports it', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { createModelRouting } = await import('../../src/messaging/model-routing.js');
  const db = new DatabaseSync(':memory:');
  const routing = createModelRouting({ db, options: { routing: { light: 'acme/cheap', strong: 'late/model' } } });
  // OpenCode lists its built-in provider first and the configured ones a
  // moment later.
  let catalogue = [{ providerID: 'builtin', id: 'free' }];
  const list = async () => ({ data: catalogue });
  assert.deepEqual(await routing.checkModels(list, { final: false }), { problems: [], pending: ['light', 'strong'] });
  catalogue = [CHEAP, { providerID: 'late', id: 'model' }];
  assert.deepEqual(await routing.checkModels(list, { final: false }), { problems: [], pending: [] });
  catalogue = [CHEAP];
  const last = await routing.checkModels(list, { final: true });
  assert.equal(last.problems.length, 1);
  assert.match(last.problems[0], /routing\.strong is "late\/model"/);
  // watchModels retries while names wait, then reports once.
  const changes = [];
  const watched = createModelRouting({ db, options: { routing: { light: 'acme/cheap', strong: 'nowhere/model' } } });
  const stop = watched.watchModels(async () => ({ data: [CHEAP] }), { delays: [5, 5], onChange: problems => changes.push(problems) });
  await new Promise(resolve => setTimeout(resolve, 60));
  stop();
  assert.equal(changes.length, 1, JSON.stringify(changes));
  assert.match(changes[0][0], /routing\.strong is "nowhere\/model"/);
  // OpenCode cannot list its models at first: the check tries again.
  const later = [];
  let reads = 0;
  const slow = createModelRouting({ db, options: { routing: { light: 'acme/cheep' } } });
  const stopSlow = slow.watchModels(async () => {
    reads += 1;
    if (reads < 3) throw new Error('the model list is not ready');
    return { data: [CHEAP] };
  }, { delays: [5, 5, 5], onChange: problems => later.push(problems) });
  await new Promise(resolve => setTimeout(resolve, 80));
  stopSlow();
  assert.equal(reads, 3);
  assert.equal(later.length, 1, JSON.stringify(later));
  assert.match(later[0][0], /did you mean acme\/cheap/);
  db.close();
});

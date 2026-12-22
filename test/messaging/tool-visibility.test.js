// Which OpenCrew tools each session's model requests carry. OpenCode sends
// every tool definition at every step, so a session that runs no crew should
// carry only the messaging tools, and a tool once shown must stay shown
// (a changed tool list invalidates the provider's prompt cache).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHost, diligentWorker, recordingManager } from './e2e-host.js';
import { BASE_TOOLS, TOOL_GROUPS } from '../../src/messaging/tool-visibility.js';

const MANAGER = 'ses_manager';
const PEER = 'ses_peer';
const OTHER = 'ses_other';

async function setup(t, options = {}) {
  const host = await createHost(t, { label: 'visibility', ...options });
  host.addSession(MANAGER, { title: 'Manager', brain: recordingManager() });
  host.addSession(PEER, { title: 'Peer' });
  host.addSession(OTHER, { title: 'Other' });
  host.brainFor = () => diligentWorker();
  await host.start();
  return host;
}

const LEAN = { options: { toolVisibility: 'lean' } };

const names = async (host, session) => Object.keys(await host.toolsFor(session)).sort();
const size = tools => Object.entries(tools)
  .reduce((sum, [name, def]) => sum + JSON.stringify({ name, description: def.description, input_schema: def.input }).length, 0);

async function hire(host, name) {
  const content = await host.call('opencrew_hire', { name, mission: `You are ${name}.` }, { sessionID: MANAGER });
  const id = /\((ses_worker\d+),/.exec(content)?.[1];
  assert(id, content);
  return id;
}

test('every registered tool is either in the base set or in exactly the groups that list it', async t => {
  const host = await setup(t);
  const registered = [...host.instances[0].tools.keys()];
  const grouped = new Set([...BASE_TOOLS, ...TOOL_GROUPS.flatMap(group => group.tools)]);
  for (const name of registered) assert(grouped.has(name), `${name} has no visibility rule`);
  for (const name of grouped) assert(registered.includes(name), `${name} is listed but not registered`);
});

test('lean: a session that runs no crew sees only the messaging tools, hire and the checklist, in a small fraction of the full size', async t => {
  const host = await setup(t, LEAN);
  assert.deepEqual(await names(host, PEER), [...BASE_TOOLS, 'opencrew_checklist'].sort());
  const all = Object.fromEntries([...host.instances[0].tools].map(([name, def]) => [name, { description: def.description, input: def.input }]));
  const base = await host.toolsFor(PEER);
  // hire's task field (a first task in the hire call) costs about 60 chars.
  // The checklist, for every session that talks to the user, about 1,500.
  assert(size(base) <= 6100, `base tools are ${size(base)} chars`);
  // Every tool at once: only a manager with a crew that uses every feature
  // carries all of them.
  assert(size(all) <= 17_400, `all tools are ${size(all)} chars`);
});

test('lean: hiring shows the manager its crew tools and the worker its report tools, and nothing more', async t => {
  const host = await setup(t, LEAN);
  const before = await names(host, MANAGER);
  const worker = await hire(host, 'parser');
  const manager = await names(host, MANAGER);
  for (const name of ['opencrew_assign', 'opencrew_assignment', 'opencrew_workers', 'opencrew_fire', 'opencrew_goal', 'opencrew_queue', 'opencrew_budget']) {
    assert(manager.includes(name), `manager misses ${name}`);
  }
  assert(!manager.includes('opencrew_run_start'), 'run tools wait for a second worker');
  assert(!manager.includes('opencrew_report'), 'a manager that is nobody\'s worker does not report');
  assert(before.length < manager.length);

  const seen = await names(host, worker);
  for (const name of ['opencrew_report', 'opencrew_assignment', 'opencrew_assignments', 'opencrew_send']) assert(seen.includes(name), `worker misses ${name}`);
  for (const name of ['opencrew_assign', 'opencrew_fire', 'opencrew_goal', 'opencrew_run_start']) assert(!seen.includes(name), `worker sees ${name}`);
  // It was not hired to lead a crew, so it cannot hire and is not offered to.
  assert(!seen.includes('opencrew_hire'), 'a worker that is not a lead sees opencrew_hire');

  await hire(host, 'tester');
  assert((await names(host, MANAGER)).includes('opencrew_run_start'));
});

test('the full loop works when every simulated model call must be a tool its request offered', async t => {
  const host = await setup(t);
  await hire(host, 'parser');
  const content = await host.call('opencrew_assign', { worker: 'parser', text: 'Write the parser.' }, { sessionID: MANAGER });
  const assignmentId = /Assignment (asg_\S+)/.exec(content)[1];
  await host.until(() => host.row('SELECT status FROM assignments WHERE id=?', assignmentId)?.status === 'submitted', { what: 'submission' });
  assert.deepEqual(host.toolErrors, []);
});

test('a simulated model call to a hidden tool is refused, so the e2e suite really checks visibility', async t => {
  const host = await setup(t);
  host.session(PEER).brain = async ctx => { await ctx.call('opencrew_report', { attempt_id: 'att_x', state: 'submitted', text: 'y' }); };
  await host.call('opencrew_send', { to: PEER, text: 'hello' }, { sessionID: OTHER });
  await host.until(() => host.toolErrors.length === 1, { what: 'the refused call' });
  assert.match(String(host.toolErrors[0].error.message), /did not offer/);
});

test('lean: a conversation turn shows reply and final; a dispatched request shows answer to the recipient and collect to the sender', async t => {
  const host = await setup(t, LEAN);
  assert(!(await names(host, PEER)).includes('opencrew_final'));
  await host.call('opencrew_converse', { to: PEER, text: 'Which port?', wait: false }, { sessionID: OTHER });
  const peer = await names(host, PEER);
  assert(peer.includes('opencrew_reply') && peer.includes('opencrew_final'));
  assert(!(await names(host, OTHER)).includes('opencrew_final'), 'the asker is not answering anything');

  await host.call('opencrew_dispatch', { to: [PEER], text: 'Status?' }, { sessionID: OTHER });
  assert((await names(host, PEER)).includes('opencrew_answer'));
  assert((await names(host, OTHER)).includes('opencrew_collect'));
  assert(!(await names(host, OTHER)).includes('opencrew_answer'));
});

test('tools stay shown after the reason goes away, also across a restart', async t => {
  const host = await setup(t);
  await hire(host, 'parser');
  const shown = await names(host, MANAGER);
  await host.call('opencrew_fire', { worker: 'parser' }, { sessionID: MANAGER });
  assert.deepEqual(await names(host, MANAGER), shown);
  await host.restart();
  assert.deepEqual(await names(host, MANAGER), shown);
});

test('toolVisibility "all" shows every tool to every session, as before', async t => {
  const host = await setup(t, { options: { toolVisibility: 'all' } });
  assert.equal((await names(host, PEER)).length, host.instances[0].tools.size);
  assert.deepEqual(host.sessionHooks.map(hook => hook.name), ['prompt', 'prompt', 'experimental.idle'],
    'no context hook is registered (only the worker agent keeper and the checklist)');
});

test('a lead keeps opencrew_hire; its own workers and a manager do not lose or gain it', async t => {
  const host = await setup(t);
  const content = await host.call('opencrew_hire', { name: 'lead', mission: 'You lead.', team_size: 2 }, { sessionID: MANAGER });
  const lead = /\((ses_worker\d+),/.exec(content)?.[1];
  assert(lead, content);
  assert((await names(host, lead)).includes('opencrew_hire'));
  assert((await names(host, MANAGER)).includes('opencrew_hire'));
  const sub = await host.call('opencrew_hire', { name: 'helper', mission: 'You help.' }, { sessionID: lead });
  const helper = /\((ses_worker\d+),/.exec(sub)?.[1];
  assert(helper, sub);
  assert(!(await names(host, helper)).includes('opencrew_hire'));
  // A session that has not been hired keeps hire, even after it starts managing.
  assert((await names(host, PEER)).includes('opencrew_hire'));
});

test('by default a session\'s tools are settled at its first step: hiring, conversing and dispatching add none', async t => {
  const host = await setup(t);
  const manager = await names(host, MANAGER);
  const peer = await names(host, PEER);
  const other = await names(host, OTHER);
  for (const name of ['opencrew_hire', 'opencrew_assign', 'opencrew_fire', 'opencrew_budget', 'opencrew_notes', 'opencrew_run_start',
    'opencrew_reply', 'opencrew_final', 'opencrew_answer', 'opencrew_collect']) assert(manager.includes(name), `a session misses ${name}`);
  assert(!manager.includes('opencrew_report'), 'only workers report');
  // Every tool a manager or a conversation partner needs is there from the start,
  // still a small request: it is read from the prompt cache at every step.
  const all = Object.fromEntries([...host.instances[0].tools].map(([name, def]) => [name, { description: def.description, input: def.input }]));
  const shown = Object.fromEntries(Object.entries(all).filter(([name]) => manager.includes(name)));
  assert(size(shown) <= 16_800, `a plain session's tools are ${size(shown)} chars`);

  await hire(host, 'parser');
  await hire(host, 'tester');
  await host.call('opencrew_converse', { to: PEER, text: 'Which port?', wait: false }, { sessionID: OTHER });
  await host.call('opencrew_dispatch', { to: [PEER], text: 'Status?' }, { sessionID: OTHER });
  assert.deepEqual(await names(host, MANAGER), manager);
  assert.deepEqual(await names(host, PEER), peer);
  assert.deepEqual(await names(host, OTHER), other);
});

test('compaction and generate requests get the same tools as the session, so they share its prompt cache', async t => {
  const host = await setup(t);
  const worker = await hire(host, 'parser');
  for (const session of [MANAGER, worker]) {
    const tools = Object.keys(await host.toolsFor(session)).sort();
    for (const kind of ['compaction', 'generate']) {
      assert.deepEqual(Object.keys(await host.toolsFor(session, undefined, kind)).sort(), tools, `${session} ${kind}`);
    }
  }
});

test('by default a worker starts with its report and notes tools and a lead with crew tools; a later note changes nothing', async t => {
  const host = await setup(t);
  const worker = await hire(host, 'parser');
  const seen = await names(host, worker);
  for (const name of ['opencrew_report', 'opencrew_assignment', 'opencrew_notes', 'opencrew_send']) assert(seen.includes(name), `worker misses ${name}`);
  for (const name of ['opencrew_hire', 'opencrew_assign', 'opencrew_fire', 'opencrew_run_start']) assert(!seen.includes(name), `worker sees ${name}`);
  await host.call('opencrew_notes', { action: 'post', text: 'Port 8080 is taken by the proxy.' }, { sessionID: MANAGER });
  assert.deepEqual(await names(host, worker), seen);

  const content = await host.call('opencrew_hire', { name: 'lead', mission: 'You lead.', team_size: 2 }, { sessionID: MANAGER });
  const lead = /\((ses_worker\d+),/.exec(content)?.[1];
  assert(lead, content);
  const leads = await names(host, lead);
  for (const name of ['opencrew_hire', 'opencrew_assign', 'opencrew_fire', 'opencrew_report', 'opencrew_notes', 'opencrew_run_start']) assert(leads.includes(name), `lead misses ${name}`);
  await host.call('opencrew_hire', { name: 'helper', mission: 'You help.' }, { sessionID: lead });
  assert.deepEqual(await names(host, lead), leads);
});

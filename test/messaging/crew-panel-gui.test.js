// Window half of the live OpenCrew panel (src/messaging/gui-experimental.cjs).
//
// Runs against a stub window SDK, a stub Solid and a stub document. No live
// OpenCode, mailbox or installed plugin is touched. The server half behind
// crewOverview and crewAct is covered in crew-live-panel.test.js.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { readGuiDefinition } from '../gui-definition-fixture.mjs';
import { CREW_PANEL_ID, DEFINITION } from '../../src/messaging/crew-panel.js';

const MANAGER = 'ses_panelManager01';
const OTHER_MANAGER = 'ses_panelManager02';
const DIRECTORY = 'C:/synthetic/project-A';
const guiCode = readFileSync(new URL('../../src/messaging/gui-experimental.cjs', import.meta.url), 'utf8');

function makeDocument() {
  const make = (tag) => ({
    tag, children: [], attrs: {}, listeners: {}, _text: '', value: '', checked: false,
    style: { props: {}, setProperty(key, value) { this.props[key] = String(value); }, getPropertyValue(key) { return this.props[key] ?? ''; } },
    setAttribute(key, value) { this.attrs[key] = String(value); },
    removeAttribute(key) { delete this.attrs[key]; },
    appendChild(child) { this.children.push(child); return child; },
    removeChild(child) { const index = this.children.indexOf(child); if (index >= 0) this.children.splice(index, 1); return child; },
    addEventListener(name, fn) { this.listeners[name] = fn; },
    get textContent() { return this._text; },
    set textContent(value) { this._text = String(value); },
  });
  return { createElement: make };
}

const allText = (el) => [el._text, ...el.children.map(allText)].join('\n');
const flush = async () => { for (let i = 0; i < 40; i += 1) await new Promise(resolve => setImmediate(resolve)); };
const settle = async () => { await flush(); await new Promise(resolve => setTimeout(resolve, 200)); await flush(); };
function findAll(el, match, out = []) {
  if (match(el)) out.push(el);
  for (const child of el.children) findAll(child, match, out);
  return out;
}
const find = (el, match) => findAll(el, match)[0];
const byAttr = (root, key, value) => find(root, el => value === undefined ? key in el.attrs : el.attrs[key] === value);
const click = (el) => { assert(el, 'element to click'); el.listeners.click(); };
// Goals, the queue, schedules and the crew budget live on the Plan tab.
const showPlan = async (m) => { click(byAttr(m.root, 'data-crew-view', 'plan')); await settle(); };
const showCrew = async (m) => { click(byAttr(m.root, 'data-crew-view', 'crew')); await settle(); };
function type(root, key, value) {
  const el = byAttr(root, 'data-crew-field', key);
  assert(el, `field ${key}`);
  el.value = value;
  (el.listeners.input ?? el.listeners.change)();
}

function worker(overrides = {}) {
  return {
    sessionID: 'ses_worker0001', name: 'alpha', role: 'researcher', state: 'running', retired: false,
    hiredAt: Date.now() - 600_000, busySince: Date.now() - 120_000, idleSince: null,
    model: { pinned: false, providerID: 'prov', id: 'model-a', effort: 'high', source: 'agent' },
    task: {
      assignmentID: 'asg_0001', attemptID: 'att_0001', revision: 1, status: 'picked_up', workState: 'picked_up',
      admission: 'admitted', phase: 'working', needs: null, summary: 'Summarize the auth flow',
      createdAt: Date.now() - 300_000, updatedAt: Date.now() - 240_000, admittedAt: Date.now() - 299_000,
      nudgedAt: null, stalledAt: null, canRetry: false, canHandOff: false, canClose: true, canReview: false,
    },
    reply: { kind: 'message', state: null, excerpt: 'Found 3 issues so far', at: Date.now() - 60_000 },
    ...overrides,
  };
}

function overview(workers, extra = {}) {
  const active = workers.filter(w => !w.retired);
  return {
    status: 'ok', actions: true, now: Date.now(), workers, more: false, notes: [],
    counts: {
      workers: active.length, running: active.filter(w => w.state === 'running').length,
      idle: active.filter(w => w.state === 'idle').length, needsYou: workers.filter(w => w.task?.needs).length,
      stalled: 0, retired: workers.length - active.length,
    },
    ...extra,
  };
}

function note(overrides = {}) {
  return {
    id: 'note_0a1b2c3d4e', kind: 'finding', text: 'web01 beacons to 203.0.113.7 every 60 seconds', evidence: 'dns.log: query c2.example',
    source: 'web01:/var/log/dns.log', tags: ['web01', 'c2'], confidence: 'high', author: 'alpha', authorSession: 'ses_worker0001', via: 'tool',
    assignmentID: 'asg_0001', status: 'active', statusReason: null, replaces: null, replacedBy: null, corroborations: 1,
    createdAt: Date.now() - 120_000, updatedAt: Date.now() - 60_000, ...overrides,
  };
}

function notesPage(list, extra = {}) {
  const active = list.filter(n => n.status === 'active');
  const counts = { active: active.length, finding: 0, lead: 0, ruled_out: 0, question: 0, closed: list.length - active.length };
  for (const n of active) counts[n.kind] += 1;
  return { status: 'ok', actions: true, board: MANAGER, own: true, notes: list, counts, nextCursor: null, ...extra };
}

// Mount the panel. rpc maps method -> async (input, options, manager) => reply.
function mount({ rpc = {}, solid = true, events = true, session = 'routed', doc = null, storage = null, screen = null } = {}) {
  const previous = globalThis.document;
  const hadStorage = Object.hasOwn(globalThis, 'localStorage');
  const previousStorage = hadStorage ? Object.getOwnPropertyDescriptor(globalThis, 'localStorage') : null;
  Object.defineProperty(globalThis, 'localStorage', { value: storage ?? undefined, configurable: true, writable: true });
  globalThis.document = doc || makeDocument();
  const calls = [];
  const listeners = [];
  const effects = [];
  const cleanups = [];
  const sdk = { Plugin: { define: plugin => plugin }, Panel: { id: 'panel' }, Command: { id: 'command' }, MenuItem: { id: 'menu-item' } };
  const solidStub = { createEffect(fn) { effects.push(fn); fn(); }, onCleanup(fn) { cleanups.push(fn); } };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', guiCode)(
    (name) => {
      if (name === '@opencode/plugin/gui') return sdk;
      if (name === 'solid-js' && solid) return solidStub;
      throw new Error(`Module not provided: ${name}`);
    },
    module, module.exports
  );
  const methods = {
    crewOverview: async () => overview([worker()]),
    crewRunPage: async () => ({ status: 'ok', runs: [], nextCursor: null, notes: [] }),
    crewAct: async () => ({ status: 'ok', action: 'assign', message: 'done', summary: 'assigned "x" to "alpha"' }),
    crewNotes: async () => notesPage([]),
    ...rpc,
  };
  const client = {
    rpc(definition) {
      assert.equal(definition.id, CREW_PANEL_ID);
      const api = Object.fromEntries(Object.keys(definition.methods).map(method => [method, async (input, options) => {
        calls.push({ method, input, options });
        if (!methods[method]) throw new Error(`unexpected ${method}`);
        return methods[method](input, options);
      }]));
      if (events) api.events = { on(name, fn) { listeners.push({ name, fn }); return () => { const i = listeners.findIndex(l => l.fn === fn); if (i >= 0) listeners.splice(i, 1); }; } };
      return api;
    },
  };
  const routed = (id = MANAGER, directory = DIRECTORY) => ({ id, location: { directory }, server: { id: 'srv_panel', client } });
  const props = { session: session === 'routed' ? routed() : session, tab: {}, screen: {} };
  const added = [];
  const tabCalls = [];
  const abort = new AbortController();
  const ctx = {
    id: CREW_PANEL_ID,
    signal: abort.signal,
    add: (registry, item) => added.push({ registry: registry.id, item }),
    sessions: { current: () => props.session },
    screen: { current: () => screen },
    layout: { open: () => {} },
    client: { rpc: () => assert.fail('the renderer-global client must not be used for a session-scoped request') },
    tabs: { open: (...args) => tabCalls.push(args) },
  };
  module.exports.default.setup(ctx);
  const panel = added.find(entry => entry.registry === 'panel').item;
  const root = panel.render(props);
  return {
    root, calls, listeners, added, panel, props, tabCalls, routed, methods,
    switchTo(id, directory) { props.session = routed(id, directory); for (const fn of effects) fn(); },
    emit(data = { reason: 'mailbox', at: Date.now() }, location = { directory: DIRECTORY }) {
      for (const l of [...listeners]) if (l.name === 'changed') l.fn({ type: `rpc.${CREW_PANEL_ID}.changed`, data, location });
    },
    restore() {
      abort.abort();
      for (const fn of cleanups) fn();
      globalThis.document = previous;
      if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
      else delete globalThis.localStorage;
    },
  };
}

test('the GUI definition is identical to the server definition, and rendering stays inert', () => {
  assert.deepEqual(readGuiDefinition(guiCode, CREW_PANEL_ID), DEFINITION);
  assert.doesNotMatch(guiCode, /innerHTML|outerHTML|insertAdjacentHTML|eval\(|new Function|createElement\(['"]script/);
  assert.doesNotMatch(guiCode, /require\(['"](node:|fs|path|child_process|electron)/);
  const m = mount();
  try {
    assert.deepEqual(m.added.map(entry => entry.registry).sort(), ['command', 'menu-item', 'panel']);
    assert.deepEqual(m.panel.list({ open: [] }), []);
    assert.equal(m.panel.list({ open: ['main'] })[0], m.panel.list({ open: ['main'] })[0], 'stable tab object');
  } finally { m.restore(); }
});

test('the crew loads in one scoped crewOverview call and shows status, task, stall and reply', async () => {
  const stalled = worker({
    sessionID: 'ses_worker0002', name: 'beta', state: 'idle', busySince: null, idleSince: Date.now() - 900_000,
    task: { ...worker().task, assignmentID: 'asg_0002', attemptID: 'att_0002', phase: 'stalled', needs: 'stalled', summary: 'Write the migration', stalledAt: Date.now() - 60_000, canRetry: true, canHandOff: true },
    reply: { kind: 'report', state: 'picked_up', excerpt: 'Starting now', at: Date.now() - 800_000 },
  });
  const m = mount({ rpc: { crewOverview: async () => overview([stalled, worker()]) } });
  try {
    await settle();
    assert.deepEqual(m.calls.map(c => c.method), ['crewOverview']);
    assert.deepEqual(m.calls[0].input, { manager: MANAGER });
    assert.deepEqual(m.calls[0].options, { location: { directory: DIRECTORY } });
    const text = allText(m.root);
    for (const expected of ['alpha', 'beta', 'Working', 'In progress', 'Summarize the auth flow', 'Found 3 issues so far',
      'Stalled', 'Write the migration', 'No report after a reminder', 'Needs you (1)', '1 working', '1 needs you', 'Model model-a']) {
      assert.match(text, new RegExp(expected.replace(/[()]/g, '\\$&')), expected);
    }
    assert.equal(byAttr(m.root, 'data-crew-status').attrs['data-crew-status'], 'ok');
    const needs = byAttr(m.root, 'data-crew-section', 'needs');
    assert(find(needs, el => el.attrs['data-crew-worker'] === 'ses_worker0002'), 'the stalled worker is under Needs you');
    // A stalled task offers retry and reassign; a running one offers stop.
    const beta = find(m.root, el => el.tag === 'article' && el.attrs['data-crew-worker'] === 'ses_worker0002');
    assert(byAttr(beta, 'data-crew-act', 'retry') && byAttr(beta, 'data-crew-act', 'handoff'));
    const alpha = find(m.root, el => el.tag === 'article' && el.attrs['data-crew-worker'] === 'ses_worker0001');
    assert(byAttr(alpha, 'data-crew-act', 'stop'));
    assert.equal(byAttr(alpha, 'data-crew-act', 'retry'), undefined);
  } finally { m.restore(); }
});

test('a worker card lists the worker\'s other live tasks under the one that needs you', async () => {
  const lead = { ...worker().task, assignmentID: 'asg_lead', phase: 'review', needs: 'review', summary: 'Check the report' };
  const queued = { ...worker().task, assignmentID: 'asg_next', phase: 'queued', needs: null, summary: 'Write the next part' };
  const m = mount({ rpc: { crewOverview: async () => overview([worker({ task: lead, tasks: [queued, lead], moreTasks: 2 })]) } });
  try {
    await settle();
    const card = find(m.root, el => el.tag === 'article' && el.attrs['data-crew-worker'] === 'ses_worker0001');
    const list = byAttr(card, 'data-crew-other-tasks');
    assert.equal(list.attrs['data-crew-other-tasks'], '3');
    const text = allText(card);
    for (const expected of ['Check the report', 'Also open: 3', 'Write the next part', 'and 2 more']) assert.match(text, new RegExp(expected), expected);
    assert(find(list, el => el.attrs['data-crew-task'] === 'asg_next'));
    assert.equal(find(list, el => el.attrs['data-crew-task'] === 'asg_lead'), undefined, 'the lead task is not listed twice');
  } finally { m.restore(); }
});

test('a lead\'s card shows its crew as a read-only tree with open buttons', async () => {
  const sub = (sessionID, name, extra = {}) => ({ sessionID, name, role: '', state: 'idle', busySince: null, idleSince: Date.now() - 60_000, task: null, crew: null, ...extra });
  const crew = {
    teamSize: 3, more: 1, total: 4,
    members: [
      sub('ses_sub01', 'north-hunter', { state: 'running', busySince: Date.now() - 30_000, task: { phase: 'working', needs: null, summary: 'Search the north logs', updatedAt: Date.now() } }),
      sub('ses_sub02', 'south-hunter', {
        task: { phase: 'review', needs: 'review', summary: 'Search the south logs', updatedAt: Date.now() },
        crew: { teamSize: 1, more: 0, total: 1, members: [sub('ses_sub03', 'deep-diver')] },
      }),
    ],
  };
  const m = mount({ rpc: { crewOverview: async () => overview([worker({ crew })], { counts: { workers: 1, running: 1, idle: 0, needsYou: 0, stalled: 0, retired: 0, subWorkers: 4 } }) } });
  try {
    await settle();
    const card = find(m.root, el => el.tag === 'article' && el.attrs['data-crew-worker'] === 'ses_worker0001');
    const tree = byAttr(card, 'data-crew-sub');
    assert.equal(tree.attrs['data-crew-sub'], '3');
    const text = allText(tree);
    for (const expected of ['Leads 3 workers \\(up to 3\\)\\. You hear only from this lead\\.', 'north-hunter', 'In progress', 'Search the north logs',
      'Lead to review', 'deep-diver', 'Leads 1 of up to 1', 'and 1 more']) assert.match(text, new RegExp(expected), expected);
    assert(find(tree, el => el.attrs['data-crew-sub-worker'] === 'ses_sub03'), 'the second level is nested');
    assert.equal(findAll(tree, el => el.attrs['data-crew-act']).length, 0, 'no manager actions on another lead\'s workers');
    assert.match(allText(m.root), /4 in sub-crews/);
    click(find(tree, el => el.attrs['data-crew-open'] === 'ses_sub01'));
    assert.deepEqual(m.tabCalls, [[{ server: 'srv_panel', id: 'ses_sub01' }, { focus: true }]]);
  } finally { m.restore(); }
});

test('hostile record text is shown verbatim and never becomes markup', async () => {
  const hostile = '<img src=x onerror=alert(1)><script>bad()</script>';
  const m = mount({ rpc: { crewOverview: async () => overview([worker({ name: hostile, role: hostile, task: { ...worker().task, summary: hostile }, reply: { kind: 'message', excerpt: hostile, at: Date.now() } })]) } });
  try {
    await settle();
    assert.match(allText(m.root), /<script>bad\(\)<\/script>/);
    assert.equal(findAll(m.root, el => el.tag === 'script' || el.tag === 'img').length, 0);
  } finally { m.restore(); }
});

test('a changed event refreshes the crew; another location or a burst stays cheap', async () => {
  let version = 0;
  const m = mount({ rpc: { crewOverview: async () => overview([worker({ name: `alpha-${++version}` })]) } });
  try {
    await settle();
    assert.equal(m.calls.length, 1);
    assert.equal(m.listeners.length, 1, 'subscribed once to changed');
    m.emit({ reason: 'mailbox', at: Date.now() }, { directory: 'C:/synthetic/elsewhere' });
    await settle();
    assert.equal(m.calls.length, 1, 'an event for another directory is ignored');
    for (let i = 0; i < 5; i += 1) m.emit();
    await settle();
    assert.equal(m.calls.length, 2, 'a burst of events causes one refetch');
    assert.match(allText(m.root), /alpha-2/);
    assert.equal(m.root.attrs['data-crew-live'], 'live');
  } finally { m.restore(); }
});

test('without event support the panel says so and still loads', async () => {
  const m = mount({ events: false });
  try {
    await settle();
    assert.equal(m.root.attrs['data-crew-live'], 'polling');
    assert.equal(m.calls.length, 1);
  } finally { m.restore(); }
});

test('switching sessions reloads at once and a late reply for the old session is dropped', async () => {
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const m = mount({ rpc: {
    crewOverview: async (input) => input.manager === MANAGER
      ? (await slow, overview([worker({ name: 'old-crew' })]))
      : overview([worker({ name: 'new-crew', sessionID: 'ses_worker0009' })]),
  } });
  try {
    await flush();
    m.switchTo(OTHER_MANAGER);
    await settle();
    release();
    await settle();
    assert.deepEqual(m.calls.map(c => c.input.manager), [MANAGER, OTHER_MANAGER]);
    const text = allText(m.root);
    assert.match(text, /new-crew/);
    assert.doesNotMatch(text, /old-crew/);
  } finally { m.restore(); }
});

test('hire sends one crewAct with the typed fields and refreshes', async () => {
  const acts = [];
  const m = mount({ rpc: { crewAct: async (input) => { acts.push(input); return { status: 'ok', action: 'hire', message: 'Hired standalone worker', summary: 'hired "gamma" (ses_worker0003)' }; } } });
  try {
    await settle();
    click(byAttr(m.root, 'data-crew-act', 'hire'));
    assert(byAttr(m.root, 'data-crew-form', 'hire'));
    click(byAttr(m.root, 'data-crew-submit', 'hire'));
    await flush();
    assert.equal(acts.length, 0, 'empty required fields are not sent');
    assert.match(allText(m.root), /Fill in the name and the first instructions first/);
    type(m.root, 'name', ' gamma ');
    type(m.root, 'role', 'tester');
    type(m.root, 'text', 'Run the test suite\nand report failures.');
    click(byAttr(m.root, 'data-crew-submit', 'hire'));
    await settle();
    assert.equal(acts.length, 1);
    const [act] = acts;
    assert.match(act.requestID, /^ui_[A-Za-z0-9_-]{8,}$/);
    assert.deepEqual({ ...act, requestID: 'x' }, {
      manager: MANAGER, action: 'hire', requestID: 'x', name: 'gamma', role: 'tester', text: 'Run the test suite\nand report failures.',
    });
    assert.equal(byAttr(m.root, 'data-crew-form', 'hire'), undefined, 'the form closes after success');
    assert.match(allText(m.root), /Hired "gamma"/);
    assert.equal(m.calls.filter(c => c.method === 'crewOverview').length, 2, 'refreshed after the action');
  } finally { m.restore(); }
});

test('assign, reassign, review, stop and fire each send the exact crewAct input', async () => {
  const review = worker({
    sessionID: 'ses_worker0004', name: 'delta', state: 'idle', busySince: null,
    task: { ...worker().task, assignmentID: 'asg_0004', attemptID: 'att_0004', status: 'submitted', phase: 'review', needs: 'review', canReview: true, canClose: false },
  });
  const blocked = worker({
    sessionID: 'ses_worker0005', name: 'epsilon', state: 'idle', busySince: null,
    task: { ...worker().task, assignmentID: 'asg_0005', attemptID: 'att_0005', status: 'blocked', phase: 'blocked', needs: 'blocked', canRetry: true, canHandOff: true },
  });
  const acts = [];
  const m = mount({ rpc: {
    crewOverview: async () => overview([review, blocked, worker()]),
    crewAct: async (input) => { acts.push(input); return { status: 'ok', action: input.action, message: 'ok', summary: 'ok' }; },
  } });
  const card = id => find(m.root, el => el.tag === 'article' && el.attrs['data-crew-worker'] === id);
  const strip = ({ requestID, ...rest }) => rest;
  try {
    await settle();
    click(byAttr(card('ses_worker0004'), 'data-crew-act', 'accept'));
    await settle();
    click(byAttr(card('ses_worker0005'), 'data-crew-act', 'handoff'));
    type(m.root, 'to', 'ses_worker0001');
    type(m.root, 'text', 'Finish the migration');
    type(m.root, 'reason', 'epsilon is blocked on access');
    click(byAttr(m.root, 'data-crew-submit', 'handoff'));
    await settle();
    // An empty task passes the stalled task on unchanged; only the reason is needed.
    click(byAttr(card('ses_worker0005'), 'data-crew-act', 'handoff'));
    assert.match(allText(card('ses_worker0005')), /Leave the task empty/);
    type(m.root, 'reason', 'still blocked');
    click(byAttr(m.root, 'data-crew-submit', 'handoff'));
    await settle();
    click(byAttr(card('ses_worker0001'), 'data-crew-act', 'assign'));
    type(m.root, 'text', 'Then write tests');
    click(byAttr(m.root, 'data-crew-submit', 'assign'));
    await settle();
    click(byAttr(card('ses_worker0001'), 'data-crew-act', 'stop'));
    click(byAttr(m.root, 'data-crew-submit', 'stop'));
    await settle();
    click(byAttr(card('ses_worker0005'), 'data-crew-act', 'fire'));
    click(byAttr(m.root, 'data-crew-submit', 'fire'));
    await settle();
    assert.deepEqual(acts.map(strip), [
      { manager: MANAGER, action: 'review', assignmentID: 'asg_0004', attemptID: 'att_0004', decision: 'accepted' },
      { manager: MANAGER, action: 'handoff', worker: 'ses_worker0001', attemptID: 'att_0005', text: 'Finish the migration', reason: 'epsilon is blocked on access' },
      { manager: MANAGER, action: 'handoff', worker: 'ses_worker0004', attemptID: 'att_0005', reason: 'still blocked' },
      { manager: MANAGER, action: 'assign', worker: 'ses_worker0001', text: 'Then write tests' },
      { manager: MANAGER, action: 'stop', worker: 'ses_worker0001' },
      { manager: MANAGER, action: 'fire', worker: 'ses_worker0005' },
    ]);
    assert.equal(new Set(acts.map(a => a.requestID)).size, acts.length, 'each action has its own request id');
    for (const call of m.calls.filter(c => c.method === 'crewAct')) assert.deepEqual(call.options, { location: { directory: DIRECTORY } });
  } finally { m.restore(); }
});

test('a refused action keeps the form and its text, and shows why', async () => {
  const m = mount({ rpc: { crewAct: async () => ({ status: 'error', action: 'assign', message: 'Error: worker "alpha" is archived; no assignment was created.' }) } });
  try {
    await settle();
    click(byAttr(m.root, 'data-crew-act', 'assign'));
    type(m.root, 'text', 'Keep this text');
    click(byAttr(m.root, 'data-crew-submit', 'assign'));
    await settle();
    assert.match(allText(m.root), /is archived; no assignment was created/);
    assert.equal(byAttr(m.root, 'data-crew-notice').attrs['data-crew-notice'], 'error');
    assert.equal(byAttr(m.root, 'data-crew-field', 'text').value, 'Keep this text');
  } finally { m.restore(); }
});

test('a live update while a form is open does not wipe what is being typed', async () => {
  let version = 0;
  const m = mount({ rpc: { crewOverview: async () => overview([worker({ role: `role-${++version}` })]) } });
  try {
    await settle();
    click(byAttr(m.root, 'data-crew-act', 'assign'));
    const field = byAttr(m.root, 'data-crew-field', 'text');
    type(m.root, 'text', 'half typed');
    m.emit();
    await settle();
    assert.equal(byAttr(m.root, 'data-crew-field', 'text'), field, 'the same field element stays mounted');
    assert.match(allText(m.root), /Paused while you type/);
    click(find(m.root, el => el.tag === 'button' && el._text === 'Cancel'));
    assert.match(allText(m.root), /role-2/, 'the held update shows once the form closes');
  } finally { m.restore(); }
});

test('with panel actions off the crew is read-only', async () => {
  const m = mount({ rpc: { crewOverview: async () => overview([worker()], { actions: false }) } });
  try {
    await settle();
    assert.equal(byAttr(m.root, 'data-crew-act'), undefined);
    assert(byAttr(m.root, 'data-crew-open', 'ses_worker0001'), 'Open still works');
    assert.match(allText(m.root), /panel actions are off/);
  } finally { m.restore(); }
});

test('Open navigates to the worker tab on the routed server', async () => {
  const m = mount();
  try {
    await settle();
    click(byAttr(m.root, 'data-crew-open', 'ses_worker0001'));
    assert.deepEqual(m.tabCalls, [[{ server: 'srv_panel', id: 'ses_worker0001' }, { focus: true }]]);
  } finally { m.restore(); }
});

test('unavailable, failed and empty replies stay inside the panel', async () => {
  for (const [reply, expected] of [
    [{ status: 'unavailable', reason: 'not visible' }, /not visible from this window/],
    [{ status: 'error', code: 'UNAVAILABLE', reason: 'the crew could not be read from this location' }, /Could not load the crew: the crew could not be read/],
    [overview([]), /No workers yet\. Hire one to get started\./],
  ]) {
    const m = mount({ rpc: { crewOverview: async () => reply } });
    try {
      await settle();
      assert.match(allText(m.root), expected);
    } finally { m.restore(); }
  }
  const thrown = mount({ rpc: { crewOverview: async () => { throw Object.assign(new Error('socket closed'), { type: 'rpc.unavailable' }); } } });
  try {
    await settle();
    assert.match(allText(thrown.root), /rpc\.unavailable: socket closed/);
    assert.equal(thrown.root.attrs['data-crew-live'], 'offline');
  } finally { thrown.restore(); }
});

test('no session or no server shows a hint and sends nothing', async () => {
  for (const [session, expected] of [
    [null, /Open a session to see its crew/],
    [{ id: MANAGER, location: { directory: DIRECTORY } }, /Waiting for this session to finish loading/],
  ]) {
    const m = mount({ session });
    try {
      await settle();
      assert.equal(m.calls.length, 0);
      assert.match(allText(m.root), expected);
    } finally { m.restore(); }
  }
});

test('the runs view reads at most ten runs and labels ready as not accepted', async () => {
  const m = mount({ rpc: { crewRunPage: async () => ({ status: 'ok', nextCursor: null, notes: [], runs: [{
    runID: 'run_0001', status: 'ready_for_decision', createdAt: 1, updatedAt: 2,
    steps: [{ phase: 'author', slot: 'a1', worker: 'ses_worker0001', state: 'submitted', workState: 'submitted', updatedAt: Date.now() }],
  }] }) } });
  try {
    await settle();
    click(byAttr(m.root, 'data-crew-view', 'runs'));
    await settle();
    const call = m.calls.find(c => c.method === 'crewRunPage');
    assert.deepEqual(call.input, { manager: MANAGER, limit: 10 });
    assert.equal(m.root.attrs['data-crew-current-view'], 'runs');
    assert.match(allText(m.root), /Ready for decision \(not accepted work\)/);
    assert(byAttr(m.root, 'data-crew-run', 'run_0001'));
  } finally { m.restore(); }
});

test('the panel opens only from its own command and menu item', () => {
  const m = mount();
  try {
    const command = m.added.find(entry => entry.registry === 'command').item;
    const menu = m.added.find(entry => entry.registry === 'menu-item').item;
    assert.equal(menu.menu, 'session.panel');
    assert.equal(typeof command.run, 'function');
  } finally { m.restore(); }
});

test('goals, the queue and budgets show under the crew when the server sends them', async () => {
  const organization = {
    goals: [
      { id: 'goal_a', title: 'Ship v1', parent: null, progress: { done: 1, waiting_review: 1, working: 1, blocked: 0, closed: 0, queued: 1 } },
      { id: 'goal_b', title: 'Docs', parent: 'goal_a', progress: { done: 0, waiting_review: 0, working: 0, blocked: 0, closed: 0, queued: 0 } },
    ],
    queued: [
      { id: 'job_1', status: 'queued', text: 'Write the changelog', worker: null, goal: 'goal_a', error: null },
      { id: 'job_2', status: 'failed', text: 'Old task', worker: 'beta', goal: null, error: 'its worker was retired' },
    ],
    schedules: [{ id: 'sch_1', status: 'active', every: '1h', nextRunAt: Date.now() + 1_800_000, text: 'Check CI' }],
    budgets: { ses_worker0001: { spent: 4.5, limit: 5, period: 'monthly', stopped: false } },
    crewBudget: { spent: 4.5, limit: 20, period: 'monthly' },
    paused: false,
  };
  const m = mount({ rpc: { crewOverview: async () => overview([worker()], { organization }) } });
  try {
    await settle();
    // The worker's own budget is on its row; the crew budget is a chip.
    assert.match(allText(m.root), /Budget: \$4\.50 of \$5\.00 this month/);
    assert.match(allText(byAttr(m.root, 'data-crew-count', 'budget')), /Crew \$4\.50 of \$20\.00 this month/);
    const alpha = find(m.root, el => el.tag === 'article' && el.attrs['data-crew-worker'] === 'ses_worker0001');
    // 90% of the budget shows an amber meter.
    assert.equal(find(alpha, el => el.attrs.class === 'ocw-meter').attrs['data-tone'], 'amber');
    assert.equal(byAttr(m.root, 'data-crew-section', 'goals'), undefined, 'goals are on the Plan tab');
    await showPlan(m);
    const text = allText(m.root);
    for (const expected of ['Goals (2)', 'Ship v1', '1 of 4 done · 1 to review · 1 in progress · 1 queued', 'Docs', 'Queue (1 waiting)',
      'Write the changelog', 'beta: Old task (its worker was retired)', 'Every 1h', 'Check CI · next in 30m',
      ]) {
      assert(text.includes(expected), expected);
    }
    assert.equal(byAttr(m.root, 'data-crew-goal', 'goal_b').attrs['data-depth'], '1');
    assert.equal(m.root.attrs['data-crew-current-view'], 'plan');
    assert.equal(m.calls.at(-1).method, 'crewOverview', 'the Plan tab reads the same overview');
  } finally { m.restore(); }
});

test('a worker at its budget is marked, and a crew without organization data shows no extra sections', async () => {
  const organization = { goals: [], queued: [], schedules: [], budgets: { ses_worker0001: { spent: 5.2, limit: 5, period: 'total', stopped: true } }, crewBudget: null, paused: true };
  const m = mount({ rpc: { crewOverview: async () => overview([worker()], { organization }) } });
  try {
    await settle();
    assert.match(allText(m.root), /Budget reached, no new work: \$5\.20 of \$5\.00 in total/);
    await showPlan(m);
    assert.match(allText(m.root), /Queue \(0 waiting\) · paused/);
  } finally { m.restore(); }
  const plain = mount();
  try {
    await settle();
    assert.equal(byAttr(plain.root, 'data-crew-view', 'plan').attrs.hidden, 'hidden', 'no Plan tab without organization data');
    assert.equal(byAttr(plain.root, 'data-crew-section', 'goals'), undefined);
    assert.equal(byAttr(plain.root, 'data-crew-section', 'queue'), undefined);
    assert.equal(byAttr(plain.root, 'data-crew-budget'), undefined);
  } finally { plain.restore(); }
});

function organizationData(extra = {}) {
  return {
    features: { goals: true, queue: true, budgets: true },
    goals: [{ id: 'goal_a', title: 'Ship v1', parent: null, progress: { done: 0, waiting_review: 0, working: 0, blocked: 0, closed: 0, queued: 0 } }],
    queued: [
      { id: 'job_1', status: 'queued', text: 'Write the changelog', worker: null, goal: null, error: null },
      { id: 'job_2', status: 'dispatching', text: 'Being assigned', worker: null, goal: null, error: null },
    ],
    schedules: [{ id: 'sch_1', status: 'active', every: '1h', nextRunAt: Date.now() + 1_800_000, text: 'Check CI' }],
    budgets: { ses_worker0001: { spent: 1, limit: 5, period: 'monthly', stopped: false, own: true } },
    crewBudget: { spent: 1, limit: 20, period: 'monthly' },
    eachBudget: { limit: 8, period: 'total' },
    paused: false,
    ...extra,
  };
}

test('goals, queue items, schedules and budgets each send the exact crewAct input from the panel', async () => {
  const acts = [];
  const m = mount({ rpc: {
    crewOverview: async () => overview([worker()], { organization: organizationData() }),
    crewAct: async (input) => { acts.push(input); return { status: 'ok', action: input.action, message: 'ok', summary: 'ok' }; },
  } });
  const strip = ({ requestID, ...rest }) => rest;
  const goalRow = () => byAttr(m.root, 'data-crew-goal', 'goal_a');
  try {
    await settle();
    await showPlan(m);
    // A new goal, then a sub-goal with the parent already chosen.
    click(byAttr(m.root, 'data-crew-act', 'goal-new'));
    click(byAttr(m.root, 'data-crew-submit', 'goal'));
    await flush();
    assert.match(allText(m.root), /Fill in the goal first/);
    type(m.root, 'title', 'Docs site');
    type(m.root, 'text', 'Public docs for v1');
    click(byAttr(m.root, 'data-crew-submit', 'goal'));
    await settle();
    click(byAttr(goalRow(), 'data-crew-act', 'goal-sub'));
    assert.match(allText(m.root), /New sub-goal/);
    type(m.root, 'title', 'API reference');
    click(byAttr(m.root, 'data-crew-submit', 'goal'));
    await settle();
    click(byAttr(goalRow(), 'data-crew-act', 'goal-done'));
    await settle();
    click(byAttr(goalRow(), 'data-crew-act', 'goal-drop'));
    assert.match(allText(goalRow()), /Tasks still waiting in the queue for this goal are cancelled/);
    click(byAttr(m.root, 'data-crew-submit', 'goal-drop'));
    await settle();

    // The queue: a repeating task for one worker, toward a goal, high priority.
    click(byAttr(m.root, 'data-crew-act', 'queue-new'));
    type(m.root, 'text', 'Run the nightly checks');
    type(m.root, 'worker', 'ses_worker0001');
    type(m.root, 'every', '1d');
    type(m.root, 'goal', 'goal_a');
    type(m.root, 'priority', '10');
    click(byAttr(m.root, 'data-crew-submit', 'queue'));
    await settle();
    click(byAttr(m.root, 'data-crew-act', 'queue-new'));
    type(m.root, 'text', 'Once, anyone');
    click(byAttr(m.root, 'data-crew-submit', 'queue'));
    await settle();
    const job = byAttr(m.root, 'data-crew-job', 'job_1');
    click(byAttr(job, 'data-crew-act', 'queue-cancel'));
    await settle();
    assert.equal(byAttr(byAttr(m.root, 'data-crew-job', 'job_2'), 'data-crew-act', 'queue-cancel'), undefined, 'a task being assigned cannot be cancelled');
    click(byAttr(m.root, 'data-crew-act', 'queue-pause'));
    await settle();
    const schedule = () => byAttr(m.root, 'data-crew-schedule', 'sch_1');
    click(byAttr(schedule(), 'data-crew-act', 'schedule-pause'));
    await settle();
    click(byAttr(schedule(), 'data-crew-act', 'schedule-remove'));
    await settle();

    // Budgets: a crew budget from the section, one worker's from its card, and removals.
    click(byAttr(m.root, 'data-crew-act', 'budget-new'));
    type(m.root, 'subject', 'crew');
    type(m.root, 'limit', 'lots');
    click(byAttr(m.root, 'data-crew-submit', 'budget'));
    await flush();
    assert.match(allText(m.root), /The limit must be a dollar amount/);
    type(m.root, 'limit', '$1,250.5');
    click(byAttr(m.root, 'data-crew-submit', 'budget'));
    await settle();
    await showCrew(m);
    const card = find(m.root, el => el.tag === 'article' && el.attrs['data-crew-worker'] === 'ses_worker0001');
    click(byAttr(card, 'data-crew-act', 'budget'));
    assert.match(allText(m.root), /Budget for alpha/);
    type(m.root, 'limit', '7.5');
    type(m.root, 'period', 'total');
    click(byAttr(m.root, 'data-crew-submit', 'budget'));
    await settle();
    await showPlan(m);
    for (const row of ['crew', 'each', 'ses_worker0001']) {
      click(byAttr(byAttr(m.root, 'data-crew-budget-row', row), 'data-crew-act', 'budget-remove'));
      await settle();
    }

    assert.deepEqual(acts.map(strip), [
      { manager: MANAGER, action: 'goal_create', title: 'Docs site', text: 'Public docs for v1' },
      { manager: MANAGER, action: 'goal_create', title: 'API reference', parentGoal: 'goal_a' },
      { manager: MANAGER, action: 'goal_update', goalID: 'goal_a', status: 'done' },
      { manager: MANAGER, action: 'goal_update', goalID: 'goal_a', status: 'dropped' },
      { manager: MANAGER, action: 'queue_add', text: 'Run the nightly checks', worker: 'ses_worker0001', goalID: 'goal_a', every: '1d', priority: 10 },
      { manager: MANAGER, action: 'queue_add', text: 'Once, anyone' },
      { manager: MANAGER, action: 'queue_cancel', itemID: 'job_1' },
      { manager: MANAGER, action: 'queue_pause' },
      { manager: MANAGER, action: 'queue_pause', itemID: 'sch_1' },
      { manager: MANAGER, action: 'queue_cancel', itemID: 'sch_1' },
      { manager: MANAGER, action: 'budget_set', scope: 'crew', limitUsd: 1250.5, period: 'monthly' },
      { manager: MANAGER, action: 'budget_set', scope: 'worker', worker: 'ses_worker0001', limitUsd: 7.5, period: 'total' },
      { manager: MANAGER, action: 'budget_remove', scope: 'crew' },
      { manager: MANAGER, action: 'budget_remove', scope: 'each' },
      { manager: MANAGER, action: 'budget_remove', scope: 'worker', worker: 'ses_worker0001' },
    ]);
    assert.equal(new Set(acts.map(a => a.requestID)).size, acts.length, 'each action has its own request id');
  } finally { m.restore(); }
});

test('assign can count toward a goal, and a paused queue offers resume', async () => {
  const acts = [];
  const idle = worker({ state: 'idle', busySince: null, task: null, reply: null });
  const m = mount({ rpc: {
    crewOverview: async () => overview([idle], { organization: organizationData({ paused: true, queued: [], schedules: [] }) }),
    crewAct: async (input) => { acts.push(input); return { status: 'ok', action: input.action, message: 'ok', summary: 'ok' }; },
  } });
  try {
    await settle();
    click(byAttr(m.root, 'data-crew-group', 'idle'));
    click(byAttr(m.root, 'data-crew-act', 'assign'));
    type(m.root, 'text', 'Write the README');
    type(m.root, 'goal', 'goal_a');
    click(byAttr(m.root, 'data-crew-submit', 'assign'));
    await settle();
    await showPlan(m);
    assert.match(allText(m.root), /Nothing queued/);
    click(byAttr(m.root, 'data-crew-act', 'queue-resume'));
    await settle();
    assert.deepEqual(acts.map(({ requestID, ...rest }) => rest), [
      { manager: MANAGER, action: 'assign', worker: 'ses_worker0001', text: 'Write the README', goalID: 'goal_a' },
      { manager: MANAGER, action: 'queue_resume' },
    ]);
  } finally { m.restore(); }
});

test('empty organization sections invite the first goal, task and budget; read-only panels show none of it', async () => {
  const empty = { features: { goals: true, queue: true, budgets: true }, goals: [], queued: [], schedules: [], budgets: {}, crewBudget: null, eachBudget: null, paused: false };
  const m = mount({ rpc: { crewOverview: async () => overview([worker()], { organization: empty }) } });
  try {
    await settle();
    await showPlan(m);
    const text = allText(m.root);
    assert.match(text, /No goals yet/);
    assert.match(text, /Nothing queued/);
    assert.match(text, /No budgets/);
  } finally { m.restore(); }
  const off = mount({ rpc: { crewOverview: async () => overview([worker()], { actions: false, organization: { ...empty, features: { goals: false, queue: true, budgets: false } } }) } });
  try {
    await settle();
    await showPlan(off);
    for (const id of ['goals', 'queue', 'budgets']) assert.equal(byAttr(off.root, 'data-crew-section', id), undefined, id);
    assert.equal(byAttr(off.root, 'data-crew-act', 'goal-new'), undefined);
  } finally { off.restore(); }
  const partial = mount({ rpc: { crewOverview: async () => overview([worker()], { organization: { ...empty, features: { goals: false, queue: true, budgets: false } } }) } });
  try {
    await settle();
    assert.equal(byAttr(partial.root, 'data-crew-act', 'budget'), undefined, 'no Set budget with budgets off');
    await showPlan(partial);
    assert.equal(byAttr(partial.root, 'data-crew-section', 'goals'), undefined);
    assert(byAttr(partial.root, 'data-crew-section', 'queue'));
  } finally { partial.restore(); }
});

test('the New tab list shows OpenCrew with an icon from the desktop set', () => {
  const m = mount();
  try {
    const menu = m.added.find(entry => entry.registry === 'menu-item').item;
    assert.equal(typeof menu.icon, 'string');
    assert.match(menu.icon, /^[a-z-]+$/);
  } finally { m.restore(); }
});

test('model tiers: cards show the tier, and hire and assign offer a tier picker', async () => {
  const acts = [];
  const idle = worker({ state: 'idle', busySince: null, task: null, reply: null });
  const routing = { enabled: true, tiers: { light: 'prov/small', standard: null, strong: 'prov/big#high' },
    workers: { ses_worker0001: { tier: 'standard', asked: 'strong', stepped: true } } };
  const m = mount({ rpc: {
    crewOverview: async () => overview([idle], { routing }),
    crewAct: async (input) => { acts.push(input); return { status: 'ok', action: input.action, message: 'ok', summary: 'ok' }; },
  } });
  try {
    await settle();
    click(byAttr(m.root, 'data-crew-group', 'idle'));
    assert.match(allText(m.root), /Model model-a · high \(standard tier, agent default\)/);
    assert.match(allText(m.root), /stepped down from strong to save budget/);
    assert(byAttr(m.root, 'data-crew-model', 'standard'));
    click(byAttr(m.root, 'data-crew-act', 'hire'));
    const picker = byAttr(m.root, 'data-crew-field', 'tier');
    assert(picker, 'the hire form has a tier picker');
    assert.match(allText(picker), /Light: quick checks · prov\/small/);
    assert.match(allText(picker), /Strong: reviews and hard bugs · prov\/big#high/);
    type(m.root, 'name', 'judge');
    type(m.root, 'text', 'Review the release.');
    type(m.root, 'tier', 'strong');
    type(m.root, 'model', 'prov/other');
    click(byAttr(m.root, 'data-crew-submit', 'hire'));
    await flush();
    assert.equal(acts.length, 0, 'a tier and a model together are not sent');
    assert.match(allText(m.root), /not both/);
    type(m.root, 'model', '');
    click(byAttr(m.root, 'data-crew-submit', 'hire'));
    await settle();
    click(byAttr(m.root, 'data-crew-act', 'assign'));
    type(m.root, 'text', 'Quick check');
    type(m.root, 'tier', 'light');
    click(byAttr(m.root, 'data-crew-submit', 'assign'));
    await settle();
    assert.deepEqual(acts.map(({ requestID, ...rest }) => rest), [
      { manager: MANAGER, action: 'hire', name: 'judge', text: 'Review the release.', tier: 'strong' },
      { manager: MANAGER, action: 'assign', worker: 'ses_worker0001', text: 'Quick check', tier: 'light' },
    ]);
  } finally { m.restore(); }
});

test('without routing data the hire form has no tier picker', async () => {
  const m = mount();
  try {
    await settle();
    click(byAttr(m.root, 'data-crew-act', 'hire'));
    assert.equal(byAttr(m.root, 'data-crew-field', 'tier'), undefined);
  } finally { m.restore(); }
});

test('the notes view reads the board and searches, filters and pages it', async () => {
  const long = 'x'.repeat(500);
  const m = mount({ rpc: {
    crewOverview: async () => overview([worker()], { noteBoard: { active: 2, latestAt: Date.now() } }),
    crewNotes: async (input) => notesPage([
      note(),
      note({ id: 'note_1111111111', kind: 'ruled_out', text: 'db02 is clean', evidence: long, confidence: 'medium', corroborations: 0, via: 'panel', tags: [], source: '' }),
    ], { nextCursor: input.cursor ? null : '17' }),
  } });
  try {
    await settle();
    assert.equal(byAttr(m.root, 'data-crew-view', 'notes').textContent, 'Notes (2)', 'the tab counts the board from the overview');
    assert.equal(byAttr(m.root, 'data-crew-notebar', 'bar').attrs.hidden, 'hidden', 'the search bar shows only in the notes view');
    click(byAttr(m.root, 'data-crew-view', 'notes'));
    await settle();
    assert.equal(m.root.attrs['data-crew-current-view'], 'notes');
    assert.equal(byAttr(m.root, 'data-crew-notebar', 'bar').attrs.hidden, undefined);
    assert.deepEqual(m.calls.filter(c => c.method === 'crewNotes').at(-1).input, { manager: MANAGER });
    assert.deepEqual(m.calls.filter(c => c.method === 'crewNotes').at(-1).options, { location: { directory: DIRECTORY } });
    const shown = allText(m.root);
    assert.match(shown, /web01 beacons to 203\.0\.113\.7 every 60 seconds/);
    assert.match(shown, /High confidence/);
    assert.match(shown, /Confirmed by 2/);
    assert.match(shown, /alpha · (just now|2m ago) · Source: web01:\/var\/log\/dns\.log · #web01 #c2 · asg_0001/);
    assert.match(shown, /You \(panel\)/);
    assert.match(shown, /2 active/);
    assert.match(shown, /1 finding\b/);
    assert.match(shown, /1 ruled out/);
    // Long evidence starts as a preview.
    const card = byAttr(m.root, 'data-crew-note', 'note_1111111111');
    assert.equal(byAttr(card, 'data-crew-evidence', 'preview').textContent.length, 401);
    click(byAttr(card, 'data-crew-act', 'note-evidence'));
    assert(byAttr(byAttr(m.root, 'data-crew-note', 'note_1111111111'), 'data-crew-evidence', 'full'));

    const search = byAttr(m.root, 'data-crew-note-search', 'input');
    search.value = '  beacons ';
    search.listeners.input();
    search.value = '  beacons 203 ';
    search.listeners.input();
    await settle();
    await new Promise(resolve => setTimeout(resolve, 350));
    await flush();
    const searches = m.calls.filter(c => c.method === 'crewNotes' && c.input.q);
    assert.equal(searches.length, 1, 'typing is debounced into one search');
    assert.deepEqual(searches[0].input, { manager: MANAGER, q: 'beacons 203' });
    const kind = byAttr(m.root, 'data-crew-note-kind', 'select');
    kind.value = 'ruled_out';
    kind.listeners.change();
    await settle();
    assert.deepEqual(m.calls.at(-1).input, { manager: MANAGER, q: 'beacons 203', kind: 'ruled_out' });
    const withdrawn = byAttr(m.root, 'data-crew-note-all', 'input');
    withdrawn.checked = true;
    withdrawn.listeners.change();
    await settle();
    assert.deepEqual(m.calls.at(-1).input, { manager: MANAGER, q: 'beacons 203', kind: 'ruled_out', all: true });
    click(byAttr(m.root, 'data-crew-act', 'notes-older'));
    await settle();
    assert.equal(m.calls.at(-1).input.cursor, '17');
    // A live change reloads the notes view, not the crew.
    const before = m.calls.length;
    m.emit();
    await settle();
    assert.equal(m.calls.slice(before).filter(c => c.method === 'crewNotes').length, 1);
    assert.equal(m.calls.slice(before).filter(c => c.method === 'crewOverview').length, 0);
  } finally { m.restore(); }
});

test('adding and retracting a note send the exact crewAct input', async () => {
  const acts = [];
  const m = mount({ rpc: {
    crewNotes: async () => notesPage([note()]),
    crewAct: async (input) => { acts.push(input); return { status: 'ok', action: input.action, message: 'Posted', summary: 'added a crew note' }; },
  } });
  try {
    await settle();
    click(byAttr(m.root, 'data-crew-view', 'notes'));
    await settle();
    click(byAttr(m.root, 'data-crew-act', 'note-new'));
    click(byAttr(m.root, 'data-crew-submit', 'note'));
    await flush();
    assert.equal(acts.length, 0);
    assert.match(allText(m.root), /Fill in the note first/);
    type(m.root, 'text', 'Server  was rebooted\nat 03:00');
    type(m.root, 'noteKind', 'lead');
    type(m.root, 'source', 'change log');
    type(m.root, 'evidence', 'CHG-1234\napproved');
    click(byAttr(m.root, 'data-crew-submit', 'note'));
    await settle();
    assert.equal(acts.length, 1);
    assert.deepEqual({ ...acts[0], requestID: 'x' }, {
      manager: MANAGER, action: 'note_post', requestID: 'x', text: 'Server was rebooted at 03:00', noteKind: 'lead', confidence: 'medium',
      source: 'change log', evidence: 'CHG-1234\napproved',
    });
    click(byAttr(m.root, 'data-crew-act', 'note-retract'));
    type(m.root, 'reason', 'false positive');
    click(byAttr(m.root, 'data-crew-submit', 'note-retract'));
    await settle();
    assert.deepEqual({ ...acts[1], requestID: 'x' }, { manager: MANAGER, action: 'note_retract', requestID: 'x', noteID: 'note_0a1b2c3d4e', reason: 'false positive' });
  } finally { m.restore(); }
});

test('export shows the board as Markdown to copy or save', async () => {
  const copied = [];
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async (value) => { copied.push(value); } } }, configurable: true });
  const m = mount({ rpc: {
    crewNotes: async (input) => (input.markdown ? notesPage([note()], { markdown: '# Crew notes\n\n## Findings\n' }) : notesPage([note()])),
  } });
  try {
    await settle();
    click(byAttr(m.root, 'data-crew-view', 'notes'));
    await settle();
    click(byAttr(m.root, 'data-crew-act', 'notes-export'));
    await settle();
    assert.deepEqual(m.calls.find(c => c.input.markdown).input, { manager: MANAGER, markdown: true });
    assert.equal(byAttr(m.root, 'data-crew-export', 'markdown').value, '# Crew notes\n\n## Findings\n');
    click(byAttr(m.root, 'data-crew-act', 'notes-copy'));
    await settle();
    assert.deepEqual(copied, ['# Crew notes\n\n## Findings\n']);
    assert.match(allText(m.root), /Copied the notes as Markdown/);
    assert(byAttr(m.root, 'data-crew-act', 'notes-save'));
  } finally {
    m.restore();
    if (prior) Object.defineProperty(globalThis, 'navigator', prior); else delete globalThis.navigator;
  }
});

test('the notes view explains an empty board, no crew, notes turned off and a read-only panel', async () => {
  const cases = [
    [notesPage([]), /No notes yet\. Workers post findings here with opencrew_notes/],
    [{ ...notesPage([]), board: null }, /No crew yet/],
    [{ status: 'disabled', reason: 'off' }, /Crew notes are turned off/],
    [{ status: 'unavailable', reason: 'x' }, /not visible from this window/],
  ];
  for (const [reply, expected] of cases) {
    const m = mount({ rpc: { crewNotes: async () => reply } });
    try {
      await settle();
      click(byAttr(m.root, 'data-crew-view', 'notes'));
      await settle();
      assert.match(allText(m.root), expected);
      assert.equal(byAttr(m.root, 'data-crew-act', 'notes-export'), undefined, 'nothing to export');
    } finally { m.restore(); }
  }
  const readOnly = mount({ rpc: { crewNotes: async () => ({ ...notesPage([note()]), actions: false }) } });
  try {
    await settle();
    click(byAttr(readOnly.root, 'data-crew-view', 'notes'));
    await settle();
    assert.equal(byAttr(readOnly.root, 'data-crew-act', 'note-new'), undefined);
    assert.equal(byAttr(readOnly.root, 'data-crew-act', 'note-retract'), undefined);
    assert(byAttr(readOnly.root, 'data-crew-act', 'notes-export'), 'a read-only panel can still export');
  } finally { readOnly.restore(); }
});

test('a submitted report waits for the manager session; only an ignored reminder makes it the person\'s', async () => {
  const sent = Date.now() - 90_000;
  const waiting = worker({
    sessionID: 'ses_worker0006', name: 'zeta', state: 'idle', busySince: null, idleSince: Date.now() - 60_000,
    task: { ...worker().task, assignmentID: 'asg_0006', attemptID: 'att_0006', status: 'submitted', workState: 'submitted', phase: 'review', needs: null,
      canReview: true, canClose: false, review: { sentAt: sent, remindedAt: null, overdue: false } },
  });
  const ignored = worker({
    sessionID: 'ses_worker0007', name: 'eta', state: 'idle', busySince: null, idleSince: Date.now() - 60_000,
    task: { ...worker().task, assignmentID: 'asg_0007', attemptID: 'att_0007', status: 'submitted', workState: 'submitted', phase: 'review', needs: 'review',
      canReview: true, canClose: false, review: { sentAt: sent, remindedAt: sent + 30_000, overdue: true } },
  });
  const m = mount({ rpc: { crewOverview: async () => overview([waiting, ignored]) } });
  const card = id => find(m.root, el => el.tag === 'article' && el.attrs['data-crew-worker'] === id);
  try {
    await settle();
    const calm = allText(card('ses_worker0006'));
    assert.match(calm, /Waiting for manager review/);
    assert.match(calm, /Sent to the manager .*; it reviews the report\./);
    assert.doesNotMatch(calm, /Ready for your review/);
    assert.equal(byAttr(card('ses_worker0006'), 'data-crew-act', 'accept').attrs['data-kind'], undefined, 'Accept stays available but does not lead');
    const withManager = byAttr(m.root, 'data-crew-section', 'manager');
    assert(find(withManager, el => el.attrs['data-crew-worker'] === 'ses_worker0006'), 'a report the manager is reviewing is under With the manager');
    assert.match(allText(withManager), /With the manager \(1\)/);

    const late = allText(card('ses_worker0007'));
    assert.match(late, /Manager hasn't reviewed/);
    assert.match(late, /The manager was reminded but has not reviewed this report/);
    assert.equal(byAttr(card('ses_worker0007'), 'data-crew-act', 'accept').attrs['data-kind'], 'primary');
    const needs = byAttr(m.root, 'data-crew-section', 'needs');
    assert(find(needs, el => el.attrs['data-crew-worker'] === 'ses_worker0007'), 'an ignored reminder puts the review under Needs you');
    assert.match(allText(m.root), /1 needs you/);
  } finally { m.restore(); }
});

test('the panel is its own scroll container, so a long crew can be scrolled in the side panel', () => {
  // .ocw is a fixed frame the size of the side panel; .ocw-scroll inside it
  // scrolls, so a background's decoration stays put behind the list.
  const frame = /\n\.ocw\{([^}]*)\}/.exec(guiCode)?.[1] ?? '';
  for (const part of ['height:100%', 'min-height:0', 'overflow:hidden', 'flex-direction:column']) assert(frame.includes(part), `.ocw has ${part}`);
  const scroll = /\n\.ocw-scroll\{([^}]*)\}/.exec(guiCode)?.[1] ?? '';
  for (const part of ['overflow-y:auto', 'min-height:0', 'flex:1 1 auto', 'align-content:start']) assert(scroll.includes(part), `.ocw-scroll has ${part}`);
  const m = mount();
  try {
    const layers = m.root.children.map(el => el.attrs.class ?? el.tag);
    assert.deepEqual(layers, ['style', 'style', 'ocw-fx', 'ocw-scroll', 'ocw-fx-over']);
    assert(find(m.root.children[3], el => el.attrs.class === 'ocw-top'), 'the sticky top bar scrolls with the list');
  } finally { m.restore(); }
});

// A crew big enough that rows start shut: one needs the person, two work,
// one waits for the manager and six are idle.
function bigCrew() {
  const idle = (i) => worker({
    sessionID: `ses_idle000${i}`, name: `idle-${i}`, state: 'idle', busySince: null, idleSince: Date.now() - 60_000, task: null, reply: null,
    model: { pinned: false, providerID: 'prov', id: 'model-p', effort: null, source: 'project' },
  });
  return [
    worker({ sessionID: 'ses_work0001', name: 'alpha' }),
    worker({ sessionID: 'ses_work0002', name: 'beta', task: { ...worker().task, assignmentID: 'asg_0002', summary: 'Fix the login bug' } }),
    worker({ sessionID: 'ses_stuck001', name: 'gamma', state: 'idle', busySince: null, idleSince: Date.now() - 60_000,
      task: { ...worker().task, assignmentID: 'asg_0003', status: 'blocked', workState: 'blocked', phase: 'blocked', needs: 'blocked', canRetry: true, summary: 'Deploy the API' } }),
    worker({ sessionID: 'ses_review01', name: 'delta', state: 'idle', busySince: null, idleSince: Date.now() - 60_000,
      task: { ...worker().task, assignmentID: 'asg_0004', status: 'submitted', workState: 'submitted', phase: 'review', canReview: true, summary: 'Audit the docs' } }),
    ...[1, 2, 3, 4, 5, 6].map(idle),
  ];
}

test('the crew is grouped by what is happening, and rows open on click', async () => {
  const m = mount({ rpc: { crewOverview: async () => overview(bigCrew()) } });
  const card = id => find(m.root, el => el.tag === 'article' && el.attrs['data-crew-worker'] === id);
  try {
    await settle();
    const sections = findAll(m.root, el => 'data-crew-section' in el.attrs).map(el => el.attrs['data-crew-section']);
    assert.deepEqual(sections, ['needs', 'working', 'manager', 'idle']);
    assert.match(allText(m.root), /Needs you \(1\)[\s\S]*Working \(2\)[\s\S]*With the manager \(1\)[\s\S]*Idle and done \(6\)/);
    assert.equal(byAttr(m.root, 'data-crew-view', 'crew')._text, 'Crew (10)');

    // A row that needs the person starts open; the others are one line.
    assert.equal(card('ses_stuck001').attrs['data-open'], 'true');
    assert(byAttr(card('ses_stuck001'), 'data-crew-act', 'retry'));
    assert.equal(card('ses_work0002').attrs['data-open'], 'false');
    assert.match(allText(card('ses_work0002')), /beta[\s\S]*In progress[\s\S]*Fix the login bug/);
    assert.equal(byAttr(card('ses_work0002'), 'data-crew-open'), undefined, 'a shut row shows no buttons');
    click(byAttr(card('ses_work0002'), 'data-crew-row', 'ses_work0002'));
    assert.equal(card('ses_work0002').attrs['data-open'], 'true');
    assert.equal(byAttr(card('ses_work0002'), 'data-crew-row').attrs['aria-expanded'], 'true');
    assert(byAttr(card('ses_work0002'), 'data-crew-open', 'ses_work0002'));
    assert.match(allText(card('ses_work0002')), /asg_0002/, 'the IDs show once the row is open');
    // The row stays open across a live refresh, and shuts on a second click.
    m.emit();
    await settle();
    assert.equal(card('ses_work0002').attrs['data-open'], 'true');
    click(byAttr(card('ses_work0002'), 'data-crew-row', 'ses_work0002'));
    assert.equal(card('ses_work0002').attrs['data-open'], 'false');

    // Idle and done starts folded, and unfolds on click.
    const idle = () => byAttr(m.root, 'data-crew-section', 'idle');
    assert.equal(idle().attrs['data-folded'], 'true');
    assert.equal(card('ses_idle0001'), undefined);
    click(byAttr(m.root, 'data-crew-group', 'idle'));
    assert.equal(idle().attrs['data-folded'], 'false');
    click(byAttr(card('ses_idle0001'), 'data-crew-row', 'ses_idle0001'));
    assert.doesNotMatch(allText(card('ses_idle0001')), /model-p/, 'the project default model is not shown');
    click(byAttr(m.root, 'data-crew-group', 'needs'));
    assert.equal(card('ses_stuck001'), undefined, 'any group folds');
  } finally { m.restore(); }
});

test('count chips filter the crew, search narrows it, and + Hire opens the hire form', async () => {
  const m = mount({ rpc: { crewOverview: async () => overview(bigCrew()) } });
  const shown = () => findAll(m.root, el => el.tag === 'article').map(el => el.attrs['data-crew-worker']);
  try {
    await settle();
    const chips = findAll(byAttr(m.root, 'data-crew-chips', 'bar'), el => 'data-crew-count' in el.attrs).map(el => [el.attrs['data-crew-count'], el._text]);
    assert.deepEqual(chips, [['all', 'All 10'], ['needs', '1 needs you'], ['working', '2 working'], ['manager', '1 with the manager'], ['idle', '6 idle']]);
    click(byAttr(m.root, 'data-crew-count', 'working'));
    assert.deepEqual(shown(), ['ses_work0001', 'ses_work0002']);
    assert.equal(byAttr(m.root, 'data-crew-count', 'working').attrs['aria-pressed'], 'true');
    click(byAttr(m.root, 'data-crew-count', 'idle'));
    assert.equal(shown().length, 6, 'a filtered group is never folded');
    click(byAttr(m.root, 'data-crew-count', 'idle'));
    assert.equal(byAttr(m.root, 'data-crew-count', 'all').attrs['aria-pressed'], 'true', 'a second click clears the filter');

    const search = byAttr(m.root, 'data-crew-search', 'input');
    search.value = 'LOGIN';
    search.listeners.input();
    assert.deepEqual(shown(), ['ses_work0002'], 'search matches task text, any case');
    search.value = 'idle-3';
    search.listeners.input();
    assert.deepEqual(shown(), ['ses_idle0003'], 'search matches names and opens folded groups');
    m.emit();
    await settle();
    assert.equal(byAttr(m.root, 'data-crew-search', 'input'), search, 'the search box survives a live refresh');
    search.value = 'nobody here';
    search.listeners.input();
    assert.match(allText(m.root), /No worker matches "nobody here"/);
    click(find(m.root, el => el.tag === 'button' && el._text === 'Show everyone'));
    assert.equal(search.value, '');
    assert.equal(shown().length, 4, 'everyone, with Idle and done folded again');

    click(byAttr(m.root, 'data-crew-view', 'notes'));
    await settle();
    assert.equal(byAttr(m.root, 'data-crew-bar', 'bar').attrs.hidden, 'hidden', 'the crew bar shows only on the Crew tab');
    click(byAttr(m.root, 'data-crew-act', 'hire'));
    await settle();
    assert.equal(m.root.attrs['data-crew-current-view'], 'crew');
    assert(byAttr(m.root, 'data-crew-submit', 'hire'), '+ Hire opens the hire form on the Crew tab');
  } finally { m.restore(); }
});

function memoryStorage() {
  const items = new Map();
  return { items, getItem: key => (items.has(key) ? items.get(key) : null), setItem: (key, value) => { items.set(key, String(value)); } };
}

test('Idle and done starts folded in a small crew too, while working rows start open', async () => {
  const done = worker({ sessionID: 'ses_done0001', name: 'done', state: 'idle', busySince: null, idleSince: Date.now() - 60_000,
    task: { ...worker().task, assignmentID: 'asg_done', status: 'accepted', workState: 'accepted', phase: 'done' } });
  const m = mount({ rpc: { crewOverview: async () => overview([worker(), done]) } });
  const card = id => find(m.root, el => el.tag === 'article' && el.attrs['data-crew-worker'] === id);
  try {
    await settle();
    assert.equal(byAttr(m.root, 'data-crew-section', 'idle').attrs['data-folded'], 'true');
    assert.match(allText(m.root), /Idle and done \(1\)/);
    assert.equal(card('ses_done0001'), undefined, 'a done worker is tucked away');
    assert.equal(card('ses_worker0001').attrs['data-open'], 'true', 'a small crew still shows its working rows open');
  } finally { m.restore(); }
});

test('rows and groups stay as the person left them across another session tab and a restart', async () => {
  const storage = memoryStorage();
  const crew = () => overview([worker(), worker({ sessionID: 'ses_worker0002', name: 'beta' }),
    worker({ sessionID: 'ses_idle0001', name: 'idle-1', state: 'idle', busySince: null, idleSince: Date.now() - 1000, task: null, reply: null })]);
  const card = (root, id) => find(root, el => el.tag === 'article' && el.attrs['data-crew-worker'] === id);
  const m = mount({ storage, rpc: { crewOverview: async () => crew() } });
  try {
    await settle();
    assert.equal(card(m.root, 'ses_worker0001').attrs['data-open'], 'true');
    click(byAttr(card(m.root, 'ses_worker0001'), 'data-crew-row', 'ses_worker0001'));
    click(byAttr(m.root, 'data-crew-group', 'idle'));
    assert.equal(card(m.root, 'ses_worker0001').attrs['data-open'], 'false');

    // Desktop mounts a new panel for another session tab: same choices.
    const again = m.panel.render(m.props);
    await settle();
    assert.equal(card(again, 'ses_worker0001').attrs['data-open'], 'false', 'a shut row stays shut');
    assert.equal(card(again, 'ses_worker0002').attrs['data-open'], 'true');
    assert.equal(byAttr(again, 'data-crew-section', 'idle').attrs['data-folded'], 'false', 'an unfolded group stays unfolded');
    // Switching the routed session in place keeps them too.
    m.switchTo(OTHER_MANAGER);
    await settle();
    m.switchTo(MANAGER);
    await settle();
    assert.equal(card(m.root, 'ses_worker0001').attrs['data-open'], 'false');
  } finally { m.restore(); }

  const saved = JSON.parse(storage.items.get('opencrew.panel.v1'));
  assert.deepEqual(saved, { rows: { ses_worker0001: false }, groups: { idle: false } }, 'only the choices are stored');
  const later = mount({ storage, rpc: { crewOverview: async () => crew() } });
  try {
    await settle();
    assert.equal(card(later.root, 'ses_worker0001').attrs['data-open'], 'false', 'kept across a restart');
    assert.equal(byAttr(later.root, 'data-crew-section', 'idle').attrs['data-folded'], 'false');
  } finally { later.restore(); }

  storage.items.set('opencrew.panel.v1', '{not json');
  const broken = mount({ storage, rpc: { crewOverview: async () => crew() } });
  try {
    await settle();
    assert.equal(card(broken.root, 'ses_worker0001').attrs['data-open'], 'true', 'unreadable storage falls back to the defaults');
  } finally { broken.restore(); }
});

// A routed worker session as Desktop's data store and chat box hold it.
function chatBox({ agent = 'general', mode = 'subagent', model = { providerID: 'deep', id: 'flash', variant: 'max' }, catalog = true, line } = {}) {
  const state = { shown: { providerID: 'glm', modelID: 'glm-5', variant: 'max' }, sets: [], ready: catalog, model, agent };
  const composer = {
    model: () => state.shown,
    setModel(next) {
      state.sets.push(next);
      if (!state.ready) return false;
      state.shown = { variant: undefined, ...next };
      return true;
    },
  };
  const data = {
    session: { get: id => (id === 'ses_worker0001' ? { id, agent: state.agent, model: state.model, location: { directory: DIRECTORY } } : undefined) },
    location: { agent: { list: ({ directory }) => (directory === DIRECTORY ? [{ id: 'build', mode: 'primary' }, { id: 'general', mode: 'subagent' }, { id: 'custom', mode, ...(line ? { model: line } : {}) }] : undefined) } },
  };
  return { state, screen: { composer }, data };
}

test('the chat box shows a subagent worker\'s own model and effort, once per model', async () => {
  const box = chatBox();
  const m = mount({ screen: box.screen });
  try {
    m.props.session = { id: 'ses_worker0001', directory: DIRECTORY, location: { directory: DIRECTORY }, server: { id: 'srv_panel', data: box.data, client: m.routed().server.client } };
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.deepEqual(box.state.sets, [{ providerID: 'deep', modelID: 'flash', variant: 'max' }]);
    assert.equal(box.state.shown.modelID, 'flash');

    // The person picks another model in the box: it stays.
    box.state.shown = { providerID: 'glm', modelID: 'glm-5', variant: undefined };
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.equal(box.state.sets.length, 1, 'the person\'s own pick is not overridden');

    // The worker's model changes (set_model, a tier step-down): the box follows.
    box.state.model = { providerID: 'deep', id: 'pro', variant: 'default' };
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.deepEqual(box.state.sets.at(-1), { providerID: 'deep', modelID: 'pro' }, 'the default effort sends no variant');

    // After a message is sent there Desktop drops the choice and the box shows
    // what it showed at first again: the worker's model goes back in.
    box.state.shown = { providerID: 'glm', modelID: 'glm-5', variant: 'max' };
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.deepEqual(box.state.sets.at(-1), { providerID: 'deep', modelID: 'pro' });
    assert.equal(box.state.shown.modelID, 'pro');
  } finally { m.restore(); }
});

test('the chat box shows a role worker\'s agent model line when the worker has no model of its own', async () => {
  const box = chatBox({ agent: 'custom', model: null, line: { providerID: 'deep', id: 'pro', variant: 'high' } });
  const m = mount({ screen: box.screen });
  try {
    m.props.session = { id: 'ses_worker0001', directory: DIRECTORY, server: { id: 'srv_panel', data: box.data, client: m.routed().server.client } };
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.deepEqual(box.state.sets, [{ providerID: 'deep', modelID: 'pro', variant: 'high' }], 'a message typed there keeps the worker on the model it runs on');
  } finally { m.restore(); }

  const none = chatBox({ agent: 'general', model: null });
  const bare = mount({ screen: none.screen });
  try {
    bare.props.session = { id: 'ses_worker0001', directory: DIRECTORY, server: { id: 'srv_panel', data: none.data, client: bare.routed().server.client } };
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.deepEqual(none.state.sets, [], 'no model anywhere: the box stays as it is');
  } finally { bare.restore(); }
});

test('the chat box is left alone for an agent it can show, and retried while its model list loads', async () => {
  const primary = chatBox({ agent: 'custom', mode: 'primary' });
  const m = mount({ screen: primary.screen });
  try {
    m.props.session = { id: 'ses_worker0001', directory: DIRECTORY, server: { id: 'srv_panel', data: primary.data, client: m.routed().server.client } };
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.deepEqual(primary.state.sets, [], 'Desktop already shows a primary agent\'s session model');
  } finally { m.restore(); }

  const loading = chatBox({ catalog: false });
  const later = mount({ screen: loading.screen });
  try {
    later.props.session = { id: 'ses_worker0001', directory: DIRECTORY, server: { id: 'srv_panel', data: loading.data, client: later.routed().server.client } };
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert(loading.state.sets.length >= 1);
    assert.equal(loading.state.shown.modelID, 'glm-5');
    loading.state.ready = true;
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.equal(loading.state.shown.modelID, 'flash', 'set once the list has the model');
    const count = loading.state.sets.length;
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.equal(loading.state.sets.length, count, 'and not again');
  } finally { later.restore(); }
});

test('the top bar sticks while the crew scrolls', () => {
  const rule = /\n\.ocw-top\{([^}]*)\}/.exec(guiCode)?.[1] ?? '';
  for (const part of ['position:sticky', 'top:0', 'background:var(--ocw-bg']) assert(rule.includes(part), `.ocw-top has ${part}`);
});

// The status mark of each row, by worker session.
const marks = (root) => Object.fromEntries(findAll(root, el => el.tag === 'article' && 'data-crew-worker' in el.attrs).map(card => {
  const dot = find(card, el => 'data-crew-motion' in el.attrs);
  return [card.attrs['data-crew-worker'], `${dot.attrs['data-motion']} ${dot.attrs['data-tone']}`];
}));

test('status marks move by what is happening: working spins, waiting pulses, needs you rings, the rest stand still', async () => {
  const queued = worker({ sessionID: 'ses_queue001', name: 'queued', state: 'idle', busySince: null, idleSince: Date.now() - 1000,
    task: { ...worker().task, assignmentID: 'asg_0005', status: 'queued', workState: 'queued', phase: 'queued' } });
  const between = worker({ sessionID: 'ses_between1', name: 'between', state: 'idle', busySince: null, idleSince: Date.now() - 1000 });
  const lost = worker({ sessionID: 'ses_lost0001', name: 'lost', state: 'idle', busySince: null, idleSince: Date.now() - 1000,
    task: { ...worker().task, assignmentID: 'asg_0006', phase: 'undelivered', needs: 'delivery' } });
  const fired = worker({ sessionID: 'ses_fired001', name: 'fired', state: 'running', retired: true, task: null, reply: null });
  const m = mount({ rpc: { crewOverview: async () => overview([...bigCrew(), queued, between, lost, fired]) } });
  try {
    await settle();
    click(byAttr(m.root, 'data-crew-group', 'idle'));
    const got = marks(m.root);
    assert.equal(got.ses_work0001, 'spin green', 'a running worker spins');
    assert.equal(got.ses_queue001, 'pulse gray', 'a task waiting to start pulses');
    assert.equal(got.ses_between1, 'pulse green', 'a task in progress between turns pulses');
    assert.equal(got.ses_review01, 'pulse blue', 'a report with the manager pulses');
    assert.equal(got.ses_stuck001, 'attention amber', 'a worker that needs you rings');
    assert.equal(got.ses_lost0001, 'attention red', 'an undelivered task rings red');
    assert.equal(got.ses_idle0001, 'still gray', 'idle stands still');
    assert.equal(got.ses_fired001, 'still gray', 'fired stands still, even mid-turn');
    const dot = find(m.root, el => el.attrs['data-crew-motion'] === 'spin');
    assert.equal(dot.attrs['aria-hidden'], 'true', 'the mark is decoration; the badge and title say the status');
  } finally { m.restore(); }
});

test('a live redraw continues each animation on the wall clock instead of restarting it', async () => {
  const m = mount({ rpc: { crewOverview: async () => overview(bigCrew()) } });
  const cycle = Number(/const MOTION_CYCLE_MS = ([\d_]+);/.exec(guiCode)[1].replace(/_/g, ''));
  const phaseOk = (dot, before, after) => {
    const sync = dot.style.props['--ocw-sync'];
    assert.match(sync, /^-\d+ms$/);
    const ms = -Number.parseInt(sync, 10);
    assert(ms < cycle);
    assert((ms - (before % cycle) + cycle) % cycle <= after - before, `phase ${ms} is the wall clock at the draw`);
  };
  try {
    const before = Date.now();
    await settle();
    const after = Date.now();
    for (const dot of findAll(m.root, el => ['spin', 'pulse', 'attention'].includes(el.attrs['data-crew-motion']))) phaseOk(dot, before, after);
    const still = find(m.root, el => el.attrs['data-crew-motion'] === 'still');
    assert.equal(still?.style.props['--ocw-sync'], undefined, 'a still mark has no clock');
    // Every period divides the cycle, so the phase lines up for all of them.
    const css = guiCode.slice(guiCode.indexOf('.ocw-dot[data-motion]'), guiCode.indexOf('@keyframes ocw-spin'));
    const periods = [...css.matchAll(/animation:ocw-\w+ ([\d.]+)s/g)].map(match => Math.round(Number(match[1]) * 1000));
    assert.deepEqual(periods, [1000, 2000, 3000, 2400]);
    for (const period of periods) assert.equal(cycle % period, 0, `${period} ms divides the cycle`);
    for (const rule of css.split('}').filter(rule => rule.includes('animation:ocw-'))) assert(rule.includes('animation-delay:var(--ocw-sync'), rule);
  } finally { m.restore(); }
});

test('a row that needs you stops ringing once it is opened, clicked or used, until a new need comes', async () => {
  let crew = bigCrew();
  const other = worker({ sessionID: 'ses_stuck002', name: 'epsilon', state: 'idle', busySince: null, idleSince: Date.now() - 60_000,
    task: { ...worker().task, assignmentID: 'asg_0007', phase: 'stalled', needs: 'stalled', canRetry: true, summary: 'Rotate keys' } });
  crew.push(other);
  const m = mount({ rpc: { crewOverview: async () => overview(crew) } });
  const card = id => find(m.root, el => el.tag === 'article' && el.attrs['data-crew-worker'] === id);
  try {
    await settle();
    assert.equal(marks(m.root).ses_stuck001, 'attention amber');
    // Shutting the open row is opening it, as far as the person seeing it goes.
    click(byAttr(card('ses_stuck001'), 'data-crew-row', 'ses_stuck001'));
    assert.equal(marks(m.root).ses_stuck001, 'still amber');
    assert.equal(marks(m.root).ses_stuck002, 'attention amber', 'the other need still rings');
    // Any press in the row counts, and the dot stops at once, before a redraw.
    const dot = () => find(card('ses_stuck002'), el => 'data-crew-motion' in el.attrs);
    card('ses_stuck002').listeners.pointerdown();
    assert.equal(dot().attrs['data-motion'], 'still');
    m.emit();
    await settle();
    assert.equal(marks(m.root).ses_stuck001, 'still amber', 'seen stays seen across a live refresh');
    assert.equal(marks(m.root).ses_stuck002, 'still amber');
    // A new attempt that gets stuck again rings again.
    crew = crew.map(w => w.sessionID === 'ses_stuck001' ? { ...w, task: { ...w.task, attemptID: 'att_0002' } } : w);
    m.emit();
    await settle();
    assert.equal(marks(m.root).ses_stuck001, 'attention amber');
    card('ses_stuck001').listeners.keydown();
    assert.equal(marks(m.root).ses_stuck001, 'still amber', 'a key press in the row counts too');
  } finally { m.restore(); }
});

test('a sub-crew worker\'s marks move too, but its needs are its lead\'s and do not ring', async () => {
  const lead = worker({
    sessionID: 'ses_lead0001', name: 'lead',
    crew: { teamSize: 3, more: 0, members: [
      { sessionID: 'ses_sub00001', name: 'sub-a', state: 'running', busySince: Date.now() - 1000, task: { ...worker().task, assignmentID: 'asg_s1' } },
      { sessionID: 'ses_sub00002', name: 'sub-b', state: 'idle', idleSince: Date.now() - 1000, task: { ...worker().task, assignmentID: 'asg_s2', phase: 'blocked', needs: 'blocked' } },
    ] },
  });
  const m = mount({ rpc: { crewOverview: async () => overview([lead]) } });
  const sub = id => find(find(m.root, el => el.attrs['data-crew-sub-worker'] === id), el => 'data-crew-motion' in el.attrs).attrs;
  try {
    await settle();
    assert.deepEqual([sub('ses_sub00001')['data-motion'], sub('ses_sub00001')['data-tone']], ['spin', 'green']);
    assert.deepEqual([sub('ses_sub00002')['data-motion'], sub('ses_sub00002')['data-tone']], ['still', 'amber']);
  } finally { m.restore(); }
});

test('motion stops for reduced motion: the system setting, or OpenCode\'s own', async () => {
  const css = guiCode.slice(guiCode.indexOf('/* Reduced motion'), guiCode.indexOf('`;', guiCode.indexOf('/* Reduced motion')));
  const reduceMedia = /@media \(prefers-reduced-motion:reduce\)\{([\s\S]*?\{animation:none\})\}/.exec(css)?.[1] ?? '';
  for (const part of ['.ocw:not([data-host-motion=full]) .ocw-dot[data-motion],', '[data-motion]::before', '[data-motion]::after']) assert(reduceMedia.includes(part), part);
  assert.match(css, /\.ocw\[data-host-motion=reduce\] \.ocw-dot\[data-motion\]::after\{animation:none\}/);
  // The panel copies OpenCode's own motion setting onto its root on each draw.
  const m = mount({ rpc: { crewOverview: async () => overview(bigCrew()) } });
  try {
    await settle();
    assert.equal(m.root.attrs['data-host-motion'], undefined);
    globalThis.document.documentElement = { getAttribute: name => (name === 'data-motion' ? 'reduce' : null) };
    m.emit();
    await settle();
    assert.equal(m.root.attrs['data-host-motion'], 'reduce');
    globalThis.document.documentElement = { getAttribute: () => null };
    m.emit();
    await settle();
    assert.equal(m.root.attrs['data-host-motion'], undefined);
  } finally { m.restore(); }
});

test('a change to OpenCode\'s motion setting reaches the panel at once, without a redraw', async () => {
  const watchers = [];
  const previous = globalThis.MutationObserver;
  globalThis.MutationObserver = class {
    constructor(fn) { this.fn = fn; watchers.push(this); }
    observe(target, options) { this.target = target; this.options = options; }
    disconnect() { this.off = true; }
  };
  let setting = null;
  const doc = makeDocument();
  doc.documentElement = { getAttribute: name => (name === 'data-motion' ? setting : null) };
  const m = mount({ doc, rpc: { crewOverview: async () => overview(bigCrew()) } });
  try {
    await settle();
    assert.equal(watchers.length, 1);
    assert.equal(watchers[0].target, doc.documentElement);
    assert.deepEqual(watchers[0].options.attributeFilter, ['data-motion']);
    const loads = m.calls.length;
    setting = 'reduce';
    watchers[0].fn();
    assert.equal(m.root.attrs['data-host-motion'], 'reduce');
    setting = 'full';
    watchers[0].fn();
    assert.equal(m.root.attrs['data-host-motion'], 'full');
    assert.equal(m.calls.length, loads, 'nothing is reloaded');
  } finally { m.restore(); globalThis.MutationObserver = previous; }
  assert.equal(watchers[0].off, true, 'the watch stops with the panel');
});

test('the dot by Live moves while updates arrive and stands still when OpenCode cannot be reached', async () => {
  const dotOf = (m) => find(byAttr(m.root, 'data-crew-live', 'indicator'), el => el.attrs.class === 'ocw-dot');
  const live = mount();
  try {
    await settle();
    assert.equal(dotOf(live).attrs['data-motion'], 'live');
    assert.equal(dotOf(live).attrs['data-tone'], 'green');
  } finally { live.restore(); }
  const polling = mount({ events: false });
  try {
    await settle();
    assert.equal(dotOf(polling).attrs['data-motion'], 'pulse');
  } finally { polling.restore(); }
  const down = mount({ rpc: { crewOverview: async () => { throw new Error('connection refused'); } } });
  try {
    await settle();
    assert.equal(down.root.attrs['data-crew-live'], 'offline');
    assert.equal(dotOf(down).attrs['data-motion'], 'still');
  } finally { down.restore(); }
});

test('icons are drawn, not typed, so they do not depend on the computer\'s fonts', async () => {
  const drawn = new Set([...guiCode.slice(guiCode.indexOf('const ICONS = {'), guiCode.indexOf('const ICON_CSS')).matchAll(/^  (\w+): "</gm)].map(match => match[1]));
  const m = mount({ rpc: { crewOverview: async () => overview(bigCrew(), { checklist: checklistReply() }) } });
  try {
    await settle();
    click(byAttr(m.root, 'data-crew-group', 'idle'));
    const used = findAll(m.root, el => el.attrs.class === 'ocw-i').map(el => el.attrs['data-icon']);
    for (const name of ['refresh', 'gear', 'down', 'more', 'open']) assert(used.includes(name), name);
    for (const name of used) assert(drawn.has(name), `${name} is drawn`);
    const css = find(m.root, el => el.tag === 'style')._text;
    for (const name of drawn) assert.match(css, new RegExp(`\\.ocw-i\\[data-icon=${name}\\]\\{-webkit-mask-image:url\\("data:image/svg\\+xml,%3Csvg [^"#<>]*"\\)`), name);
    assert.doesNotMatch(allText(find(m.root, el => el.attrs.class === 'ocw-scroll')), /[⟳▸▾○✓×•]/);
    for (const key of ['refresh', 'settings']) assert(byAttr(m.root, 'data-crew-action', key).attrs['aria-label'], `${key} has a name`);
  } finally { m.restore(); }
});

// ---- Kit, the mascot in the top bar ---------------------------------------

const kitOf = (root) => {
  const kit = byAttr(root, 'data-crew-mascot');
  const say = byAttr(root, 'data-crew-mascot-say');
  return [kit.attrs['data-mood'], say._text];
};
const idleWorker = (sessionID, name, task = null) => worker({ sessionID, name, state: 'idle', busySince: null, idleSince: Date.now() - 60_000, task });
const taskIn = (phase, needs = null) => ({ ...worker().task, phase, needs, status: phase === 'done' ? 'accepted' : 'submitted' });

test('Kit follows the crew: needs you first, then working, then all quiet', async () => {
  let crew = [];
  const m = mount({ rpc: { crewOverview: async () => overview(crew) } });
  const next = async (list) => { crew = list; m.emit(); await settle(); };
  try {
    await settle();
    assert.deepEqual(kitOf(m.root), ['idle', 'No crew yet']);
    const kit = byAttr(m.root, 'data-crew-mascot');
    assert.equal(kit.attrs['aria-hidden'], 'true', 'Kit is decoration; the line under the title says it in words');
    assert.equal(kit.children.length, 2, 'two stacked frames');
    await next([idleWorker('ses_a', 'alpha')]);
    assert.deepEqual(kitOf(m.root), ['idle', 'All quiet']);
    await next([worker(), worker({ sessionID: 'ses_b', name: 'beta' }), idleWorker('ses_c', 'gamma')]);
    assert.deepEqual(kitOf(m.root), ['working', '2 working']);
    await next([worker(), idleWorker('ses_c', 'gamma', taskIn('blocked', 'blocked'))]);
    assert.deepEqual(kitOf(m.root), ['needs', '1 needs you'], 'a need outranks work');
    await next([idleWorker('ses_c', 'gamma', taskIn('blocked', 'blocked')), idleWorker('ses_d', 'delta', taskIn('stalled', 'stalled'))]);
    assert.deepEqual(kitOf(m.root), ['needs', '2 need you']);
    await next([idleWorker('ses_e', 'eps', taskIn('review'))]);
    assert.deepEqual(kitOf(m.root), ['idle', '1 report with the manager']);
    await next([worker({ retired: true })]);
    assert.deepEqual(kitOf(m.root), ['idle', 'No crew yet'], 'fired workers do not count');
  } finally { m.restore(); }
});

test('Kit celebrates a report accepted while the panel is open, not one accepted before', async () => {
  let crew = [idleWorker('ses_old', 'old', taskIn('done')), idleWorker('ses_e', 'eps', taskIn('review'))];
  const m = mount({ rpc: { crewOverview: async () => overview(crew) } });
  try {
    await settle();
    assert.deepEqual(kitOf(m.root), ['idle', '1 report with the manager'], 'a report accepted before the panel opened is old news');
    crew = [crew[0], idleWorker('ses_e', 'eps', taskIn('done'))];
    m.emit();
    await settle();
    assert.deepEqual(kitOf(m.root), ['celebrate', 'Report accepted']);
    // A need still comes first.
    crew = [...crew, idleWorker('ses_f', 'phi', taskIn('blocked', 'blocked'))];
    m.emit();
    await settle();
    assert.deepEqual(kitOf(m.root), ['needs', '1 needs you']);
    const cheer = Number(/const KIT_CHEER_MS = ([\d_]+);/.exec(guiCode)[1].replace(/_/g, ''));
    const jump = Number(/celebrate: \{ seconds: ([\d.]+)/.exec(guiCode)[1]) * 1000;
    assert.equal(cheer % jump, 0, 'Kit stops after a whole jump');
  } finally { m.restore(); }
});

test('Kit\'s frames are whole 22 pixel rows of known colours, and its motion keeps the panel\'s rules', () => {
  const block = guiCode.slice(guiCode.indexOf('const KIT_MOODS = {'), guiCode.indexOf('// How long Kit celebrates'));
  const colors = guiCode.slice(guiCode.indexOf('const KIT_COLORS = {'), guiCode.indexOf('const KIT_MOODS = {'));
  const known = new Set(['.', ...[...colors.matchAll(/(\w): '#[0-9a-f]{6}'/g)].map(match => match[1])]);
  const moods = [...block.matchAll(/(\w+): \{ seconds: ([\d.]+), frames: `([^`]*)`/g)];
  assert.deepEqual(moods.map(match => match[1]), ['idle', 'working', 'needs', 'celebrate']);
  const cycle = Number(/const MOTION_CYCLE_MS = ([\d_]+);/.exec(guiCode)[1].replace(/_/g, ''));
  for (const [, mood, seconds, frames] of moods) {
    assert.equal(cycle % Math.round(Number(seconds) * 1000), 0, `${mood}: its period divides the motion cycle`);
    const lines = frames.split('\n').map(line => line.trim()).filter(Boolean);
    assert.equal(lines.length, 19, mood);
    const pairs = lines.map(line => line.split(/\s+/));
    for (const pair of pairs) {
      assert.equal(pair.length, 2, `${mood}: frame A and frame B on each line`);
      for (const row of pair) {
        assert.equal(row.length, 22, `${mood}: ${row}`);
        for (const ch of row) assert(known.has(ch), `${mood}: unknown colour ${ch}`);
      }
    }
    assert.notDeepEqual(pairs.map(pair => pair[0]), pairs.map(pair => pair[1]), `${mood}: the two frames differ`);
  }
  const css = guiCode.slice(guiCode.indexOf('const KIT_CSS = `'), guiCode.indexOf('`;', guiCode.indexOf('const KIT_CSS = `')));
  assert.match(css, /image-rendering:pixelated/);
  assert.match(css, /animation-delay:var\(--ocw-sync/, 'Kit keeps time with the wall clock like the status marks');
  assert.match(css, /@media \(prefers-reduced-motion:reduce\)\{\.ocw:not\(\[data-host-motion=full\]\) \.ocw-kit>span\{animation:none\}\}/);
  assert.match(css, /\.ocw\[data-host-motion=reduce\] \.ocw-kit>span\{animation:none\}/);
  const m = mount();
  try {
    const style = find(m.root, el => el.tag === 'style');
    for (const mood of ['idle', 'working', 'needs', 'celebrate']) {
      for (const frame of ['a', 'b']) {
        assert.match(style._text, new RegExp(`\\.ocw-kit\\[data-mood=${mood}\\]>\\.ocw-kit-${frame}\\{background-image:url\\("data:image/svg\\+xml,%3Csvg [^"]*%3C/svg%3E"\\)\\}`), `${mood} ${frame}`);
      }
    }
    assert.doesNotMatch(style._text, /url\("data:image\/svg\+xml,[^"]*[#<>]/, 'the images are escaped');
  } finally { m.restore(); }
});

test('Kit celebrates a worker hired, done and accepted between two refreshes, but not an old report it had not seen', async () => {
  let crew = [idleWorker('ses_a', 'alpha')];
  const m = mount({ rpc: { crewOverview: async () => overview(crew) } });
  try {
    await settle();
    crew = [...crew, idleWorker('ses_old', 'old', taskIn('done'))];
    m.emit();
    await settle();
    assert.deepEqual(kitOf(m.root), ['idle', 'All quiet'], 'a report accepted minutes ago is not news');
    crew = [...crew, idleWorker('ses_new', 'quick', { ...taskIn('done'), updatedAt: Date.now() })];
    m.emit();
    await settle();
    assert.deepEqual(kitOf(m.root), ['celebrate', 'Report accepted']);
  } finally { m.restore(); }
});

// ---- the settings view ---------------------------------------------------------

const openSettings = async (m) => { click(byAttr(m.root, 'data-crew-action', 'settings')); await settle(); };
const pick = (m, key, value) => click(byAttr(m.root, key, value));
const flip = (m, key, on) => { const el = byAttr(m.root, 'data-crew-setting', key); assert(el, `switch ${key}`); el.checked = on; el.listeners.change(); };
const crewReply = (own = {}, extra = {}) => ({
  status: 'ok', actions: true, own,
  defaults: { stallAfterMs: 600_000, reviewAfterMs: 60_000, keepWarmMs: 3_600_000, reuseIdleWorkers: true },
  effective: { stallAfterMs: 600_000, reviewAfterMs: 60_000, keepWarmMs: 3_600_000, reuseIdleWorkers: true, ...own }, ...extra,
});
const kitEl = (root) => find(root, el => el.attrs.class === 'ocw-kit' && 'data-crew-mascot' in el.attrs);

test('by default the background is off and the mascot is Kit, shown', async () => {
  const m = mount();
  try {
    await settle();
    assert.equal(m.root.attrs['data-theme'], undefined);
    assert.equal(m.root.attrs['data-mascot'], 'kit');
    assert.equal(kitEl(m.root).attrs['data-who'], 'kit');
    assert.equal(kitEl(m.root).attrs.hidden, undefined);
    assert.equal(byAttr(m.root, 'data-crew-fx', 'under').children.length, 0, 'no decoration without a background');
    assert.equal(byAttr(m.root, 'data-crew-fonts')._text, '', 'no fonts without a background');
    assert.equal(m.root.attrs['data-anim'], 'on');
  } finally { m.restore(); }
});

test('the gear opens Settings with both mascots, every background and the crew settings, and closes back to the tab', async () => {
  const m = mount({ rpc: { crewSettings: async () => crewReply() } });
  try {
    await settle();
    await openSettings(m);
    assert.equal(m.root.attrs['data-crew-current-view'], 'settings');
    assert.equal(byAttr(m.root, 'data-crew-action', 'settings').attrs['aria-pressed'], 'true');
    assert.deepEqual(findAll(m.root, el => 'data-crew-mascot-pick' in el.attrs).map(el => el.attrs['data-crew-mascot-pick']), ['kit', 'nox']);
    assert.deepEqual(findAll(m.root, el => 'data-crew-theme-pick' in el.attrs).map(el => el.attrs['data-crew-theme-pick']),
      ['rain', 'crt', 'amber', 'hex', 'incident', 'casefile', 'blueprint', 'synthwave', 'quest', 'notebook']);
    assert.equal(byAttr(m.root, 'data-crew-setting', 'background').checked, false);
    assert.equal(byAttr(m.root, 'data-crew-setting', 'mascot').checked, true);
    assert.equal(byAttr(m.root, 'data-crew-mascot-pick', 'kit').attrs['aria-pressed'], 'true');
    assert(m.calls.some(c => c.method === 'crewSettings' && c.input.manager === MANAGER && !('set' in c.input)), 'reads the crew settings');
    for (const key of ['stallAfterMs', 'reviewAfterMs', 'keepWarmMs', 'reuseIdleWorkers']) assert(byAttr(m.root, 'data-crew-crew-setting', key), key);
    assert.match(allText(m.root), /Default \(10 min\)/);
    assert.equal(m.root.attrs['data-crew-mascot'], undefined);
    assert.notEqual(kitEl(m.root).attrs['data-crew-mascot'], undefined, 'Kit still follows the crew in Settings');
    await openSettings(m);
    assert.equal(m.root.attrs['data-crew-current-view'], 'crew', 'the gear goes back to the tab it came from');
  } finally { m.restore(); }
});

test('a background or mascot picked for this session stays with it; other sessions keep the defaults', async () => {
  const storage = memoryStorage();
  const m = mount({ storage, rpc: { crewSettings: async () => crewReply() } });
  try {
    await settle();
    await openSettings(m);
    pick(m, 'data-crew-theme-pick', 'casefile');
    await settle();
    assert.equal(m.root.attrs['data-theme'], 'casefile', 'picking a background turns it on');
    assert(byAttr(m.root, 'data-crew-fx', 'under').children.length > 0, 'the decoration is built');
    assert.match(allText(byAttr(m.root, 'data-crew-strip')), /CASE[\s\S]*IR-ER01/, 'the case header shows this session');
    pick(m, 'data-crew-mascot-pick', 'nox');
    await settle();
    assert.equal(kitEl(m.root).attrs['data-who'], 'nox');
    assert.equal(m.root.attrs['data-mascot'], 'nox');
    const saved = JSON.parse(storage.items.get('opencrew.settings.v1'));
    assert.deepEqual(saved.sessions[MANAGER], { theme: 'casefile', background: true, mascotWho: 'nox' });
    assert.deepEqual(saved.defaults, {});
    assert.match(allText(byAttr(m.root, 'data-crew-set', 'own')), /This session has its own background, mascot/);

    m.switchTo(OTHER_MANAGER);
    await settle();
    assert.equal(m.root.attrs['data-theme'], undefined, 'another session keeps the default: no background');
    assert.equal(kitEl(m.root).attrs['data-who'], 'kit');
    assert.equal(byAttr(m.root, 'data-crew-fx', 'under').children.length, 0, 'its decoration is taken down');

    m.switchTo(MANAGER);
    await settle();
    assert.equal(m.root.attrs['data-theme'], 'casefile');
    click(byAttr(m.root, 'data-crew-action', 'settings-reset'));
    await settle();
    assert.equal(m.root.attrs['data-theme'], undefined, 'Use the defaults drops the session\'s own choices');
    assert.equal(JSON.parse(storage.items.get('opencrew.settings.v1')).sessions[MANAGER], undefined);
  } finally { m.restore(); }

  const later = mount({ storage });
  try {
    await settle();
    assert.equal(later.root.attrs['data-theme'], undefined, 'kept across a restart');
  } finally { later.restore(); }
});

test('All sessions changes the default, which a session follows unless it chose its own', async () => {
  const storage = memoryStorage();
  const m = mount({ storage, rpc: { crewSettings: async () => crewReply() } });
  try {
    await settle();
    await openSettings(m);
    pick(m, 'data-crew-scope', 'default');
    await settle();
    assert.equal(byAttr(m.root, 'data-crew-settings').attrs['data-crew-settings'], 'default');
    flip(m, 'mascot', false);
    await settle();
    pick(m, 'data-crew-theme-pick', 'notebook');
    await settle();
    assert.deepEqual(JSON.parse(storage.items.get('opencrew.settings.v1')).defaults, { mascot: false, theme: 'notebook', background: true });
    assert.equal(kitEl(m.root).attrs.hidden, 'hidden', 'the mascot can be turned off');
    assert.equal(m.root.attrs['data-mascot'], 'off');
    assert.equal(m.root.attrs['data-theme'], 'notebook');
    assert.match(byAttr(m.root, 'data-crew-fonts')._text, /@font-face\{font-family:'ocw-hand';src:url\(data:font\/woff2;base64,d09GMg/, 'its font is embedded');
    assert.match(allText(m.root), /opencode\.json/, 'the crew defaults are shown read-only');
    assert.equal(byAttr(m.root, 'data-crew-crew-setting', 'stallAfterMs'), undefined);

    pick(m, 'data-crew-scope', 'session');
    await settle();
    flip(m, 'mascot', true);
    await settle();
    m.switchTo(OTHER_MANAGER);
    await settle();
    assert.equal(m.root.attrs['data-theme'], 'notebook', 'the default reaches another session');
    assert.equal(m.root.attrs['data-mascot'], 'off');
    m.switchTo(MANAGER);
    await settle();
    assert.equal(m.root.attrs['data-mascot'], 'kit', 'this session turned its mascot back on');
  } finally { m.restore(); }
});

test('the crew settings write overrides for this session and Default clears one', async () => {
  let own = {};
  const m = mount({
    rpc: {
      crewSettings: async (input) => {
        if (input.set) own = { ...own, ...input.set };
        for (const key of input.reset ?? []) delete own[key];
        return crewReply(own);
      },
    },
  });
  try {
    await settle();
    await openSettings(m);
    const stall = byAttr(m.root, 'data-crew-crew-setting', 'stallAfterMs');
    assert.equal(stall.value, '');
    stall.value = '300000';
    stall.listeners.change();
    await settle();
    assert.deepEqual(m.calls.filter(c => c.method === 'crewSettings' && c.input.set).map(c => c.input), [{ manager: MANAGER, set: { stallAfterMs: 300000 } }]);
    assert.equal(byAttr(m.root, 'data-crew-crew-setting', 'stallAfterMs').value, '300000', 'the reply is drawn');
    const reuse = byAttr(m.root, 'data-crew-crew-setting', 'reuseIdleWorkers');
    reuse.value = 'false';
    reuse.listeners.change();
    await settle();
    assert.deepEqual(own, { stallAfterMs: 300000, reuseIdleWorkers: false });
    const again = byAttr(m.root, 'data-crew-crew-setting', 'stallAfterMs');
    again.value = '';
    again.listeners.change();
    await settle();
    assert.deepEqual(m.calls.filter(c => c.method === 'crewSettings').at(-1).input, { manager: MANAGER, reset: ['stallAfterMs'] });
    assert.deepEqual(own, { reuseIdleWorkers: false });
  } finally { m.restore(); }
});

test('the crew settings are read-only with panel actions off, and an older OpenCrew still shows the look settings', async () => {
  const off = mount({ rpc: { crewSettings: async () => crewReply({}, { actions: false }) } });
  try {
    await settle();
    await openSettings(off);
    assert.equal(byAttr(off.root, 'data-crew-crew-setting', 'stallAfterMs').attrs.disabled, 'disabled');
    assert.match(allText(off.root), /Read-only: panel actions are off/);
  } finally { off.restore(); }
  const old = mount({ rpc: { crewSettings: undefined } });
  try {
    delete old.methods.crewSettings;
    await settle();
    await openSettings(old);
    assert(byAttr(old.root, 'data-crew-theme-pick', 'rain'), 'the look settings work without the server');
    assert.match(allText(byAttr(old.root, 'data-crew-set', 'crew')), /Unexpected crewSettings/i);
  } finally { old.restore(); }
});

test('Animations: Off stops every animation, On runs them over a reduced-motion setting, Auto follows OpenCode', async () => {
  const m = mount({ rpc: { crewSettings: async () => crewReply() } });
  const host = { getAttribute: (key) => (key === 'data-motion' ? 'reduce' : null) };
  try {
    await settle();
    await openSettings(m);
    pick(m, 'data-crew-motion', 'off');
    await settle();
    assert.equal(m.root.attrs['data-host-motion'], 'reduce');
    assert.equal(m.root.attrs['data-anim'], 'off');
    pick(m, 'data-crew-motion', 'on');
    await settle();
    globalThis.document.documentElement = host;
    m.emit();
    await settle();
    assert.equal(m.root.attrs['data-host-motion'], 'full', 'On wins over OpenCode\'s reduced motion');
    assert.equal(m.root.attrs['data-anim'], 'on');
    pick(m, 'data-crew-motion', 'auto');
    await settle();
    assert.equal(m.root.attrs['data-host-motion'], 'reduce');
    assert.equal(m.root.attrs['data-anim'], 'off');
    assert.match(allText(m.root), /OpenCode is set to reduce motion, so Auto keeps everything still/, 'the setting says why nothing moves');
    pick(m, 'data-crew-motion', 'on');
    await settle();
    assert.doesNotMatch(allText(m.root), /set to reduce motion/);
  } finally { m.restore(); }
});

test('Show fired workers and the status line are settings too', async () => {
  const m = mount({ rpc: { crewSettings: async () => crewReply() } });
  try {
    await settle();
    await openSettings(m);
    flip(m, 'fired', true);
    await settle();
    assert(m.calls.some(c => c.method === 'crewOverview' && c.input.retired === true), 'fired workers are asked for');
    flip(m, 'caption', false);
    await settle();
    assert.equal(byAttr(m.root, 'data-crew-mascot-say').attrs.hidden, 'hidden');
    await openSettings(m);
    assert.equal(byAttr(m.root, 'data-crew-all', 'input').checked, true, 'the crew list\'s own toggle shows the setting');
  } finally { m.restore(); }
});

test('the pixel quest background docks the worker who needs you in a dialog', async () => {
  const storage = memoryStorage();
  storage.setItem('opencrew.settings.v1', JSON.stringify({ defaults: { background: true, theme: 'quest' }, sessions: {} }));
  const stuck = worker({ sessionID: 'ses_stuck001', name: 'gamma', state: 'idle', busySince: null, idleSince: Date.now() - 60_000,
    task: { ...worker().task, assignmentID: 'asg_0003', status: 'blocked', workState: 'blocked', phase: 'blocked', needs: 'blocked', canRetry: true, summary: 'Deploy the API' } });
  const m = mount({ storage, rpc: { crewOverview: async () => overview([worker(), stuck]) } });
  try {
    await settle();
    const box = byAttr(m.root, 'data-crew-quest');
    assert.equal(box.attrs.hidden, undefined);
    assert.match(allText(box), /gamma:[\s\S]*Deploy the API/);
    click(byAttr(box, 'data-crew-quest-open', 'ses_stuck001'));
    assert.equal(m.tabCalls.at(-1)[0].id, 'ses_stuck001');
    assert.match(byAttr(m.root, 'data-crew-fonts')._text, /'ocw-pixel'[\s\S]*'ocw-silk'/);
  } finally { m.restore(); }
});

test('every background and mascot is complete: CSS, a preview, decorations that stay inert, and Nox\'s frames', () => {
  const ids = [...guiCode.matchAll(/\{ id: '(\w+)', name: '[^']+', hint: '[^']+' \}/g)].map(match => match[1]);
  assert.deepEqual(ids, ['rain', 'crt', 'amber', 'hex', 'incident', 'casefile', 'blueprint', 'synthwave', 'quest', 'notebook']);
  for (const id of ids) {
    assert.match(guiCode, new RegExp(`\\.ocw\\[data-theme=${id}\\]\\{--ocw-paper:`), `${id} has its colours`);
    assert.match(guiCode, new RegExp(`\\.ocw-swatch\\[data-swatch=${id}\\]\\{`), `${id} has a preview`);
  }
  // Every animation of a background runs only under data-anim=on.
  const themeCss = guiCode.slice(guiCode.indexOf('const THEME_CSS = `'), guiCode.indexOf('`;', guiCode.indexOf('const THEME_CSS = `')));
  for (const rule of themeCss.match(/[^}\n]*\{[^{}]*animation:[^}]*\}/g) ?? []) assert.match(rule, /data-anim=on/, rule);
  // Embedded fonts are WOFF2 and under the OFL; Orbitron's subset is renamed.
  for (const [, family, data] of guiCode.matchAll(/'(ocw-[a-z]+)': '([A-Za-z0-9+/=]+)'/g)) {
    assert(Buffer.from(data, 'base64').subarray(0, 4).equals(Buffer.from('wOF2')), family);
  }
  assert.match(guiCode, /Reserved Font Name "Orbitron"; this subset is renamed OCW Synth/);
  // Nox: same grid rules as Kit.
  const block = guiCode.slice(guiCode.indexOf('const NOX_MOODS = {'), guiCode.indexOf('const MASCOTS = {'));
  const colors = guiCode.slice(guiCode.indexOf('const NOX_COLORS = {'), guiCode.indexOf('const NOX_MOODS = {'));
  const known = new Set(['.', ...[...colors.matchAll(/(\w): '#[0-9a-f]{6}'/g)].map(match => match[1])]);
  const moods = [...block.matchAll(/(\w+): \{ seconds: ([\d.]+), frames: `([^`]*)`/g)];
  assert.deepEqual(moods.map(match => match[1]), ['idle', 'working', 'needs', 'celebrate']);
  for (const [, mood, seconds, frames] of moods) {
    assert.equal(60_000 % Math.round(Number(seconds) * 1000), 0, `${mood}: its period divides the motion cycle`);
    for (const pair of frames.split('\n').map(line => line.trim()).filter(Boolean).map(line => line.split(/\s+/))) {
      assert.equal(pair.length, 2, mood);
      for (const row of pair) {
        assert.equal(row.length, 22, `${mood}: ${row}`);
        for (const ch of row) assert(known.has(ch), `${mood}: unknown colour ${ch}`);
      }
    }
  }
  const m = mount();
  try {
    const style = find(m.root, el => el.tag === 'style');
    for (const mood of ['idle', 'working', 'needs', 'celebrate']) {
      assert.match(style._text, new RegExp(`\\.ocw-kit\\[data-who=nox\\]\\[data-mood=${mood}\\]>\\.ocw-kit-a\\{background-image:url\\("data:image/svg\\+xml,%3Csvg `));
    }
  } finally { m.restore(); }
});

// ---- the checklist and its switches ---------------------------------------------

const checklistReply = (extra = {}) => ({
  id: 'chk_1', title: 'Three questions', status: 'active', reason: '', rounds: 1, createdAt: Date.now() - 60_000, updatedAt: Date.now() - 5_000,
  counts: { total: 4, closed: 2, open: 1, user: 1, cannot: 1 },
  items: [
    { n: 1, text: 'First answer', status: 'done', result: 'forty-two', needed: '', check: 'confirmed', checkNote: '', addedBy: 'session' },
    { n: 2, text: 'Second answer', status: 'open', result: '', needed: '', check: 'open', checkNote: 'the total is 41', addedBy: 'session' },
    { n: 3, text: 'Third answer', status: 'cannot', result: 'not logged', needed: 'the log', check: '', checkNote: '', addedBy: 'session' },
    { n: 4, text: 'Who signs?', status: 'user', result: '', needed: 'You or Sam?', check: '', checkNote: '', addedBy: 'session' },
  ],
  log: [], ...extra,
});
const checkAct = (m, name) => byAttr(m.root, 'data-crew-checklist-act', name);

test('the checklist leads the Crew tab: open items and why, finished ones on demand, Stop and Continue', async () => {
  let checklist = checklistReply();
  const m = mount({ rpc: {
    crewOverview: async () => overview([], { checklist }),
    crewAct: async (input) => {
      checklist = checklistReply(input.action === 'checklist_pause' ? { status: 'paused', reason: 'you stopped it in the panel' } : {});
      return { status: 'ok', summary: 'done' };
    },
  } });
  try {
    await settle();
    const card = byAttr(m.root, 'data-crew-checklist', 'active');
    assert.match(allText(card), /Checklist \(2 of 4\)[\s\S]*Working[\s\S]*Second answer\nThe check found: the total is 41[\s\S]*Who signs\?\nYou or Sam\?/);
    assert.doesNotMatch(allText(card), /First answer/);
    assert.equal(byAttr(card, 'role', 'progressbar').attrs['aria-valuenow'], '50');
    assert.deepEqual(kitOf(m.root), ['working', '2 of 4 done']);
    click(checkAct(m, 'all'));
    assert.match(allText(m.root), /First answer\nforty-two[\s\S]*Third answer\nnot logged/);
    click(checkAct(m, 'pause'));
    await settle();
    assert.equal(m.calls.find(c => c.method === 'crewAct').input.action, 'checklist_pause');
    assert.match(allText(byAttr(m.root, 'data-crew-checklist', 'paused')), /Paused: you stopped it in the panel\./);
    assert.equal(checkAct(m, 'pause'), undefined);
    click(checkAct(m, 'resume'));
    await settle();
    assert(byAttr(m.root, 'data-crew-checklist', 'active'));
  } finally { m.restore(); }
});

test('a finished checklist is folded, a read-only panel has no Stop, and no checklist shows nothing', async () => {
  let extra = { checklist: checklistReply({ status: 'done', counts: { total: 4, closed: 4 } }) };
  const m = mount({ rpc: { crewOverview: async () => overview([], extra) } });
  try {
    await settle();
    assert.equal(byAttr(m.root, 'data-crew-checklist', 'done').attrs['data-folded'], 'true');
    extra = { actions: false, checklist: checklistReply() };
    m.emit();
    await settle();
    assert(byAttr(m.root, 'data-crew-checklist', 'active'));
    assert.equal(checkAct(m, 'pause'), undefined);
    extra = {};
    m.emit();
    await settle();
    assert.equal(byAttr(m.root, 'data-crew-checklist'), undefined);
  } finally { m.restore(); }
});

test('the switches turn keep going and the final check off for this session or for all', async () => {
  const both = { keepGoing: true, finalCheck: true };
  let own = {}, all = { ...both };
  const m = mount({ rpc: { crewSettings: async (input) => {
    if (input.set) { if (input.all) all = { ...all, ...input.set }; else own = { ...own, ...input.set }; }
    for (const key of input.reset ?? []) delete own[key];
    const base = crewReply();
    return { ...base, own, defaults: { ...base.defaults, ...all }, effective: { ...base.effective, ...all, ...own } };
  } } });
  const written = () => m.calls.filter(c => c.method === 'crewSettings' && (c.input.set || c.input.reset)).map(({ input: { manager, ...rest } }) => rest);
  try {
    await settle();
    await openSettings(m);
    assert.equal(byAttr(m.root, 'data-crew-setting', 'keepGoing').checked, true);
    flip(m, 'keepGoing', false);
    await settle();
    assert.equal(byAttr(m.root, 'data-crew-setting', 'keepGoing').checked, false);
    assert.match(allText(byAttr(m.root, 'data-crew-set', 'session')), /Set for this session/);
    assert.equal(byAttr(m.root, 'data-crew-setting', 'finalCheck').attrs.disabled, undefined);
    assert.match(allText(byAttr(m.root, 'data-crew-set', 'session')), /Not used while the switch above is off/);
    flip(m, 'keepGoing', true);
    await settle();
    pick(m, 'data-crew-scope', 'default');
    flip(m, 'finalCheck', false);
    await settle();
    assert.deepEqual(written(), [{ set: { keepGoing: false } }, { reset: ['keepGoing'] }, { set: { finalCheck: false }, all: true }]);
    assert.equal(byAttr(m.root, 'data-crew-setting', 'finalCheck').checked, false);
  } finally { m.restore(); }
});

test('the keep going switches are never greyed out: not in a read-only panel, and not while OpenCode is slow to answer', async () => {
  const both = { keepGoing: true, finalCheck: true };
  let own = {};
  const answers = [];     // changes that wait for their answer
  const m = mount({ rpc: { crewSettings: async (input) => {
    if (input.set || input.reset) await new Promise(resolve => answers.push(resolve));
    if (input.set) own = { ...own, ...input.set };
    for (const key of input.reset ?? []) delete own[key];
    const base = crewReply({}, { actions: false });
    return { ...base, own: { ...own }, defaults: { ...base.defaults, ...both }, effective: { ...base.effective, ...both, ...own } };
  } } });
  const state = () => ['keepGoing', 'finalCheck'].map(key => { const el = byAttr(m.root, 'data-crew-setting', key); return [el.checked, el.attrs.disabled]; });
  try {
    await settle();
    await openSettings(m);
    assert.deepEqual(state(), [[true, undefined], [true, undefined]]);
    flip(m, 'keepGoing', false);
    await settle();
    assert.equal(answers.length, 1);
    assert.deepEqual(state(), [[false, undefined], [true, undefined]], 'the click shows before the answer');
    flip(m, 'keepGoing', true);
    flip(m, 'keepGoing', false);
    await settle();
    assert.equal(answers.length, 1, 'one change at a time');
    while (answers.length) { answers.shift()(); await settle(); }
    assert.deepEqual(own, { keepGoing: false }, 'the last click wins');
    assert.deepEqual(state(), [[false, undefined], [true, undefined]]);
  } finally { m.restore(); }
});

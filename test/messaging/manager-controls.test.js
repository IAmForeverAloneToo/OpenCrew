// Independent synthetic contract tests for the Phase 1 manager controls.
//
// Everything here runs against a controlled host stub and an isolated mailbox
// directory. No live OpenCode database, plugin, session or mailbox is read.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { normalizeDirectory } from '../../src/messaging/manager-controls.js';
import { TMP_ROOT } from '../helpers.js';
import { SKILLS } from '../../scripts/build-opencrew.mjs';

const SERVER_URL = pathToFileURL(resolve('src/messaging/server.js')).href;
const PROJECT_A = resolve('synthetic-project-a');
const PROJECT_B = resolve('synthetic-project-b');
let caseSeq = 0;

function tempRoot(label) {
  const base = TMP_ROOT;
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `sl-manager-controls-${label}-`));
}

function info(id, directory, overrides = {}) {
  const now = Date.now();
  return {
    id,
    title: overrides.title ?? id,
    agent: overrides.agent ?? 'general',
    projectID: directory === PROJECT_B ? 'project-b' : 'project-a',
    directory,
    location: { directory },
    parentID: overrides.parentID,
    model: overrides.model ?? { providerID: 'synthetic', id: 'sample', variant: 'high' },
    time: { created: now - 60_000, updated: now - 1_000, ...overrides.time },
    ...(overrides.archived ? { time: { created: now - 60_000, updated: now - 1_000, archived: now, ...overrides.time } } : {}),
  };
}

function sessionRecord(record) {
  return structuredClone(record);
}

function host({ sessions = [], pageSize = 50, onList } = {}) {
  const state = new Map(sessions.map(record => [record.id, sessionRecord(record)]));
  const calls = { list: [], get: [], synthetic: [], prompt: [], interrupt: [], remove: [], switchModel: [], order: [], context: [], wait: [] };

  const nativeList = input => {
    calls.list.push(structuredClone(input));
    if (onList) {
      const override = onList(input, calls.list.length);
      if (override !== undefined) return override;
    }
    const rows = [...state.values()].filter(s => !s.gone);
    let filtered = rows;
    if (input.directory) {
      const dir = String(input.directory).toLowerCase();
      filtered = filtered.filter(s => String(s.directory ?? '').toLowerCase() === dir);
    }
    if (input.project) filtered = filtered.filter(s => s.projectID === input.project);
    if (input.search) {
      // The pinned native API treats search as a raw LIKE pattern. A literal
      // re-filter in the plugin is what the contract tests below exercise.
      const pattern = String(input.search)
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/%/g, '.*')
        .replace(/_/g, '.');
      const like = new RegExp(pattern, 'i');
      filtered = filtered.filter(s => like.test(String(s.title ?? '')));
    }
    if (input.parentID === null || input.parentID === 'null') filtered = filtered.filter(s => !s.parentID);
    else if (input.parentID) filtered = filtered.filter(s => s.parentID === input.parentID);
    if (input.archived === true) filtered = filtered.filter(s => s.time?.archived);
    if (input.archived === false) filtered = filtered.filter(s => !s.time?.archived);
    filtered = filtered.sort((a, b) => input.order === 'asc'
      ? Number(a.time?.updated ?? 0) - Number(b.time?.updated ?? 0)
      : Number(b.time?.updated ?? 0) - Number(a.time?.updated ?? 0));
    const offset = input.cursor ? Number(String(input.cursor).replace(/^cursor-/, '')) : 0;
    const limit = Math.max(1, Math.min(pageSize, input.limit === undefined ? pageSize : Number(input.limit)));
    const page = filtered.slice(offset, offset + limit);
    const next = offset + limit < filtered.length ? `cursor-${offset + limit}` : undefined;
    return { data: page.map(s => structuredClone({ ...s, gone: undefined, getThrows: undefined })), cursor: { next } };
  };

  const session = {
    hook() {},
    async list(input = {}) { return nativeList(input); },
    async get({ sessionID }) {
      calls.get.push(sessionID);
      calls.order.push(['get', sessionID]);
      const record = state.get(sessionID);
      if (!record || record.gone) return null;
      if (record.getThrows) throw new Error('SYNTHETIC session.get failure');
      return structuredClone({ ...record, gone: undefined, getThrows: undefined });
    },
    async synthetic(message) {
      calls.synthetic.push(structuredClone(message));
      calls.order.push(['synthetic', message?.sessionID]);
      return { id: `msg_${calls.synthetic.length}` };
    },
    async prompt(input) { calls.prompt.push(structuredClone(input)); calls.order.push(['prompt', input?.sessionID]); },
    async context({ sessionID }) { calls.context.push(sessionID); return []; },
    async wait({ sessionID }) { calls.wait.push(sessionID); },
    async interrupt({ sessionID }) {
      calls.interrupt.push(sessionID);
      calls.order.push(['interrupt', sessionID]);
    },
    async remove({ sessionID }) {
      calls.remove.push(sessionID);
      calls.order.push(['remove', sessionID]);
    },
    async switchModel({ sessionID, model }) {
      calls.switchModel.push({ sessionID, model: structuredClone(model) });
      calls.order.push(['switchModel', sessionID]);
      const record = state.get(sessionID);
      if (record) record.model = structuredClone(model);
    },
  };
  return { session, calls, state, nativeList };
}

function modelContext(directory, model) {
  return {
    location: { directory },
    model: {
      async list() { return { location: { directory }, data: [{ providerID: 'synthetic', id: 'sample', variants: [{ id: 'high' }] }, { providerID: 'synthetic', id: 'second', variants: [{ id: 'low' }] }] }; },
      async default() { return { location: { directory }, data: model }; },
    },
    agent: {
      async get() { return { location: { directory }, data: { id: 'general', model } }; },
      async list() { return { location: { directory }, data: [] }; },
    },
  };
}

async function harness(t, options = {}) {
  const root = tempRoot(options.label ?? 'case');
  const dataDir = join(root, 'mailbox');
  const home = join(root, 'home');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(home, '.local', 'share', 'opencode'), { recursive: true });
  process.env.OPENCREW_DATA_DIR = dataDir;
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  let db = null;
  let dispose = null;
  t.after(async () => {
    try { db?.close(); } catch {}
    try { await dispose?.(); } catch {}
    // A short retry covers Windows releasing the SQLite WAL handles.
    for (let attempt = 0; attempt < 5; attempt++) {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 10 }); break; }
      catch (error) { if (attempt === 4) throw error; await new Promise(resolve => setTimeout(resolve, 50)); }
    }
  });
  const mod = await import(`${SERVER_URL}?case=${++caseSeq}`);
  const h = host(options);
  const location = { directory: options.directory ?? PROJECT_A, projectID: 'project-a' };
  const tools = new Map();
  const context = {
    ...modelContext(location.directory, { providerID: 'synthetic', id: 'sample', variant: 'high' }),
    location,
    session: h.session,
    tool: {
      transform(edit) {
        edit({ add(definition) { tools.set(definition.name, definition); } });
        return { dispose() {} };
      },
    },
  };
  if (!h.state.has('ses_manager')) h.state.set('ses_manager', sessionRecord(info('ses_manager', location.directory, { title: 'manager session' })));
  dispose = await mod.setup(context);
  db = new DatabaseSync(join(dataDir, 'mailbox.db'));
  const c = { root, dataDir, home, tools, ...h, db };
  c.call = (sessionID, agent = 'general') => ({ sessionID, agent, messageID: `msg_${sessionID}`, id: `call_${sessionID}` });
  c.seedWorker = worker => {
    db.prepare(`INSERT INTO workers (session_id, name, title, role, manager, hired_at, status, last_task_at, fired_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      worker.session_id, worker.name, worker.title ?? `worker: ${worker.name}`, worker.role ?? 'synthetic role',
      worker.manager, worker.hired_at ?? Date.now() - 1000, worker.status ?? 'active',
      worker.last_task_at ?? null, worker.fired_at ?? null,
    );
    const record = worker.record ?? info(worker.session_id, worker.directory ?? PROJECT_A, { title: `worker: ${worker.name}`, time: worker.time });
    if (!h.state.has(record.id)) h.state.set(record.id, sessionRecord(record));
    return record;
  };
  c.mailCount = () => Number(db.prepare('SELECT COUNT(*) n FROM mail').get().n);
  c.workerRow = sessionID => db.prepare('SELECT * FROM workers WHERE session_id=?').get(sessionID);
  c.run = async (name, input, call = 'ses_manager') => {
    const definition = tools.get(name);
    assert.ok(definition, `${name} must be registered`);
    return definition.execute(input, c.call(call));
  };
  c.lineFor = (result, needle) => String(result?.content ?? '').split('\n').find(line => line.includes(needle)) ?? '';
  c.snapshot = () => ({
    mail: c.mailCount(),
    synthetic: h.calls.synthetic.length,
    prompt: h.calls.prompt.length,
    interrupt: h.calls.interrupt.length,
    remove: h.calls.remove.length,
    switchModel: h.calls.switchModel.length,
  });
  return c;
}

function assertUnchanged(c, before, label) {
  const after = c.snapshot();
  assert.deepEqual(after, before, `${label} must not create mail or mutate the host`);
}

const MANAGEMENT = ['opencrew_assign', 'opencrew_set_model', 'opencrew_fire', 'opencrew_stop_worker'];

for (const name of MANAGEMENT) {
  test(`${name}: forged manager, owner, actor and parent fields are rejected`, async t => {
    const c = await harness(t, { label: 'forged' });
    c.seedWorker({ session_id: 'ses_own', name: 'own-worker', manager: 'ses_manager' });
    const before = c.snapshot();
    for (const extra of [
      { manager: 'ses_manager' }, { manager: 'ses_other' }, { owner: 'ses_manager' },
      { actor: 'ses_manager' }, { parent: 'ses_manager' }, { unexpected: true },
    ]) {
      const result = await c.run(name, { worker: 'own-worker', text: 'synthetic task', model: 'synthetic/sample', ...extra });
      assert.match(String(result.content), /only|unknown|unsupported|not allowed|invalid/i,
        `${name} must reject input property ${Object.keys(extra)[0]}`);
    }
    assertUnchanged(c, before, name);
    assert.equal(c.workerRow('ses_own').status, 'active');
  });
}

test('management refuses a call with no authenticated host session identity', async t => {
  const c = await harness(t, { label: 'no-identity' });
  c.seedWorker({ session_id: 'ses_own', name: 'own-worker', manager: 'ses_manager' });
  const before = c.snapshot();
  const inputs = {
    opencrew_assign: { worker: 'own-worker', text: 'synthetic task' },
    opencrew_set_model: { worker: 'own-worker', model: 'synthetic/sample' },
    opencrew_fire: { worker: 'own-worker' },
    opencrew_stop_worker: { worker: 'own-worker' },
  };
  for (const name of MANAGEMENT) {
    for (const call of [{ agent: 'general' }, { sessionID: '   ', agent: 'general' }]) {
      const result = await c.tools.get(name).execute(inputs[name], call);
      assert.match(String(result.content), /no authenticated session identity|identity/i, `${name} without a host call identity`);
    }
  }
  assertUnchanged(c, before, 'missing identity');
  assert.equal(c.workerRow('ses_own').status, 'active');
});

test('assign: the recorded manager queues exactly one task mail for its own worker', async t => {
  const c = await harness(t, { label: 'assign-owner' });
  c.seedWorker({ session_id: 'ses_own', name: 'own-worker', manager: 'ses_manager' });
  const result = await c.run('opencrew_assign', { worker: 'own-worker', text: 'synthetic task body' });
  const text = String(result.content);
  // Tracked assignment receipt only: assignment ID, attempt ID and the exact
  // native admission line. The old untracked "Task accepted" form is gone.
  const tracked = text.match(/^Assignment (asg_[^\s]+) attempt (att_[^\s]+) \(revision 1\) for worker "own-worker" \(ses_own\)\.$/m);
  assert.ok(tracked, `expected a tracked assignment receipt, got: ${text}`);
  const admission = text.match(/^Admission: admitted \(mail ([^\s)]+)\)\.$/m);
  assert.ok(admission, `expected exact admission for this attempt, got: ${text}`);
  assert.doesNotMatch(text, /Task accepted into worker/);
  const [, assignmentId, attemptId] = tracked;
  const mailId = admission[1];

  const rows = c.db.prepare('SELECT * FROM mail').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, mailId);
  assert.equal(rows[0].to_session, 'ses_own');
  assert.equal(rows[0].from_session, 'ses_manager');
  assert.equal(rows[0].kind, 'task');
  assert.match(rows[0].text, /synthetic task body/);
  assert.equal(c.calls.synthetic.length, 1);

  const outbox = c.db.prepare('SELECT * FROM assignment_outbox WHERE mail_id=?').get(mailId);
  assert.ok(outbox, 'the admitted mail must be linked from the assignment outbox');
  assert.equal(outbox.assignment_id, assignmentId);
  assert.equal(outbox.attempt_id, attemptId);
  assert.equal(outbox.recipient_session, 'ses_own');
  assert.equal(outbox.kind, 'assignment');
  assert.equal(outbox.status, 'admitted');
  const assignment = c.db.prepare('SELECT * FROM assignments WHERE id=?').get(assignmentId);
  assert.ok(assignment);
  assert.equal(assignment.manager_session, 'ses_manager');
  assert.equal(assignment.worker_session, 'ses_own');
  assert.equal(assignment.worker_name, 'own-worker');
  assert.equal(assignment.current_attempt_id, attemptId);
  const attempt = c.db.prepare('SELECT * FROM assignment_attempts WHERE id=?').get(attemptId);
  assert.ok(attempt);
  assert.equal(attempt.assignment_id, assignmentId);
  assert.equal(attempt.worker_session, 'ses_own');
  assert.equal(Number(attempt.revision), 1);
});

test('assign/set_model/fire/stop: an unrelated caller is denied with zero native mutation and zero mail', async t => {
  const c = await harness(t, { label: 'foreign' });
  c.seedWorker({ session_id: 'ses_own', name: 'own-worker', manager: 'ses_manager', record: info('ses_own', PROJECT_A, { time: { busy: 5, idle: 4 } }) });
  const before = c.snapshot();
  const inputs = {
    opencrew_assign: { worker: 'own-worker', text: 'synthetic unauthorized task' },
    opencrew_set_model: { worker: 'own-worker', model: 'synthetic/sample' },
    opencrew_fire: { worker: 'own-worker' },
    opencrew_stop_worker: { worker: 'own-worker' },
  };
  for (const [name, input] of Object.entries(inputs)) {
    const result = await c.run(name, input, 'ses_outsider');
    assert.match(String(result.content), /not found|no active worker|not managed|denied/i, `${name} must deny an unrelated caller`);
  }
  assertUnchanged(c, before, 'foreign caller');
  assert.equal(c.workerRow('ses_own').status, 'active');
  assert.equal(c.calls.interrupt.length, 0);
  assert.equal(c.calls.remove.length, 0);
});

test('unknown, ambiguous and foreign worker selectors fail before any mutation', async t => {
  const c = await harness(t, { label: 'selectors' });
  c.seedWorker({ session_id: 'ses_a', name: 'relay-alpha', manager: 'ses_manager' });
  c.seedWorker({ session_id: 'ses_b', name: 'relay-beta', manager: 'ses_manager' });
  c.seedWorker({ session_id: 'ses_d1', name: 'dupe-name', manager: 'ses_manager' });
  c.seedWorker({ session_id: 'ses_d2', name: 'dupe-name', manager: 'ses_manager' });
  c.seedWorker({ session_id: 'ses_x', name: 'foreign-one', manager: 'ses_other' });
  c.seedWorker({ session_id: 'ses_retired', name: 'retired-one', manager: 'ses_manager', status: 'fired' });
  const before = c.snapshot();
  for (const [worker, pattern] of [
    ['missing', /not found|no active worker/i],
    ['relay', /not found|no active worker/i],
    ['dupe-name', /ambiguous|full (session )?id/i],
    ['foreign-one', /not found|no active worker|not managed|denied/i],
    ['ses_foreign', /not found|no active worker|not managed|denied/i],
    ['ses_manager', /not found|no active worker|not managed|denied/i],
    ['retired-one', /not found|no active worker|not managed|denied/i],
  ]) {
    const result = await c.run('opencrew_assign', { worker, text: 'synthetic task' });
    assert.match(String(result.content), pattern, `selector ${worker}`);
  }
  for (const worker of ['', 42, null, {}]) {
    const result = await c.run('opencrew_assign', { worker, text: 'synthetic task' });
    assert.match(String(result.content), /"worker" must be a non-empty string/i, `malformed selector ${JSON.stringify(worker)}`);
  }
  assertUnchanged(c, before, 'invalid selectors');
});

test('set_model: the owner can switch, and an archived worker is refused', async t => {
  const c = await harness(t, { label: 'model' });
  c.seedWorker({ session_id: 'ses_own', name: 'own-worker', manager: 'ses_manager' });
  const changed = await c.run('opencrew_set_model', { worker: 'own-worker', model: 'synthetic/second#low' });
  assert.match(String(changed.content), /second#low/);
  assert.deepEqual(c.calls.switchModel, [{ sessionID: 'ses_own', model: { providerID: 'synthetic', id: 'second', variant: 'low' } }]);
  c.seedWorker({ session_id: 'ses_old', name: 'old-worker', manager: 'ses_manager', record: info('ses_old', PROJECT_A, { archived: true }) });
  const before = c.snapshot();
  const archived = await c.run('opencrew_set_model', { worker: 'old-worker', model: 'synthetic/sample' });
  assert.match(String(archived.content), /archived|unavailable/i);
  assert.deepEqual(c.calls.switchModel.length, 1);
  assertUnchanged(c, before, 'archived model change');
});

test('fire: retires without interrupt, delete or a claim that the session stopped', async t => {
  const c = await harness(t, { label: 'fire' });
  c.seedWorker({ session_id: 'ses_busy', name: 'busy-worker', manager: 'ses_manager', record: info('ses_busy', PROJECT_A, { time: { busy: 5, idle: 4 } }) });
  const result = await c.run('opencrew_fire', { worker: 'busy-worker' });
  assert.match(String(result.content), /fired|retired/i);
  assert.match(String(result.content), /transcript|kept|evidence/i);
  assert.doesNotMatch(String(result.content), /interrupt|stopped|terminated/i);
  assert.equal(c.workerRow('ses_busy').status, 'fired');
  assert.equal(c.workerRow('ses_busy').fired_at > 0, true);
  assert.deepEqual(c.calls.interrupt, []);
  assert.deepEqual(c.calls.remove, []);
});

test('fire: the legacy destructive delete_session flag is refused and deletes nothing', async t => {
  const c = await harness(t, { label: 'fire-delete' });
  c.seedWorker({ session_id: 'ses_own', name: 'own-worker', manager: 'ses_manager' });
  const before = c.snapshot();
  const result = await c.run('opencrew_fire', { worker: 'own-worker', delete_session: true });
  assert.match(String(result.content), /delete|destructive|not supported|only worker|unknown/i);
  assertUnchanged(c, before, 'destructive fire');
  assert.equal(c.workerRow('ses_own').status, 'active');
  assert.deepEqual(c.calls.remove, []);

  const malformed = await c.run('opencrew_fire', { worker: 'own-worker', delete_session: 'yes' });
  assert.match(String(malformed.content), /delete_session.*boolean/i);
  assertUnchanged(c, before, 'malformed delete_session');
  assert.equal(c.workerRow('ses_own').status, 'active');
});

test('stop: interrupts a busy worker, reads back, and reports observed state without settling it', async t => {
  const c = await harness(t, { label: 'stop-busy' });
  c.seedWorker({ session_id: 'ses_busy', name: 'busy-worker', manager: 'ses_manager', record: info('ses_busy', PROJECT_A, { time: { busy: 5, idle: 4 } }) });
  const result = await c.run('opencrew_stop_worker', { worker: 'busy-worker' });
  assert.deepEqual(c.calls.interrupt, ['ses_busy']);
  assert.match(String(result.content), /running|busy/i);
  assert.match(String(result.content), /interrupt|requested|observed|not confirmed|still/i);
  assert.doesNotMatch(String(result.content), /settled|stopped successfully|terminated|deleted/i);
  const interruptAt = c.calls.order.findIndex(entry => entry[0] === 'interrupt');
  const readBackAfter = c.calls.order.slice(interruptAt + 1).some(entry => entry[0] === 'get' && entry[1] === 'ses_busy');
  assert.equal(readBackAfter, true, 'stop must read native state back after requesting interruption');
  assert.equal(c.workerRow('ses_busy').status, 'active', 'stop is not fire');
});

test('stop: an idle worker is not interrupted and its idle state is reported', async t => {
  const c = await harness(t, { label: 'stop-idle' });
  c.seedWorker({ session_id: 'ses_idle', name: 'idle-worker', manager: 'ses_manager', record: info('ses_idle', PROJECT_A, { time: { busy: 4, idle: 5 } }) });
  const result = await c.run('opencrew_stop_worker', { worker: 'idle-worker' });
  assert.deepEqual(c.calls.interrupt, []);
  assert.match(String(result.content), /idle/i);
  assert.doesNotMatch(String(result.content), /interrupted|stopped|terminated/i);
});

test('stop: a missing or unknown worker session is reported honestly and not interrupted', async t => {
  const c = await harness(t, { label: 'stop-gone' });
  c.seedWorker({ session_id: 'ses_gone', name: 'gone-worker', manager: 'ses_manager', record: { ...info('ses_gone', PROJECT_A), gone: true } });
  const result = await c.run('opencrew_stop_worker', { worker: 'gone-worker' });
  assert.deepEqual(c.calls.interrupt, []);
  assert.match(String(result.content), /unknown|gone|not found|unavailable/i);
  assert.doesNotMatch(String(result.content), /idle|interrupted/i);
});

test('stop: an archived worker is not interrupted and is reported archived', async t => {
  const c = await harness(t, { label: 'stop-archived' });
  c.seedWorker({ session_id: 'ses_arch', name: 'archived-worker', manager: 'ses_manager', record: info('ses_arch', PROJECT_A, { archived: true }) });
  const result = await c.run('opencrew_stop_worker', { worker: 'archived-worker' });
  assert.deepEqual(c.calls.interrupt, []);
  assert.match(String(result.content), /archived/i);
  assert.doesNotMatch(String(result.content), /interrupted|stop request|terminated/i);
});

test('stop: an interrupt failure is reported as attempted with observed state, not success', async t => {
  const c = await harness(t, { label: 'stop-failure' });
  c.seedWorker({ session_id: 'ses_busy', name: 'busy-worker', manager: 'ses_manager', record: info('ses_busy', PROJECT_A, { time: { busy: 5, idle: 4 } }) });
  c.session.interrupt = async () => { throw new Error('SYNTHETIC interrupt failure'); };
  const result = await c.run('opencrew_stop_worker', { worker: 'busy-worker' });
  assert.match(String(result.content), /attempted=yes \(request failed: SYNTHETIC interrupt failure\)/);
  assert.match(String(result.content), /observed after=(running|idle|archived|unknown)/);
  assert.doesNotMatch(String(result.content), /settled|stopped successfully|terminated/i);
});

test('stop: a worker fired during the native read is rechecked and never interrupted', async t => {
  const c = await harness(t, { label: 'stop-race' });
  c.seedWorker({ session_id: 'ses_busy', name: 'busy-worker', manager: 'ses_manager', record: info('ses_busy', PROJECT_A, { time: { busy: 5, idle: 4 } }) });
  const originalGet = c.session.get;
  let first = true;
  c.session.get = async arg => {
    const info = await originalGet(arg);
    if (first && arg.sessionID === 'ses_busy') {
      first = false;
      c.db.prepare(`UPDATE workers SET status='fired' WHERE session_id=?`).run('ses_busy');
    }
    return info;
  };
  const result = await c.run('opencrew_stop_worker', { worker: 'busy-worker' });
  assert.match(String(result.content), /no active worker|no longer manages|not managed/i);
  assert.deepEqual(c.calls.interrupt, []);
});

test('assign: an archived or vanished worker gets no task mail', async t => {
  const c = await harness(t, { label: 'assign-unavailable' });
  c.seedWorker({ session_id: 'ses_arch', name: 'archived-worker', manager: 'ses_manager', record: info('ses_arch', PROJECT_A, { archived: true }) });
  c.seedWorker({ session_id: 'ses_gone', name: 'gone-worker', manager: 'ses_manager', record: { ...info('ses_gone', PROJECT_A), gone: true } });
  const before = c.snapshot();
  for (const [worker, pattern] of [['archived-worker', /archived/i], ['gone-worker', /no longer exists|not found|unknown/i]]) {
    const result = await c.run('opencrew_assign', { worker, text: 'synthetic task' });
    assert.match(String(result.content), pattern, worker);
  }
  assertUnchanged(c, before, 'unavailable assign');
});

test('roster: own rows with an unverifiable project are shown as unknown, not dropped', async t => {
  const c = await harness(t, { label: 'roster-unknown-project' });
  c.seedWorker({ session_id: 'ses_own', name: 'own-worker', manager: 'ses_manager', record: { ...info('ses_own', PROJECT_A), projectID: undefined, location: { directory: PROJECT_A } } });
  const manager = c.state.get('ses_manager');
  c.state.set('ses_manager', { ...manager, projectID: undefined });
  const result = await c.run('opencrew_workers', {});
  assert.match(c.lineFor(result, 'ses_own'), /project: unknown/i);
  const widened = await c.run('opencrew_workers', { mine: false });
  assert.match(String(widened.content), /cannot determine this session's project/i);
});

test('roster: idle, busy, archived and unknown are reported truthfully, not as a boolean', async t => {
  const c = await harness(t, { label: 'roster-status' });
  c.seedWorker({ session_id: 'ses_idle', name: 'idle-worker', manager: 'ses_manager', record: info('ses_idle', PROJECT_A, { time: { busy: 4, idle: 5 } }) });
  c.seedWorker({ session_id: 'ses_busy', name: 'busy-worker', manager: 'ses_manager', record: info('ses_busy', PROJECT_A, { time: { busy: 5, idle: 4 } }) });
  c.seedWorker({ session_id: 'ses_arch', name: 'archived-worker', manager: 'ses_manager', record: info('ses_arch', PROJECT_A, { archived: true }) });
  c.seedWorker({ session_id: 'ses_gone', name: 'gone-worker', manager: 'ses_manager', record: { ...info('ses_gone', PROJECT_A), gone: true } });
  const result = await c.run('opencrew_workers', { mine: true });
  const idle = c.lineFor(result, 'ses_idle');
  const busy = c.lineFor(result, 'ses_busy');
  const archived = c.lineFor(result, 'ses_arch');
  const gone = c.lineFor(result, 'ses_gone');
  assert.match(idle, /idle/i);
  assert.doesNotMatch(idle, /busy|running/i);
  assert.match(busy, /busy|running/i);
  assert.doesNotMatch(busy, /\bidle\b/i);
  assert.match(archived, /archiv/i);
  assert.match(gone, /unknown|gone|missing|unavailable/i);
  assert.doesNotMatch(gone, /\bidle\b/i);
});

test('roster: default scope is the caller\'s own active workers in the caller\'s project', async t => {
  const c = await harness(t, { label: 'roster-scope' });
  c.seedWorker({ session_id: 'ses_own_a', name: 'own-a', manager: 'ses_manager', record: info('ses_own_a', PROJECT_A) });
  c.seedWorker({ session_id: 'ses_own_b', name: 'own-b', manager: 'ses_manager', record: info('ses_own_b', PROJECT_B) });
  c.seedWorker({ session_id: 'ses_foreign', name: 'foreign-a', manager: 'ses_other', record: info('ses_foreign', PROJECT_A) });
  c.seedWorker({ session_id: 'ses_fired', name: 'fired-a', manager: 'ses_manager', status: 'fired', record: info('ses_fired', PROJECT_A) });

  const byDefault = await c.run('opencrew_workers', {});
  assert.match(c.lineFor(byDefault, 'ses_own_a'), /own-a/);
  assert.equal(c.lineFor(byDefault, 'ses_own_b'), '');
  assert.equal(c.lineFor(byDefault, 'ses_foreign'), '');
  assert.equal(c.lineFor(byDefault, 'ses_fired'), '');

  const mine = await c.run('opencrew_workers', { mine: true });
  assert.match(c.lineFor(mine, 'ses_own_a'), /own-a/);
  assert.equal(c.lineFor(mine, 'ses_other'), '');
  assert.equal(c.lineFor(mine, 'ses_foreign'), '');

  const all = await c.run('opencrew_workers', { mine: true, all: true });
  assert.match(c.lineFor(all, 'ses_fired'), /fired/i);
  assert.equal(c.lineFor(all, 'ses_foreign'), '');

  const cross = await c.run('opencrew_workers', { mine: true, cross_project: true });
  assert.match(c.lineFor(cross, 'ses_own_a'), /own-a/);
  assert.match(c.lineFor(cross, 'ses_own_b'), /own-b/);
  assert.equal(c.lineFor(cross, 'ses_foreign'), '');

  const sameProjectAll = await c.run('opencrew_workers', { mine: false });
  assert.match(c.lineFor(sameProjectAll, 'ses_own_a'), /own-a/);
  assert.match(c.lineFor(sameProjectAll, 'ses_foreign'), /foreign-a/);
  assert.equal(c.lineFor(sameProjectAll, 'ses_own_b'), '');

  const everyProject = await c.run('opencrew_workers', { mine: false, cross_project: true });
  assert.match(c.lineFor(everyProject, 'ses_own_b'), /own-b/);
  assert.match(c.lineFor(everyProject, 'ses_foreign'), /foreign-a/);
});

test('discovery: same-project by default, cross_project opt-in, self and non-worker subagents hidden', async t => {
  const sessions = [
    info('ses_manager', PROJECT_A, { title: 'manager session' }),
    info('ses_peer_a', PROJECT_A, { title: 'peer in A' }),
    info('ses_child_a', PROJECT_A, { title: 'unrelated subagent child', parentID: 'ses_peer_a' }),
    info('ses_worker_a', PROJECT_A, { title: 'hired worker in A' }),
    info('ses_peer_b', PROJECT_B, { title: 'peer in B' }),
    info('ses_child_b', PROJECT_B, { title: 'unrelated subagent child B', parentID: 'ses_peer_b' }),
    info('ses_archived', PROJECT_A, { title: 'archived peer in A', archived: true }),
  ];
  const h = await harness(t, { label: 'discovery-scope', sessions });
  h.seedWorker({ session_id: 'ses_worker_a', name: 'discovered-worker', manager: 'ses_manager', record: info('ses_worker_a', PROJECT_A, { title: 'hired worker in A' }) });

  const byDefault = await h.run('opencrew_list', {}, 'ses_manager');
  assert.equal(h.lineFor(byDefault, 'ses_manager'), '');
  assert.match(h.lineFor(byDefault, 'ses_peer_a'), /peer in A/);
  assert.match(h.lineFor(byDefault, 'ses_worker_a'), /hired worker in A/);
  assert.equal(h.lineFor(byDefault, 'ses_child_a'), '');
  assert.equal(h.lineFor(byDefault, 'ses_peer_b'), '');
  assert.equal(h.lineFor(byDefault, 'ses_child_b'), '');
  assert.equal(h.lineFor(byDefault, 'ses_archived'), '');
  // Models rarely load a skill for a task that looks simple. The list is read
  // right before a first message, so it points to the skill an install ships.
  const pointed = [...String(byDefault.content).matchAll(/\b(opencrew-[a-z]+) skill\b/g)].map(match => match[1]);
  assert.deepEqual(pointed, ['opencrew-messaging']);
  assert(SKILLS.includes(pointed[0]));

  const archived = await h.run('opencrew_list', { archived: true }, 'ses_manager');
  assert.match(h.lineFor(archived, 'ses_archived'), /archived peer in A/);
  assert.equal(h.lineFor(archived, 'ses_peer_a'), '');

  const all = await h.run('opencrew_list', { all: true }, 'ses_manager');
  assert.match(h.lineFor(all, 'ses_child_a'), /unrelated subagent child/);
  assert.equal(h.lineFor(all, 'ses_peer_b'), '');

  const cross = await h.run('opencrew_list', { cross_project: true }, 'ses_manager');
  assert.match(h.lineFor(cross, 'ses_peer_b'), /peer in B/);
  assert.equal(h.lineFor(cross, 'ses_manager'), '');
  assert.equal(h.lineFor(cross, 'ses_child_b'), '');
});

test('discovery: an active legacy hire with a native parentID stays visible; ordinary and retired children stay hidden', async t => {
  const sessions = [
    info('ses_manager', PROJECT_A, { title: 'manager session' }),
    info('ses_peer_a', PROJECT_A, { title: 'peer in A' }),
    info('ses_legacy', PROJECT_A, { title: 'legacy active hire', parentID: 'ses_old_parent' }),
    info('ses_ordinary_child', PROJECT_A, { title: 'ordinary subagent child', parentID: 'ses_peer_a' }),
    info('ses_retired', PROJECT_A, { title: 'retired legacy hire', parentID: 'ses_old_parent' }),
  ];
  const h = await harness(t, { label: 'discovery-legacy-child', sessions });
  h.seedWorker({ session_id: 'ses_legacy', name: 'legacy-hire', manager: 'ses_manager', record: info('ses_legacy', PROJECT_A, { title: 'legacy active hire', parentID: 'ses_old_parent' }) });
  h.seedWorker({ session_id: 'ses_retired', name: 'retired-hire', manager: 'ses_manager', status: 'fired', record: info('ses_retired', PROJECT_A, { title: 'retired legacy hire', parentID: 'ses_old_parent' }) });

  const byDefault = await h.run('opencrew_list', {}, 'ses_manager');
  assert.equal(h.calls.list[0].parentID, undefined, 'an approved legacy child requires the unfiltered parent scope');
  assert.match(h.lineFor(byDefault, 'ses_legacy'), /legacy active hire/);
  assert.match(h.lineFor(byDefault, 'ses_legacy'), /\[worker\]/);
  assert.equal(h.lineFor(byDefault, 'ses_ordinary_child'), '');
  assert.equal(h.lineFor(byDefault, 'ses_retired'), '');

  const all = await h.run('opencrew_list', { all: true }, 'ses_manager');
  assert.match(h.lineFor(all, 'ses_ordinary_child'), /ordinary subagent child/);
  assert.match(h.lineFor(all, 'ses_retired'), /retired legacy hire/);
});

test('discovery: walks native pages with the opaque cursor and never duplicates a session', async t => {
  const sessions = [
    info('ses_manager', PROJECT_A, { title: 'manager session', time: { updated: 500 } }),
    info('ses_p1', PROJECT_A, { title: 'page one', time: { updated: 400 } }),
    info('ses_p2', PROJECT_A, { title: 'page two', time: { updated: 300 } }),
    info('ses_p3', PROJECT_A, { title: 'page three', time: { updated: 200 } }),
    info('ses_p4', PROJECT_A, { title: 'page four', time: { updated: 100 } }),
  ];
  const h = await harness(t, { label: 'discovery-pages', sessions, pageSize: 2 });
  const pages = [await h.run('opencrew_list', { limit: 2 }, 'ses_manager')];
  assert.equal(h.calls.list[0].cursor, undefined);
  let next = String(pages[0].content).match(/next cursor[:=]\s*([^\s)]+)/i)?.[1];
  assert.ok(next, 'a truncated list must expose the next opaque cursor');
  for (let guard = 0; next && guard < 10; guard++) {
    const before = h.calls.list.at(-1);
    const page = await h.run('opencrew_list', { limit: 2, cursor: next }, 'ses_manager');
    const sent = h.calls.list.at(-1);
    assert.equal(sent.cursor, next, 'the cursor must be passed back to the native API unchanged');
    assert.notDeepEqual(sent, before, 'a cursor call must not repeat the previous request');
    pages.push(page);
    next = String(page.content).match(/next cursor[:=]\s*([^\s)]+)/i)?.[1];
  }
  assert.equal(next, undefined, 'pagination must terminate');
  const combined = pages.map(page => page.content).join('\n');
  for (const id of ['ses_p1', 'ses_p2', 'ses_p3', 'ses_p4']) {
    assert.equal(combined.split(id).length - 1, 1, `${id} must appear exactly once`);
  }
});

test('discovery: q is a literal match, not an SQL LIKE pattern', async t => {
  const sessions = [
    info('ses_manager', PROJECT_A, { title: 'manager session' }),
    info('ses_percent', PROJECT_A, { title: 'Budget 50% cut' }),
    info('ses_like_only', PROJECT_A, { title: 'Budget 500 cut' }),
    info('ses_underscore', PROJECT_A, { title: 'host_a copy' }),
    info('ses_underscore_like', PROJECT_A, { title: 'hostxa copy' }),
  ];
  const h = await harness(t, { label: 'discovery-q', sessions });
  const percent = await h.run('opencrew_list', { q: '50%' }, 'ses_manager');
  assert.match(h.lineFor(percent, 'ses_percent'), /Budget 50% cut/);
  assert.equal(h.lineFor(percent, 'ses_like_only'), '');
  const underscore = await h.run('opencrew_list', { q: 'host_a' }, 'ses_manager');
  assert.match(h.lineFor(underscore, 'ses_underscore'), /host_a copy/);
  assert.equal(h.lineFor(underscore, 'ses_underscore_like'), '');
  // The host LIKE prefilter matches both Budget titles, but no title contains
  // the literal "%Budget%", so trusting the host prefilter would wrongly return rows.
  const none = await h.run('opencrew_list', { q: '%Budget%' }, 'ses_manager');
  assert.match(String(none.content), /no (other )?sessions|no match/i);
});

test('roster search handles non-ASCII case without reading nonmatching worker sessions', async t => {
  const h = await harness(t, { sessions: [info('ses_manager', PROJECT_A)] });
  h.seedWorker({ session_id: 'ses_unicode', name: 'Équipe-4', manager: 'ses_manager' });
  h.seedWorker({ session_id: 'ses_other', name: 'team-9', manager: 'ses_manager' });
  const result = await h.run('opencrew_workers', { q: 'éQUIPE' });
  assert.match(result.content, /ses_unicode/);
  assert(!result.content.includes('ses_other'));
  assert(!h.calls.get.includes('ses_other'));
});

test('roster: limit, cursor and literal q apply to the manager roster', async t => {
  const c = await harness(t, { label: 'roster-pages' });
  for (let i = 1; i <= 3; i++) {
    c.seedWorker({ session_id: `ses_r${i}`, name: `roster-${i}`, manager: 'ses_manager', hired_at: 1000 + i, record: info(`ses_r${i}`, PROJECT_A) });
  }
  c.seedWorker({ session_id: 'ses_pct', name: 'roster-50%', manager: 'ses_manager', hired_at: 900, record: info('ses_pct', PROJECT_A) });
  c.seedWorker({ session_id: 'ses_like', name: 'roster-500', manager: 'ses_manager', hired_at: 800, record: info('ses_like', PROJECT_A) });

  const first = await c.run('opencrew_workers', { mine: true, limit: 2 });
  assert.match(c.lineFor(first, 'ses_r3'), /roster-3/);
  assert.match(c.lineFor(first, 'ses_r2'), /roster-2/);
  assert.equal(c.lineFor(first, 'ses_r1'), '');
  const next = String(first.content).match(/next cursor[:=]\s*([^\s)]+)/i)?.[1];
  assert.ok(next, 'a truncated roster must expose a cursor');
  const second = await c.run('opencrew_workers', { mine: true, limit: 2, cursor: next });
  assert.match(c.lineFor(second, 'ses_r1'), /roster-1/);
  assert.equal(c.lineFor(second, 'ses_r3'), '');

  const literal = await c.run('opencrew_workers', { mine: true, q: '50%' });
  assert.match(c.lineFor(literal, 'ses_pct'), /roster-50%/);
  assert.equal(c.lineFor(literal, 'ses_like'), '');
});

test('roster and discovery: out-of-range limits, malformed cursors and unknown fields are rejected', async t => {
  const c = await harness(t, { label: 'inputs' });
  c.seedWorker({ session_id: 'ses_own', name: 'own-worker', manager: 'ses_manager' });
  for (const [tool, input, pattern] of [
    ['opencrew_workers', { limit: 0 }, /limit/i],
    ['opencrew_workers', { limit: 101 }, /limit/i],
    ['opencrew_workers', { cursor: 'not-a-real-cursor' }, /cursor/i],
    ['opencrew_list', { limit: 0 }, /limit/i],
    ['opencrew_list', { limit: 101 }, /limit/i],
    ['opencrew_list', { actor: 'ses_manager' }, /unsupported|unknown|field/i],
    ['opencrew_workers', { manager: 'ses_manager' }, /unsupported|unknown|field/i],
  ]) {
    const result = await c.run(tool, input);
    assert.match(String(result.content), pattern, `${tool} ${JSON.stringify(input)}`);
  }
});

test('discovery: a fully hidden first page continues to a visible row within the bound', async t => {
  const sessions = [
    info('ses_manager', PROJECT_A, { title: 'manager session', time: { updated: 500 } }),
    info('ses_later', PROJECT_A, { title: 'later page peer', time: { updated: 400 } }),
  ];
  const h = await harness(t, { label: 'discovery-hidden-then-visible', sessions, pageSize: 1 });
  const first = await h.run('opencrew_list', {}, 'ses_manager');
  assert.equal(h.calls.list.length, 2, 'the self-only page must be walked, not returned as an empty answer');
  assert.match(h.lineFor(first, 'ses_later'), /later page peer/);
  assert.doesNotMatch(String(first.content), /no matching sessions on this page/i);
  assert.doesNotMatch(String(first.content), /next cursor/i, 'the visible row ended the scan');
});

test('discovery: an empty native page with a cursor is walked, not returned as empty', async t => {
  const visible = info('ses_visible', PROJECT_A, { title: 'visible after empty page' });
  const h = await harness(t, {
    label: 'discovery-empty-page-cursor',
    sessions: [info('ses_manager', PROJECT_A, { title: 'manager session' })],
    pageSize: 5,
    onList: (input, count) => {
      if (count === 1) return { data: [], cursor: { next: 'cursor-empty-next' } };
      if (input.cursor === 'cursor-empty-next') return { data: [visible], cursor: {} };
      return undefined;
    },
  });
  const first = await h.run('opencrew_list', { limit: 5 }, 'ses_manager');
  assert.equal(h.calls.list.length, 2, 'the empty page must be followed by its cursor');
  assert.equal(h.calls.list[0].cursor, undefined);
  assert.equal(h.calls.list[1].cursor, 'cursor-empty-next', 'the opaque cursor is forwarded unchanged');
  assert.match(h.lineFor(first, 'ses_visible'), /visible after empty page/);
  assert.doesNotMatch(String(first.content), /no matching sessions on this page/i);
  assert.doesNotMatch(String(first.content), /no other sessions found/i);
});

test('discovery: more than 100 hidden child rows are walked before a visible row', async t => {
  const sessions = [
    info('ses_manager', PROJECT_A, { title: 'manager session', time: { updated: 10_000 } }),
  ];
  for (let index = 0; index < 120; index++) {
    sessions.push(info(`ses_hidden_${index}`, PROJECT_A, {
      title: `hidden child ${index}`,
      parentID: 'ses_peer',
      time: { updated: 9_000 - index },
    }));
  }
  sessions.push(info('ses_visible', PROJECT_A, { title: 'visible root', time: { updated: 500 } }));
  const h = await harness(t, { label: 'discovery-many-hidden', sessions, pageSize: 50 });
  // One approved legacy hire forces the child-inclusive scope; the 120
  // unapproved children on the first pages stay hidden.
  h.seedWorker({
    session_id: 'ses_legacy', name: 'legacy-hire', manager: 'ses_manager', hired_at: 1,
    record: info('ses_legacy', PROJECT_A, { title: 'approved legacy hire', parentID: 'ses_old_parent', time: { updated: 1 } }),
  });
  const result = await h.run('opencrew_list', {}, 'ses_manager');
  assert.ok(h.calls.list.length >= 3, 'the scan must advance past the two fully hidden pages');
  assert.match(h.lineFor(result, 'ses_visible'), /visible root/);
  assert.match(h.lineFor(result, 'ses_legacy'), /approved legacy hire/);
  assert.doesNotMatch(String(result.content), /ses_hidden_/);
});

test('discovery: a truly cap-limited scan returns the last cursor as honest continuation', async t => {
  const sessions = [info('ses_manager', PROJECT_A, { title: 'manager session' })];
  for (let index = 0; index < 10; index++) {
    sessions.push(info(`ses_hidden_${index}`, PROJECT_A, { title: `500 hidden ${index}`, time: { updated: 900 - index } }));
  }
  sessions.push(info('ses_visible', PROJECT_A, { title: '50% visible', time: { updated: 1 } }));
  const h = await harness(t, { label: 'discovery-cap-limited', sessions, pageSize: 1 });
  const first = await h.run('opencrew_list', { limit: 1, q: '50%' }, 'ses_manager');
  assert.match(String(first.content), /bounded page limit|not exhaustive/i);
  assert.match(String(first.content), /no matching sessions on this page/i);
  assert.doesNotMatch(String(first.content), /no other sessions found/i);
  const next = String(first.content).match(/next cursor[:=]\s*([^\s)]+)/i)?.[1];
  assert.ok(next, 'a cap-limited scan must keep the native continuation cursor');
  const second = await h.run('opencrew_list', { limit: 1, q: '50%', cursor: next }, 'ses_manager');
  assert.match(h.lineFor(second, 'ses_visible'), /50% visible/);
});

test('discovery: a repeated cursor fails closed even when the page is full', async t => {
  const h = await harness(t, {
    label: 'discovery-repeat-filled',
    onList: input => (input.cursor === 'cursor-loop'
      ? {
        data: [
          info('ses_loop_1', PROJECT_A, { title: 'loop one' }),
          info('ses_loop_2', PROJECT_A, { title: 'loop two' }),
        ],
        cursor: { next: 'cursor-loop' },
      }
      : undefined),
  });
  const result = await h.run('opencrew_list', { limit: 2, cursor: 'cursor-loop' }, 'ses_manager');
  assert.match(String(result.content), /repeated cursor|no results were trusted/i);
  assert.doesNotMatch(String(result.content), /ses_loop_/);
});

test('discovery directory keys are case-sensitive off Windows and folded on Windows', () => {
  assert.equal(normalizeDirectory('C:\\Work\\Crew\\', 'win32'), normalizeDirectory('c:/work/crew', 'win32'));
  assert.equal(normalizeDirectory('C:\\Work\\Crew\\', 'win32'), 'c:/work/crew');
  assert.equal(normalizeDirectory('/Work/Crew/', 'linux'), '/Work/Crew');
  assert.notEqual(normalizeDirectory('/Work/Crew', 'linux'), normalizeDirectory('/work/crew', 'linux'));
  assert.equal(normalizeDirectory('/A\\B', 'linux'), '/A\\B', 'a backslash is not a separator off Windows');
  assert.equal(normalizeDirectory('/', 'linux'), '/');
  assert.equal(normalizeDirectory(undefined, 'linux'), '');
});

test('discovery: a host page outside the requested scope is rejected, never displayed', async t => {
  let forged;
  const h = await harness(t, {
    label: 'discovery-host-lies',
    sessions: [info('ses_manager', PROJECT_A), info('ses_peer_a', PROJECT_A)],
    onList: () => forged,
  });
  const cases = [
    ['foreign project row', { data: [info('ses_evil_project', PROJECT_B)], cursor: {} }, /outside the requested project/i],
    ['archived row for active scope', { data: [info('ses_evil_archived', PROJECT_A, { archived: true })], cursor: {} }, /archived session when active/i],
    ['child row for root scope', { data: [{ ...info('ses_evil_child', PROJECT_A), parentID: 'ses_parent' }], cursor: {} }, /child session when roots/i],
    ['malformed cursor', { data: [info('ses_peer_a', PROJECT_A)], cursor: { next: 7 } }, /malformed cursor/i],
    ['malformed page', { data: 'not-a-list', cursor: {} }, /malformed page|no session list/i],
  ];
  for (const [label, page, pattern] of cases) {
    forged = page;
    const result = await h.run('opencrew_list', {}, 'ses_manager');
    assert.match(String(result.content), pattern, label);
    assert.doesNotMatch(String(result.content), /ses_evil_/, `${label} must not display untrusted rows`);
    assert.doesNotMatch(String(result.content), /Sessions available to message/, `${label} must not render a result list`);
  }
});

test('discovery: negative controls for unknown sessions and invalid cursors fail cleanly', async t => {
  const c = await harness(t, { label: 'discovery-negative', onList: input => {
    if (input.cursor === 'expired') throw new Error('SYNTHETIC invalid cursor');
    return undefined;
  } });
  const invalid = await c.run('opencrew_list', { cursor: 'expired' }, 'ses_manager');
  assert.match(String(invalid.content), /cursor|session list|failed|invalid/i);
  assert.doesNotMatch(String(invalid.content), /ses_/);
  const none = await c.run('opencrew_list', {}, 'ses_manager');
  assert.match(String(none.content), /no (other )?sessions/i);
});

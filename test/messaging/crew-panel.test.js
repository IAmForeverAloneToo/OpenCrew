// Synthetic contract tests for the read-only OpenCrew panel.
//
// Everything runs against a controlled host stub, an isolated temporary
// mailbox database and a stub window SDK. No live OpenCode database, session,
// mailbox, project or config is read or changed.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readGuiDefinition } from '../gui-definition-fixture.mjs';
import {
  CREW_PANEL_ID, DEFINITION, makePanelHandlers, registerCrewPanel,
} from '../../src/messaging/crew-panel.js';
import { TMP_ROOT } from '../helpers.js';

const PANEL_DIR = resolve('synthetic-crew-panel-project');
const OTHER_DIR = resolve('synthetic-crew-panel-other');
const PANEL_PROJECT = 'project-crew';
const OTHER_PROJECT = 'project-other';
const MANAGER = 'ses_panelManager01';

let seq = 0;
const nextId = (prefix) => `${prefix}_${(seq += 1).toString().padStart(4, '0')}`;

function tempMailbox(t) {
  const base = TMP_ROOT;
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'sl-crew-panel-'));
  const db = new DatabaseSync(join(dir, 'mailbox.db'));
  db.exec(`
    CREATE TABLE workers (
      session_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      title TEXT,
      role TEXT,
      manager TEXT NOT NULL,
      hired_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      last_task_at INTEGER,
      fired_at INTEGER
    );
    CREATE INDEX idx_workers_manager ON workers(manager, status);
  `);
  t.after(() => {
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  });
  return db;
}

function addWorker(db, {
  id = nextId('ses'), name, manager = MANAGER, hiredAt = 1000, status = 'active',
  role = 'SECRET-ROLE-TEXT', title = 'SECRET-TITLE-TEXT',
} = {}) {
  db.prepare(
    `INSERT INTO workers (session_id, name, title, role, manager, hired_at, status)
     VALUES (?,?,?,?,?,?,?)`
  ).run(id, name, title, role, manager, hiredAt, status);
  return id;
}

function info(id, {
  directory = PANEL_DIR, projectID = PANEL_PROJECT, model, time,
} = {}) {
  return {
    id,
    title: id,
    agent: 'general',
    projectID,
    location: { directory },
    model: model === undefined ? { providerID: 'synthetic', id: 'sample', variant: 'high' } : model,
    time: time ?? { busy: 2, idle: 1 },
  };
}

function host(sessions) {
  const map = new Map(sessions.map(entry => [entry.id, entry]));
  const calls = [];
  return {
    calls,
    async getSessionInfo(id) {
      calls.push(id);
      const entry = map.get(id);
      if (entry instanceof Error) throw entry;
      return entry ? structuredClone(entry) : null;
    },
  };
}

const context = { location: { directory: PANEL_DIR, project: { id: PANEL_PROJECT } } };

function panel({ db, sessions = [], latestAssignment, location = context.location } = {}) {
  const h = host(sessions);
  const handlers = makePanelHandlers({ context: { location }, db, getSessionInfo: h.getSessionInfo, latestAssignment });
  return { state: handlers.crewState, calls: h.calls };
}

const rowKeys = ['sessionID', 'name', 'state', 'retired', 'model', 'assignment'];

// ---- registration and input strictness -------------------------------------

test('registration exposes the read methods and crewAct, and returns an idempotent disposer', async () => {
  let registered;
  let disposed = 0;
  const cleanup = await registerCrewPanel({
    context: { rpc: { register: async (definition, handlers) => { registered = { definition, handlers }; return { dispose: () => { disposed += 1; } }; } } },
    db: { prepare() { throw new Error('must not be used during registration'); } },
    getSessionInfo: async () => null,
  });
  assert.equal(registered.definition, DEFINITION);
  const methods = ['crewAct', 'crewNotes', 'crewOverview', 'crewRunPage', 'crewSettings', 'crewState', 'crewWorkPage'];
  assert.deepEqual(Object.keys(registered.handlers).sort(), methods);
  assert.deepEqual(Object.keys(DEFINITION.methods).sort(), methods);
  assert.equal(typeof cleanup, 'function');
  assert.equal(typeof cleanup.notify, 'function');
  cleanup();
  cleanup();
  assert.equal(disposed, 1);
  cleanup.notify('after-dispose'); // a late notify after disposal is a no-op
  assert.equal(typeof DEFINITION.methods.crewState.input, 'object');
  assert.deepEqual(Object.keys(DEFINITION.events), ['changed']);
  assert.deepEqual(Object.keys(DEFINITION.events.changed.schema.properties).sort(), ['at', 'reason']);
  const declared = Object.keys(DEFINITION.methods.crewState.input.properties).sort();
  assert.deepEqual(declared, ['all', 'cursor', 'limit', 'manager', 'q']);
  for (const forbidden of ['role', 'actor', 'operator', 'text', 'approve', 'stop', 'assign']) {
    assert.ok(!declared.includes(forbidden), `${forbidden} must not be an RPC input`);
  }
});

test('a host without plugin RPC fails loudly instead of pretending to register', async () => {
  await assert.rejects(
    registerCrewPanel({ context: {}, db: { prepare() {} }, getSessionInfo: async () => null }),
    /does not provide plugin RPC/
  );
  await assert.rejects(
    registerCrewPanel({ context: { rpc: { register: async () => ({}) } }, db: {}, getSessionInfo: async () => null }),
    /requires the mailbox database/
  );
  await assert.rejects(
    registerCrewPanel({ context: { rpc: { register: async () => ({}) } }, db: { prepare() {} } }),
    /requires getSessionInfo/
  );
});

test('input is re-validated strictly before any host or database read', async () => {
  const db = { prepare() { throw new Error('validation must precede database reads'); } };
  const h = host([]);
  const crewState = makePanelHandlers({
    context, db,
    getSessionInfo: async () => { throw new Error('validation must precede session reads'); },
  }).crewState;

  const bad = [
    undefined, null, [], 'x', {},
    { manager: 'ses_' },
    { manager: 'xses_panelManager01' },
    { manager: ` ${MANAGER}` },
    { manager: `${MANAGER}\n` },
    { manager: 5 },
    { manager: MANAGER, evil: 1 },
    { manager: MANAGER, q: 5 },
    { manager: MANAGER, q: 'a'.repeat(201) },
    { manager: MANAGER, limit: 0 },
    { manager: MANAGER, limit: 101 },
    { manager: MANAGER, limit: 1.5 },
    { manager: MANAGER, limit: '5' },
    { manager: MANAGER, cursor: '' },
    { manager: MANAGER, cursor: 'x'.repeat(401) },
    { manager: MANAGER, all: 'yes' },
  ];
  for (const input of bad) {
    const result = await crewState(input);
    assert.equal(result.status, 'error', JSON.stringify(input));
    assert.equal(result.code, 'INVALID_INPUT', JSON.stringify(input));
  }
  assert.deepEqual(h.calls, []);
});

// ---- location scope ---------------------------------------------------------

test('only a manager session at this plugin location and project is displayed', async () => {
  const db = { prepare() { throw new Error('out-of-location reads must not reach the database'); } };
  const sessions = [
    info(MANAGER),
    info('ses_otherDirectory1', { directory: OTHER_DIR }),
    info('ses_otherProject001', { projectID: OTHER_PROJECT }),
  ];
  const h = host(sessions);
  const crewState = makePanelHandlers({ context, db, getSessionInfo: h.getSessionInfo }).crewState;
  const unavailable = { status: 'unavailable', reason: 'that session is not visible from this panel location' };

  for (const manager of ['ses_otherDirectory1', 'ses_otherProject001', 'ses_absentManager001']) {
    assert.deepEqual(await crewState({ manager }), unavailable, manager);
  }
  assert.ok(h.calls.includes('ses_absentManager001'));
});

test('positive control: a manager at this location reads its own empty roster', async (t) => {
  const db = tempMailbox(t);
  const { state } = panel({ db, sessions: [info(MANAGER)] });
  assert.deepEqual(await state({ manager: MANAGER }), {
    status: 'ok', scope: 'own+same-project', workers: [], nextCursor: null, notes: [],
  });
  if (process.platform === 'win32') {
    const upper = panel({ db, sessions: [info(MANAGER, { directory: PANEL_DIR.toUpperCase() })] });
    assert.equal((await upper.state({ manager: MANAGER })).status, 'ok', 'Windows paths compare case-insensitively');
  }
});

test('the plugin project id is checked when the host reports it', async (t) => {
  const db = tempMailbox(t);
  const h = host([{ id: MANAGER, projectID: OTHER_PROJECT, location: { directory: PANEL_DIR } }]);
  const state = makePanelHandlers({ context, db, getSessionInfo: h.getSessionInfo }).crewState;
  assert.equal((await state({ manager: MANAGER })).status, 'unavailable');
});

// ---- roster scope and field allowlist --------------------------------------

test('only own workers in this project are returned, with no role or title text', async (t) => {
  const db = tempMailbox(t);
  const own = addWorker(db, { name: 'alpha', hiredAt: 500, role: 'SECRET-ROLE-OWN', title: 'SECRET-TITLE-OWN' });
  const retired = addWorker(db, { name: 'beta', hiredAt: 400, status: 'fired', role: 'SECRET-ROLE-RETIRED' });
  const unknownState = addWorker(db, { name: 'theta', hiredAt: 350, role: 'SECRET-ROLE-THETA' });
  const gone = addWorker(db, { name: 'epsilon', hiredAt: 200, role: 'SECRET-ROLE-GONE' });
  const sameProjectOtherDirectory = addWorker(db, { name: 'eta', hiredAt: 175, role: 'SECRET-ROLE-ETA' });
  const missingProject = addWorker(db, { name: 'zeta', hiredAt: 150, role: 'SECRET-ROLE-ZETA' });
  const wrongDirectoryUnknownProject = addWorker(db, { name: 'iota', hiredAt: 125, role: 'SECRET-ROLE-IOTA' });
  const otherManager = addWorker(db, { name: 'gamma', hiredAt: 600, manager: 'ses_otherManager0001', role: 'SECRET-ROLE-OTHER' });
  const farProject = addWorker(db, { name: 'delta', hiredAt: 300, role: 'SECRET-ROLE-FAR' });

  const sessions = [
    info(MANAGER),
    info(own),
    info(retired),
    info(unknownState, { time: { busy: 'not-a-time' } }),
    // gone deliberately unreadable
    info(sameProjectOtherDirectory, { directory: OTHER_DIR, projectID: PANEL_PROJECT }),
    info(missingProject, { projectID: '' }),
    info(wrongDirectoryUnknownProject, { directory: OTHER_DIR, projectID: '' }),
    info(otherManager, { directory: PANEL_DIR }),
    info(farProject, { projectID: OTHER_PROJECT }),
  ];
  const { state } = panel({ db, sessions });

  const active = await state({ manager: MANAGER });
  assert.equal(active.status, 'ok');
  assert.deepEqual(active.workers.map(row => row.sessionID), [own, unknownState, sameProjectOtherDirectory, missingProject]);
  assert.deepEqual(active.workers.map(row => row.state), ['running', 'unknown', 'running', 'running']);
  assert.deepEqual(active.workers.map(row => row.retired), [false, false, false, false]);
  for (const row of active.workers) assert.deepEqual(Object.keys(row), rowKeys);
  assert.ok(active.notes.some(note => /2 worker\(s\) could not be verified at this location/.test(note)));
  const serialized = JSON.stringify(active);
  for (const secret of ['SECRET-ROLE', 'SECRET-TITLE', 'role', 'title']) {
    assert.ok(!serialized.includes(secret), `${secret} must not leave the server`);
  }
  assert.ok(serialized.includes('alpha'), 'positive control: the name is shown');
  assert.ok(serialized.includes('eta'), 'a verified same-project row stays visible from another directory');
  assert.ok(serialized.includes('zeta'), 'an unverified project at this exact directory is kept');
  assert.ok(!serialized.includes('iota'), 'an unverified project elsewhere is omitted');

  const all = await state({ manager: MANAGER, all: true });
  assert.deepEqual(all.workers.map(row => row.sessionID), [own, retired, unknownState, sameProjectOtherDirectory, missingProject]);
  assert.deepEqual(all.workers.map(row => row.retired), [false, true, false, false, false]);
});

test('search matches name and session id only, never role or title', async (t) => {
  const db = tempMailbox(t);
  const alpha = addWorker(db, { name: 'Alpha-One', hiredAt: 400, role: 'needle-role', title: 'needle-title' });
  const beta = addWorker(db, { name: 'Beta-Two', hiredAt: 300, role: 'other-role', title: 'other-title' });
  const { state, calls } = panel({ db, sessions: [info(MANAGER), info(alpha), info(beta)] });

  assert.deepEqual((await state({ manager: MANAGER, q: 'ALPHA' })).workers.map(row => row.sessionID), [alpha]);
  assert.ok(!calls.includes(beta), 'a nonmatching name must not be read');
  assert.deepEqual((await state({ manager: MANAGER, q: alpha.slice(-6) })).workers.map(row => row.sessionID), [alpha]);
  calls.length = 0;
  assert.deepEqual((await state({ manager: MANAGER, q: 'needle' })).workers, []);
  assert.deepEqual([...new Set(calls)], [MANAGER], 'a role or title match must not trigger a worker read');
  assert.deepEqual((await state({ manager: MANAGER, q: 'beta' })).workers.map(row => row.sessionID), [beta]);
});

test('an unmatched search among 600 own workers reads only the manager', async (t) => {
  const db = tempMailbox(t);
  const sessions = [info(MANAGER)];
  for (let index = 0; index < 600; index += 1) {
    const id = addWorker(db, { name: `worker-${index}`, hiredAt: 10_000 - index });
    sessions.push(info(id));
  }
  const { state, calls } = panel({ db, sessions });
  const first = await state({ manager: MANAGER, q: 'no-such-worker' });
  assert.equal(first.status, 'ok');
  assert.deepEqual(first.workers, []);
  assert.equal(typeof first.nextCursor, 'string', 'the bounded scan must offer an honest continuation');
  assert.ok(first.notes.some(note => /500 ledger rows|more may match/i.test(note)));
  assert.deepEqual([...new Set(calls)], [MANAGER], 'no worker session may be read for a nonmatching search');
  assert.equal(calls.length, 2, 'one locality check plus one roster check, no worker reads');

  const second = await state({ manager: MANAGER, q: 'no-such-worker', cursor: first.nextCursor });
  assert.equal(second.status, 'ok');
  assert.deepEqual(second.workers, []);
  assert.equal(second.nextCursor, null);
  assert.deepEqual([...new Set(calls)], [MANAGER]);
  assert.equal(calls.length, 4);
});

// ---- state, model and assignment projection --------------------------------

test('search never reads a worker role or title field', async (t) => {
  const db = tempMailbox(t);
  const id = addWorker(db, { name: 'alpha', hiredAt: 100, role: 'ROLE-ONLY-NEEDLE', title: 'TITLE-ONLY-NEEDLE' });
  const guarded = {
    prepare(sql) {
      const statement = db.prepare(sql);
      if (!/\bFROM\s+workers\b/i.test(sql)) return statement;
      const trap = (row) => {
        if (!row) return row;
        const copy = { ...row };
        for (const key of ['role', 'title']) {
          Object.defineProperty(copy, key, {
            enumerable: true,
            get() { throw new Error(`worker ${key} must not be read`); },
          });
        }
        return copy;
      };
      return {
        get: (...args) => trap(statement.get(...args)),
        all: (...args) => statement.all(...args).map(trap),
      };
    },
    exec() { throw new Error('the panel must never exec'); },
  };
  const h = host([info(MANAGER), info(id)]);
  const state = makePanelHandlers({ context, db: guarded, getSessionInfo: h.getSessionInfo }).crewState;

  const byName = await state({ manager: MANAGER, q: 'alpha' });
  assert.equal(byName.status, 'ok');
  assert.deepEqual(byName.workers.map(row => row.sessionID), [id]);
  h.calls.length = 0;
  const byRole = await state({ manager: MANAGER, q: 'needle' });
  assert.equal(byRole.status, 'ok');
  assert.deepEqual(byRole.workers, [], 'role and title text are not searchable');
  assert.ok(!h.calls.includes(id), 'a role-only match must not trigger a session read');
});

test('states and model pinning are projected without extra native fields', async (t) => {
  const db = tempMailbox(t);
  const running = addWorker(db, { name: 'running', hiredAt: 500 });
  const idle = addWorker(db, { name: 'idle', hiredAt: 400 });
  const unknown = addWorker(db, { name: 'unknown', hiredAt: 300 });
  const archived = addWorker(db, { name: 'archived', hiredAt: 200 });
  const sessions = [
    info(MANAGER),
    info(running, { model: { providerID: 'prov', id: 'model-high', variant: 'high', secret: 'MODEL-SECRET' } }),
    info(idle, { model: null, time: { busy: 1, idle: 2 } }),
    info(unknown, { model: { providerID: 7, id: 'model-x', variant: 3 }, time: { busy: 'not-a-time' } }),
    info(archived, { model: { providerID: 'prov', id: 'model-default' }, time: { archived: Date.now(), busy: 1, idle: 2 } }),
  ];
  const { state } = panel({ db, sessions });
  const result = await state({ manager: MANAGER });
  assert.equal(result.status, 'ok');
  const byName = new Map(result.workers.map(row => [row.name, row]));
  assert.equal(byName.get('running').state, 'running');
  assert.deepEqual(byName.get('running').model, { pinned: true, providerID: 'prov', id: 'model-high', effort: 'high', source: 'session' });
  assert.equal(byName.get('idle').state, 'idle');
  assert.deepEqual(byName.get('idle').model, { pinned: false, providerID: null, id: null, effort: null, source: 'unknown' });
  assert.equal(byName.get('unknown').state, 'unknown');
  assert.deepEqual(byName.get('unknown').model, { pinned: true, providerID: null, id: null, effort: null, source: 'unknown' });
  assert.equal(byName.get('archived').state, 'archived');
  assert.deepEqual(byName.get('archived').model, { pinned: true, providerID: 'prov', id: 'model-default', effort: 'default', source: 'session' });
  assert.ok(!JSON.stringify(result).includes('MODEL-SECRET'));
  for (const row of result.workers) assert.deepEqual(Object.keys(row.model), ['pinned', 'providerID', 'id', 'effort', 'source']);
});

test('assignment identity, state, work, admission and update only: text and attempt data are never read', async (t) => {
  const db = tempMailbox(t);
  const tracked = addWorker(db, { name: 'tracked', hiredAt: 900 });
  const legacy = addWorker(db, { name: 'legacy', hiredAt: 800 });
  const unreadable = addWorker(db, { name: 'broken', hiredAt: 700 });
  const absent = addWorker(db, { name: 'absent', hiredAt: 600 });
  const sessions = [info(MANAGER), info(tracked), info(legacy), info(unreadable), info(absent)];

  // Exact shape returned by assignments.latestAssignment.
  const flatRecord = {
    assignmentId: 'asg_0001',
    assignmentStatus: 'submitted',
    workState: 'submitted',
    admissionState: 'admitted',
    updatedAt: 1_700_000_000_000,
  };
  for (const key of ['attemptId', 'revision', 'text']) {
    Object.defineProperty(flatRecord, key, {
      enumerable: true,
      get() { throw new Error(`${key} must never be read`); },
    });
  }
  const nestedRecord = {
    assignment: { id: 'asg_0002', status: 'blocked', updated_at: 1_700_000_000_100 },
  };
  Object.defineProperty(nestedRecord.assignment, 'text', {
    enumerable: true,
    get() { throw new Error('nested assignment text must never be read'); },
  });

  const seen = [];
  const { state } = panel({
    db, sessions,
    latestAssignment: async (sessionID) => {
      seen.push(sessionID);
      if (sessionID === tracked) return flatRecord;
      if (sessionID === legacy) return nestedRecord;
      if (sessionID === unreadable) throw new Error('SYNTHETIC assignment read failure');
      return null;
    },
  });
  const result = await state({ manager: MANAGER });
  assert.equal(result.status, 'ok');
  const byName = new Map(result.workers.map(row => [row.name, row]));
  assert.deepEqual(byName.get('tracked').assignment, {
    id: 'asg_0001', state: 'submitted', workState: 'submitted', admissionState: 'admitted', updated: 1_700_000_000_000,
  });
  assert.deepEqual(byName.get('legacy').assignment, {
    id: 'asg_0002', state: 'blocked', workState: null, admissionState: null, updated: 1_700_000_000_100,
  });
  assert.deepEqual(byName.get('broken').assignment, {
    id: null, state: 'unknown', workState: null, admissionState: null, updated: null, unavailable: true,
  });
  assert.equal(byName.get('absent').assignment, null);
  assert.deepEqual(seen, [tracked, legacy, unreadable, absent]);
  assert.ok(result.notes.some(note => /1 worker\(s\) have no readable assignment/.test(note)));
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes('SYNTHETIC assignment read failure'), 'the host error text is not echoed');
  assert.ok(!serialized.includes('SECRET'), 'no assignment or attempt text leaves the server');
  assert.ok(!serialized.includes('att_'), 'attempt ids are not exposed');
});

test('a missing assignment dependency is reported, not guessed', async (t) => {
  const db = tempMailbox(t);
  const worker = addWorker(db, { name: 'only', hiredAt: 100 });
  const { state } = panel({ db, sessions: [info(MANAGER), info(worker)] });
  const result = await state({ manager: MANAGER });
  assert.equal(result.status, 'ok');
  assert.equal(result.workers[0].assignment, null);
  assert.ok(result.notes.some(note => /not wired in this build/.test(note)));
});

// ---- pagination -------------------------------------------------------------

test('paging is stable, complete and cursor-driven', async (t) => {
  const db = tempMailbox(t);
  const ids = [];
  for (let index = 0; index < 5; index += 1) {
    ids.push(addWorker(db, { name: `worker-${index}`, hiredAt: 500 - index * 10 }));
  }
  const sessions = [info(MANAGER), ...ids.map(id => info(id))];
  const { state } = panel({ db, sessions });

  const first = await state({ manager: MANAGER, limit: 2 });
  assert.deepEqual(first.workers.map(row => row.sessionID), ids.slice(0, 2));
  assert.equal(typeof first.nextCursor, 'string');

  const second = await state({ manager: MANAGER, limit: 2, cursor: first.nextCursor });
  assert.deepEqual(second.workers.map(row => row.sessionID), ids.slice(2, 4));
  assert.equal(typeof second.nextCursor, 'string');

  const third = await state({ manager: MANAGER, limit: 2, cursor: second.nextCursor });
  assert.deepEqual(third.workers.map(row => row.sessionID), ids.slice(4));
  assert.equal(third.nextCursor, null);

  const all = [...first.workers, ...second.workers, ...third.workers].map(row => row.sessionID);
  assert.deepEqual(all, ids, 'no gaps or duplicates across pages');
});

test('an exhausted scan continues from the last scanned page, never a stale cursor', async (t) => {
  const db = tempMailbox(t);
  const ids = [];
  const sessions = [info(MANAGER)];
  const total = 520;
  for (let index = 0; index < total; index += 1) {
    const id = addWorker(db, {
      name: index === total - 1 ? 'needle-last' : `worker-${index}`,
      hiredAt: 10_000 - index,
    });
    ids.push(id);
    sessions.push(info(id));
  }
  const { state } = panel({ db, sessions });

  // The only match sits after the five-page scan window.
  const first = await state({ manager: MANAGER, q: 'needle-last' });
  assert.equal(first.status, 'ok');
  assert.deepEqual(first.workers, []);
  assert.equal(typeof first.nextCursor, 'string', 'the scan must offer a continuation, not a stale page cursor');

  const second = await state({ manager: MANAGER, q: 'needle-last', cursor: first.nextCursor });
  assert.deepEqual(second.workers.map(row => row.sessionID), [ids.at(-1)]);
  assert.equal(second.nextCursor, null);
});

test('a malformed cursor is an input error, and unexpected failures are not echoed', async (t) => {
  const db = tempMailbox(t);
  const { state } = panel({ db, sessions: [info(MANAGER)] });
  const bad = await state({ manager: MANAGER, cursor: 'not-a-roster-cursor' });
  assert.equal(bad.status, 'error');
  assert.equal(bad.code, 'INVALID_INPUT');
  assert.match(bad.reason, /invalid cursor/);

  const secretDb = {
    prepare() { throw new Error('SQLITE_ERROR near SECRET_TABLE_AND_PATH'); },
    exec() { throw new Error('no writes'); },
  };
  const failing = makePanelHandlers({
    context, db: secretDb, getSessionInfo: host([info(MANAGER)]).getSessionInfo,
  }).crewState;
  const result = await failing({ manager: MANAGER });
  assert.deepEqual(result, {
    status: 'error', code: 'UNAVAILABLE', reason: 'the worker roster could not be read from this location',
  });
  assert.ok(!JSON.stringify(result).includes('SECRET_TABLE_AND_PATH'));
});

// ---- read-only proof --------------------------------------------------------

test('the panel issues only SELECT reads and needs no write capability', async (t) => {
  const db = tempMailbox(t);
  const worker = addWorker(db, { name: 'alpha', hiredAt: 100 });
  const statements = [];
  const guarded = new Proxy({}, {
    get(_target, key) {
      if (key === 'prepare') {
        return (sql) => { statements.push(sql); return db.prepare(sql); };
      }
      if (key === 'exec') return () => { throw new Error('the panel must never exec'); };
      const value = db[key];
      return typeof value === 'function' ? value.bind(db) : value;
    },
  });
  const h = host([info(MANAGER), info(worker)]);
  // A context with only the location: no tools, sessions or other write API.
  const state = makePanelHandlers({ context: { location: context.location }, db: guarded, getSessionInfo: h.getSessionInfo })
    .crewState;
  const result = await state({ manager: MANAGER });
  assert.equal(result.status, 'ok');
  assert.equal(result.workers.length, 1);
  assert.ok(statements.length > 0);
  for (const sql of statements) {
    assert.match(sql, /^\s*SELECT\b/i, sql);
    assert.match(sql, /\bFROM\s+workers\b/i, sql);
    assert.doesNotMatch(sql, /\b(?:INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|PRAGMA|REPLACE)\b/i, sql);
  }
});

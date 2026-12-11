// Independent phase-11 behavioral contracts for the organization queue.
//
// Owner lane: test/messaging/organization-queue.test.js only. The API and
// authority rules are frozen in .slim/deepwork/crew-organization.md
// (checkpoint 11, "Frozen Phase 11 core"). These tests were written against
// that frozen contract in a parallel lane to the core implementation in
// src/messaging/organization/queue.js. Differences between an implementation
// and these contracts are reported, never repaired here.
//
// Interpretations of underspecified corners are marked INTERPRETATION in the
// test bodies so a reviewer can challenge them independently.
//
// No live OpenCode database, plugin, host, session or mailbox is read. All
// state lives in a unique temporary SQLite database under the approved
// Temp/opencode directory. The transport is the real production assignment
// adapter (src/messaging/assignments.js runAdapter) and the real run-mode
// pause policy (src/messaging/run-mode.js) over that same shared database,
// with each queue instance on its own connection so claim contention is real
// SQLite cross-connection contention. Only the host session-info projection,
// the goal-authority seam (authorizeGoal, implementing the frozen
// owner/delegate rules), inspectIdle and verifyManagerInfo are synthetic, and
// they are strict: they never answer a check with success unless the recorded
// synthetic world actually satisfies it. The adapter handed to the queue is a
// thin observability wrapper delegating 1:1 to the frozen real adapter; it
// never fabricates transport behavior. The native fixture tables (workers,
// mail) mirror the exact production DDL.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createAssignmentTools } from '../../src/messaging/assignments.js';
import { makeRunMode } from '../../src/messaging/run-mode.js';
import { createOrganizationQueue } from '../../src/messaging/organization/queue.js';

const DIR_A = resolve('synthetic-org-queue-a');
const DIR_B = resolve('synthetic-org-queue-b');
const DIR_C = resolve('synthetic-org-queue-c');
const DIR_OTHER = resolve('synthetic-org-queue-other');
const DIR_CROSS = resolve('synthetic-org-queue-cross');
const SCOPE_A = Object.freeze({ projectID: 'project-a', directory: DIR_A });
const SCOPE_B = Object.freeze({ projectID: 'project-a', directory: DIR_B });
const SCOPE_C = Object.freeze({ projectID: 'project-a', directory: DIR_C });

const OWNER = 'ses_q_owner'; // root, native to project-a/DIR_A, owns ALICE/BOB/ERIN/ECHO
const DELEGATE = 'ses_q_delegate'; // worker of OWNER, granted delegate, owns CAROL
const MANAGER2 = 'ses_q_manager2'; // second manager, same location, owns FOREIGN
const OWNER_B = 'ses_q_owner_b'; // native to project-a/DIR_B, owns DAVE
const ALICE = 'ses_q_alice';
const BOB = 'ses_q_bob';
const ERIN = 'ses_q_erin';
const CAROL = 'ses_q_carol'; // owned by DELEGATE
const DAVE = 'ses_q_dave'; // owned by OWNER_B, native to DIR_B
const ECHO = 'ses_q_echo'; // owned by OWNER but native to project-a/DIR_B
const FOREIGN = 'ses_q_foreign'; // owned by MANAGER2
const RETIRED_W = 'ses_q_retired'; // owned by OWNER, retired in the ledger
const ARCHIVED = 'ses_q_archived'; // same project+location, archived native record
const MOVED = 'ses_q_moved'; // same project, different native directory
const CROSS = 'ses_q_cross'; // native to project-b
const PROOF_WORKERS = Array.from({length:9},(_,i)=>`ses_q_proof_${i}`);

const WORK_TEXT_A = 'SYNTHETIC queue work body A.\nByte-exact line. ';
const WORK_TEXT_B = 'SYNTHETIC queue work body B for the second goal.';

function prefixed(prefix) {
  return new RegExp(`^${prefix}_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`);
}
const JOB_ID = prefixed('job');
const ASG_ID = prefixed('asg');
const ATT_ID = prefixed('att');
const RESERVED_KEY = /^run_orgqueue_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function tempRoot() {
  const base = join(process.env.LOCALAPPDATA ?? process.env.TEMP, 'Temp', 'opencode');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'sl-org-queue-'));
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function info(id, directory, overrides = {}) {
  const now = Date.now();
  return {
    id,
    title: overrides.title ?? id,
    agent: overrides.agent ?? 'general',
    projectID: overrides.projectID ?? 'project-a',
    directory,
    location: { directory },
    time: {
      created: now - 60_000,
      updated: now - 1_000,
      idle: now - 1_000,
      ...(overrides.time ?? {}),
    },
  };
}

function defaultStates() {
  return new Map([
    [OWNER, info(OWNER, DIR_A, { title: 'queue owner', agent: 'build' })],
    [DELEGATE, info(DELEGATE, DIR_A, { title: 'worker: queue-delegate' })],
    [MANAGER2, info(MANAGER2, DIR_A, { title: 'second manager same location', agent: 'build' })],
    [OWNER_B, info(OWNER_B, DIR_B, { title: 'owner in directory B', agent: 'build' })],
    [ALICE, info(ALICE, DIR_A, { title: 'worker: alice' })],
    [BOB, info(BOB, DIR_A, { title: 'worker: bob' })],
    [ERIN, info(ERIN, DIR_A, { title: 'worker: erin' })],
    [CAROL, info(CAROL, DIR_A, { title: 'worker: carol' })],
    [DAVE, info(DAVE, DIR_B, { title: 'worker: dave' })],
    [ECHO, info(ECHO, DIR_B, { title: 'worker: echo' })],
    [FOREIGN, info(FOREIGN, DIR_A, { title: 'worker: foreign' })],
    [RETIRED_W, info(RETIRED_W, DIR_A, { title: 'worker: retired' })],
    [ARCHIVED, info(ARCHIVED, DIR_A, { title: 'archived actor', time: { archived: Date.now() } })],
    [MOVED, info(MOVED, DIR_OTHER, { title: 'moved actor' })],
    [CROSS, info(CROSS, DIR_CROSS, { title: 'cross-project actor', projectID: 'project-b' })],
  ]);
}

// Mutations on missing or foreign targets must be indistinguishably
// unavailable: either a thrown error or a null result, never a record.
async function expectRefusal(factory, label) {
  let result;
  let threw = null;
  try { result = await factory(); } catch (error) { threw = error; }
  if (threw === null && result !== null && result !== undefined) {
    assert.fail(`${label}: expected a refusal (thrown error or null), got ${JSON.stringify(result)}`);
  }
  return threw;
}

async function mustThrow(factory, label) {
  let result;
  let threw = null;
  try { result = await factory(); } catch (error) { threw = error; }
  if (threw === null) {
    assert.fail(`${label}: expected a thrown manager error, got ${JSON.stringify(result)}`);
  }
  return threw;
}

// Settle a call that may legitimately either return a record or throw.
async function settle(factory) {
  let result = null;
  let threw = null;
  try { result = await factory(); } catch (error) { threw = error; }
  return { result, threw };
}

function assertBasicJob(value, { jobID, goalID, state, slotHeld } = {}) {
  assert.ok(value && typeof value === 'object', `job record must be a plain object, got ${JSON.stringify(value)}`);
  for (const key of ['jobID', 'goalID', 'state', 'slotHeld']) {
    assert.ok(key in value, `job record must carry "${key}", got ${JSON.stringify(value)}`);
  }
  if (jobID !== undefined) assert.equal(value.jobID, jobID);
  if (goalID !== undefined) assert.equal(value.goalID, goalID);
  if (state !== undefined) assert.equal(value.state, state);
  if (slotHeld !== undefined) assert.equal(value.slotHeld, slotHeld);
}

async function listJobs(stack, actor, goalID, options = {}) {
  const raw = await stack.queue.list({ goal_id: goalID, ...options }, actor);
  if (raw === null || raw === undefined) return raw;
  const items = Array.isArray(raw) ? raw : raw.items;
  assert.ok(Array.isArray(items), 'list must expose an items array');
  return items;
}

async function findJob(stack, actor, goalID, jobID) {
  const items = await listJobs(stack, actor, goalID, { limit: 50 });
  return (items ?? []).find(item => item.jobID === jobID) ?? null;
}

function digestOf(connection) {
  const names = connection.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
  ).all().map(r => r.name);
  return names.map(name => {
    const quoted = `"${name.replace(/"/g, '""')}"`;
    const rows = connection.prepare(`SELECT * FROM ${quoted}`).all()
      .map(entry => JSON.stringify(Object.keys(entry).sort().map(key => [key, entry[key]])));
    rows.sort();
    return `${name}#${rows.length}#${rows.join(',')}`;
  }).join('|');
}

// Native tables owned by the real assignment transport and run mode; anything
// else the queue initializes counts as queue-owned for drift probes.
const NATIVE_TABLES = [
  'workers', 'mail', 'assignments', 'assignment_attempts', 'assignment_reports',
  'assignment_reviews', 'assignment_closures', 'assignment_outbox', 'crew_run_mode',
];

function harness(t, { maxSlots = 2, proofWorkers = false } = {}) {
  const root = tempRoot();
  const dbPath = join(root, 'organization-queue.db');

  const states = defaultStates();
  if(proofWorkers) for(const id of PROOF_WORKERS) states.set(id,info(id,DIR_A));
  const idleProbe = { calls: [], result: true };
  const admissionCtl = { mode: 'admitted', entered: false, hangSignal: null };
  const hooks = { info: null, submitMode: 'live', submitEntered: false, submitHangSignal: null };
  const gate = { target: 0, arrived: 0, resolve: null, promise: null };
  const goals = new Map(); // goalID -> { owner, delegates:Set }
  const stacks = [];
  const configs = [];
  let allowCalls = 0;
  let submitDepth = 0;
  let callSeq = 0;

  const call = sessionID => ({
    sessionID, agent: 'build', id: `call_${++callSeq}`, messageID: `msg_${++callSeq}`,
  });

  // --- setup connection: native schema + run mode, then closed ---
  const setup = new DatabaseSync(dbPath);
  setup.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE mail (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      from_session TEXT NOT NULL,
      from_agent TEXT,
      from_title TEXT,
      from_dir TEXT,
      to_session TEXT NOT NULL,
      to_title TEXT,
      text TEXT NOT NULL,
      reply_to TEXT,
      kind TEXT NOT NULL DEFAULT 'send',
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      lease_until INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      delivered_at INTEGER
    );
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
  `);
  const seedWorker = ({ sessionID, name, manager = OWNER, status = 'active' }) => {
    setup.prepare(
      `INSERT INTO workers (session_id, name, title, role, manager, hired_at, status)
       VALUES (?,?,?,?,?,?,?)`
    ).run(sessionID, name, `worker: ${name}`, 'synthetic role', manager, Date.now() - 1000, status);
  };
  seedWorker({ sessionID: ALICE, name: 'alice' });
  seedWorker({ sessionID: BOB, name: 'bob' });
  seedWorker({ sessionID: ERIN, name: 'erin' });
  seedWorker({ sessionID: ECHO, name: 'echo' });
  seedWorker({ sessionID: DELEGATE, name: 'queue-delegate' });
  seedWorker({ sessionID: CAROL, name: 'carol', manager: DELEGATE });
  seedWorker({ sessionID: DAVE, name: 'dave', manager: OWNER_B });
  seedWorker({ sessionID: FOREIGN, name: 'foreign', manager: MANAGER2 });
  seedWorker({ sessionID: RETIRED_W, name: 'retired', status: 'retired' });
  if(proofWorkers) for(const id of PROOF_WORKERS) seedWorker({sessionID:id,name:id});
  makeRunMode(setup, { initialize: true }).set('active');
  setup.close();

  // Probe connection for cross-connection ledger writes, counts and digests.
  const probe = new DatabaseSync(dbPath);
  const probeMode = makeRunMode(probe);

  // --- goal-authority seam (frozen owner/delegate rules only) ---
  const addGoal = (owner, delegates = []) => {
    const goalID = `goal_${randomUUID()}`;
    goals.set(goalID, { owner, delegates: new Set(delegates) });
    return goalID;
  };
  const revokeDelegate = (goalID, delegate) => {
    const goal = goals.get(goalID);
    if (goal) goal.delegates.delete(delegate);
  };
  const authorizeGoal = (goalID, actor) => {
    const goal = goals.get(goalID);
    if (!goal) return null;
    if (goal.owner === actor) return 'owner';
    if (goal.delegates.has(actor)) return 'delegate';
    return null;
  };

  // --- strict native-projection fixtures ---
  const makeVerifyManagerInfo = scope => (infoValue, actor) => {
    if (!infoValue || typeof infoValue !== 'object' || infoValue.id !== actor) return false;
    if (infoValue.parentID !== undefined) return false; // root sessions only
    if (infoValue.projectID !== scope.projectID) return false;
    if (infoValue.directory !== scope.directory) return false;
    if (infoValue.location?.directory !== scope.directory) return false;
    if ((infoValue.time?.archived ?? null) !== null) return false;
    return true;
  };

  const makeAllowSession = (scope, flags) => async sessionID => {
    allowCalls += 1;
    if (flags.syncNext) {
      flags.syncNext = false;
      gate.arrived += 1;
      if (gate.arrived >= gate.target) gate.resolve();
      // Both claimants must be past their actor checks before either may run
      // its compare-and-reserve. A timeout only degrades synchronization; it
      // never hides a queue that skipped the actor check (asserted below).
      await Promise.race([gate.promise, sleep(5000)]);
    }
    const record = states.get(sessionID);
    return !!record
      && record.id === sessionID
      && record.projectID === scope.projectID
      && record.directory === scope.directory
      && (record.time?.archived ?? null) === null;
  };

  const inspectIdle = (worker, createdAt) => {
    idleProbe.calls.push({ worker, createdAt });
    return idleProbe.result;
  };

  // --- per-connection stack: real assignment tools + queue on one connection ---
  function stack({ scope = SCOPE_A, slots = maxSlots, initialize = stacks.length === 0 } = {}) {
    const connection = new DatabaseSync(dbPath);
    const flags = { syncNext: false };
    let created = null;
    try {
      const runMode = makeRunMode(connection);
      created = createAssignmentTools({
        db: connection,
        runMode,
        getSessionInfo: async sessionID => {
          hooks.info?.(sessionID, { inSubmit: submitDepth > 0 });
          return states.get(sessionID) ?? null;
        },
        insertMail: row => {
          connection.prepare(
            `INSERT INTO mail
              (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title, text, reply_to, kind, status)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending')`
          ).run(row.id, row.created_at, row.from_session, row.from_agent ?? null, row.from_title ?? null,
            row.from_dir ?? null, row.to_session, row.to_title ?? null, row.text, row.reply_to ?? null, row.kind);
        },
        admitMail: async row => {
          admissionCtl.entered = true;
          if (admissionCtl.mode === 'hang') {
            admissionCtl.hangSignal?.();
            admissionCtl.hangSignal = null;
            return new Promise(() => {}); // process exits during admission
          }
          if (admissionCtl.mode === 'throw') throw new Error('SYNTHETIC admission crash');
          if (admissionCtl.mode === 'failed') {
            connection.prepare(`UPDATE mail SET status='failed', last_error=?, attempts=attempts+1 WHERE id=?`)
              .run('synthetic admission failure', row.id);
            return { ok: false, status: 'failed', error: 'synthetic admission failure' };
          }
          if (admissionCtl.mode === 'pending') {
            connection.prepare(`UPDATE mail SET attempts=attempts+1 WHERE id=?`).run(row.id);
            return { ok: true, status: 'pending' };
          }
          connection.prepare(`UPDATE mail SET status='delivered', delivered_at=?, attempts=attempts+1 WHERE id=?`)
            .run(Date.now(), row.id);
          return { ok: true, status: 'admitted' };
        },
      });
      const real = created.runAdapter;
      const assignmentAdapter = Object.freeze({
        checkWorkers: real.checkWorkers,
        lookup: real.lookup,
        submit: (...args) => {
          hooks.submitEntered = true;
          if (hooks.submitMode === 'hang') {
            hooks.submitMode = 'live';
            hooks.submitHangSignal?.();
            hooks.submitHangSignal = null;
            return new Promise(() => {}); // process exits before submit starts
          }
          submitDepth += 1;
          return real.submit(...args).then(
            value => { submitDepth -= 1; return value; },
            error => { submitDepth -= 1; throw error; }
          );
        },
      });
      const queue = createOrganizationQueue({
        db: connection,
        scope,
        authorizeGoal,
        allowSession: makeAllowSession(scope, flags),
        inspectIdle,
        verifyManagerInfo: makeVerifyManagerInfo(scope),
        assignmentAdapter,
        runMode,
        maxSlots: slots,
        initialize,
      });
      const toolMap = new Map(created.tools.map(tool => [tool.name, tool]));
      const entry = {
        connection, queue, runMode, toolMap, scope, flags, slots, initialize,
        report: (attemptID, state, text, sessionID) =>
          toolMap.get('session_link_report').execute(
            { attempt_id: attemptID, state, text }, call(sessionID)),
        close: (assignmentID, attemptID, actor) =>
          toolMap.get('session_link_assignment').execute(
            { assignment_id: assignmentID, attempt_id: attemptID, action: 'close' }, call(actor)),
      };
      stacks.push(entry);
      configs.push({ scope, slots });
      return entry;
    } catch (error) {
      try { connection.close(); } catch { /* nothing to keep */ }
      throw error;
    }
  }

  const restart = () => {
    for (const s of stacks.splice(0)) {
      try { s.connection.close(); } catch { /* already closed */ }
    }
    return configs.map(cfg => stack({ ...cfg, initialize: false }));
  };

  const h = {
    root, dbPath, states, stacks, probe,
    addGoal, revokeDelegate,
    setInfoHook: fn => { hooks.info = fn; },
    clearInfoHook: () => { hooks.info = null; },
    setAdmission: mode => { admissionCtl.mode = mode; },
    hangNextAdmission: () => {
      admissionCtl.mode = 'hang';
      return new Promise(resolve => { admissionCtl.hangSignal = resolve; });
    },
    hangNextSubmit: () => {
      hooks.submitMode = 'hang';
      return new Promise(resolve => { hooks.submitHangSignal = resolve; });
    },
    submitEntered: () => hooks.submitEntered,
    admissionEntered: () => admissionCtl.entered,
    setRunMode: mode => probeMode.set(mode),
    retireWorker: sessionID => {
      probe.prepare(`UPDATE workers SET status='retired' WHERE session_id=?`).run(sessionID);
    },
    activateWorker: sessionID => {
      probe.prepare(`UPDATE workers SET status='active' WHERE session_id=?`).run(sessionID);
    },
    moveActor: (sessionID, directory) => {
      const record = states.get(sessionID);
      states.set(sessionID, { ...record, directory, location: { directory } });
    },
    archiveActor: sessionID => {
      const record = states.get(sessionID);
      states.set(sessionID, { ...record, time: { ...record.time, archived: Date.now() } });
    },
    resetActor: sessionID => { states.set(sessionID, defaultStates().get(sessionID)); },
    idleProbe,
    allowCallCount: () => allowCalls,
    armGate: parties => {
      gate.target = parties;
      gate.arrived = 0;
      gate.promise = new Promise(resolve => { gate.resolve = resolve; });
      for (const s of stacks) s.flags.syncNext = true;
    },
    count: (table, where = '') => Number(probe.prepare(`SELECT COUNT(*) n FROM ${table} ${where}`).get().n),
    reservedAttempts: () => h.count('assignment_attempts',
      `WHERE idempotency_source='run' AND idempotency_key LIKE 'run_orgqueue_%'`),
    reservedAttemptRow: () => probe.prepare(
      `SELECT * FROM assignment_attempts WHERE idempotency_source='run' AND idempotency_key LIKE 'run_orgqueue_%'`
    ).get() ?? null,
    submittedReportRow: attemptID => probe.prepare(
      `SELECT id, created_at FROM assignment_reports WHERE attempt_id=? AND state='submitted' AND applied=1`
    ).get(attemptID) ?? null,
    queueTables: () => probe.prepare(
      `SELECT name FROM sqlite_master
       WHERE type='table' AND name NOT LIKE 'sqlite_%'
         AND name NOT IN (${NATIVE_TABLES.map(name => `'${name}'`).join(',')})
       ORDER BY name`
    ).all().map(r => r.name),
    digest: () => digestOf(probe),
    unchanged: async fn => {
      const before = digestOf(probe);
      const value = await fn();
      assert.equal(digestOf(probe), before, 'logical database content must be unchanged');
      return value;
    },
    stack, restart,
  };

  t.after(async () => {
    for (const s of stacks) {
      try { s.connection.close(); } catch { /* already closed */ }
    }
    try { probe.close(); } catch { /* already closed */ }
    for (let attempt = 0; attempt < 5; attempt++) {
      try { rmSync(root, { recursive: true, force: true }); break; }
      catch (error) { if (attempt === 4) throw error; await sleep(50); }
    }
  });
  return h;
}

// ---------------------------------------------------------------------------

test('queue exposes the frozen async method surface and validates maxSlots', async t => {
  const h = harness(t);
  const a = h.stack();
  for (const name of ['enqueue', 'list', 'claim', 'reconcile']) {
    assert.equal(typeof a.queue[name], 'function', `queue.${name} must be a function`);
  }
  // The queue must persist its own tables in the shared database.
  assert.ok(h.queueTables().length >= 1, 'initialization must persist queue tables in the given database');

  // maxSlots is a trusted integer 1-16; anything else must refuse at
  // construction or first use, never silently clamp.
  for (const bad of [0, -1, 17, 100, 2.5, '2', null]) {
    let threw = false;
    let s = null;
    try { s = h.stack({ slots: bad }); } catch { threw = true; }
    if (!threw) {
      const goal = h.addGoal(OWNER);
      try {
        await s.queue.enqueue({ goal_id: goal, text: 'x', idempotency_key: `slots-${bad}` }, OWNER);
      } catch { threw = true; }
    }
    assert.ok(threw, `maxSlots=${JSON.stringify(bad)} must be refused`);
  }
});

test('a first configuration with an out-of-range slot policy refuses at initialization', async t => {
  const h = harness(t);
  let threw = false;
  try { h.stack({ slots: 0 }); } catch { threw = true; }
  assert.ok(threw, 'initialize=true with maxSlots=0 must refuse before seeding any policy');
  assert.equal(h.queueTables().length, 0,
    'a refused first configuration must not leave a partially seeded queue schema');
});

test('enqueue persists a queued job; exact replay is a stable no-op; conflicts refuse', async t => {
  const h = harness(t);
  const a = h.stack();
  const goal = h.addGoal(OWNER);
  const goalOther = h.addGoal(MANAGER2);

  const job = await a.queue.enqueue(
    { goal_id: goal, text: WORK_TEXT_A, idempotency_key: 'enq-1' }, OWNER);
  assert.match(job.jobID, JOB_ID, 'job ID must be job_<lowercase uuid>');
  assertBasicJob(job, { goalID: goal, state: 'queued', slotHeld: false });
  assert.ok(!('text' in job), 'enqueue must not echo the work text');

  // Persisted, and visible in list.
  const items = await listJobs(a, OWNER, goal, { limit: 50 });
  assert.equal(items.length, 1);
  assertBasicJob(items[0], { jobID: job.jobID, goalID: goal, state: 'queued', slotHeld: false });

  // Exact replay: same record, no writes.
  const replay = await h.unchanged(() =>
    a.queue.enqueue({ goal_id: goal, text: WORK_TEXT_A, idempotency_key: 'enq-1' }, OWNER));
  assert.deepEqual(replay, job, 'exact replay returns the same job record');

  // Same key with a different payload conflicts and writes nothing.
  await h.unchanged(() => mustThrow(() =>
    a.queue.enqueue({ goal_id: goal, text: 'different body', idempotency_key: 'enq-1' }, OWNER),
    'same key with different text must conflict'));

  // The delegate of this goal may enqueue; a nonmember may not.
  const goalD = h.addGoal(OWNER, [DELEGATE]);
  const delegated = await a.queue.enqueue(
    { goal_id: goalD, text: WORK_TEXT_B, idempotency_key: 'enq-delegate' }, DELEGATE);
  assertBasicJob(delegated, { goalID: goalD, state: 'queued', slotHeld: false });
  await h.unchanged(() => expectRefusal(() =>
    a.queue.enqueue({ goal_id: goal, text: 'x', idempotency_key: 'enq-foreign' }, MANAGER2),
    'enqueue by a nonmember manager'));
  await h.unchanged(() => expectRefusal(() =>
    a.queue.enqueue({ goal_id: goalOther, text: 'x', idempotency_key: 'enq-other' }, OWNER),
    'enqueue on another manager\'s goal'));
});

test('enqueue rejects malformed input without writing', async t => {
  const h = harness(t);
  const a = h.stack();
  const goal = h.addGoal(OWNER);
  await a.queue.enqueue({ goal_id: goal, text: 'seed', idempotency_key: 'seed' }, OWNER);

  const cases = [
    ['missing goal_id', { text: 't', idempotency_key: 'm1' }],
    ['missing text', { goal_id: goal, idempotency_key: 'm2' }],
    ['missing idempotency_key', { goal_id: goal, text: 't' }],
    ['empty text', { goal_id: goal, text: '', idempotency_key: 'm3' }],
    ['non-string text', { goal_id: goal, text: 7, idempotency_key: 'm4' }],
    ['non-string key', { goal_id: goal, text: 't', idempotency_key: 42 }],
    ['malformed goal_id', { goal_id: 'not-a-goal-id', text: 't', idempotency_key: 'm5' }],
    ['text over the 10k bound', { goal_id: goal, text: 'x'.repeat(10_001), idempotency_key: 'm6' }],
  ];
  for (const [label, input] of cases) {
    await h.unchanged(() => mustThrow(() => a.queue.enqueue(input, OWNER), `malformed enqueue (${label})`));
  }
  // The bound is a rejection, not a truncation: exactly 10k is accepted.
  const atBound = await a.queue.enqueue(
    { goal_id: goal, text: 'y'.repeat(10_000), idempotency_key: 'bound' }, OWNER);
  assert.match(atBound.jobID, JOB_ID);

  // A well-formed but unknown goal is an indistinguishable refusal.
  await h.unchanged(() => expectRefusal(() =>
    a.queue.enqueue({ goal_id: `goal_${randomUUID()}`, text: 't', idempotency_key: 'm7' }, OWNER),
    'enqueue on an unknown goal'));
});

test('list is read-only, goal-scoped, bounded, and hides work from nonmembers', async t => {
  const h = harness(t);
  const a = h.stack();
  const goal = h.addGoal(OWNER, [DELEGATE]);
  const goal2 = h.addGoal(OWNER);
  const goalM = h.addGoal(MANAGER2);

  for (let i = 0; i < 7; i += 1) {
    await a.queue.enqueue({ goal_id: goal, text: `body ${i}`, idempotency_key: `l-${i}` }, OWNER);
  }
  for (let i = 0; i < 2; i += 1) {
    await a.queue.enqueue({ goal_id: goal2, text: `other ${i}`, idempotency_key: `l2-${i}` }, OWNER);
  }
  await a.queue.enqueue({ goal_id: goalM, text: 'manager2 private body', idempotency_key: 'lm' }, MANAGER2);

  await h.unchanged(async () => {
    // Pagination covers every job exactly once without duplicates.
    const seen = [];
    let after;
    for (;;) {
      const raw = await a.queue.list(after === undefined
        ? { goal_id: goal, limit: 3 }
        : { goal_id: goal, limit: 3, after }, OWNER);
      assert.ok(raw !== null && raw !== undefined, 'member list must not be null');
      const items = Array.isArray(raw) ? raw : raw.items;
      assert.ok(Array.isArray(items), 'list must expose an items array');
      seen.push(...items);
      // INTERPRETATION: ordering is not pinned by the frozen contract, so
      // pages are stitched with a keyset cursor taken from the returned
      // records rather than assuming ascending order.
      if (items.length < 3) break;
      after = items[items.length - 1].jobID;
      assert.match(after, JOB_ID);
    }
    assert.equal(seen.length, 7, 'pagination covers every job exactly once');
    assert.equal(new Set(seen.map(i => i.jobID)).size, 7, 'no job appears twice');
    for (const item of seen) {
      assertBasicJob(item, { goalID: goal, state: 'queued', slotHeld: false });
      assert.ok(!('text' in item), 'list must not expose work text');
    }

    // Goal scoping: the second goal of the same owner is invisible here.
    const onlyGoal = await listJobs(a, OWNER, goal, { limit: 50 });
    assert.equal(onlyGoal.length, 7);

    // The delegate sees the delegated goal only.
    const delegateView = await listJobs(a, DELEGATE, goal, { limit: 50 });
    assert.equal(delegateView.length, 7);
    assert.equal(await a.queue.list({ goal_id: goal2, limit: 50 }, DELEGATE), null,
      'a goal the actor was not granted is indistinguishable from missing');

    // A native nonmember sees exactly null, and never another manager's work.
    assert.equal(await a.queue.list({ goal_id: goal, limit: 50 }, MANAGER2), null,
      'nonmembers see null');
    assert.equal(await a.queue.list({ goal_id: goalM, limit: 50 }, OWNER), null,
      'another manager\'s goal is null to this actor');
  });

  // Limit bounds and cursor validation.
  await h.unchanged(() => mustThrow(() => a.queue.list({ goal_id: goal, limit: 0 }, OWNER), 'limit 0'));
  await h.unchanged(() => mustThrow(() => a.queue.list({ goal_id: goal, limit: 51 }, OWNER), 'limit 51'));
  await h.unchanged(() => mustThrow(() => a.queue.list({ goal_id: goal, limit: 'many' }, OWNER), 'non-integer limit'));
  await h.unchanged(() => mustThrow(() => a.queue.list({ goal_id: goal, limit: 1.5 }, OWNER), 'fractional limit'));
  await h.unchanged(() => mustThrow(() =>
    a.queue.list({ goal_id: goal, limit: 10, after: 'not-a-job' }, OWNER), 'malformed after cursor'));
  // A well-formed but unknown cursor is a valid keyset read, not an error.
  const beyond = await listJobs(a, OWNER, goal,
    { limit: 50, after: `job_ffffffff-ffff-ffff-ffff-ffffffffffff` });
  assert.ok(Array.isArray(beyond));
});

test('claim dispatches through the real run adapter under a reserved run_orgqueue key', async t => {
  const h = harness(t);
  const a = h.stack();
  const goal = h.addGoal(OWNER, [DELEGATE]);
  const job = await a.queue.enqueue({ goal_id: goal, text: WORK_TEXT_A, idempotency_key: 'claim-1' }, OWNER);

  const claimed = await a.queue.claim({ goal_id: goal, job_id: job.jobID, worker: ALICE }, OWNER);
  assertBasicJob(claimed, { jobID: job.jobID, goalID: goal, state: 'admitted', slotHeld: true });
  assert.match(claimed.assignmentID, ASG_ID, 'the proven claimer sees the assignment ID');
  assert.match(claimed.attemptID, ATT_ID, 'the proven claimer sees the attempt ID');
  assert.ok(!('text' in claimed), 'claim must not echo the work text');
  assert.ok(!JSON.stringify(claimed).includes(WORK_TEXT_A), 'claim result must not leak the work body');

  // Exactly one dispatch through the real transport, with the reserved
  // disjoint key, exact ownership, exact work text and one delivered mail.
  assert.equal(h.reservedAttempts(), 1);
  const attempt = h.reservedAttemptRow();
  assert.match(attempt.idempotency_key, RESERVED_KEY,
    'the queue must reserve a disjoint run_orgqueue_<UUID> key');
  assert.equal(attempt.manager_session, OWNER);
  assert.equal(attempt.worker_session, ALICE);
  const assignment = h.probe.prepare(`SELECT * FROM assignments WHERE id=?`).get(claimed.assignmentID);
  const stored = h.probe.prepare('SELECT text FROM main.crew_org_queue_jobs WHERE job_id=?').get(job.jobID);
  assert.equal(stored.text, WORK_TEXT_A.trim(), 'enqueue applies the tracked assignment outer-whitespace rule once');
  assert.equal(assignment.text, stored.text, 'the dispatched work matches the complete persisted job text');
  assert.equal(h.count('mail'), 1);
  assert.equal(h.probe.prepare(`SELECT status FROM mail`).get().status, 'delivered');
  assert.equal(h.count('assignment_outbox'), 1);

  // The exact claimer alone sees the IDs: a goal member that did not claim
  // sees no assignment identity for this job.
  const delegateItems = await listJobs(a, DELEGATE, goal, { limit: 50 });
  assert.ok(!JSON.stringify(delegateItems).includes(claimed.assignmentID),
    'a non-claiming member must not see the assignment ID');

  // Claimer must own the exact active worker; refusals never dispatch.
  const job2 = await a.queue.enqueue({ goal_id: goal, text: 'second', idempotency_key: 'claim-2' }, OWNER);
  for (const [label, worker] of [
    ['a worker owned by another manager', FOREIGN],
    ['a retired worker of the claimer', RETIRED_W],
    ['an unknown worker session', 'ses_q_unknown_worker'],
    ['a non-worker session with no ledger row', MANAGER2],
  ]) {
    await h.unchanged(() => expectRefusal(() =>
      a.queue.claim({ goal_id: goal, job_id: job2.jobID, worker }, OWNER),
      `claim to ${label}`));
  }
  // A worker owned by the claimer but native to another directory of the
  // same project is outside the queue's pinned location: the worker's exact
  // native location is checked after checkWorkers and before reserving, so
  // this refusal leaves no reservation behind.
  await h.unchanged(() => expectRefusal(() =>
    a.queue.claim({ goal_id: goal, job_id: job2.jobID, worker: ECHO }, OWNER),
    'claim to an owned worker native to another directory'));
  assert.equal(h.reservedAttempts(), 1, 'refused claims never dispatch');

  // Positive control: a claim to a second owned active worker succeeds.
  const claimed2 = await a.queue.claim({ goal_id: goal, job_id: job2.jobID, worker: BOB }, OWNER);
  assertBasicJob(claimed2, { jobID: job2.jobID, state: 'admitted', slotHeld: true });
  assert.equal(h.reservedAttempts(), 2);
});

test('an owner and delegate race on separate connections: exactly one claim, one dispatch', async t => {
  const h = harness(t);
  const a = h.stack(); // owner's connection
  const b = h.stack({ scope: SCOPE_A }); // delegate's connection, same shared database
  const goal = h.addGoal(OWNER, [DELEGATE]);
  const job = await a.queue.enqueue({ goal_id: goal, text: WORK_TEXT_A, idempotency_key: 'race-1' }, OWNER);

  // Deterministic barrier: both claims pass their actor checks before either
  // may run its compare-and-reserve transaction on its own connection.
  h.armGate(2);
  const ownerClaim = settle(() =>
    a.queue.claim({ goal_id: goal, job_id: job.jobID, worker: ALICE }, OWNER));
  const delegateClaim = settle(() =>
    b.queue.claim({ goal_id: goal, job_id: job.jobID, worker: CAROL }, DELEGATE));
  const [ownerResult, delegateResult] = await Promise.all([ownerClaim, delegateClaim]);
  assert.ok(h.allowCallCount() >= 2, 'both claims must pass the native actor check');
  assert.ok(h.admissionEntered(), 'the winning claim must dispatch through the transport');

  const results = [ownerResult, delegateResult];
  const winners = results.filter(r => r.result && typeof r.result === 'object' &&
    typeof r.result.assignmentID === 'string' && typeof r.result.attemptID === 'string');
  assert.equal(winners.length, 1, 'exactly one claim may win the reservation and dispatch');
  const winner = winners[0].result;
  assertBasicJob(winner, { jobID: job.jobID, goalID: goal, state: 'admitted', slotHeld: true });

  // Exactly one claim row, one attempt, one assignment, one outbox, one mail.
  assert.equal(h.reservedAttempts(), 1, 'exactly one reserved attempt may exist');
  assert.equal(h.count('assignments'), 1);
  assert.equal(h.count('mail'), 1);
  assert.equal(h.count('assignment_outbox'), 1);
  const attempt = h.reservedAttemptRow();
  assert.equal(attempt.id, winner.attemptID);
  assert.equal(attempt.manager_session, winner === ownerResult.result ? OWNER : DELEGATE);

  // The loser exposes neither identity nor a second dispatch.
  const loser = results.find(r => r !== winners[0]);
  if (loser.threw === null && loser.result && typeof loser.result === 'object') {
    assert.equal(loser.result.assignmentID, undefined, 'the losing claim must not expose the assignment ID');
    assert.equal(loser.result.attemptID, undefined, 'the losing claim must not expose the attempt ID');
    assert.ok(!JSON.stringify(loser.result).includes(winner.assignmentID));
  }
  const loserStack = winner === ownerResult.result ? b : a;
  const loserActor = winner === ownerResult.result ? DELEGATE : OWNER;
  const loserWorker = winner === ownerResult.result ? CAROL : ALICE;

  // A repeated claim by the loser is rejected as already claimed and never
  // re-dispatches.
  const before = h.digest();
  await expectRefusal(() =>
    loserStack.queue.claim({ goal_id: goal, job_id: job.jobID, worker: loserWorker }, loserActor),
    'repeat claim of an already claimed job');
  assert.equal(h.reservedAttempts(), 1, 'no second dispatch from a repeated claim');
  assert.equal(h.count('mail'), 1);
  assert.equal(h.digest(), before, 'a losing or repeated claim writes nothing new');
});

test('a worker holds at most one queue slot, across goals', async t => {
  const h = harness(t, { maxSlots: 8 });
  const a = h.stack();
  const goal = h.addGoal(OWNER);
  const goal2 = h.addGoal(OWNER);

  const job1 = await a.queue.enqueue({ goal_id: goal, text: 'one', idempotency_key: 'wcap-1' }, OWNER);
  const claimed1 = await a.queue.claim({ goal_id: goal, job_id: job1.jobID, worker: ALICE }, OWNER);
  assertBasicJob(claimed1, { state: 'admitted', slotHeld: true });

  // Same goal, second job, same worker: refused while the first is held.
  const job2 = await a.queue.enqueue({ goal_id: goal, text: 'two', idempotency_key: 'wcap-2' }, OWNER);
  await h.unchanged(() => expectRefusal(() =>
    a.queue.claim({ goal_id: goal, job_id: job2.jobID, worker: ALICE }, OWNER),
    'a second held slot for the same worker'));

  // Another goal does not reset the per-worker cap.
  const job3 = await a.queue.enqueue({ goal_id: goal2, text: 'three', idempotency_key: 'wcap-3' }, OWNER);
  await h.unchanged(() => expectRefusal(() =>
    a.queue.claim({ goal_id: goal2, job_id: job3.jobID, worker: ALICE }, OWNER),
    'a second held slot for the same worker across goals'));

  // A different worker is unaffected by the per-worker cap.
  const claimed3 = await a.queue.claim({ goal_id: goal2, job_id: job3.jobID, worker: BOB }, OWNER);
  assertBasicJob(claimed3, { state: 'admitted', slotHeld: true });
  assert.equal(h.reservedAttempts(), 2);

  // After a proven release, the worker may hold a slot again.
  await a.report(claimed1.attemptID, 'picked_up', 'starting', ALICE);
  await a.report(claimed1.attemptID, 'submitted', 'done', ALICE);
  const released = await a.queue.reconcile({ goal_id: goal, job_id: job1.jobID }, OWNER);
  assertBasicJob(released, { jobID: job1.jobID, goalID: goal, state: 'released', slotHeld: false });
  const reclaimed = await a.queue.claim({ goal_id: goal, job_id: job2.jobID, worker: ALICE }, OWNER);
  assertBasicJob(reclaimed, { jobID: job2.jobID, state: 'admitted', slotHeld: true });
  assert.equal(h.reservedAttempts(), 3);
});

test('the project cap spans goals and directories and survives restart', async t => {
  const h = harness(t, { maxSlots: 2 });
  const a = h.stack(); // directory A
  const b = h.stack({ scope: SCOPE_B }); // same project, different directory
  const goalA = h.addGoal(OWNER);
  const goalA2 = h.addGoal(OWNER);
  const goalB = h.addGoal(OWNER_B);

  const jobA = await a.queue.enqueue({ goal_id: goalA, text: 'a1', idempotency_key: 'pcap-a' }, OWNER);
  const claimedA = await a.queue.claim({ goal_id: goalA, job_id: jobA.jobID, worker: ALICE }, OWNER);
  assertBasicJob(claimedA, { state: 'admitted', slotHeld: true });

  const jobB = await b.queue.enqueue({ goal_id: goalB, text: 'b1', idempotency_key: 'pcap-b' }, OWNER_B);
  const claimedB = await b.queue.claim({ goal_id: goalB, job_id: jobB.jobID, worker: DAVE }, OWNER_B);
  assertBasicJob(claimedB, { state: 'admitted', slotHeld: true });
  assert.equal(h.reservedAttempts(), 2, 'two held slots across directories');

  // A competing job in either directory cannot consume the last slot.
  const jobA2 = await a.queue.enqueue({ goal_id: goalA2, text: 'a2', idempotency_key: 'pcap-a2' }, OWNER);
  await h.unchanged(() => expectRefusal(() =>
    a.queue.claim({ goal_id: goalA2, job_id: jobA2.jobID, worker: BOB }, OWNER),
    'third slot in directory A'));
  const jobB2 = await b.queue.enqueue({ goal_id: goalB, text: 'b2', idempotency_key: 'pcap-b2' }, OWNER_B);
  await h.unchanged(() => expectRefusal(() =>
    b.queue.claim({ goal_id: goalB, job_id: jobB2.jobID, worker: DAVE }, OWNER_B),
    'third slot in directory B'));

  // Restart: the held slots and the policy are durable.
  const [a2stack, b2stack] = h.restart();
  const stable = h.digest();
  await sleep(20);
  assert.equal(h.digest(), stable, 'no autonomous dispatch or release after restart');
  await h.unchanged(() => expectRefusal(() =>
    a2stack.queue.claim({ goal_id: goalA2, job_id: jobA2.jobID, worker: BOB }, OWNER),
    'third slot after restart'));

  // Releasing one slot through the full proof frees capacity for the next job.
  await a2stack.report(claimedA.attemptID, 'picked_up', 'starting', ALICE);
  await a2stack.report(claimedA.attemptID, 'submitted', 'done', ALICE);
  const released = await a2stack.queue.reconcile({ goal_id: goalA, job_id: jobA.jobID }, OWNER);
  assertBasicJob(released, { state: 'released', slotHeld: false });
  const next = await a2stack.queue.claim({ goal_id: goalA2, job_id: jobA2.jobID, worker: BOB }, OWNER);
  assertBasicJob(next, { jobID: jobA2.jobID, state: 'admitted', slotHeld: true });
  assert.equal(h.reservedAttempts(), 3);
  assert.ok(b2stack, 'the directory B stack remains usable after restart');
});

test('a second configuration with a different limit refuses rather than overriding', async t => {
  const h = harness(t, { maxSlots: 2 });
  const a = h.stack(); // seeds the project-a policy at 2
  const goal = h.addGoal(OWNER);

  // Same project, different directory, different limit: must refuse at
  // construction or first use, never override the persisted policy.
  let threw = false;
  let bad = null;
  try { bad = h.stack({ scope: SCOPE_B, slots: 4 }); } catch { threw = true; }
  if (!threw) {
    const goalB = h.addGoal(OWNER_B);
    try {
      await bad.queue.enqueue({ goal_id: goalB, text: 'x', idempotency_key: 'cfg-bad' }, OWNER_B);
    } catch { threw = true; }
  }
  assert.ok(threw, 'a different limit for the same project must refuse');

  // A seeding configuration with a different limit refuses too.
  let threwSeed = false;
  try { h.stack({ scope: SCOPE_C, slots: 5, initialize: true }); } catch { threwSeed = true; }
  assert.ok(threwSeed, 'an initializing configuration with a different limit must refuse');

  // The same limit is accepted and the original policy is unchanged.
  const b = h.stack({ scope: SCOPE_B, slots: 2 });
  const goalB2 = h.addGoal(OWNER_B);
  const job = await b.queue.enqueue({ goal_id: goalB2, text: 'ok', idempotency_key: 'cfg-ok' }, OWNER_B);
  assertBasicJob(job, { goalID: goalB2, state: 'queued', slotHeld: false });
  assert.ok(goal, 'original stack remains usable');
});

test('a paused run mode refuses new claims without writing', async t => {
  const h = harness(t);
  const a = h.stack();
  const goal = h.addGoal(OWNER);
  const job = await a.queue.enqueue({ goal_id: goal, text: 'p1', idempotency_key: 'pause-1' }, OWNER);

  h.setRunMode('paused');
  await h.unchanged(() => expectRefusal(() =>
    a.queue.claim({ goal_id: goal, job_id: job.jobID, worker: ALICE }, OWNER),
    'claim while the queue run mode is paused'));

  // Positive control: unpausing lets the same claim through.
  h.setRunMode('active');
  const claimed = await a.queue.claim({ goal_id: goal, job_id: job.jobID, worker: ALICE }, OWNER);
  assertBasicJob(claimed, { jobID: job.jobID, state: 'admitted', slotHeld: true });
  assert.equal(h.reservedAttempts(), 1);
});

test('a pause between reservation and assignment commit prevents admission and never auto-replays', async t => {
  const h = harness(t);
  const a = h.stack();
  const goal = h.addGoal(OWNER);
  const job = await a.queue.enqueue({ goal_id: goal, text: 'p2', idempotency_key: 'pause-commit' }, OWNER);

  // Pause during the native submit awaits, after the reservation committed.
  let armed = false;
  h.setInfoHook((sessionID, phase) => {
    if (phase.inSubmit && sessionID === OWNER && !armed) {
      armed = true;
      h.setRunMode('paused');
    }
  });
  const failed = await settle(() =>
    a.queue.claim({ goal_id: goal, job_id: job.jobID, worker: ALICE }, OWNER));
  assert.ok(failed.threw !== null, 'a pause at the commit boundary must prevent admission');
  h.clearInfoHook();

  // No assignment, attempt or mail was created; the claim stays held.
  assert.equal(h.count('assignments'), 0);
  assert.equal(h.reservedAttempts(), 0);
  assert.equal(h.count('mail'), 0);
  const item = await findJob(a, OWNER, goal, job.jobID);
  assert.ok(item, 'the job remains visible to the owner');
  assert.equal(item.state, 'attention', 'a claim-only job after a failed dispatch is attention');
  assert.equal(item.slotHeld, true, 'the reserved slot is retained, never silently freed');

  // Unpausing does not auto-replay the uncertain capacity.
  h.setRunMode('active');
  const before = h.digest();
  await sleep(20);
  assert.equal(h.digest(), before, 'nothing dispatches autonomously after unpausing');
  await expectRefusal(() =>
    a.queue.claim({ goal_id: goal, job_id: job.jobID, worker: ALICE }, OWNER),
    'repeat claim of the stranded attention job');
  assert.equal(h.reservedAttempts(), 0, 'no automatic retry of the failed claim');
  assert.equal(h.digest(), before, 'a repeated claim on the stranded job writes nothing');

  // Positive control: a fresh job dispatches normally after unpausing.
  const job2 = await a.queue.enqueue({ goal_id: goal, text: 'p3', idempotency_key: 'pause-commit-2' }, OWNER);
  const claimed2 = await a.queue.claim({ goal_id: goal, job_id: job2.jobID, worker: BOB }, OWNER);
  assertBasicJob(claimed2, { state: 'admitted', slotHeld: true });
});

test('a grant revoked between reservation and commit prevents admission and suspends the delegate', async t => {
  const h = harness(t);
  const a = h.stack();
  const goal = h.addGoal(OWNER, [DELEGATE]);
  const job = await a.queue.enqueue({ goal_id: goal, text: 'r1', idempotency_key: 'revoke-commit' }, DELEGATE);

  let armed = false;
  h.setInfoHook((sessionID, phase) => {
    if (phase.inSubmit && sessionID === DELEGATE && !armed) {
      armed = true;
      h.revokeDelegate(goal, DELEGATE);
    }
  });
  const failed = await settle(() =>
    a.queue.claim({ goal_id: goal, job_id: job.jobID, worker: CAROL }, DELEGATE));
  assert.ok(failed.threw !== null, 'a revoked grant at the commit boundary must prevent admission');
  h.clearInfoHook();

  assert.equal(h.count('assignments'), 0);
  assert.equal(h.reservedAttempts(), 0);
  assert.equal(h.count('mail'), 0);

  // The revoked delegate is indistinguishably locked out; the owner still
  // sees the held attention job.
  await h.unchanged(() => expectRefusal(() =>
    a.queue.list({ goal_id: goal, limit: 50 }, DELEGATE), 'list by the revoked delegate'));
  const item = await findJob(a, OWNER, goal, job.jobID);
  assert.ok(item);
  assert.equal(item.state, 'attention');
  assert.equal(item.slotHeld, true);

  // The owner cannot re-dispatch the stranded claim either: no requeue or
  // resend for unknown outcomes.
  const before = h.digest();
  await expectRefusal(() =>
    a.queue.claim({ goal_id: goal, job_id: job.jobID, worker: ALICE }, OWNER),
    'repeat claim of the stranded delegated job');
  assert.equal(h.reservedAttempts(), 0, 'no resend through another claimer');
  assert.equal(h.digest(), before);
});

test('a same-project worker that changed directory during submit is refused at the commit boundary', async t => {
  const h = harness(t);
  const a = h.stack();
  const goal = h.addGoal(OWNER);
  const job = await a.queue.enqueue({ goal_id: goal, text: 'mv', idempotency_key: 'move-1' }, OWNER);

  // The worker moves to another directory of the same project during the
  // native submit awaits, after the reservation committed. The transport's
  // own project check passes; the queue's commit guard must not.
  let armed = false;
  h.setInfoHook((sessionID, phase) => {
    if (phase.inSubmit && sessionID === ALICE && !armed) {
      armed = true;
      h.moveActor(ALICE, DIR_OTHER);
    }
  });
  const failed = await settle(() =>
    a.queue.claim({ goal_id: goal, job_id: job.jobID, worker: ALICE }, OWNER));
  assert.ok(failed.threw !== null, 'a worker that left the pinned location must not be dispatched');
  h.clearInfoHook();

  assert.equal(h.count('assignments'), 0, 'no assignment may be created');
  assert.equal(h.reservedAttempts(), 0);
  assert.equal(h.count('mail'), 0, 'no native inbox delivery may be created');
  const item = await findJob(a, OWNER, goal, job.jobID);
  assert.ok(item);
  assert.equal(item.state, 'attention', 'the already reserved claim is held');
  assert.equal(item.slotHeld, true);

  // No auto-retry after the worker returns; a repeat claim is rejected.
  h.resetActor(ALICE);
  const before = h.digest();
  await expectRefusal(() =>
    a.queue.claim({ goal_id: goal, job_id: job.jobID, worker: ALICE }, OWNER),
    'repeat claim after the moved worker returned');
  assert.equal(h.reservedAttempts(), 0);
  assert.equal(h.digest(), before);

  // The restored worker's original claim remains held. A different worker
  // can use the other available project slot.
  const job2 = await a.queue.enqueue({ goal_id: goal, text: 'mv2', idempotency_key: 'move-2' }, OWNER);
  await assert.rejects(a.queue.claim({ goal_id: goal, job_id: job2.jobID, worker: ALICE }, OWNER),{code:'ORG_QUEUE_WORKER_BUSY'});
  const claimed2 = await a.queue.claim({ goal_id: goal, job_id: job2.jobID, worker: BOB }, OWNER);
  assertBasicJob(claimed2, { state: 'admitted', slotHeld: true });
});

test('a worker retired during submit is refused at the commit boundary and the claim is held', async t => {
  const h = harness(t);
  const a = h.stack();
  const goal = h.addGoal(OWNER);
  const job = await a.queue.enqueue({ goal_id: goal, text: 'rt', idempotency_key: 'retire-1' }, OWNER);

  let armed = false;
  h.setInfoHook((sessionID, phase) => {
    if (phase.inSubmit && sessionID === ALICE && !armed) {
      armed = true;
      h.retireWorker(ALICE);
    }
  });
  const failed = await settle(() =>
    a.queue.claim({ goal_id: goal, job_id: job.jobID, worker: ALICE }, OWNER));
  assert.ok(failed.threw !== null, 'a retired worker must not be dispatched');
  h.clearInfoHook();

  assert.equal(h.count('assignments'), 0);
  assert.equal(h.reservedAttempts(), 0);
  assert.equal(h.count('mail'), 0);
  const item = await findJob(a, OWNER, goal, job.jobID);
  assert.ok(item);
  assert.equal(item.state, 'attention');
  assert.equal(item.slotHeld, true);

  // Reactivation does not release the held claim. Verify the unrelated worker
  // can still use the other slot on a fresh job.
  h.activateWorker(ALICE);
  const job2 = await a.queue.enqueue({ goal_id: goal, text: 'rt2', idempotency_key: 'retire-2' }, OWNER);
  await assert.rejects(a.queue.claim({ goal_id: goal, job_id: job2.jobID, worker: ALICE }, OWNER),{code:'ORG_QUEUE_WORKER_BUSY'});
  const claimed2 = await a.queue.claim({ goal_id: goal, job_id: job2.jobID, worker: BOB }, OWNER);
  assertBasicJob(claimed2, { state: 'admitted', slotHeld: true });
});

test('a process exit before submit never automatically repeats it', async t => {
  const h = harness(t);
  const a = h.stack();
  const goal = h.addGoal(OWNER);
  const job = await a.queue.enqueue({ goal_id: goal, text: 'x1', idempotency_key: 'exit-pre' }, OWNER);

  const started = h.hangNextSubmit();
  const pending = a.queue.claim({ goal_id: goal, job_id: job.jobID, worker: ALICE }, OWNER);
  pending.catch(() => { /* the abandoned process never returns */ });
  await Promise.race([started, sleep(4000)]);
  assert.ok(h.submitEntered(), 'the winning claim invocation must initiate submit');

  // Durable state at the crash point: reservation committed, no transport.
  assert.equal(h.reservedAttempts(), 0);
  assert.equal(h.count('assignments'), 0);
  assert.equal(h.count('mail'), 0);

  // Restart over the same database; nothing repeats or releases by itself.
  // list is the read-only recovery read for the uncertain claim.
  const [a2] = h.restart();
  const stable = h.digest();
  await sleep(20);
  assert.equal(h.digest(), stable, 'no autonomous dispatch after restart');

  const item = await findJob(a2, OWNER, goal, job.jobID);
  assert.ok(item, 'the claim is recovered through the read-only list');
  assert.equal(item.state, 'attention', 'claim-only ambiguity stays attention');
  assert.equal(item.slotHeld, true, 'the slot stays held; stranded capacity is escalated, not freed');

  // A repeated claim of the already claimed job is rejected and repeats
  // nothing.
  const before = h.digest();
  await expectRefusal(() =>
    a2.queue.claim({ goal_id: goal, job_id: job.jobID, worker: ALICE }, OWNER),
    'repeat claim of the claim-only job');
  assert.equal(h.reservedAttempts(), 0, 'a repeated claim must not repeat the submit');
  assert.equal(h.count('mail'), 0);
  assert.equal(h.digest(), before, 'the repeated claim writes nothing');
});

test('an exit after commit recovers the exact existing admission', async t => {
  const h = harness(t);
  const a = h.stack();
  const goal = h.addGoal(OWNER, [DELEGATE]);
  const job = await a.queue.enqueue({ goal_id: goal, text: 'x2', idempotency_key: 'exit-post' }, OWNER);

  // Hang inside admission: the submit transaction is already committed, the
  // claiming process never returns.
  const started = h.hangNextAdmission();
  const pending = a.queue.claim({ goal_id: goal, job_id: job.jobID, worker: ALICE }, OWNER);
  pending.catch(() => { /* the abandoned process never returns */ });
  await Promise.race([started, sleep(4000)]);
  assert.ok(h.admissionEntered(), 'the crash must happen after the submit transaction committed');

  const attemptBefore = h.reservedAttemptRow();
  assert.ok(attemptBefore, 'the attempt is durable');
  assert.match(attemptBefore.idempotency_key, RESERVED_KEY);
  assert.equal(h.count('assignments'), 1);
  assert.equal(h.count('mail'), 1);

  const [a2] = h.restart();
  const stable = h.digest();
  await sleep(20);
  assert.equal(h.digest(), stable, 'no autonomous activity after restart');

  // list is the read-only recovery read: the claimer recovers the known
  // claim and its exact existing admission without any new dispatch.
  const before = h.digest();
  const item = await findJob(a2, OWNER, goal, job.jobID);
  assert.ok(item, 'the committed claim is recovered through the read-only list');
  assertBasicJob(item, { jobID: job.jobID, goalID: goal, slotHeld: true });
  assert.ok(['pending', 'attention', 'admitted'].includes(item.state),
    `unexpected recovered state ${item.state}`);
  if ('assignmentID' in item) {
    assert.equal(item.assignmentID, attemptBefore.assignment_id,
      'the recovered assignment is the exact existing one');
  }
  if ('attemptID' in item) {
    assert.equal(item.attemptID, attemptBefore.id,
      'the recovered attempt is the exact existing one');
  }
  // A non-claimer member still sees no assignment identity.
  const delegateItems = await listJobs(a2, DELEGATE, goal, { limit: 50 });
  assert.ok(delegateItems && !JSON.stringify(delegateItems).includes(attemptBefore.assignment_id),
    'only the exact claimer recovers the assignment identity');

  // A repeated claim of the already claimed job is rejected, never resent.
  await expectRefusal(() =>
    a2.queue.claim({ goal_id: goal, job_id: job.jobID, worker: ALICE }, OWNER),
    'repeat claim of the committed job');
  assert.equal(h.reservedAttempts(), 1, 'no duplicate attempt on recovery');
  assert.equal(h.count('assignments'), 1, 'no duplicate assignment on recovery');
  assert.equal(h.count('mail'), 1, 'no duplicate native inbox delivery');
  assert.equal(h.digest(), before, 'recovery is a read-back, not a new dispatch');
});

test('reconcile releases exactly once on exact post-submission idle proof', async t => {
  const h = harness(t);
  const a = h.stack();
  const goal = h.addGoal(OWNER);
  const job = await a.queue.enqueue({ goal_id: goal, text: 'rel', idempotency_key: 'release-1' }, OWNER);
  const claimed = await a.queue.claim({ goal_id: goal, job_id: job.jobID, worker: ALICE }, OWNER);
  assertBasicJob(claimed, { state: 'admitted', slotHeld: true });

  // The worker submits through the real transport.
  await a.report(claimed.attemptID, 'picked_up', 'starting', ALICE);
  await a.report(claimed.attemptID, 'submitted', 'SYNTHETIC final report', ALICE);
  const report = h.submittedReportRow(claimed.attemptID);
  assert.ok(report, 'the applied submitted report exists');

  h.idleProbe.calls.length = 0;
  const released = await a.queue.reconcile({ goal_id: goal, job_id: job.jobID }, OWNER);
  assertBasicJob(released, { jobID: job.jobID, goalID: goal, state: 'released', slotHeld: false });
  // The idle proof is requested for the exact worker and report timestamp.
  assert.equal(h.idleProbe.calls.length, 1, 'the release path asks the projection exactly once');
  assert.deepEqual(h.idleProbe.calls[0], { worker: ALICE, createdAt: report.created_at });

  // Exact release replays: same result, no new writes, no second proof row.
  const replay = await h.unchanged(() =>
    a.queue.reconcile({ goal_id: goal, job_id: job.jobID }, OWNER));
  assert.deepEqual(replay, released, 'reconcile replay returns the same released record');

  // Released history is retained and a released job cannot be re-claimed.
  const item = await findJob(a, OWNER, goal, job.jobID);
  assert.ok(item, 'released history is retained');
  assertBasicJob(item, { state: 'released', slotHeld: false });
  await h.unchanged(() => expectRefusal(() =>
    a.queue.claim({ goal_id: goal, job_id: job.jobID, worker: ALICE }, OWNER),
    'claim of a released job'));
  assert.equal(h.reservedAttempts(), 1, 'no new dispatch for a released job');

  // A positive next job can claim the freed capacity.
  const job2 = await a.queue.enqueue({ goal_id: goal, text: 'rel2', idempotency_key: 'release-2' }, OWNER);
  const claimed2 = await a.queue.claim({ goal_id: goal, job_id: job2.jobID, worker: ALICE }, OWNER);
  assertBasicJob(claimed2, { jobID: job2.jobID, state: 'admitted', slotHeld: true });
  assert.equal(h.reservedAttempts(), 2);
});

test('failed or uncertain admission stays attention, holds the slot and never resends', async t => {
  const h = harness(t);
  const a = h.stack();
  const goal = h.addGoal(OWNER);

  // Failed admission.
  h.setAdmission('failed');
  const job1 = await a.queue.enqueue({ goal_id: goal, text: 'f1', idempotency_key: 'failed-1' }, OWNER);
  const failedClaim = await settle(() =>
    a.queue.claim({ goal_id: goal, job_id: job1.jobID, worker: ALICE }, OWNER));
  assert.ok(failedClaim.threw !== null || (failedClaim.result && typeof failedClaim.result === 'object'),
    'a failed admission either reports attention or throws a manager error');
  if (failedClaim.threw === null) {
    assertBasicJob(failedClaim.result, { state: 'attention', slotHeld: true });
  }
  const item1 = await findJob(a, OWNER, goal, job1.jobID);
  assertBasicJob(item1, { state: 'attention', slotHeld: true });
  assert.equal(h.reservedAttempts(), 1, 'the failed dispatch itself is durable');
  assert.equal(h.probe.prepare(`SELECT status FROM mail`).get().status, 'failed');

  // No resend after the admission problem is repaired.
  h.setAdmission('admitted');
  const before = h.digest();
  await expectRefusal(() =>
    a.queue.claim({ goal_id: goal, job_id: job1.jobID, worker: ALICE }, OWNER),
    'repeat claim of the failed-admission job');
  assert.equal(h.reservedAttempts(), 1);
  assert.equal(h.count('mail'), 1);
  assert.equal(h.digest(), before, 'no requeue or resend for the failed admission');

  // Uncertain (pending) admission.
  h.setAdmission('pending');
  const job2 = await a.queue.enqueue({ goal_id: goal, text: 'f2', idempotency_key: 'failed-2' }, OWNER);
  const pendingClaim = await settle(() =>
    a.queue.claim({ goal_id: goal, job_id: job2.jobID, worker: BOB }, OWNER));
  if (pendingClaim.threw === null && pendingClaim.result && typeof pendingClaim.result === 'object') {
    assertBasicJob(pendingClaim.result, { jobID: job2.jobID, goalID: goal, slotHeld: true });
    // INTERPRETATION: pending/attention both represent a held, unreconciled
    // admission; the frozen alphabet does not pin which one is reported.
    assert.ok(['pending', 'attention'].includes(pendingClaim.result.state),
      `unexpected pending state ${pendingClaim.result.state}`);
  }
  const item2 = await findJob(a, OWNER, goal, job2.jobID);
  assert.equal(item2.slotHeld, true);
  assert.notEqual(item2.state, 'released');
  assert.equal(h.reservedAttempts(), 2);

  // Reconcile cannot release an unadmitted job without a submission anyway.
  h.setAdmission('admitted');
  {
    const before = h.digest();
    const threw = await mustThrow(() =>
      a.queue.reconcile({ goal_id: goal, job_id: job2.jobID }, OWNER),
      'reconcile without an admitted applied submission');
    assert.equal(threw?.code, 'ORG_QUEUE_RELEASE_UNPROVEN');
    assert.equal(h.digest(), before);
  }
});

test('reconcile refuses every unproven release', async t => {
  const h = harness(t,{maxSlots:16,proofWorkers:true});
  const a = h.stack();
  const goal = h.addGoal(OWNER, [DELEGATE]);
  const [silentW,pickedW,blockedW,emptyW,closedW,staleW,busyW,othersW,archivedW]=PROOF_WORKERS;
  const claimJob = async (key, worker, actor = OWNER) => {
    const job = await a.queue.enqueue({ goal_id: goal, text: `body ${key}`, idempotency_key: key }, actor);
    const claimed = await a.queue.claim({ goal_id: goal, job_id: job.jobID, worker }, actor);
    assertBasicJob(claimed, { state: 'admitted', slotHeld: true });
    return { job, claimed };
  };
  // A release that does not meet the release criteria refuses with the exact
  // ORG_QUEUE_RELEASE_UNPROVEN manager error, writes nothing and holds the slot.
  const expectUnproven = async (jobID, label) => {
    const before = h.digest();
    const threw = await mustThrow(() =>
      a.queue.reconcile({ goal_id: goal, job_id: jobID }, OWNER), label);
    assert.equal(threw?.code,'ORG_QUEUE_RELEASE_UNPROVEN',`${label}: the refusal must carry ORG_QUEUE_RELEASE_UNPROVEN`);
    assert.equal(h.digest(), before, `${label}: the refusal must write nothing`);
    const item = await findJob(a, OWNER, goal, jobID);
    assert.ok(item, `${label}: the job stays visible to the owner`);
    assert.notEqual(item.state, 'released', `${label}: no capacity release`);
    assert.equal(item.slotHeld, true, `${label}: the slot stays held`);
  };
  // Authority-based refusals stay indistinguishable (throw or null).
  const expectHeld = async (jobID, label, reconcileActor = OWNER) => {
    const before = h.digest();
    await expectRefusal(() =>
      a.queue.reconcile({ goal_id: goal, job_id: jobID }, reconcileActor), label);
    assert.equal(h.digest(), before, `${label}: the refusal must write nothing`);
    const item = await findJob(a, OWNER, goal, jobID);
    assert.ok(item, `${label}: the job stays visible to the owner`);
    assert.notEqual(item.state, 'released', `${label}: no capacity release`);
    assert.equal(item.slotHeld, true, `${label}: the slot stays held`);
  };

  // No report at all.
  const { job: silent } = await claimJob('nr-1', silentW);
  await expectUnproven(silent.jobID, 'no worker report at all');

  // Picked up only: not an applied submission.
  const { job: picked, claimed: pickedClaim } = await claimJob('nr-2', pickedW);
  await a.report(pickedClaim.attemptID, 'picked_up', 'starting', pickedW);
  await expectUnproven(picked.jobID, 'picked_up only');

  // Blocked report: the attempt is not submitted.
  const { job: blocked, claimed: blockedClaim } = await claimJob('nr-3', blockedW);
  await a.report(blockedClaim.attemptID, 'blocked', 'cannot proceed', blockedW);
  await expectUnproven(blocked.jobID, 'blocked report');

  // Submitted with an empty body: an empty report is not a run proof.
  const { job: empty, claimed: emptyClaim } = await claimJob('nr-4', emptyW);
  await a.report(emptyClaim.attemptID, 'picked_up', 'starting', emptyW);
  let emptyAccepted = true;
  try {
    await a.report(emptyClaim.attemptID, 'submitted', '', emptyW);
  } catch { emptyAccepted = false; }
  if (emptyAccepted) {
    await expectUnproven(empty.jobID, 'empty submitted report body');
  } else {
    await expectUnproven(empty.jobID, 'missing submitted report body');
  }

  // Close alone is bookkeeping: even after a close, nothing is released.
  const { job: closed, claimed: closedClaim } = await claimJob('nr-5', closedW);
  await a.close(closedClaim.assignmentID, closedClaim.attemptID, OWNER);
  await expectUnproven(closed.jobID, 'closed assignment without a submission');

  // A retired worker's late reports are recorded but never applied, so the
  // submission is stale and releases nothing.
  const { job: stale, claimed: staleClaim } = await claimJob('nr-6', staleW);
  h.retireWorker(staleW);
  await a.report(staleClaim.attemptID, 'picked_up', 'starting', staleW);
  await a.report(staleClaim.attemptID, 'submitted', 'late work', staleW);
  await expectHeld(stale.jobID, 'reconcile while the worker is retired');
  h.activateWorker(staleW);
  await expectUnproven(stale.jobID, 'unapplied late submission even after reactivation');

  // A submission without fresh idle proof releases nothing.
  const { job: busy, claimed: busyClaim } = await claimJob('nr-7', busyW);
  await a.report(busyClaim.attemptID, 'picked_up', 'starting', busyW);
  await a.report(busyClaim.attemptID, 'submitted', 'done but busy', busyW);
  h.idleProbe.result = false;
  await expectUnproven(busy.jobID, 'stale idle projection after submission');
  h.idleProbe.result = true;

  // A queued (never claimed) job has nothing to reconcile; the refusal is
  // indistinguishable and holds nothing.
  const queued = await a.queue.enqueue({ goal_id: goal, text: 'q', idempotency_key: 'nr-8' }, OWNER);
  await expectRefusal(() => a.queue.reconcile({ goal_id: goal, job_id: queued.jobID }, OWNER),
    'reconcile of a never-claimed job');
  assert.equal((await findJob(a, OWNER, goal, queued.jobID)).state, 'queued');

  // Reconcile by anyone but the exact claimer.
  const { job: others, claimed: othersClaim } = await claimJob('nr-9', othersW);
  await a.report(othersClaim.attemptID, 'picked_up', 'starting', othersW);
  await a.report(othersClaim.attemptID, 'submitted', 'done', othersW);
  await expectHeld(others.jobID, 'reconcile by a goal member that is not the claimer', DELEGATE);
  await expectHeld(others.jobID, 'reconcile by a nonmember manager', MANAGER2);

  // An archived claimer cannot reconcile; the archived actor also cannot be
  // the observer for the held-state check, so it is restored first.
  const { job: archived, claimed: archivedClaim } = await claimJob('nr-10', archivedW);
  await a.report(archivedClaim.attemptID, 'picked_up', 'starting', archivedW);
  await a.report(archivedClaim.attemptID, 'submitted', 'done', archivedW);
  h.archiveActor(OWNER);
  {
    const before = h.digest();
    await expectRefusal(() =>
      a.queue.reconcile({ goal_id: goal, job_id: archived.jobID }, OWNER),
      'reconcile by an archived claimer');
    assert.equal(h.digest(), before);
  }
  h.resetActor(OWNER);
  const archivedItem = await findJob(a, OWNER, goal, archived.jobID);
  assert.notEqual(archivedItem.state, 'released');
  assert.equal(archivedItem.slotHeld, true);

  // A revoked claimer cannot reconcile.
  const goalD = h.addGoal(OWNER, [DELEGATE]);
  const jobD = await a.queue.enqueue({ goal_id: goalD, text: 'dv', idempotency_key: 'nr-11' }, DELEGATE);
  const claimedD = await a.queue.claim({ goal_id: goalD, job_id: jobD.jobID, worker: CAROL }, DELEGATE);
  await a.report(claimedD.attemptID, 'picked_up', 'starting', CAROL);
  await a.report(claimedD.attemptID, 'submitted', 'done', CAROL);
  h.revokeDelegate(goalD, DELEGATE);
  const beforeRevoke = h.digest();
  await expectRefusal(() =>
    a.queue.reconcile({ goal_id: goalD, job_id: jobD.jobID }, DELEGATE), 'reconcile by a revoked claimer');
  await expectRefusal(() =>
    a.queue.reconcile({ goal_id: goalD, job_id: jobD.jobID }, OWNER),
    'reconcile by the owner who is not the claimer');
  assert.equal(h.digest(), beforeRevoke);
  const itemD = await findJob(a, OWNER, goalD, jobD.jobID);
  assert.equal(itemD.slotHeld, true, 'the delegated job stays held after the failed reconciles');

  // Unknown and malformed reconcile targets.
  await h.unchanged(() => expectRefusal(() =>
    a.queue.reconcile({ goal_id: goal, job_id: `job_${randomUUID()}` }, OWNER), 'unknown job'));
  await h.unchanged(() => mustThrow(() =>
    a.queue.reconcile({ goal_id: goal }, OWNER), 'reconcile without job_id'));
  await h.unchanged(() => mustThrow(() =>
    a.queue.reconcile({ goal_id: 'not-a-goal', job_id: `job_${randomUUID()}` }, OWNER),
    'reconcile with a malformed goal_id'));

  // Positive control: the proven path still releases.
  const { job: good, claimed: goodClaim } = await claimJob('nr-12', ALICE);
  await a.report(goodClaim.attemptID, 'picked_up', 'starting', ALICE);
  await a.report(goodClaim.attemptID, 'submitted', 'done', ALICE);
  const released = await a.queue.reconcile({ goal_id: goal, job_id: good.jobID }, OWNER);
  assertBasicJob(released, { state: 'released', slotHeld: false });
});

test('reads, lists and refusals never write', async t => {
  const h = harness(t);
  const a = h.stack();
  const goal = h.addGoal(OWNER, [DELEGATE]);
  const goal2 = h.addGoal(OWNER);

  const queued = await a.queue.enqueue({ goal_id: goal, text: 'w1', idempotency_key: 'nw-1' }, OWNER);
  const claimed = await a.queue.claim({ goal_id: goal, job_id: queued.jobID, worker: ALICE }, OWNER);
  const releasedJob = await a.queue.enqueue({ goal_id: goal2, text: 'w2', idempotency_key: 'nw-2' }, OWNER);
  const relClaim = await a.queue.claim({ goal_id: goal2, job_id: releasedJob.jobID, worker: BOB }, OWNER);
  await a.report(relClaim.attemptID, 'picked_up', 'starting', BOB);
  await a.report(relClaim.attemptID, 'submitted', 'done', BOB);
  await a.queue.reconcile({ goal_id: goal2, job_id: releasedJob.jobID }, OWNER);
  const start = h.digest();

  await h.unchanged(async () => {
    await a.queue.list({ goal_id: goal, limit: 50 }, OWNER);
    await a.queue.list({ goal_id: goal, limit: 10, after: queued.jobID }, OWNER);
    await a.queue.list({ goal_id: goal, limit: 50 }, DELEGATE);
    assert.equal(await a.queue.list({ goal_id: goal, limit: 50 }, MANAGER2), null);
    await a.queue.enqueue({ goal_id: goal, text: 'w1', idempotency_key: 'nw-1' }, OWNER);
    await expectRefusal(() =>
      a.queue.claim({ goal_id: goal, job_id: queued.jobID, worker: ALICE }, OWNER),
      'claim of an already held job by the same worker');
    await expectRefusal(() =>
      a.queue.claim({ goal_id: goal, job_id: `job_${randomUUID()}`, worker: ALICE }, OWNER),
      'claim of an unknown job');
    await expectRefusal(() =>
      a.queue.claim({ goal_id: goal, job_id: queued.jobID, worker: FOREIGN }, OWNER),
      'claim to a foreign worker');
    await expectRefusal(() =>
      a.queue.reconcile({ goal_id: goal, job_id: queued.jobID }, DELEGATE),
      'reconcile by a non-claimer');
    await expectRefusal(() =>
      a.queue.enqueue({ goal_id: goal, text: 'x', idempotency_key: 'nw-1' }, OWNER),
      'conflicting enqueue replay');
  });
  assert.equal(claimed.state, 'admitted');
});

test('schema drift is refused: initialize=false on an empty or tampered database throws', async t => {
  // Empty: no queue tables at all.
  {
    const h = harness(t);
    let threw = false;
    let s = null;
    try { s = h.stack({ initialize: false }); } catch { threw = true; }
    if (!threw) {
      const goal = h.addGoal(OWNER);
      try {
        const record = await s.queue.enqueue(
          { goal_id: goal, text: 'x', idempotency_key: 'drift-empty' }, OWNER);
        if (record && record.jobID) assert.fail('enqueue must not silently succeed without persisted tables');
      } catch { threw = true; }
    }
    assert.ok(threw, 'missing queue schema with initialize=false must throw at construction or first use');
  }

  // Tampered: a queue table is dropped or gains a stray column; reopening
  // with initialize=false must not silently continue.
  for (const tamper of ['drop', 'add-column']) {
    const h = harness(t);
    const a = h.stack();
    const goal = h.addGoal(OWNER);
    const job = await a.queue.enqueue(
      { goal_id: goal, text: 'seed', idempotency_key: `drift-${tamper}` }, OWNER);
    assert.match(job.jobID, JOB_ID);
    const tables = h.queueTables();
    assert.ok(tables.length >= 1, 'queue tables must exist after initialization');
    const target = tables[0];
    const quoted = `"${target.replace(/"/g, '""')}"`;
    if (tamper === 'drop') {
      h.probe.exec(`DROP TABLE ${quoted}`);
    } else {
      h.probe.exec(`ALTER TABLE ${quoted} ADD COLUMN org_queue_drift_probe TEXT`);
    }
    let threw = false;
    try { h.stack({ initialize: false }); } catch { threw = true; }
    if (!threw) {
      try {
        await a.queue.list({ goal_id: goal, limit: 10 }, OWNER);
        await a.queue.enqueue({ goal_id: goal, text: 'more', idempotency_key: `drift-${tamper}-2` }, OWNER);
      } catch { threw = true; }
    }
    assert.ok(threw, `schema drift (${tamper}) with initialize=false must throw, not silently continue`);
  }
});

test('actors outside the exact native project and location are refused on every method', async t => {
  const h = harness(t);
  const a = h.stack();
  const goal = h.addGoal(OWNER);
  const job = await a.queue.enqueue({ goal_id: goal, text: 's1', idempotency_key: 'scope-1' }, OWNER);

  for (const [label, actor] of [
    ['unknown session', 'ses_q_unknown'],
    ['archived session', ARCHIVED],
    ['same project but different directory', MOVED],
    ['different project', CROSS],
  ]) {
    await h.unchanged(() => expectRefusal(() =>
      a.queue.enqueue({ goal_id: goal, text: 'x', idempotency_key: `scope-${label}` }, actor),
      `enqueue by ${label}`));
    await h.unchanged(() => expectRefusal(() =>
      a.queue.list({ goal_id: goal, limit: 10 }, actor), `list by ${label}`));
    await h.unchanged(() => expectRefusal(() =>
      a.queue.claim({ goal_id: goal, job_id: job.jobID, worker: ALICE }, actor), `claim by ${label}`));
    await h.unchanged(() => expectRefusal(() =>
      a.queue.reconcile({ goal_id: goal, job_id: job.jobID }, actor), `reconcile by ${label}`));
  }

  // Malformed claim input.
  await h.unchanged(() => mustThrow(() =>
    a.queue.claim({ goal_id: goal, worker: ALICE }, OWNER), 'claim without job_id'));
  await h.unchanged(() => mustThrow(() =>
    a.queue.claim({ job_id: job.jobID, worker: ALICE }, OWNER), 'claim without goal_id'));
  await h.unchanged(() => mustThrow(() =>
    a.queue.claim({ goal_id: goal, job_id: job.jobID }, OWNER), 'claim without worker'));
  await h.unchanged(() => mustThrow(() =>
    a.queue.claim({ goal_id: goal, job_id: 'not-a-job', worker: ALICE }, OWNER), 'malformed job_id'));
  await h.unchanged(() => mustThrow(() =>
    a.queue.claim({ goal_id: goal, job_id: job.jobID, worker: 123 }, OWNER), 'non-string worker'));

  // A job of one goal cannot be claimed through another goal reference.
  const goal2 = h.addGoal(OWNER);
  const job2 = await a.queue.enqueue({ goal_id: goal2, text: 's2', idempotency_key: 'scope-2' }, OWNER);
  await h.unchanged(() => expectRefusal(() =>
    a.queue.claim({ goal_id: goal, job_id: job2.jobID, worker: ALICE }, OWNER),
    'claim of another goal\'s job under this goal reference'));

  // Positive control.
  const ok = await a.queue.claim({ goal_id: goal, job_id: job.jobID, worker: ALICE }, OWNER);
  assertBasicJob(ok, { jobID: job.jobID, goalID: goal, state: 'admitted', slotHeld: true });
});

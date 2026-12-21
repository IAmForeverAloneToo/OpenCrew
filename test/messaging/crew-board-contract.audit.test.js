// Independent offline contract tests for the OpenCrew Phase 2 read panel.
//
// All state is a unique synthetic SQLite database under Temp/opencode plus an
// injected run fake. No native host, installed plugin, configuration, user data
// source or live mailbox is read or changed.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { makePanelHandlers } from '../../src/messaging/crew-panel.js';
import { TMP_ROOT } from '../helpers.js';

const MANAGER = 'ses_manager_phase2';
const PROJECT_A = resolve('synthetic-phase2-a');
const PROJECT_B = resolve('synthetic-phase2-b');
const ATTENTION_ROW_KEYS = [
  'admissionState', 'assignmentID', 'assignmentState', 'attemptID', 'reason',
  'updatedAt', 'workerID', 'workerName', 'workerState', 'workState',
].sort();
const RUN_ROW_KEYS = ['createdAt', 'runID', 'status', 'steps', 'updatedAt'].sort();
const RUN_STEP_KEYS = [
  'admissionState', 'assignmentID', 'attemptID', 'generation', 'output',
  'phase', 'slot', 'state', 'updatedAt', 'workState', 'worker',
].sort();

function tempRoot(label) {
  const base = TMP_ROOT;
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `sl-crew-board-${label}-`));
}

function info(id, directory = PROJECT_A, overrides = {}) {
  return {
    id,
    title: overrides.title ?? `worker: ${id}`,
    agent: 'general',
    projectID: overrides.projectID === null ? undefined : (overrides.projectID ?? (directory === PROJECT_B ? 'project-b' : 'project-a')),
    directory,
    location: { directory },
    time: { created: 1, updated: 2, idle: 2, ...overrides.time },
  };
}

function createSchema(db) {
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
    CREATE TABLE assignments (
      id TEXT PRIMARY KEY,
      manager_session TEXT NOT NULL,
      worker_session TEXT NOT NULL,
      worker_name TEXT NOT NULL,
      text TEXT NOT NULL,
      status TEXT NOT NULL,
      current_attempt_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE assignment_attempts (
      id TEXT PRIMARY KEY,
      assignment_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      worker_session TEXT NOT NULL,
      manager_session TEXT NOT NULL,
      state TEXT NOT NULL,
      text TEXT NOT NULL,
      retry_of_attempt_id TEXT,
      idempotency_source TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE assignment_outbox (
      id TEXT PRIMARY KEY,
      assignment_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      mail_id TEXT NOT NULL,
      recipient_session TEXT NOT NULL,
      status TEXT NOT NULL,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      admitted_at INTEGER,
      superseded_at INTEGER
    );
    CREATE TABLE assignment_reports (
      id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL,
      assignment_id TEXT NOT NULL,
      worker_session TEXT NOT NULL,
      state TEXT NOT NULL,
      text TEXT,
      applied INTEGER NOT NULL,
      idempotency_source TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE assignment_reviews (
      id TEXT PRIMARY KEY,
      assignment_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL UNIQUE,
      manager_session TEXT NOT NULL,
      decision TEXT NOT NULL,
      text TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE assignment_closures (
      id TEXT PRIMARY KEY,
      assignment_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL UNIQUE,
      manager_session TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
}

function dump(db) {
  const names = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
  ).all().map(row => row.name);
  const out = {};
  for (const name of names) out[name] = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all();
  return JSON.stringify(out);
}

function harness(t, label) {
  const root = tempRoot(label);
  const db = new DatabaseSync(join(root, 'mailbox.db'));
  db.exec('PRAGMA journal_mode = WAL;');
  createSchema(db);
  const infos = new Map();
  infos.set(MANAGER, info(MANAGER, PROJECT_A, { projectID: 'project-a', title: 'manager' }));
  let seq = 0;
  const runCalls = [];
  let runsPage = { runs: [], nextCursor: null };
  let runsError = null;
  const readRuns = input => {
    runCalls.push(structuredClone(input));
    if (runsError) throw runsError;
    return runsPage;
  };
  const getSessionInfo = async sessionID => infos.get(sessionID) ?? null;
  const handlers = makePanelHandlers({
    context: { location: { directory: PROJECT_A, project: { id: 'project-a' } } },
    db,
    getSessionInfo,
    readRuns,
  });
  const h = {
    root, db, infos, handlers, runCalls,
    addInfo: (id, directory = PROJECT_A, overrides = {}) => infos.set(id, info(id, directory, overrides)),
    worker: ({ sessionID, name = sessionID, status = 'active', directory = PROJECT_A, overrides = {} }) => {
      db.prepare(
        `INSERT INTO workers (session_id,name,title,role,manager,hired_at,status,last_task_at,fired_at)
         VALUES (?,?,?,?,?,?,?,?,?)`
      ).run(sessionID, name, overrides.title ?? `title secret ${name}`, overrides.role ?? 'role secret',
        overrides.manager ?? MANAGER, overrides.hiredAt ?? (++seq), status, null, status === 'active' ? null : 3);
      if (!infos.has(sessionID)) infos.set(sessionID, info(sessionID, directory, overrides.info ?? {}));
      return sessionID;
    },
    assignment: ({ worker, id, status = 'open', attempts = [], outbox = null, review = null, text = 'BODY_SECRET' }) => {
      const assignmentId = id ?? `asg_${worker}_${++seq}`;
      const rows = attempts.map((attempt, index) => ({
        id: attempt.id ?? `att_${assignmentId}_${index + 1}`,
        state: attempt.state ?? 'created',
        updatedAt: attempt.updatedAt ?? (100 + index),
      }));
      const current = rows.at(-1) ?? { id: `att_${assignmentId}_1`, state: 'created', updatedAt: 100 };
      db.prepare(
        `INSERT INTO assignments (id,manager_session,worker_session,worker_name,text,status,current_attempt_id,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)`
      ).run(assignmentId, MANAGER, worker, worker, text, status, current.id, 1, current.updatedAt);
      for (const [index, row] of rows.entries()) {
        db.prepare(
          `INSERT INTO assignment_attempts
            (id,assignment_id,revision,worker_session,manager_session,state,text,retry_of_attempt_id,
             idempotency_source,idempotency_key,payload_hash,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,NULL,'synthetic',?,?,?,?)`
        ).run(row.id, assignmentId, index + 1, worker, MANAGER, row.state, text, `key_${row.id}`, `hash_${row.id}`, 1, row.updatedAt);
      }
      if (outbox) {
        db.prepare(
          `INSERT INTO assignment_outbox
            (id,assignment_id,attempt_id,kind,mail_id,recipient_session,status,last_error,created_at,updated_at,admitted_at,superseded_at)
           VALUES (?,?,?,'assignment',?,?,?,?,?,?,?,NULL)`
        ).run(`out_${assignmentId}`, assignmentId, current.id, `mail_${assignmentId}`, worker,
          outbox.status, outbox.lastError ?? null, 1, current.updatedAt, outbox.status === 'delivered' ? 2 : null);
      }
      if (review) {
        db.prepare(
          `INSERT INTO assignment_reviews (id,assignment_id,attempt_id,manager_session,decision,text,created_at)
           VALUES (?,?,?,?,?,?,?)`
        ).run(`rev_${assignmentId}`, assignmentId, current.id, MANAGER, review, 'REVIEW_SECRET', 5);
      }
      return { assignmentId, attemptID: current.id };
    },
    setRuns: page => { runsPage = page; },
    failRuns: error => { runsError = error; },
    snapshot: () => dump(db),
    call: (method, input) => {
      assert.equal(typeof h.handlers[method], 'function', `${method} must be exported by makePanelHandlers`);
      return h.handlers[method](input);
    },
  };
  t.after(async () => {
    try { db.close(); } catch {}
    for (let attempt = 0; attempt < 5; attempt++) {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 10 }); break; }
      catch (error) { if (attempt === 4) throw error; await new Promise(r => setTimeout(r, 50)); }
    }
  });
  return h;
}

test('work page rejects unknown, same-directory different-project, no-project and cross-location managers identically', async t => {
  const h = harness(t, 'scope');
  h.worker({ sessionID: 'ses_a', name: 'alpha' });
  h.assignment({ worker: 'ses_a', attempts: [{ state: 'blocked' }], outbox: { status: 'admitted' } });
  h.addInfo('ses_same_dir_other_project', PROJECT_A, { projectID: 'project-b' });
  h.addInfo('ses_cross_location', PROJECT_B);
  h.addInfo('ses_no_project', PROJECT_A, { projectID: null });
  const before = h.snapshot();
  for (const manager of ['ses_unknown', 'ses_same_dir_other_project', 'ses_cross_location', 'ses_no_project']) {
    const result = await h.call('crewWorkPage', { manager });
    assert.equal(result.status, 'unavailable');
    assert.equal(result.reason, 'that session is not visible from this panel location');
    const runResult = await h.call('crewRunPage', { manager });
    assert.equal(runResult.status, 'unavailable');
    assert.equal(runResult.reason, 'that session is not visible from this panel location');
  }
  assert.equal(h.snapshot(), before);
});

test('work rows use exact metadata only, retain retired unfinished work, and never expose bodies or secrets', async t => {
  const h = harness(t, 'work-rows');
  h.worker({ sessionID: 'ses_failed', name: 'failed-worker' });
  h.assignment({ worker: 'ses_failed', status: 'open', attempts: [{ state: 'created' }], outbox: { status: 'failed', lastError: 'SECRET_ERROR' }, text: '<script>BODY_SECRET</script>' });
  h.worker({ sessionID: 'ses_blocked', name: 'blocked-worker' });
  h.assignment({ worker: 'ses_blocked', status: 'blocked', attempts: [{ state: 'blocked' }], outbox: { status: 'admitted' } });
  h.worker({ sessionID: 'ses_review', name: 'review-worker' });
  h.assignment({ worker: 'ses_review', status: 'submitted', attempts: [{ state: 'submitted' }], outbox: { status: 'admitted' } });
  h.worker({ sessionID: 'ses_changes', name: 'changes-worker' });
  h.assignment({ worker: 'ses_changes', status: 'changes_requested', attempts: [{ state: 'submitted' }], outbox: { status: 'admitted' }, review: 'changes_requested' });
  h.worker({ sessionID: 'ses_unconfirmed', name: 'unconfirmed-worker' });
  h.assignment({ worker: 'ses_unconfirmed', status: 'picked_up', attempts: [{ state: 'picked_up' }] });
  h.worker({ sessionID: 'ses_retired', name: 'retired-worker', status: 'fired' });
  h.assignment({ worker: 'ses_retired', status: 'open', attempts: [{ state: 'created' }], outbox: { status: 'admitted' } });
  h.worker({ sessionID: 'ses_open', name: 'open-worker' });
  h.assignment({ worker: 'ses_open', status: 'open', attempts: [{ state: 'created' }], outbox: { status: 'admitted' } });
  h.worker({ sessionID: 'ses_picked', name: 'picked-worker' });
  h.assignment({ worker: 'ses_picked', status: 'picked_up', attempts: [{ state: 'picked_up' }], outbox: { status: 'admitted' } });
  h.worker({ sessionID: 'ses_pending', name: 'pending-worker' });
  h.assignment({ worker: 'ses_pending', status: 'open', attempts: [{ state: 'created' }], outbox: { status: 'pending' } });
  h.worker({ sessionID: 'ses_remote', name: 'remote-worker', directory: PROJECT_B });
  h.assignment({ worker: 'ses_remote', status: 'blocked', attempts: [{ state: 'blocked' }], outbox: { status: 'admitted' } });

  const before = h.snapshot();
  const result = await h.call('crewWorkPage', { manager: MANAGER, view: 'attention', limit: 50 });
  assert.equal(result.status, 'ok');
  assert.ok(Array.isArray(result.rows));
  for (const row of result.rows) assert.deepEqual(Object.keys(row).sort(), ATTENTION_ROW_KEYS);
  const byWorker = new Map(result.rows.map(row => [row.workerID, row]));
  assert.equal(byWorker.get('ses_failed').reason, 'failed_delivery');
  assert.equal(byWorker.get('ses_failed').admissionState, 'failed');
  assert.equal(byWorker.get('ses_blocked').reason, 'blocked');
  assert.equal(byWorker.get('ses_review').reason, 'awaiting_review');
  assert.equal(byWorker.get('ses_review').admissionState, 'admitted');
  assert.equal(byWorker.get('ses_changes').reason, 'changes_requested');
  assert.equal(byWorker.get('ses_unconfirmed').reason, 'unconfirmed_delivery');
  assert.equal(byWorker.get('ses_unconfirmed').admissionState, null);
  // Open work of a fired worker has nobody left to finish it.
  assert.equal(byWorker.get('ses_retired').reason, 'worker_retired');
  for (const worker of ['ses_open', 'ses_picked', 'ses_pending']) {
    assert.ok(!byWorker.has(worker), `${worker} has no attention reason and must not be in attention`);
  }
  assert.ok(!byWorker.has('ses_remote'), 'workers outside the verified project are omitted');

  const active = await h.call('crewWorkPage', { manager: MANAGER, view: 'active', limit: 50 });
  assert.equal(active.status, 'ok');
  const activeByWorker = new Map(active.rows.map(row => [row.workerID, row]));
  for (const worker of ['ses_open', 'ses_picked', 'ses_pending', 'ses_retired', 'ses_failed', 'ses_blocked', 'ses_review', 'ses_changes', 'ses_unconfirmed']) {
    assert.ok(activeByWorker.has(worker), `${worker} must remain in the active view`);
  }
  assert.equal(activeByWorker.get('ses_open').reason, null);
  assert.equal(activeByWorker.get('ses_picked').reason, null);
  assert.equal(activeByWorker.get('ses_pending').reason, null, 'an ordinary known pending queue entry is not unconfirmed delivery');
  assert.equal(activeByWorker.get('ses_retired').reason, 'worker_retired');
  assert.ok(['idle', 'unknown'].includes(activeByWorker.get('ses_retired').workerState));
  assert.ok(!activeByWorker.has('ses_remote'), 'workers outside the verified project are omitted from active too');
  assert.ok(result.notes.some(note => /omitted.*verified in this project/i.test(note)), 'omitted workers need a bounded generic note');
  assert.ok(active.notes.some(note => /omitted.*verified in this project/i.test(note)));
  const serialized = JSON.stringify([result, active]);
  for (const secret of ['BODY_SECRET', 'SECRET_ERROR', 'REVIEW_SECRET', 'role secret', 'title secret']) {
    assert.ok(!serialized.includes(secret), `panel output leaked ${secret}`);
  }
  assert.equal(h.snapshot(), before);
});

test('work paging shows only the latest attempt for one work item while retaining an earlier different active assignment', async t => {
  const h = harness(t, 'work-history');
  h.worker({ sessionID: 'ses_multi', name: 'multi-worker' });
  const first = h.assignment({
    worker: 'ses_multi', status: 'open',
    attempts: [{ state: 'blocked', updatedAt: 10 }, { state: 'picked_up', updatedAt: 20 }],
    outbox: { status: 'admitted' },
  });
  const second = h.assignment({
    worker: 'ses_multi', status: 'open',
    attempts: [{ state: 'created', updatedAt: 30 }],
    outbox: { status: 'admitted' },
  });
  const result = await h.call('crewWorkPage', { manager: MANAGER, view: 'active', limit: 50 });
  assert.equal(result.status, 'ok');
  const rows = result.rows.filter(row => row.workerID === 'ses_multi');
  assert.equal(rows.length, 2, 'each distinct active assignment is retained');
  const firstRow = rows.find(row => row.assignmentID === first.assignmentId);
  assert.equal(firstRow.attemptID, first.attemptID, 'the latest attempt is the only attempt for that assignment');
  assert.ok(!rows.some(row => row.attemptID === `att_${first.assignmentId}_1`), 'the superseded earlier attempt is not a second row');
  assert.ok(rows.some(row => row.assignmentID === second.assignmentId));
});

test('attention and active paging use a manager/view-bound cursor without duplicates', async t => {
  const h = harness(t, 'paging');
  for (let index = 0; index < 4; index += 1) {
    const worker = h.worker({ sessionID: `ses_page_${index}`, name: `page-worker-${index}`, overrides: { hiredAt: 100 - index } });
    h.assignment({ worker, status: 'blocked', attempts: [{ state: 'blocked', updatedAt: 10 + index }], outbox: { status: 'admitted' } });
  }
  const first = await h.call('crewWorkPage', { manager: MANAGER, view: 'attention', limit: 2 });
  assert.equal(first.status, 'ok');
  assert.equal(first.rows.length, 2);
  assert.ok(first.nextCursor, 'a partial page must offer a continuation');
  const second = await h.call('crewWorkPage', { manager: MANAGER, view: 'attention', limit: 2, cursor: first.nextCursor });
  assert.equal(second.status, 'ok');
  assert.equal(second.rows.length, 2);
  assert.equal(new Set([...first.rows, ...second.rows].map(row => row.assignmentID)).size, 4, 'pages must not duplicate a row');
  const crossed = await h.call('crewWorkPage', { manager: MANAGER, view: 'active', limit: 2, cursor: first.nextCursor });
  assert.equal(crossed.status, 'error');
  assert.match(crossed.reason, /cursor/i);
  h.addInfo('ses_manager_phase2_other', PROJECT_A);
  const otherManager = await h.call('crewWorkPage', { manager: 'ses_manager_phase2_other', view: 'attention', limit: 2, cursor: first.nextCursor });
  assert.equal(otherManager.status, 'error');
  assert.match(otherManager.reason, /cursor/i);
  const malformed = await h.call('crewWorkPage', { manager: MANAGER, cursor: 'not-a-valid-cursor' });
  assert.equal(malformed.status, 'error');
  assert.match(malformed.reason, /cursor/i);
});

test('malformed identity and extra fields are rejected before any effect', async t => {
  const h = harness(t, 'invalid-input');
  h.worker({ sessionID: 'ses_a', name: 'alpha' });
  h.assignment({ worker: 'ses_a', status: 'blocked', attempts: [{ state: 'blocked' }], outbox: { status: 'admitted' } });
  const before = h.snapshot();
  const invalid = [
    ['crewWorkPage', { manager: MANAGER, actor: 'forged' }],
    ['crewWorkPage', { manager: MANAGER, owner: MANAGER }],
    ['crewWorkPage', { manager: MANAGER, managerID: MANAGER }],
    ['crewWorkPage', { manager: ' not exact ' }],
    ['crewWorkPage', { manager: MANAGER, limit: 0 }],
    ['crewWorkPage', { manager: MANAGER, limit: 51 }],
    ['crewWorkPage', { manager: MANAGER, view: 'all' }],
    ['crewRunPage', { manager: MANAGER, actor: 'forged' }],
    ['crewRunPage', { manager: MANAGER, limit: 11 }],
    ['crewRunPage', { manager: MANAGER, limit: 0 }],
  ];
  for (const [method, input] of invalid) {
    const result = await h.call(method, input);
    assert.equal(result.status, 'error', `${method} ${JSON.stringify(input)} must fail`);
    assert.equal(result.code, 'INVALID_INPUT');
  }
  assert.equal(h.snapshot(), before);
});

test('run page projects allowlisted metadata, redacts an unverified remote step, and never touches unsafe getters', async t => {
  const h = harness(t, 'runs');
  h.worker({ sessionID: 'ses_author_1', name: 'author-one' });
  h.worker({ sessionID: 'ses_author_2', name: 'author-two' });
  h.addInfo('ses_remote_author', PROJECT_B);
  const step = {
    phase: 'author', slot: 1, worker: 'ses_author_1', output: 'output one', generation: 1,
    state: 'submitted', assignmentID: 'asg_run_1', attemptID: 'att_run_1',
    workState: 'submitted', admissionState: 'admitted', updatedAt: 10,
    sourceAttemptID: 'att_secret_source', sourceReportID: 'rpt_secret', sourceSha256: 'f'.repeat(64),
  };
  Object.defineProperty(step, 'text', { enumerable: true, get() { throw new Error('step text getter read'); } });
  const run = {
    runID: 'run_visible', status: 'ready_for_decision', createdAt: 1, updatedAt: 2, steps: [step],
    brief: 'RUN_BRIEF_SECRET',
  };
  Object.defineProperty(run, 'secret', { enumerable: true, get() { throw new Error('run secret getter read'); } });
  const remoteRun = {
    runID: 'run_remote', status: 'ready_for_decision', createdAt: 3, updatedAt: 4,
    steps: [{ phase: 'author', slot: 1, worker: 'ses_remote_author', output: 'REMOTE_OUTPUT', generation: 1, state: 'submitted' }],
  };
  h.setRuns({ runs: [run, remoteRun], nextCursor: 'run-cursor-1' });
  const result = await h.call('crewRunPage', { manager: MANAGER, limit: 2 });
  assert.equal(result.status, 'ok');
  assert.equal(h.runCalls[0].manager, MANAGER);
  assert.equal(h.runCalls[0].limit, 2);
  const rows = result.runs;
  assert.equal(rows.length, 2);
  for (const row of rows) assert.deepEqual(Object.keys(row).sort(), RUN_ROW_KEYS);
  const visible = rows.find(row => row.runID === 'run_visible');
  assert.equal(visible.steps.length, 1);
  assert.deepEqual(Object.keys(visible.steps[0]).sort(), RUN_STEP_KEYS);
  assert.equal(visible.steps[0].sourceAttemptID, undefined);
  assert.equal(visible.steps[0].sourceReportID, undefined);
  assert.equal(visible.steps[0].sourceSha256, undefined);
  const remote = rows.find(row => row.runID === 'run_remote');
  assert.equal(remote.status, 'attention');
  assert.deepEqual(remote.steps, []);
  const serialized = JSON.stringify(result);
  for (const secret of ['RUN_BRIEF_SECRET', 'REMOTE_OUTPUT', 'att_secret_source', 'rpt_secret', 'REMOTE']) {
    assert.ok(!serialized.includes(secret), `run output leaked ${secret}`);
  }
  assert.equal(result.nextCursor, 'run-cursor-1');
});

test('run page bounds and generic errors stay honest', async t => {
  const h = harness(t, 'run-errors');
  h.setRuns({ runs: [], nextCursor: null });
  const empty = await h.call('crewRunPage', { manager: MANAGER });
  assert.equal(empty.status, 'ok');
  assert.deepEqual(empty.runs, []);
  assert.equal(h.runCalls[0].limit, 10);
  h.failRuns(new Error('SQLITE_SECRET /host/path'));
  const failed = await h.call('crewRunPage', { manager: MANAGER });
  assert.equal(failed.status, 'error');
  assert.equal(failed.code, 'UNAVAILABLE');
  assert.ok(!JSON.stringify(failed).includes('SQLITE_SECRET'));
  assert.ok(!JSON.stringify(failed).includes('/host/path'));
});

test('all panel read methods leave the database byte-for-byte unchanged', async t => {
  const h = harness(t, 'read-only');
  h.worker({ sessionID: 'ses_a', name: 'alpha' });
  h.assignment({ worker: 'ses_a', status: 'blocked', attempts: [{ state: 'blocked' }], outbox: { status: 'admitted' } });
  h.setRuns({ runs: [{ runID: 'run_one', status: 'attention', createdAt: 1, updatedAt: 2, steps: [] }], nextCursor: null });
  const before = h.snapshot();
  await h.call('crewState', { manager: MANAGER });
  await h.call('crewWorkPage', { manager: MANAGER });
  await h.call('crewWorkPage', { manager: MANAGER, view: 'active' });
  await h.call('crewRunPage', { manager: MANAGER });
  assert.equal(h.snapshot(), before);
});

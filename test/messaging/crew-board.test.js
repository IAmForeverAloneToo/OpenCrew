// Independent synthetic tests for the read-only assignment and run board.
//
// Everything here uses an isolated SQLite mailbox and synthetic session info.
// No live OpenCode database, plugin, session, mailbox, run engine or user
// data is read. The run projection is injected as a plain fake, exactly like
// the controller injection used by the plugin setup.

import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { createAssignmentTools } from '../../src/messaging/assignments.js';
import {
  DEFINITION, makePanelHandlers, registerCrewPanel,
} from '../../src/messaging/crew-panel.js';
import {
  readRunInput, readWorkInput, RUN_DEFAULT_LIMIT, WORK_DEFAULT_LIMIT,
} from '../../src/messaging/crew-board.js';
import { ManagerControlError } from '../../src/messaging/manager-controls.js';
import { TMP_ROOT } from '../helpers.js';
import { createCrewSettings } from '../../src/messaging/crew-settings.js';

const PANEL_DIR = resolve('synthetic-crew-board-project');
const OTHER_DIR = resolve('synthetic-crew-board-other');
const PANEL_PROJECT = 'project-crew-board';
const OTHER_PROJECT = 'project-other-board';
const MANAGER = 'ses_boardManager01';
const MANAGER_2 = 'ses_boardManager02';
const CONTEXT = { location: { directory: PANEL_DIR, project: { id: PANEL_PROJECT } } };

const WORK_ROW_KEYS = [
  'assignmentID', 'attemptID', 'workerID', 'workerName', 'workerState',
  'assignmentState', 'workState', 'admissionState', 'updatedAt', 'reason',
];
const RUN_ROW_KEYS = ['runID', 'status', 'createdAt', 'updatedAt', 'steps'];
const STEP_KEYS = [
  'phase', 'slot', 'worker', 'output', 'generation', 'state',
  'assignmentID', 'attemptID', 'workState', 'admissionState', 'updatedAt',
];

let seq = 0;

function tempRoot() {
  const base = TMP_ROOT;
  const root = join(base, `crew-board-${process.pid}-${Date.now()}-${(seq += 1)}`);
  mkdirSync(root, { recursive: true });
  return root;
}

function sessionInfo(id, {
  directory = PANEL_DIR, projectID = PANEL_PROJECT, archived = false, busy = 2, idle = 1,
} = {}) {
  return {
    id,
    projectID,
    location: { directory },
    time: archived ? { created: 1, updated: 2, archived: 3 } : { busy, idle },
  };
}

function makeBoard(t, { sessions = [], readRuns } = {}) {
  const root = tempRoot();
  const db = new DatabaseSync(join(root, 'board.db'));
  t.after(() => {
    try { db.close(); } catch { /* already closed */ }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 10 }); break; }
      catch { /* Windows may still hold the WAL handles */ }
    }
  });

  db.exec(`
    CREATE TABLE mail (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      last_error TEXT,
      delivered_at INTEGER
    );
    CREATE TABLE workers (
      session_id TEXT PRIMARY KEY,
      name TEXT,
      title TEXT,
      role TEXT,
      manager TEXT,
      hired_at INTEGER,
      status TEXT,
      last_task_at INTEGER,
      fired_at INTEGER
    );
  `);
  // The authoritative ledger creates its own assignment tables and the mail
  // synchronization trigger. This test never calls its mutating tools.
  createAssignmentTools({
    db,
    getSessionInfo: async () => null,
    insertMail: () => { throw new Error('synthetic insertMail must not be called'); },
    admitMail: () => { throw new Error('synthetic admitMail must not be called'); },
  });

  const sessionMap = new Map(sessions.map(info => [info.id, structuredClone(info)]));
  const calls = { sessions: [] };
  const runsCalls = [];
  const getSessionInfo = async (id) => {
    calls.sessions.push(id);
    const info = sessionMap.get(id);
    return info ? structuredClone(info) : null;
  };
  const runReader = typeof readRuns === 'function'
    ? async (input) => {
      runsCalls.push(structuredClone(input));
      return readRuns(input);
    }
    : undefined;

  let counter = 0;
  const addWorker = ({
    id, name = id, manager = MANAGER, status = 'active', ledger = true,
    directory = PANEL_DIR, projectID = PANEL_PROJECT, archived = false, busy = 2, idle = 1, info = true,
  } = {}) => {
    if (info) sessionMap.set(id, sessionInfo(id, { directory, projectID, archived, busy, idle }));
    if (ledger) {
      db.prepare(`INSERT INTO workers (session_id, name, title, role, manager, hired_at, status, last_task_at, fired_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, name, 'SECRET-TITLE', 'SECRET-ROLE', manager, Date.now() - (counter += 1), status, null, null,
      );
    }
    return id;
  };

  const addAssignment = ({
    id = `asg_${String(++counter).padStart(4, '0')}`,
    worker,
    manager = MANAGER,
    status = 'open',
    attemptState = 'created',
    outbox = 'pending',
    supersededAt = null,
    createdAt = 1000 - counter,
    updatedAt = createdAt,
    attemptUpdatedAt = updatedAt,
    outboxUpdatedAt = updatedAt,
    workerName = worker,
    attemptID = `att_${id}`,
    old = null,
    attemptRow = true,
  } = {}) => {
    db.prepare(`INSERT INTO assignments
      (id, manager_session, worker_session, worker_name, text, status, current_attempt_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, manager, worker, workerName, 'SECRET-ASSIGNMENT-BODY', status, attemptID, createdAt, updatedAt,
    );
    const insertAttempt = (attempt, revision, state, created) => {
      if (!attemptRow) return;
      db.prepare(`INSERT INTO assignment_attempts
        (id, assignment_id, revision, worker_session, manager_session, state, text, retry_of_attempt_id,
         idempotency_source, idempotency_key, payload_hash, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        attempt, id, revision, worker, manager, state, 'SECRET-ATTEMPT-BODY', null,
        'synthetic', attempt, 'synthetic-hash', created, attemptUpdatedAt,
      );
    };
    if (old) {
      insertAttempt(old.attemptID, 1, old.state ?? 'submitted', createdAt - 100);
      if (old.outbox && old.outbox !== 'missing') {
        db.prepare(`INSERT INTO assignment_outbox
          (id, assignment_id, attempt_id, kind, mail_id, recipient_session, status, last_error,
           created_at, updated_at, admitted_at, superseded_at)
          VALUES (?, ?, ?, 'assignment', ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          `ob_${old.attemptID}`, id, old.attemptID, `mail_${old.attemptID}`, worker,
          old.outbox, old.outbox === 'failed' ? 'SECRET-OUTBOX-ERROR' : null,
          createdAt - 100, createdAt - 100, old.outbox === 'admitted' ? createdAt - 100 : null, null,
        );
      }
    }
    insertAttempt(attemptID, old ? 2 : 1, attemptState, createdAt);
    if (outbox !== 'missing') {
      db.prepare(`INSERT INTO assignment_outbox
        (id, assignment_id, attempt_id, kind, mail_id, recipient_session, status, last_error,
         created_at, updated_at, admitted_at, superseded_at)
        VALUES (?, ?, ?, 'assignment', ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        `ob_${attemptID}`, id, attemptID, `mail_${attemptID}`, worker,
        outbox, outbox === 'failed' ? 'SECRET-OUTBOX-ERROR' : null,
        createdAt, outboxUpdatedAt, outbox === 'admitted' ? outboxUpdatedAt : null, supersededAt,
      );
    }
    return { id, attemptID };
  };

  const handlers = makePanelHandlers({ context: CONTEXT, db, getSessionInfo, readRuns: runReader });
  return {
    root, db, sessionMap, calls, runsCalls, handlers,
    work: handlers.crewWorkPage,
    run: handlers.crewRunPage,
    addWorker, addAssignment,
  };
}

function rowsByWorker(result) {
  const map = new Map(result.rows.map(row => [row.workerID, row]));
  return map;
}

// ---- wire schedule and defaults --------------------------------------------

test('the panel keeps crewState and the two board reads, then the live overview, the notes, the crew settings and crewAct', () => {
  assert.deepEqual(Object.keys(DEFINITION.methods), ['crewState', 'crewWorkPage', 'crewRunPage', 'crewOverview', 'crewNotes', 'crewSettings', 'crewAct']);
  assert.deepEqual(DEFINITION.methods.crewWorkPage.input.required, ['manager']);
  assert.deepEqual(DEFINITION.methods.crewWorkPage.input.properties.view.enum, ['attention', 'active']);
  assert.equal(DEFINITION.methods.crewWorkPage.input.properties.limit.minimum, 1);
  assert.equal(DEFINITION.methods.crewWorkPage.input.properties.limit.maximum, 50);
  assert.equal(DEFINITION.methods.crewRunPage.input.properties.limit.maximum, 10);
  assert.equal(DEFINITION.methods.crewWorkPage.input.additionalProperties, false);
  assert.equal(DEFINITION.methods.crewRunPage.input.additionalProperties, false);
  assert.equal(DEFINITION.methods.crewWorkPage.output.type, 'object');
  assert.equal(DEFINITION.methods.crewRunPage.output.type, 'object');
  assert.deepEqual(readWorkInput({ manager: MANAGER }), {
    manager: MANAGER, view: 'attention', limit: WORK_DEFAULT_LIMIT, cursor: '',
  });
  assert.deepEqual(readRunInput({ manager: MANAGER }), {
    manager: MANAGER, limit: RUN_DEFAULT_LIMIT, cursor: '',
  });
  assert.deepEqual(readWorkInput({ manager: MANAGER, view: 'active', limit: 50 }), {
    manager: MANAGER, view: 'active', limit: 50, cursor: '',
  });
});

// ---- assignment board ------------------------------------------------------

test('attention shows blocked, delivery, submitted and unconfirmed work with honest reasons', async (t) => {
  const h = makeBoard(t, { sessions: [sessionInfo(MANAGER)] });
  h.addWorker({ id: 'ses_blocked', name: 'current-blocked', busy: 2, idle: 1 });
  h.addWorker({ id: 'ses_submitted', name: 'current-submitted' });
  h.addWorker({ id: 'ses_failed', name: 'current-failed' });
  h.addWorker({ id: 'ses_unconfirmed', name: 'current-unconfirmed' });
  h.addWorker({ id: 'ses_changes', name: 'current-changes' });
  h.addWorker({ id: 'ses_reviewed' });
  h.addWorker({ id: 'ses_closed' });
  h.addWorker({ id: 'ses_retired', status: 'fired', busy: 1, idle: 2 });
  h.addWorker({ id: 'ses_picked_pending' });
  h.addWorker({ id: 'ses_other_project', projectID: OTHER_PROJECT });
  h.addWorker({ id: 'ses_other_manager', manager: 'ses_otherManager0001' });
  h.addWorker({ id: 'ses_no_ledger', ledger: false });
  h.addWorker({ id: 'ses_unknown_local', projectID: '', directory: PANEL_DIR });
  h.addWorker({ id: 'ses_unknown_else', projectID: '', directory: OTHER_DIR });

  h.addAssignment({ worker: 'ses_blocked', status: 'blocked', attemptState: 'blocked', outbox: 'admitted', createdAt: 900, workerName: 'SNAPSHOT-BLOCKED' });
  h.addAssignment({ worker: 'ses_submitted', status: 'submitted', attemptState: 'submitted', outbox: 'pending', createdAt: 890 });
  h.addAssignment({ worker: 'ses_failed', status: 'picked_up', attemptState: 'picked_up', outbox: 'failed', createdAt: 880 });
  h.addAssignment({ worker: 'ses_unconfirmed', status: 'open', attemptState: 'created', outbox: 'missing', createdAt: 870 });
  h.addAssignment({ worker: 'ses_changes', status: 'changes_requested', attemptState: 'blocked', outbox: 'admitted', createdAt: 860 });
  h.addAssignment({ worker: 'ses_reviewed', status: 'reviewed', attemptState: 'reviewed', outbox: 'admitted', createdAt: 850 });
  h.addAssignment({ worker: 'ses_closed', status: 'closed', attemptState: 'closed', outbox: 'admitted', createdAt: 840 });
  h.addAssignment({ worker: 'ses_retired', status: 'blocked', attemptState: 'blocked', outbox: 'admitted', createdAt: 830 });
  h.addAssignment({ worker: 'ses_picked_pending', status: 'picked_up', attemptState: 'picked_up', outbox: 'pending', createdAt: 790 });
  h.addAssignment({ worker: 'ses_other_project', status: 'blocked', attemptState: 'blocked', outbox: 'admitted', createdAt: 820 });
  h.addAssignment({ worker: 'ses_other_manager', status: 'blocked', attemptState: 'blocked', outbox: 'admitted', createdAt: 810 });
  h.addAssignment({ worker: 'ses_no_ledger', status: 'blocked', attemptState: 'blocked', outbox: 'admitted', createdAt: 800 });
  h.addAssignment({ worker: 'ses_unknown_local', status: 'blocked', attemptState: 'blocked', outbox: 'admitted', createdAt: 770 });
  h.addAssignment({ worker: 'ses_unknown_else', status: 'blocked', attemptState: 'blocked', outbox: 'admitted', createdAt: 760 });

  const result = await h.work({ manager: MANAGER, view: 'attention', limit: 50 });
  assert.equal(result.status, 'ok');
  assert.equal(result.view, 'attention');
  assert.deepEqual(result.rows.map(row => row.workerID), [
    'ses_blocked', 'ses_submitted', 'ses_failed', 'ses_unconfirmed', 'ses_changes',
    'ses_retired', 'ses_unknown_local',
  ]);
  for (const row of result.rows) assert.deepEqual(Object.keys(row), WORK_ROW_KEYS);

  const rows = rowsByWorker(result);
  assert.equal(rows.get('ses_blocked').workerName, 'current-blocked');
  assert.equal(rows.get('ses_blocked').reason, 'blocked');
  assert.equal(rows.get('ses_blocked').workerState, 'running');
  assert.equal(rows.get('ses_blocked').assignmentState, 'blocked');
  assert.equal(rows.get('ses_blocked').workState, 'blocked');
  assert.equal(rows.get('ses_blocked').admissionState, 'admitted');
  assert.equal(rows.get('ses_submitted').reason, 'awaiting_review');
  assert.equal(rows.get('ses_submitted').admissionState, 'pending');
  assert.equal(rows.get('ses_failed').reason, 'failed_delivery');
  assert.equal(rows.get('ses_failed').admissionState, 'failed');
  assert.equal(rows.get('ses_unconfirmed').reason, 'unconfirmed_delivery');
  assert.equal(rows.get('ses_unconfirmed').admissionState, null);
  assert.equal(rows.get('ses_changes').reason, 'changes_requested');
  assert.equal(rows.get('ses_changes').workState, 'blocked');
  assert.equal(rows.get('ses_retired').reason, 'worker_retired');
  assert.equal(rows.get('ses_retired').workerState, 'idle');
  assert.equal(rows.get('ses_unknown_local').reason, 'blocked');
  assert.equal(rows.get('ses_unknown_local').admissionState, 'admitted');

  assert.ok(!rows.has('ses_picked_pending'));
  assert.ok(!rows.has('ses_reviewed'));
  assert.ok(!rows.has('ses_closed'));
  assert.ok(!rows.has('ses_other_project'));
  assert.ok(!rows.has('ses_other_manager'));
  assert.ok(!rows.has('ses_no_ledger'));
  assert.ok(!rows.has('ses_unknown_else'));

  assert.ok(result.notes.some(note => /2 assignment\(s\) were omitted because the worker could not be verified/.test(note)));
  assert.ok(result.notes.some(note => /2 assignment\(s\) were omitted because the worker ledger row/.test(note)));
  const serialized = JSON.stringify(result);
  for (const secret of [
    'SECRET-ASSIGNMENT-BODY', 'SECRET-ATTEMPT-BODY', 'SECRET-OUTBOX-ERROR', 'SNAPSHOT-BLOCKED',
    'SECRET-ROLE', 'SECRET-TITLE', 'role', 'title', 'text', 'last_error', 'mail_', 'providerID',
  ]) {
    assert.ok(!serialized.includes(secret), `${secret} must not leave the server`);
  }
});

test('active includes open, picked up and changes requested, but not reviewed or closed', async (t) => {
  const h = makeBoard(t, { sessions: [sessionInfo(MANAGER)] });
  for (const id of ['ses_open', 'ses_picked', 'ses_blocked', 'ses_submitted', 'ses_changes', 'ses_reviewed', 'ses_closed']) {
    h.addWorker({ id });
  }
  h.addAssignment({ worker: 'ses_open', status: 'open', outbox: 'pending', createdAt: 700 });
  h.addAssignment({ worker: 'ses_picked', status: 'picked_up', attemptState: 'picked_up', outbox: 'pending', createdAt: 690 });
  h.addAssignment({ worker: 'ses_blocked', status: 'blocked', attemptState: 'blocked', outbox: 'admitted', createdAt: 680 });
  h.addAssignment({ worker: 'ses_submitted', status: 'submitted', attemptState: 'submitted', outbox: 'pending', createdAt: 670 });
  h.addAssignment({ worker: 'ses_changes', status: 'changes_requested', attemptState: 'blocked', outbox: 'admitted', createdAt: 660 });
  h.addAssignment({ worker: 'ses_reviewed', status: 'reviewed', attemptState: 'reviewed', outbox: 'admitted', createdAt: 650 });
  h.addAssignment({ worker: 'ses_closed', status: 'closed', attemptState: 'closed', outbox: 'admitted', createdAt: 640 });

  const result = await h.work({ manager: MANAGER, view: 'active', limit: 50 });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.rows.map(row => row.workerID), [
    'ses_open', 'ses_picked', 'ses_blocked', 'ses_submitted', 'ses_changes',
  ]);
  const rows = rowsByWorker(result);
  assert.equal(rows.get('ses_picked').reason, null);
  assert.equal(rows.get('ses_blocked').reason, 'blocked');
  assert.equal(rows.get('ses_submitted').reason, 'awaiting_review');
  assert.equal(rows.get('ses_changes').reason, 'changes_requested');
  assert.ok(!rows.has('ses_reviewed'));
  assert.ok(!rows.has('ses_closed'));
});

test('the current attempt and its outbox are exact, and unknown work is null', async (t) => {
  const h = makeBoard(t, { sessions: [sessionInfo(MANAGER)] });
  h.addWorker({ id: 'ses_exact' });
  h.addAssignment({
    id: 'asg_exact', worker: 'ses_exact', status: 'blocked', attemptState: 'blocked',
    outbox: 'failed', createdAt: 500, updatedAt: 100, attemptUpdatedAt: 200, outboxUpdatedAt: 300,
    old: { attemptID: 'att_old', state: 'submitted', outbox: 'admitted' },
  });
  h.addWorker({ id: 'ses_missing_attempt' });
  const missing = h.addAssignment({
    id: 'asg_missing_attempt', worker: 'ses_missing_attempt', status: 'blocked',
    attemptState: 'blocked', outbox: 'pending', createdAt: 400,
  });
  h.db.prepare('DELETE FROM assignment_attempts WHERE id=?').run(missing.attemptID);

  const result = await h.work({ manager: MANAGER, view: 'attention', limit: 50 });
  const rows = rowsByWorker(result);
  const exact = rows.get('ses_exact');
  assert.equal(exact.attemptID, 'att_asg_exact');
  assert.equal(exact.workState, 'blocked');
  assert.equal(exact.admissionState, 'failed');
  assert.equal(exact.reason, 'failed_delivery');
  assert.equal(exact.updatedAt, 300, 'the latest observed state time is shown');
  assert.ok(!JSON.stringify(result).includes('att_old'));

  const unknown = rows.get('ses_missing_attempt');
  assert.equal(unknown.attemptID, null);
  assert.equal(unknown.workState, null);
  assert.equal(unknown.admissionState, null);
  assert.equal(unknown.reason, 'unconfirmed_delivery');
  assert.ok(result.notes.some(note => /unverified current attempt/.test(note)));
});

test('a corrupt current_attempt_id cannot project another task work or admission', async (t) => {
  const h = makeBoard(t, { sessions: [sessionInfo(MANAGER)] });
  h.addWorker({ id: 'ses_corrupt' });
  h.addAssignment({
    id: 'asg_corrupt', worker: 'ses_corrupt', status: 'blocked',
    attemptID: 'att_foreign', attemptRow: false, outbox: 'missing', createdAt: 450,
  });
  h.db.prepare(`INSERT INTO assignment_attempts
    (id, assignment_id, revision, worker_session, manager_session, state, text, retry_of_attempt_id,
     idempotency_source, idempotency_key, payload_hash, created_at, updated_at)
    VALUES (?, ?, 1, ?, ?, 'submitted', 'SECRET-FOREIGN-BODY', NULL, 'synthetic', ?, 'hash', 400, 400)`).run(
    'att_foreign', 'asg_foreign', 'ses_foreign', MANAGER, 'att_foreign',
  );
  h.db.prepare(`INSERT INTO assignment_outbox
    (id, assignment_id, attempt_id, kind, mail_id, recipient_session, status, last_error,
     created_at, updated_at, admitted_at, superseded_at)
    VALUES (?, ?, ?, 'assignment', ?, ?, 'admitted', NULL, 400, 400, 400, NULL)`).run(
    'ob_foreign', 'asg_foreign', 'att_foreign', 'mail_foreign', 'ses_foreign',
  );

  const result = await h.work({ manager: MANAGER, view: 'attention', limit: 50 });
  const row = rowsByWorker(result).get('ses_corrupt');
  assert.ok(row, 'the own assignment row stays visible');
  assert.equal(row.attemptID, null);
  assert.equal(row.workState, null);
  assert.equal(row.admissionState, null);
  assert.equal(row.reason, 'unconfirmed_delivery');
  assert.ok(result.notes.some(note => /unverified current attempt/.test(note)));
  const serialized = JSON.stringify(result);
  for (const secret of ['att_foreign', 'asg_foreign', 'ses_foreign', 'SECRET-FOREIGN-BODY']) {
    assert.ok(!serialized.includes(secret), `${secret} must not leave the server`);
  }
});

test('project scope preserves verified same-project rows and exact locality fallbacks', async (t) => {
  const h = makeBoard(t, { sessions: [sessionInfo(MANAGER)] });
  h.addWorker({ id: 'ses_same_otherdir', projectID: PANEL_PROJECT, directory: OTHER_DIR });
  h.addWorker({ id: 'ses_unknown_here', projectID: '', directory: PANEL_DIR });
  h.addWorker({ id: 'ses_unknown_else', projectID: '', directory: OTHER_DIR });
  h.addWorker({ id: 'ses_other', projectID: OTHER_PROJECT, directory: PANEL_DIR });
  h.addAssignment({ worker: 'ses_same_otherdir', status: 'blocked', outbox: 'admitted', createdAt: 300 });
  h.addAssignment({ worker: 'ses_unknown_here', status: 'blocked', outbox: 'admitted', createdAt: 290 });
  h.addAssignment({ worker: 'ses_unknown_else', status: 'blocked', outbox: 'admitted', createdAt: 280 });
  h.addAssignment({ worker: 'ses_other', status: 'blocked', outbox: 'admitted', createdAt: 270 });

  const result = await h.work({ manager: MANAGER, view: 'attention', limit: 50 });
  assert.deepEqual(result.rows.map(row => row.workerID), ['ses_same_otherdir', 'ses_unknown_here']);
  assert.ok(result.notes.some(note => /2 assignment\(s\) were omitted because the worker could not be verified/.test(note)));
});

test('worker session reads are memoized within one work page', async (t) => {
  const h = makeBoard(t, { sessions: [sessionInfo(MANAGER)] });
  h.addWorker({ id: 'ses_shared' });
  h.addAssignment({ id: 'asg_shared_1', worker: 'ses_shared', status: 'blocked', outbox: 'admitted', createdAt: 100 });
  h.addAssignment({ id: 'asg_shared_2', worker: 'ses_shared', status: 'blocked', outbox: 'admitted', createdAt: 90 });

  const result = await h.work({ manager: MANAGER, view: 'attention', limit: 50 });
  assert.equal(result.status, 'ok');
  assert.equal(result.rows.length, 2);
  assert.equal(h.calls.sessions.filter(id => id === 'ses_shared').length, 1);
});

test('a lookup reply for a different native id is treated as unknown', async (t) => {
  const h = makeBoard(t, { sessions: [sessionInfo(MANAGER), sessionInfo('ses_worker_swap')] });
  h.addWorker({ id: 'ses_worker_swap' });
  h.addAssignment({ worker: 'ses_worker_swap', status: 'blocked', outbox: 'admitted', createdAt: 100 });

  const swappedManager = makePanelHandlers({
    context: CONTEXT,
    db: h.db,
    getSessionInfo: async (id) => {
      const info = h.sessionMap.get(id);
      return info ? { ...structuredClone(info), id: 'ses_swapped_manager' } : null;
    },
  });
  const unavailable = await swappedManager.crewWorkPage({ manager: MANAGER });
  assert.equal(unavailable.status, 'unavailable');

  const swappedWorker = makePanelHandlers({
    context: CONTEXT,
    db: h.db,
    getSessionInfo: async (id) => {
      const info = h.sessionMap.get(id);
      if (!info) return null;
      if (id === MANAGER) return structuredClone(info);
      return { ...structuredClone(info), id: 'ses_swapped_worker' };
    },
  });
  const work = await swappedWorker.crewWorkPage({ manager: MANAGER });
  assert.equal(work.status, 'ok');
  assert.deepEqual(work.rows, []);
  assert.ok(work.notes.some(note => /could not be verified/.test(note)));

  const runHandlers = makePanelHandlers({
    context: CONTEXT,
    db: h.db,
    getSessionInfo: async (id) => {
      if (id === MANAGER) return sessionInfo(MANAGER);
      return { ...sessionInfo('ses_worker_swap'), id: 'ses_swapped_worker' };
    },
    readRuns: () => ({
      runs: [{
        runID: 'run_swap',
        status: 'authoring',
        createdAt: 1,
        updatedAt: 2,
        steps: [{
          phase: 'author', slot: 1, worker: 'ses_worker_swap', output: 'x', generation: 1,
          state: 'submitted', assignmentID: null, attemptID: null, workState: null,
          admissionState: null, updatedAt: 1,
        }],
      }],
      nextCursor: null,
    }),
  });
  const run = await runHandlers.crewRunPage({ manager: MANAGER });
  assert.equal(run.status, 'ok');
  assert.equal(run.runs[0].status, 'attention');
  assert.deepEqual(run.runs[0].steps, []);
});

test('paging is immutable, complete and bound to the manager and view', async (t) => {
  const h = makeBoard(t, { sessions: [sessionInfo(MANAGER), sessionInfo(MANAGER_2)] });
  for (let index = 0; index < 60; index += 1) {
    const id = `ses_page_${index}`;
    h.addWorker({ id });
    h.addAssignment({ id: `asg_page_${String(index).padStart(3, '0')}`, worker: id, status: 'blocked', outbox: 'admitted', createdAt: 10_000 - index });
  }

  const first = await h.work({ manager: MANAGER, view: 'attention', limit: 25 });
  assert.equal(first.status, 'ok');
  assert.equal(first.rows.length, 25);
  assert.equal(typeof first.nextCursor, 'string');
  const second = await h.work({ manager: MANAGER, view: 'attention', limit: 25, cursor: first.nextCursor });
  assert.equal(second.status, 'ok');
  assert.equal(second.rows.length, 25);
  assert.equal(typeof second.nextCursor, 'string');
  const third = await h.work({ manager: MANAGER, view: 'attention', limit: 25, cursor: second.nextCursor });
  assert.equal(third.status, 'ok');
  assert.equal(third.rows.length, 10);
  assert.equal(third.nextCursor, null);

  const ids = [...first.rows, ...second.rows, ...third.rows].map(row => row.assignmentID);
  assert.equal(new Set(ids).size, 60);
  assert.equal(ids.length, 60);

  const otherView = await h.work({ manager: MANAGER, view: 'active', limit: 25, cursor: first.nextCursor });
  assert.equal(otherView.status, 'error');
  assert.equal(otherView.code, 'INVALID_INPUT');
  const otherManager = await h.work({ manager: MANAGER_2, view: 'attention', limit: 25, cursor: first.nextCursor });
  assert.equal(otherManager.status, 'error');
  assert.equal(otherManager.code, 'INVALID_INPUT');
  const malformed = await h.work({ manager: MANAGER, view: 'attention', limit: 25, cursor: 'not-a-real-cursor' });
  assert.equal(malformed.status, 'error');
  assert.equal(malformed.code, 'INVALID_INPUT');
});

test('a bounded scan returns an honest continuation and does not claim exhaustion', async (t) => {
  const h = makeBoard(t, { sessions: [sessionInfo(MANAGER)] });
  h.db.exec('BEGIN');
  for (let index = 0; index < 510; index += 1) {
    const id = `ses_bounded_${index}`;
    h.addWorker({ id, projectID: OTHER_PROJECT, directory: OTHER_DIR });
    h.addAssignment({ id: `asg_bounded_${String(index).padStart(4, '0')}`, worker: id, status: 'blocked', outbox: 'admitted', createdAt: 20_000 - index });
  }
  h.db.exec('COMMIT');

  const first = await h.work({ manager: MANAGER, view: 'attention', limit: 25 });
  assert.equal(first.status, 'ok');
  assert.deepEqual(first.rows, []);
  assert.equal(typeof first.nextCursor, 'string', 'the cap must retain a continuation');
  assert.ok(first.notes.some(note => /Read stopped after 500 assignment rows/.test(note)));
  assert.ok(first.notes.some(note => /500 assignment\(s\) were omitted/.test(note)));
  assert.equal(h.calls.sessions.length, 501, 'the manager plus exactly 500 bounded worker reads');

  const second = await h.work({ manager: MANAGER, view: 'attention', limit: 25, cursor: first.nextCursor });
  assert.equal(second.status, 'ok');
  assert.deepEqual(second.rows, []);
  assert.equal(second.nextCursor, null);
  assert.ok(second.notes.some(note => /10 assignment\(s\) were omitted/.test(note)));
  assert.equal(h.calls.sessions.length, 512, 'the manager is rechecked on the continuation plus 10 worker reads');
  assert.equal(h.calls.sessions.filter(id => id === MANAGER).length, 2);
});

// ---- run board -------------------------------------------------------------

function fakeRun(runID, status, workers, overrides = {}) {
  return {
    runID,
    status,
    createdAt: 100,
    updatedAt: 200,
    steps: workers.map((worker, index) => ({
      phase: index < 3 ? 'author' : 'review',
      slot: (index % 3) + 1,
      worker,
      output: `output-${index + 1}`,
      generation: 1,
      state: 'submitted',
      assignmentID: `asg_${runID}_${index}`,
      attemptID: `att_${runID}_${index}`,
      workState: 'submitted',
      admissionState: 'admitted',
      updatedAt: 300 + index,
      sourceAttemptID: 'SECRET-SOURCE-ATTEMPT',
      sourceReportID: 'SECRET-SOURCE-REPORT',
      sourceSha256: 'SECRET-SOURCE-SHA',
      last_error: 'SECRET-LAST-ERROR',
      ...overrides,
    })),
  };
}

test('run page passes the scoped readRuns page through an exact allowlist', async (t) => {
  const sessions = [
    sessionInfo(MANAGER),
    sessionInfo('ses_run_w1'),
    sessionInfo('ses_run_w2'),
    sessionInfo('ses_run_w3'),
    sessionInfo('ses_outside', { projectID: OTHER_PROJECT }),
  ];
  const fake = () => ({
    runs: [
      fakeRun('run_good', 'ready_for_decision', ['ses_run_w1', 'ses_run_w2', 'ses_run_w3', 'ses_run_w1', 'ses_run_w2', 'ses_run_w3']),
      fakeRun('run_outside', 'authoring', ['ses_outside']),
      fakeRun('run_unknown', 'authoring', ['ses_never_seen']),
      fakeRun('run_bad_label', 'authoring', ['ses_run_w1'], { output: 'bad\nlabel' }),
      { runID: 'run_bad_status', status: 'not-a-status', createdAt: 1, updatedAt: 2, steps: [] },
    ],
    nextCursor: 'run-cursor-next',
  });
  const h = makeBoard(t, { sessions, readRuns: fake });

  const result = await h.run({ manager: MANAGER });
  assert.equal(result.status, 'ok');
  assert.deepEqual(h.runsCalls[0], { manager: MANAGER, limit: RUN_DEFAULT_LIMIT });
  assert.equal(result.nextCursor, 'run-cursor-next');
  assert.equal(result.runs.length, 5);
  assert.deepEqual(Object.keys(result.runs[0]), RUN_ROW_KEYS);
  assert.equal(result.runs[0].status, 'ready_for_decision');
  assert.equal(result.runs[0].steps.length, 6);
  for (const step of result.runs[0].steps) assert.deepEqual(Object.keys(step), STEP_KEYS);
  assert.equal(result.runs[0].steps[0].worker, 'ses_run_w1');
  assert.equal(result.runs[0].steps[0].output, 'output-1');
  for (const run of result.runs.slice(1)) {
    assert.deepEqual(Object.keys(run), RUN_ROW_KEYS);
    assert.equal(run.status, 'attention');
    assert.deepEqual(run.steps, []);
  }
  assert.ok(result.notes.some(note => /4 run\(s\) are shown as attention/.test(note)));
  const serialized = JSON.stringify(result);
  for (const secret of [
    'SECRET-SOURCE-ATTEMPT', 'SECRET-SOURCE-REPORT', 'SECRET-SOURCE-SHA', 'SECRET-LAST-ERROR',
    'ses_outside', 'ses_never_seen', 'bad\\nlabel', 'sourceAttemptID', 'sourceReportID', 'sourceSha256',
  ]) {
    assert.ok(!serialized.includes(secret), `${secret} must not leave the server`);
  }
  assert.ok(serialized.includes('run_good'));
  assert.ok(serialized.includes('run_outside'));

  const custom = await h.run({ manager: MANAGER, limit: 5, cursor: 'opaque-run-cursor' });
  assert.deepEqual(h.runsCalls[1], { manager: MANAGER, limit: 5, cursor: 'opaque-run-cursor' });
  assert.equal(custom.status, 'ok');
});

test('run page fails closed on malformed, over-limit or failing injected reads', async (t) => {
  const sessions = [sessionInfo(MANAGER), sessionInfo('ses_run_w1')];
  const tooMany = makeBoard(t, {
    sessions,
    readRuns: () => ({
      runs: Array.from({ length: 6 }, (_, index) => fakeRun(`run_${index}`, 'authoring', ['ses_run_w1'])),
      nextCursor: null,
    }),
  });
  const over = await tooMany.run({ manager: MANAGER, limit: 5 });
  assert.equal(over.status, 'error');
  assert.equal(over.code, 'UNAVAILABLE');

  const malformed = makeBoard(t, { sessions, readRuns: () => ({ runs: 'not-an-array' }) });
  const badPage = await malformed.run({ manager: MANAGER });
  assert.equal(badPage.status, 'error');
  assert.equal(badPage.code, 'UNAVAILABLE');

  const longCursor = makeBoard(t, { sessions, readRuns: () => ({ runs: [], nextCursor: 'x'.repeat(401) }) });
  const badCursor = await longCursor.run({ manager: MANAGER });
  assert.equal(badCursor.status, 'error');
  assert.equal(badCursor.code, 'UNAVAILABLE');

  const invalidCursor = makeBoard(t, {
    sessions,
    readRuns: () => { throw new ManagerControlError('invalid cursor. Pass the cursor value from a previous opencrew_runs response.'); },
  });
  const cursorError = await invalidCursor.run({ manager: MANAGER, cursor: 'expired' });
  assert.equal(cursorError.status, 'error');
  assert.equal(cursorError.code, 'INVALID_INPUT');

  const failing = makeBoard(t, { sessions, readRuns: () => { throw new Error('SYNTHETIC-ENGINE-INTERNAL'); } });
  const engineError = await failing.run({ manager: MANAGER });
  assert.equal(engineError.status, 'error');
  assert.equal(engineError.code, 'UNAVAILABLE');
  assert.ok(!JSON.stringify(engineError).includes('SYNTHETIC-ENGINE-INTERNAL'));

  const noRuns = makeBoard(t, { sessions });
  const unavailable = await noRuns.run({ manager: MANAGER });
  assert.deepEqual(unavailable, { status: 'unavailable', reason: 'the run board is not available in this build' });
});

// ---- authority, input and write safety -------------------------------------

test('unknown, cross-location and cross-project managers get the same unavailable reply', async (t) => {
  const h = makeBoard(t, {
    sessions: [
      sessionInfo(MANAGER),
      sessionInfo('ses_otherDirManager', { directory: OTHER_DIR }),
      sessionInfo('ses_otherProjectManager', { projectID: OTHER_PROJECT }),
    ],
  });
  const unavailable = { status: 'unavailable', reason: 'that session is not visible from this panel location' };
  for (const manager of ['ses_absentManager01', 'ses_otherDirManager', 'ses_otherProjectManager']) {
    assert.deepEqual(await h.work({ manager }), unavailable);
    assert.deepEqual(await h.run({ manager }), unavailable);
  }
});

test('work and run inputs reject unknown fields, bad views, limits and cursors before scanning', async (t) => {
  const h = makeBoard(t, { sessions: [sessionInfo(MANAGER)] });
  const workBad = [
    undefined, null, [], 'x', {}, { manager: 'ses_' }, { manager: ' ses_boardManager01' },
    { manager: MANAGER, view: 'bogus' }, { manager: MANAGER, view: 5 },
    { manager: MANAGER, limit: 0 }, { manager: MANAGER, limit: 51 }, { manager: MANAGER, limit: 2.5 },
    { manager: MANAGER, actor: 'ses_boardManager01' }, { manager: MANAGER, text: 'synthetic body' },
    { manager: MANAGER, worker: 'ses_synthetic' }, { manager: MANAGER, run_id: 'run_x' },
  ];
  for (const input of workBad) {
    h.calls.sessions.length = 0;
    const result = await h.work(input);
    assert.equal(result.status, 'error', JSON.stringify(input));
    assert.equal(result.code, 'INVALID_INPUT', JSON.stringify(input));
    assert.deepEqual(h.calls.sessions, [], `input rejection must precede any session read: ${JSON.stringify(input)}`);
  }

  const runBad = [
    undefined, null, [], 'x', {}, { manager: 'ses_' },
    { manager: MANAGER, limit: 0 }, { manager: MANAGER, limit: 11 }, { manager: MANAGER, limit: 2.5 },
    { manager: MANAGER, view: 'attention' }, { manager: MANAGER, q: 'x' },
    { manager: MANAGER, worker: 'ses_synthetic' },
  ];
  for (const input of runBad) {
    h.calls.sessions.length = 0;
    const result = await h.run(input);
    assert.equal(result.status, 'error', JSON.stringify(input));
    assert.equal(result.code, 'INVALID_INPUT', JSON.stringify(input));
    assert.deepEqual(h.calls.sessions, [], `input rejection must precede any session read: ${JSON.stringify(input)}`);
  }

  const badCursor = await h.work({ manager: MANAGER, cursor: 'not-a-real-cursor' });
  assert.equal(badCursor.status, 'error');
  assert.equal(badCursor.code, 'INVALID_INPUT');
});

test('the board issues only SELECT reads and never a write statement', async (t) => {
  const h = makeBoard(t, { sessions: [sessionInfo(MANAGER)] });
  h.addWorker({ id: 'ses_guard' });
  h.addAssignment({ worker: 'ses_guard', status: 'blocked', outbox: 'admitted', createdAt: 100 });

  const statements = [];
  const guarded = {
    prepare(sql) {
      statements.push(sql);
      return h.db.prepare(sql);
    },
  };
  const handlers = makePanelHandlers({
    context: CONTEXT,
    db: guarded,
    getSessionInfo: async (id) => (id === MANAGER ? sessionInfo(MANAGER) : sessionInfo('ses_guard')),
    readRuns: () => ({ runs: [], nextCursor: null }),
  });
  const work = await handlers.crewWorkPage({ manager: MANAGER });
  assert.equal(work.status, 'ok');
  const run = await handlers.crewRunPage({ manager: MANAGER });
  assert.equal(run.status, 'ok');
  assert.ok(statements.length > 0);
  for (const sql of statements) {
    assert.match(sql, /^\s*SELECT\b/i);
    assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|PRAGMA|VACUUM)\b/i);
  }
});

test('registration exposes the read methods and crewAct, and returns an idempotent disposer', async (t) => {
  let registered;
  let disposed = 0;
  const cleanup = await registerCrewPanel({
    context: { rpc: { register: async (definition, handlers) => { registered = { definition, handlers }; return { dispose: () => { disposed += 1; } }; } } },
    db: { prepare() { throw new Error('must not be used during registration'); } },
    getSessionInfo: async () => null,
    readRuns: () => ({ runs: [], nextCursor: null }),
  });
  assert.equal(registered.definition, DEFINITION);
  assert.deepEqual(Object.keys(registered.handlers).sort(), ['crewAct', 'crewNotes', 'crewOverview', 'crewRunPage', 'crewSettings', 'crewState', 'crewWorkPage']);
  assert.deepEqual(Object.keys(DEFINITION.methods), ['crewState', 'crewWorkPage', 'crewRunPage', 'crewOverview', 'crewNotes', 'crewSettings', 'crewAct']);
  assert.equal(typeof cleanup, 'function');
  cleanup();
  cleanup();
  assert.equal(disposed, 1);
});

test('crewSettings reads and writes one manager\'s crew settings, read-only with actions off', async (t) => {
  const h = makeBoard(t, { sessions: [sessionInfo(MANAGER), sessionInfo(MANAGER_2, { archived: true })] });
  const settings = createCrewSettings({ db: h.db, defaults: { stallAfterMs: 600_000, reviewAfterMs: 60_000, keepWarmMs: 3_600_000, reuseIdleWorkers: true, keepGoing: true, finalCheck: true } });
  const store = { read: (manager) => ({ own: settings.own(manager), defaults: settings.defaults, effective: settings.effective(manager) }), write: settings.write };
  const notified = [];
  const actions = Object.fromEntries(['hire', 'assign', 'assignment', 'stop', 'fire'].map(key => [key, async () => ({})]));
  const on = makePanelHandlers({ context: CONTEXT, db: h.db, getSessionInfo: async (id) => (id === MANAGER ? sessionInfo(MANAGER) : id === MANAGER_2 ? sessionInfo(MANAGER_2, { archived: true }) : null),
    actions, settings: store, onSettings: async (manager) => { notified.push(manager); } });
  const read = await on.crewSettings({ manager: MANAGER });
  assert.equal(read.status, 'ok');
  assert.equal(read.actions, true);
  assert.deepEqual(read.own, {});
  assert.equal(read.effective.stallAfterMs, 600_000);
  const wrote = await on.crewSettings({ manager: MANAGER, set: { stallAfterMs: 120_000 } });
  assert.deepEqual(wrote.own, { stallAfterMs: 120_000 });
  assert.deepEqual(notified, [MANAGER], 'open panels hear about it');
  assert.equal((await on.crewSettings({ manager: MANAGER, set: { stallAfterMs: 1 } })).status, 'error');
  assert.equal((await on.crewSettings({ manager: MANAGER, extra: 1 })).status, 'error', 'unknown input is refused');
  assert.equal((await on.crewSettings({ manager: 'ses_nobody0001' })).status, 'unavailable');
  assert.equal((await on.crewSettings({ manager: MANAGER_2, set: { stallAfterMs: 0 } })).status, 'unavailable', 'an archived session is not changed');

  const off = makePanelHandlers({ context: CONTEXT, db: h.db, getSessionInfo: async () => sessionInfo(MANAGER), actions, actionsEnabled: false, settings: store });
  const looked = await off.crewSettings({ manager: MANAGER });
  assert.equal(looked.status, 'ok');
  assert.equal(looked.actions, false);
  assert.deepEqual(looked.own, { stallAfterMs: 120_000 });
  const refused = await off.crewSettings({ manager: MANAGER, reset: ['stallAfterMs'] });
  assert.equal(refused.status, 'error');
  assert.match(JSON.stringify(refused), /read-only/);
  assert.deepEqual(settings.own(MANAGER), { stallAfterMs: 120_000 });
  const mixed = await off.crewSettings({ manager: MANAGER, set: { keepGoing: false, stallAfterMs: 0 } });
  assert.equal(mixed.status, 'error');
  assert.deepEqual(settings.own(MANAGER), { stallAfterMs: 120_000 });
  const stopped = await off.crewSettings({ manager: MANAGER, set: { keepGoing: false } });
  assert.equal(stopped.status, 'ok', 'keep going can be turned off from a read-only panel');
  assert.equal(stopped.effective.keepGoing, false);
  assert.equal((await off.crewSettings({ manager: MANAGER, set: { finalCheck: false }, all: true })).defaults.finalCheck, false);

  const none = makePanelHandlers({ context: CONTEXT, db: h.db, getSessionInfo: async () => sessionInfo(MANAGER) });
  assert.equal((await none.crewSettings({ manager: MANAGER })).status, 'disabled');
});

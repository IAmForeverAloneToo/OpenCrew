// Synthetic contract tests for the optional OpenCrew run assignment adapter.
// No live OpenCode database, plugin, session or mailbox is read. All state is
// created in a unique temporary SQLite database with fake host session info.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createAssignmentTools } from '../../src/messaging/assignments.js';
import { TMP_ROOT } from '../helpers.js';

const PROJECT_A = resolve('synthetic-run-project-a');
const PROJECT_B = resolve('synthetic-run-project-b');
const MANAGER = 'ses_run_manager';
const OTHER_MANAGER = 'ses_other_manager';
const AUTHOR1 = 'ses_run_author1';
const AUTHOR2 = 'ses_run_author2';
const AUTHOR3 = 'ses_run_author3';
const AUTHOR4 = 'ses_run_author4';
const FOREIGN = 'ses_run_foreign';
const INACTIVE = 'ses_run_inactive';
const CROSS = 'ses_run_cross';
const ARCHIVED = 'ses_run_archived';

function tempRoot(label) {
  const base = TMP_ROOT;
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `sl-run-adapter-${label}-`));
}

function info(id, directory = PROJECT_A, overrides = {}) {
  const now = Date.now();
  return {
    id,
    title: overrides.title ?? id,
    agent: overrides.agent ?? 'general',
    projectID: overrides.projectID ?? (directory === PROJECT_B ? 'project-b' : 'project-a'),
    directory,
    location: { directory },
    time: {
      created: now - 60_000,
      updated: now - 1_000,
      idle: now - 1_000,
      ...overrides.time,
    },
  };
}

function sessionInfoMap() {
  return new Map([
    [MANAGER, info(MANAGER, PROJECT_A, { title: 'run manager', agent: 'build' })],
    [OTHER_MANAGER, info(OTHER_MANAGER, PROJECT_A, { title: 'other manager', agent: 'build' })],
    [AUTHOR1, info(AUTHOR1, PROJECT_A, { title: 'worker: author-one' })],
    [AUTHOR2, info(AUTHOR2, PROJECT_A, { title: 'worker: author-two' })],
    [AUTHOR3, info(AUTHOR3, PROJECT_A, { title: 'worker: author-three' })],
    [AUTHOR4, info(AUTHOR4, PROJECT_A, { title: 'worker: author-four' })],
    [FOREIGN, info(FOREIGN, PROJECT_A, { title: 'worker: foreign' })],
    [INACTIVE, info(INACTIVE, PROJECT_A, { title: 'worker: inactive' })],
    [CROSS, info(CROSS, PROJECT_B, { title: 'worker: cross' })],
    [ARCHIVED, info(ARCHIVED, PROJECT_A, { title: 'worker: archived', time: { archived: Date.now() } })],
  ]);
}

function harness(t, { admission = 'admitted', trace = false } = {}) {
  const root = tempRoot('case');
  const rawDb = new DatabaseSync(join(root, 'mailbox.db'));
  const sqlLog = [];
  const db = trace
    ? new Proxy(rawDb, {
      get(target, property) {
        if (property === 'prepare') {
          return sql => { sqlLog.push(sql); return target.prepare(sql); };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    })
    : rawDb;

  db.exec(`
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

  const states = sessionInfoMap();
  const calls = { info: [], insert: [], admit: [] };
  const hooks = { onInfo: null };
  let mode = admission;
  let failInsert = false;
  let callSeq = 0;

  const insertMail = row => {
    calls.insert.push(structuredClone(row));
    if (failInsert) throw new Error('SYNTHETIC insertMail failure');
    db.prepare(
      `INSERT INTO mail
        (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title, text, reply_to, kind, status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending')`
    ).run(row.id, row.created_at, row.from_session, row.from_agent ?? null, row.from_title ?? null,
      row.from_dir ?? null, row.to_session, row.to_title ?? null, row.text, row.reply_to ?? null, row.kind);
  };
  const admitMail = async row => {
    calls.admit.push(structuredClone(row));
    if (mode === 'throw') throw new Error('SYNTHETIC admission throw');
    if (mode === 'failed') {
      db.prepare(`UPDATE mail SET status='failed', last_error=?, attempts=attempts+1 WHERE id=?`)
        .run('synthetic admission failure', row.id);
      return { ok: false, status: 'failed', error: 'synthetic admission failure' };
    }
    if (mode === 'pending') {
      db.prepare(`UPDATE mail SET attempts=attempts+1 WHERE id=?`).run(row.id);
      return { ok: true, status: 'pending' };
    }
    db.prepare(`UPDATE mail SET status='delivered', delivered_at=?, attempts=attempts+1 WHERE id=?`)
      .run(Date.now(), row.id);
    return { ok: true, status: 'admitted' };
  };

  const created = createAssignmentTools({
    db,
    getSessionInfo: async sessionID => {
      calls.info.push(sessionID);
      hooks.onInfo?.(sessionID);
      return states.get(sessionID) ?? null;
    },
    insertMail,
    admitMail,
  });
  const tools = new Map(created.tools.map(tool => [tool.name, tool]));
  const { runAdapter, latestAssignment } = created;

  const seedWorker = ({ sessionID, name, manager = MANAGER, status = 'active' }) => {
    db.prepare(
      `INSERT INTO workers (session_id, name, title, role, manager, hired_at, status)
       VALUES (?,?,?,?,?,?,?)`
    ).run(sessionID, name, `worker: ${name}`, 'synthetic role', manager, Date.now() - 1000, status);
  };
  seedWorker({ sessionID: AUTHOR1, name: 'author-one' });
  seedWorker({ sessionID: AUTHOR2, name: 'author-two' });
  seedWorker({ sessionID: AUTHOR3, name: 'author-three' });
  seedWorker({ sessionID: AUTHOR4, name: 'author-four' });
  seedWorker({ sessionID: FOREIGN, name: 'foreign', manager: OTHER_MANAGER });
  seedWorker({ sessionID: INACTIVE, name: 'inactive', status: 'fired' });
  seedWorker({ sessionID: CROSS, name: 'cross' });
  seedWorker({ sessionID: ARCHIVED, name: 'archived' });

  const call = (sessionID = MANAGER) => ({
    sessionID, agent: 'build', id: `call_${++callSeq}`, messageID: `msg_${++callSeq}`,
  });
  const h = {
    root, rawDb, db, states, calls, hooks, runAdapter, latestAssignment, tools,
    setMode: value => { mode = value; },
    setFailInsert: value => { failInsert = value; },
    call,
    run: (name, input, hostCall = call()) => {
      const tool = tools.get(name);
      assert.ok(tool, `${name} must be registered`);
      return tool.execute(input, hostCall);
    },
    report: (input, sessionID = AUTHOR1) => h.run('opencrew_report', input, call(sessionID)),
    count: table => Number(db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n),
    attempt: key => db.prepare(`SELECT * FROM assignment_attempts WHERE idempotency_source='run' AND idempotency_key=?`).get(key) ?? null,
    latestMail: () => db.prepare(`SELECT * FROM mail ORDER BY created_at DESC, rowid DESC LIMIT 1`).get() ?? null,
    sqlLog,
    submit: (worker, key, text = 'SYNTHETIC run task body') => runAdapter.submit({ manager: MANAGER, worker, key, text }),
    lookup: (worker, key, includeSubmission = false) => runAdapter.lookup({ manager: MANAGER, worker, key, includeSubmission }),
    acceptedSubmission: async (worker, key, text) => {
      const r = await h.submit(worker, key, text);
      await h.report({ attempt_id: r.attemptID, state: 'picked_up' }, worker);
      await h.report({ attempt_id: r.attemptID, state: 'submitted', text }, worker);
      return r;
    },
  };
  t.after(async () => {
    try { rawDb.close(); } catch {}
    for (let attempt = 0; attempt < 5; attempt++) {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 10 }); break; }
      catch (error) { if (attempt === 4) throw error; await new Promise(resolveWait => setTimeout(resolveWait, 50)); }
    }
  });
  return h;
}

function counts(h) {
  return {
    assignments: h.count('assignments'),
    attempts: h.count('assignment_attempts'),
    reports: h.count('assignment_reports'),
    outbox: h.count('assignment_outbox'),
    mail: h.count('mail'),
  };
}

const ALL = { manager: MANAGER, workers: [AUTHOR1, AUTHOR2, AUTHOR3] };

test('runAdapter is additive, exposes only the three adapter methods, and checks exact same-project workers', async t => {
  const h = harness(t);
  assert.deepEqual(Object.keys(h.runAdapter).sort(), ['checkWorkers', 'lookup', 'submit']);
  assert.deepEqual([...h.tools.keys()].sort(), [
    'opencrew_assign', 'opencrew_assignment', 'opencrew_assignments', 'opencrew_report',
  ]);
  assert.equal(h.tools.has('opencrew_run'), false, 'the adapter is not a standalone tool');
  assert.ok(Object.isFrozen(h.runAdapter));

  const before = counts(h);
  const result = await h.runAdapter.checkWorkers(ALL);
  assert.deepEqual(result, {
    manager: MANAGER,
    projectID: 'project-a',
    workers: [
      { sessionID: AUTHOR1, name: 'author-one' },
      { sessionID: AUTHOR2, name: 'author-two' },
      { sessionID: AUTHOR3, name: 'author-three' },
    ],
  });
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.workers));
  assert.deepEqual(counts(h), before, 'checking workers writes nothing');
  assert.deepEqual(h.calls.info, [MANAGER, AUTHOR1, AUTHOR2, AUTHOR3]);
});

test('checkWorkers rejects duplicates, names, unknown, inactive, archived, foreign and cross-project workers', async t => {
  const h = harness(t);
  const before = counts(h);
  const cases = [
    [{ manager: MANAGER, workers: [] }, /non-empty array/],
    [{ manager: MANAGER, workers: [AUTHOR1, AUTHOR1] }, /duplicate/],
    [{ manager: MANAGER, workers: ['author-one'] }, /exact full session ID/],
    [{ manager: MANAGER, workers: ['ses_missing'] }, /not an exact active worker/],
    [{ manager: MANAGER, workers: [INACTIVE] }, /not an exact active worker/],
    [{ manager: MANAGER, workers: [ARCHIVED] }, /archived/],
    [{ manager: MANAGER, workers: [FOREIGN] }, /not an exact active worker/],
    [{ manager: MANAGER, workers: [CROSS] }, /another OpenCode project/],
    [{ manager: MANAGER, workers: [AUTHOR1], extra: true }, /unsupported input/],
    [{ manager: 'manager', workers: [AUTHOR1] }, /exact full session ID/],
  ];
  for (const [input, pattern] of cases) {
    await assert.rejects(h.runAdapter.checkWorkers(input), pattern, JSON.stringify(input));
    assert.deepEqual(counts(h), before, `${JSON.stringify(input)} writes nothing`);
  }

  const archivedManager = h.states.get(MANAGER);
  const priorTime = archivedManager.time;
  archivedManager.time = { ...priorTime, archived: Date.now() };
  await assert.rejects(h.runAdapter.checkWorkers(ALL), /manager session .* archived/);
  archivedManager.time = priorTime;

  const originalId = archivedManager.id;
  archivedManager.id = 'ses_other_identity';
  await assert.rejects(h.runAdapter.checkWorkers(ALL), /manager session identity did not match/);
  archivedManager.id = originalId;
  assert.equal((await h.runAdapter.checkWorkers(ALL)).projectID, 'project-a', 'positive control after rejection');
});

test('checkWorkers rechecks the exact ledger after host awaits', async t => {
  const h = harness(t);
  h.hooks.onInfo = sessionID => {
    if (sessionID === AUTHOR2) {
      h.db.prepare(`UPDATE workers SET status='fired', fired_at=? WHERE session_id=?`).run(Date.now(), AUTHOR2);
    }
  };
  await assert.rejects(h.runAdapter.checkWorkers(ALL), /ledger identity changed/);
  assert.equal(h.count('assignments'), 0);
  h.db.prepare(`UPDATE workers SET status='active', fired_at=NULL WHERE session_id=?`).run(AUTHOR2);
  h.hooks.onInfo = null;
  assert.equal((await h.runAdapter.checkWorkers(ALL)).workers.length, 3, 'positive control after drift rejection');
});

test('submit creates one run-sourced assignment, attempt, outbox and stable mail, and replays exactly', async t => {
  const h = harness(t);
  const key = 'run_phase1_author1_generation1';
  const text = '  SYNTHETIC run task body\nwith exact second line  ';
  const first = await h.submit(AUTHOR1, key, text);
  assert.deepEqual(Object.keys(first).sort(), [
    'admissionState', 'assignmentID', 'attemptID', 'currentAttemptID', 'status', 'updatedAt', 'workState',
  ]);
  assert.equal(first.status, 'open');
  assert.equal(first.workState, 'created');
  assert.equal(first.admissionState, 'admitted');
  assert.equal(first.attemptID, first.currentAttemptID);
  assert.equal(Object.hasOwn(first, 'submission'), false);
  assert.equal(Object.hasOwn(first, 'content'), false);

  const attempt = h.attempt(key);
  assert.equal(attempt.id, first.attemptID);
  assert.equal(attempt.assignment_id, first.assignmentID);
  assert.equal(attempt.manager_session, MANAGER);
  assert.equal(attempt.worker_session, AUTHOR1);
  assert.equal(attempt.idempotency_source, 'run');
  assert.equal(attempt.idempotency_key, key);
  assert.equal(attempt.text, text.trim());
  assert.equal(attempt.state, 'created');
  assert.deepEqual(counts(h), { assignments: 1, attempts: 1, reports: 0, outbox: 1, mail: 1 });
  assert.equal(h.calls.admit.length, 1);

  const mail = h.latestMail();
  assert.equal(mail.from_session, MANAGER);
  assert.equal(mail.to_session, AUTHOR1);
  assert.equal(mail.kind, 'task');
  assert.match(mail.text, /TRACKED ASSIGNMENT/);
  assert.match(mail.text, new RegExp(first.attemptID));
  assert.match(mail.text, /SYNTHETIC run task body/);
  assert.equal(h.db.prepare(`SELECT * FROM assignment_outbox`).get().status, 'admitted');

  const again = await h.submit(AUTHOR1, key, text);
  assert.deepEqual(again, first);
  assert.deepEqual(counts(h), { assignments: 1, attempts: 1, reports: 0, outbox: 1, mail: 1 });
  assert.equal(h.calls.admit.length, 1, 'a replay never admits or sends again');
  assert.equal(h.calls.insert.length, 1, 'a replay never inserts another mail row');
});

test('reserved run keys reject conflicting text or worker without another write', async t => {
  const h = harness(t);
  const key = 'run_conflict_generation1';
  await h.submit(AUTHOR1, key, 'first synthetic text');
  const before = counts(h);
  await assert.rejects(h.submit(AUTHOR1, key, 'different synthetic text'), /different worker or text/);
  await assert.rejects(h.submit(AUTHOR2, key, 'first synthetic text'), /different worker or text/);
  await assert.rejects(h.submit(AUTHOR1, 'not-run-prefixed', 'x'), /reserved run_ key/);
  await assert.rejects(h.submit(AUTHOR1, 'run_', 'x'), /reserved run_ key/);
  await assert.rejects(h.submit(AUTHOR1, 'run_bad key', 'x'), /reserved run_ key/);
  await assert.rejects(h.submit(AUTHOR1, key, '   '), /non-empty string/);
  assert.deepEqual(counts(h), before);
});

test('generic assign cannot impersonate a run receipt or introduce idempotency_source', async t => {
  const h = harness(t);
  const key = 'run_private_probe_generation1';
  await h.run('opencrew_assign', {
    worker: AUTHOR2, text: 'generic synthetic text', idempotency_key: key,
  });
  const generic = h.db.prepare(`SELECT * FROM assignment_attempts WHERE idempotency_key=?`).get(key);
  assert.equal(generic.idempotency_source, 'assign:explicit');
  assert.equal(h.lookup(AUTHOR2, key), null, 'a generic attempt is not a run attempt');
  assert.equal(h.lookup(AUTHOR1, key), null);

  const before = counts(h);
  await assert.rejects(h.run('opencrew_assign', {
    worker: AUTHOR2, text: 'forged source', idempotency_source: 'run',
  }), /unsupported input/);
  assert.deepEqual(counts(h), before);

  const run = await h.submit(AUTHOR2, key, 'real synthetic run text');
  assert.equal(run.assignmentID === generic.assignment_id, false, 'the run has its own assignment');
  assert.deepEqual(counts(h), { assignments: 2, attempts: 2, reports: 0, outbox: 2, mail: 2 });
  assert.equal(h.lookup(AUTHOR2, key).attemptID, run.attemptID);
});

test('submit validates ownership, native project, archive, manager and ledger drift before writing', async t => {
  const h = harness(t);
  const before = counts(h);
  const cases = [
    ['ses_missing', 'run_unknown', /not an exact active worker/],
    ['author-one', 'run_name', /exact full session ID/],
    [INACTIVE, 'run_inactive', /not an exact active worker/],
    [FOREIGN, 'run_foreign', /not an exact active worker/],
    [ARCHIVED, 'run_archived', /archived/],
    [CROSS, 'run_cross', /another OpenCode project/],
  ];
  for (const [worker, key, pattern] of cases) {
    await assert.rejects(h.submit(worker, key), pattern, `${worker} ${key}`);
    assert.deepEqual(counts(h), before, `${key} writes nothing`);
  }

  const archivedManager = h.states.get(MANAGER);
  const priorTime = archivedManager.time;
  archivedManager.time = { ...priorTime, archived: Date.now() };
  await assert.rejects(h.submit(AUTHOR1, 'run_archived_manager'), /manager session .* archived/);
  archivedManager.time = priorTime;

  h.hooks.onInfo = sessionID => {
    if (sessionID === AUTHOR1) {
      h.db.prepare(`UPDATE workers SET manager=? WHERE session_id=?`).run(OTHER_MANAGER, AUTHOR1);
    }
  };
  await assert.rejects(h.submit(AUTHOR1, 'run_drift'), /ledger identity changed/);
  h.hooks.onInfo = null;
  h.db.prepare(`UPDATE workers SET manager=? WHERE session_id=?`).run(MANAGER, AUTHOR1);
  assert.deepEqual(counts(h), before, 'every rejected submission wrote nothing');
  assert.equal((await h.submit(AUTHOR1, 'run_positive_after_rejects')).status, 'open');
});

test('a failed mail insert rolls back the run assignment, attempt, outbox and mail atomically', async t => {
  const h = harness(t);
  h.setFailInsert(true);
  await assert.rejects(h.submit(AUTHOR1, 'run_insert_failure'), /insertMail failure/);
  assert.deepEqual(counts(h), { assignments: 0, attempts: 0, reports: 0, outbox: 0, mail: 0 });
  assert.equal(h.calls.admit.length, 0);
  h.setFailInsert(false);
  assert.equal((await h.submit(AUTHOR1, 'run_insert_failure')).admissionState, 'admitted');
});

test('pending admission is durable and is not reported as completion', async t => {
  const h = harness(t, { admission: 'pending' });
  const result = await h.submit(AUTHOR1, 'run_pending');
  assert.equal(result.status, 'open');
  assert.equal(result.workState, 'created');
  assert.equal(result.admissionState, 'pending');
  assert.equal(h.lookup(AUTHOR1, 'run_pending').admissionState, 'pending');
  assert.equal(h.calls.admit.length, 1);
  await h.submit(AUTHOR1, 'run_pending');
  assert.equal(h.calls.admit.length, 1, 'replay does not retry delivery');
});

test('lookup is synchronous, scoped to manager and worker, and omits submission unless requested', async t => {
  const h = harness(t, { trace: true });
  const key = 'run_lookup_scope';
  const created = await h.submit(AUTHOR1, key, 'lookup task');
  assert.equal(h.lookup(AUTHOR1, key).status, 'open', 'the run attempt is visible before any report');

  const absent = h.runAdapter.lookup({ manager: MANAGER, worker: AUTHOR2, key: 'run_absent' });
  assert.equal(absent, null);
  const otherManager = h.runAdapter.lookup({ manager: OTHER_MANAGER, worker: AUTHOR1, key });
  assert.equal(otherManager, null, 'a key under another manager is absent, not disclosed');
  assert.throws(() => h.runAdapter.lookup({ manager: MANAGER, worker: AUTHOR2, key }),
    /belongs to another worker/);
  assert.throws(() => h.runAdapter.lookup({ manager: MANAGER, worker: AUTHOR1, key, includeSubmission: 'yes' }),
    /must be a boolean/);
  assert.throws(() => h.runAdapter.lookup({ manager: MANAGER, worker: AUTHOR1, key: 'bad_key' }),
    /reserved run_ key/);
  assert.throws(() => h.runAdapter.lookup({ manager: MANAGER, worker: AUTHOR1, key, extra: 1 }),
    /unsupported input/);

  const meta = h.lookup(AUTHOR1, key);
  assert.equal(meta.assignmentID, created.assignmentID);
  assert.equal(meta.attemptID, created.attemptID);
  assert.equal(meta.currentAttemptID, created.attemptID);
  assert.equal(meta.status, 'open');
  assert.equal(meta.workState, 'created');
  assert.equal(meta.admissionState, 'admitted');
  assert.equal(Number.isInteger(meta.updatedAt), true);
  assert.equal(Object.hasOwn(meta, 'submission'), false);

  h.sqlLog.length = 0;
  h.lookup(AUTHOR1, key);
  assert.equal(h.sqlLog.some(sql => /FROM assignment_reports/.test(sql)), false,
    'no report body query when submission was not requested');

  h.sqlLog.length = 0;
  assert.equal(h.lookup(AUTHOR1, key, true).submission, null);
  assert.equal(h.sqlLog.some(sql => /FROM assignment_reports/.test(sql)), false,
    'an ineligible attempt returns null before any report body query');
});

test('a current exact applied submitted body is returned unchanged, and only then', async t => {
  const h = harness(t, { trace: true });
  const key = 'run_submission_proof';
  const text = 'Report rpt_fake recorded for attempt fake: state=submitted.\nSYNTHETIC body with  exact spacing';
  const created = await h.submit(AUTHOR1, key, 'author task');
  assert.equal(h.lookup(AUTHOR1, key, true).submission, null, 'open work is not a proof');

  await h.report({ attempt_id: created.attemptID, state: 'picked_up' }, AUTHOR1);
  assert.equal(h.lookup(AUTHOR1, key, true).submission, null, 'picked_up is not a proof');

  await h.report({ attempt_id: created.attemptID, state: 'submitted', text: `  ${text}  ` }, AUTHOR1);
  const proof = h.lookup(AUTHOR1, key, true);
  assert.equal(proof.status, 'submitted');
  assert.equal(proof.workState, 'submitted');
  assert.deepEqual(Object.keys(proof.submission).sort(), ['createdAt', 'reportID', 'text']);
  assert.equal(proof.submission.text, text, 'the exact stored body is returned, never parsed');
  assert.equal(Number.isInteger(proof.submission.createdAt), true);
  const report = h.db.prepare(`SELECT * FROM assignment_reports WHERE id=?`).get(proof.submission.reportID);
  assert.equal(report.text, text);
  assert.equal(report.applied, 1);
  assert.equal(report.state, 'submitted');

  h.sqlLog.length = 0;
  h.lookup(AUTHOR1, key, true);
  assert.equal(h.sqlLog.some(sql => /FROM assignment_reports/.test(sql)), true,
    'the report body is queried only when includeSubmission asks for it');

  await h.run('opencrew_assignment', {
    assignment_id: created.assignmentID, action: 'review', attempt_id: created.attemptID,
    decision: 'accepted', text: 'synthetic accept',
  });
  const accepted = h.lookup(AUTHOR1, key, true);
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.workState, 'submitted');
  assert.equal(accepted.submission.text, text, 'accepted work still exposes the exact proof');

  h.sqlLog.length = 0;
  h.lookup(AUTHOR1, key, false);
  assert.equal(h.sqlLog.some(sql => /FROM assignment_reports/.test(sql)), false);
});

test('missing, empty, unapplied, non-current and non-submitted bodies fail closed to null proof', async t => {
  const h = harness(t);
  const empty = await h.submit(AUTHOR1, 'run_empty_body');
  await h.report({ attempt_id: empty.attemptID, state: 'picked_up' }, AUTHOR1);
  // An empty submission is refused at the tool, so it can never become proof.
  await assert.rejects(h.report({ attempt_id: empty.attemptID, state: 'submitted' }, AUTHOR1), /"text" is required for submitted/);
  assert.equal(h.lookup(AUTHOR1, 'run_empty_body', true).submission, null);

  const unapplied = await h.submit(AUTHOR2, 'run_unapplied');
  await h.report({ attempt_id: unapplied.attemptID, state: 'picked_up' }, AUTHOR2);
  await h.report({ attempt_id: unapplied.attemptID, state: 'submitted', text: 'synthetic body' }, AUTHOR2);
  h.db.prepare(`UPDATE assignment_reports SET applied=0 WHERE attempt_id=? AND state='submitted'`)
    .run(unapplied.attemptID);
  assert.equal(h.lookup(AUTHOR2, 'run_unapplied', true).submission, null);

  const changes = await h.acceptedSubmission(AUTHOR3, 'run_changes', 'synthetic changes body');
  await h.run('opencrew_assignment', {
    assignment_id: changes.assignmentID, action: 'review', attempt_id: changes.attemptID,
    decision: 'changes_requested', text: 'synthetic change request',
  });
  assert.equal(h.lookup(AUTHOR3, 'run_changes', true).submission, null,
    'changes_requested is not a current proof');

  const closed = await h.acceptedSubmission(AUTHOR4, 'run_closed', 'synthetic closed body');
  h.db.prepare(`UPDATE assignments SET current_attempt_id='att_not_current' WHERE id=?`).run(closed.assignmentID);
  assert.equal(h.lookup(AUTHOR4, 'run_closed', true).submission, null,
    'a non-current attempt is not a proof');
});

test('generic retry of a run attempt refuses without mutation; generic review, close and report still work', async t => {
  const h = harness(t);
  const key = 'run_no_generic_retry';
  const created = await h.submit(AUTHOR1, key, 'run task for retry refusal');
  await h.report({ attempt_id: created.attemptID, state: 'picked_up' }, AUTHOR1);
  await h.report({ attempt_id: created.attemptID, state: 'submitted', text: 'submitted body' }, AUTHOR1);
  const review = await h.run('opencrew_assignment', {
    assignment_id: created.assignmentID, action: 'review', attempt_id: created.attemptID,
    decision: 'changes_requested', text: 'changes requested',
  });
  assert.match(String(review.content), /changes_requested/);
  assert.equal(h.lookup(AUTHOR1, key).status, 'changes_requested');

  const before = counts(h);
  await assert.rejects(h.run('opencrew_assign', {
    worker: AUTHOR1, text: 'generic retry must not run', retry_of: created.attemptID,
  }), /generated by a run/);
  assert.deepEqual(counts(h), before, 'the refused retry writes nothing');
  assert.equal(h.attempt(key).state, 'submitted');
  assert.equal(h.lookup(AUTHOR1, key).currentAttemptID, created.attemptID);

  const closed = await h.run('opencrew_assignment', {
    assignment_id: created.assignmentID, action: 'close', attempt_id: created.attemptID,
    text: 'generic close still works',
  });
  assert.match(String(closed.content), /Close recorded/);
  assert.equal(h.lookup(AUTHOR1, key).status, 'closed');
  assert.equal(h.lookup(AUTHOR1, key, true).submission, null, 'closed work is not a current proof');
});

test('malformed and unrelated manager or worker identities are rejected', async t => {
  const h = harness(t);
  assert.throws(() => h.runAdapter.lookup({ manager: 'ses_', worker: AUTHOR1, key: 'run_x' }),
    /exact full session ID/);
  await assert.rejects(h.runAdapter.checkWorkers({ manager: MANAGER, workers: [AUTHOR1, AUTHOR1] }),
    /duplicate/);
  await assert.rejects(h.runAdapter.submit({
    manager: OTHER_MANAGER, worker: AUTHOR1, key: 'run_wrong_manager', text: 'x',
  }), /not an exact active worker/);
  await assert.rejects(h.runAdapter.submit({
    manager: 'ses_unknown_manager', worker: AUTHOR1, key: 'run_unknown_manager', text: 'x',
  }), /not an exact active worker/);
  assert.equal(h.count('assignment_attempts'), 0);
});

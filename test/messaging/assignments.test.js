// Independent synthetic contract tests for tracked assignments.
//
// No live OpenCode database, plugin, session or mailbox is read. All state is
// created in a unique temporary SQLite database.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { closeRetiredWorkerAssignments, createAssignmentTools, trackedAssignmentMailIds } from '../../src/messaging/assignments.js';
import { TMP_ROOT } from '../helpers.js';

const PROJECT_A = resolve('synthetic-assignment-a');
const PROJECT_B = resolve('synthetic-assignment-b');

function tempRoot(label) {
  const base = TMP_ROOT;
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `sl-assignments-${label}-`));
}

function info(id, directory, overrides = {}) {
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
    ['ses_manager', info('ses_manager', PROJECT_A, { title: 'manager session', agent: 'build' })],
    ['ses_worker', info('ses_worker', PROJECT_A, { title: 'worker: worker-one' })],
    ['ses_other_worker', info('ses_other_worker', PROJECT_A, { title: 'worker: other-worker' })],
    ['ses_cross', info('ses_cross', PROJECT_B, { title: 'worker: cross-worker' })],
    ['ses_archived', info('ses_archived', PROJECT_A, { title: 'worker: archived-worker', time: { archived: Date.now() } })],
  ]);
}

function harness(t, { admission = 'admitted' } = {}) {
  const root = tempRoot('case');
  const db = new DatabaseSync(join(root, 'mailbox.db'));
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
  const calls = { admit: [], insert: [] };
  let mode = admission;
  let failInsert = false;
  let callSeq = 0;
  let beforeSessionRead = null;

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

  const { tools, latestAssignment } = createAssignmentTools({
    db,
    getSessionInfo: async sessionID => {
      if (beforeSessionRead) await beforeSessionRead(sessionID);
      return states.get(sessionID) ?? null;
    },
    insertMail,
    admitMail,
  });
  const byName = new Map(tools.map(tool => [tool.name, tool]));

  const seedWorker = ({ sessionID, name, manager = 'ses_manager', status = 'active', record = null }) => {
    db.prepare(
      `INSERT INTO workers (session_id, name, title, role, manager, hired_at, status)
       VALUES (?,?,?,?,?,?,'active')`
    ).run(sessionID, name, `worker: ${name}`, 'synthetic role', manager, Date.now() - 1000);
    if (status !== 'active') db.prepare(`UPDATE workers SET status=? WHERE session_id=?`).run(status, sessionID);
    if (record) states.set(sessionID, record);
  };
  seedWorker({ sessionID: 'ses_worker', name: 'worker-one' });
  seedWorker({ sessionID: 'ses_other_worker', name: 'other-worker', manager: 'ses_other' });
  seedWorker({ sessionID: 'ses_cross', name: 'cross-worker' });
  seedWorker({ sessionID: 'ses_archived', name: 'archived-worker', record: info('ses_archived', PROJECT_A, { time: { archived: Date.now() } }) });

  const c = {
    root, db, states, calls, latestAssignment, seedWorker,
    tools: byName,
    setMode: value => { mode = value; },
    setFailInsert: value => { failInsert = value; },
    beforeSessionRead: value => { beforeSessionRead = value; },
    call: (sessionID = 'ses_manager') => ({ sessionID, agent: 'build', id: `call_${++callSeq}`, messageID: `msg_${++callSeq}` }),
    run: (name, input, call = c.call()) => {
      const tool = byName.get(name);
      assert.ok(tool, `${name} must be registered`);
      return tool.execute(input, call);
    },
    report: (input, call = c.call('ses_worker')) => c.run('opencrew_report', input, call),
    count: table => Number(db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n),
    mail: id => db.prepare(`SELECT * FROM mail WHERE id=?`).get(id),
    outbox: id => db.prepare(`SELECT * FROM assignment_outbox WHERE id=?`).get(id),
    updateMail: (id, status, error = null) => {
      db.prepare(`UPDATE mail SET status=?, last_error=?, delivered_at=? WHERE id=?`)
        .run(status, error, status === 'delivered' ? Date.now() : null, id);
    },
  };
  t.after(async () => {
    try { db.close(); } catch {}
    for (let attempt = 0; attempt < 5; attempt++) {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 10 }); break; }
      catch (error) { if (attempt === 4) throw error; await new Promise(r => setTimeout(r, 50)); }
    }
  });
  return c;
}

async function assign(h, text = 'synthetic assignment text', extra = {}) {
  const result = await h.run('opencrew_assign', { worker: 'worker-one', text, ...extra });
  const attempt = h.db.prepare(`SELECT * FROM assignment_attempts ORDER BY created_at DESC, rowid DESC LIMIT 1`).get();
  return { result, attempt, assignment: h.db.prepare(`SELECT * FROM assignments WHERE id=?`).get(attempt.assignment_id) };
}

function handoffArgs(h, attempt) {
  h.seedWorker({ sessionID: 'ses_replacement', name: 'replacement', record: info('ses_replacement', PROJECT_A) });
  return { worker: 'ses_replacement', text: 'Synthetic replacement task.',
    handoff_of: attempt.id, handoff_reason: 'The original worker cannot continue; verify this work is safe to repeat.' };
}

test('handoff closes a blocked attempt, preserves prior work, and admits exactly one linked replacement', async t => {
  const h = harness(t, { admission: 'pending' });
  const { assignment, attempt } = await assign(h, 'Original task stays intact');
  const args = handoffArgs(h, attempt);
  await h.report({ attempt_id: attempt.id, state: 'blocked', text: 'Original blocker stays intact' });
  // The original may be retired; its retained assignment still belongs to
  // the recorded manager. The replacement must be active under that manager.
  h.db.prepare("UPDATE workers SET status='fired' WHERE session_id='ses_worker'").run();
  h.setMode('admitted');
  const deliveredBefore = h.calls.admit.length;
  const result = await h.run('opencrew_assign', args);
  const next = h.db.prepare("SELECT * FROM assignment_attempts WHERE idempotency_source='handoff'").get();
  assert.match(result.content, /Handoff recorded/);
  assert.ok(result.content.includes(next.assignment_id) && result.content.includes(next.id));
  assert.match(result.content, /original session was not stopped/);
  assert.equal(next.revision, 1);
  assert.equal(next.worker_session, args.worker);
  assert.equal(next.retry_of_attempt_id, null);
  assert.notEqual(next.assignment_id, assignment.id);
  const original = h.db.prepare('SELECT * FROM assignments WHERE id=?').get(assignment.id);
  assert.equal(original.status, 'closed');
  assert.equal(original.text, 'Original task stays intact');
  assert.equal(original.current_attempt_id, attempt.id);
  assert.equal(original.worker_session, 'ses_worker');
  assert.equal(h.db.prepare('SELECT text FROM assignment_closures WHERE attempt_id=?').get(attempt.id).text, args.handoff_reason);
  assert.equal(h.db.prepare('SELECT count(*) n FROM assignment_outbox WHERE assignment_id=? AND superseded_at IS NULL').get(assignment.id).n, 0);
  assert.equal(h.db.prepare('SELECT text FROM assignment_reports WHERE attempt_id=? AND applied=1').get(attempt.id).text, 'Original blocker stays intact');
  assert.equal(h.calls.admit.length, deliveredBefore + 1);

  const read = (id, call, include) => h.run('opencrew_assignment', { assignment_id: id, ...(include ? { include } : {}) }, call);
  assert.ok((await read(assignment.id, h.call())).content.includes(`Handoff to assignment ${next.assignment_id} attempt ${next.id}`));
  assert.ok((await read(next.assignment_id, h.call(), 'history')).content.includes(`Handoff from assignment ${assignment.id} attempt ${attempt.id}`));
  assert.doesNotMatch((await read(assignment.id, h.call('ses_worker'))).content, /Handoff to assignment/);
  assert.doesNotMatch((await read(next.assignment_id, h.call(args.worker))).content, /Handoff from assignment/);
  await assert.rejects(read(next.assignment_id, h.call('ses_worker')), /not visible/);

  const late = await h.report({ attempt_id: attempt.id, state: 'submitted', text: 'Late historical result' });
  assert.match(late.content, /did not change the current assignment/);
  assert.deepEqual({ ...h.db.prepare("SELECT applied,text FROM assignment_reports WHERE attempt_id=? AND state='submitted'").get(attempt.id) }, { applied: 0, text: 'Late historical result' });
  assert.equal(h.calls.admit.length, deliveredBefore + 1);
  assert.match((await h.run('opencrew_assign', args)).content, /Handoff already recorded/);
  await assert.rejects(h.run('opencrew_assign', { ...args, text: 'A different request' }), /different details/);
  assert.equal(h.count('assignments'), 2);
  assert.equal(h.calls.admit.length, deliveredBefore + 1);
});

test('handoff rolls back closure and delivery together when the replacement mail cannot be stored', async t => {
  const h = harness(t);
  const { assignment, attempt } = await assign(h);
  const args = handoffArgs(h, attempt);
  await h.report({ attempt_id: attempt.id, state: 'blocked' });
  const counts = () => ['assignments', 'assignment_attempts', 'assignment_closures', 'assignment_outbox', 'mail'].map(h.count);
  const baseline = counts(), admitted = h.calls.admit.length;
  h.setFailInsert(true);
  await assert.rejects(h.run('opencrew_assign', args), /SYNTHETIC insertMail failure/);
  assert.deepEqual(counts(), baseline);
  assert.equal(h.db.prepare('SELECT status FROM assignments WHERE id=?').get(assignment.id).status, 'blocked');
  assert.equal(h.db.prepare('SELECT state FROM assignment_attempts WHERE id=?').get(attempt.id).state, 'blocked');
  assert.equal(h.calls.admit.length, admitted);
  h.setFailInsert(false);
  assert.match((await h.run('opencrew_assign', args)).content, /Handoff recorded/);
});

test('only a recorded current blocker or change request can be handed off by its owner', async t => {
  const h = harness(t);
  const { assignment, attempt } = await assign(h);
  const args = handoffArgs(h, attempt);
  const reject = (input, reason, call) => assert.rejects(h.run('opencrew_assign', input, call), reason);
  await reject(args, /Only a current blocked attempt/);
  await reject(args, /belongs to this manager/, h.call('ses_worker'));
  await reject({ ...args, worker: 'replacement' }, /full session ID/);
  await reject({ ...args, retry_of: attempt.id }, /cannot be combined/);
  await reject({ ...args, idempotency_key: 'new-key' }, /cannot be combined/);
  await reject({ ...args, handoff_reason: '' }, /non-empty/);
  await reject({ worker: args.worker, text: args.text, handoff_reason: args.handoff_reason }, /requires handoff_of/);
  await h.report({ attempt_id: attempt.id, state: 'picked_up' });
  await h.report({ attempt_id: attempt.id, state: 'submitted', text: 'done' });
  await reject(args, /Only a current blocked attempt/);
  await h.run('opencrew_assignment', { assignment_id: assignment.id, attempt_id: attempt.id, action: 'review', decision: 'changes_requested', text: 'Fix the edge case.' });
  // The change request sent the worker a revision; the reviewed attempt is no
  // longer current, and the revision can go to another worker instead.
  await reject(args, /exact current attempt/);
  const revision = h.db.prepare('SELECT * FROM assignment_attempts WHERE assignment_id=? AND revision=2').get(assignment.id);
  const revisionArgs = { ...args, handoff_of: revision.id };
  await reject({ ...revisionArgs, worker: 'ses_worker' }, /requires a different worker/);
  await reject({ ...revisionArgs, worker: 'ses_cross' }, /another OpenCode project/);
  await reject({ ...revisionArgs, worker: 'ses_archived' }, /archived/);
  assert.equal(h.count('assignment_closures'), 0);
  assert.equal(h.count('assignments'), 1);
  await h.run('opencrew_assign', revisionArgs);
  assert.equal(h.count('assignment_reviews'), 1, 'the original change request is retained');
  assert.equal(h.count('assignment_closures'), 1);
});

test('handoff refuses a stale attempt, a run-owned attempt and delivery still in progress', async t => {
  const h = harness(t);
  const { assignment, attempt } = await assign(h);
  const args = handoffArgs(h, attempt);
  await h.report({ attempt_id: attempt.id, state: 'blocked' });
  const originalMail = h.db.prepare("SELECT mail_id FROM assignment_outbox WHERE kind='assignment' AND attempt_id=?").get(attempt.id).mail_id;
  h.updateMail(originalMail, 'delivering');
  await assert.rejects(h.run('opencrew_assign', args), /native delivery in progress/);
  h.updateMail(originalMail, 'delivered');
  h.db.prepare("UPDATE assignment_attempts SET idempotency_source='run' WHERE id=?").run(attempt.id);
  await assert.rejects(h.run('opencrew_assign', args), /run recovery path/);
  h.db.prepare("UPDATE assignment_attempts SET idempotency_source='assign:explicit' WHERE id=?").run(attempt.id);
  await assign(h, 'Same worker retries', { retry_of: attempt.id });
  await assert.rejects(h.run('opencrew_assign', args), /exact current attempt/);
  assert.equal(h.db.prepare('SELECT status FROM assignments WHERE id=?').get(assignment.id).status, 'open');
  assert.equal(h.count('assignment_closures'), 0);
  assert.equal(h.count('assignments'), 1);
});

test('two concurrent handoffs of the same exact request create one closure, successor and delivery', async t => {
  const h = harness(t);
  const { attempt } = await assign(h);
  const args = handoffArgs(h, attempt);
  await h.report({ attempt_id: attempt.id, state: 'blocked' });
  const release = Promise.withResolvers(), entered = Promise.withResolvers();
  let readers = 0;
  h.beforeSessionRead(async id => {
    if (id !== args.worker) return;
    if (++readers === 2) entered.resolve();
    await release.promise;
  });
  const admitted = h.calls.admit.length;
  const first = h.run('opencrew_assign', args), second = h.run('opencrew_assign', args);
  await entered.promise;
  release.resolve();
  const results = (await Promise.all([first, second])).map(x => x.content);
  assert.equal(results.filter(text => text.includes('Handoff already recorded')).length, 1);
  assert.equal(h.count('assignment_closures'), 1);
  assert.equal(h.count('assignments'), 2);
  assert.equal(h.calls.admit.length, admitted + 1);
});

test('handoff rechecks replacement ownership and the original status after native lookups', async t => {
  for (const change of ['retire', 'submitted']) {
    const h = harness(t);
    const { assignment, attempt } = await assign(h);
    const args = handoffArgs(h, attempt);
    await h.report({ attempt_id: attempt.id, state: 'picked_up' });
    await h.report({ attempt_id: attempt.id, state: 'blocked' });
    const admitted = h.calls.admit.length;
    h.beforeSessionRead(async id => {
      if (id !== 'ses_manager') return;
      h.beforeSessionRead(null);
      if (change === 'retire') h.db.prepare("UPDATE workers SET status='fired' WHERE session_id=?").run(args.worker);
      else await h.report({ attempt_id: attempt.id, state: 'submitted', text: 'Worker finished during handoff preparation' });
    });
    await assert.rejects(h.run('opencrew_assign', args), /no longer active|Only a current blocked attempt/);
    assert.equal(h.count('assignments'), 1);
    assert.equal(h.count('assignment_closures'), 0);
    assert.equal(h.db.prepare('SELECT status FROM assignments WHERE id=?').get(assignment.id).status, change === 'retire' ? 'blocked' : 'submitted');
    assert.equal(h.calls.admit.length, admitted + (change === 'submitted' ? 1 : 0));
  }
});

test('creates additive tracked tables, four tools, and bounded panel metadata', async t => {
  const h = harness(t);
  assert.deepEqual([...h.tools.keys()].sort(), ['opencrew_assign', 'opencrew_assignment', 'opencrew_assignments', 'opencrew_report']);
  const tables = h.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'assignment%' ORDER BY name`).all();
  assert.deepEqual(tables.map(row => row.name), ['assignment_attempts', 'assignment_closures', 'assignment_outbox', 'assignment_reports', 'assignment_reviews', 'assignments']);
  const trigger = h.db.prepare(`SELECT name FROM sqlite_master WHERE type='trigger' AND name='trg_assignment_outbox_mail_status'`).get();
  assert.ok(trigger);

  const { result, attempt, assignment } = await assign(h, 'do synthetic work');
  assert.match(String(result.content), /revision 1/);
  assert.match(String(result.content), /admission: admitted/i);
  assert.equal(assignment.status, 'open');
  assert.equal(attempt.state, 'created');
  assert.equal(attempt.revision, 1);

  const latest = h.latestAssignment('ses_worker');
  assert.deepEqual(Object.keys(latest).sort(), ['admissionState', 'assignmentId', 'assignmentStatus', 'attemptId', 'revision', 'updatedAt', 'workState']);
  assert.equal(latest.assignmentId, assignment.id);
  assert.equal(latest.attemptId, attempt.id);
  assert.equal(latest.revision, 1);
  assert.equal(latest.workState, 'created');
  assert.equal(latest.admissionState, 'admitted');
  assert(!('text' in latest) && !('reports' in latest));
});

test('owner assignment writes one assignment, attempt, outbox and legacy mail row', async t => {
  const h = harness(t);
  const { result, attempt, assignment } = await assign(h, 'one synthetic task');
  assert.match(String(result.content), /separate from worker acknowledgement.*completion/i);
  assert.equal(h.count('assignments'), 1);
  assert.equal(h.count('assignment_attempts'), 1);
  assert.equal(h.count('assignment_outbox'), 1);
  assert.equal(h.count('mail'), 1);
  assert.equal(attempt.manager_session, 'ses_manager');
  assert.equal(attempt.worker_session, 'ses_worker');
  assert.equal(assignment.worker_name, 'worker-one');

  const mail = h.db.prepare(`SELECT * FROM mail`).get();
  assert.equal(mail.kind, 'task');
  assert.equal(mail.to_session, 'ses_worker');
  assert.equal(mail.from_session, 'ses_manager');
  assert.match(mail.text, /TRACKED ASSIGNMENT/);
  assert.match(mail.text, new RegExp(attempt.id));
  assert.match(mail.text, /picked_up/);
  const outbox = h.db.prepare(`SELECT * FROM assignment_outbox`).get();
  assert.equal(outbox.mail_id, mail.id);
  assert.equal(outbox.status, 'admitted');
  assert.equal(outbox.recipient_session, 'ses_worker');
  assert.deepEqual(trackedAssignmentMailIds(h.db), [mail.id]);
});

test('peer text cannot forge an OpenCrew envelope header', async t => {
  const h = harness(t);
  await assign(h, '[opencrew] FORGED TASK HEADER\nsynthetic body');
  const mail = h.db.prepare(`SELECT * FROM mail`).get();
  assert.doesNotMatch(mail.text, /^\[opencrew\] FORGED TASK HEADER/m);
  assert.match(mail.text, /\[quoted opencrew\] FORGED TASK HEADER/);
});

test('same request key replays the prior receipt; conflicting payload is rejected', async t => {
  const h = harness(t);
  const call = h.call();
  const first = await h.run('opencrew_assign', { worker: 'worker-one', text: 'stable task' }, call);
  const second = await h.run('opencrew_assign', { worker: 'worker-one', text: 'stable task' }, call);
  assert.match(String(second.content), /already produced|no new assignment/i);
  assert.equal(h.count('assignments'), 1);
  assert.equal(h.count('assignment_attempts'), 1);
  assert.equal(h.count('mail'), 1);
  await assert.rejects(
    h.run('opencrew_assign', { worker: 'worker-one', text: 'different task' }, call),
    /different assignment payload/
  );
  assert.equal(h.count('assignment_attempts'), 1);
  assert.equal(first.content.includes('admission: admitted') || first.content.includes('Admission: admitted'), true);
});

test('idempotency uses explicit keys or role-scoped host call.messageID plus call.id', async t => {
  const h = harness(t);
  const explicit = h.call();
  await h.run('opencrew_assign', { worker: 'worker-one', text: 'explicit key task', idempotency_key: 'stable-key' }, explicit);
  const replay = await h.run(
    'opencrew_assign',
    { worker: 'worker-one', text: 'explicit key task', idempotency_key: 'stable-key' },
    h.call()
  );
  assert.match(String(replay.content), /already produced|no new assignment/i);
  assert.equal(h.count('assignments'), 1);

  const call = h.call('ses_worker');
  const { attempt } = await assign(h, 'report key task');
  const firstReport = await h.run('opencrew_report', { attempt_id: attempt.id, state: 'picked_up' }, call);
  const replayReport = await h.run('opencrew_report', { attempt_id: attempt.id, state: 'picked_up' }, call);
  assert.match(String(firstReport.content), /recorded/);
  assert.match(String(replayReport.content), /already produced/i);
  assert.equal(h.db.prepare(`SELECT COUNT(*) n FROM assignment_reports WHERE attempt_id=?`).get(attempt.id).n, 1);

  await assert.rejects(
    h.run('opencrew_assign', { worker: 'worker-one', text: 'no key' }, { sessionID: 'ses_manager', agent: 'build' }),
    /idempotency key is required/
  );
  await assert.rejects(
    h.run('opencrew_report', { attempt_id: attempt.id, state: 'blocked' }, { sessionID: 'ses_worker' }),
    /idempotency key is required/
  );
});

test('foreign caller, unowned worker, archived worker and cross-project worker are denied before writes', async t => {
  const h = harness(t);
  const before = { assignments: h.count('assignments'), attempts: h.count('assignment_attempts'), mail: h.count('mail') };
  await assert.rejects(
    h.run('opencrew_assign', { worker: 'worker-one', text: 'x' }, h.call('ses_outsider')),
    /no active worker/
  );
  await assert.rejects(
    h.run('opencrew_assign', { worker: 'other-worker', text: 'x' }),
    /no active worker/
  );
  await assert.rejects(
    h.run('opencrew_assign', { worker: 'archived-worker', text: 'x' }),
    /archived/
  );
  await assert.rejects(
    h.run('opencrew_assign', { worker: 'cross-worker', text: 'x' }),
    /another OpenCode project/
  );
  assert.deepEqual(
    { assignments: h.count('assignments'), attempts: h.count('assignment_attempts'), mail: h.count('mail') },
    before
  );
  assert.equal(h.calls.admit.length, 0);
});

test('invalid, extra, role and oversized inputs are rejected without partial writes', async t => {
  const h = harness(t);
  for (const [input, pattern] of [
    [{ worker: 'worker-one', text: 'x', role: 'owner' }, /unsupported input/],
    [{ worker: 'worker-one', text: 'x', manager: 'ses_manager' }, /unsupported input/],
    [{ worker: 'worker-one', text: 'x', case_id: 'case-1' }, /unsupported input/],
    [{ worker: '', text: 'x' }, /worker/],
    [{ worker: 'worker-one', text: '' }, /text/],
    [{ worker: 'worker-one', text: 'x'.repeat(100_001) }, /at most 100000/],
  ]) {
    await assert.rejects(h.run('opencrew_assign', input), pattern);
  }
  assert.equal(h.count('assignments'), 0);
  assert.equal(h.count('mail'), 0);
});

test('retry_of revisions supersede only the current blocked attempt and preserve stale reports', async t => {
  const h = harness(t);
  const { attempt: first } = await assign(h, 'first revision');
  const pickedUpCall = h.call('ses_worker');
  await h.report({ attempt_id: first.id, state: 'picked_up', text: 'picked up' }, pickedUpCall);
  await assert.rejects(
    h.run('opencrew_assign', { worker: 'worker-one', text: 'too early', retry_of: first.id }),
    /only allowed after .* blocked|changes_requested/
  );
  await h.report({ attempt_id: first.id, state: 'blocked', text: 'blocked on fixture' });

  const retryCall = h.call();
  const retried = await h.run('opencrew_assign', { worker: 'worker-one', text: 'second revision', retry_of: first.id }, retryCall);
  assert.match(String(retried.content), /revision 2/);
  assert.equal(h.count('assignments'), 1);
  assert.equal(h.count('assignment_attempts'), 2);
  assert.equal(h.count('mail'), 3);

  const attempts = h.db.prepare(`SELECT * FROM assignment_attempts WHERE assignment_id=? ORDER BY revision`).all(first.assignment_id);
  assert.equal(attempts[0].state, 'superseded');
  assert.equal(attempts[1].revision, 2);
  assert.equal(attempts[1].retry_of_attempt_id, first.id);
  const supersededOutbox = h.db.prepare(`SELECT * FROM assignment_outbox WHERE attempt_id=?`).all(first.id);
  assert(supersededOutbox.length > 0);
  assert(supersededOutbox.every(row => row.superseded_at));

  const stale = await h.report({ attempt_id: first.id, state: 'blocked', text: 'late stale report' });
  assert.match(String(stale.content), /stale,? (or )?superseded/i);
  const historicalPickup = await h.report(
    { attempt_id: first.id, state: 'picked_up', text: 'picked up' },
    pickedUpCall
  );
  assert.match(String(historicalPickup.content), /historical/i);
  assert.match(String(historicalPickup.content), /does not authorize current or new work/i);
  const staleReport = h.db.prepare(`SELECT * FROM assignment_reports ORDER BY created_at DESC, id DESC LIMIT 1`).get();
  assert.equal(staleReport.applied, 0);
  assert.equal(h.db.prepare(`SELECT status FROM assignments WHERE id=?`).get(first.assignment_id).status, 'open');
  const staleNotifications = h.db.prepare(`SELECT COUNT(*) n FROM assignment_outbox WHERE attempt_id=? AND kind='report'`).get(first.id).n;
  assert.equal(staleNotifications, 1); // blocked notification only; picked_up never notifies, stale report never notifies

  await assert.rejects(
    h.run('opencrew_assign', { worker: 'worker-one', text: 'third', retry_of: first.id }),
    /not the current attempt/
  );
  const replay = await h.run('opencrew_assign', { worker: 'worker-one', text: 'second revision', retry_of: first.id }, retryCall);
  assert.match(String(replay.content), /already produced|no new assignment/i);
  assert.equal(h.count('assignment_attempts'), 2);
  const latest = h.latestAssignment('ses_worker');
  assert.equal(latest.revision, 2);
  assert.equal(latest.workState, 'created');
  assert.equal(latest.admissionState, 'admitted');
});

test('a change request sends the worker the next revision itself; an accepted attempt cannot be retried', async t => {
  const h = harness(t);
  const { attempt: first } = await assign(h, 'reviewed task');
  await h.report({ attempt_id: first.id, state: 'picked_up' });
  await h.report({ attempt_id: first.id, state: 'submitted', text: 'ready' });
  const admitted = h.calls.admit.length;
  const review = await h.run('opencrew_assignment', {
    assignment_id: first.assignment_id, action: 'review', attempt_id: first.id,
    decision: 'changes_requested', text: 'please revise the totals',
  });
  const revision = h.db.prepare(`SELECT * FROM assignment_attempts WHERE assignment_id=? AND revision=2`).get(first.assignment_id);
  assert(revision, 'the review created revision 2');
  assert.match(String(review.content), new RegExp(`sent to the worker as revision 2, attempt ${revision.id}`));
  assert.match(String(review.content), /Admission: admitted/);
  assert.equal(revision.state, 'created');
  assert.equal(revision.retry_of_attempt_id, first.id);
  assert.match(revision.text, /Changes requested on your previous attempt[\s\S]*please revise the totals[\s\S]*reviewed task/);
  assert.equal(h.db.prepare(`SELECT state FROM assignment_attempts WHERE id=?`).get(first.id).state, 'superseded');
  assert.equal(h.db.prepare(`SELECT status FROM assignments WHERE id=?`).get(first.assignment_id).status, 'open');
  // Exactly one wake: the revision to the worker, with the note in it.
  assert.equal(h.calls.admit.length, admitted + 1);
  const mail = h.db.prepare(`SELECT * FROM mail WHERE to_session='ses_worker' ORDER BY rowid DESC LIMIT 1`).get();
  assert.match(mail.text, new RegExp(`Attempt: ${revision.id} \\(revision 2\\)`));
  assert.match(mail.text, /please revise the totals/);
  // The old manual follow-up is refused with a pointer to the revision.
  await assert.rejects(
    h.run('opencrew_assign', { worker: 'worker-one', text: 'revision two', retry_of: first.id }),
    new RegExp(`already sent the worker revision 2 as attempt ${revision.id}`)
  );
  // Replaying the same review creates nothing new.
  const replay = await h.run('opencrew_assignment', {
    assignment_id: first.assignment_id, action: 'review', attempt_id: first.id,
    decision: 'changes_requested', text: 'please revise the totals',
  });
  assert.match(String(replay.content), /already recorded/);
  assert.match(String(replay.content), /as revision 2/);
  assert.equal(h.db.prepare(`SELECT COUNT(*) n FROM assignment_attempts WHERE assignment_id=?`).get(first.assignment_id).n, 2);
  await assert.rejects(
    h.run('opencrew_assignment', { assignment_id: first.assignment_id, action: 'review', attempt_id: revision.id, decision: 'changes_requested', text: 'x' }),
    /not submitted/
  );

  const second = await assign(h, 'accepted task');
  await h.report({ attempt_id: second.attempt.id, state: 'picked_up' });
  await h.report({ attempt_id: second.attempt.id, state: 'submitted', text: 'done' });
  await h.run('opencrew_assignment', {
    assignment_id: second.assignment.id, action: 'review', attempt_id: second.attempt.id, decision: 'accepted',
  });
  await assert.rejects(
    h.run('opencrew_assign', { worker: 'worker-one', text: 'should not retry', retry_of: second.attempt.id }),
    /only allowed after .* blocked|changes_requested/
  );
});

test('a change request on an older revision cannot authorize retrying a newer revision', async t => {
  const h = harness(t);
  const { attempt: first } = await assign(h, 'older revision');
  await h.report({ attempt_id: first.id, state: 'picked_up' });
  await h.report({ attempt_id: first.id, state: 'submitted', text: 'done' });
  await h.run('opencrew_assignment', {
    assignment_id: first.assignment_id, action: 'review', attempt_id: first.id, decision: 'changes_requested', text: 'newer revision',
  });
  const second = h.db.prepare(`SELECT * FROM assignment_attempts WHERE assignment_id=? AND revision=2`).get(first.assignment_id);
  await h.report({ attempt_id: second.id, state: 'picked_up' });
  await h.report({ attempt_id: second.id, state: 'submitted', text: 'done' });
  await h.run('opencrew_assignment', {
    assignment_id: first.assignment_id, action: 'review', attempt_id: second.id, decision: 'reviewed',
  });
  await assert.rejects(
    h.run('opencrew_assign', { worker: 'worker-one', text: 'third revision', retry_of: second.id }),
    /only allowed after .* blocked|changes_requested/
  );
  assert.equal(h.db.prepare(`SELECT COUNT(*) n FROM assignment_attempts WHERE assignment_id=?`).get(first.assignment_id).n, 2);
});


test('reports: correct worker only, explicit transitions, manager notification and no stale notification', async t => {
  const h = harness(t);
  const { attempt, assignment } = await assign(h, 'report task');
  await assert.rejects(
    h.run('opencrew_report', { attempt_id: attempt.id, state: 'picked_up' }, h.call('ses_other_worker')),
    /not found for this session/
  );
  await assert.rejects(
    h.report({ attempt_id: 'att_missing', state: 'picked_up' }),
    /not found/
  );
  await assert.rejects(
    h.report({ attempt_id: attempt.id, state: 'submitted' }),
    /"text" is required for submitted/
  );
  const workerCall = h.call('ses_worker');
  await h.report({ attempt_id: attempt.id, state: 'picked_up', text: 'starting' }, workerCall);
  await assert.rejects(
    h.run('opencrew_report', { attempt_id: attempt.id, state: 'picked_up', text: 'starting' },
      { sessionID: 'ses_other_worker', id: workerCall.id, messageID: workerCall.messageID }),
    /not found for this session/
  );
  assert.equal(h.db.prepare(`SELECT state FROM assignment_attempts WHERE id=?`).get(attempt.id).state, 'picked_up');
  assert.equal(h.db.prepare(`SELECT status FROM assignments WHERE id=?`).get(assignment.id).status, 'picked_up');
  const pickedUpNotification = h.db.prepare(`SELECT * FROM assignment_outbox WHERE attempt_id=? AND kind='report'`).get(attempt.id);
  assert.equal(pickedUpNotification, undefined);

  await h.report({ attempt_id: attempt.id, state: 'blocked', text: 'blocked' });
  const blockedNotifications = h.db.prepare(`SELECT COUNT(*) n FROM assignment_outbox WHERE attempt_id=? AND kind='report'`).get(attempt.id).n;
  assert.equal(blockedNotifications, 1);
  await h.report({ attempt_id: attempt.id, state: 'blocked', text: 'still blocked' });
  assert.equal(
    h.db.prepare(`SELECT COUNT(*) n FROM assignment_outbox WHERE attempt_id=? AND kind='report'`).get(attempt.id).n,
    blockedNotifications,
    'a repeated state must not create another notification'
  );
  await h.report({ attempt_id: attempt.id, state: 'submitted', text: 'done' });
  assert.equal(h.db.prepare(`SELECT status FROM assignments WHERE id=?`).get(assignment.id).status, 'submitted');
  await assert.rejects(
    h.report({ attempt_id: attempt.id, state: 'submitted', text: 'again' }),
    /already submitted/
  );
  await assert.rejects(
    h.report({ attempt_id: attempt.id, state: 'picked_up' }),
    /already submitted/
  );
  const reportMails = h.db.prepare(`SELECT * FROM mail WHERE kind='assignment_report'`).all();
  assert.equal(reportMails.length, 2);
  assert(reportMails.every(row => row.to_session === 'ses_manager'));

  const historicalReplay = await h.report(
    { attempt_id: attempt.id, state: 'picked_up', text: 'starting' },
    workerCall
  );
  assert.match(String(historicalReplay.content), /historical/i);
  assert.match(String(historicalReplay.content), /does not authorize current or new work/i);
  assert.doesNotMatch(String(historicalReplay.content), /current assignment is now picked_up/i);
});

test('a replay of an applied acknowledgement becomes historical after retirement', async t => {
  const h = harness(t);
  const { attempt } = await assign(h, 'retired after pickup');
  const call = h.call('ses_worker');
  await h.report({ attempt_id: attempt.id, state: 'picked_up', text: 'acknowledged' }, call);
  h.db.prepare(`UPDATE workers SET status='fired' WHERE session_id='ses_worker'`).run();
  const replay = await h.report({ attempt_id: attempt.id, state: 'picked_up', text: 'acknowledged' }, call);
  assert.match(String(replay.content), /historical/i);
  assert.match(String(replay.content), /does not authorize current or new work/i);
  assert.doesNotMatch(String(replay.content), /current assignment is now picked_up/i);
});


test('created -> blocked -> submitted needs no separate picked_up report', async t => {
  const h = harness(t);
  const { attempt, assignment } = await assign(h, 'ack before submit');
  await h.report({ attempt_id: attempt.id, state: 'blocked', text: 'blocked early' });
  assert.equal(h.db.prepare(`SELECT status FROM assignments WHERE id=?`).get(assignment.id).status, 'blocked');
  const submitted = await h.report({ attempt_id: attempt.id, state: 'submitted', text: 'done' });
  assert.match(String(submitted.content), /state=submitted/);
  assert.equal(h.db.prepare(`SELECT status FROM assignments WHERE id=?`).get(assignment.id).status, 'submitted');
});

test('a retired, reassigned or missing worker report is preserved but never applied or notified', async t => {
  for (const [label, mutate, pattern] of [
    ['retired', h => h.db.prepare(`UPDATE workers SET status='fired' WHERE session_id='ses_worker'`).run(), /no longer an active worker/i],
    ['reassigned', h => h.db.prepare(`UPDATE workers SET manager='ses_other' WHERE session_id='ses_worker'`).run(), /no longer an active worker/i],
    ['missing', h => h.db.prepare(`DELETE FROM workers WHERE session_id='ses_worker'`).run(), /no longer an active worker/i],
  ]) {
    const h = harness(t, { admission: 'admitted' });
    const { attempt, assignment } = await assign(h, `${label} worker task`);
    mutate(h);
    const before = { reports: h.count('assignment_reports'), mails: h.count('mail'), outbox: h.count('assignment_outbox') };
    const result = await h.report({ attempt_id: attempt.id, state: 'picked_up', text: `${label} acknowledgement` });
    assert.match(String(result.content), pattern, label);
    assert.equal(h.count('assignment_reports'), before.reports + 1);
    assert.equal(h.count('mail'), before.mails, `${label} must not create a notification`);
    assert.equal(h.count('assignment_outbox'), before.outbox, `${label} must not create an outbox notification`);
    const report = h.db.prepare(`SELECT * FROM assignment_reports ORDER BY rowid DESC LIMIT 1`).get();
    assert.equal(report.applied, 0);
    assert.equal(h.db.prepare(`SELECT status FROM assignments WHERE id=?`).get(assignment.id).status, 'open');
    assert.equal(h.db.prepare(`SELECT state FROM assignment_attempts WHERE id=?`).get(attempt.id).state, 'created');
  }
});


test('list: caller-local scopes, filters, retired worker history and pagination', async t => {
  const h = harness(t);
  h.seedWorker({ sessionID: 'ses_worker2', name: 'worker-two', record: info('ses_worker2', PROJECT_A) });
  const first = await assign(h, 'first managed task');
  const second = await assign(h, 'second managed task');
  const third = await h.run('opencrew_assign', { worker: 'worker-two', text: 'worker two task' });
  const thirdAttempt = h.db.prepare(`SELECT * FROM assignment_attempts ORDER BY rowid DESC LIMIT 1`).get();
  const thirdId = thirdAttempt.assignment_id;

  const managerList = await h.run('opencrew_assignments', { limit: 1 });
  assert.match(String(managerList.content), /Assignments visible to this session/);
  assert.match(String(managerList.content), new RegExp(thirdId));
  assert.match(String(managerList.content), /worker: worker-two/);
  const firstLine = String(managerList.content).split('\n').find(line => line.startsWith('Assignment '));
  assert.ok(firstLine);
  assert.match(firstLine, /current: att_.* rev 1 state created/);
  assert.match(firstLine, /attempts: 1 \| reports: 0 \| reviews: 0/);
  assert.doesNotMatch(firstLine, /TASK|REPORT_TEXT|REVIEW_TEXT/);
  const listCursor = String(managerList.content).match(/Next cursor:\s*(\S+)/i)?.[1];
  assert.ok(listCursor);
  const secondPage = await h.run('opencrew_assignments', { limit: 1, cursor: listCursor });
  const secondLine = String(secondPage.content).split('\n').find(line => line.startsWith('Assignment '));
  assert.ok(secondLine);
  assert.notEqual(secondLine, firstLine);
  await assert.rejects(
    h.run('opencrew_assignments', { limit: 1, status: 'blocked', cursor: listCursor }),
    /different filters/i
  );

  const workerList = await h.run('opencrew_assignments', {}, h.call('ses_worker'));
  assert.match(String(workerList.content), new RegExp(first.assignment.id));
  assert.match(String(workerList.content), new RegExp(second.assignment.id));
  assert.doesNotMatch(String(workerList.content), new RegExp(thirdId));
  await assert.rejects(
    h.run('opencrew_assignments', { worker: 'worker-two' }, h.call('ses_worker')),
    /no worker named or with ID/i
  );

  const workerFiltered = await h.run('opencrew_assignments', { worker: 'worker-two' });
  assert.match(String(workerFiltered.content), new RegExp(thirdId));
  assert.doesNotMatch(String(workerFiltered.content), new RegExp(first.assignment.id));
  h.db.prepare(`UPDATE workers SET status='fired' WHERE session_id='ses_worker2'`).run();
  const retiredHistory = await h.run('opencrew_assignments', { worker: 'worker-two' });
  assert.match(String(retiredHistory.content), new RegExp(thirdId));

  const outsider = await h.run('opencrew_assignments', {}, h.call('ses_outsider'));
  assert.match(String(outsider.content), /No assignments found/);
  assert.equal(h.count('assignments'), 3);
  assert.ok(first.assignment.id);
});

test('list: closed rows are included by default and excluded by all:false', async t => {
  const h = harness(t);
  const { attempt, assignment } = await assign(h, 'closable list task');
  await h.run('opencrew_assignment', { assignment_id: assignment.id, action: 'close', attempt_id: attempt.id, text: 'list close' });
  const included = await h.run('opencrew_assignments', {});
  assert.match(String(included.content), new RegExp(assignment.id));
  assert.match(String(included.content), /status: closed/);
  assert.match(String(included.content), /closed \d{4}-/);
  const excluded = await h.run('opencrew_assignments', { all: false });
  assert.doesNotMatch(String(excluded.content), new RegExp(assignment.id));
});


test('read is bounded to manager or assigned worker and never admits or wakes', async t => {
  const h = harness(t);
  const { attempt, assignment } = await assign(h, 'readable task');
  const before = { mail: h.count('mail'), admits: h.calls.admit.length };
  const managerRead = await h.run('opencrew_assignment', { assignment_id: assignment.id });
  assert.match(String(managerRead.content), /Read only; no session was woken/i);
  assert.match(String(managerRead.content), new RegExp(assignment.id));
  const workerRead = await h.run('opencrew_assignment', { assignment_id: assignment.id }, h.call('ses_worker'));
  assert.match(String(workerRead.content), /assignment .* status:/i);
  const outsiderExisting = await h.run('opencrew_assignment', { assignment_id: assignment.id }, h.call('ses_outsider'))
    .then(() => null, error => error.message);
  const outsiderMissing = await h.run('opencrew_assignment', { assignment_id: 'asg_missing' }, h.call('ses_outsider'))
    .then(() => null, error => error.message);
  assert.equal(outsiderExisting, outsiderMissing);
  assert.match(String(outsiderExisting), /not found or is not visible/);
  assert.deepEqual({ mail: h.count('mail'), admits: h.calls.admit.length }, before);
  await assert.rejects(
    h.run('opencrew_assignment', { assignment_id: assignment.id, action: 'review', attempt_id: attempt.id }, h.call('ses_worker')),
    /only the recorded manager/
  );
});

test('detail: exact participant-only task, report, review and history pages with IDs and scope cursors', async t => {
  const h = harness(t);
  const taskOne = 'T'.repeat(5_000);
  const taskTwo = 'U'.repeat(5_000);
  const reportOne = 'first report body';
  const reportTwo = 'second report body';
  const reportThree = 'third report body';
  const reportFour = 'fourth report body';
  const reviewText = 'manager review body, not human approval';
  const { attempt: first, assignment } = await assign(h, taskOne);
  await h.report({ attempt_id: first.id, state: 'picked_up', text: reportOne });
  await h.report({ attempt_id: first.id, state: 'blocked', text: reportTwo });
  await h.run('opencrew_assign', { worker: 'worker-one', text: taskTwo, retry_of: first.id });
  const second = h.db.prepare(`SELECT * FROM assignment_attempts WHERE assignment_id=? AND revision=2`).get(assignment.id);
  await h.report({ attempt_id: second.id, state: 'picked_up', text: reportThree });
  await h.report({ attempt_id: second.id, state: 'submitted', text: reportFour });
  await h.run('opencrew_assignment', {
    assignment_id: assignment.id, action: 'review', attempt_id: second.id,
    decision: 'accepted', text: reviewText,
  });
  // Same-millisecond rows must still page by append order, not random id order.
  h.db.prepare(`UPDATE assignment_reports SET created_at=1000 WHERE assignment_id=?`).run(assignment.id);

  const taskPage = await h.run('opencrew_assignment', { assignment_id: assignment.id, include: 'task', limit: 1 });
  assert.equal(String(taskPage.content).split(taskOne).length - 1, 1, 'the initial task is shown once, not duplicated');
  assert.match(String(taskPage.content), new RegExp(`TASK \\(attempt ${first.id}, revision 1`));
  assert.match(String(taskPage.content), /Initial assignment task is revision 1/);
  const taskCursor = String(taskPage.content).match(/Next cursor:\s*(\S+)/i)?.[1];
  assert.ok(taskCursor);
  const taskSecond = await h.run('opencrew_assignment', { assignment_id: assignment.id, include: 'task', limit: 1, cursor: taskCursor });
  assert.match(String(taskSecond.content), new RegExp(taskTwo));
  assert.match(String(taskSecond.content), new RegExp(`attempt ${second.id}, revision 2`));

  const staleTask = await h.run('opencrew_assignment', { assignment_id: assignment.id, include: 'task', attempt_id: first.id });
  assert.match(String(staleTask.content), new RegExp(taskOne));
  assert.doesNotMatch(String(staleTask.content), new RegExp(taskTwo));

  const reportPage = await h.run('opencrew_assignment', { assignment_id: assignment.id, include: 'reports', limit: 1 });
  assert.match(String(reportPage.content), new RegExp(reportOne));
  assert.doesNotMatch(String(reportPage.content), new RegExp(reportTwo));
  const reportCursor = String(reportPage.content).match(/Next cursor:\s*(\S+)/i)?.[1];
  assert.ok(reportCursor);
  const reportSecond = await h.run('opencrew_assignment', { assignment_id: assignment.id, include: 'reports', limit: 1, cursor: reportCursor });
  assert.match(String(reportSecond.content), new RegExp(reportTwo));
  assert.doesNotMatch(String(reportSecond.content), new RegExp(reportOne));
  assert.match(String(reportSecond.content), /REPORT_TEXT \(worker ses_worker\)/);

  const reviewPage = await h.run('opencrew_assignment', { assignment_id: assignment.id, include: 'reviews' });
  assert.match(String(reviewPage.content), new RegExp(reviewText));
  assert.match(String(reviewPage.content), /REVIEW_TEXT \(manager ses_manager\)/);
  assert.match(String(reviewPage.content), /decision accepted/);

  const historyPage = await h.run('opencrew_assignment', { assignment_id: assignment.id, include: 'history', limit: 1 });
  assert.match(String(historyPage.content), new RegExp(`ATTEMPT ${first.id}.*state superseded`));
  assert.doesNotMatch(String(historyPage.content), new RegExp(reportOne));
  const historyCursor = String(historyPage.content).match(/Next cursor:\s*(\S+)/i)?.[1];
  assert.ok(historyCursor);
  const historySecond = await h.run('opencrew_assignment', { assignment_id: assignment.id, include: 'history', limit: 1, cursor: historyCursor });
  assert.match(String(historySecond.content), new RegExp(`ATTEMPT ${second.id}.*state submitted`));

  const other = await assign(h, 'another assignment');
  const listResult = await h.run('opencrew_assignments', { worker: 'worker-one' });
  const listLine = String(listResult.content).split('\n').find(line => line.includes(assignment.id)) ?? '';
  assert.match(listLine, /attempts: 2/);
  assert.match(listLine, new RegExp(second.id));
  assert.doesNotMatch(listLine, new RegExp(first.id));
  await assert.rejects(
    h.run('opencrew_assignment', { assignment_id: other.assignment.id, include: 'task', limit: 1, cursor: taskCursor }),
    /different filters/i
  );
  await assert.rejects(
    h.run('opencrew_assignment', { assignment_id: assignment.id, include: 'task', attempt_id: second.id, cursor: taskCursor }),
    /different filters/i
  );
  const before = { mail: h.count('mail'), admits: h.calls.admit.length };
  const outsider = await h.run('opencrew_assignment', { assignment_id: assignment.id, include: 'task' }, h.call('ses_outsider'))
    .then(() => null, error => error.message);
  assert.match(String(outsider), /not found or is not visible/);
  assert.deepEqual({ mail: h.count('mail'), admits: h.calls.admit.length }, before);
});

test('detail: report pages stop before a whole next item but never truncate the first item', async t => {
  const h = harness(t);
  const { attempt, assignment } = await assign(h, 'character bound task');
  const bodies = ['A'.repeat(20_000), 'B'.repeat(20_000), 'C'.repeat(20_000)];
  await h.report({ attempt_id: attempt.id, state: 'picked_up', text: bodies[0] });
  await h.report({ attempt_id: attempt.id, state: 'blocked', text: bodies[1] });
  await h.report({ attempt_id: attempt.id, state: 'submitted', text: bodies[2] });
  const first = await h.run('opencrew_assignment', { assignment_id: assignment.id, include: 'reports', limit: 10 });
  assert.equal(String(first.content).includes(bodies[0]), true);
  assert.equal(String(first.content).includes(bodies[1]), false);
  assert.match(String(first.content), /Page: 1 item\(s\), 20000 body character\(s\)\./);
  const cursor = String(first.content).match(/Next cursor:\s*(\S+)/i)?.[1];
  assert.ok(cursor);
  const second = await h.run('opencrew_assignment', { assignment_id: assignment.id, include: 'reports', limit: 10, cursor });
  assert.equal(String(second.content).includes(bodies[1]), true);
  assert.equal(String(second.content).includes(bodies[2]), false);
  const thirdCursor = String(second.content).match(/Next cursor:\s*(\S+)/i)?.[1];
  assert.ok(thirdCursor);
  const third = await h.run('opencrew_assignment', { assignment_id: assignment.id, include: 'reports', limit: 10, cursor: thirdCursor });
  assert.equal(String(third.content).includes(bodies[2]), true);
  assert.doesNotMatch(String(third.content), /Next cursor:/);
});


test('review requires the exact current submitted attempt, is immutable, and is not human approval', async t => {
  const h = harness(t);
  const { attempt, assignment } = await assign(h, 'reviewable task');
  await h.report({ attempt_id: attempt.id, state: 'picked_up' });
  await h.report({ attempt_id: attempt.id, state: 'submitted', text: 'done' });

  await assert.rejects(
    h.run('opencrew_assignment', { assignment_id: assignment.id, action: 'review', attempt_id: 'att_wrong' }),
    /not the current attempt|not found/
  );
  const reviewed = await h.run('opencrew_assignment', {
    assignment_id: assignment.id, action: 'review', attempt_id: attempt.id,
    decision: 'accepted', text: 'generic work accepted',
  });
  assert.match(String(reviewed.content), /decision=accepted/);
  assert.match(String(reviewed.content), /not human approval or completion/i);
  assert.equal(h.db.prepare(`SELECT status FROM assignments WHERE id=?`).get(assignment.id).status, 'accepted');

  const replay = await h.run('opencrew_assignment', {
    assignment_id: assignment.id, action: 'review', attempt_id: attempt.id,
    decision: 'accepted', text: 'generic work accepted',
  });
  assert.match(String(replay.content), /already recorded/i);
  await assert.rejects(
    h.run('opencrew_assignment', {
      assignment_id: assignment.id, action: 'review', attempt_id: attempt.id,
      decision: 'changes_requested',
    }),
    /already has a review/
  );
  assert.equal(h.db.prepare(`SELECT COUNT(*) n FROM assignment_reviews`).get().n, 1);
});

test('admission failure and pending are durable and distinct from work state', async t => {
  const h = harness(t, { admission: 'failed' });
  const { result, attempt, assignment } = await assign(h, 'failed admission task');
  assert.match(String(result.content), /Admission: FAILED/);
  assert.equal(h.db.prepare(`SELECT status FROM assignments WHERE id=?`).get(assignment.id).status, 'open');
  assert.equal(h.db.prepare(`SELECT state FROM assignment_attempts WHERE id=?`).get(attempt.id).state, 'created');
  assert.equal(h.db.prepare(`SELECT status FROM assignment_outbox`).get().status, 'failed');
  assert.equal(h.db.prepare(`SELECT status FROM mail`).get().status, 'failed');

  h.setMode('pending');
  const pending = await assign(h, 'pending admission task');
  assert.match(String(pending.result.content), /Admission: pending/);
  assert.equal(h.db.prepare(`SELECT status FROM assignment_outbox WHERE attempt_id=?`).get(pending.attempt.id).status, 'pending');

  h.setMode('throw');
  const thrown = await assign(h, 'thrown admission task');
  assert.match(String(thrown.result.content), /Admission: FAILED/);
  assert.equal(h.db.prepare(`SELECT status FROM assignment_outbox WHERE attempt_id=?`).get(thrown.attempt.id).status, 'failed');
});

test('mail status updates synchronize outbox; tracked records survive legacy mail deletion', async t => {
  const h = harness(t, { admission: 'pending' });
  const { attempt, assignment } = await assign(h, 'outbox sync task');
  const outbox = h.db.prepare(`SELECT * FROM assignment_outbox WHERE attempt_id=? AND kind='assignment'`).get(attempt.id);
  assert.equal(outbox.status, 'pending');
  h.updateMail(outbox.mail_id, 'delivered');
  assert.equal(h.outbox(outbox.id).status, 'admitted');
  h.updateMail(outbox.mail_id, 'failed', 'synthetic retry failure');
  assert.equal(h.outbox(outbox.id).status, 'failed');
  assert.equal(h.outbox(outbox.id).last_error, 'synthetic retry failure');
  h.updateMail(outbox.mail_id, 'pending');
  assert.equal(h.outbox(outbox.id).status, 'pending');

  const tracked = trackedAssignmentMailIds(h.db);
  assert.ok(tracked.includes(outbox.mail_id));
  h.db.prepare(`DELETE FROM mail WHERE id=?`).run(outbox.mail_id);
  assert.equal(h.count('assignments'), 1);
  assert.equal(h.count('assignment_attempts'), 1);
  assert.equal(h.count('assignment_outbox'), 1);
  const latest = h.latestAssignment('ses_worker');
  assert.equal(latest.assignmentId, assignment.id);
  assert.equal(latest.admissionState, 'pending');
  assert.deepEqual(trackedAssignmentMailIds(h.db), [outbox.mail_id]);
});

test('a failed legacy mail insert rolls back assignment, attempt and outbox together', async t => {
  const h = harness(t);
  h.setFailInsert(true);
  await assert.rejects(
    h.run('opencrew_assign', { worker: 'worker-one', text: 'rollback task' }),
    /insertMail failure/
  );
  assert.equal(h.count('assignments'), 0);
  assert.equal(h.count('assignment_attempts'), 0);
  assert.equal(h.count('assignment_outbox'), 0);
  assert.equal(h.count('mail'), 0);
});

test('close: manager-only exact current attempt, bookkeeping only, no revocation claim, history retained', async t => {
  const h = harness(t);
  h.seedWorker({ sessionID: 'ses_replacement', name: 'replacement-worker', record: info('ses_replacement', PROJECT_A) });
  const { attempt, assignment } = await assign(h, 'closable task');
  const admittedBefore = h.db.prepare(`SELECT * FROM assignment_outbox WHERE assignment_id=? AND status='admitted'`).all(assignment.id);
  assert.ok(admittedBefore.length > 0);
  const before = { mail: h.count('mail'), admits: h.calls.admit.length };

  await assert.rejects(
    h.run('opencrew_assignment', { assignment_id: assignment.id, action: 'close', attempt_id: attempt.id }, h.call('ses_outsider')),
    /only the recorded manager/
  );
  await assert.rejects(
    h.run('opencrew_assignment', { assignment_id: assignment.id, action: 'close', attempt_id: attempt.id, decision: 'accepted' }),
    /accepts only assignment_id, attempt_id/
  );
  const closed = await h.run('opencrew_assignment', {
    assignment_id: assignment.id, action: 'close', attempt_id: attempt.id, text: 'closed for reassignment',
  });
  assert.match(String(closed.content), /Close recorded/);
  assert.match(String(closed.content), /Bookkeeping only: no native session was interrupted, cancelled or deleted/i);
  assert.match(String(closed.content), /admitted row\(s\) remain admitted and were not revoked/i);
  assert.equal(h.db.prepare(`SELECT status FROM assignments WHERE id=?`).get(assignment.id).status, 'closed');
  assert.equal(h.db.prepare(`SELECT state FROM assignment_attempts WHERE id=?`).get(attempt.id).state, 'closed');
  const closure = h.db.prepare(`SELECT * FROM assignment_closures WHERE attempt_id=?`).get(attempt.id);
  assert.equal(closure.prior_assignment_status, 'open');
  assert.equal(closure.prior_attempt_state, 'created');
  assert.equal(closure.text, 'closed for reassignment');
  const closureView = await h.run('opencrew_assignment', { assignment_id: assignment.id, include: 'closure' });
  assert.match(String(closureView.content), /CLOSURE_TEXT \(manager ses_manager\):/);
  assert.match(String(closureView.content), /closed for reassignment/);
  assert.match(String(closureView.content), /Page: 1 item\(s\)/);
  assert.doesNotMatch(String(closureView.content), /Next cursor:/);
  const admittedAfter = h.db.prepare(`SELECT * FROM assignment_outbox WHERE assignment_id=? AND status='admitted'`).all(assignment.id);
  assert.equal(admittedAfter.length, admittedBefore.length);
  assert(admittedAfter.every(row => row.superseded_at === null));

  const late = await h.report({ attempt_id: attempt.id, state: 'blocked', text: 'late after close' });
  assert.match(String(late.content), /closed/i);
  assert.match(String(late.content), /preserved/i);
  assert.match(String(late.content), /does not authorize current or new work/i);
  assert.equal(h.count('mail'), before.mail);
  assert.equal(h.calls.admit.length, before.admits);
  const lateReport = h.db.prepare(`SELECT * FROM assignment_reports ORDER BY rowid DESC LIMIT 1`).get();
  assert.equal(lateReport.applied, 0);
  await assert.rejects(
    h.run('opencrew_assignment', { assignment_id: assignment.id, action: 'review', attempt_id: attempt.id, decision: 'accepted' }),
    /not submitted|closed/i
  );
  await assert.rejects(
    h.run('opencrew_assign', { worker: 'worker-one', text: 'retry closed', retry_of: attempt.id }),
    /closed; create a new assignment/i
  );

  const replay = await h.run('opencrew_assignment', {
    assignment_id: assignment.id, action: 'close', attempt_id: attempt.id, text: 'closed for reassignment',
  });
  assert.match(String(replay.content), /already recorded/i);
  await assert.rejects(
    h.run('opencrew_assignment', { assignment_id: assignment.id, action: 'close', attempt_id: attempt.id, text: 'different reason' }),
    /already has a recorded closure/i
  );

  const replacement = await h.run('opencrew_assign', { worker: 'replacement-worker', text: 'replacement work' });
  const replacementAttempt = h.db.prepare(`SELECT * FROM assignment_attempts ORDER BY rowid DESC LIMIT 1`).get();
  assert.notEqual(replacementAttempt.assignment_id, assignment.id);
  const original = h.db.prepare(`SELECT * FROM assignments WHERE id=?`).get(assignment.id);
  assert.equal(original.worker_session, 'ses_worker');
  assert.equal(original.status, 'closed');
  const oldWorkerRead = await h.run('opencrew_assignment', { assignment_id: assignment.id }, h.call('ses_worker'));
  assert.match(String(oldWorkerRead.content), /status: closed/);
  await assert.rejects(
    h.run('opencrew_assignment', { assignment_id: assignment.id }, h.call('ses_replacement')),
    /not found or is not visible/
  );
  assert.match(String(replacement.content), /replacement-worker/);
  assert.match(String(replacement.content), new RegExp(replacementAttempt.assignment_id));
});

test('close: unadmitted task and report outbox rows stop, admitted rows stay', async t => {
  const h = harness(t, { admission: 'pending' });
  const { attempt, assignment } = await assign(h, 'pending close task');
  await h.report({ attempt_id: attempt.id, state: 'picked_up', text: 'ack' });
  await h.report({ attempt_id: attempt.id, state: 'blocked', text: 'pending report' });
  const pendingBefore = h.db.prepare(
    `SELECT * FROM assignment_outbox WHERE assignment_id=? AND status<>'admitted' AND superseded_at IS NULL`
  ).all(assignment.id);
  assert.equal(pendingBefore.length, 2);
  const closed = await h.run('opencrew_assignment', {
    assignment_id: assignment.id, action: 'close', attempt_id: attempt.id, text: 'stop pending',
  });
  assert.match(String(closed.content), /2 unadmitted row\(s\) are marked to stop further retries/i);
  assert.match(String(closed.content), /already in progress can still complete/i);
  assert.match(String(closed.content), /0 admitted row\(s\) remain admitted and were not revoked/i);
  const rows = h.db.prepare(`SELECT * FROM assignment_outbox WHERE assignment_id=?`).all(assignment.id);
  assert.equal(rows.length, 2);
  assert(rows.every(row => row.superseded_at));
  assert(rows.every(row => row.status === 'pending'));
  const latest = h.latestAssignment('ses_worker');
  assert.equal(latest.assignmentStatus, 'closed');
  assert.equal(latest.workState, 'closed');
  assert.equal(latest.admissionState, 'superseded');
});

test('close: submitted work waits for review; changes_requested, reviewed and accepted can be closed', async t => {
  const h = harness(t);
  const { attempt, assignment } = await assign(h, 'changes close task');
  await h.report({ attempt_id: attempt.id, state: 'picked_up' });
  await h.report({ attempt_id: attempt.id, state: 'submitted', text: 'done' });
  await assert.rejects(
    h.run('opencrew_assignment', { assignment_id: assignment.id, action: 'close', attempt_id: attempt.id }),
    /has status submitted; only open, picked_up, blocked, changes_requested, reviewed, accepted can be closed/i
  );
  // A change request that cannot reach the worker leaves changes_requested.
  h.db.prepare(`UPDATE workers SET status='fired' WHERE session_id='ses_worker'`).run();
  const review = await h.run('opencrew_assignment', {
    assignment_id: assignment.id, action: 'review', attempt_id: attempt.id, decision: 'changes_requested', text: 'redo it',
  });
  assert.match(String(review.content), /was not sent the changes: the worker is no longer an active worker/);
  const closed = await h.run('opencrew_assignment', {
    assignment_id: assignment.id, action: 'close', attempt_id: attempt.id, text: 'closing requested changes',
  });
  assert.match(String(closed.content), /prior assignment status changes_requested, prior attempt state submitted/i);
  assert.equal(h.db.prepare(`SELECT status FROM assignments WHERE id=?`).get(assignment.id).status, 'closed');
  h.db.prepare(`UPDATE workers SET status='active' WHERE session_id='ses_worker'`).run();

  for (const decision of ['accepted', 'reviewed']) {
    const done = await assign(h, `${decision} close task`);
    await h.report({ attempt_id: done.attempt.id, state: 'picked_up' });
    await h.report({ attempt_id: done.attempt.id, state: 'submitted', text: 'done' });
    await h.run('opencrew_assignment', {
      assignment_id: done.assignment.id, action: 'review', attempt_id: done.attempt.id, decision,
    });
    const filed = await h.run('opencrew_assignment', { assignment_id: done.assignment.id, action: 'close', attempt_id: done.attempt.id });
    assert.match(String(filed.content), new RegExp(`prior assignment status ${decision}, prior attempt state submitted`));
  }
});

test('close: exact current attempt is required', async t => {
  const h = harness(t);
  const first = await assign(h, 'first close attempt');
  await h.report({ attempt_id: first.attempt.id, state: 'picked_up' });
  await h.report({ attempt_id: first.attempt.id, state: 'blocked' });
  await h.run('opencrew_assign', { worker: 'worker-one', text: 'second close attempt', retry_of: first.attempt.id });
  const second = h.db.prepare(`SELECT * FROM assignment_attempts WHERE assignment_id=? AND revision=2`).get(first.assignment.id);
  await assert.rejects(
    h.run('opencrew_assignment', { assignment_id: first.assignment.id, action: 'close', attempt_id: first.attempt.id }),
    /not the current attempt/i
  );
  const wrongAssignment = await assign(h, 'other assignment');
  await assert.rejects(
    h.run('opencrew_assignment', { assignment_id: first.assignment.id, action: 'close', attempt_id: wrongAssignment.attempt.id }),
    /not the current attempt/i
  );
  const closed = await h.run('opencrew_assignment', {
    assignment_id: first.assignment.id, action: 'close', attempt_id: second.id, text: 'exact current',
  });
  assert.match(String(closed.content), new RegExp(second.id));
});


test('closed negative controls: bad states, actions, decisions and ids are rejected', async t => {
  const h = harness(t);
  const { attempt, assignment } = await assign(h, 'negative controls');
  for (const [name, input, pattern] of [
    ['opencrew_report', { attempt_id: attempt.id, state: 'done' }, /state/],
    ['opencrew_report', { attempt_id: '', state: 'picked_up' }, /attempt_id/],
    ['opencrew_assignment', { assignment_id: assignment.id, action: 'approve' }, /action/],
    ['opencrew_assignment', { assignment_id: assignment.id, action: 'review', attempt_id: attempt.id, decision: 'approve' }, /decision/],
    ['opencrew_assignment', { assignment_id: assignment.id, attempt_id: attempt.id }, /only accepted with action|require include/],
  ]) {
    await assert.rejects(h.run(name, input), pattern);
  }
  assert.equal(h.count('assignment_reviews'), 0);
  assert.equal(h.count('mail'), 1);
});

test('list: all:false hides finished work, reviewed and accepted as well as closed', async t => {
  const h = harness(t);
  const finish = async (text, decision) => {
    const { attempt, assignment } = await assign(h, text);
    await h.report({ attempt_id: attempt.id, state: 'submitted', text: 'done' });
    await h.run('opencrew_assignment', { assignment_id: assignment.id, action: 'review', attempt_id: attempt.id, decision });
    return assignment.id;
  };
  const accepted = await finish('accepted list task', 'accepted');
  const reviewed = await finish('reviewed list task', 'reviewed');
  const { assignment: open } = await assign(h, 'open list task');
  const current = String((await h.run('opencrew_assignments', { all: false })).content);
  assert.match(current, new RegExp(open.id));
  assert.doesNotMatch(current, new RegExp(accepted));
  assert.doesNotMatch(current, new RegExp(reviewed));
  const everything = String((await h.run('opencrew_assignments', {})).content);
  for (const id of [accepted, reviewed, open.id]) assert.match(everything, new RegExp(id));
});

test('review: changes_requested needs a note, and is not sent to a worker who was fired', async t => {
  const h = harness(t);
  const { attempt, assignment } = await assign(h, 'task for a worker about to leave');
  await h.report({ attempt_id: attempt.id, state: 'submitted', text: 'done' });
  await assert.rejects(
    h.run('opencrew_assignment', { assignment_id: assignment.id, action: 'review', attempt_id: attempt.id, decision: 'changes_requested' }),
    /text/
  );
  assert.equal(h.count('assignment_reviews'), 0);

  h.db.prepare(`UPDATE workers SET status='fired', fired_at=? WHERE session_id='ses_worker'`).run(Date.now());
  const admitted = h.calls.admit.length;
  const review = String((await h.run('opencrew_assignment', {
    assignment_id: assignment.id, action: 'review', attempt_id: attempt.id, decision: 'changes_requested', text: 'fix the totals',
  })).content);
  assert.match(review, /was not sent the changes/);
  assert.equal(h.calls.admit.length, admitted, 'nothing is sent to a fired worker');
  assert.equal(h.db.prepare(`SELECT status FROM assignments WHERE id=?`).get(assignment.id).status, 'changes_requested');
  assert.equal(h.db.prepare(`SELECT COUNT(*) n FROM assignment_attempts WHERE assignment_id=?`).get(assignment.id).n, 1);
});

test('a review revision can be handed off only before the worker picks it up', async t => {
  const h = harness(t);
  const { attempt, assignment } = await assign(h, 'revision handoff task');
  await h.report({ attempt_id: attempt.id, state: 'submitted', text: 'draft' });
  await h.run('opencrew_assignment', {
    assignment_id: assignment.id, action: 'review', attempt_id: attempt.id, decision: 'changes_requested', text: 'redo part two',
  });
  const revision = h.db.prepare(`SELECT * FROM assignment_attempts WHERE assignment_id=? AND revision=2`).get(assignment.id);
  await h.report({ attempt_id: revision.id, state: 'picked_up' });
  await assert.rejects(h.run('opencrew_assign', handoffArgs(h, revision)), /before the worker picks up the revision|blocked|changes_requested/);
  assert.equal(h.count('assignment_closures'), 0);
});

test('firing a worker closes its unfinished tasks once and leaves submitted and finished work alone', async t => {
  const h = harness(t);
  const { assignment: open } = await assign(h, 'open task');
  const blocked = await assign(h, 'blocked task');
  await h.report({ attempt_id: blocked.attempt.id, state: 'blocked', text: 'need input' });
  const submitted = await assign(h, 'submitted task');
  await h.report({ attempt_id: submitted.attempt.id, state: 'submitted', text: 'ready' });
  const accepted = await assign(h, 'accepted task');
  await h.report({ attempt_id: accepted.attempt.id, state: 'submitted', text: 'ready' });
  await h.run('opencrew_assignment', { assignment_id: accepted.assignment.id, action: 'review', attempt_id: accepted.attempt.id, decision: 'accepted' });

  const closed = closeRetiredWorkerAssignments(h.db, 'ses_manager', 'ses_worker');
  assert.deepEqual(closed.map(row => row.assignmentId).sort(), [open.id, blocked.assignment.id].sort());
  assert.deepEqual(closed.map(row => row.status).sort(), ['blocked', 'open']);
  const status = id => h.db.prepare(`SELECT status FROM assignments WHERE id=?`).get(id).status;
  assert.equal(status(open.id), 'closed');
  assert.equal(status(blocked.assignment.id), 'closed');
  assert.equal(status(submitted.assignment.id), 'submitted');
  assert.equal(status(accepted.assignment.id), 'accepted');
  const note = h.db.prepare(`SELECT text FROM assignment_closures WHERE assignment_id=?`).get(open.id).text;
  assert.match(note, /worker was fired/);

  assert.deepEqual(closeRetiredWorkerAssignments(h.db, 'ses_manager', 'ses_worker'), [], 'a second call closes nothing');
  assert.deepEqual(closeRetiredWorkerAssignments(h.db, 'ses_other', 'ses_worker'), [], 'another manager cannot close them');
});

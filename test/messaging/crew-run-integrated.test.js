import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAssignmentTools } from '../../src/messaging/assignments.js';
import { readCrewRunPage } from '../../src/messaging/crew-board.js';
import { makeCrewRuns } from '../../src/messaging/crew-runs.js';

test('a reopened run derives progress from the actual assignment and mail tables, not a second task ledger', async t => {
  const root = mkdtempSync(join(process.env.LOCALAPPDATA, 'Temp', 'opencode', 'crew-real-run-'));
  let db;
  t.after(() => { db?.close(); rmSync(root, { recursive: true }); });
  const manager = 'ses_test_manager';
  const actors = ['ses_worker1', 'ses_worker2', 'ses_worker3'];
  const projectID = 'synthetic-project';
  const worker = (i) => ({ worker: actors[i], output: `memo-${i + 1}.txt` });
  const deliveries = [];
  const scoped = () => {
    db = new DatabaseSync(join(root, 'crew.db'));
    const assignment = createAssignmentTools({
      db,
      getSessionInfo: async id => ({ id, projectID, location: { directory: root }, time: {} }),
      insertMail: mail => db.prepare('INSERT INTO mail(id,status) VALUES (?, ?)').run(mail.id, 'pending'),
      admitMail: async mail => {
        deliveries.push(mail.id);
        db.prepare('UPDATE mail SET status=?,delivered_at=1 WHERE id=?').run('delivered', mail.id);
        return { ok: true, status: 'admitted' };
      },
    });
    const engine = makeCrewRuns({ db, assignmentAdapter: assignment.runAdapter });
    return { engine, tools: [...engine.tools, ...assignment.tools] };
  };
  const setup = new DatabaseSync(join(root, 'crew.db'));
  try {
    setup.exec(`CREATE TABLE mail (id TEXT PRIMARY KEY,status TEXT,last_error TEXT,delivered_at INTEGER);
      CREATE TABLE workers (session_id TEXT PRIMARY KEY, name TEXT, manager TEXT, status TEXT, hired_at INTEGER, fired_at INTEGER);`);
    for (let i = 0; i < actors.length; ++i) {
      setup.prepare('INSERT INTO workers VALUES (?, ?, ?, ?, ?, NULL)').run(actors[i], `worker-${i + 1}`, manager, 'active', i + 1);
    }
  } finally { setup.close(); }
  let current = scoped(), seq = 0;
  const tool = (name, input, sessionID = manager) => {
    const spec = current.tools.find(t => t.name === 'session_link_' + name);
    assert(spec, name);
    return spec.execute(input, { sessionID, agent: 'test', messageID: 'msg_test_run', id: `call_${++seq}` });
  };
  const start = { idempotency_key: 'synthetic-ring', brief: 'Review the formatting of this synthetic text.', workers: actors.map((_, i) => worker(i)) };
  await tool('run_start', start);
  const pending = current.engine.readRuns({ manager }).runs;
  assert.equal(pending.length, 1);
  const id = pending[0].runID;
  assert.equal(deliveries.length, 0);
  const preparedPage = await readCrewRunPage({
    readRuns: current.engine.readRuns,
    manager, managerProject: projectID, location: { directory: root }, options: { limit: 10 },
    getSessionInfo: async id => ({ id, projectID, location: { directory: root }, time: {} }),
  });
  assert.equal(preparedPage.runs[0].status, 'prepared', 'an actual prepared run is not a corrupted or out-of-scope run');
  assert.deepEqual(preparedPage.runs[0].steps.map(s => [s.worker, s.output, s.state, s.assignmentID]),
    actors.map((actor, index) => [actor, worker(index).output, 'prepared', null]));
  assert.deepEqual(preparedPage.notes, []);
  await tool('run', { run_id: id, action: 'advance' });
  const outboxes = db.prepare("SELECT attempt_id,mail_id,status FROM assignment_outbox WHERE kind='assignment' ORDER BY rowid").all();
  assert.equal(outboxes.length, 3);
  assert(outboxes.every(x => x.status === 'admitted'));
  db.close(); db = undefined;
  current = scoped();
  await tool('run_start', start);
  await tool('run', { run_id: id, action: 'advance' });
  assert.equal(deliveries.length, 3, 'no duplicate assignment admission after reopen');
  assert.deepEqual(db.prepare("SELECT attempt_id,mail_id,status FROM assignment_outbox WHERE kind='assignment' ORDER BY rowid").all(), outboxes);
  const taskRows = db.prepare('SELECT id,worker_session FROM assignment_attempts ORDER BY rowid').all();
  for (const record of taskRows) {
    await tool('report', { attempt_id: record.id, state: 'picked_up' }, record.worker_session);
    await tool('report', { attempt_id: record.id, state: 'submitted', text: `Actual synthetic report from ${record.worker_session}` }, record.worker_session);
  }
  await tool('run', { run_id: id, action: 'advance' });
  const snapshot = current.engine.readRun({ manager, runID: id });
  assert.equal(snapshot.status, 'reviewing');
  assert.equal(db.prepare("SELECT count(*) AS n FROM assignment_outbox WHERE kind='assignment'").get().n, 6);
  assert.equal(snapshot.steps.filter(s => s.phase === 'review').length, 3);
  for (const step of snapshot.steps.filter(s => s.phase === 'review')) {
    const source = taskRows.find(r => r.id === step.sourceAttemptID);
    assert(source, 'cross-review binds an exact author attempt');
    assert.notEqual(source.worker_session, step.worker, 'reviewer must differ from author');
    assert.match(step.sourceSha256, /^[0-9a-f]{64}$/i);
  }
});

const mapperURL = new URL('../../src/messaging/assignments.js', import.meta.url).href;
const runsURL = new URL('../../src/messaging/crew-runs.js', import.meta.url).href;
const CRASH_RUN_CHILD = `
  import { DatabaseSync } from 'node:sqlite';
  import { createAssignmentTools } from ${JSON.stringify(mapperURL)};
  import { makeCrewRuns } from ${JSON.stringify(runsURL)};
  const [file, boundary, runID] = process.argv.slice(1);
  const db = new DatabaseSync(file);
  const a = createAssignmentTools({
    db, getSessionInfo: async id => ({ id, projectID: 'synthetic', time: {} }),
    insertMail: row => {
      db.prepare("INSERT INTO mail (id,status) VALUES (?,'pending')").run(row.id);
      if (boundary === 'inside-assignment') process.exit(82);
    },
    admitMail: async () => process.exit(83),
  });
  const run = makeCrewRuns({ db, assignmentAdapter: a.runAdapter });
  await run.tools.find(t => t.name === 'session_link_run').execute(
    { run_id: runID, action: 'advance' }, { sessionID: 'ses_manager', id: 'call_child' },
  );
  throw new Error('The synthetic child missed the crash boundary');
`;

for (const boundary of ['inside-assignment', 'after-assignment']) {
  test(`process crash ${boundary} preserves the real atomic outbox boundary`, async t => {
    const root = mkdtempSync(join(process.env.LOCALAPPDATA, 'Temp', 'opencode', 'crew-run-crash-'));
    const file = join(root, 'database.db');
    const manager = 'ses_manager';
    const workers = ['ses_author1', 'ses_author2', 'ses_author3'];
    const db = new DatabaseSync(file);
    t.after(() => { db.close(); rmSync(root, { recursive: true }); });
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE mail (id TEXT PRIMARY KEY,status TEXT,last_error TEXT,delivered_at INTEGER);
      CREATE TABLE workers (session_id TEXT PRIMARY KEY, name TEXT, manager TEXT, status TEXT, hired_at INTEGER, fired_at INTEGER);`);
    for (const worker of workers) db.prepare("INSERT INTO workers VALUES (?, ?, ?, 'active', 1, NULL)").run(worker, worker, manager);
    const real = () => {
      const a = createAssignmentTools({
        db, getSessionInfo: async id => ({ id, projectID: 'synthetic', time: {} }),
        insertMail: row => db.prepare("INSERT INTO mail (id,status) VALUES (?,'pending')").run(row.id),
        admitMail: async row => {
          db.prepare("UPDATE mail SET status='delivered',delivered_at=1 WHERE id=?").run(row.id);
          return { ok: true, status: 'admitted' };
        },
      });
      return makeCrewRuns({ db, assignmentAdapter: a.runAdapter });
    };
    const call = (engine, name, input) => engine.tools.find(t => t.name === 'session_link_' + name).execute(input, { sessionID: manager, id: 'call_parent' });
    const first = real();
    await call(first, 'run_start', { brief: 'Synthetic text.', workers: workers.map(worker => ({ worker, output: worker + '.txt' })), idempotency_key: 'one-run' });
    const [{ runID }] = first.readRuns({ manager }).runs;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', CRASH_RUN_CHILD, file, boundary, runID], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 12_000, windowsHide: true,
    });
    assert.equal(result.status, boundary === 'inside-assignment' ? 82 : 83, result.stderr);
    const after = real();
    const original = db.prepare("SELECT a.id AS attempt,m.id AS mail,m.status FROM assignment_attempts a JOIN assignment_outbox o ON o.attempt_id=a.id JOIN mail m ON m.id=o.mail_id WHERE a.worker_session=? AND o.kind='assignment'");
    const receipt = original.get(workers[0]);
    if (boundary === 'inside-assignment') {
      assert.equal(receipt, undefined, 'rolled back assignment, mail and outbox inside the aborted transaction');
      assert.equal(after.readRun({ manager, runID }).status, 'attention');
      for (let i = 0; i < 2; i++) await call(after, 'run', { run_id: runID, action: 'advance' });
      for (const table of ['mail', 'assignment_attempts', 'assignment_outbox']) assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0);
    } else {
      assert.equal(receipt?.status, 'pending', 'a committed attempt does not imply that native admission ran');
      await call(after, 'run', { run_id: runID, action: 'advance' });
      assert.deepEqual(original.all(workers[0]), [receipt], 'announce/advance must neither re-admit nor replace this committed attempt');
      assert.equal(after.readRun({ manager, runID }).steps.find(x => x.slot === 1 && x.phase === 'author')?.attemptID, receipt.attempt);
    }
  });
}

test('adopting older run proof columns holds the actual SQLite write lock during inspection', async t => {
  const root = mkdtempSync(join(process.env.LOCALAPPDATA, 'Temp', 'opencode', 'crew-run-migration-'));
  const file = join(root, 'database.db');
  const db = new DatabaseSync(file);
  const competingLocation = new DatabaseSync(file);
  t.after(() => { competingLocation.close(); db.close(); rmSync(root, { recursive: true }); });
  db.exec('PRAGMA journal_mode=WAL;');
  competingLocation.exec('PRAGMA busy_timeout=0;');
  const adapter = { checkWorkers: async () => {}, submit: () => assert.fail('migration cannot send'), lookup: () => null };
  const first = makeCrewRuns({ db, assignmentAdapter: adapter });
  const start = first.tools.find(tool => tool.name === 'session_link_run_start');
  await start.execute({ brief: 'synthetic migration sentinel', idempotency_key: 'one',
    workers: [1, 2, 3].map(n => ({ worker: `ses_worker${n}`, output: `memo${n}` })) }, { sessionID: 'ses_manager' });
  db.exec('ALTER TABLE crew_run_steps DROP COLUMN proof_report_id; ALTER TABLE crew_run_steps DROP COLUMN proof_sha256;');
  const before = db.prepare('SELECT id,run_id,slot,worker,claim_key FROM crew_run_steps ORDER BY slot').all();
  let inspections = 0;
  const guarded = {
    exec: sql => db.exec(sql),
    get isTransaction() { return db.isTransaction; },
    prepare(sql) {
      const original = db.prepare(sql);
      if (!/pragma table_info\(crew_run_steps\)/i.test(sql)) return original;
      return { all(...args) {
        const snapshot = original.all(...args);
        inspections++;
        let locked = false;
        try { competingLocation.exec('BEGIN IMMEDIATE'); }
        catch (error) { if (error.errcode !== 5) throw error; locked = true; }
        finally { if (competingLocation.isTransaction) competingLocation.exec('ROLLBACK'); }
        assert(locked, 'another location must not start a write after the migration read stale column evidence');
        return snapshot;
      } };
    },
  };
  makeCrewRuns({ db: guarded, assignmentAdapter: adapter });
  assert.equal(inspections, 1);
  const names = competingLocation.prepare('PRAGMA table_info(crew_run_steps)').all().map(row => row.name);
  for (const column of ['proof_report_id', 'proof_sha256']) assert.equal(names.filter(name => name === column).length, 1);
  assert.deepEqual(competingLocation.prepare('SELECT id,run_id,slot,worker,claim_key FROM crew_run_steps ORDER BY slot').all(), before);
  makeCrewRuns({ db: competingLocation, assignmentAdapter: adapter });
});

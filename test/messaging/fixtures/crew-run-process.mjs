// Synthetic child process for Session Crew run recovery tests.
//
// It only opens the SQLite path passed on the command line, writes fake
// assignment receipts and send counters in that database, and exits. It never
// loads the plugin, a native host API, configuration, or user data.
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const TABLES = `
  CREATE TABLE IF NOT EXISTS fake_workers (
    session_id TEXT PRIMARY KEY,
    manager TEXT NOT NULL,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    project TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS fake_receipts (
    manager TEXT NOT NULL,
    worker TEXT NOT NULL,
    key TEXT NOT NULL,
    assignment_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    status TEXT NOT NULL,
    work_state TEXT NOT NULL,
    admission_state TEXT NOT NULL,
    text TEXT NOT NULL,
    phase TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (manager, worker, key)
  );
  CREATE TABLE IF NOT EXISTS fake_submissions (
    attempt_id TEXT PRIMARY KEY,
    report_id TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS fake_sends (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    manager TEXT NOT NULL,
    worker TEXT NOT NULL,
    key TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    phase TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS fake_behavior (
    worker TEXT PRIMARY KEY,
    mode TEXT NOT NULL DEFAULT 'normal',
    crash TEXT NOT NULL DEFAULT 'none'
  );
`;

export function createFakeSchema(db) {
  db.exec(TABLES);
}

export function seedFakeWorker(db, { sessionID, manager, name, status = 'active', project = 'synthetic-project' }) {
  db.prepare(
    `INSERT INTO fake_workers (session_id, manager, name, status, project)
     VALUES (?,?,?,?,?)
     ON CONFLICT(session_id) DO UPDATE SET manager=excluded.manager, name=excluded.name, status=excluded.status, project=excluded.project`
  ).run(sessionID, manager, name, status, project);
}

export function seedFakeBehavior(db, worker, { mode = 'normal', crash = 'none' } = {}) {
  db.prepare(
    `INSERT INTO fake_behavior (worker, mode, crash) VALUES (?,?,?)
     ON CONFLICT(worker) DO UPDATE SET mode=excluded.mode, crash=excluded.crash`
  ).run(worker, mode, crash);
}

function phaseOf(text) {
  if (/review/i.test(text)) return 'review';
  if (/author|brief|output/i.test(text)) return 'author';
  return 'other';
}

function behavior(db, worker) {
  return db.prepare('SELECT mode, crash FROM fake_behavior WHERE worker=?').get(worker) ?? { mode: 'normal', crash: 'none' };
}

export function createFakeAdapter(db) {
  const lookup = ({ manager, worker, key, includeSubmission = false }) => {
    if (typeof manager !== 'string' || typeof worker !== 'string' || typeof key !== 'string') {
      throw new Error('fake lookup requires manager, worker and key');
    }
    const owner = db.prepare('SELECT manager, worker FROM fake_receipts WHERE key=?').get(key);
    if (owner && (owner.manager !== manager || owner.worker !== worker)) {
      throw new Error('fake adapter key ownership mismatch');
    }
    const row = db.prepare('SELECT * FROM fake_receipts WHERE manager=? AND worker=? AND key=?').get(manager, worker, key);
    if (!row) return null;
    const base = {
      assignmentID: row.assignment_id,
      attemptID: row.attempt_id,
      currentAttemptID: row.attempt_id,
      status: row.status,
      workState: row.work_state,
      admissionState: row.admission_state,
      updatedAt: row.updated_at,
    };
    if (!includeSubmission) return base;
    const submission = db.prepare('SELECT * FROM fake_submissions WHERE attempt_id=?').get(row.attempt_id);
    return {
      ...base,
      submission: submission ? { reportID: submission.report_id, text: submission.text, createdAt: submission.created_at } : null,
    };
  };

  const submit = ({ manager, worker, key, text }) => {
    if (typeof manager !== 'string' || typeof worker !== 'string' || typeof key !== 'string' || typeof text !== 'string') {
      throw new Error('fake submit requires manager, worker, key and text');
    }
    const account = db.prepare('SELECT * FROM fake_workers WHERE session_id=?').get(worker);
    if (!account || account.manager !== manager || account.status !== 'active') {
      throw new Error('fake submit worker is not an active worker of this manager');
    }
    const existing = lookup({ manager, worker, key });
    if (existing) return lookup({ manager, worker, key, includeSubmission: true });

    const mode = behavior(db, worker);
    if (mode.crash === 'pre') process.exit(77);

    const now = Date.now();
    const attemptID = `att_fake_${randomUUID()}`;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `INSERT INTO fake_sends (manager, worker, key, attempt_id, phase, text, created_at)
         VALUES (?,?,?,?,?,?,?)`
      ).run(manager, worker, key, attemptID, phaseOf(text), text, now);
      db.prepare(
        `INSERT INTO fake_receipts
          (manager, worker, key, assignment_id, attempt_id, status, work_state, admission_state, text, phase, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(manager, worker, key, `asg_fake_${randomUUID()}`, attemptID, 'open', 'created', 'admitted', text, phaseOf(text), now, now);
      if (mode.mode !== 'no_report') {
        db.prepare('INSERT INTO fake_submissions (attempt_id, report_id, text, created_at) VALUES (?,?,?,?)')
          .run(attemptID, `rpt_fake_${randomUUID()}`, `Synthetic output for ${worker}\n${text.length} chars`, now);
        db.prepare('UPDATE fake_receipts SET status=?, work_state=?, updated_at=? WHERE attempt_id=?')
          .run('submitted', 'submitted', now, attemptID);
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    if (mode.crash === 'post') process.exit(78);
    return lookup({ manager, worker, key, includeSubmission: true });
  };

  const checkWorkers = async ({ manager, workers }) => {
    if (typeof manager !== 'string' || !Array.isArray(workers)) throw new Error('fake checkWorkers input is invalid');
    const seen = new Set();
    for (const item of workers) {
      const id = typeof item === 'string' ? item : item?.worker ?? item?.sessionID ?? item?.session_id;
      if (typeof id !== 'string' || !id) throw new Error('fake checkWorkers worker is invalid');
      if (seen.has(id)) throw new Error('fake checkWorkers received a duplicate worker');
      seen.add(id);
      const row = db.prepare('SELECT * FROM fake_workers WHERE session_id=?').get(id);
      if (!row || row.manager !== manager || row.status !== 'active') throw new Error(`fake worker ${id} is not active for this manager`);
    }
    return { ok: true };
  };

  return { checkWorkers, submit, lookup };
}

export function closeFakeReceipt(db, { manager, worker, key }) {
  db.prepare(`UPDATE fake_receipts SET status='closed', work_state='closed', updated_at=? WHERE manager=? AND worker=? AND key=?`)
    .run(Date.now(), manager, worker, key);
}

export function addLateFakeSubmission(db, { attemptID, text }) {
  const now = Date.now();
  db.prepare('INSERT OR REPLACE INTO fake_submissions (attempt_id, report_id, text, created_at) VALUES (?,?,?,?)')
    .run(attemptID, `rpt_late_${randomUUID()}`, text, now);
  db.prepare(`UPDATE fake_receipts SET status='submitted', work_state='submitted', updated_at=? WHERE attempt_id=?`)
    .run(now, attemptID);
}

export function fakeCounts(db) {
  return {
    sends: Number(db.prepare('SELECT COUNT(*) n FROM fake_sends').get().n),
    receipts: Number(db.prepare('SELECT COUNT(*) n FROM fake_receipts').get().n),
    submissions: Number(db.prepare('SELECT COUNT(*) n FROM fake_submissions').get().n),
  };
}

async function main() {
  const [dbPath, phase, manager, brief, idempotencyKey, runIDArg] = process.argv.slice(2);
  if (!dbPath || !phase || !manager) throw new Error('usage: crew-run-process.mjs <db> <start|advance> <manager> [brief] [key] [runID]');
  const db = new DatabaseSync(dbPath);
  createFakeSchema(db);
  const adapter = createFakeAdapter(db);
  const { makeCrewRuns } = await import('../../../src/messaging/crew-runs.js');
  const runs = makeCrewRuns({ db, assignmentAdapter: adapter });
  const toolList = Array.isArray(runs.tools) ? runs.tools : Object.values(runs.tools ?? {});
  const byName = new Map(toolList.map(tool => [tool.name, tool]));
  const call = (name, input) => {
    const tool = byName.get(name);
    if (!tool) throw new Error(`missing tool ${name}`);
    return tool.execute(input, { sessionID: manager, agent: 'build', id: `call_${phase}`, messageID: `msg_${phase}` });
  };
  const summary = { phase, pid: process.pid };
  if (phase === 'start') {
    await call('session_link_run_start', {
      brief: brief ?? 'Synthetic brief',
      workers: [
        { worker: 'ses_author_1', output: 'author one output' },
        { worker: 'ses_author_2', output: 'author two output' },
        { worker: 'ses_author_3', output: 'author three output' },
      ],
      idempotency_key: idempotencyKey ?? 'synthetic-start-key',
    });
    const page = runs.readRuns({ manager, limit: 10 });
    const run = page.runs.find(item => item.status !== 'ready_for_decision') ?? page.runs[0];
    summary.runID = run?.runID ?? null;
    await call('session_link_run', { run_id: summary.runID, action: 'advance' });
  } else {
    await call('session_link_run', { run_id: runIDArg, action: 'advance' });
    summary.runID = runIDArg;
  }
  const current = summary.runID ? runs.readRun({ manager, runID: summary.runID }) : null;
  summary.status = (current?.run ?? current)?.status ?? null;
  process.stdout.write(JSON.stringify(summary));
  db.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.stack ?? String(error)); process.exit(1); });
}

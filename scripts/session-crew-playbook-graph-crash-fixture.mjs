// Synthetic checkpoint-7 crash-window fixture for the Session Crew playbook
// graph run controller.
//
// This module is a synthetic test fixture, never a deployable stage: it
// reconstructs the REAL playbook graph run controller
// (createPlaybookGraphRuns), the REAL assignment adapter
// (createAssignmentTools runAdapter) and the REAL playbook library around one
// injected trusted synthetic host — fake session info, synthetic owned
// workers and a local synthetic SQLite mailbox under the approved temp root.
// No live OpenCode database, plugin, host, mailbox, profile, config,
// credential or evidence is read, and no model or network is used.
//
// Run as a child process it advances one already-prepared run once and exits
// deterministically at an exact crash point in the real control flow (a hard
// process exit, not a thrown exception, not a mocked result):
//
//   node session-crew-playbook-graph-crash-fixture.mjs <mode> <dbPath> <runID>
//
//     none         exit 0   control: the advance completes normally and the
//                           controller itself records the receipt
//     after-claim  exit 70  after the controller's durable dispatch claim
//                           transaction commits, before the assignment
//                           adapter submits anything
//     after-commit exit 71  after the real assignment/attempt/outbox/mail
//                           commit inside runAdapter.submit, before the
//                           controller observes the receipt
//
// Exit 72 means the requested crash point was not reached exactly (a
// wrong-point guard; always a test failure, never a pass). Exit 64 means bad
// arguments; exit 1 means the advance itself failed before the crash point.
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createAssignmentTools } from '../src/messaging/assignments.js';
import { makeRunMode } from '../src/messaging/run-mode.js';
import { createPlaybookLibrary } from '../src/messaging/playbooks/library.js';
import { createPlaybookGraphRuns } from '../src/messaging/playbooks/graph-runs.js';

export const RUNS_TABLE = 'crew_playbook_graph_runs';
export const DISPATCH_TABLE = 'crew_playbook_graph_run_dispatch';

export const EXIT_AFTER_CLAIM = 70;
export const EXIT_AFTER_COMMIT = 71;
export const EXIT_WRONG_POINT = 72;

const CRASH_MODES = Object.freeze(['none', 'after-claim', 'after-commit']);

export function crashFixtureBase() {
  const local = process.env.LOCALAPPDATA;
  if (local && isAbsolute(local)) return join(local, 'Temp', 'opencode');
  // Non-Windows contract tests do not have LocalAppData.
  const scratch = process.env.TMPDIR ?? process.env.TEMP ?? (process.platform === 'win32' ? undefined : '/tmp');
  if (!scratch || !isAbsolute(scratch)) throw new Error('No approved synthetic crash-fixture base.');
  return join(scratch, 'opencode');
}

function requireFixturePath(input) {
  const base = crashFixtureBase();
  const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  if (!isAbsolute(input) || !same(resolve(input), input) || basename(input) !== 'mailbox.db') return false;
  const dir = dirname(input);
  if (!same(dirname(dir), base) || !/^sl-pb-graph-crash-[a-z-]+-[A-Za-z0-9]{6}$/.test(basename(dir))) return false;
  if (!same(realpathSync.native(dir), dir) || !lstatSync(dir).isDirectory()) return false;
  for (const [suffix, required] of [['', true], ['-wal', false], ['-shm', false]]) {
    try {
      const state = lstatSync(input + suffix);
      if (!state.isFile() || state.isSymbolicLink() || state.nlink !== 1) return false;
    } catch (error) {
      if (required || error?.code !== 'ENOENT') return false;
    }
  }
  return true;
}

// The synthetic project directory is derived from this module's own location
// so the parent test process and this child process always inject the exact
// same trusted synthetic host scope, regardless of the working directory.
const PROJECT_DIRECTORY = join(dirname(fileURLToPath(import.meta.url)), 'synthetic-pb-crash-project-a');

export const MANAGER = 'ses_pbcx_manager';
export const WORKER_A = 'ses_pbcx_worker_a';
export const WORKER_B = 'ses_pbcx_worker_b';
export const REVIEWER = 'ses_pbcx_reviewer';

export const INSTR_A = 'Write the synthetic crash-window first draft.\nKeep this line byte-exact.';
export const INSTR_B = 'Write the synthetic crash-window second draft.';
export const INSTR_R = 'Review both crash-window drafts and record one text verdict.';
export const INSTR_P = 'Publish the reviewed crash-window verdict.';
export const BRIEF = 'Synthetic crash-window graph brief.\nKeep this exact. ';
export const TEXT_A = 'SYNTHETIC crash-window report for draft-a\nsecond line, byte-exact.';
export const TEXT_B = 'SYNTHETIC crash-window report for draft-b\nalso byte-exact.';

export const TEAM = Object.freeze({
  label: 'Crash-window graph crew',
  roles: [
    { id: 'author-a', agent: 'general' },
    { id: 'author-b', agent: 'general' },
    { id: 'reviewer', agent: 'general' },
    { id: 'publisher', agent: 'general' },
  ],
});

export const WORKFLOW = Object.freeze({
  label: 'Four step crash-window text graph',
  acceptance: 'human',
  steps: [
    { id: 'draft-a', role: 'author-a', kind: 'work', instructions: INSTR_A, dependsOn: [], output: { kind: 'text', label: 'draft a' } },
    { id: 'draft-b', role: 'author-b', kind: 'work', instructions: INSTR_B, dependsOn: [], output: { kind: 'text', label: 'draft b' } },
    { id: 'review', role: 'reviewer', kind: 'review', instructions: INSTR_R, dependsOn: ['draft-a', 'draft-b'], output: { kind: 'text', label: 'review' } },
    { id: 'publish', role: 'publisher', kind: 'work', instructions: INSTR_P, dependsOn: ['review'], output: { kind: 'text', label: 'publish' } },
  ],
});

// The publisher role deliberately reuses the first producer's session so the
// same worker session legitimately carries more than one step, separating
// "same worker" from "same step" throughout the crash-window tests.
export const WORKER_BINDINGS = Object.freeze([
  { role: 'author-a', worker: WORKER_A },
  { role: 'author-b', worker: WORKER_B },
  { role: 'reviewer', worker: REVIEWER },
  { role: 'publisher', worker: WORKER_A },
]);

const sha256Text = value => createHash('sha256').update(value, 'utf8').digest('hex');

function info(id, overrides = {}) {
  const now = Date.now();
  return {
    id,
    title: overrides.title ?? id,
    agent: overrides.agent ?? 'general',
    projectID: 'project-a',
    directory: PROJECT_DIRECTORY,
    location: { directory: PROJECT_DIRECTORY },
    time: { created: now - 60_000, updated: now - 1_000, idle: now - 1_000, ...(overrides.time ?? {}) },
  };
}

function sessionInfoMap() {
  return new Map([
    [MANAGER, info(MANAGER, { title: 'crash-window manager', agent: 'build' })],
    [WORKER_A, info(WORKER_A, { title: 'worker: crash-author-a and publisher' })],
    [WORKER_B, info(WORKER_B, { title: 'worker: crash-author-b' })],
    [REVIEWER, info(REVIEWER, { title: 'worker: crash-reviewer' })],
  ]);
}

// Exact synthetic mailbox tables the accepted assignment tools require. Called
// once by the parent test on a fresh unique database; the child only reopens
// the committed file.
export function initializeSyntheticMailbox(db) {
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
}

export function seedSyntheticWorkers(db) {
  const seed = (sessionID, name) => db.prepare(
    `INSERT INTO workers (session_id, name, title, role, manager, hired_at, status)
     VALUES (?,?,?,?,?,?, 'active')`
  ).run(sessionID, name, `worker: ${name}`, 'synthetic crash-window role', MANAGER, Date.now() - 1000);
  seed(WORKER_A, 'crash-author-a');
  seed(WORKER_B, 'crash-author-b');
  seed(REVIEWER, 'crash-reviewer');
}

export async function saveDefaultPlaybooks(h) {
  const call = { sessionID: MANAGER };
  await h.library.save({ kind: 'team', id: 'crew', expectedRevision: 0, definition: TEAM }, call);
  await h.library.save({ kind: 'workflow', id: 'graph', expectedRevision: 0, definition: WORKFLOW }, call);
}

// The crash-injection seam. It wraps only the submit boundary of the real
// assignment runAdapter; checkWorkers, lookup and the entire graph controller
// stay the real production code paths. `after-claim` verifies the durable
// claim is committed with the exact frozen body about to be dispatched before
// exiting; `after-commit` verifies the real assignment/attempt commit landed
// with those exact bytes before exiting. A mismatched point exits 72 so the
// parent test fails instead of passing on a mis-aimed crash.
function crashSubmit(db, crash, realSubmit) {
  return async (input, epoch, checkDispatch) => {
    if (crash === 'after-claim') {
      const claim = db.prepare(
        `SELECT * FROM main.${DISPATCH_TABLE} WHERE claim_key=?`
      ).get(input?.key) ?? null;
      if (db.isTransaction || !claim || claim.state !== 'claimed' ||
          claim.body !== input?.text || claim.body_sha256 !== sha256Text(input?.text)) {
        process.exit(EXIT_WRONG_POINT);
      }
      process.exit(EXIT_AFTER_CLAIM);
    }
    const result = await realSubmit(input, epoch, checkDispatch);
    if (crash === 'after-commit') {
      const attempt = db.prepare(
        `SELECT * FROM assignment_attempts WHERE manager_session=? AND idempotency_source='run' AND idempotency_key=?`
      ).get(input?.manager, input?.key) ?? null;
      if (db.isTransaction || !attempt || attempt.text !== input?.text ||
          !result || result.attemptID !== attempt.id) {
        process.exit(EXIT_WRONG_POINT);
      }
      process.exit(EXIT_AFTER_COMMIT);
    }
    return result;
  };
}

/**
 * Rebuild the real controller stack around one injected trusted synthetic
 * host on an existing mailbox database. `crash` selects the child-process
 * crash point ('none' keeps the plain real submit path). `graphInitialize`
 * creates the graph run tables when true (parent setup on a fresh database);
 * false is the clean-controller restart shape, which only asserts the schema.
 */
export function createGraphHarness(db, options = {}) {
  const crash = options.crash ?? 'none';
  if (!CRASH_MODES.includes(crash)) {
    throw new TypeError(`createGraphHarness crash mode must be one of ${CRASH_MODES.join(', ')}.`);
  }
  const graphInitialize = options.graphInitialize === true;

  const states = sessionInfoMap();
  const insertMail = row => {
    db.prepare(
      `INSERT INTO mail
        (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title, text, reply_to, kind, status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending')`
    ).run(row.id, row.created_at, row.from_session, row.from_agent ?? null, row.from_title ?? null,
      row.from_dir ?? null, row.to_session, row.to_title ?? null, row.text, row.reply_to ?? null, row.kind);
  };
  const admitMail = async row => {
    db.prepare(`UPDATE mail SET status='delivered', delivered_at=?, attempts=attempts+1 WHERE id=?`)
      .run(Date.now(), row.id);
    return { ok: true, status: 'admitted' };
  };
  const getSessionInfo = async sessionID => states.get(sessionID) ?? null;

  const runMode = makeRunMode(db);
  const assignment = createAssignmentTools({ db, getSessionInfo, insertMail, admitMail, runMode });
  const resolveScope = async call => {
    const scoped = states.get(call.sessionID);
    return scoped ? { manager: call.sessionID, projectID: scoped.projectID } : null;
  };
  const library = createPlaybookLibrary({ db, resolveScope, initialize: true });
  const assignmentAdapter = Object.freeze({
    checkWorkers: assignment.runAdapter.checkWorkers,
    lookup: assignment.runAdapter.lookup,
    submit: crashSubmit(db, crash, assignment.runAdapter.submit),
  });
  const runs = createPlaybookGraphRuns({
    db, library, resolveScope, assignmentAdapter, runMode, initialize: graphInitialize,
  });
  return Object.freeze({ db, states, runMode, assignment, library, resolveScope, assignmentAdapter, runs });
}

const selfPath = fileURLToPath(import.meta.url);
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null;
const invokedAsMain = invokedPath !== null &&
  (process.platform === 'win32'
    ? invokedPath.toLowerCase() === selfPath.toLowerCase()
    : invokedPath === selfPath);

if (invokedAsMain) {
  const [mode, dbPath, runID, ...extra] = process.argv.slice(2);
  let fixturePath = false;
  if (typeof dbPath === 'string' && dbPath) {
    try { fixturePath = requireFixturePath(dbPath); } catch { /* refuse without opening a database */ }
  }
  if (!CRASH_MODES.includes(mode) || !fixturePath || extra.length ||
      typeof runID !== 'string' || !/^pbgraph_[a-f0-9-]{36}$/.test(runID)) {
    process.exit(64);
  }
  try {
    const db = new DatabaseSync(dbPath);
    const h = createGraphHarness(db, { crash: mode });
    await h.runs.advance({ run_id: runID }, { sessionID: MANAGER });
    process.exit(0);
  } catch (error) {
    console.error(error?.stack ?? String(error));
    process.exit(1);
  }
}

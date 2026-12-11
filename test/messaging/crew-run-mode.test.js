// Independent synthetic integration tests for Session Crew run-mode controls.
//
// Each test uses a unique SQLite mailbox under Temp/opencode, real assignment
// and crew-run modules, and synthetic workers/mail. No live mailbox, plugin,
// installed file, credential or user data source is read or changed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createAssignmentTools } from '../../src/messaging/assignments.js';
import { makeCrewRuns } from '../../src/messaging/crew-runs.js';
import { makeRunMode, RUN_MODE_TABLE } from '../../src/messaging/run-mode.js';

const MANAGER = 'ses_mode_manager';
const WORKERS = ['ses_mode_author_1', 'ses_mode_author_2', 'ses_mode_author_3'];
const PROJECT = resolve('synthetic-run-mode-project');
const CLI = resolve('scripts/session-crew-run-mode.mjs');

function tempRoot(label) {
  const base = join(process.env.LOCALAPPDATA ?? process.env.TEMP, 'Temp', 'opencode');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `sl-run-mode-${label}-`));
}

function info(id, overrides = {}) {
  return {
    id,
    title: overrides.title ?? id,
    agent: 'build',
    projectID: overrides.projectID ?? 'project-run-mode',
    directory: PROJECT,
    location: { directory: PROJECT },
    time: { created: 1, updated: 2, idle: 2, ...overrides.time },
  };
}

function createMailSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA user_version = 2;
    CREATE TABLE IF NOT EXISTS mail (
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
    CREATE TABLE IF NOT EXISTS workers (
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
  for (const [index, worker] of WORKERS.entries()) {
    db.prepare(
      `INSERT OR IGNORE INTO workers (session_id,name,title,role,manager,hired_at,status)
       VALUES (?,?,?,?,?,?,'active')`
    ).run(worker, `mode-author-${index + 1}`, `title ${worker}`, 'synthetic role', MANAGER, 100 + index);
  }
}

function mailbox(t, label, { initialize = true } = {}) {
  const root = tempRoot(label);
  const file = join(root, 'mailbox.db');
  const db = new DatabaseSync(file);
  createMailSchema(db);
  const infos = new Map([
    [MANAGER, info(MANAGER, { title: 'mode manager' })],
    ...WORKERS.map(worker => [worker, info(worker)]),
  ]);
  let gateWorker = null;
  let gateOccurrence = 0;
  let gateEntered = null;
  let gateRelease = null;
  const hostCounts = new Map();
  let calls = 0;
  const getSessionInfo = async sessionID => {
    calls += 1;
    const occurrence = (hostCounts.get(sessionID) ?? 0) + 1;
    hostCounts.set(sessionID, occurrence);
    if (gateWorker && sessionID === gateWorker && occurrence === gateOccurrence) {
      gateEntered?.();
      await gateRelease;
    }
    return infos.get(sessionID) ?? null;
  };
  const insertMail = row => {
    db.prepare(
      `INSERT INTO mail
        (id,created_at,from_session,from_agent,from_title,from_dir,to_session,to_title,text,reply_to,kind,status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending')`
    ).run(row.id, row.created_at, row.from_session, row.from_agent ?? null, row.from_title ?? null,
      row.from_dir ?? null, row.to_session, row.to_title ?? null, row.text, row.reply_to ?? null, row.kind);
  };
  const admitMail = async row => {
    db.prepare(`UPDATE mail SET status='delivered', delivered_at=?, attempts=attempts+1 WHERE id=?`)
      .run(Date.now(), row.id);
    return { ok: true, status: 'admitted' };
  };
  const mode = makeRunMode(db, { initialize });
  const assignments = createAssignmentTools({ db, getSessionInfo, insertMail, admitMail, runMode: mode });
  const submitEpochs = [];
  const adapter = {
    ...assignments.runAdapter,
    submit: (input, epoch) => {
      submitEpochs.push(epoch);
      return assignments.runAdapter.submit(input, epoch);
    },
  };
  const runs = makeCrewRuns({
    db,
    assignmentAdapter: adapter,
    runMode: mode,
  });
  const runTools = new Map(runs.tools.map(tool => [tool.name, tool]));
  const assignmentTools = new Map(assignments.tools.map(tool => [tool.name, tool]));
  const h = {
    root, file, db, infos, mode, assignments, runs, runTools, assignmentTools, submitEpochs,
    getSessionInfo,
    callRun: (name, input) => {
      const tool = runTools.get(name);
      assert.ok(tool, `${name} must be registered`);
      return tool.execute(input, { sessionID: MANAGER, agent: 'build', id: `call_${++calls}`, messageID: `msg_${++calls}` });
    },
    callAssign: (name, input) => {
      const tool = assignmentTools.get(name);
      assert.ok(tool, `${name} must be registered`);
      return tool.execute(input, { sessionID: MANAGER, agent: 'build', id: `call_${++calls}`, messageID: `msg_${++calls}` });
    },
    callAssignAs: (sessionID, name, input) => {
      const tool = assignmentTools.get(name);
      assert.ok(tool, `${name} must be registered`);
      return tool.execute(input, { sessionID, agent: 'build', id: `call_${++calls}`, messageID: `msg_${++calls}` });
    },
    run: () => {
      const page = runs.readRuns({ manager: MANAGER, limit: 20 });
      return page.runs[0] ?? null;
    },
    detail: runID => runs.readRun({ manager: MANAGER, runID }),
    counts: () => ({
      assignments: Number(db.prepare('SELECT COUNT(*) n FROM assignments').get().n),
      mail: Number(db.prepare('SELECT COUNT(*) n FROM mail').get().n),
      outbox: Number(db.prepare('SELECT COUNT(*) n FROM assignment_outbox').get().n),
    }),
    resetHostCounts: () => hostCounts.clear(),
    holdWorker: (worker, occurrence = 1) => {
      gateWorker = worker;
      gateOccurrence = occurrence;
      let entered;
      const enteredPromise = new Promise(resolveEntered => { entered = resolveEntered; });
      let release;
      const releasePromise = new Promise(resolveRelease => { release = resolveRelease; });
      gateEntered = entered;
      gateRelease = releasePromise;
      return {
        entered: enteredPromise,
        release: () => { gateWorker = null; gateEntered = null; gateRelease = null; release(); },
      };
    },
    snapshot: () => {
      const names = db.prepare(
        `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
      ).all().map(row => row.name);
      const out = {};
      for (const name of names) out[name] = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all();
      return JSON.stringify(out);
    },
  };
  t.after(async () => {
    try { db.close(); } catch {}
    for (let attempt = 0; attempt < 5; attempt++) {
      try { rmSync(root, { recursive: true, force: true }); break; }
      catch (error) { if (attempt === 4) throw error; await new Promise(r => setTimeout(r, 50)); }
    }
  });
  return h;
}

async function startRun(h, key = 'mode-start-key') {
  const result = await h.callRun('session_link_run_start', {
    brief: 'Synthetic run-mode brief. No production content.',
    workers: WORKERS.map((worker, index) => ({ worker, output: `mode output ${index + 1}` })),
    idempotency_key: key,
  });
  const run = h.run();
  assert.ok(run?.runID, `start must create a run: ${JSON.stringify(result)}`);
  return run;
}

test('mode policy defaults paused, exposes stable field names, no-ops on the same mode, and rotates a UUID epoch on change', t => {
  const h = mailbox(t, 'api');
  const initial = h.mode.read();
  assert.deepEqual(Object.keys(initial).sort(), ['epoch', 'mode', 'updatedAt']);
  assert.equal(initial.mode, 'paused');
  assert.match(initial.epoch, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.ok(Number.isSafeInteger(initial.updatedAt));
  assert.throws(() => h.mode.begin(), /paused/i);

  const noop = h.mode.set('paused');
  assert.equal(noop.mode, 'paused');
  assert.equal(noop.epoch, initial.epoch);
  assert.equal(noop.updatedAt, initial.updatedAt);

  const active = h.mode.set('active');
  assert.equal(active.mode, 'active');
  assert.notEqual(active.epoch, initial.epoch);
  assert.equal(h.mode.begin(), active.epoch);
  assert.equal(h.mode.requireEpoch(active.epoch), true);
  assert.throws(() => h.mode.requireEpoch(initial.epoch), /epoch changed/i);
  assert.throws(() => h.mode.set('unknown'), /paused.*active|active.*paused/i);

  const paused = h.mode.set('paused');
  assert.equal(paused.mode, 'paused');
  assert.throws(() => h.mode.begin(), /paused/i);
  assert.throws(() => h.mode.requireEpoch(active.epoch), /paused|changed/i);
  const resumed = h.mode.set('active');
  assert.notEqual(resumed.epoch, active.epoch, 'resume must rotate the epoch');
  assert.throws(() => h.mode.requireEpoch(active.epoch), /epoch changed/i);
  assert.equal(h.mode.requireEpoch(resumed.epoch), true);
});

test('missing and malformed policy fail closed and are never repaired into active', t => {
  const root = tempRoot('invalid');
  const db = new DatabaseSync(join(root, 'mailbox.db'));
  createMailSchema(db);
  const missing = makeRunMode(db);
  assert.throws(() => missing.read(), /not initialized/i);
  assert.throws(() => missing.begin(), /not initialized/i);
  db.exec(`CREATE TABLE ${RUN_MODE_TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), mode TEXT NOT NULL, epoch TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
  db.prepare(`INSERT INTO ${RUN_MODE_TABLE} (id,mode,epoch,updated_at) VALUES (1,'active','not-a-uuid',1)`).run();
  const malformed = makeRunMode(db);
  assert.throws(() => malformed.read(), /missing or invalid/i);
  assert.throws(() => malformed.begin(), /missing or invalid/i);
  assert.throws(() => malformed.set('paused'), /missing or invalid/i);
  assert.throws(() => makeRunMode(db, { initialize: true }), /missing or invalid/i);
  assert.equal(Number(db.prepare(`SELECT COUNT(*) n FROM ${RUN_MODE_TABLE}`).get().n), 1, 'malformed state is not replaced');
  db.close();
  rmSync(root, { recursive: true, force: true });
});

test('initialize and set never roll back a caller-owned transaction when their nested BEGIN fails', t => {
  {
    const root = tempRoot('nested-initialize');
    const db = new DatabaseSync(join(root, 'mailbox.db'));
    createMailSchema(db);
    db.exec('BEGIN IMMEDIATE');
    db.exec('CREATE TABLE caller_sentinel (value TEXT NOT NULL)');
    db.prepare('INSERT INTO caller_sentinel (value) VALUES (?)').run('initialize-sentinel');
    assert.throws(() => makeRunMode(db, { initialize: true }), /transaction|busy|storage|initialized/i);
    assert.equal(db.isTransaction, true, 'initialize must not end the caller transaction');
    assert.equal(db.prepare('SELECT value FROM caller_sentinel').get().value, 'initialize-sentinel');
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name=?`).get(RUN_MODE_TABLE).n, 0);
    db.exec('COMMIT');
    assert.equal(db.prepare('SELECT value FROM caller_sentinel').get().value, 'initialize-sentinel');
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
  {
    const root = tempRoot('nested-set');
    const db = new DatabaseSync(join(root, 'mailbox.db'));
    createMailSchema(db);
    const mode = makeRunMode(db, { initialize: true });
    assert.equal(mode.read().mode, 'paused');
    db.exec('BEGIN IMMEDIATE');
    db.exec('CREATE TABLE caller_sentinel (value TEXT NOT NULL)');
    db.prepare('INSERT INTO caller_sentinel (value) VALUES (?)').run('set-sentinel');
    assert.throws(() => mode.set('active'), /transaction|busy|storage/i);
    assert.equal(db.isTransaction, true, 'set must not end the caller transaction');
    assert.equal(db.prepare('SELECT value FROM caller_sentinel').get().value, 'set-sentinel');
    assert.equal(mode.read().mode, 'paused', 'the failed nested set must not change mode');
    db.exec('COMMIT');
    assert.equal(db.prepare('SELECT value FROM caller_sentinel').get().value, 'set-sentinel');
    assert.equal(mode.set('active').mode, 'active');
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('paused mode refuses start, advance and replace without touching run or assignment tables', async t => {
  const h = mailbox(t, 'paused');
  h.mode.set('active');
  const run = await startRun(h);
  h.mode.set('paused');
  const before = h.snapshot();
  await assert.rejects(async () => h.callRun('session_link_run_start', {
    brief: 'Synthetic refused start.', workers: WORKERS.map((worker, index) => ({ worker, output: `refused output ${index}` })), idempotency_key: 'refused-key',
  }), /paused/i);
  await assert.rejects(async () => h.callRun('session_link_run', { run_id: run.runID, action: 'advance' }), /paused/i);
  await assert.rejects(async () => h.callRun('session_link_run', {
    run_id: run.runID, action: 'replace', slot: 1, attempt_id: 'att_synthetic_missing', worker: WORKERS[1],
  }), /paused/i);
  assert.equal(h.snapshot(), before, 'paused refusals must not mutate the run or assignment tables');
  assert.equal(h.detail(run.runID).status, 'prepared');
});

test('cross-connection pause and resume ABA rejects a suspended old epoch and never resends the claim', async t => {
  const h = mailbox(t, 'race');
  const first = h.mode.set('active');
  const otherDb = new DatabaseSync(h.file);
  const otherMode = makeRunMode(otherDb);
  assert.equal(otherMode.read().epoch, first.epoch);
  const run = await startRun(h);
  h.resetHostCounts();
  // The advance first checks workers, then the real adapter suspends on the
  // second host read inside submitRun. Pause and resume happen in that window.
  const hold = h.holdWorker(WORKERS[0], 2);
  const pending = h.callRun('session_link_run', { run_id: run.runID, action: 'advance' });
  await hold.entered;
  const paused = otherMode.set('paused');
  const resumed = otherMode.set('active');
  assert.equal(paused.mode, 'paused');
  assert.notEqual(resumed.epoch, first.epoch);
  hold.release();
  await assert.rejects(async () => pending, /epoch changed|paused/i);
  assert.ok(h.submitEpochs.length >= 1);
  assert.ok(h.submitEpochs.every(epoch => epoch === first.epoch), 'the suspended caller submitted with the old exact epoch');
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM assignments').get().n, 0, 'the suspended old caller must not create an assignment');
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM mail').get().n, 0, 'the suspended old caller must not create mail');
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM assignment_outbox').get().n, 0);
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM crew_run_claims').get().n, 1, 'the claim remains as an unresolved recovery point');
  assert.throws(() => h.mode.requireEpoch(first.epoch), /epoch changed|paused/i);
  assert.equal(h.mode.requireEpoch(resumed.epoch), true);

  const before = h.counts();
  const recovery = await h.callRun('session_link_run', { run_id: run.runID, action: 'advance' });
  assert.match(JSON.stringify(recovery), /attention|claim without|receipt/i);
  assert.deepEqual(h.counts(), before, 'resume must not auto-resend the old claim');
  assert.equal(h.detail(run.runID).status, 'attention');
  otherDb.close();
});

test('generic assignment, applied pickups and reports remain allowed while run work is paused', async t => {
  const h = mailbox(t, 'legacy');
  h.mode.set('active');
  const run = await startRun(h);
  await h.callRun('session_link_run', { run_id: run.runID, action: 'advance' });
  h.mode.set('paused');
  const runAssignment = h.db.prepare(
    `SELECT a.* FROM assignments a JOIN assignment_attempts t ON t.id=a.current_attempt_id
     WHERE t.idempotency_source='run' LIMIT 1`
  ).get();
  assert.ok(runAssignment, 'the existing run assignment must remain');
  const runOutbox = h.db.prepare('SELECT * FROM assignment_outbox WHERE assignment_id=?').get(runAssignment.id);
  assert.ok(runOutbox);

  const generic = await h.callAssign('session_link_assign', { worker: WORKERS[1], text: 'Synthetic generic task while paused.' });
  assert.match(String(generic.content), /Assignment .* attempt /);
  const genericAssignment = h.db.prepare(
    `SELECT a.* FROM assignments a WHERE a.worker_session=? AND a.id<>? ORDER BY a.created_at DESC LIMIT 1`
  ).get(WORKERS[1], runAssignment.id);
  assert.ok(genericAssignment);
  const genericAttempt = h.db.prepare('SELECT * FROM assignment_attempts WHERE assignment_id=?').get(genericAssignment.id);
  await h.callAssignAs(WORKERS[1], 'session_link_report', { attempt_id: genericAttempt.id, state: 'picked_up' });
  await h.callAssignAs(WORKERS[1], 'session_link_report', { attempt_id: genericAttempt.id, state: 'submitted', text: 'Synthetic generic report.' });
  assert.equal(h.db.prepare('SELECT state FROM assignment_attempts WHERE id=?').get(genericAttempt.id).state, 'submitted');
  const reviewed = await h.callAssign('session_link_assignment', { assignment_id: genericAssignment.id, action: 'review', attempt_id: genericAttempt.id });
  assert.match(String(reviewed.content), /Review .*decision=reviewed/);
  assert.equal(h.db.prepare('SELECT status FROM assignments WHERE id=?').get(runAssignment.id).status, runAssignment.status, 'the existing run assignment is unchanged');
  assert.equal(h.db.prepare('SELECT status FROM assignment_outbox WHERE assignment_id=?').get(runAssignment.id).status, runOutbox.status);
});

test('a resumed explicit caller receives the active epoch as a private second submit argument', async t => {
  const h = mailbox(t, 'epoch-arg');
  const active = h.mode.set('active');
  const captured = [];
  const adapter = {
    ...h.assignments.runAdapter,
    submit: (input, epoch) => {
      captured.push(epoch);
      return h.assignments.runAdapter.submit(input, epoch);
    },
  };
  const runs = makeCrewRuns({ db: h.db, assignmentAdapter: adapter, runMode: h.mode });
  const tools = new Map(runs.tools.map(tool => [tool.name, tool]));
  const call = (name, input) => tools.get(name).execute(input, { sessionID: MANAGER, agent: 'build', id: `epoch_${captured.length}`, messageID: `epoch_msg_${captured.length}` });
  await assert.rejects(async () => call('session_link_run_start', {
    brief: 'Synthetic epoch argument test.', workers: WORKERS.map((worker, index) => ({ worker, output: `epoch output ${index}` })), idempotency_key: 'epoch-private-key', epoch: active.epoch,
  }), /unsupported|field|epoch/i);
  await call('session_link_run_start', {
    brief: 'Synthetic epoch argument test.', workers: WORKERS.map((worker, index) => ({ worker, output: `epoch output ${index}` })), idempotency_key: 'epoch-key',
  });
  const run = runs.readRuns({ manager: MANAGER }).runs[0];
  await call('session_link_run', { run_id: run.runID, action: 'advance' });
  assert.ok(captured.length >= 1);
  assert.ok(captured.every(epoch => epoch === active.epoch), 'submit must receive the exact admitted epoch as its second positional argument');
});

function stageMailbox(root, { version = 2, withRuns = true, withMode = true } = {}) {
  const file = join(root, 'mailbox.db');
  const db = new DatabaseSync(file);
  createMailSchema(db);
  if (version !== 2) db.exec(`PRAGMA user_version = ${version}`);
  if (withRuns) db.exec('CREATE TABLE IF NOT EXISTS crew_runs (id TEXT PRIMARY KEY)');
  if (withMode) makeRunMode(db, { initialize: true });
  db.close();
  return root;
}

function cli(args, env = process.env) {
  return spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 20_000, windowsHide: true });
}

test('operator CLI controls only a schema-2 temp mailbox and refuses unsafe or incomplete stages', t => {
  const roots = [];
  const newRoot = label => {
    const root = tempRoot(label);
    roots.push(root);
    return root;
  };
  t.after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });
  const validRoot = newRoot('cli-valid');
  stageMailbox(validRoot);
  const status = cli(['status', '--stage-mailbox', validRoot]);
  assert.equal(status.status, 0, status.stderr);
  const initial = JSON.parse(status.stdout.trim());
  assert.equal(initial.mode, 'paused');
  assert.match(initial.epoch, /^[0-9a-f-]{36}$/i);
  const paused = cli(['pause', '--stage-mailbox', validRoot]);
  assert.equal(paused.status, 0, paused.stderr);
  assert.equal(JSON.parse(paused.stdout.trim()).mode, 'paused');
  const resumed = cli(['resume', '--stage-mailbox', validRoot]);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout.trim()).mode, 'active');
  const reopened = cli(['status', '--stage-mailbox', validRoot]);
  assert.equal(JSON.parse(reopened.stdout.trim()).mode, 'active');

  const missingRoot = newRoot('cli-missing');
  const missing = cli(['status', '--stage-mailbox', missingRoot]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /must contain.*mailbox\.db|schema version 2/i);

  const oldRoot = newRoot('cli-old-schema');
  stageMailbox(oldRoot, { version: 1 });
  const old = cli(['status', '--stage-mailbox', oldRoot]);
  assert.equal(old.status, 1);
  assert.match(old.stderr, /schema version 2/i);

  const noModeRoot = newRoot('cli-no-mode');
  stageMailbox(noModeRoot, { withMode: false });
  const noMode = cli(['status', '--stage-mailbox', noModeRoot]);
  assert.equal(noMode.status, 1);
  assert.match(noMode.stderr, /not initialized|run mode/i);

  const noRunsRoot = newRoot('cli-no-runs');
  stageMailbox(noRunsRoot, { withRuns: false });
  const noRuns = cli(['status', '--stage-mailbox', noRunsRoot]);
  assert.equal(noRuns.status, 1);
  assert.match(noRuns.stderr, /initialized Session Crew schema-2 mailbox/i);

  // The checkout itself may be under the approved temp base. Use an existing
  // mailbox known to pass, and set a different base only in this subprocess.
  const alternateLocal = join(validRoot, 'alternate-profile', 'Local');
  mkdirSync(join(alternateLocal, 'Temp', 'opencode'), { recursive: true });
  const outsideResult = cli(['status', '--stage-mailbox', validRoot], { ...process.env, LOCALAPPDATA: alternateLocal });
  assert.equal(outsideResult.status, 1);
  assert.match(outsideResult.stderr, /outside the approved synthetic temp location|unsafe path/i);

  const linkRoot = newRoot('cli-link');
  const target = stageMailbox(newRoot('cli-link-target'));
  const link = join(linkRoot, 'linked-stage');
  try { symlinkSync(target, link, 'junction'); }
  catch { t.skip('junction creation is unavailable'); return; }
  const linked = cli(['status', '--stage-mailbox', link]);
  assert.equal(linked.status, 1);
  assert.match(linked.stderr, /existing regular directory, not a link|unsafe path/i);

});

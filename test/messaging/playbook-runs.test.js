// Synthetic contract tests for the Session Crew playbook run controller
// (checkpoint 5, first runnable text plan). No live OpenCode database,
// plugin, host, session or mailbox is read. Every fixture is a unique
// temporary SQLite database with fake host session info under the approved
// local temp directory.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createAssignmentTools } from '../../src/messaging/assignments.js';
import { makeRunMode } from '../../src/messaging/run-mode.js';
import { createPlaybookLibrary } from '../../src/messaging/playbooks/library.js';
import { makePlaybookScope } from '../../src/messaging/playbooks/host-tools.js';
import { createPlaybookRuns } from '../../src/messaging/playbooks/runs.js';

const PROJECT_A = resolve('synthetic-pb-project-a');
const PROJECT_B = resolve('synthetic-pb-project-b');
const MANAGER = 'ses_pb_manager';
const STRANGER = 'ses_pb_stranger';
const OTHER_MANAGER = 'ses_pb_other_manager';
const WORKER = 'ses_pb_worker';
const SWORKER = 'ses_pb_stranger_worker';
const FOREIGN = 'ses_pb_foreign';
const CROSS = 'ses_pb_cross';

const RUNS_TABLE = 'crew_playbook_runs';
const DISPATCH_TABLE = 'crew_playbook_run_dispatch';
const INSTRUCTIONS = 'Write the synthetic draft.\nKeep this line byte-exact.';
const BRIEF = 'Synthetic brief.\nKeep this exact. ';

const managerCall = Object.freeze({ sessionID: MANAGER });
const strangerCall = Object.freeze({ sessionID: STRANGER });

const defaultTeam = { label: 'Playbook team', roles: [{ id: 'author', agent: 'general' }] };
const defaultWorkflow = {
  label: 'Playbook single step',
  acceptance: 'human',
  steps: [{
    id: 'draft', role: 'author', kind: 'work', instructions: INSTRUCTIONS, dependsOn: [],
    output: { kind: 'text', label: 'draft output' },
  }],
};

const code = expected => error => error?.code === expected;

function tempRoot(label) {
  const base = join(process.env.LOCALAPPDATA ?? process.env.TEMP, 'Temp', 'opencode');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `sl-pb-runs-${label}-`));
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
    time: { created: now - 60_000, updated: now - 1_000, idle: now - 1_000, ...overrides.time },
  };
}

function sessionInfoMap() {
  return new Map([
    [MANAGER, info(MANAGER, PROJECT_A, { title: 'playbook manager', agent: 'build' })],
    [STRANGER, info(STRANGER, PROJECT_A, { title: 'stranger manager', agent: 'build' })],
    [WORKER, info(WORKER, PROJECT_A, { title: 'worker: author-one' })],
    [SWORKER, info(SWORKER, PROJECT_A, { title: 'worker: stranger-author' })],
    [FOREIGN, info(FOREIGN, PROJECT_A, { title: 'worker: foreign' })],
    [CROSS, info(CROSS, PROJECT_B, { title: 'worker: cross' })],
  ]);
}

async function harness(t, { admission = 'admitted', withRunMode = true } = {}) {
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
  const hooks = { onInfo: null };
  const override = { resolver: null };
  let mode = admission;

  const insertMail = row => {
    db.prepare(
      `INSERT INTO mail
        (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title, text, reply_to, kind, status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending')`
    ).run(row.id, row.created_at, row.from_session, row.from_agent ?? null, row.from_title ?? null,
      row.from_dir ?? null, row.to_session, row.to_title ?? null, row.text, row.reply_to ?? null, row.kind);
  };
  const admitMail = async row => {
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
  const getSessionInfo = async sessionID => {
    hooks.onInfo?.(sessionID);
    return states.get(sessionID) ?? null;
  };

  const runMode = makeRunMode(db, { initialize: true });
  runMode.set('active');
  const assignment = createAssignmentTools({
    db, getSessionInfo, insertMail, admitMail, ...(withRunMode ? { runMode } : {}),
  });
  const tools = new Map(assignment.tools.map(tool => [tool.name, tool]));

  const resolveScope = async call => {
    if (override.resolver) return override.resolver(call);
    const scoped = states.get(call.sessionID);
    return scoped ? { manager: call.sessionID, projectID: scoped.projectID } : null;
  };
  const library = createPlaybookLibrary({ db, resolveScope, initialize: true });

  let submitCalls = 0;
  const adapter = Object.freeze({
    checkWorkers: assignment.runAdapter.checkWorkers,
    lookup: assignment.runAdapter.lookup,
    submit: async (input, epoch, checkDispatch) => {
      submitCalls += 1;
      return assignment.runAdapter.submit(input, epoch, checkDispatch);
    },
  });
  const runs = createPlaybookRuns({
    db, library, resolveScope, assignmentAdapter: adapter,
    ...(withRunMode ? { runMode } : {}), initialize: true,
  });

  const seedWorker = ({ sessionID, name, manager = MANAGER }) => {
    db.prepare(
      `INSERT INTO workers (session_id, name, title, role, manager, hired_at, status)
       VALUES (?,?,?,?,?,?, 'active')`
    ).run(sessionID, name, `worker: ${name}`, 'synthetic role', manager, Date.now() - 1000);
  };
  seedWorker({ sessionID: WORKER, name: 'author-one' });
  seedWorker({ sessionID: SWORKER, name: 'stranger-author', manager: STRANGER });
  seedWorker({ sessionID: FOREIGN, name: 'foreign', manager: OTHER_MANAGER });
  seedWorker({ sessionID: CROSS, name: 'cross' });

  await library.save({ kind: 'team', id: 'crew', expectedRevision: 0, definition: defaultTeam }, managerCall);
  await library.save({ kind: 'workflow', id: 'flow', expectedRevision: 0, definition: defaultWorkflow }, managerCall);

  let callSeq = 0;
  const call = (sessionID = MANAGER) => Object.freeze({
    sessionID, agent: 'build', id: `call_${++callSeq}`, messageID: `msg_${++callSeq}`,
  });
  const h = {
    root, db, states, hooks, override, runMode, runs, library, tools, submitCalls: () => submitCalls,
    assignment,
    call,
    prepare: (overrides = {}, hostCall = managerCall) => runs.prepare({
      team: { id: 'crew', revision: 1 },
      workflow: { id: 'flow', revision: 1 },
      worker: WORKER,
      idempotency_key: 'pb-key',
      brief: BRIEF,
      ...overrides,
    }, hostCall),
    read: (runID, hostCall = managerCall) => runs.read({ run_id: runID }, hostCall),
    advance: (runID, hostCall = managerCall) => runs.advance({ run_id: runID }, hostCall),
    report: (input, sessionID = WORKER) => tools.get('session_link_report').execute(input, call(sessionID)),
    count: table => Number(db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n),
    counts: () => ({
      runs: Number(db.prepare(`SELECT COUNT(*) n FROM ${RUNS_TABLE}`).get().n),
      dispatch: Number(db.prepare(`SELECT COUNT(*) n FROM ${DISPATCH_TABLE}`).get().n),
      assignments: Number(db.prepare(`SELECT COUNT(*) n FROM assignments`).get().n),
      attempts: Number(db.prepare(`SELECT COUNT(*) n FROM assignment_attempts`).get().n),
      outbox: Number(db.prepare(`SELECT COUNT(*) n FROM assignment_outbox`).get().n),
      mail: Number(db.prepare(`SELECT COUNT(*) n FROM mail`).get().n),
    }),
    runRow: runID => db.prepare(`SELECT * FROM ${RUNS_TABLE} WHERE id=?`).get(runID) ?? null,
    claimRow: runID => db.prepare(`SELECT * FROM ${DISPATCH_TABLE} WHERE run_id=?`).get(runID) ?? null,
    latestMail: () => db.prepare(`SELECT * FROM mail ORDER BY created_at DESC, rowid DESC LIMIT 1`).get() ?? null,
  };
  t.after(async () => {
    try { db.close(); } catch { /* already closed */ }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try { rmSync(root, { recursive: true, force: true }); break; }
      catch (error) { if (attempt === 4) throw error; await new Promise(resolveWait => setTimeout(resolveWait, 50)); }
    }
  });
  return h;
}

test('run storage is explicit, exact-DDL, immutable and never silently repaired', t => {
  const root = tempRoot('schema');
  const db = new DatabaseSync(join(root, 'mailbox.db'));
  t.after(async () => {
    try { db.close(); } catch { /* already closed */ }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try { rmSync(root, { recursive: true, force: true }); break; }
      catch (error) { if (attempt === 4) throw error; await new Promise(wait => setTimeout(wait, 50)); }
    }
  });
  const resolveScope = async () => ({ manager: MANAGER, projectID: 'project-a' });
  const library = createPlaybookLibrary({ db, resolveScope, initialize: true });
  const base = {
    db, library, resolveScope,
    assignmentAdapter: { checkWorkers() {}, submit() {}, lookup() {} },
  };

  assert.throws(() => createPlaybookRuns({ ...base, initialize: false }), code('PLAYBOOK_RUN_NOT_INITIALIZED'));
  assert.equal(db.prepare(`SELECT 1 FROM sqlite_master WHERE name=?`).get(RUNS_TABLE), undefined,
    'initialize=false must not create the run tables');

  const made = createPlaybookRuns({ ...base, initialize: true });
  assert.deepEqual(Object.keys(made).sort(), ['advance', 'prepare', 'read']);
  assert.ok(Object.isFrozen(made));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND tbl_name=?").get(RUNS_TABLE).n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND tbl_name=?").get(DISPATCH_TABLE).n, 0);
  assert.doesNotThrow(() => createPlaybookRuns({ ...base, initialize: false }));

  db.exec(`DROP TRIGGER main.crew_playbook_runs_immutable_update`);
  assert.throws(() => createPlaybookRuns({ ...base, initialize: false }), code('PLAYBOOK_RUN_SCHEMA_INVALID'));
  assert.throws(() => createPlaybookRuns({ ...base, initialize: true }), code('PLAYBOOK_RUN_SCHEMA_INVALID'),
    'explicit initialize does not recreate a missing trigger');

  db.exec(`CREATE TRIGGER main.crew_playbook_runs_immutable_update
    BEFORE UPDATE ON main.crew_playbook_runs
    BEGIN SELECT RAISE(ABORT, 'crew playbook runs are immutable'); END`);
  db.exec(`ALTER TABLE ${DISPATCH_TABLE} ADD COLUMN extra TEXT`);
  assert.throws(() => createPlaybookRuns({ ...base, initialize: false }), code('PLAYBOOK_RUN_SCHEMA_INVALID'));
  assert.equal(db.prepare(`PRAGMA table_info(${DISPATCH_TABLE})`).all().length, 14, 'no repair of an extra column');

  db.exec(`ALTER TABLE ${DISPATCH_TABLE} DROP COLUMN extra`);
  db.exec(`CREATE TRIGGER main.shadow_dispatch_trigger
    BEFORE UPDATE ON main.${DISPATCH_TABLE}
    BEGIN SELECT RAISE(ABORT, 'shadow'); END`);
  assert.throws(() => createPlaybookRuns({ ...base, initialize: false }), code('PLAYBOOK_RUN_SCHEMA_INVALID'));

  for (const bad of [
    { ...base, library: null },
    { ...base, resolveScope: null },
    { ...base, assignmentAdapter: { checkWorkers() {}, submit() {} } },
    { ...base, runMode: { begin: 'nope' } },
    { ...base, initialize: 'yes' },
  ]) {
    assert.throws(() => createPlaybookRuns(bad), TypeError);
  }
});

test('prepare stores bounded immutable metadata with no dispatch side effects, even while paused', async t => {
  const h = await harness(t);
  h.runMode.set('paused');
  const prepared = await h.prepare();

  assert.deepEqual(Object.keys(prepared).sort(), ['createdAt', 'dispatch', 'runID', 'team', 'worker', 'workflow']);
  assert.ok(Object.isFrozen(prepared) && Object.isFrozen(prepared.team) && Object.isFrozen(prepared.dispatch));
  const workflowHead = await h.library.read({ kind: 'workflow', id: 'flow' }, managerCall);
  const teamHead = await h.library.read({ kind: 'team', id: 'crew' }, managerCall);
  assert.deepEqual(prepared.team, { id: 'crew', revision: 1, digest: teamHead.digest });
  assert.deepEqual(prepared.workflow, { id: 'flow', revision: 1, digest: workflowHead.digest });
  assert.equal(prepared.worker, WORKER);
  assert.deepEqual(prepared.dispatch, {
    status: 'pending', claimed: false, assignmentID: null, attemptID: null,
    workState: null, assignmentStatus: null, lastError: null,
  });

  const row = h.runRow(prepared.runID);
  assert.equal(row.manager_session, MANAGER);
  assert.equal(row.project_id, 'project-a');
  assert.equal(row.idempotency_key, 'pb-key');
  assert.equal(row.instructions, INSTRUCTIONS, 'instructions are stored byte-preserved');
  assert.equal(row.brief, BRIEF, 'brief is stored byte-preserved, not trimmed');
  assert.equal(row.role_id, 'author');
  assert.equal(row.step_id, 'draft');

  const before = h.counts();
  assert.deepEqual(before, { runs: 1, dispatch: 0, assignments: 0, attempts: 0, outbox: 0, mail: 0 },
    'prepare creates no claim, outbox row, task or mail, even while paused');

  const replay = await h.prepare();
  assert.equal(replay.runID, prepared.runID);
  assert.equal(h.counts().runs, 1);

  await assert.rejects(h.prepare({ brief: 'A different brief for the same key.' }), code('PLAYBOOK_RUN_IDEMPOTENCY_CONFLICT'));
  assert.equal(h.counts().runs, 1);

  assert.throws(() => h.db.prepare(`UPDATE ${RUNS_TABLE} SET brief='tampered'`).run(), /immutable/);
  assert.throws(() => h.db.prepare(`DELETE FROM ${RUNS_TABLE}`).run(), /immutable/);
});

test('prepare accepts only closed, exact input and never an action or actor field', async t => {
  const h = await harness(t);
  const cases = [
    [{ action: 'prepare', team: { id: 'crew', revision: 1 }, workflow: { id: 'flow', revision: 1 }, worker: WORKER, idempotency_key: 'k', brief: 'b' }, /unsupported property "action"/],
    [{ team: { id: 'crew', revision: 1 }, workflow: { id: 'flow', revision: 1 }, worker: WORKER, idempotency_key: 'k', brief: 'b', manager: 'ses_someone' }, /unsupported property "manager"/],
    [{ team: { id: 'crew', revision: 1 }, workflow: { id: 'flow', revision: 1 }, worker: WORKER, idempotency_key: 'k', brief: 'b', model: { providerID: 'p', id: 'm' } }, /unsupported property "model"/],
    [{ team: { id: 'crew', revision: 1 }, workflow: { id: 'flow', revision: 1 }, worker: WORKER, idempotency_key: 'k' }, /prepare.brief is required/],
    [{ team: { id: 'crew' }, workflow: { id: 'flow', revision: 1 }, worker: WORKER, idempotency_key: 'k', brief: 'b' }, /prepare.team.revision is required/],
    [{ team: { id: 'crew', revision: 1 }, workflow: { id: 'flow', revision: 1 }, worker: 'author-one', idempotency_key: 'k', brief: 'b' }, /exact full session ID/],
    [{ team: { id: 'crew', revision: 1 }, workflow: { id: 'flow', revision: 1 }, worker: WORKER, idempotency_key: 'x'.repeat(121), brief: 'b' }, /at most 120 characters/],
    [{ team: { id: 'crew', revision: 1 }, workflow: { id: 'flow', revision: 1 }, worker: WORKER, idempotency_key: 'k', brief: 'b'.repeat(10_001) }, /at most 10000 UTF-8 bytes/],
  ];
  for (const [input, pattern] of cases) {
    await assert.rejects(h.runs.prepare(input, managerCall), pattern);
  }
  await assert.rejects(h.prepare({}, { sessionID: 'not-a-ses-id' }), /exact manager session ID/);
  const withSymbol = { team: { id: 'crew', revision: 1 }, workflow: { id: 'flow', revision: 1 }, worker: WORKER, idempotency_key: 'k', brief: 'b' };
  withSymbol[Symbol('extra')] = true;
  await assert.rejects(h.prepare(withSymbol), /symbol properties/);
  await assert.rejects(h.runs.prepare(new Proxy({
    team: { id: 'crew', revision: 1 }, workflow: { id: 'flow', revision: 1 },
    worker: WORKER, idempotency_key: 'k', brief: 'b',
  }, {}), managerCall), /Proxy/);
  assert.deepEqual(h.counts(), { runs: 0, dispatch: 0, assignments: 0, attempts: 0, outbox: 0, mail: 0 },
    'rejected prepares write nothing');
});

test('prepare refuses unknown pins and every plan except one work text step without dependencies', async t => {
  const h = await harness(t);
  await assert.rejects(h.prepare({ workflow: { id: 'flow', revision: 2 } }), code('PLAYBOOK_RUN_UNKNOWN_REVISION'));
  await assert.rejects(h.prepare({ team: { id: 'crew', revision: 7 } }), code('PLAYBOOK_RUN_UNKNOWN_REVISION'));

  const twoStep = {
    label: 'Two steps', acceptance: 'human',
    steps: [
      { id: 'draft', role: 'author', kind: 'work', instructions: 'Draft.', dependsOn: [], output: { kind: 'text', label: 'draft' } },
      { id: 'deliver', role: 'author', kind: 'work', instructions: 'Deliver.', dependsOn: ['draft'], output: { kind: 'text', label: 'deliver' } },
    ],
  };
  const fileOutput = {
    label: 'File output', acceptance: 'human',
    steps: [{ id: 'draft', role: 'author', kind: 'work', instructions: 'Draft.', dependsOn: [], output: { kind: 'file', label: 'artifact' } }],
  };
  const reviewStep = {
    label: 'Review step', acceptance: 'human',
    steps: [
      { id: 'draft', role: 'author', kind: 'work', instructions: 'Draft.', dependsOn: [], output: { kind: 'text', label: 'draft' } },
      { id: 'review', role: 'author', kind: 'review', instructions: 'Review.', dependsOn: ['draft'], output: { kind: 'text', label: 'review' } },
    ],
  };
  const unboundRole = {
    label: 'Unbound role', acceptance: 'human',
    steps: [{ id: 'draft', role: 'ghost', kind: 'work', instructions: 'Draft.', dependsOn: [], output: { kind: 'text', label: 'draft' } }],
  };
  await h.library.save({ kind: 'workflow', id: 'two', expectedRevision: 0, definition: twoStep }, managerCall);
  await h.library.save({ kind: 'workflow', id: 'file', expectedRevision: 0, definition: fileOutput }, managerCall);
  await h.library.save({ kind: 'workflow', id: 'review', expectedRevision: 0, definition: reviewStep }, managerCall);
  await h.library.save({ kind: 'workflow', id: 'unbound', expectedRevision: 0, definition: unboundRole }, managerCall);

  await assert.rejects(h.prepare({ workflow: { id: 'two', revision: 1 } }), code('PLAYBOOK_RUN_UNSUPPORTED_PLAN'));
  await assert.rejects(h.prepare({ workflow: { id: 'file', revision: 1 } }), code('PLAYBOOK_RUN_UNSUPPORTED_PLAN'));
  await assert.rejects(h.prepare({ workflow: { id: 'review', revision: 1 } }), code('PLAYBOOK_RUN_UNSUPPORTED_PLAN'));
  await assert.rejects(h.prepare({ workflow: { id: 'unbound', revision: 1 } }), /unbound team role/);
  assert.deepEqual(h.counts(), { runs: 0, dispatch: 0, assignments: 0, attempts: 0, outbox: 0, mail: 0 });
});

test('prepare verifies the trusted scope and the adapter-checked owned full worker ID', async t => {
  const h = await harness(t);
  // The injected library shares the trusted resolver and refuses a scope that
  // does not match the captured caller before the run controller runs.
  h.override.resolver = () => ({ manager: OTHER_MANAGER, projectID: 'project-a' });
  await assert.rejects(h.prepare(), code('PLAYBOOK_SCOPE_UNVERIFIED'));

  h.override.resolver = () => null;
  await assert.rejects(h.prepare(), code('PLAYBOOK_SCOPE_UNVERIFIED'));

  h.override.resolver = () => new Proxy({ manager: MANAGER, projectID: 'project-a' }, {});
  await assert.rejects(h.prepare(), code('PLAYBOOK_SCOPE_UNVERIFIED'));
  h.override.resolver = null;

  await assert.rejects(h.prepare({ worker: FOREIGN }), /not an exact active worker/);
  await assert.rejects(h.prepare({ worker: CROSS }), /another OpenCode project/);

  // The trusted resolver and the adapter-verified native scope disagree:
  // both native sessions are in project-b while the resolver reports the
  // stored project-a scope.
  h.states.set(MANAGER, info(MANAGER, PROJECT_B));
  h.states.set(WORKER, info(WORKER, PROJECT_B));
  h.override.resolver = () => ({ manager: MANAGER, projectID: 'project-a' });
  await assert.rejects(h.prepare(), code('PLAYBOOK_RUN_SCOPE_UNVERIFIED'));
  h.override.resolver = null;

  assert.deepEqual(h.counts(), { runs: 0, dispatch: 0, assignments: 0, attempts: 0, outbox: 0, mail: 0 });
});

test('explicit advance claims once, dispatches the frozen body and reports admission distinctly from work', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  const result = await h.advance(prepared.runID);

  assert.equal(result.dispatch.status, 'admitted');
  assert.equal(result.dispatch.claimed, true);
  assert.equal(result.dispatch.workState, 'created');
  assert.equal(result.dispatch.assignmentStatus, 'open');
  assert.ok(result.dispatch.assignmentID && result.dispatch.attemptID);
  assert.equal(h.submitCalls(), 1);

  const counts = h.counts();
  assert.deepEqual(
    [counts.dispatch, counts.assignments, counts.attempts, counts.outbox, counts.mail],
    [1, 1, 1, 1, 1],
  );

  const claim = h.claimRow(prepared.runID);
  assert.equal(claim.state, 'receipt');
  assert.equal(claim.claim_key, `run_playbook_${prepared.runID}`);
  assert.equal(claim.admission_state, 'admitted');
  const attempt = h.db.prepare(`SELECT * FROM assignment_attempts WHERE id=?`).get(result.dispatch.attemptID);
  assert.equal(attempt.idempotency_source, 'run');
  assert.equal(attempt.idempotency_key, `run_playbook_${prepared.runID}`);
  assert.equal(attempt.text, claim.body, 'the dispatched task bytes equal the frozen claim body');
  const mail = h.latestMail();
  assert.ok(mail.text.includes(INSTRUCTIONS), 'mail carries byte-preserved instructions');
  assert.ok(mail.text.includes(BRIEF.trim()), 'mail carries the brief');
  assert.ok(mail.text.includes(prepared.runID));

  // A subsequent advance only looks up the exact assignment.
  const again = await h.advance(prepared.runID);
  assert.equal(again.dispatch.assignmentID, result.dispatch.assignmentID);
  assert.equal(again.dispatch.attemptID, result.dispatch.attemptID);
  assert.equal(h.submitCalls(), 1);
  assert.equal(h.counts().assignments, 1);
  assert.equal(h.counts().mail, 1);

  // Work progress is reported distinctly from dispatch admission.
  await h.report({ attempt_id: result.dispatch.attemptID, state: 'picked_up' });
  await h.report({ attempt_id: result.dispatch.attemptID, state: 'submitted', text: 'SYNTHETIC submitted work' });
  const afterWork = await h.read(prepared.runID);
  assert.equal(afterWork.dispatch.status, 'admitted');
  assert.equal(afterWork.dispatch.workState, 'submitted');
  assert.equal(afterWork.dispatch.assignmentStatus, 'submitted');

  // A superseded outbox row projects as superseded, still distinct from work.
  h.db.prepare(`UPDATE assignment_outbox SET status='pending', superseded_at=?`).run(Date.now());
  const superseded = await h.read(prepared.runID);
  assert.equal(superseded.dispatch.status, 'superseded');
  assert.equal(superseded.dispatch.workState, 'submitted');
});

test('advance refuses a paused mode and a changed epoch before any claim or assignment exists', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  h.runMode.set('paused');
  await assert.rejects(h.advance(prepared.runID), code('RUN_MODE_PAUSED'));
  assert.deepEqual(h.counts(), { runs: 1, dispatch: 0, assignments: 0, attempts: 0, outbox: 0, mail: 0 });
  h.runMode.set('active');

  // The epoch flips between the captured begin() and the claim transaction.
  h.override.resolver = () => {
    h.override.resolver = null;
    h.runMode.set('paused');
    h.runMode.set('active');
    return { manager: MANAGER, projectID: 'project-a' };
  };
  await assert.rejects(h.advance(prepared.runID), code('RUN_MODE_CHANGED'));
  assert.deepEqual(h.counts(), { runs: 1, dispatch: 0, assignments: 0, attempts: 0, outbox: 0, mail: 0 });
  assert.equal(h.submitCalls(), 0);
});

test('a native move during worker verification cannot bind another project to the source project’s definitions', async t => {
  const h = await harness(t);
  h.hooks.onInfo = () => {
    h.hooks.onInfo = null;
    h.states.set(MANAGER, info(MANAGER, PROJECT_B));
    h.states.set(WORKER, info(WORKER, PROJECT_B));
  };
  await assert.rejects(h.prepare(), code('PLAYBOOK_RUN_SCOPE_UNVERIFIED'));
  assert.deepEqual(h.counts(), {runs:0,dispatch:0,assignments:0,attempts:0,outbox:0,mail:0});
});

test('the production scope adapter also refuses final same-project directory drift', async t => {
  const h = await harness(t);
  const resolveScope = makePlaybookScope({getSessionInfo: async sessionID => h.states.get(sessionID),
    location:{directory:PROJECT_A,project:{id:'project-a'}}});
  const controller = createPlaybookRuns({db:h.db,library:h.library,resolveScope,assignmentAdapter:h.assignment.runAdapter,runMode:h.runMode});
  const {runID} = await h.prepare();
  h.hooks.onInfo = sessionID => {
    if (sessionID !== WORKER) return;
    h.hooks.onInfo = null;
    h.states.set(MANAGER, info(MANAGER, resolve(PROJECT_A,'sibling'), {projectID:'project-a'}));
  };
  const result = await controller.advance({run_id:runID},h.call());
  assert.equal(result.dispatch.status,'attention');
  assert.equal(h.counts().assignments,0);
  assert.equal(h.counts().mail,0);
});

test('the legacy prepare variant checks the shared key namespace under the same write transaction', async t => {
  const h = await harness(t);
  const controller=createPlaybookRuns({db:h.db,library:h.library,resolveScope:async call=>({manager:call.sessionID,projectID:'project-a'}),
    assignmentAdapter:h.assignment.runAdapter,runMode:h.runMode,prepareFence: input=>{
      assert(h.db.isTransaction);
      assert.deepEqual(input,{manager:MANAGER,projectID:'project-a',key:'reserved-by-graph'});
      return false;
    }});
  await assert.rejects(controller.prepare({team:{id:'crew',revision:1},workflow:{id:'flow',revision:1},worker:WORKER,
    idempotency_key:'reserved-by-graph',brief:BRIEF},h.call()),code('PLAYBOOK_RUN_IDEMPOTENCY_CONFLICT'));
  assert.deepEqual(h.counts(),{runs:0,dispatch:0,assignments:0,attempts:0,outbox:0,mail:0});
});

test('an expired claim cannot create an assignment if a slow native lookup eventually returns', async t => {
  const h = await harness(t);
  const {runID} = await h.prepare();
  h.hooks.onInfo = () => {
    h.hooks.onInfo = null;
    h.db.prepare(`UPDATE ${DISPATCH_TABLE} SET lease_until=0 WHERE run_id=?`).run(runID);
  };
  const result = await h.advance(runID);
  assert.equal(result.dispatch.status,'attention');
  assert.equal(h.counts().assignments,0);
  assert.equal((await h.advance(runID)).dispatch.status,'attention');
  assert.equal(h.submitCalls(),1);
});

test('the commit guard refuses a moved native manager scope inside the submit transaction and never resends', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  // Manager and worker both natively moved to project-b after prepare, while
  // the trusted resolver still reports the stored project-a scope. The
  // adapter-level project comparison passes; only the controller's commit
  // guard catches the mismatch with the stored run project.
  h.states.set(MANAGER, info(MANAGER, PROJECT_B));
  h.states.set(WORKER, info(WORKER, PROJECT_B));
  h.override.resolver = () => ({ manager: MANAGER, projectID: 'project-a' });

  const result = await h.advance(prepared.runID);
  assert.equal(result.dispatch.status, 'attention');
  assert.equal(h.counts().assignments, 0);
  assert.equal(h.counts().mail, 0);
  assert.equal(h.submitCalls(), 1);

  const again = await h.advance(prepared.runID);
  assert.equal(again.dispatch.status, 'attention');
  assert.equal(h.submitCalls(), 1, 'a persisted claim is never resent');
  assert.equal(h.counts().assignments, 0);
});

test('the commit guard refuses when the persisted claim changes or the mode pauses inside the submit transaction', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  h.hooks.onInfo = () => {
    h.hooks.onInfo = null;
    h.db.prepare(`UPDATE ${DISPATCH_TABLE} SET state='attention' WHERE run_id=?`).run(prepared.runID);
  };
  const tampered = await h.advance(prepared.runID);
  assert.equal(tampered.dispatch.status, 'attention');
  assert.equal(h.counts().assignments, 0, 'the claim recheck aborted the assignment commit');
  assert.equal(h.counts().mail, 0);

  const second = await h.prepare({ idempotency_key: 'pb-key-2' });
  h.hooks.onInfo = () => {
    h.hooks.onInfo = null;
    h.runMode.set('paused');
  };
  await assert.rejects(h.advance(second.runID), code('RUN_MODE_PAUSED'));
  assert.equal(h.counts().assignments, 0, 'both guarded runs were refused before any assignment commit');
  const claim = h.claimRow(second.runID);
  assert.equal(claim.state, 'claimed', 'the unresolved claim is preserved without an attention record');

  h.runMode.set('active');
  const resumed = await h.advance(second.runID);
  assert.equal(resumed.dispatch.status, 'pending', 'the live lease reports an in-flight dispatch, not a resend');
  assert.equal(h.submitCalls(), 2, 'exactly one submit per run');
  assert.equal(h.counts().assignments, 0);
});

test('a stale claim without a receipt becomes attention and is never replayed', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  const now = Date.now();
  h.db.prepare(
    `INSERT INTO ${DISPATCH_TABLE}
      (run_id, claim_key, state, body, body_sha256, lease_until, created_at, updated_at)
     VALUES (?,?,?,?,?,0,?,?)`
  ).run(prepared.runID, `run_playbook_${prepared.runID}`, 'claimed', 'SYNTHETIC STALE BODY', 'stale-hash', now - 60_000, now - 60_000);

  const result = await h.advance(prepared.runID);
  assert.equal(result.dispatch.status, 'attention');
  assert.equal(result.dispatch.lastError, 'claim without an assignment receipt; it will not be replayed automatically.');
  assert.equal(h.submitCalls(), 0, 'the controller never resubmitted the stale claim');
  assert.deepEqual(h.counts(), { runs: 1, dispatch: 1, assignments: 0, attempts: 0, outbox: 0, mail: 0 });
});

test('an exact reopen recovers a committed assignment from the reserved key without resending', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  const claimKey = `run_playbook_${prepared.runID}`;
  const now = Date.now();
  h.db.prepare(
    `INSERT INTO ${DISPATCH_TABLE}
      (run_id, claim_key, state, body, body_sha256, lease_until, created_at, updated_at)
     VALUES (?,?,?,?,?,0,?,?)`
  ).run(prepared.runID, claimKey, 'claimed', 'SYNTHETIC RECOVERED BODY', 'recovered-hash', now, now);
  // The controller crashed after the claim: the assignment adapter itself
  // committed the dispatch under the same reserved key.
  const direct = await h.assignment.runAdapter.submit(
    { manager: MANAGER, worker: WORKER, key: claimKey, text: 'SYNTHETIC RECOVERED BODY' },
    h.runMode.begin(),
  );

  const result = await h.advance(prepared.runID);
  assert.equal(result.dispatch.status, 'admitted');
  assert.equal(result.dispatch.assignmentID, direct.assignmentID);
  assert.equal(result.dispatch.attemptID, direct.attemptID);
  assert.equal(h.submitCalls(), 0, 'recovery only looked up the exact assignment');
  assert.equal(h.counts().assignments, 1);
  assert.equal(h.claimRow(prepared.runID).state, 'receipt');

  const seen = await h.read(prepared.runID);
  assert.equal(seen.dispatch.attemptID, direct.attemptID);
});

test('foreign managers, moved scopes and malformed run IDs are refused without writes', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();

  await assert.rejects(h.read(prepared.runID, strangerCall), code('PLAYBOOK_RUN_NOT_FOUND'));
  await assert.rejects(h.advance(prepared.runID, strangerCall), code('PLAYBOOK_RUN_NOT_FOUND'));
  await assert.rejects(h.read('pbrun_00000000-0000-4000-8000-000000000000'), code('PLAYBOOK_RUN_NOT_FOUND'));
  await assert.rejects(h.advance('not-a-run-id'), /exact playbook run ID/);
  await assert.rejects(h.runs.read({ run_id: prepared.runID, action: 'read' }, managerCall), /unsupported property "action"/);
  assert.deepEqual(h.counts(), { runs: 1, dispatch: 0, assignments: 0, attempts: 0, outbox: 0, mail: 0 });

  // The stored manager session moved to another project: both read and
  // advance refuse before any write.
  h.override.resolver = () => ({ manager: MANAGER, projectID: 'project-b' });
  await assert.rejects(h.read(prepared.runID), code('PLAYBOOK_RUN_SCOPE_UNVERIFIED'));
  await assert.rejects(h.advance(prepared.runID), code('PLAYBOOK_RUN_SCOPE_UNVERIFIED'));
  h.override.resolver = null;
  assert.deepEqual(h.counts(), { runs: 1, dispatch: 0, assignments: 0, attempts: 0, outbox: 0, mail: 0 });

  // Idempotency is scoped to the exact manager and project: another manager
  // may use the same key for its own run, from its own scoped definitions.
  await h.library.save({ kind: 'team', id: 'crew', expectedRevision: 0, definition: defaultTeam }, strangerCall);
  await h.library.save({ kind: 'workflow', id: 'flow', expectedRevision: 0, definition: defaultWorkflow }, strangerCall);
  const strangerRun = await h.prepare({ worker: SWORKER, brief: 'Stranger brief.' }, strangerCall);
  assert.notEqual(strangerRun.runID, prepared.runID);
  assert.equal(h.counts().runs, 2);
});

test('concurrent advances dispatch exactly once and concurrent prepares store exactly one run', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  const [first, second] = await Promise.all([
    h.advance(prepared.runID),
    h.advance(prepared.runID),
  ]);
  assert.equal(first.dispatch.claimed, true);
  assert.equal(second.dispatch.claimed, true);
  for (const result of [first, second]) {
    assert.ok(['pending', 'admitted', 'attention'].includes(result.dispatch.status));
    if (result.dispatch.assignmentID) {
      assert.equal(result.dispatch.assignmentID, first.dispatch.assignmentID ?? second.dispatch.assignmentID);
    }
  }
  assert.equal(h.submitCalls(), 1);
  const counts = h.counts();
  assert.deepEqual(
    [counts.dispatch, counts.assignments, counts.attempts, counts.outbox, counts.mail],
    [1, 1, 1, 1, 1],
  );
  const final = await h.advance(prepared.runID);
  assert.equal(final.dispatch.status, 'admitted');
  assert.equal(final.dispatch.assignmentID, (first.dispatch.assignmentID ?? second.dispatch.assignmentID));
  assert.equal(h.submitCalls(), 1);

  const [kept, rejected] = await Promise.allSettled([
    h.prepare({ idempotency_key: 'race-key', brief: 'Race brief one.' }),
    h.prepare({ idempotency_key: 'race-key', brief: 'Race brief two.' }),
  ]);
  assert.equal(kept.status, 'fulfilled');
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.reason?.code, 'PLAYBOOK_RUN_IDEMPOTENCY_CONFLICT');
  assert.equal(h.counts().runs, 2);
});

test('admission failure and pending outbox states are reported distinctly from work', async t => {
  const h = await harness(t, { admission: 'failed' });
  const prepared = await h.prepare();
  const failed = await h.advance(prepared.runID);
  assert.equal(failed.dispatch.status, 'failed');
  assert.equal(failed.dispatch.claimed, true);
  assert.equal(failed.dispatch.workState, 'created');
  assert.equal(h.counts().assignments, 1);

  const pending = await harness(t, { admission: 'pending' });
  const pendingRun = await pending.prepare();
  const dispatched = await pending.advance(pendingRun.runID);
  assert.equal(dispatched.dispatch.status, 'pending');
  assert.equal(dispatched.dispatch.claimed, true, 'a dispatched run is distinguished from an undispatched one');
  assert.ok(dispatched.dispatch.assignmentID, 'the exact assignment is still identified');
});

test('stored drift is detected on read and advance, and read stays strictly read-only', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  const dispatched = await h.advance(prepared.runID);
  await h.report({ attempt_id: dispatched.dispatch.attemptID, state: 'picked_up' });
  await h.report({ attempt_id: dispatched.dispatch.attemptID, state: 'submitted', text: 'SYNTHETIC work' });

  const before = h.claimRow(prepared.runID);
  const observed = await h.read(prepared.runID);
  assert.equal(observed.dispatch.workState, 'submitted');
  const after = h.claimRow(prepared.runID);
  assert.equal(after.updated_at, before.updated_at, 'read persisted no observation');
  assert.equal(after.state, before.state);

  // Tamper with the immutable run row behind the triggers' back, then restore
  // the exact trigger DDL so only the stored bytes differ.
  h.db.exec(`DROP TRIGGER main.crew_playbook_runs_immutable_update`);
  h.db.exec(`DROP TRIGGER main.crew_playbook_runs_immutable_delete`);
  h.db.prepare(`UPDATE ${RUNS_TABLE} SET payload_hash=? WHERE id=?`).run('f'.repeat(64), prepared.runID);
  h.db.exec(`CREATE TRIGGER main.crew_playbook_runs_immutable_update
    BEFORE UPDATE ON main.crew_playbook_runs
    BEGIN
      SELECT RAISE(ABORT, 'crew playbook runs are immutable');
    END`);
  h.db.exec(`CREATE TRIGGER main.crew_playbook_runs_immutable_delete
    BEFORE DELETE ON main.crew_playbook_runs
    BEGIN
      SELECT RAISE(ABORT, 'crew playbook runs are immutable');
    END`);
  assert.doesNotThrow(() => createPlaybookRuns({
    db: h.db, library: h.library, resolveScope: async call => {
      const scoped = h.states.get(call.sessionID);
      return scoped ? { manager: call.sessionID, projectID: scoped.projectID } : null;
    }, assignmentAdapter: h.assignment.runAdapter, runMode: h.runMode, initialize: false,
  }));
  await assert.rejects(h.read(prepared.runID), code('PLAYBOOK_RUN_STORED_DRIFT'));
  await assert.rejects(h.advance(prepared.runID), code('PLAYBOOK_RUN_STORED_DRIFT'));
});

test('the controller works without a run mode policy when none is injected', async t => {
  const h = await harness(t, { withRunMode: false });
  const prepared = await h.prepare();
  const result = await h.advance(prepared.runID);
  assert.equal(result.dispatch.status, 'admitted');
  assert.equal(h.counts().assignments, 1);
  const observed = await h.read(prepared.runID);
  assert.equal(observed.dispatch.assignmentID, result.dispatch.assignmentID);
});

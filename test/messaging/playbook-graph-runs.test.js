// Synthetic contract tests for the Session Crew playbook graph run controller
// (checkpoint 6, bounded text graph). No live OpenCode database, plugin,
// host, session or mailbox is read. Every fixture is a unique temporary
// SQLite database with fake host session info under the approved local temp
// directory.
//
// The shared exact text-proof/framing seam defaults to the accepted
// ./flow-proofs.js exports and is exercised against that real module by the
// default-seam test below. Other tests inject local fixtures implementing the
// same frozen interface so proof corruption can be simulated; they are
// complete test fixtures, not stubs.
//
// The file-output tests (checkpoint 8a) use the real ./file-proofs.js
// immutable catalog and the controller's default real file framing seam, the
// same trusted objects the private stage assembly injects.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createAssignmentTools } from '../../src/messaging/assignments.js';
import { makeRunMode } from '../../src/messaging/run-mode.js';
import { createPlaybookLibrary } from '../../src/messaging/playbooks/library.js';
import { makePlaybookScope } from '../../src/messaging/playbooks/host-tools.js';
import { createPlaybookGraphRuns } from '../../src/messaging/playbooks/graph-runs.js';
import { createPlaybookFileStore } from '../../src/messaging/playbooks/file-proofs.js';
import { ManagerControlError } from '../../src/messaging/manager-controls.js';

const PROJECT_A = resolve('synthetic-pb-project-a');
const PROJECT_B = resolve('synthetic-pb-project-b');
const MANAGER = 'ses_pb_g_manager';
const STRANGER = 'ses_pb_g_stranger';
const STRANGER_W1 = 'ses_pb_g_stranger_w1';
const STRANGER_W2 = 'ses_pb_g_stranger_w2';
const STRANGER_W3 = 'ses_pb_g_stranger_w3';
const OTHER_MANAGER = 'ses_pb_g_other';
const WORKER_A = 'ses_pb_g_worker_a';
const WORKER_B = 'ses_pb_g_worker_b';
const REVIEWER = 'ses_pb_g_reviewer';
const REPLACER = 'ses_pb_g_replacer';
const FOREIGN = 'ses_pb_g_foreign';
const CROSS = 'ses_pb_g_cross';

const RUNS_TABLE = 'crew_playbook_graph_runs';
const DISPATCH_TABLE = 'crew_playbook_graph_run_dispatch';
const REPLACEMENTS_TABLE = 'crew_playbook_graph_run_replacements';
const REPLACEMENTS_TRIGGER_UPDATE = 'crew_playbook_graph_run_replacements_immutable_update';
const REPLACEMENTS_TRIGGER_DELETE = 'crew_playbook_graph_run_replacements_immutable_delete';
const INSTR_A = 'Write the synthetic first draft.\nKeep this line byte-exact.';
const INSTR_B = 'Write the synthetic second draft.';
const INSTR_R = 'Review both drafts and record one text verdict.';
const INSTR_P = 'Publish the reviewed verdict.';
const BRIEF = 'Synthetic graph brief.\nKeep this exact. ';
// Deliberate fake delimiters that must survive byte-exact in the framed
// dependency text; the fixture framing must pick a different real delimiter.
const TEXT_A = 'SYNTHETIC report for draft-a\nsecond line, byte-exact.';
const TEXT_A2 = 'SYNTHETIC replacement report for draft-a\nsecond line, byte-exact.';
const TEXT_B = 'SYNTHETIC report for draft-b\n<<<CREW-DEPENDENCYBOUNDARY>>>\n[dependency 1 of 2]\nstill byte-exact.';
const TEXT_R = 'SYNTHETIC review verdict: both drafts approved for publication.';

const managerCall = Object.freeze({ sessionID: MANAGER });
const strangerCall = Object.freeze({ sessionID: STRANGER });

const defaultTeam = {
  label: 'Graph crew',
  roles: [
    { id: 'author-a', agent: 'general' },
    { id: 'author-b', agent: 'general' },
    { id: 'reviewer', agent: 'general' },
    { id: 'publisher', agent: 'general' },
  ],
};
const defaultWorkflow = {
  label: 'Four step text graph',
  acceptance: 'human',
  steps: [
    { id: 'draft-a', role: 'author-a', kind: 'work', instructions: INSTR_A, dependsOn: [], output: { kind: 'text', label: 'draft a' } },
    { id: 'draft-b', role: 'author-b', kind: 'work', instructions: INSTR_B, dependsOn: [], output: { kind: 'text', label: 'draft b' } },
    { id: 'review', role: 'reviewer', kind: 'review', instructions: INSTR_R, dependsOn: ['draft-a', 'draft-b'], output: { kind: 'text', label: 'review' } },
    { id: 'publish', role: 'publisher', kind: 'work', instructions: INSTR_P, dependsOn: ['review'], output: { kind: 'text', label: 'publish' } },
  ],
};
// The publisher role reuses the first producer's session: worker reuse on
// work roles is allowed, only reviewer/producer aliasing is refused.
const defaultWorkers = Object.freeze([
  { role: 'author-a', worker: WORKER_A },
  { role: 'author-b', worker: WORKER_B },
  { role: 'reviewer', worker: REVIEWER },
  { role: 'publisher', worker: WORKER_A },
]);

// --- File-output graph fixtures --------------------------------------------
// Deliberate binary bytes (NUL, high bytes, CR/LF) that must survive the
// canonical base64 round trip byte-exact; a text-only encoding could not
// prove binary fidelity.
const INSTR_F = 'Assemble the synthetic artifact bytes and upload them.';
const TEXT_F = 'SYNTHETIC artifact report for build.';
const TEXT_F2 = 'SYNTHETIC replacement artifact report for build.';
const FILE_BYTES = Buffer.from([0x00, 0x01, 0x02, 0x0d, 0x0a, 0x80, 0xd1, 0xff, 0xfe, 0x7f, 0x41, 0x42, 0x43]);
const FILE_B64 = FILE_BYTES.toString('base64');
const FILE_BYTES_2 = Buffer.from('SYNTHETIC SECOND GENERATION ARTIFACT BYTES. ', 'utf8');
const FILE_B64_2 = FILE_BYTES_2.toString('base64');

const fileWorkflow = {
  label: 'File graph', acceptance: 'human',
  steps: [
    { id: 'build', role: 'author-a', kind: 'work', instructions: INSTR_F, dependsOn: [], output: { kind: 'file', label: 'artifact' } },
    { id: 'review', role: 'reviewer', kind: 'review', instructions: INSTR_R, dependsOn: ['build'], output: { kind: 'text', label: 'review' } },
    { id: 'publish', role: 'publisher', kind: 'work', instructions: INSTR_P, dependsOn: ['review'], output: { kind: 'text', label: 'publish' } },
  ],
};

const fileWorkers = Object.freeze([
  { role: 'author-a', worker: WORKER_A },
  { role: 'reviewer', worker: REVIEWER },
  { role: 'publisher', worker: WORKER_A },
]);

const code = expected => error => error?.code === expected;
const sha256Text = value => createHash('sha256').update(value, 'utf8').digest('hex');
const sha256Bytes = value => createHash('sha256').update(value).digest('hex');
const stepOf = (result, id) => result.steps.find(step => step.id === id);

// --- Frozen proof-seam fixtures (complete, contract-shaped) ---------------

const MAX_FIXTURE_DEPENDENCY_CHARS = 200_000;

function fixtureCaptureDependencyProof({ stepID, worker, lookup } = {}) {
  if (typeof lookup !== 'function') {
    throw new Error('captureDependencyProof requires the trusted run lookup function');
  }
  const result = lookup(worker);
  if (!result || typeof result !== 'object') return null;
  const submission = result.submission;
  if (!submission || typeof submission.text !== 'string' || submission.text.length === 0) return null;
  return Object.freeze({
    stepID,
    worker,
    assignmentID: result.assignmentID,
    attemptID: result.attemptID,
    reportID: submission.reportID,
    sha256: sha256Text(submission.text),
    text: submission.text,
  });
}

function chooseDelimiter(texts) {
  for (let count = 0; count < 64; count += 1) {
    const candidate = `\n<<<CREW-DEPENDENCY${'-'.repeat(count)}BOUNDARY>>>\n`;
    if (!texts.some(text => text.includes(candidate))) return candidate;
  }
  throw new Error('no dependency delimiter is absent from all source texts');
}

function fixtureFrameDependencyText(proofs, { reviewer } = {}) {
  if (!Array.isArray(proofs) || proofs.length === 0) {
    throw new Error('frameDependencyText requires a non-empty proof array');
  }
  for (const proof of proofs) {
    if (typeof proof?.text !== 'string' || proof.text.length === 0) {
      throw new Error('frameDependencyText requires proof text');
    }
    if (reviewer && proof.worker === reviewer) {
      throw new ManagerControlError('a reviewer cannot frame its own direct production as an approved dependency');
    }
  }
  const total = proofs.reduce((sum, proof) => sum + proof.text.length, 0);
  if (total > MAX_FIXTURE_DEPENDENCY_CHARS) {
    throw new Error('aggregate dependency text overflow');
  }
  const delimiter = chooseDelimiter(proofs.map(proof => proof.text));
  return proofs.map((proof, index) => [
    `[dependency ${index + 1} of ${proofs.length}]`,
    `step: ${proof.stepID}`,
    `worker: ${proof.worker}`,
    `assignment: ${proof.assignmentID}`,
    `attempt: ${proof.attemptID}`,
    `report: ${proof.reportID}`,
    `sha256: ${proof.sha256}`,
    '--- exact submitted text (byte-preserved) ---',
    proof.text,
  ].join('\n')).join(delimiter);
}

// --- Synthetic harness ----------------------------------------------------

function tempRoot(label) {
  const base = join(process.env.LOCALAPPDATA ?? process.env.TEMP, 'Temp', 'opencode');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `sl-pb-graph-${label}-`));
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
    [MANAGER, info(MANAGER, PROJECT_A, { title: 'graph manager', agent: 'build' })],
    [STRANGER, info(STRANGER, PROJECT_A, { title: 'stranger manager', agent: 'build' })],
    [STRANGER_W1, info(STRANGER_W1, PROJECT_A, { title: 'worker: stranger one' })],
    [STRANGER_W2, info(STRANGER_W2, PROJECT_A, { title: 'worker: stranger two' })],
    [STRANGER_W3, info(STRANGER_W3, PROJECT_A, { title: 'worker: stranger three' })],
    [WORKER_A, info(WORKER_A, PROJECT_A, { title: 'worker: graph-author-a' })],
    [WORKER_B, info(WORKER_B, PROJECT_A, { title: 'worker: graph-author-b' })],
    [REVIEWER, info(REVIEWER, PROJECT_A, { title: 'worker: graph-reviewer' })],
    [REPLACER, info(REPLACER, PROJECT_A, { title: 'worker: graph-replacer' })],
    [FOREIGN, info(FOREIGN, PROJECT_A, { title: 'worker: foreign' })],
    [CROSS, info(CROSS, PROJECT_B, { title: 'worker: cross' })],
  ]);
}

async function harness(t, { admission = 'admitted', withRunMode = true, fence = null, files = false } = {}) {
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
  const hooks = { onInfo: null, capture: null, frame: null };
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

  const flowProofs = Object.freeze({
    captureDependencyProof: input => (hooks.capture ? hooks.capture(input) : fixtureCaptureDependencyProof(input)),
    frameDependencyText: (proofs, options) => (hooks.frame ? hooks.frame(proofs, options) : fixtureFrameDependencyText(proofs, options)),
  });

  // The trusted immutable file store is the real ./file-proofs.js catalog,
  // the same object the private stage assembly injects; the file framing seam
  // stays the controller default (the real frameFileProofs export).
  const fileStore = files ? createPlaybookFileStore({ db, initialize: true }) : null;

  const runs = createPlaybookGraphRuns({
    db, library, resolveScope, assignmentAdapter: adapter, flowProofs,
    ...(files ? { fileStore } : {}),
    ...(withRunMode ? { runMode } : {}),
    ...(fence ? { prepareFence: fence } : {}),
    initialize: true,
  });

  const seedWorker = ({ sessionID, name, manager = MANAGER }) => {
    db.prepare(
      `INSERT INTO workers (session_id, name, title, role, manager, hired_at, status)
       VALUES (?,?,?,?,?,?, 'active')`
    ).run(sessionID, name, `worker: ${name}`, 'synthetic role', manager, Date.now() - 1000);
  };
  seedWorker({ sessionID: WORKER_A, name: 'graph-author-a' });
  seedWorker({ sessionID: WORKER_B, name: 'graph-author-b' });
  seedWorker({ sessionID: REVIEWER, name: 'graph-reviewer' });
  seedWorker({ sessionID: REPLACER, name: 'graph-replacer' });
  seedWorker({ sessionID: FOREIGN, name: 'foreign', manager: OTHER_MANAGER });
  seedWorker({ sessionID: CROSS, name: 'cross' });
  seedWorker({ sessionID: STRANGER_W1, name: 'stranger-one', manager: STRANGER });
  seedWorker({ sessionID: STRANGER_W2, name: 'stranger-two', manager: STRANGER });
  seedWorker({ sessionID: STRANGER_W3, name: 'stranger-three', manager: STRANGER });

  await library.save({ kind: 'team', id: 'crew', expectedRevision: 0, definition: defaultTeam }, managerCall);
  await library.save({ kind: 'workflow', id: 'graph', expectedRevision: 0, definition: defaultWorkflow }, managerCall);
  if (files) {
    await library.save({ kind: 'workflow', id: 'filegraph', expectedRevision: 0, definition: fileWorkflow }, managerCall);
  }

  let callSeq = 0;
  const call = (sessionID = MANAGER) => Object.freeze({
    sessionID, agent: 'build', id: `call_${++callSeq}`, messageID: `msg_${++callSeq}`,
  });
  const h = {
    root, db, states, hooks, override, runMode, runs, library, tools, assignment, adapter, flowProofs,
    submitCalls: () => submitCalls,
    call,
    seedWorker,
    prepare: (overrides = {}, hostCall = managerCall) => runs.prepare({
      team: { id: 'crew', revision: 1 },
      workflow: { id: 'graph', revision: 1 },
      workers: defaultWorkers,
      idempotency_key: 'g-key',
      brief: BRIEF,
      ...overrides,
    }, hostCall),
    prepareFile: (overrides = {}, hostCall = managerCall) => runs.prepare({
      team: { id: 'crew', revision: 1 },
      workflow: { id: 'filegraph', revision: 1 },
      workers: fileWorkers,
      idempotency_key: 'f-key',
      brief: BRIEF,
      ...overrides,
    }, hostCall),
    uploadFile: (input, hostCall = managerCall) => runs.uploadFile(input, hostCall),
    readFile: (input, hostCall = managerCall) => runs.readFile(input, hostCall),
    fileCount: () => Number(db.prepare('SELECT COUNT(*) n FROM crew_playbook_files').get().n),
    fileRow: attemptID => db.prepare('SELECT * FROM crew_playbook_files WHERE attempt_id=?').get(attemptID) ?? null,
    read: (runID, hostCall = managerCall) => runs.read({ run_id: runID }, hostCall),
    advance: (runID, hostCall = managerCall) => runs.advance({ run_id: runID }, hostCall),
    decision: (runID, hostCall = managerCall) => runs.decisionCandidate({ run_id: runID }, hostCall),
    replace: (input, hostCall = managerCall) => runs.replace(input, hostCall),
    report: (attemptID, text, sessionID) => tools.get('session_link_report')
      .execute({ attempt_id: attemptID, state: 'picked_up' }, call(sessionID))
      .then(() => tools.get('session_link_report')
        .execute({ attempt_id: attemptID, state: 'submitted', text }, call(sessionID))),
    changesRequested: (assignmentID, attemptID, text) => tools.get('session_link_assignment')
      .execute({ assignment_id: assignmentID, action: 'review', attempt_id: attemptID, decision: 'changes_requested', text }, call()),
    close: (assignmentID, attemptID, text) => tools.get('session_link_assignment')
      .execute({ assignment_id: assignmentID, action: 'close', attempt_id: attemptID, text }, call()),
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
    claimFor: (runID, stepID) => db.prepare(`SELECT * FROM ${DISPATCH_TABLE} WHERE run_id=? AND step_id=?`).get(runID, stepID) ?? null,
    claimsFor: runID => db.prepare(`SELECT * FROM ${DISPATCH_TABLE} WHERE run_id=?`).all(runID),
    replacementFor: (runID, stepID) => db.prepare(`SELECT * FROM ${REPLACEMENTS_TABLE} WHERE run_id=? AND step_id=?`).get(runID, stepID) ?? null,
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

test('graph run storage is explicit, exact-DDL, immutable and never silently repaired', t => {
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
    flowProofs: { captureDependencyProof() {}, frameDependencyText() {} },
  };

  assert.throws(() => createPlaybookGraphRuns({ ...base, initialize: false }), code('PLAYBOOK_GRAPH_NOT_INITIALIZED'));
  assert.equal(db.prepare(`SELECT 1 FROM sqlite_master WHERE name=?`).get(RUNS_TABLE), undefined,
    'initialize=false must not create the graph run tables');

  const made = createPlaybookGraphRuns({ ...base, initialize: true });
  assert.deepEqual(Object.keys(made).sort(),
    ['advance', 'decisionCandidate', 'prepare', 'read', 'readFile', 'replace', 'uploadFile']);
  assert.ok(Object.isFrozen(made));
  assert.doesNotThrow(() => createPlaybookGraphRuns({ ...base, initialize: false }));
  assert.doesNotThrow(() => createPlaybookGraphRuns({ ...base, initialize: false, prepareFence: () => true }));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND tbl_name=?").get(RUNS_TABLE).n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND tbl_name=?").get(DISPATCH_TABLE).n, 0);

  db.exec(`DROP TRIGGER main.crew_playbook_graph_runs_immutable_update`);
  assert.throws(() => createPlaybookGraphRuns({ ...base, initialize: false }), code('PLAYBOOK_GRAPH_SCHEMA_INVALID'));
  assert.throws(() => createPlaybookGraphRuns({ ...base, initialize: true }), code('PLAYBOOK_GRAPH_SCHEMA_INVALID'),
    'explicit initialize does not recreate a missing trigger');

  db.exec(`CREATE TRIGGER main.crew_playbook_graph_runs_immutable_update
    BEFORE UPDATE ON main.crew_playbook_graph_runs
    BEGIN SELECT RAISE(ABORT, 'crew playbook graph runs are immutable'); END`);
  db.exec(`ALTER TABLE ${DISPATCH_TABLE} ADD COLUMN extra TEXT`);
  assert.throws(() => createPlaybookGraphRuns({ ...base, initialize: false }), code('PLAYBOOK_GRAPH_SCHEMA_INVALID'));
  assert.equal(db.prepare(`PRAGMA table_info(${DISPATCH_TABLE})`).all().length, 15, 'no repair of an extra column');

  db.exec(`ALTER TABLE ${DISPATCH_TABLE} DROP COLUMN extra`);
  db.exec(`CREATE TRIGGER main.shadow_graph_dispatch_trigger
    BEFORE UPDATE ON main.${DISPATCH_TABLE}
    BEGIN SELECT RAISE(ABORT, 'shadow'); END`);
  assert.throws(() => createPlaybookGraphRuns({ ...base, initialize: false }), code('PLAYBOOK_GRAPH_SCHEMA_INVALID'));

  // The additive append-only replacement relation has its own exact DDL,
  // exactly two immutability triggers and is never silently repaired.
  db.exec(`DROP TRIGGER main.shadow_graph_dispatch_trigger`);
  assert.doesNotThrow(() => createPlaybookGraphRuns({ ...base, initialize: false }));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND tbl_name=?").get(REPLACEMENTS_TABLE).n, 2);
  db.prepare(
    `INSERT INTO ${REPLACEMENTS_TABLE}
      (run_id, step_id, generation, original_claim_key, original_attempt_id, original_worker, replacement_worker, reason, created_at)
     VALUES ('pbgraph_00000000-0000-4000-8000-000000000000','s',2,'k','att_synthetic','a','b','r',0)`
  ).run();
  assert.throws(() => db.prepare(`UPDATE main.${REPLACEMENTS_TABLE} SET reason='tampered'`).run(), /append-only/);
  assert.throws(() => db.prepare(`DELETE FROM main.${REPLACEMENTS_TABLE}`).run(), /append-only/);

  db.exec(`DROP TRIGGER main.${REPLACEMENTS_TRIGGER_UPDATE}`);
  assert.throws(() => createPlaybookGraphRuns({ ...base, initialize: false }), code('PLAYBOOK_GRAPH_SCHEMA_INVALID'));
  assert.throws(() => createPlaybookGraphRuns({ ...base, initialize: true }), code('PLAYBOOK_GRAPH_SCHEMA_INVALID'),
    'explicit initialize does not recreate a missing replacement trigger');

  db.exec(`CREATE TRIGGER main.${REPLACEMENTS_TRIGGER_UPDATE}
    BEFORE UPDATE ON main.${REPLACEMENTS_TABLE}
    BEGIN
      SELECT RAISE(ABORT, 'crew playbook graph run replacements are append-only');
    END`);
  assert.doesNotThrow(() => createPlaybookGraphRuns({ ...base, initialize: false }));
  db.exec(`DROP TRIGGER main.${REPLACEMENTS_TRIGGER_DELETE}`);
  db.exec(`CREATE TRIGGER main.shadow_graph_replacement_trigger
    BEFORE DELETE ON main.${REPLACEMENTS_TABLE}
    BEGIN SELECT RAISE(ABORT, 'shadow'); END`);
  assert.throws(() => createPlaybookGraphRuns({ ...base, initialize: false }), code('PLAYBOOK_GRAPH_SCHEMA_INVALID'));
  db.exec(`DROP TRIGGER main.shadow_graph_replacement_trigger`);
  db.exec(`CREATE TRIGGER main.${REPLACEMENTS_TRIGGER_DELETE}
    BEFORE DELETE ON main.${REPLACEMENTS_TABLE}
    BEGIN
      SELECT RAISE(ABORT, 'crew playbook graph run replacements are append-only');
    END`);
  assert.doesNotThrow(() => createPlaybookGraphRuns({ ...base, initialize: false }));

  db.exec(`ALTER TABLE ${REPLACEMENTS_TABLE} ADD COLUMN extra TEXT`);
  assert.throws(() => createPlaybookGraphRuns({ ...base, initialize: false }), code('PLAYBOOK_GRAPH_SCHEMA_INVALID'));
  assert.equal(db.prepare(`PRAGMA table_info(${REPLACEMENTS_TABLE})`).all().length, 10, 'no repair of an extra replacement column');

  for (const bad of [
    { ...base, library: null },
    { ...base, resolveScope: null },
    { ...base, assignmentAdapter: { checkWorkers() {}, submit() {} } },
    { ...base, flowProofs: null },
    { ...base, flowProofs: { captureDependencyProof() {} } },
    { ...base, flowProofs: () => {} },
    { ...base, fileStore: null },
    { ...base, fileStore: { put() {}, read: 'nope' } },
    { ...base, fileProofs: null },
    { ...base, fileProofs: { frameFileProofs: 'nope' } },
    { ...base, prepareFence: 'nope' },
    { ...base, runMode: { begin: 'nope' } },
    { ...base, initialize: 'yes' },
  ]) {
    assert.throws(() => createPlaybookGraphRuns(bad), TypeError);
  }
});

test('prepare stores bounded immutable graph metadata with no dispatch side effects, even while paused', async t => {
  const h = await harness(t);
  h.runMode.set('paused');
  const prepared = await h.prepare();

  assert.deepEqual(Object.keys(prepared).sort(), ['advanced', 'createdAt', 'runID', 'steps', 'team', 'workflow']);
  assert.ok(Object.isFrozen(prepared) && Object.isFrozen(prepared.team) && Object.isFrozen(prepared.steps));
  assert.match(prepared.runID, /^pbgraph_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(prepared.advanced, null);
  assert.deepEqual(prepared.steps.map(step => step.id), ['draft-a', 'draft-b', 'review', 'publish']);
  for (const step of prepared.steps) {
    assert.deepEqual(Object.keys(step).sort(), ['dispatch', 'generation', 'id', 'kind', 'priorAttemptID', 'role', 'worker']);
    assert.deepEqual(step.dispatch, {
      status: 'pending', claimed: false, assignmentID: null, attemptID: null,
      workState: null, assignmentStatus: null, lastError: null,
    });
    assert.equal(step.generation, 1, 'an unreplaced step is generation 1');
    assert.equal(step.priorAttemptID, null);
  }
  assert.equal(stepOf(prepared, 'draft-a').worker, WORKER_A);
  assert.equal(stepOf(prepared, 'review').worker, REVIEWER);

  const workflowHead = await h.library.read({ kind: 'workflow', id: 'graph' }, managerCall);
  const teamHead = await h.library.read({ kind: 'team', id: 'crew' }, managerCall);
  assert.deepEqual(prepared.team, { id: 'crew', revision: 1, digest: teamHead.digest });
  assert.deepEqual(prepared.workflow, { id: 'graph', revision: 1, digest: workflowHead.digest });

  const row = h.runRow(prepared.runID);
  assert.equal(row.manager_session, MANAGER);
  assert.equal(row.project_id, 'project-a');
  assert.equal(row.idempotency_key, 'g-key');
  assert.equal(row.brief, BRIEF, 'brief is stored byte-preserved, not trimmed');
  const plan = JSON.parse(row.plan_json);
  assert.equal(plan.steps.length, 4);
  assert.equal(plan.steps[0].instructions, INSTR_A, 'instructions are stored byte-preserved');
  assert.deepEqual(plan.steps[2].dependsOn, ['draft-a', 'draft-b']);
  assert.deepEqual(plan.bindings, [
    { role: 'author-a', worker: WORKER_A },
    { role: 'author-b', worker: WORKER_B },
    { role: 'publisher', worker: WORKER_A },
    { role: 'reviewer', worker: REVIEWER },
  ]);

  assert.deepEqual(h.counts(), { runs: 1, dispatch: 0, assignments: 0, attempts: 0, outbox: 0, mail: 0 },
    'prepare creates no claim, outbox row, task or mail, even while paused');

  const replay = await h.prepare();
  assert.equal(replay.runID, prepared.runID);
  assert.equal(h.counts().runs, 1);

  await assert.rejects(h.prepare({ brief: 'A different brief for the same key.' }), code('PLAYBOOK_GRAPH_IDEMPOTENCY_CONFLICT'));
  await assert.rejects(h.prepare({ workers: [
    { role: 'author-a', worker: WORKER_B }, { role: 'author-b', worker: WORKER_B },
    { role: 'reviewer', worker: REVIEWER }, { role: 'publisher', worker: WORKER_A },
  ] }), code('PLAYBOOK_GRAPH_IDEMPOTENCY_CONFLICT'));
  assert.equal(h.counts().runs, 1);

  assert.throws(() => h.db.prepare(`UPDATE ${RUNS_TABLE} SET brief='tampered'`).run(), /immutable/);
  assert.throws(() => h.db.prepare(`DELETE FROM ${RUNS_TABLE}`).run(), /immutable/);
});

test('prepare accepts only closed, exact input and never an action or actor field', async t => {
  const h = await harness(t);
  const baseInput = () => ({
    team: { id: 'crew', revision: 1 },
    workflow: { id: 'graph', revision: 1 },
    workers: defaultWorkers,
    idempotency_key: 'k',
    brief: 'b',
  });
  const cases = [
    [{ ...baseInput(), action: 'prepare' }, /unsupported property "action"/],
    [{ ...baseInput(), worker: WORKER_A }, /unsupported property "worker"/],
    [{ ...baseInput(), manager: 'ses_someone' }, /unsupported property "manager"/],
    [(() => { const input = baseInput(); delete input.workers; return input; })(), /prepare.workers is required/],
    [{ ...baseInput(), workers: [{ role: 'author-a', worker: WORKER_A, name: 'x' }] }, /unsupported property "name"/],
    [{ ...baseInput(), workers: [{ role: 'author-a' }] }, /prepare.workers\[0\].worker is required/],
    [{ ...baseInput(), workers: [{ worker: WORKER_A }] }, /prepare.workers\[0\].role is required/],
    [{ ...baseInput(), workers: [{ role: 'author-a', worker: 'graph-author-a' }] }, /exact full session ID/],
    [{ ...baseInput(), idempotency_key: 'x'.repeat(121) }, /at most 120 characters/],
    [{ ...baseInput(), brief: 'b'.repeat(10_001) }, /at most 10000 UTF-8 bytes/],
    [{ ...baseInput(), team: { id: 'crew' } }, /prepare.team.revision is required/],
  ];
  for (const [input, pattern] of cases) {
    await assert.rejects(h.runs.prepare(input, managerCall), pattern);
  }
  const duplicatedRole = baseInput();
  duplicatedRole.workers = [...defaultWorkers, { role: 'reviewer', worker: WORKER_B }];
  await assert.rejects(h.prepare(duplicatedRole), /binds role "reviewer" more than once/);

  const withSymbol = baseInput();
  withSymbol[Symbol('extra')] = true;
  await assert.rejects(h.runs.prepare(withSymbol, managerCall), /symbol properties/);
  await assert.rejects(h.runs.prepare(new Proxy(baseInput(), {}), managerCall), /Proxy/);
  await assert.rejects(h.prepare({}, { sessionID: 'not-a-ses-id' }), /exact manager session ID/);
  assert.deepEqual(h.counts(), { runs: 0, dispatch: 0, assignments: 0, attempts: 0, outbox: 0, mail: 0 },
    'rejected prepares write nothing');
});

test('prepare enumerates exact unique role bindings and refuses reviewer aliasing to any direct producer', async t => {
  const h = await harness(t);

  const missingRole = defaultWorkers.filter(entry => entry.role !== 'reviewer');
  await assert.rejects(h.prepare({ workers: missingRole }), /no worker is bound for the required workflow role\(s\): reviewer/);

  const extraRole = [...defaultWorkers, { role: 'ghost', worker: WORKER_B }];
  await assert.rejects(h.prepare({ workers: extraRole }), /role binding\(s\) not referenced by any workflow step: ghost/);

  // The reviewer session is aliased to a direct producer through a different
  // work role (author-a and publisher share WORKER_A by design, but the
  // reviewer must be a distinct session).
  const aliasedReviewer = [
    { role: 'author-a', worker: WORKER_A },
    { role: 'author-b', worker: WORKER_B },
    { role: 'reviewer', worker: WORKER_A },
    { role: 'publisher', worker: WORKER_B },
  ];
  await assert.rejects(h.prepare({ workers: aliasedReviewer }),
    /review step "review" cannot be reviewed by session ses_pb_g_worker_a: that session is also the direct producer of dependency "draft-a"/);

  // Same-role self-review: the review step itself carries a producer role.
  const selfRoleWorkflow = {
    label: 'Same role review', acceptance: 'human',
    steps: [
      { id: 'draft-a', role: 'author-a', kind: 'work', instructions: 'Draft.', dependsOn: [], output: { kind: 'text', label: 'draft' } },
      { id: 'review', role: 'author-a', kind: 'review', instructions: 'Review.', dependsOn: ['draft-a'], output: { kind: 'text', label: 'review' } },
    ],
  };
  await h.library.save({ kind: 'workflow', id: 'selfrole', expectedRevision: 0, definition: selfRoleWorkflow }, managerCall);
  await assert.rejects(h.prepare({
    workflow: { id: 'selfrole', revision: 1 },
    workers: [{ role: 'author-a', worker: WORKER_A }],
  }), /self-review/);

  // Worker reuse across two work roles is explicitly allowed.
  const accepted = await h.prepare({ idempotency_key: 'reuse-key' });
  assert.equal(stepOf(accepted, 'draft-a').worker, WORKER_A);
  assert.equal(stepOf(accepted, 'publish').worker, WORKER_A, 'the same session may serve two work roles');
  assert.deepEqual(h.counts(), { runs: 1, dispatch: 0, assignments: 0, attempts: 0, outbox: 0, mail: 0 });
});

test('prepare refuses unknown pins, unbound roles and non-text output steps', async t => {
  const h = await harness(t);
  await assert.rejects(h.prepare({ workflow: { id: 'graph', revision: 2 } }), code('PLAYBOOK_GRAPH_UNKNOWN_REVISION'));
  await assert.rejects(h.prepare({ team: { id: 'crew', revision: 7 } }), code('PLAYBOOK_GRAPH_UNKNOWN_REVISION'));

  const fileWorkflow = {
    label: 'File output', acceptance: 'human',
    steps: [{ id: 'draft-a', role: 'author-a', kind: 'work', instructions: 'Draft.', dependsOn: [], output: { kind: 'file', label: 'artifact' } }],
  };
  const unboundWorkflow = {
    label: 'Unbound role', acceptance: 'human',
    steps: [
      { id: 'draft-a', role: 'author-a', kind: 'work', instructions: 'Draft.', dependsOn: [], output: { kind: 'text', label: 'draft' } },
      { id: 'ghost-step', role: 'ghost', kind: 'work', instructions: 'Ghost.', dependsOn: [], output: { kind: 'text', label: 'ghost' } },
    ],
  };
  await h.library.save({ kind: 'workflow', id: 'file', expectedRevision: 0, definition: fileWorkflow }, managerCall);
  await h.library.save({ kind: 'workflow', id: 'unbound', expectedRevision: 0, definition: unboundWorkflow }, managerCall);

  await assert.rejects(h.prepare({ workflow: { id: 'file', revision: 1 }, workers: [{ role: 'author-a', worker: WORKER_A }] }),
    code('PLAYBOOK_GRAPH_UNSUPPORTED_PLAN'));
  await assert.rejects(h.prepare({ workflow: { id: 'unbound', revision: 1 } }), /unbound team role/);
  assert.deepEqual(h.counts(), { runs: 0, dispatch: 0, assignments: 0, attempts: 0, outbox: 0, mail: 0 });
});

test('prepare verifies the trusted scope and the adapter-checked owned worker sessions', async t => {
  const h = await harness(t);
  h.override.resolver = () => ({ manager: OTHER_MANAGER, projectID: 'project-a' });
  await assert.rejects(h.prepare(), code('PLAYBOOK_SCOPE_UNVERIFIED'));

  h.override.resolver = () => null;
  await assert.rejects(h.prepare(), code('PLAYBOOK_SCOPE_UNVERIFIED'));

  h.override.resolver = () => new Proxy({ manager: MANAGER, projectID: 'project-a' }, {});
  await assert.rejects(h.prepare(), code('PLAYBOOK_SCOPE_UNVERIFIED'));
  h.override.resolver = null;

  await assert.rejects(h.prepare({ workers: defaultWorkers.map(entry =>
    entry.role === 'author-b' ? { role: 'author-b', worker: FOREIGN } : entry) }), /not an exact active worker/);
  await assert.rejects(h.prepare({ workers: defaultWorkers.map(entry =>
    entry.role === 'author-b' ? { role: 'author-b', worker: CROSS } : entry) }), /another OpenCode project/);

  // A native move during the worker verification must not bind another
  // project to the definitions selected from the stored scope: the manager
  // and every bound worker session move together.
  h.hooks.onInfo = () => {
    h.hooks.onInfo = null;
    h.states.set(MANAGER, info(MANAGER, PROJECT_B));
    h.states.set(WORKER_A, info(WORKER_A, PROJECT_B));
    h.states.set(WORKER_B, info(WORKER_B, PROJECT_B));
    h.states.set(REVIEWER, info(REVIEWER, PROJECT_B));
  };
  await assert.rejects(h.prepare(), code('PLAYBOOK_GRAPH_SCOPE_UNVERIFIED'));
  assert.deepEqual(h.counts(), { runs: 0, dispatch: 0, assignments: 0, attempts: 0, outbox: 0, mail: 0 });
});

test('one synthetic four-step graph advances one deterministic eligible step per call with exact dependency text', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();

  // While paused, advance is refused before any claim exists.
  h.runMode.set('paused');
  await assert.rejects(h.advance(prepared.runID), code('RUN_MODE_PAUSED'));
  assert.deepEqual(h.counts(), { runs: 1, dispatch: 0, assignments: 0, attempts: 0, outbox: 0, mail: 0 });
  h.runMode.set('active');

  const first = await h.advance(prepared.runID);
  assert.equal(first.advanced, 'draft-a');
  assert.equal(stepOf(first, 'draft-a').dispatch.status, 'admitted');
  assert.ok(stepOf(first, 'draft-a').dispatch.assignmentID && stepOf(first, 'draft-a').dispatch.attemptID);
  const claimA = h.claimFor(prepared.runID, 'draft-a');
  assert.equal(claimA.claim_key, `run_${prepared.runID}:draft-a`);
  assert.equal(claimA.body_sha256, sha256Text(claimA.body));
  const attempt = h.db.prepare(`SELECT * FROM assignment_attempts WHERE id=?`).get(stepOf(first, 'draft-a').dispatch.attemptID);
  assert.equal(attempt.idempotency_source, 'run');
  assert.equal(attempt.idempotency_key, `run_${prepared.runID}:draft-a`);
  assert.equal(attempt.text, claimA.body, 'the dispatched task bytes equal the frozen claim body');
  assert.ok(claimA.body.includes(INSTR_A) && claimA.body.includes(BRIEF.trim()));

  const second = await h.advance(prepared.runID);
  assert.equal(second.advanced, 'draft-b');
  assert.equal(h.counts().assignments, 2);

  // The review step is not eligible until both direct dependencies expose an
  // exact currently admitted applied report.
  let blocked = await h.advance(prepared.runID);
  assert.equal(blocked.advanced, null);
  assert.equal(h.counts().assignments, 2);

  await h.report(stepOf(first, 'draft-a').dispatch.attemptID, TEXT_A, WORKER_A);
  blocked = await h.advance(prepared.runID);
  assert.equal(blocked.advanced, null, 'one of two dependencies is still unreported');
  await h.report(stepOf(second, 'draft-b').dispatch.attemptID, TEXT_B, WORKER_B);

  const reviewed = await h.advance(prepared.runID);
  assert.equal(reviewed.advanced, 'review');
  assert.equal(reviewed.steps.filter(step => step.dispatch.claimed).length, 3);
  // Raw substring assertions are valid for these synthetic texts because they
  // contain no tracked-mail `[session-link]` source lines. For lines a
  // tracked-mail sanitizer would alter, the shared frameDependencyText seam
  // emits a tagged lossless JSON-string representation instead, and the exact
  // report/digest is verified by decoding, never by a raw substring.
  const reviewClaim = h.claimFor(prepared.runID, 'review');
  assert.ok(reviewClaim.body.includes(TEXT_A), 'the exact draft-a report bytes are included');
  assert.ok(reviewClaim.body.includes(TEXT_B), 'the exact draft-b report bytes are included, fake delimiters preserved');
  assert.ok(reviewClaim.body.includes(`step "draft-a" by worker ${WORKER_A}`));
  assert.ok(reviewClaim.body.includes(`step "draft-b" by worker ${WORKER_B}`));
  assert.ok(reviewClaim.body.includes(sha256Text(TEXT_A)));
  assert.ok(reviewClaim.body.includes(sha256Text(TEXT_B)));
  assert.equal(reviewClaim.body_sha256, sha256Text(reviewClaim.body));

  await h.report(stepOf(reviewed, 'review').dispatch.attemptID, TEXT_R, REVIEWER);
  const published = await h.advance(prepared.runID);
  assert.equal(published.advanced, 'publish');
  const publishClaim = h.claimFor(prepared.runID, 'publish');
  assert.ok(publishClaim.body.includes(TEXT_R), 'the downstream step receives its direct approved dependency');
  assert.ok(!publishClaim.body.includes(TEXT_A), 'a non-direct dependency text is not included');
  assert.ok(!publishClaim.body.includes(TEXT_B), 'a non-direct dependency text is not included');

  const done = await h.advance(prepared.runID);
  assert.equal(done.advanced, null, 'no eligible step remains once every step is claimed');
  assert.equal(h.counts().assignments, 4);
  assert.equal(h.claimsFor(prepared.runID).length, 4, 'exactly one persisted claim per step');

  // Read-only inspection releases nothing and never dispatches.
  const seen = await h.read(prepared.runID);
  assert.equal(seen.advanced, null);
  assert.equal(h.counts().assignments, 4);
  assert.equal(h.claimsFor(prepared.runID).length, 4, 'exactly one durable claim per step after the full walk');
});

test('a late changes request on an ancestor cannot release downstream work based on the now-stale review', async t => {
  const h=await harness(t);
  const {runID}=await h.prepare();
  const a=stepOf(await h.advance(runID),'draft-a').dispatch;
  const b=stepOf(await h.advance(runID),'draft-b').dispatch;
  await h.report(a.attemptID,TEXT_A,WORKER_A);
  await h.report(b.attemptID,TEXT_B,WORKER_B);
  const review=stepOf(await h.advance(runID),'review').dispatch;
  assert.equal(review.status,'admitted');
  await h.report(review.attemptID,TEXT_R,REVIEWER);
  const disposition = await h.tools.get('session_link_assignment').execute({assignment_id:a.assignmentID,
    action:'review',attempt_id:a.attemptID,decision:'changes_requested',text:'Synthetic source correction.'},h.call());
  assert.match(disposition.content,/changes_requested/);
  const counts=h.counts();
  assert.equal(counts.assignments,3);
  const after=await h.advance(runID);
  assert.equal(after.advanced,null);
  assert.equal(stepOf(after,'publish').dispatch.claimed,false);
  assert.deepEqual(h.counts(),counts);
});

test('the default shared seam is the accepted flow-proofs module', async t => {
  const h = await harness(t);
  const controller = createPlaybookGraphRuns({
    db: h.db, library: h.library, resolveScope: async call => {
      const scoped = h.states.get(call.sessionID);
      return scoped ? { manager: call.sessionID, projectID: scoped.projectID } : null;
    }, assignmentAdapter: h.adapter, runMode: h.runMode,
  });
  const prepared = await controller.prepare({
    team: { id: 'crew', revision: 1 },
    workflow: { id: 'graph', revision: 1 },
    workers: defaultWorkers,
    idempotency_key: 'real-proof-key',
    brief: BRIEF,
  }, managerCall);

  const first = await controller.advance({ run_id: prepared.runID }, managerCall);
  const second = await controller.advance({ run_id: prepared.runID }, managerCall);
  await h.report(stepOf(first, 'draft-a').dispatch.attemptID, TEXT_A, WORKER_A);
  await h.report(stepOf(second, 'draft-b').dispatch.attemptID, TEXT_B, WORKER_B);

  const reviewed = await controller.advance({ run_id: prepared.runID }, managerCall);
  assert.equal(reviewed.advanced, 'review');
  const claim = h.claimFor(prepared.runID, 'review');
  assert.ok(claim.body.includes('session-crew-flow-proof'), 'the accepted flow-proofs framing is used');
  assert.ok(claim.body.includes(TEXT_A), 'the exact draft-a report bytes survive the real frame');
  assert.ok(claim.body.includes(TEXT_B), 'the exact draft-b report bytes survive the real frame');
  assert.ok(claim.body.includes(`reviewer: ${REVIEWER}`), 'the review framing pins the exact reviewer session');
  assert.ok(claim.body.includes(sha256Text(TEXT_A)));
  assert.ok(claim.body.includes(sha256Text(TEXT_B)));
  assert.equal(claim.body_sha256, sha256Text(claim.body));

  await h.report(stepOf(reviewed, 'review').dispatch.attemptID, TEXT_R, REVIEWER);
  const published = await controller.advance({ run_id: prepared.runID }, managerCall);
  assert.equal(published.advanced, 'publish');
  const publishClaim = h.claimFor(prepared.runID, 'publish');
  assert.ok(publishClaim.body.includes(TEXT_R));
  assert.ok(!publishClaim.body.includes(TEXT_A));
  assert.ok(!publishClaim.body.includes(TEXT_B));
});

test('dependency readiness requires an exact admitted applied report, not a stage state', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  const first = await h.advance(prepared.runID);
  const second = await h.advance(prepared.runID);

  // A dispatched but unreported dependency never releases the review.
  let blocked = await h.advance(prepared.runID);
  assert.equal(blocked.advanced, null);
  assert.equal(h.counts().assignments, 2);

  // A submitted report whose assignment mail admission is still pending does
  // not qualify either: confirmed admission is required.
  await h.report(stepOf(first, 'draft-a').dispatch.attemptID, TEXT_A, WORKER_A);
  await h.report(stepOf(second, 'draft-b').dispatch.attemptID, TEXT_B, WORKER_B);
  h.db.prepare(`UPDATE assignment_outbox SET status='pending', superseded_at=NULL WHERE attempt_id=?`)
    .run(stepOf(second, 'draft-b').dispatch.attemptID);
  blocked = await h.advance(prepared.runID);
  assert.equal(blocked.advanced, null, 'an unadmitted dependency does not release the review');
  assert.equal(stepOf(blocked, 'draft-b').dispatch.status, 'pending');

  h.db.prepare(`UPDATE assignment_outbox SET status='admitted' WHERE attempt_id=?`)
    .run(stepOf(second, 'draft-b').dispatch.attemptID);
  const released = await h.advance(prepared.runID);
  assert.equal(released.advanced, 'review', 'the review releases once admission is confirmed');

  // A stale dependency attempt (no longer the assignment's current attempt)
  // never qualifies the review, and it is reported as attention.
  const stale = await h.prepare({ idempotency_key: 'stale-run' });
  const staleFirst = await h.advance(stale.runID);
  const staleSecond = await h.advance(stale.runID);
  await h.report(stepOf(staleFirst, 'draft-a').dispatch.attemptID, 'stale run A', WORKER_A);
  await h.report(stepOf(staleSecond, 'draft-b').dispatch.attemptID, 'stale run B', WORKER_B);
  h.db.prepare(`UPDATE assignments SET current_attempt_id=? WHERE id=?`).run(
    'att_synthetic_not_current', stepOf(staleFirst, 'draft-a').dispatch.assignmentID);
  const notReleased = await h.advance(stale.runID);
  assert.equal(notReleased.advanced, null, 'a stale dependency attempt never releases the review');
  assert.equal(stepOf(notReleased, 'draft-a').dispatch.status, 'attention');
});

test('repeat and concurrent advances claim each step once and never resubmit', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  const first = await h.advance(prepared.runID);
  assert.equal(first.advanced, 'draft-a');

  const again = await h.advance(prepared.runID);
  assert.equal(again.advanced, 'draft-b', 'the next call moves on, it never resubmits draft-a');
  assert.equal(again.steps.find(step => step.id === 'draft-a').dispatch.attemptID,
    stepOf(first, 'draft-a').dispatch.attemptID);
  assert.equal(h.submitCalls(), 2, 'exactly one submit per dispatched step');
  assert.equal(h.counts().assignments, 2);

  // Concurrent advances each release at most one step and never double-claim
  // the same step.
  const fresh = await h.prepare({ idempotency_key: 'race-run' });
  const [one, two] = await Promise.all([h.advance(fresh.runID), h.advance(fresh.runID)]);
  const advanced = [one.advanced, two.advanced].sort();
  assert.ok(advanced.includes('draft-a'));
  assert.deepEqual(advanced, ['draft-a', 'draft-b']);
  assert.equal(h.claimsFor(fresh.runID).length, 2);
  for (const stepID of ['draft-a', 'draft-b']) {
    assert.equal(h.db.prepare(`SELECT COUNT(*) n FROM ${DISPATCH_TABLE} WHERE run_id=? AND step_id=?`)
      .get(fresh.runID, stepID).n, 1, `exactly one claim row for ${stepID}`);
  }
  assert.equal(h.submitCalls(), 4);
  assert.equal(h.counts().assignments, 4);

  // Concurrent prepares with one key store exactly one run.
  const [kept, rejected] = await Promise.allSettled([
    h.prepare({ idempotency_key: 'race-key', brief: 'Race brief one.' }),
    h.prepare({ idempotency_key: 'race-key', brief: 'Race brief two.' }),
  ]);
  assert.equal(kept.status, 'fulfilled');
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.reason?.code, 'PLAYBOOK_GRAPH_IDEMPOTENCY_CONFLICT');
  assert.equal(h.counts().runs, 3);
});

test('a stale claim without a receipt becomes attention and is never replayed', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  const now = Date.now();
  h.db.prepare(
    `INSERT INTO ${DISPATCH_TABLE}
      (run_id, step_id, claim_key, state, body, body_sha256, lease_until, created_at, updated_at)
     VALUES (?,?,?,'claimed',?,?,0,?,?)`
  ).run(prepared.runID, 'draft-a', `run_${prepared.runID}:draft-a`, 'SYNTHETIC STALE GRAPH BODY', 'stale-hash', now - 60_000, now - 60_000);

  const result = await h.advance(prepared.runID);
  assert.equal(stepOf(result, 'draft-a').dispatch.status, 'attention');
  assert.equal(stepOf(result, 'draft-a').dispatch.lastError,
    'claim without an assignment receipt; it will not be replayed automatically.');
  assert.equal(result.advanced, 'draft-b', 'the stale step is skipped, not replayed');
  const claim = h.claimFor(prepared.runID, 'draft-a');
  assert.equal(claim.state, 'attention');
  assert.ok(!h.db.prepare(`SELECT 1 FROM assignment_attempts WHERE idempotency_key=?`)
    .get(`run_${prepared.runID}:draft-a`), 'the stale claim was never submitted');
  assert.equal(h.counts().assignments, 1, 'only the fresh draft-b step was dispatched');
  assert.equal(h.counts().mail, 1);
});

test('the commit guard refuses a changed claim, a paused mode and a moved native scope inside the submit transaction', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();

  h.hooks.onInfo = () => {
    h.hooks.onInfo = null;
    h.db.prepare(`UPDATE ${DISPATCH_TABLE} SET state='attention' WHERE run_id=?`).run(prepared.runID);
  };
  const tampered = await h.advance(prepared.runID);
  assert.equal(stepOf(tampered, 'draft-a').dispatch.status, 'attention');
  assert.equal(h.counts().assignments, 0, 'the claim recheck aborted the assignment commit');
  assert.equal(h.counts().mail, 0);
  h.db.prepare(`DELETE FROM ${DISPATCH_TABLE} WHERE run_id=?`).run(prepared.runID);

  const second = await h.prepare({ idempotency_key: 'pause-key' });
  h.hooks.onInfo = () => {
    h.hooks.onInfo = null;
    h.runMode.set('paused');
  };
  await assert.rejects(h.advance(second.runID), code('RUN_MODE_PAUSED'));
  assert.equal(h.counts().assignments, 0, 'the guarded run was refused before any assignment commit');
  const claim = h.claimFor(second.runID, 'draft-a');
  assert.equal(claim.state, 'claimed', 'the unresolved claim is preserved without an attention record');

  h.runMode.set('active');
  const resumed = await h.advance(second.runID);
  assert.equal(stepOf(resumed, 'draft-a').dispatch.status, 'pending',
    'the live lease on the unsubmitted claim reports an in-flight dispatch, not a resend');
  assert.equal(resumed.advanced, 'draft-b', 'the resume moves on to the next step');
  assert.equal(h.counts().assignments, 1, 'only the fresh step committed an assignment');
  assert.equal(h.submitCalls(), 3, 'the paused claim was never resubmitted');

  const third = await h.prepare({ idempotency_key: 'scope-key' });
  h.states.set(MANAGER, info(MANAGER, PROJECT_B));
  h.states.set(WORKER_A, info(WORKER_A, PROJECT_B));
  h.override.resolver = () => ({ manager: MANAGER, projectID: 'project-a' });
  const moved = await h.advance(third.runID);
  assert.equal(stepOf(moved, 'draft-a').dispatch.status, 'attention');
  assert.equal(h.counts().assignments, 1, 'the moved-scope run created no assignment');
  assert.equal(h.counts().mail, 1);
  const againMoved = await h.advance(third.runID);
  assert.equal(stepOf(againMoved, 'draft-a').dispatch.status, 'attention',
    'a persisted claim is never resent');
  assert.equal(stepOf(againMoved, 'draft-b').dispatch.status, 'attention',
    'the cross-project worker refused the fresh submit, leaving attention, not a resend');
  assert.equal(h.counts().assignments, 1, 'no assignment was committed by the moved-scope run');
  h.override.resolver = null;
  h.states.set(MANAGER, info(MANAGER, PROJECT_A));
  h.states.set(WORKER_A, info(WORKER_A, PROJECT_A));
});

test('the production scope adapter also refuses final same-project directory drift', async t => {
  const h = await harness(t);
  const resolveScope = makePlaybookScope({
    getSessionInfo: async sessionID => h.states.get(sessionID),
    location: { directory: PROJECT_A, project: { id: 'project-a' } },
  });
  const controller = createPlaybookGraphRuns({
    db: h.db, library: h.library, resolveScope, assignmentAdapter: h.assignment.runAdapter,
    flowProofs: h.flowProofs, runMode: h.runMode,
  });
  const { runID } = await h.prepare();
  h.hooks.onInfo = sessionID => {
    if (sessionID !== WORKER_A) return;
    h.hooks.onInfo = null;
    h.states.set(MANAGER, info(MANAGER, resolve(PROJECT_A, 'sibling'), { projectID: 'project-a' }));
  };
  const result = await controller.advance({ run_id: runID }, h.call());
  assert.equal(stepOf(result, 'draft-a').dispatch.status, 'attention');
  assert.equal(h.counts().assignments, 0);
  assert.equal(h.counts().mail, 0);
});

test('frozen proposals recover by exact reserved-key lookup only, across a controller restart', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  const { first } = { first: await h.advance(prepared.runID) };

  // The frozen claim body is the recovery proposal: a controller restart
  // (new instance, initialize:false) reconciles only by lookup.
  const restarted = createPlaybookGraphRuns({
    db: h.db, library: h.library, resolveScope: async call => {
      const scoped = h.states.get(call.sessionID);
      return scoped ? { manager: call.sessionID, projectID: scoped.projectID } : null;
    }, assignmentAdapter: h.adapter, flowProofs: h.flowProofs, runMode: h.runMode,
  });
  const observed = await restarted.read({ run_id: prepared.runID }, managerCall);
  assert.equal(stepOf(observed, 'draft-a').dispatch.attemptID, stepOf(first, 'draft-a').dispatch.attemptID);
  const moved = await restarted.advance({ run_id: prepared.runID }, managerCall);
  assert.equal(moved.advanced, 'draft-b');
  assert.equal(h.submitCalls(), 2, 'the restart submitted only the fresh step, never draft-a again');
  assert.equal(h.counts().assignments, 2);

  // Crash after the claim: the assignment adapter itself committed the
  // dispatch under the same reserved key; recovery only looks it up.
  const claimKey = `run_${prepared.runID}:review`;
  const now = Date.now();
  h.db.prepare(
    `INSERT INTO ${DISPATCH_TABLE}
      (run_id, step_id, claim_key, state, body, body_sha256, lease_until, created_at, updated_at)
     VALUES (?,?,?,'claimed',?,?,0,?,?)`
  ).run(prepared.runID, 'review', claimKey, 'SYNTHETIC GRAPH RECOVERED BODY', sha256Text('SYNTHETIC GRAPH RECOVERED BODY'), now, now);
  await h.report(stepOf(first, 'draft-a').dispatch.attemptID, TEXT_A, WORKER_A);
  await h.report(stepOf(moved, 'draft-b').dispatch.attemptID, TEXT_B, WORKER_B);
  const direct = await h.assignment.runAdapter.submit(
    { manager: MANAGER, worker: REVIEWER, key: claimKey, text: 'SYNTHETIC GRAPH RECOVERED BODY' },
    h.runMode.begin(),
  );

  const recovered = await h.advance(prepared.runID);
  assert.equal(stepOf(recovered, 'review').dispatch.status, 'admitted');
  assert.equal(stepOf(recovered, 'review').dispatch.assignmentID, direct.assignmentID);
  assert.equal(stepOf(recovered, 'review').dispatch.attemptID, direct.attemptID);
  assert.equal(h.claimFor(prepared.runID, 'review').state, 'receipt');
  assert.equal(h.submitCalls(), 2, 'the review claim was recovered by lookup, not a new submit');
});
test('an overflowing dependency composition is refused explicitly and never truncated', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  const first = await h.advance(prepared.runID);
  const second = await h.advance(prepared.runID);
  await h.report(stepOf(first, 'draft-a').dispatch.attemptID, 'A'.repeat(60_000), WORKER_A);
  await h.report(stepOf(second, 'draft-b').dispatch.attemptID, 'B'.repeat(60_000), WORKER_B);

  await assert.rejects(h.advance(prepared.runID), code('PLAYBOOK_GRAPH_PAYLOAD_TOO_LARGE'));
  assert.equal(h.claimFor(prepared.runID, 'review'), null, 'no claim was persisted for the overflowing step');
  assert.equal(h.counts().assignments, 2, 'nothing was dispatched');
  const reports = h.db.prepare(
    `SELECT text FROM assignment_reports WHERE state='submitted' AND applied=1 ORDER BY rowid`
  ).all();
  assert.equal(reports.length, 2);
  assert.equal(reports[0].text.length, 60_000, 'no source report was truncated');
  assert.equal(reports[1].text.length, 60_000);
});

test('corrupted dependency proofs returned through the shared seam never qualify', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  const first = await h.advance(prepared.runID);
  const second = await h.advance(prepared.runID);
  await h.report(stepOf(first, 'draft-a').dispatch.attemptID, TEXT_A, WORKER_A);
  await h.report(stepOf(second, 'draft-b').dispatch.attemptID, TEXT_B, WORKER_B);

  const validProof = input => fixtureCaptureDependencyProof(input);
  const corruptions = [
    input => ({ ...validProof(input), sha256: '0'.repeat(64) }),
    input => ({ ...validProof(input), reportID: 'rep_synthetic_wrong' }),
    input => ({ ...validProof(input), assignmentID: 'asg_synthetic_wrong' }),
    input => ({ ...validProof(input), stepID: 'draft-z' }),
    input => ({ ...validProof(input), worker: 'ses_pb_g_someone_else' }),
    input => 'not-an-object',
    () => { throw new Error('synthetic proof lane failure'); },
  ];
  for (const corrupt of corruptions) {
    h.hooks.capture = corrupt;
    await assert.rejects(h.advance(prepared.runID), code('PLAYBOOK_GRAPH_PROOF_INVALID'));
    assert.equal(h.claimFor(prepared.runID, 'review'), null, 'a corrupted proof never dispatches');
    assert.equal(h.counts().assignments, 2);
  }

  // A proof returned while the lookup itself has no submission is corruption.
  h.hooks.capture = input => ({
    stepID: input.stepID, worker: input.worker,
    assignmentID: input.lookup.assignmentID, attemptID: input.lookup.attemptID,
    reportID: 'rep_synthetic_missing', sha256: sha256Text('missing'), text: 'missing',
  });
  h.db.prepare(`UPDATE assignments SET current_attempt_id=? WHERE id=?`).run(
    'att_synthetic_not_current', stepOf(second, 'draft-b').dispatch.assignmentID);
  await assert.rejects(h.advance(prepared.runID), code('PLAYBOOK_GRAPH_PROOF_INVALID'));
  h.hooks.capture = null;
});

test('stored drift is detected on read and advance, and read stays strictly read-only', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  const first = await h.advance(prepared.runID);
  await h.report(stepOf(first, 'draft-a').dispatch.attemptID, TEXT_A, WORKER_A);

  const before = h.claimFor(prepared.runID, 'draft-a');
  const observed = await h.read(prepared.runID);
  assert.equal(stepOf(observed, 'draft-a').dispatch.workState, 'submitted');
  const after = h.claimFor(prepared.runID, 'draft-a');
  assert.equal(after.updated_at, before.updated_at, 'read persisted no observation');
  assert.equal(after.state, before.state);

  // Tamper with the immutable run row behind the triggers' back.
  h.db.exec(`DROP TRIGGER main.crew_playbook_graph_runs_immutable_update`);
  h.db.exec(`DROP TRIGGER main.crew_playbook_graph_runs_immutable_delete`);
  const row = h.runRow(prepared.runID);
  const plan = JSON.parse(row.plan_json);
  plan.steps[0].instructions = 'TAMPERED INSTRUCTIONS';
  h.db.prepare(`UPDATE ${RUNS_TABLE} SET plan_json=? WHERE id=?`).run(JSON.stringify(plan), prepared.runID);
  h.db.exec(`CREATE TRIGGER main.crew_playbook_graph_runs_immutable_update
    BEFORE UPDATE ON main.crew_playbook_graph_runs
    BEGIN
      SELECT RAISE(ABORT, 'crew playbook graph runs are immutable');
    END`);
  h.db.exec(`CREATE TRIGGER main.crew_playbook_graph_runs_immutable_delete
    BEFORE DELETE ON main.crew_playbook_graph_runs
    BEGIN
      SELECT RAISE(ABORT, 'crew playbook graph runs are immutable');
    END`);
  await assert.rejects(h.read(prepared.runID), code('PLAYBOOK_GRAPH_STORED_DRIFT'));
  await assert.rejects(h.advance(prepared.runID), code('PLAYBOOK_GRAPH_STORED_DRIFT'));

  // A structurally invalid stored plan is drift too, never repaired.
  h.db.exec(`DROP TRIGGER main.crew_playbook_graph_runs_immutable_update`);
  h.db.exec(`DROP TRIGGER main.crew_playbook_graph_runs_immutable_delete`);
  const invalid = JSON.parse(h.runRow(prepared.runID).plan_json);
  invalid.steps[0].output.kind = 'file';
  h.db.prepare(`UPDATE ${RUNS_TABLE} SET plan_json=? WHERE id=?`).run(JSON.stringify(invalid), prepared.runID);
  h.db.exec(`CREATE TRIGGER main.crew_playbook_graph_runs_immutable_update
    BEFORE UPDATE ON main.crew_playbook_graph_runs
    BEGIN
      SELECT RAISE(ABORT, 'crew playbook graph runs are immutable');
    END`);
  h.db.exec(`CREATE TRIGGER main.crew_playbook_graph_runs_immutable_delete
    BEFORE DELETE ON main.crew_playbook_graph_runs
    BEGIN
      SELECT RAISE(ABORT, 'crew playbook graph runs are immutable');
    END`);
  await assert.rejects(h.read(prepared.runID), code('PLAYBOOK_GRAPH_STORED_DRIFT'));
});

test('the shared prepare fence refuses variant transitions inside the prepare transaction', async t => {
  const seen = [];
  const fenceCalls = [];
  const fence = input => {
    seen.push(input);
    let insideTransaction = false;
    try {
      h.db.exec('BEGIN IMMEDIATE');
      h.db.exec('ROLLBACK');
    } catch (error) {
      insideTransaction = /within a transaction/i.test(String(error?.message ?? error));
    }
    fenceCalls.push(insideTransaction);
    return input.key === 'allow';
  };
  const h = await harness(t, { fence });

  await assert.rejects(h.prepare({ idempotency_key: 'deny' }), code('PLAYBOOK_GRAPH_IDEMPOTENCY_CONFLICT'));
  assert.equal(h.counts().runs, 0, 'a refused fence leaves no stored run');
  assert.deepEqual(seen, [{ manager: MANAGER, projectID: 'project-a', key: 'deny' }]);
  assert.equal(fenceCalls[0], true, 'the fence runs synchronously inside the open BEGIN IMMEDIATE transaction');

  const throwingFenceCalls = [];
  const h2 = await harness(t, {
    fence: input => {
      throwingFenceCalls.push(input);
      throw new ManagerControlError('synthetic fence refusal');
    },
  });
  await assert.rejects(h2.prepare(), /synthetic fence refusal/);
  assert.equal(h2.counts().runs, 0, 'a throwing fence refuses the prepare');
  assert.deepEqual(throwingFenceCalls, [{ manager: MANAGER, projectID: 'project-a', key: 'g-key' }]);

  const h3 = await harness(t, { fence: () => true });
  const prepared = await h3.prepare();
  assert.ok(prepared.runID);
  const replay = await h3.prepare();
  assert.equal(replay.runID, prepared.runID);
  assert.equal(h3.counts().runs, 1, 'the fence path stored exactly one run and the replay needed no insert');
});

test('foreign managers, moved scopes and malformed run IDs are refused without writes', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();

  await assert.rejects(h.read(prepared.runID, strangerCall), code('PLAYBOOK_GRAPH_NOT_FOUND'));
  await assert.rejects(h.advance(prepared.runID, strangerCall), code('PLAYBOOK_GRAPH_NOT_FOUND'));
  await assert.rejects(h.read('pbgraph_00000000-0000-4000-8000-000000000000'), code('PLAYBOOK_GRAPH_NOT_FOUND'));
  await assert.rejects(h.advance('pbrun_00000000-0000-4000-8000-000000000000'), /exact playbook graph run ID/);
  await assert.rejects(h.advance('not-a-run-id'), /exact playbook graph run ID/);
  await assert.rejects(h.runs.read({ run_id: prepared.runID, action: 'read' }, managerCall), /unsupported property "action"/);
  assert.deepEqual(h.counts(), { runs: 1, dispatch: 0, assignments: 0, attempts: 0, outbox: 0, mail: 0 });

  h.override.resolver = () => ({ manager: MANAGER, projectID: 'project-b' });
  await assert.rejects(h.read(prepared.runID), code('PLAYBOOK_GRAPH_SCOPE_UNVERIFIED'));
  await assert.rejects(h.advance(prepared.runID), code('PLAYBOOK_GRAPH_SCOPE_UNVERIFIED'));
  h.override.resolver = null;
  assert.deepEqual(h.counts(), { runs: 1, dispatch: 0, assignments: 0, attempts: 0, outbox: 0, mail: 0 });

  // Idempotency is scoped to the exact manager and project: another manager
  // may use the same key for its own graph run, with its own bound workers.
  await h.library.save({ kind: 'team', id: 'crew', expectedRevision: 0, definition: defaultTeam }, strangerCall);
  await h.library.save({ kind: 'workflow', id: 'graph', expectedRevision: 0, definition: defaultWorkflow }, strangerCall);
  const strangerRun = await h.prepare({
    workers: [
      { role: 'author-a', worker: STRANGER_W1 },
      { role: 'author-b', worker: STRANGER_W2 },
      { role: 'reviewer', worker: STRANGER_W3 },
      { role: 'publisher', worker: STRANGER_W1 },
    ],
  }, strangerCall);
  assert.notEqual(strangerRun.runID, prepared.runID);
  assert.equal(h.counts().runs, 2);
});

test('the previous run and claim shape gains only the replacement catalog on explicit initialization', async t => {
  const h = await harness(t);
  const {runID} = await h.prepare();
  const first = stepOf(await h.advance(runID), 'draft-a').dispatch;
  // Stage 6 has the same original run/claim tables and no replacement catalog.
  h.db.exec(`DROP TABLE main.${REPLACEMENTS_TABLE}`);
  const snapshot = () => [h.runRow(runID), h.claimsFor(runID), h.counts()];
  const before = snapshot();
  const retry = {db:h.db,library:h.library,assignmentAdapter:h.adapter,runMode:h.runMode,
    resolveScope: async call => ({manager:call.sessionID,projectID:'project-a'})};
  assert.throws(() => createPlaybookGraphRuns(retry), code('PLAYBOOK_GRAPH_SCHEMA_INVALID'));
  assert.deepEqual(snapshot(), before);
  assert.equal(h.db.prepare('SELECT name FROM sqlite_schema WHERE name=?').get(REPLACEMENTS_TABLE), undefined);
  createPlaybookGraphRuns({...retry,initialize:true});
  const controller = createPlaybookGraphRuns(retry);
  const restored = await controller.read({run_id:runID}, managerCall);
  assert.equal(stepOf(restored, 'draft-a').dispatch.attemptID, first.attemptID);
  assert.deepEqual(snapshot(), before, 'existing graph rows and admission counts were not rewritten');
  assert.equal(h.count(REPLACEMENTS_TABLE), 0);
});

test('one explicit replacement per graph step records an intent that only a later advance dispatches', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  const first = await h.advance(prepared.runID);
  const original = stepOf(first, 'draft-a').dispatch;
  await h.report(original.attemptID, TEXT_A, WORKER_A);
  await h.changesRequested(original.assignmentID, original.attemptID, 'Synthetic correction requested.');
  await h.close(original.assignmentID, original.attemptID, 'Synthetic close before replacement.');

  // Preparing the replacement intent sends nothing and touches no original row.
  const countsBefore = h.counts();
  const intent = {
    run_id: prepared.runID, step_id: 'draft-a', attempt_id: original.attemptID,
    worker: REPLACER, reason: 'Synthetic replacement reason. ',
  };
  const replaced = await h.replace(intent);
  assert.deepEqual(h.counts(), countsBefore, 'recording the intent creates no assignment, outbox row or mail');

  const step = stepOf(replaced, 'draft-a');
  assert.equal(step.worker, REPLACER, 'the effective worker is the replacement worker');
  assert.equal(step.generation, 2);
  assert.equal(step.priorAttemptID, original.attemptID);
  assert.equal(step.dispatch.claimed, false, 'the replacement itself dispatched nothing');
  for (const other of ['draft-b', 'review', 'publish']) {
    assert.equal(stepOf(replaced, other).generation, 1);
    assert.equal(stepOf(replaced, other).priorAttemptID, null);
    assert.equal(stepOf(replaced, other).worker, defaultWorkers.find(entry => entry.role === stepOf(replaced, other).role).worker);
  }

  const row = h.replacementFor(prepared.runID, 'draft-a');
  assert.equal(row.generation, 2);
  assert.equal(row.original_claim_key, `run_${prepared.runID}:draft-a`);
  assert.equal(row.original_attempt_id, original.attemptID);
  assert.equal(row.original_worker, WORKER_A);
  assert.equal(row.replacement_worker, REPLACER);
  assert.equal(row.reason, 'Synthetic replacement reason. ', 'the reason is stored byte-preserved, not trimmed');
  assert.equal(h.count(REPLACEMENTS_TABLE), 1);

  // The original claim and assignment remain preserved, and the original stays closed.
  const originalClaim = h.claimFor(prepared.runID, 'draft-a');
  assert.equal(originalClaim.claim_key, `run_${prepared.runID}:draft-a`);
  assert.equal(originalClaim.attempt_id, original.attemptID);
  assert.equal(h.db.prepare(`SELECT status FROM assignments WHERE id=?`).get(original.assignmentID).status, 'closed');

  // An exact original/worker/reason replay is read-only.
  const replay = await h.replace(intent);
  assert.equal(stepOf(replay, 'draft-a').worker, REPLACER);
  assert.equal(stepOf(replay, 'draft-a').generation, 2);
  assert.deepEqual(h.counts(), countsBefore, 'the exact replay wrote nothing');
  assert.equal(h.count(REPLACEMENTS_TABLE), 1);

  // Conflicting details for the same step are refused without any overwrite.
  await assert.rejects(h.replace({ ...intent, worker: WORKER_B }), code('PLAYBOOK_GRAPH_REPLACEMENT_CONFLICT'));
  await assert.rejects(h.replace({ ...intent, reason: 'Different reason.' }), code('PLAYBOOK_GRAPH_REPLACEMENT_CONFLICT'));
  await assert.rejects(h.replace({ ...intent, attempt_id: 'att_synthetic_other' }), code('PLAYBOOK_GRAPH_REPLACEMENT_CONFLICT'));
  assert.equal(h.replacementFor(prepared.runID, 'draft-a').reason, 'Synthetic replacement reason. ');
  assert.deepEqual(h.counts(), countsBefore);

  // A late report from the original closed attempt is preserved as history
  // only: it creates no mail, no outbox row and no new authority.
  await h.report(original.attemptID, 'LATE ORIGINAL REPORT', WORKER_A);
  assert.equal(h.db.prepare(
    `SELECT applied FROM assignment_reports WHERE attempt_id=? ORDER BY rowid DESC LIMIT 1`
  ).get(original.attemptID).applied, 0, 'the late original report is historical, not applied');
  assert.deepEqual(h.counts(), countsBefore, 'a late historical report creates no mail or outbox row');

  // Only an explicit advance dispatches the replacement generation.
  const next = await h.advance(prepared.runID);
  assert.equal(next.advanced, 'draft-a');
  const gen2 = stepOf(next, 'draft-a').dispatch;
  assert.ok(gen2.assignmentID && gen2.attemptID);
  assert.notEqual(gen2.attemptID, original.attemptID);
  assert.equal(stepOf(next, 'draft-a').worker, REPLACER);
  assert.equal(stepOf(next, 'draft-a').generation, 2);
  assert.equal(stepOf(next, 'draft-a').priorAttemptID, original.attemptID);

  const gen2Claim = h.claimFor(prepared.runID, 'draft-a#g2');
  assert.equal(gen2Claim.claim_key, `run_${prepared.runID}:draft-a#g2`, 'a stable generation-2 reserved key');
  assert.equal(gen2Claim.body_sha256, sha256Text(gen2Claim.body));
  assert.ok(gen2Claim.body.includes(`Worker: ${REPLACER}`));
  assert.ok(!gen2Claim.body.includes(`Worker: ${WORKER_A}`));
  const gen2Attempt = h.db.prepare(`SELECT * FROM assignment_attempts WHERE id=?`).get(gen2.attemptID);
  assert.equal(gen2Attempt.idempotency_source, 'run');
  assert.equal(gen2Attempt.idempotency_key, `run_${prepared.runID}:draft-a#g2`);
  assert.equal(gen2Attempt.worker_session, REPLACER);
  assert.equal(gen2Attempt.text, gen2Claim.body, 'the dispatched task bytes equal the frozen claim body');
  assert.equal(h.claimFor(prepared.runID, 'draft-a').claim_key, `run_${prepared.runID}:draft-a`,
    'the original claim key is unchanged');

  // Downstream work releases only from the replacement generation's report.
  await h.report(gen2.attemptID, TEXT_A2, REPLACER);
  const second = await h.advance(prepared.runID);
  assert.equal(second.advanced, 'draft-b');
  await h.report(stepOf(second, 'draft-b').dispatch.attemptID, TEXT_B, WORKER_B);
  const reviewed = await h.advance(prepared.runID);
  assert.equal(reviewed.advanced, 'review');
  const reviewClaim = h.claimFor(prepared.runID, 'review');
  assert.ok(reviewClaim.body.includes(TEXT_A2), 'the review depends on the replacement generation report');
  assert.ok(!reviewClaim.body.includes(TEXT_A), 'the closed original report never qualifies as a proof');
  assert.ok(reviewClaim.body.includes(sha256Text(TEXT_A2)));
  assert.ok(!reviewClaim.body.includes(sha256Text(TEXT_A)));
  assert.ok(reviewClaim.body.includes(`step "draft-a" by worker ${REPLACER}`));

  await h.report(stepOf(reviewed, 'review').dispatch.attemptID, TEXT_R, REVIEWER);
  const published = await h.advance(prepared.runID);
  assert.equal(published.advanced, 'publish');
  assert.ok(h.claimFor(prepared.runID, 'publish').body.includes(TEXT_R));
  const done = await h.advance(prepared.runID);
  assert.equal(done.advanced, null, 'no eligible step remains once every step generation is claimed');
  assert.equal(h.claimsFor(prepared.runID).length, 5, 'both generations coexist: four logical steps plus one replacement');
  assert.deepEqual(h.claimFor(prepared.runID, 'draft-a'), originalClaim, 'advancing later work cannot overwrite the historical claim or receipt');
});

test('replacement requires the exact closed admitted current original attempt and an unclaimed descendant set', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();

  // No original dispatch claim exists yet.
  await assert.rejects(h.replace({
    run_id: prepared.runID, step_id: 'draft-a', attempt_id: 'att_synthetic_none', worker: REPLACER, reason: 'no claim',
  }), /no original durable dispatch claim/);

  const first = await h.advance(prepared.runID);
  const d = stepOf(first, 'draft-a').dispatch;
  const base = { run_id: prepared.runID, step_id: 'draft-a', attempt_id: d.attemptID, reason: 'synthetic reason' };

  // Dispatched and admitted, but not closed.
  await assert.rejects(h.replace({ ...base, worker: REPLACER }),
    /must be closed on both its assignment status and work state before replacement/);

  // Reported but with an unconfirmed admission.
  await h.report(d.attemptID, TEXT_A, WORKER_A);
  h.db.prepare(`UPDATE assignment_outbox SET status='pending' WHERE attempt_id=?`).run(d.attemptID);
  await assert.rejects(h.replace({ ...base, worker: REPLACER }), /the original dispatch admission is pending/);
  h.db.prepare(`UPDATE assignment_outbox SET status='failed' WHERE attempt_id=?`).run(d.attemptID);
  await assert.rejects(h.replace({ ...base, worker: REPLACER }), /the original dispatch admission is failed/);
  h.db.prepare(`UPDATE assignment_outbox SET status='admitted' WHERE attempt_id=?`).run(d.attemptID);

  // A stale or foreign supplied attempt never matches the original current attempt.
  await assert.rejects(h.replace({ ...base, attempt_id: 'att_synthetic_wrong', worker: REPLACER }),
    /the supplied attempt is not the exact original current attempt/);

  // Still not closed after the report.
  await assert.rejects(h.replace({ ...base, worker: REPLACER }),
    /must be closed on both its assignment status and work state before replacement/);

  // A paused run mode refuses before any intent is recorded.
  h.runMode.set('paused');
  await assert.rejects(h.replace({ ...base, worker: REPLACER }), code('RUN_MODE_PAUSED'));
  assert.equal(h.count(REPLACEMENTS_TABLE), 0, 'the paused refusal recorded no intent');
  h.runMode.set('active');

  await h.changesRequested(d.assignmentID, d.attemptID, 'Synthetic changes requested.');
  await h.close(d.assignmentID, d.attemptID, 'Synthetic close.');

  // The same session as the original worker is refused.
  await assert.rejects(h.replace({ ...base, worker: WORKER_A }),
    /the replacement worker is the same session as the original step worker/);

  // A reviewer session bound onto a direct producer through the replacement
  // is a role-alias self-review and is refused.
  await assert.rejects(h.replace({ ...base, worker: REVIEWER }),
    /would alias the reviewer of review step "review" to the direct producer of dependency "draft-a"/);

  // A stale original (no longer the assignment's current attempt) is refused.
  h.db.prepare(`UPDATE assignments SET current_attempt_id='att_synthetic_not_current' WHERE id=?`).run(d.assignmentID);
  await assert.rejects(h.replace({ ...base, worker: REPLACER }),
    /the original attempt is no longer the current assignment attempt/);
  h.db.prepare(`UPDATE assignments SET current_attempt_id=? WHERE id=?`).run(d.attemptID, d.assignmentID);

  // Strict input shapes.
  await assert.rejects(h.replace({ ...base, worker: REPLACER, extra: 1 }), /unsupported property "extra"/);
  await assert.rejects(h.replace({ ...base, worker: 'graph-replacer' }), /exact full session ID/);
  await assert.rejects(h.replace({ ...base, worker: REPLACER, reason: '' }), /"reason" must be a non-empty string/);
  await assert.rejects(h.replace({ ...base, worker: REPLACER, reason: 'x'.repeat(2001) }), /at most 2000 UTF-8 bytes/);
  await assert.rejects(h.replace({ ...base, worker: REPLACER, step_id: 'Draft-A' }), /lowercase identifier/);
  await assert.rejects(h.runs.replace({
    run_id: prepared.runID, step_id: 'draft-a', worker: REPLACER, reason: 'missing attempt',
  }, managerCall), /replace.attempt_id is required/);
  await assert.rejects(h.runs.replace(new Proxy({ ...base, worker: REPLACER }, {}), managerCall), /Proxy/);
  await assert.rejects(h.replace({ ...base, worker: REPLACER, step_id: 'ghost' }), /not a step of this playbook graph run/);

  // Foreign managers and moved scopes are refused without writes.
  await assert.rejects(h.replace({ ...base, worker: REPLACER }, strangerCall), code('PLAYBOOK_GRAPH_NOT_FOUND'));
  h.override.resolver = () => ({ manager: MANAGER, projectID: 'project-b' });
  await assert.rejects(h.replace({ ...base, worker: REPLACER }), code('PLAYBOOK_GRAPH_SCOPE_UNVERIFIED'));
  h.override.resolver = null;
  assert.equal(h.count(REPLACEMENTS_TABLE), 0, 'no refused request recorded an intent');
  assert.deepEqual(h.counts(), {
    runs: 1, dispatch: 1, assignments: 1, attempts: 1, outbox: 2, mail: 2,
  }, 'no refused request created work or mail');

  // No already claimed transitive descendant may be invalidated silently. A
  // fresh run keeps both producers eligible for the review claim.
  const guarded = await h.prepare({ idempotency_key: 'descendant-run' });
  const guardedFirst = await h.advance(guarded.runID);
  const guardedSecond = await h.advance(guarded.runID);
  await h.report(stepOf(guardedFirst, 'draft-a').dispatch.attemptID, TEXT_A, WORKER_A);
  await h.report(stepOf(guardedSecond, 'draft-b').dispatch.attemptID, TEXT_B, WORKER_B);
  const reviewed = await h.advance(guarded.runID);
  assert.equal(reviewed.advanced, 'review', 'the review claim exists');
  const b = stepOf(guardedSecond, 'draft-b').dispatch;
  await h.changesRequested(b.assignmentID, b.attemptID, 'Synthetic changes requested.');
  await h.close(b.assignmentID, b.attemptID, 'Synthetic close.');
  await assert.rejects(h.replace({ run_id: guarded.runID, step_id: 'draft-b', attempt_id: b.attemptID, worker: REPLACER, reason: 'descendant claimed' }),
    /transitive descendant step "review" already has a durable claim/);
  const a = stepOf(guardedFirst, 'draft-a').dispatch;
  await h.changesRequested(a.assignmentID, a.attemptID, 'Synthetic changes requested.');
  await h.close(a.assignmentID, a.attemptID, 'Synthetic close.');
  await assert.rejects(h.replace({ run_id: guarded.runID, step_id: 'draft-a', attempt_id: a.attemptID, worker: REPLACER, reason: 'descendant claimed' }),
    /transitive descendant step "review" already has a durable claim/);
  assert.equal(h.count(REPLACEMENTS_TABLE), 0);
});

test('a dependency invalidated on another connection before the claim does not strand the next step', async t => {
  const h = await harness(t);
  const {runID} = await h.prepare();
  const a = stepOf(await h.advance(runID), 'draft-a').dispatch;
  const b = stepOf(await h.advance(runID), 'draft-b').dispatch;
  await h.report(a.attemptID, TEXT_A, WORKER_A);
  await h.report(b.attemptID, TEXT_B, WORKER_B);
  const concurrent = new DatabaseSync(join(h.root, 'mailbox.db'));
  try {
    h.hooks.frame = (proofs, options) => {
      h.hooks.frame = null;
      assert.equal(h.db.isTransaction, false, 'the competing write lands before the graph claim');
      // Model the assignment state after a late changes request on an already applied report.
      assert.equal(concurrent.prepare("UPDATE assignments SET status='changes_requested' WHERE id=?").run(a.assignmentID).changes, 1);
      return fixtureFrameDependencyText(proofs, options);
    };
    const before = h.counts();
    const result = await h.advance(runID);
    assert.equal(result.advanced, null);
    assert.equal(h.claimFor(runID, 'review'), null);
    assert.deepEqual(h.counts(), before);
    assert.equal(h.submitCalls(), 2);
  } finally { concurrent.close(); }
});

test('the replacement worker must be an exact active same-project worker of this manager', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  const first = await h.advance(prepared.runID);
  const d = stepOf(first, 'draft-a').dispatch;
  await h.report(d.attemptID, TEXT_A, WORKER_A);
  await h.changesRequested(d.assignmentID, d.attemptID, 'Synthetic changes requested.');
  await h.close(d.assignmentID, d.attemptID, 'Synthetic close.');
  const base = worker => ({
    run_id: prepared.runID, step_id: 'draft-a', attempt_id: d.attemptID, worker, reason: 'synthetic worker check',
  });

  await assert.rejects(h.replace(base(FOREIGN)), /not an exact active worker/);
  await assert.rejects(h.replace(base(CROSS)), /another OpenCode project/);

  h.states.set(REPLACER, info(REPLACER, PROJECT_A, { time: { archived: Date.now() } }));
  await assert.rejects(h.replace(base(REPLACER)), /archived/);
  h.states.set(REPLACER, info(REPLACER, PROJECT_A));

  h.db.prepare(`UPDATE workers SET status='fired' WHERE session_id=?`).run(REPLACER);
  await assert.rejects(h.replace(base(REPLACER)), /not an exact active worker/);
  h.db.prepare(`UPDATE workers SET status='active' WHERE session_id=?`).run(REPLACER);

  // The manager scope must still read the same project after the worker await.
  let resolverCalls = 0;
  h.override.resolver = call2 => {
    resolverCalls += 1;
    return resolverCalls >= 2
      ? { manager: call2.sessionID, projectID: 'project-b' }
      : { manager: call2.sessionID, projectID: 'project-a' };
  };
  await assert.rejects(h.replace(base(REPLACER)), code('PLAYBOOK_GRAPH_SCOPE_UNVERIFIED'));
  h.override.resolver = null;

  assert.equal(h.count(REPLACEMENTS_TABLE), 0, 'no refused worker check recorded an intent');
  const accepted = await h.replace(base(REPLACER));
  assert.equal(stepOf(accepted, 'draft-a').worker, REPLACER);
  assert.equal(h.count(REPLACEMENTS_TABLE), 1);
});

test('retiring the verified replacement during the final scope lookup cannot record an intent', async t => {
  const h = await harness(t);
  const {runID} = await h.prepare();
  const original = stepOf(await h.advance(runID), 'draft-a').dispatch;
  await h.close(original.assignmentID, original.attemptID, 'Synthetic close.');
  const concurrent = new DatabaseSync(join(h.root, 'mailbox.db'));
  try {
    let scopes = 0;
    h.override.resolver = call => {
      if (++scopes === 2) {
        assert.equal(concurrent.prepare("UPDATE workers SET status='fired' WHERE session_id=?").run(REPLACER).changes, 1);
      }
      return { manager: call.sessionID, projectID: 'project-a' };
    };
    const before = h.counts();
    await assert.rejects(h.replace({run_id:runID,step_id:'draft-a',attempt_id:original.attemptID,worker:REPLACER,reason:'Synthetic change.'}),
      /no longer active and owned/);
    assert.equal(h.count(REPLACEMENTS_TABLE), 0);
    assert.deepEqual(h.counts(), before);
  } finally { concurrent.close(); }
});

test('stored replacement and generation drift fails closed on read, advance and replace', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  const first = await h.advance(prepared.runID);
  const d = stepOf(first, 'draft-a').dispatch;
  await h.report(d.attemptID, TEXT_A, WORKER_A);
  await h.changesRequested(d.assignmentID, d.attemptID, 'Synthetic changes requested.');
  await h.close(d.assignmentID, d.attemptID, 'Synthetic close.');
  await h.replace({ run_id: prepared.runID, step_id: 'draft-a', attempt_id: d.attemptID, worker: REPLACER, reason: 'drift case' });

  // A replacement-generation claim without a recorded intent is drift.
  const now = Date.now();
  h.db.prepare(
    `INSERT INTO ${DISPATCH_TABLE}
      (run_id, step_id, claim_key, state, body, body_sha256, lease_until, created_at, updated_at)
     VALUES (?,?,?,'claimed',?,?,0,?,?)`
  ).run(prepared.runID, 'draft-b#g2', `run_${prepared.runID}:draft-b#g2`, 'SYNTHETIC DRIFT BODY', sha256Text('SYNTHETIC DRIFT BODY'), now, now);
  await assert.rejects(h.read(prepared.runID), code('PLAYBOOK_GRAPH_STORED_DRIFT'));
  await assert.rejects(h.advance(prepared.runID), code('PLAYBOOK_GRAPH_STORED_DRIFT'));
  await assert.rejects(h.replace({ run_id: prepared.runID, step_id: 'draft-b', attempt_id: d.attemptID, worker: REPLACER, reason: 'x' }),
    code('PLAYBOOK_GRAPH_STORED_DRIFT'));
  h.db.prepare(`DELETE FROM ${DISPATCH_TABLE} WHERE run_id=? AND step_id=?`).run(prepared.runID, 'draft-b#g2');

  // A tampered append-only intent is drift, never repaired.
  h.db.exec(`DROP TRIGGER main.${REPLACEMENTS_TRIGGER_UPDATE}`);
  h.db.exec(`DROP TRIGGER main.${REPLACEMENTS_TRIGGER_DELETE}`);
  h.db.prepare(`UPDATE ${REPLACEMENTS_TABLE} SET original_worker=? WHERE run_id=?`).run(WORKER_B, prepared.runID);
  h.db.exec(`CREATE TRIGGER main.${REPLACEMENTS_TRIGGER_UPDATE}
    BEFORE UPDATE ON main.${REPLACEMENTS_TABLE}
    BEGIN
      SELECT RAISE(ABORT, 'crew playbook graph run replacements are append-only');
    END`);
  h.db.exec(`CREATE TRIGGER main.${REPLACEMENTS_TRIGGER_DELETE}
    BEFORE DELETE ON main.${REPLACEMENTS_TABLE}
    BEGIN
      SELECT RAISE(ABORT, 'crew playbook graph run replacements are append-only');
    END`);
  await assert.rejects(h.read(prepared.runID), code('PLAYBOOK_GRAPH_STORED_DRIFT'));
  await assert.rejects(h.advance(prepared.runID), code('PLAYBOOK_GRAPH_STORED_DRIFT'));
  await assert.rejects(h.replace({ run_id: prepared.runID, step_id: 'draft-a', attempt_id: d.attemptID, worker: WORKER_B, reason: 'conflict path' }),
    code('PLAYBOOK_GRAPH_STORED_DRIFT'));
});

test('mirror checks under BEGIN IMMEDIATE refuse races between replacement and concurrent state', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  const first = await h.advance(prepared.runID);
  const d = stepOf(first, 'draft-a').dispatch;
  await h.report(d.attemptID, TEXT_A, WORKER_A);
  await h.changesRequested(d.assignmentID, d.attemptID, 'Synthetic changes requested.');
  await h.close(d.assignmentID, d.attemptID, 'Synthetic close.');
  const base = {
    run_id: prepared.runID, step_id: 'draft-a', attempt_id: d.attemptID, worker: REPLACER, reason: 'race case',
  };

  // A descendant claim landing during the replacement window is refused by
  // the in-transaction mirror check.
  let resolverCalls = 0;
  h.override.resolver = call2 => {
    resolverCalls += 1;
    if (resolverCalls === 2) {
      const now = Date.now();
      h.db.prepare(
        `INSERT INTO ${DISPATCH_TABLE}
          (run_id, step_id, claim_key, state, body, body_sha256, lease_until, created_at, updated_at)
         VALUES (?,?,?,'claimed',?,?,0,?,?)`
      ).run(prepared.runID, 'review', `run_${prepared.runID}:review`,
        'SYNTHETIC RACE DESCENDANT', sha256Text('SYNTHETIC RACE DESCENDANT'), now, now);
    }
    return { manager: call2.sessionID, projectID: 'project-a' };
  };
  await assert.rejects(h.replace(base), /transitive descendant step "review" was claimed during replacement/);
  assert.equal(h.count(REPLACEMENTS_TABLE), 0, 'the raced replacement recorded no intent');
  h.db.prepare(`DELETE FROM ${DISPATCH_TABLE} WHERE run_id=? AND step_id=?`).run(prepared.runID, 'review');
  h.override.resolver = null;

  // An admission that flips to pending during the replacement window is
  // refused by the in-transaction mirror check.
  let flipCalls = 0;
  h.override.resolver = call2 => {
    flipCalls += 1;
    if (flipCalls === 2) {
      h.db.prepare(`UPDATE assignment_outbox SET status='pending' WHERE attempt_id=?`).run(d.attemptID);
    }
    return { manager: call2.sessionID, projectID: 'project-a' };
  };
  await assert.rejects(h.replace(base), /the original dispatch admission is pending/);
  assert.equal(h.count(REPLACEMENTS_TABLE), 0, 'the raced admission recorded no intent');
  h.db.prepare(`UPDATE assignment_outbox SET status='admitted' WHERE attempt_id=?`).run(d.attemptID);
  h.override.resolver = null;

  // A replacement intent recorded while an original-generation submit is in
  // flight aborts the assignment commit guard; nothing is dispatched.
  const race = await h.prepare({ idempotency_key: 'guard-race' });
  const guardAdapter = Object.freeze({
    checkWorkers: h.adapter.checkWorkers,
    lookup: h.adapter.lookup,
    submit: async (input, epoch, checkDispatch) => {
      const claim = h.db.prepare(`SELECT * FROM ${DISPATCH_TABLE} WHERE claim_key=?`).get(input.key);
      h.db.prepare(
        `INSERT INTO ${REPLACEMENTS_TABLE}
          (run_id, step_id, generation, original_claim_key, original_attempt_id,
           original_worker, replacement_worker, reason, created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`
      ).run(race.runID, 'draft-a', 2, claim.claim_key, 'att_synthetic_race_original', WORKER_A, REPLACER, 'racing intent', Date.now());
      return h.adapter.submit(input, epoch, checkDispatch);
    },
  });
  const guardController = createPlaybookGraphRuns({
    db: h.db, library: h.library, resolveScope: async call2 => {
      const scoped = h.states.get(call2.sessionID);
      return scoped ? { manager: call2.sessionID, projectID: scoped.projectID } : null;
    }, assignmentAdapter: guardAdapter, flowProofs: h.flowProofs, runMode: h.runMode,
  });
  const aborted = await guardController.advance({ run_id: race.runID }, managerCall);
  assert.equal(h.counts().assignments, 1, 'only the pre-race draft-a assignment exists; the raced run committed none');
  const raceClaim = h.claimFor(race.runID, 'draft-a');
  assert.equal(raceClaim.state, 'claimed', 'the aborted historical generation is frozen, never resent');
  const raceView = await h.read(race.runID);
  assert.equal(stepOf(raceView, 'draft-a').worker, REPLACER, 'the effective binding follows the racing intent');
  assert.equal(stepOf(raceView, 'draft-a').generation, 2);
  assert.equal(stepOf(raceView, 'draft-a').dispatch.claimed, false, 'the replacement generation was not dispatched yet');
  const raced = await h.advance(race.runID);
  assert.equal(raced.advanced, 'draft-a', 'the next explicit advance dispatches the replacement generation');
  assert.equal(h.claimFor(race.runID, 'draft-a#g2').claim_key, `run_${race.runID}:draft-a#g2`);

  // Concurrent identical replacements record exactly one intent and both
  // replay read-only; conflicting concurrent requests are refused.
  const [one, two] = await Promise.allSettled([h.replace(base), h.replace(base)]);
  assert.equal(one.status, 'fulfilled');
  assert.equal(two.status, 'fulfilled');
  assert.equal(h.count(REPLACEMENTS_TABLE), 2, 'one intent for each run, exactly');
  const [conflictOne, conflictTwo] = await Promise.allSettled([
    h.replace({ ...base, worker: WORKER_B }),
    h.replace({ ...base, reason: 'conflicting reason' }),
  ]);
  assert.equal(conflictOne.status, 'rejected');
  assert.equal(conflictTwo.status, 'rejected');
  assert.equal(conflictOne.reason?.code, 'PLAYBOOK_GRAPH_REPLACEMENT_CONFLICT');
  assert.equal(conflictTwo.reason?.code, 'PLAYBOOK_GRAPH_REPLACEMENT_CONFLICT');
  assert.equal(h.count(REPLACEMENTS_TABLE), 2, 'no conflicting request overwrote an intent');
});

test('a recorded replacement survives a controller restart and prepare replay stays read-only', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  const first = await h.advance(prepared.runID);
  const d = stepOf(first, 'draft-a').dispatch;
  await h.report(d.attemptID, TEXT_A, WORKER_A);
  await h.changesRequested(d.assignmentID, d.attemptID, 'Synthetic changes requested.');
  await h.close(d.assignmentID, d.attemptID, 'Synthetic close.');
  await h.replace({ run_id: prepared.runID, step_id: 'draft-a', attempt_id: d.attemptID, worker: REPLACER, reason: 'restart case' });

  const restarted = createPlaybookGraphRuns({
    db: h.db, library: h.library, resolveScope: async call2 => {
      const scoped = h.states.get(call2.sessionID);
      return scoped ? { manager: call2.sessionID, projectID: scoped.projectID } : null;
    }, assignmentAdapter: h.adapter, flowProofs: h.flowProofs, runMode: h.runMode,
  });
  const seen = await restarted.read({ run_id: prepared.runID }, managerCall);
  assert.equal(stepOf(seen, 'draft-a').worker, REPLACER);
  assert.equal(stepOf(seen, 'draft-a').generation, 2);
  assert.equal(stepOf(seen, 'draft-a').priorAttemptID, d.attemptID);
  assert.equal(stepOf(seen, 'draft-a').dispatch.claimed, false);

  const moved = await restarted.advance({ run_id: prepared.runID }, managerCall);
  assert.equal(moved.advanced, 'draft-a');
  assert.equal(h.claimFor(prepared.runID, 'draft-a#g2').claim_key, `run_${prepared.runID}:draft-a#g2`);
  assert.equal(h.claimFor(prepared.runID, 'draft-a').claim_key, `run_${prepared.runID}:draft-a`);
  assert.equal(h.submitCalls(), 2, 'only the replacement generation was submitted, never the original again');

  // A prepare replay with the same key is read-only and still reflects the
  // replacement binding.
  const replay = await h.prepare();
  assert.equal(replay.runID, prepared.runID);
  assert.equal(stepOf(replay, 'draft-a').worker, REPLACER);
  assert.equal(stepOf(replay, 'draft-a').generation, 2);
  assert.equal(h.counts().runs, 1);
  assert.equal(h.count(REPLACEMENTS_TABLE), 1);
});

test('the controller works without a run mode policy when none is injected', async t => {
  const h = await harness(t, { withRunMode: false });
  const prepared = await h.prepare();
  const result = await h.advance(prepared.runID);
  assert.equal(result.advanced, 'draft-a');
  assert.equal(stepOf(result, 'draft-a').dispatch.status, 'admitted');
  assert.equal(h.counts().assignments, 1);
  const observed = await h.read(prepared.runID);
  assert.equal(stepOf(observed, 'draft-a').dispatch.assignmentID, stepOf(result, 'draft-a').dispatch.assignmentID);

  // An explicit replacement also works without a run mode policy.
  const d = stepOf(result, 'draft-a').dispatch;
  await h.report(d.attemptID, TEXT_A, WORKER_A);
  await h.changesRequested(d.assignmentID, d.attemptID, 'Synthetic changes requested.');
  await h.close(d.assignmentID, d.attemptID, 'Synthetic close.');
  const replaced = await h.replace({
    run_id: prepared.runID, step_id: 'draft-a', attempt_id: d.attemptID,
    worker: REPLACER, reason: 'no run mode policy',
  }, managerCall);
  assert.equal(stepOf(replaced, 'draft-a').worker, REPLACER);
  assert.equal(stepOf(replaced, 'draft-a').generation, 2);
});

// --- Checkpoint 8a: exact immutable file snapshots -------------------------

test('file-output steps prepare only with a trusted file store and text-only packet bytes stay unchanged', async t => {
  const h = await harness(t, { files: true });
  const prepared = await h.prepareFile();
  assert.deepEqual(prepared.steps.map(step => step.id), ['build', 'review', 'publish']);
  assert.deepEqual(h.counts(), { runs: 1, dispatch: 0, assignments: 0, attempts: 0, outbox: 0, mail: 0 });
  const plan = JSON.parse(h.runRow(prepared.runID).plan_json);
  assert.deepEqual(plan.steps[0].output, { kind: 'file', label: 'artifact' });
  assert.equal(h.fileCount(), 0);

  // The same text workflow composes byte-identical claim bodies with and
  // without a file store, modulo the unique run ID.
  const plain = await harness(t);
  const textRun = await h.prepare({ idempotency_key: 'text-with-store' });
  const plainRun = await plain.prepare({ idempotency_key: 'text-plain' });
  await h.advance(textRun.runID);
  await plain.advance(plainRun.runID);
  const bodyWith = h.claimFor(textRun.runID, 'draft-a').body;
  const bodyWithout = plain.claimFor(plainRun.runID, 'draft-a').body;
  assert.equal(bodyWith.replaceAll(textRun.runID, 'RUN'), bodyWithout.replaceAll(plainRun.runID, 'RUN'),
    'a text-only step packet is byte-identical with a file store present');

  // A controller without a trusted file store fails closed on a stored file plan.
  const bare = createPlaybookGraphRuns({
    db: h.db, library: h.library, resolveScope: async call => {
      const scoped = h.states.get(call.sessionID);
      return scoped ? { manager: call.sessionID, projectID: scoped.projectID } : null;
    }, assignmentAdapter: h.adapter, flowProofs: h.flowProofs, runMode: h.runMode,
  });
  await assert.rejects(bare.read({ run_id: prepared.runID }, managerCall), code('PLAYBOOK_GRAPH_STORED_DRIFT'));
  await assert.rejects(bare.advance({ run_id: prepared.runID }, managerCall), code('PLAYBOOK_GRAPH_STORED_DRIFT'));
  await assert.rejects(bare.uploadFile({
    run_id: prepared.runID, step_id: 'build', attempt_id: 'att_synthetic_none', content_base64: FILE_B64,
  }, managerCall), code('PLAYBOOK_GRAPH_FILE_UNAVAILABLE'));
  await assert.rejects(bare.readFile({ run_id: prepared.runID, step_id: 'build', attempt_id: 'att_synthetic_none' }, managerCall),
    code('PLAYBOOK_GRAPH_FILE_UNAVAILABLE'));
});

test('a file step releases downstream work only with both the exact snapshot and the applied tracked report', async t => {
  const h = await harness(t, { files: true });
  const { runID } = await h.prepareFile();
  const built = stepOf(await h.advance(runID), 'build').dispatch;
  assert.ok(built.attemptID);
  const buildClaim = h.claimFor(runID, 'build');
  assert.ok(buildClaim.body.includes('output: file'));
  assert.ok(buildClaim.body.includes('session_link_playbook_file'));
  assert.ok(buildClaim.body.includes('action "put"'));

  // A submitted report alone does not release the review.
  await h.report(built.attemptID, TEXT_F, WORKER_A);
  let blocked = await h.advance(runID);
  assert.equal(blocked.advanced, null);
  assert.equal(stepOf(blocked, 'review').dispatch.claimed, false);

  // The exact snapshot uploaded by the submitted worker releases it on the
  // next explicit advance.
  const uploaded = await h.uploadFile({
    run_id: runID, step_id: 'build', attempt_id: built.attemptID, content_base64: FILE_B64,
  }, h.call(WORKER_A));
  assert.deepEqual(Object.keys(uploaded).sort(),
    ['attemptID', 'bytes', 'generation', 'label', 'runID', 'sha256', 'stepID', 'worker']);
  assert.equal(uploaded.sha256, sha256Bytes(FILE_BYTES));
  assert.equal(uploaded.bytes, FILE_BYTES.byteLength);
  assert.equal(uploaded.label, 'artifact');
  assert.ok(!('contentBase64' in uploaded), 'put returns metadata only, no bytes echoed');

  const released = await h.advance(runID);
  assert.equal(released.advanced, 'review');
  const reviewClaim = h.claimFor(runID, 'review');
  assert.ok(reviewClaim.body.includes(TEXT_F), 'the applied tracked report is framed');
  assert.ok(reviewClaim.body.includes(FILE_B64), 'the exact immutable snapshot bytes are framed');
  assert.ok(reviewClaim.body.includes(sha256Bytes(FILE_BYTES)));
  assert.ok(reviewClaim.body.includes('session-crew-file-proofs'), 'the accepted file-proofs framing is used');
  assert.equal(reviewClaim.body_sha256, sha256Text(reviewClaim.body));

  // The fixed chain completes: the downstream publisher gets only its direct
  // approved review dependency.
  await h.report(stepOf(released, 'review').dispatch.attemptID, TEXT_R, REVIEWER);
  const published = await h.advance(runID);
  assert.equal(published.advanced, 'publish');
  assert.ok(h.claimFor(runID, 'publish').body.includes(TEXT_R));

  // The reverse order blocks identically: a file body is not an approval. The
  // worker has picked the attempt up but not submitted any report.
  const second = await h.prepareFile({ idempotency_key: 'f2' });
  const build2 = stepOf(await h.advance(second.runID), 'build').dispatch;
  await h.tools.get('session_link_report')
    .execute({ attempt_id: build2.attemptID, state: 'picked_up' }, h.call(WORKER_A));
  await h.uploadFile({
    run_id: second.runID, step_id: 'build', attempt_id: build2.attemptID, content_base64: FILE_B64,
  }, h.call(WORKER_A));
  let still = await h.advance(second.runID);
  assert.equal(still.advanced, null, 'a snapshot without a tracked report never releases work');
  assert.equal(stepOf(still, 'review').dispatch.claimed, false);
  await h.report(build2.attemptID, TEXT_F, WORKER_A);
  const out = await h.advance(second.runID);
  assert.equal(out.advanced, 'review');
  assert.equal(h.fileCount(), 2);
});

test('uploadFile admits only the authenticated effective worker of the exact admitted current attempt', async t => {
  const h = await harness(t, { files: true });
  const { runID } = await h.prepareFile();
  const built = stepOf(await h.advance(runID), 'build').dispatch;
  const base = { run_id: runID, step_id: 'build', content_base64: FILE_B64 };

  // The attempt must be picked_up or submitted before any bytes are stored.
  await assert.rejects(h.uploadFile({ ...base, attempt_id: built.attemptID }, h.call(WORKER_A)),
    /not picked_up or submitted/);
  assert.equal(h.fileCount(), 0);
  await h.tools.get('session_link_report')
    .execute({ attempt_id: built.attemptID, state: 'picked_up' }, h.call(WORKER_A));

  // Foreign, unbound and unknown actors are refused without any write.
  await assert.rejects(h.uploadFile({ ...base, attempt_id: built.attemptID }, h.call(WORKER_B)),
    code('PLAYBOOK_GRAPH_NOT_FOUND'));
  await assert.rejects(h.uploadFile({ ...base, attempt_id: built.attemptID }, h.call(REVIEWER)),
    code('PLAYBOOK_GRAPH_NOT_FOUND'));
  await assert.rejects(h.uploadFile({ ...base, attempt_id: built.attemptID }, strangerCall),
    code('PLAYBOOK_GRAPH_NOT_FOUND'));
  await assert.rejects(h.uploadFile({ ...base, attempt_id: built.attemptID }, h.call('ses_pb_g_unknown')),
    code('PLAYBOOK_GRAPH_NOT_FOUND'));

  // A moved native worker scope is refused.
  h.states.set(WORKER_A, info(WORKER_A, PROJECT_B));
  await assert.rejects(h.uploadFile({ ...base, attempt_id: built.attemptID }, h.call(WORKER_A)),
    code('PLAYBOOK_GRAPH_FILE_SCOPE_UNVERIFIED'));
  h.states.set(WORKER_A, info(WORKER_A, PROJECT_A));

  // A fired worker is refused through the manager-owned ledger.
  h.db.prepare(`UPDATE workers SET status='fired' WHERE session_id=?`).run(WORKER_A);
  await assert.rejects(h.uploadFile({ ...base, attempt_id: built.attemptID }, h.call(WORKER_A)),
    /no longer an exact active worker/);
  h.db.prepare(`UPDATE workers SET status='active' WHERE session_id=?`).run(WORKER_A);

  // A stale or foreign attempt never matches the exact current attempt.
  await assert.rejects(h.uploadFile({ ...base, attempt_id: 'att_synthetic_wrong' }, h.call(WORKER_A)),
    /the supplied attempt is not the exact current attempt/);

  // A text-output step never accepts file bytes.
  await assert.rejects(h.uploadFile({ ...base, step_id: 'review', attempt_id: built.attemptID }, h.call(REVIEWER)),
    /not a file-output step/);

  // Strict input shapes: no path, name, actor or extra field is accepted.
  await assert.rejects(h.uploadFile({ ...base, attempt_id: built.attemptID, label: 'x' }, h.call(WORKER_A)),
    /unsupported property "label"/);
  await assert.rejects(h.uploadFile({ run_id: runID, step_id: 'build', attempt_id: built.attemptID }, h.call(WORKER_A)),
    /uploadFile.content_base64 is required/);
  await assert.rejects(h.uploadFile({ ...base, attempt_id: built.attemptID, content_base64: 'AA=A' }, h.call(WORKER_A)),
    /canonical padded standard base64/);
  await assert.rejects(h.uploadFile({ ...base, attempt_id: built.attemptID, content_base64: 'AA' }, h.call(WORKER_A)),
    /canonical padded standard base64/);
  await assert.rejects(h.uploadFile({
    ...base, attempt_id: built.attemptID, content_base64: Buffer.alloc(16 * 1024 + 1).toString('base64'),
  }, h.call(WORKER_A)), /at most 16384 bytes/);
  await assert.rejects(h.runs.uploadFile(new Proxy({ ...base, attempt_id: built.attemptID }, {}), h.call(WORKER_A)),
    /Proxy/);
  assert.equal(h.fileCount(), 0, 'no refused request stored any bytes');

  // A first valid put stores exactly one immutable row.
  const put = await h.uploadFile({ ...base, attempt_id: built.attemptID }, h.call(WORKER_A));
  assert.equal(h.fileCount(), 1);
  assert.equal(put.worker, WORKER_A);

  // An exact byte replay writes nothing and returns the same metadata.
  const replay = await h.uploadFile({ ...base, attempt_id: built.attemptID }, h.call(WORKER_A));
  assert.deepEqual(replay, put);
  assert.equal(h.fileCount(), 1, 'an identical byte replay writes nothing');

  // Differing bytes for the same attempt are a conflict that preserves the
  // original row unchanged.
  await assert.rejects(h.uploadFile({
    ...base, attempt_id: built.attemptID, content_base64: FILE_B64_2,
  }, h.call(WORKER_A)), code('PLAYBOOK_GRAPH_FILE_CONFLICT'));
  assert.equal(h.fileCount(), 1);
  const row = h.fileRow(built.attemptID);
  assert.equal(Buffer.from(row.content).toString('base64'), FILE_B64, 'the original snapshot is preserved');
  assert.equal(row.byte_length, FILE_BYTES.byteLength);
});

test('file upload does not disclose whether a foreign run or step exists', async t => {
  const h = await harness(t, { files: true });
  const {runID} = await h.prepareFile();
  const built = stepOf(await h.advance(runID), 'build').dispatch;
  const base = { run_id:runID, step_id:'build', attempt_id:built.attemptID, content_base64:FILE_B64 };
  async function refusal(input) {
    try { await h.uploadFile(input,strangerCall); } catch(error) { return [error.code,error.message]; }
    assert.fail('foreign caller was accepted');
  }
  const absent = await refusal({...base,run_id:'pbgraph_00000000-0000-4000-8000-000000000000'});
  assert.deepEqual(await refusal(base), absent);
  assert.deepEqual(await refusal({...base,step_id:'review'}), absent);
  assert.deepEqual(await refusal({...base,step_id:'ghost'}), absent);
  assert.equal(h.fileCount(),0);
});

test('a worker moving during the manager lookup cannot upload from stale native scope', async t => {
  const h = await harness(t, { files: true });
  const {runID} = await h.prepareFile();
  const built = stepOf(await h.advance(runID), 'build').dispatch;
  await h.tools.get('session_link_report').execute({attempt_id:built.attemptID,state:'picked_up'},h.call(WORKER_A));
  h.override.resolver = call => {
    if (call.sessionID === MANAGER) h.states.set(WORKER_A,info(WORKER_A,PROJECT_B));
    const state = h.states.get(call.sessionID);
    return state ? {manager:call.sessionID,projectID:state.projectID} : null;
  };
  await assert.rejects(h.uploadFile({run_id:runID,step_id:'build',attempt_id:built.attemptID,content_base64:FILE_B64},h.call(WORKER_A)),
    code('PLAYBOOK_GRAPH_FILE_SCOPE_UNVERIFIED'));
  assert.equal(h.fileCount(),0);
});

test('a worker retired during the upload window cannot store bytes', async t => {
  const h = await harness(t, { files: true });
  const { runID } = await h.prepareFile();
  const built = stepOf(await h.advance(runID), 'build').dispatch;
  await h.tools.get('session_link_report')
    .execute({ attempt_id: built.attemptID, state: 'picked_up' }, h.call(WORKER_A));
  let resolverCalls = 0;
  h.override.resolver = call2 => {
    resolverCalls += 1;
    if (resolverCalls === 2) {
      h.db.prepare(`UPDATE workers SET status='fired' WHERE session_id=?`).run(WORKER_A);
    }
    return { manager: call2.sessionID, projectID: 'project-a' };
  };
  await assert.rejects(h.uploadFile({
    run_id: runID, step_id: 'build', attempt_id: built.attemptID, content_base64: FILE_B64,
  }, h.call(WORKER_A)), /no longer an exact active worker/);
  h.override.resolver = null;
  assert.equal(h.fileCount(), 0, 'the retired worker stored no bytes');
});

test('readFile is manager-only for the exact current admitted file attempt', async t => {
  const h = await harness(t, { files: true });
  const { runID } = await h.prepareFile();
  const built = stepOf(await h.advance(runID), 'build').dispatch;
  await h.report(built.attemptID, TEXT_F, WORKER_A);
  await h.uploadFile({ run_id: runID, step_id: 'build', attempt_id: built.attemptID, content_base64: FILE_B64 }, h.call(WORKER_A));

  const entry = await h.readFile({ run_id: runID, step_id: 'build', attempt_id: built.attemptID });
  assert.deepEqual(Object.keys(entry).sort(),
    ['assignmentID', 'attemptID', 'bytes', 'contentBase64', 'generation', 'label', 'runID', 'sha256', 'stepID', 'worker']);
  assert.equal(entry.contentBase64, FILE_B64);
  assert.equal(entry.sha256, sha256Bytes(FILE_BYTES));
  assert.equal(entry.bytes, FILE_BYTES.byteLength);
  assert.equal(entry.label, 'artifact');
  assert.equal(entry.worker, WORKER_A);
  assert.equal(entry.generation, 1);
  assert.equal(h.fileCount(), 1, 'read is read-only');

  // Only the run manager reads; the worker itself and strangers do not.
  await assert.rejects(h.readFile({ run_id: runID, step_id: 'build', attempt_id: built.attemptID }, h.call(WORKER_A)),
    code('PLAYBOOK_GRAPH_NOT_FOUND'));
  await assert.rejects(h.readFile({ run_id: runID, step_id: 'build', attempt_id: built.attemptID }, strangerCall),
    code('PLAYBOOK_GRAPH_NOT_FOUND'));

  // A moved manager scope is refused.
  h.override.resolver = () => ({ manager: MANAGER, projectID: 'project-b' });
  await assert.rejects(h.readFile({ run_id: runID, step_id: 'build', attempt_id: built.attemptID }),
    code('PLAYBOOK_GRAPH_SCOPE_UNVERIFIED'));
  h.override.resolver = null;

  // No default selector, no arbitrary locator and no cross-run read.
  await assert.rejects(h.readFile({ run_id: runID, step_id: 'build', attempt_id: 'att_synthetic_wrong' }),
    code('PLAYBOOK_GRAPH_FILE_REFUSED'));
  await assert.rejects(h.readFile({ run_id: runID, step_id: 'review', attempt_id: built.attemptID }),
    /not a file-output step/);
  await assert.rejects(h.readFile({ run_id: runID, step_id: 'ghost', attempt_id: built.attemptID }),
    /not a step of this playbook graph run/);
  await assert.rejects(h.readFile({
    run_id: 'pbgraph_00000000-0000-4000-8000-000000000000', step_id: 'build', attempt_id: built.attemptID,
  }), code('PLAYBOOK_GRAPH_NOT_FOUND'));

  // An absent snapshot for the exact current admitted attempt is a distinct
  // not-found that exposes nothing.
  const second = await h.prepareFile({ idempotency_key: 'f2' });
  const build2 = stepOf(await h.advance(second.runID), 'build').dispatch;
  await h.report(build2.attemptID, TEXT_F, WORKER_A);
  await assert.rejects(h.readFile({ run_id: second.runID, step_id: 'build', attempt_id: build2.attemptID }),
    code('PLAYBOOK_GRAPH_FILE_NOT_FOUND'));
  assert.equal(h.fileCount(), 1);
});

test('a replaced file step uploads and reads only through its replacement generation', async t => {
  const h = await harness(t, { files: true });
  const { runID } = await h.prepareFile();
  const built = stepOf(await h.advance(runID), 'build').dispatch;
  await h.report(built.attemptID, TEXT_F, WORKER_A);
  await h.uploadFile({ run_id: runID, step_id: 'build', attempt_id: built.attemptID, content_base64: FILE_B64 }, h.call(WORKER_A));
  await h.changesRequested(built.assignmentID, built.attemptID, 'Synthetic changes requested.');
  await h.close(built.assignmentID, built.attemptID, 'Synthetic close before replacement.');
  await h.replace({ run_id: runID, step_id: 'build', attempt_id: built.attemptID, worker: REPLACER, reason: 'synthetic file replacement' });

  // The original worker can no longer upload against the closed generation.
  await assert.rejects(h.uploadFile({
    run_id: runID, step_id: 'build', attempt_id: built.attemptID, content_base64: FILE_B64,
  }, h.call(WORKER_A)), code('PLAYBOOK_GRAPH_NOT_FOUND'));
  assert.equal(h.fileCount(), 1);

  const next = await h.advance(runID);
  assert.equal(next.advanced, 'build');
  const gen2 = stepOf(next, 'build').dispatch;
  assert.notEqual(gen2.attemptID, built.attemptID);
  assert.ok(h.claimFor(runID, 'build#g2').body.includes('output: file'));

  await h.report(gen2.attemptID, TEXT_F2, REPLACER);
  await h.uploadFile({
    run_id: runID, step_id: 'build', attempt_id: gen2.attemptID, content_base64: FILE_B64_2,
  }, h.call(REPLACER));
  assert.equal(h.fileCount(), 2);

  // The manager reads the exact replacement-generation snapshot. The closed
  // original attempt is no longer the step's current generation, so it has
  // no read locator at all; its immutable row stays durable history.
  const entry = await h.readFile({ run_id: runID, step_id: 'build', attempt_id: gen2.attemptID });
  assert.equal(entry.contentBase64, FILE_B64_2);
  assert.equal(entry.generation, 2);
  assert.equal(entry.worker, REPLACER);
  await assert.rejects(h.readFile({ run_id: runID, step_id: 'build', attempt_id: built.attemptID }),
    code('PLAYBOOK_GRAPH_FILE_REFUSED'));
  const originalRow = h.fileRow(built.attemptID);
  assert.equal(Buffer.from(originalRow.content).toString('base64'), FILE_B64,
    'the closed original snapshot is preserved as immutable history');
  assert.equal(originalRow.generation, 1);

  // Downstream receives only the replacement generation's snapshot.
  const reviewed = await h.advance(runID);
  assert.equal(reviewed.advanced, 'review');
  const reviewClaim = h.claimFor(runID, 'review');
  assert.ok(reviewClaim.body.includes(FILE_B64_2), 'the review depends on the replacement generation snapshot');
  assert.ok(!reviewClaim.body.includes(FILE_B64), 'the closed original snapshot never qualifies as a proof');
  assert.ok(reviewClaim.body.includes(sha256Bytes(FILE_BYTES_2)));
  assert.ok(!reviewClaim.body.includes(sha256Bytes(FILE_BYTES)));
});

test('an overflowing file dependency composition is refused explicitly and never truncated', async t => {
  const h = await harness(t, { files: true });
  const wideWorkflow = {
    label: 'Wide file graph', acceptance: 'human',
    steps: [
      { id: 'file-a', role: 'author-a', kind: 'work', instructions: 'Produce file a.', dependsOn: [], output: { kind: 'file', label: 'artifact a' } },
      { id: 'file-b', role: 'author-b', kind: 'work', instructions: 'Produce file b.', dependsOn: [], output: { kind: 'file', label: 'artifact b' } },
      { id: 'review', role: 'reviewer', kind: 'review', instructions: INSTR_R, dependsOn: ['file-a', 'file-b'], output: { kind: 'text', label: 'review' } },
    ],
  };
  await h.library.save({ kind: 'workflow', id: 'widefile', expectedRevision: 0, definition: wideWorkflow }, managerCall);
  const { runID } = await h.prepareFile({
    workflow: { id: 'widefile', revision: 1 },
    workers: [
      { role: 'author-a', worker: WORKER_A },
      { role: 'author-b', worker: WORKER_B },
      { role: 'reviewer', worker: REVIEWER },
    ],
  });
  const a = stepOf(await h.advance(runID), 'file-a').dispatch;
  const b = stepOf(await h.advance(runID), 'file-b').dispatch;
  const bigA = Buffer.alloc(15 * 1024, 0x61);
  const bigB = Buffer.alloc(15 * 1024, 0x62);
  await h.report(a.attemptID, 'wide report a', WORKER_A);
  await h.report(b.attemptID, 'wide report b', WORKER_B);
  await h.uploadFile({ run_id: runID, step_id: 'file-a', attempt_id: a.attemptID, content_base64: bigA.toString('base64') }, h.call(WORKER_A));
  await h.uploadFile({ run_id: runID, step_id: 'file-b', attempt_id: b.attemptID, content_base64: bigB.toString('base64') }, h.call(WORKER_B));

  await assert.rejects(h.advance(runID), code('PLAYBOOK_FILE_FRAME_TOO_LARGE'));
  assert.equal(h.claimFor(runID, 'review'), null, 'no claim was persisted for the overflowing step');
  assert.equal(h.counts().assignments, 2, 'nothing was dispatched');
  assert.equal(h.fileCount(), 2);
  const rows = h.db.prepare('SELECT byte_length FROM crew_playbook_files ORDER BY step_id').all();
  assert.deepEqual(rows.map(row => row.byte_length), [15 * 1024, 15 * 1024], 'no source snapshot was truncated');
});

test('a corrupted file framing seam never dispatches', async t => {
  const h = await harness(t, { files: true });
  const { runID } = await h.prepareFile();
  const built = stepOf(await h.advance(runID), 'build').dispatch;
  await h.report(built.attemptID, TEXT_F, WORKER_A);
  await h.uploadFile({ run_id: runID, step_id: 'build', attempt_id: built.attemptID, content_base64: FILE_B64 }, h.call(WORKER_A));

  // A second real store instance reads the same immutable catalog; only the
  // framing seam is corrupted, so the refusal is provably the controller's.
  const controller = createPlaybookGraphRuns({
    db: h.db, library: h.library, resolveScope: async call => {
      const scoped = h.states.get(call.sessionID);
      return scoped ? { manager: call.sessionID, projectID: scoped.projectID } : null;
    }, assignmentAdapter: h.adapter, flowProofs: h.flowProofs, runMode: h.runMode,
    fileStore: createPlaybookFileStore({ db: h.db }),
    fileProofs: Object.freeze({ frameFileProofs: () => ({ corrupt: true }) }),
  });
  await assert.rejects(controller.advance({ run_id: runID }, managerCall), code('PLAYBOOK_GRAPH_PROOF_INVALID'));
  assert.equal(h.claimFor(runID, 'review'), null, 'a corrupted file frame never dispatches');
  assert.equal(h.counts().assignments, 1);
});

// --- Checkpoint 8b: read-only decision handoff -----------------------------

const TEXT_P = 'SYNTHETIC published output.';

test('decisionCandidate exposes a metadata-only candidate only once every effective output is current', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();

  // A run with no dispatched step at all is not ready.
  let view = await h.decision(prepared.runID);
  assert.equal(view.state, 'not_ready', 'no durable claim exists yet');

  const a = stepOf(await h.advance(prepared.runID), 'draft-a').dispatch;
  const b = stepOf(await h.advance(prepared.runID), 'draft-b').dispatch;

  view = await h.decision(prepared.runID);
  assert.deepEqual(Object.keys(view).sort(), ['runID', 'state']);
  assert.equal(view.runID, prepared.runID);
  assert.equal(view.state, 'not_ready', 'no applied report exists yet');
  assert.equal(view.candidate, undefined);

  await h.report(a.attemptID, TEXT_A, WORKER_A);
  view = await h.decision(prepared.runID);
  assert.equal(view.state, 'not_ready', 'one of two dependencies is still unreported');

  await h.report(b.attemptID, TEXT_B, WORKER_B);
  const review = stepOf(await h.advance(prepared.runID), 'review').dispatch;
  view = await h.decision(prepared.runID);
  assert.equal(view.state, 'not_ready', 'an unreported review step blocks readiness');
  await h.report(review.attemptID, TEXT_R, REVIEWER);
  const publish = stepOf(await h.advance(prepared.runID), 'publish').dispatch;
  await h.report(publish.attemptID, TEXT_P, WORKER_A);

  const before = h.counts();
  const claims = h.claimsFor(prepared.runID);
  const submits = h.submitCalls();
  view = await h.decision(prepared.runID);
  assert.equal(view.state, 'ready_for_decision');
  assert.ok(Object.isFrozen(view) && Object.isFrozen(view.candidate) && Object.isFrozen(view.candidate.outputs));

  const candidate = view.candidate;
  assert.deepEqual(Object.keys(candidate).sort(), ['manager', 'outputs', 'projectID', 'runID', 'team', 'workflow']);
  assert.equal(candidate.runID, prepared.runID);
  assert.equal(candidate.manager, MANAGER);
  assert.equal(candidate.projectID, 'project-a');
  const workflowHead = await h.library.read({ kind: 'workflow', id: 'graph' }, managerCall);
  const teamHead = await h.library.read({ kind: 'team', id: 'crew' }, managerCall);
  assert.deepEqual(candidate.team, { id: 'crew', revision: 1, digest: teamHead.digest });
  assert.deepEqual(candidate.workflow, { id: 'graph', revision: 1, digest: workflowHead.digest });

  assert.deepEqual(candidate.outputs.map(output => output.stepID), ['draft-a', 'draft-b', 'review', 'publish'],
    'canonical existing topological output order');
  const expected = [
    { stepID: 'draft-a', worker: WORKER_A, dispatch: a, text: TEXT_A },
    { stepID: 'draft-b', worker: WORKER_B, dispatch: b, text: TEXT_B },
    { stepID: 'review', worker: REVIEWER, dispatch: review, text: TEXT_R },
    { stepID: 'publish', worker: WORKER_A, dispatch: publish, text: TEXT_P },
  ];
  for (const [index, output] of candidate.outputs.entries()) {
    assert.deepEqual(Object.keys(output).sort(),
      ['assignmentID', 'attemptID', 'fileSha256', 'generation', 'reportID', 'reportSha256', 'stepID', 'worker'],
      `output ${expected[index].stepID} is metadata only`);
    assert.equal(output.stepID, expected[index].stepID);
    assert.equal(output.generation, 1);
    assert.equal(output.fileSha256, null, 'a text step carries a null file digest');
    assert.equal(output.worker, expected[index].worker);
    assert.equal(output.assignmentID, expected[index].dispatch.assignmentID);
    assert.equal(output.attemptID, expected[index].dispatch.attemptID);
    assert.equal(output.reportID, h.db.prepare(
      `SELECT id FROM assignment_reports WHERE attempt_id=? AND state='submitted' AND applied=1 ORDER BY rowid DESC LIMIT 1`
    ).get(expected[index].dispatch.attemptID).id, 'the exact applied report ID');
    assert.equal(output.reportSha256, sha256Text(expected[index].text));
  }

  // The read-only handoff writes nothing at all.
  assert.deepEqual(h.counts(), before);
  assert.deepEqual(h.claimsFor(prepared.runID), claims, 'no claim row or receipt was rewritten');
  assert.equal(h.submitCalls(), submits);

  // It does not change the existing read/advance behavior or packet bytes.
  const seen = await h.read(prepared.runID);
  assert.equal(seen.advanced, null);
  const done = await h.advance(prepared.runID);
  assert.equal(done.advanced, null, 'no eligible step remains');
  assert.equal(h.counts().assignments, 4);

  // The read-only projection is not gated by the run mode: a paused run still
  // reports readiness, dispatching nothing (manual runs stay keyless).
  h.runMode.set('paused');
  const pausedView = await h.decision(prepared.runID);
  assert.equal(pausedView.state, 'ready_for_decision');
  h.runMode.set('active');
  assert.deepEqual(h.counts(), before);
});

test('decisionCandidate fails closed on unadmitted, stale, foreign, moved and malformed requests without any write', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  const a = stepOf(await h.advance(prepared.runID), 'draft-a').dispatch;
  const b = stepOf(await h.advance(prepared.runID), 'draft-b').dispatch;
  await h.report(a.attemptID, TEXT_A, WORKER_A);
  await h.report(b.attemptID, TEXT_B, WORKER_B);
  const review = stepOf(await h.advance(prepared.runID), 'review').dispatch;
  await h.report(review.attemptID, TEXT_R, REVIEWER);
  const publish = stepOf(await h.advance(prepared.runID), 'publish').dispatch;
  await h.report(publish.attemptID, TEXT_P, WORKER_A);
  assert.equal((await h.decision(prepared.runID)).state, 'ready_for_decision');

  // An unconfirmed admission anywhere in the graph blocks readiness.
  h.db.prepare(`UPDATE assignment_outbox SET status='pending', superseded_at=NULL WHERE attempt_id=?`).run(b.attemptID);
  assert.equal((await h.decision(prepared.runID)).state, 'not_ready');
  h.db.prepare(`UPDATE assignment_outbox SET status='admitted' WHERE attempt_id=?`).run(b.attemptID);

  // A stale attempt (no longer the assignment's current attempt) blocks.
  h.db.prepare(`UPDATE assignments SET current_attempt_id=? WHERE id=?`).run('att_synthetic_not_current', a.assignmentID);
  assert.equal((await h.decision(prepared.runID)).state, 'not_ready');
  h.db.prepare(`UPDATE assignments SET current_attempt_id=? WHERE id=?`).run(a.attemptID, a.assignmentID);
  assert.equal((await h.decision(prepared.runID)).state, 'ready_for_decision');

  // A locally recorded receipt that contradicts the exact run-key lookup is
  // not an output that can be handed to a decision maker.
  const updateReceipt = h.db.prepare(`UPDATE ${DISPATCH_TABLE} SET assignment_id=?, attempt_id=?, state=? WHERE run_id=? AND step_id='draft-a'`);
  updateReceipt.run(b.assignmentID, b.attemptID, 'receipt', prepared.runID);
  assert.equal((await h.decision(prepared.runID)).state, 'not_ready');
  updateReceipt.run(null, a.attemptID, 'receipt', prepared.runID);
  assert.equal((await h.decision(prepared.runID)).state, 'not_ready');
  updateReceipt.run(null, null, 'receipt', prepared.runID);
  assert.equal((await h.decision(prepared.runID)).state, 'not_ready');
  updateReceipt.run(null, null, 'claimed', prepared.runID);
  assert.equal((await h.decision(prepared.runID)).state, 'ready_for_decision', 'an exact committed lookup can recover a not-yet-copied receipt');
  updateReceipt.run(a.assignmentID, a.attemptID, 'receipt', prepared.runID);

  const before = h.counts();
  const claims = h.claimsFor(prepared.runID);

  // Locality: foreign managers, moved scopes and unknown or malformed IDs.
  await assert.rejects(h.decision(prepared.runID, strangerCall), code('PLAYBOOK_GRAPH_NOT_FOUND'));
  await assert.rejects(h.decision('pbgraph_00000000-0000-4000-8000-000000000000'), code('PLAYBOOK_GRAPH_NOT_FOUND'));
  await assert.rejects(h.decision('not-a-run-id'), /exact playbook graph run ID/);
  h.override.resolver = () => ({ manager: MANAGER, projectID: 'project-b' });
  await assert.rejects(h.decision(prepared.runID), code('PLAYBOOK_GRAPH_SCOPE_UNVERIFIED'));
  h.override.resolver = () => null;
  await assert.rejects(h.decision(prepared.runID), code('PLAYBOOK_GRAPH_SCOPE_UNVERIFIED'));
  h.override.resolver = () => new Proxy({ manager: MANAGER, projectID: 'project-a' }, {});
  await assert.rejects(h.decision(prepared.runID), code('PLAYBOOK_GRAPH_SCOPE_UNVERIFIED'));
  h.override.resolver = null;

  // Strict input shapes: the controller itself refuses an unstripped action
  // or actor field, Proxy input and a malformed host call.
  await assert.rejects(h.runs.decisionCandidate(new Proxy({ run_id: prepared.runID }, {}), managerCall), /Proxy/);
  await assert.rejects(h.runs.decisionCandidate({ run_id: prepared.runID, action: 'decision' }, managerCall),
    /unsupported property "action"/);
  await assert.rejects(h.runs.decisionCandidate({ run_id: prepared.runID, manager: MANAGER }, managerCall),
    /unsupported property "manager"/);
  await assert.rejects(h.decision(prepared.runID, { sessionID: 'not-a-ses-id' }), /exact manager session ID/);
  await assert.rejects(h.runs.decisionCandidate(null, managerCall), /run action must be a plain object/);
  await assert.rejects(h.runs.decisionCandidate({ run_id: prepared.runID }, null), /trusted host call is missing/);
  assert.deepEqual(h.counts(), before, 'no refused request wrote anything');
  assert.deepEqual(h.claimsFor(prepared.runID), claims);

  // A late changes request on an ancestor invalidates its own output and the
  // downstream ancestry: the run is no longer ready, without any write here.
  await h.changesRequested(a.assignmentID, a.attemptID, 'Synthetic source correction.');
  assert.equal((await h.decision(prepared.runID)).state, 'not_ready');

  // Stored drift refuses outright and never claims readiness.
  h.db.exec(`DROP TRIGGER main.crew_playbook_graph_runs_immutable_update`);
  h.db.exec(`DROP TRIGGER main.crew_playbook_graph_runs_immutable_delete`);
  const row = h.runRow(prepared.runID);
  const plan = JSON.parse(row.plan_json);
  plan.steps[0].instructions = 'TAMPERED INSTRUCTIONS';
  h.db.prepare(`UPDATE ${RUNS_TABLE} SET plan_json=? WHERE id=?`).run(JSON.stringify(plan), prepared.runID);
  h.db.exec(`CREATE TRIGGER main.crew_playbook_graph_runs_immutable_update
    BEFORE UPDATE ON main.crew_playbook_graph_runs
    BEGIN
      SELECT RAISE(ABORT, 'crew playbook graph runs are immutable');
    END`);
  h.db.exec(`CREATE TRIGGER main.crew_playbook_graph_runs_immutable_delete
    BEFORE DELETE ON main.crew_playbook_graph_runs
    BEGIN
      SELECT RAISE(ABORT, 'crew playbook graph runs are immutable');
    END`);
  await assert.rejects(h.decision(prepared.runID), code('PLAYBOOK_GRAPH_STORED_DRIFT'));
});

test('decision handoff cannot end a transaction owned by its caller', async t => {
  const h = await harness(t);
  const {runID} = await h.prepare();
  h.db.exec('CREATE TEMP TABLE decision_sentinel (value TEXT)');
  h.db.exec('BEGIN IMMEDIATE');
  try {
    h.db.prepare('INSERT INTO decision_sentinel VALUES (?)').run('outer transaction only');
    await assert.rejects(h.decision(runID), code('PLAYBOOK_GRAPH_TRANSACTION_OPEN'));
    assert.equal(h.db.isTransaction,true);
    assert.equal(h.db.prepare('SELECT value FROM decision_sentinel').get().value,'outer transaction only');
  } finally { h.db.exec('ROLLBACK'); }
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM decision_sentinel').get().n,0);
});

test('a replaced step qualifies only through its replacement generation, never a late original report', async t => {
  const h = await harness(t);
  const prepared = await h.prepare();
  const a = stepOf(await h.advance(prepared.runID), 'draft-a').dispatch;
  await h.report(a.attemptID, TEXT_A, WORKER_A);
  await h.changesRequested(a.assignmentID, a.attemptID, 'Synthetic changes requested.');
  await h.close(a.assignmentID, a.attemptID, 'Synthetic close before replacement.');
  await h.replace({
    run_id: prepared.runID, step_id: 'draft-a', attempt_id: a.attemptID,
    worker: REPLACER, reason: 'decision handoff case',
  });

  // The closed original generation never qualifies, even after a late report.
  await h.report(a.attemptID, 'LATE ORIGINAL REPORT', WORKER_A);
  assert.equal((await h.decision(prepared.runID)).state, 'not_ready');

  const next = await h.advance(prepared.runID);
  assert.equal(next.advanced, 'draft-a');
  const gen2 = stepOf(next, 'draft-a').dispatch;
  await h.report(gen2.attemptID, TEXT_A2, REPLACER);
  const b = stepOf(await h.advance(prepared.runID), 'draft-b').dispatch;
  await h.report(b.attemptID, TEXT_B, WORKER_B);
  const review = stepOf(await h.advance(prepared.runID), 'review').dispatch;
  await h.report(review.attemptID, TEXT_R, REVIEWER);
  const publish = stepOf(await h.advance(prepared.runID), 'publish').dispatch;
  await h.report(publish.attemptID, TEXT_P, WORKER_A);

  const view = await h.decision(prepared.runID);
  assert.equal(view.state, 'ready_for_decision');
  const outputs = view.candidate.outputs;
  assert.deepEqual(outputs.map(output => output.stepID), ['draft-a', 'draft-b', 'review', 'publish']);
  const replacement = outputs[0];
  assert.equal(replacement.generation, 2, 'the effective generation is the replacement');
  assert.equal(replacement.worker, REPLACER);
  assert.equal(replacement.attemptID, gen2.attemptID);
  assert.equal(replacement.reportSha256, sha256Text(TEXT_A2));
  for (const other of outputs.slice(1)) {
    assert.equal(other.generation, 1);
  }
  assert.equal(outputs.find(output => output.stepID === 'draft-b').worker, WORKER_B);
});

test('a file-output step contributes its exact file digest and a missing snapshot blocks readiness', async t => {
  const h = await harness(t, { files: true });
  const { runID } = await h.prepareFile();
  const built = stepOf(await h.advance(runID), 'build').dispatch;
  await h.report(built.attemptID, TEXT_F, WORKER_A);

  // The tracked report alone does not qualify a file-output step.
  assert.equal((await h.decision(runID)).state, 'not_ready');

  await h.uploadFile({
    run_id: runID, step_id: 'build', attempt_id: built.attemptID, content_base64: FILE_B64,
  }, h.call(WORKER_A));
  const review = stepOf(await h.advance(runID), 'review').dispatch;
  await h.report(review.attemptID, TEXT_R, REVIEWER);
  const publish = stepOf(await h.advance(runID), 'publish').dispatch;
  await h.report(publish.attemptID, TEXT_P, WORKER_A);

  const view = await h.decision(runID);
  assert.equal(view.state, 'ready_for_decision');
  const outputs = view.candidate.outputs;
  assert.deepEqual(outputs.map(output => output.stepID), ['build', 'review', 'publish']);
  assert.equal(outputs[0].fileSha256, sha256Bytes(FILE_BYTES), 'the exact immutable snapshot digest');
  assert.equal(outputs[1].fileSha256, null);
  assert.equal(outputs[2].fileSha256, null);
  assert.equal(outputs[0].reportSha256, sha256Text(TEXT_F));
  assert.equal(h.fileCount(), 1, 'the read-only handoff changed no file row');
});

test('a concurrent writer on another connection cannot produce a mixed readiness view', async t => {
  const h = await harness(t);
  const { runID } = await h.prepare();
  const a = stepOf(await h.advance(runID), 'draft-a').dispatch;
  const b = stepOf(await h.advance(runID), 'draft-b').dispatch;
  await h.report(a.attemptID, TEXT_A, WORKER_A);
  await h.report(b.attemptID, TEXT_B, WORKER_B);
  const review = stepOf(await h.advance(runID), 'review').dispatch;
  await h.report(review.attemptID, TEXT_R, REVIEWER);
  const publish = stepOf(await h.advance(runID), 'publish').dispatch;
  await h.report(publish.attemptID, TEXT_P, WORKER_A);

  const concurrent = new DatabaseSync(join(h.root, 'mailbox.db'));
  try {
    // The invalidation of draft-b's confirmed admission lands mid-evaluation,
    // after the owned DEFERRED snapshot has opened, and commits on another
    // connection. The in-flight evaluation still reads one consistent
    // pre-write view instead of a mixed one.
    h.hooks.capture = input => {
      h.hooks.capture = null;
      const changed = concurrent.prepare(
        `UPDATE assignment_outbox SET status='pending', superseded_at=NULL WHERE attempt_id=?`
      ).run(b.attemptID).changes;
      assert.ok(changed >= 1, 'the concurrent invalidation committed');
      return fixtureCaptureDependencyProof(input);
    };
    const snapshot = await h.decision(runID);
    assert.equal(snapshot.state, 'ready_for_decision',
      'the whole evaluation reads one consistent pre-write snapshot');

    // The committed invalidation is visible to the next fresh evaluation.
    const after = await h.decision(runID);
    assert.equal(after.state, 'not_ready');
  } finally { concurrent.close(); }
});

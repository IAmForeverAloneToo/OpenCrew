// Independent black-box adoption tests for the Session Crew 0.4 mailbox
// migration primitive: scripts/session-crew-mailbox-adoption.mjs.
//
// Every fixture is synthetic: a unique directory under Temp/opencode, a
// real 0.3.1 release package rebuilt from the frozen source commit, and
// only that package's own tools populate the legacy mailbox. No live
// mailbox, plugin installation, config, credential or user data source is
// read or changed, no host or native session is launched, and the fixture
// never sleeps to order its own steps.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { adoptMailboxV1 } from '../../scripts/session-crew-mailbox-adoption.mjs';
import { makeCrewRuns } from '../../src/messaging/crew-runs.js';
import { makeRunMode } from '../../src/messaging/run-mode.js';
import { buildV031ReleaseFixture } from './fixtures/crew-v031-package.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ADOPT_PATH = join(REPO_ROOT, 'scripts', 'session-crew-mailbox-adoption.mjs');
const TEMP_BASE = join(process.env.LOCALAPPDATA ?? process.env.TEMP, 'Temp', 'opencode');

// The exact v1 mailbox contract: these 16 named tables must already exist
// under the same transaction for the adoption to accept the database.
const V1_TABLES = [
  'mail', 'conversations', 'turns', 'workers', 'crew_ask_replies', 'waits',
  'assignments', 'assignment_attempts', 'assignment_reports', 'assignment_reviews',
  'assignment_closures', 'assignment_outbox', 'request_dispatches', 'request_items',
  'request_parts', 'sqlite_sequence',
];
const RUN_TABLES = ['crew_runs', 'crew_run_steps', 'crew_run_claims'];
const MANAGER = 'ses_adoption_manager';
const WORKER1 = 'ses_adoption_worker_1';
const WORKER2 = 'ses_adoption_worker_2';
const WORKER3 = 'ses_adoption_worker_3';

function tempRoot(label) {
  mkdirSync(TEMP_BASE, { recursive: true });
  return mkdtempSync(join(TEMP_BASE, `crew-adopt-${label}-`));
}

// node:sqlite returns null-prototype row objects; normalize snapshots so
// they compare cleanly with literals and with child-process JSON.
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function integrityOf(db) {
  return db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check);
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function v1Rows(db, tables = V1_TABLES) {
  const rows = {};
  for (const table of tables) rows[table] = plain(db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  return rows;
}

function v1Objects(db) {
  const marks = V1_TABLES.map(() => '?').join(',');
  return plain(db.prepare(
    `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE tbl_name IN (${marks}) ORDER BY type, name`
  ).all(...V1_TABLES));
}

function allObjects(db) {
  return plain(db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all());
}

function objectKey(object) {
  return `${object.type}:${object.name}`;
}

// ---------------------------------------------------------------- fixture

let fixtureRoot = null;
let fixturePromise = null;

// Build one genuinely populated 0.3.1 v1 mailbox: the exact release package
// (verified manifest) drives its own tools to create delivered and pending
// mail, conversations with clarification and final turns, a correlated ask
// reply, a full assignment lifecycle with reports, review and closure, and a
// two-part dispatched request. Only the worker rows, one wait, and the
// unrelated marker objects are seeded directly because the release has no
// tool path for them without a native host session.
async function buildLegacyMailbox() {
  const root = tempRoot('fixture');
  fixtureRoot = root;
  const pkg = await buildV031ReleaseFixture(root, join(root, 'release-v031'));
  const dataDir = join(root, 'mailbox');
  const dbPath = join(dataDir, 'mailbox.db');
  const tools = new Map();
  const script = {
    converse: [
      { action: 'reply', text: 'Synthetic worker clarification question.' },
      { action: 'final', text: 'Synthetic worker final answer.' },
    ],
    ask: 'Synthetic correlated ask answer.',
  };
  const info = (id, title) => ({
    id, title, agent: 'build', projectID: 'synthetic-adoption',
    directory: root, location: { directory: root }, time: { created: 1, updated: 2, idle: 2 },
  });
  const sessions = new Map([
    [MANAGER, info(MANAGER, 'adoption fixture manager')],
    [WORKER1, info(WORKER1, 'adoption fixture healthy worker')],
    [WORKER2, info(WORKER2, 'adoption fixture flaky worker')],
  ]);
  let seq = 0;
  const call = (name, input, sessionID = MANAGER) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`the 0.3.1 fixture package did not register ${name}`);
    return tool.execute(input, { sessionID, agent: 'build', id: `fixture_call_${++seq}`, messageID: `fixture_msg_${seq}` });
  };
  const context = {
    location: { directory: root },
    session: {
      hook() {},
      async get({ sessionID }) { return sessions.get(sessionID) ?? null; },
      // The synthetic host acts exactly as the plugin expects: every delivery
      // to the flaky worker fails, and the healthy worker answers asks and
      // conversation turns through the recorded tool paths while the sender
      // is still blocked. No fixture step sleeps to order these responses.
      async synthetic(delivery) {
        if (delivery?.sessionID === WORKER2) throw new Error('synthetic admission failed for the flaky fixture worker');
        const kind = delivery?.metadata?.kind;
        if (kind === 'converse' && delivery.sessionID === WORKER1) {
          const step = script.converse.shift();
          if (!step) return;
          const convId = /conversation_id": "([^"]+)"/.exec(String(delivery.text))?.[1];
          if (!convId) throw new Error('fixture envelope lost its conversation id');
          await call(step.action === 'reply' ? 'session_link_reply' : 'session_link_final',
            { conversation_id: convId, text: step.text }, WORKER1);
        } else if (kind === 'ask' && delivery.sessionID === WORKER1) {
          await call('session_link_send',
            { to: delivery.metadata.fromSession, text: script.ask, reply_to: delivery.metadata.mailId }, WORKER1);
        }
      },
    },
    tool: { transform(edit) { edit({ add(tool) { tools.set(tool.name, tool); } }); } },
  };

  const priorEnv = process.env.SESSION_LINK_DATA_DIR;
  let plugin;
  try {
    process.env.SESSION_LINK_DATA_DIR = dataDir;
    plugin = await import(pathToFileURL(join(pkg.directory, 'index.js')).href + '?crew-adoption-v031');
  } finally {
    if (priorEnv === undefined) delete process.env.SESSION_LINK_DATA_DIR;
    else process.env.SESSION_LINK_DATA_DIR = priorEnv;
  }
  const dispose = await plugin.setup(context);
  const db = new DatabaseSync(dbPath);
  try {
    const now = Date.now();
    const seedWorker = db.prepare(
      `INSERT INTO workers (session_id, name, title, role, manager, hired_at, status, last_task_at, fired_at)
       VALUES (?,?,?,?,?,?,?,?,?)`
    );
    seedWorker.run(WORKER1, 'adopt-healthy', 'healthy fixture worker', 'synthetic role', MANAGER, now - 5000, 'active', null, null);
    seedWorker.run(WORKER2, 'adopt-flaky', 'flaky fixture worker', 'synthetic role', MANAGER, now - 4000, 'active', null, null);
    seedWorker.run(WORKER3, 'adopt-retired', 'retired fixture worker', 'synthetic role', MANAGER, now - 3000, 'fired', null, now - 2000);

    await call('session_link_assign', { worker: WORKER1, text: 'Synthetic adoption task for the healthy worker.', idempotency_key: 'fixture-assign-healthy' });
    await call('session_link_assign', { worker: WORKER2, text: 'Synthetic adoption task for the flaky worker.', idempotency_key: 'fixture-assign-flaky' });
    const healthy = db.prepare('SELECT * FROM assignments WHERE worker_session=?').get(WORKER1);
    assert.ok(healthy, 'the healthy assignment must exist');
    await call('session_link_report', { attempt_id: healthy.current_attempt_id, state: 'picked_up' }, WORKER1);
    await call('session_link_report', { attempt_id: healthy.current_attempt_id, state: 'submitted', text: 'Synthetic submitted report body.' }, WORKER1);
    await call('session_link_assignment', { assignment_id: healthy.id, action: 'review', attempt_id: healthy.current_attempt_id, decision: 'changes_requested', text: 'Synthetic review note.' });
    await call('session_link_assignment', { assignment_id: healthy.id, action: 'close', attempt_id: healthy.current_attempt_id, text: 'Synthetic close note.' });

    await call('session_link_dispatch', { to: [WORKER1, WORKER2], text: 'Synthetic dispatch request body.', idempotency_key: 'fixture-dispatch' });
    const request = db.prepare('SELECT request_id FROM request_items WHERE to_session=?').get(WORKER1);
    assert.ok(request, 'the dispatch must have created a request for the healthy worker');
    await call('session_link_answer', { request_id: request.request_id, text: 'Synthetic answer part one.', part: 1, total: 2 }, WORKER1);
    await call('session_link_answer', { request_id: request.request_id, text: 'Synthetic answer part two.', part: 2, total: 2 }, WORKER1);
    const dispatchID = db.prepare('SELECT dispatch_id FROM request_dispatches').get().dispatch_id;
    await call('session_link_collect', { dispatch_id: dispatchID });

    const asked = await call('session_link_ask', { to: WORKER1, text: 'Synthetic correlated question?' });
    assert.match(asked.content, /Reply from session/, `the correlated ask answer must be recorded: ${asked.content}`);

    const clarified = await call('session_link_converse', { to: WORKER1, text: 'Synthetic conversation opening turn.' });
    assert.match(clarified.content, /Clarification question from session/, `the clarification turn must be recorded: ${clarified.content}`);
    const conv = db.prepare('SELECT * FROM conversations WHERE to_session=?').get(WORKER1);
    assert.ok(conv, 'the conversation with the healthy worker must exist');
    const answered = await call('session_link_converse', { to: WORKER1, conversation_id: conv.id, text: 'Synthetic manager clarification answer.' });
    assert.match(answered.content, /Final answer from session/, `the final turn must be recorded: ${answered.content}`);
    const stuck = await call('session_link_converse', { to: WORKER2, text: 'Synthetic undeliverable conversation turn.' });
    assert.match(stuck.content, /could not be delivered/, `the flaky conversation must stay queued: ${stuck.content}`);

    db.exec('CREATE TABLE adoption_marker (id INTEGER PRIMARY KEY, note TEXT NOT NULL)');
    db.prepare('INSERT INTO adoption_marker (note) VALUES (?)').run('unrelated row one');
    db.prepare('INSERT INTO adoption_marker (note) VALUES (?)').run('unrelated row two');
    db.exec('CREATE VIEW adoption_marker_view AS SELECT note FROM adoption_marker');
    db.prepare('INSERT INTO waits (waiter, target, started_at, expires_at) VALUES (?,?,?,?)')
      .run(WORKER1, MANAGER, now, now + 3_600_000);
  } finally {
    await dispose();
    db.close();
  }

  assert.equal(existsSync(`${dbPath}-wal`), false, 'the fixture mailbox must be quiesced before it is copied');
  const check = new DatabaseSync(dbPath);
  try {
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, 1);
    assert.deepEqual(integrityOf(check), ['ok']);
    const tables = check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name).sort();
    assert.deepEqual(tables, [...V1_TABLES, 'adoption_marker'].sort(), 'the fixture must hold the exact v1 tables');
    for (const table of V1_TABLES) {
      const n = Number(check.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n);
      assert.ok(n > 0, `fixture table ${table} must be populated (got ${n})`);
    }
    const mailStates = check.prepare('SELECT DISTINCT status FROM mail').all().map(row => row.status).sort();
    assert.deepEqual(mailStates, ['delivered', 'pending']);
    const outboxStates = check.prepare('SELECT DISTINCT status FROM assignment_outbox').all().map(row => row.status).sort();
    assert.deepEqual(outboxStates, ['admitted', 'pending']);
    const itemStates = check.prepare('SELECT DISTINCT admission_state FROM request_items').all().map(row => row.admission_state).sort();
    assert.deepEqual(itemStates, ['admitted', 'pending']);
    const convStates = plain(check.prepare('SELECT state, COUNT(*) n FROM conversations GROUP BY state ORDER BY state').all());
    assert.deepEqual(convStates, [{ state: 'final', n: 1 }, { state: 'waiting', n: 1 }]);
    assert.deepEqual(check.prepare('SELECT status FROM assignments ORDER BY worker_session').all().map(r => r.status),
      ['closed', 'open']);
  } finally {
    check.close();
  }
  return { root, dbPath };
}

function legacyMailbox() {
  fixturePromise ??= buildLegacyMailbox();
  return fixturePromise;
}

after(() => {
  if (fixtureRoot) {
    try { rmSync(fixtureRoot, { recursive: true, force: true }); } catch { /* keep the failure visible in the test itself */ }
  }
});

async function copyFixture(t, label) {
  const { dbPath } = await legacyMailbox();
  const root = tempRoot(label);
  const file = join(root, 'mailbox.db');
  copyFileSync(dbPath, file);
  t.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* a failed assertion may leave a handle open */ } });
  return { root, file };
}

// The shared owner DDL the adoption must reproduce exactly: what the current
// run modules create on a fresh schema-2 mailbox.
let runDdlPromise = null;
function runOwnerDdl() {
  runDdlPromise ??= (async () => {
    const root = tempRoot('run-ddl');
    try {
      const db = new DatabaseSync(join(root, 'reference.db'));
      makeCrewRuns({
        db,
        assignmentAdapter: {
          checkWorkers: async () => ({ ok: true }),
          submit: async () => ({}),
          lookup: async () => null,
        },
      });
      makeRunMode(db, { initialize: true });
      const objects = plain(db.prepare(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE tbl_name LIKE 'crew\\_run%' ESCAPE '\\' ORDER BY type, name"
      ).all());
      db.close();
      const names = objects.map(object => object.name).sort();
      for (const expected of [...RUN_TABLES, 'crew_run_mode', 'idx_crew_runs_manager', 'idx_crew_run_steps_run', 'idx_crew_run_claims_run']) {
        assert.ok(names.includes(expected), `the run owner DDL must create ${expected}`);
      }
      assert.ok(names.every(name => /^(crew_run|idx_crew_run|sqlite_autoindex_crew_run)/.test(name)),
        'the run owner DDL must not create unrelated objects');
      return objects;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  })();
  return runDdlPromise;
}

// ------------------------------------------------------- forced-exit child

// Test-only wrapper: a separate real process that opens the copy, imports
// the adoption module, and intercepts the exact statements of the frozen
// transaction contract (the user_version=2 stamp and COMMIT) through the
// SQLite prototype, observing the owned transaction state before exiting.
const CHILD_SOURCE = String.raw`
const { writeSync } = require('node:fs');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const V1_TABLES = ${JSON.stringify(V1_TABLES)};
const RUN_TABLES = ${JSON.stringify(RUN_TABLES)};
const [mode, dbPath, adoptPath] = process.argv.slice(1);
const STAMP = /PRAGMA\s+(?:main\.)?user_version\s*=\s*2\b/i;
const COMMIT = /^\s*COMMIT\b/i;
function out(value) { writeSync(1, JSON.stringify(value) + '\n'); }
async function main() {
  if (mode === 'inspect-mailbox') {
    const db = new DatabaseSync(dbPath);
    const data = {
      version: db.prepare('PRAGMA user_version').get().user_version,
      integrity: db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check),
      objects: db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all(),
      rows: {},
      runRows: {},
      modeRow: null,
      marker: db.prepare('SELECT * FROM adoption_marker ORDER BY id').all(),
      markerView: db.prepare('SELECT note FROM adoption_marker_view ORDER BY note').all(),
    };
    for (const table of V1_TABLES) data.rows[table] = db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all();
    for (const table of RUN_TABLES) {
      const present = data.objects.some(item => item.type === 'table' && item.name === table);
      data.runRows[table] = present ? Number(db.prepare('SELECT COUNT(*) n FROM ' + table).get().n) : null;
    }
    if (data.objects.some(item => item.type === 'table' && item.name === 'crew_run_mode')) {
      data.modeRow = db.prepare('SELECT id, mode, epoch, updated_at FROM crew_run_mode').all();
    }
    db.close();
    out(data);
    return;
  }
  let db = null;
  const observe = tag => {
    const state = { tag, version: null, inTransaction: null, crewRunModeTable: null, modeRow: null };
    try { state.version = db.prepare('PRAGMA user_version').get().user_version; } catch (error) { state.versionError = String(error); }
    try { state.inTransaction = db.isTransaction; } catch (error) { state.inTransactionError = String(error); }
    try {
      state.crewRunModeTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='crew_run_mode'").get());
      if (state.crewRunModeTable) state.modeRow = db.prepare('SELECT id, mode FROM crew_run_mode').all();
    } catch (error) { state.modeError = String(error); }
    out(state);
  };
  const intercept = (text, run) => {
    if (STAMP.test(text)) {
      if (mode === 'before-stamp') { observe('before-stamp'); process.exit(90); }
      return run();
    }
    if (COMMIT.test(text.trim())) {
      if (mode === 'before-commit') { observe('before-commit'); process.exit(91); }
      const result = run();
      if (mode === 'after-commit') { observe('after-commit'); process.exit(92); }
      return result;
    }
    return run();
  };
  const originalExec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    const text = String(sql);
    return intercept(text, () => originalExec.call(this, text));
  };
  db = new DatabaseSync(dbPath);
  const originalPrepare = DatabaseSync.prototype.prepare;
  const sqlOf = new WeakMap();
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = originalPrepare.call(this, sql);
    try { sqlOf.set(statement, String(sql)); } catch (error) {}
    return statement;
  };
  const statementProto = Object.getPrototypeOf(originalPrepare.call(db, 'SELECT 1'));
  const originalRun = statementProto.run;
  statementProto.run = function (...args) {
    const text = sqlOf.get(this) ?? '';
    return intercept(text, () => originalRun.apply(this, args));
  };
  const { adoptMailboxV1 } = await import(pathToFileURL(adoptPath).href);
  const result = adoptMailboxV1(db);
  out({ tag: 'returned', result });
  db.close();
}
main().catch(error => { out({ tag: 'error', message: error && error.stack ? error.stack : String(error) }); process.exitCode = 1; });
`;

function runChild(args) {
  const child = spawnSync(process.execPath, ['-e', CHILD_SOURCE, ...args], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 60_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  });
  if (child.error) {
    assert.fail(`child ${args[0]} failed: ${child.error}\nstdout so far: ${child.stdout}\nstderr so far: ${child.stderr}`);
  }
  return child;
}

function lastJson(stdout) {
  const lines = String(stdout).split(/\r?\n/).filter(Boolean);
  assert.ok(lines.length, 'the child process produced no output');
  return JSON.parse(lines[lines.length - 1]);
}

function objectsByTable(objects, tables) {
  return objects
    .filter(object => tables.includes(object.tbl_name))
    .sort((a, b) => `${a.type}:${a.name}`.localeCompare(`${b.type}:${b.name}`));
}

// ------------------------------------------------------------------ tests

test('adoptMailboxV1 adopts one exact populated 0.3.1 mailbox atomically and pauses runs', async t => {
  const { root, file } = await copyFixture(t, 'main');
  assert.ok(root);
  const db = new DatabaseSync(file);
  try {
    const beforeRows = v1Rows(db);
    const beforeObjects = v1Objects(db);
    const beforeMarker = plain(db.prepare('SELECT * FROM adoption_marker ORDER BY id').all());
    const beforeAll = allObjects(db);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
    assert.deepEqual(integrityOf(db), ['ok']);
    const dirBefore = new Set(readdirSync(dirname(file)));

    const result = adoptMailboxV1(db);

    assert.deepEqual(result, { from: 1, to: 2, mode: 'paused' });
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
    assert.deepEqual(v1Rows(db), beforeRows, 'every one of the 16 prior tables must keep its exact rows');
    assert.deepEqual(v1Objects(db), beforeObjects, 'the exact v1 schema objects must be unchanged');
    assert.deepEqual(integrityOf(db), ['ok']);
    assert.deepEqual(plain(db.prepare('SELECT * FROM adoption_marker ORDER BY id').all()), beforeMarker);
    assert.deepEqual(db.prepare('SELECT note FROM adoption_marker_view ORDER BY note').all().map(row => row.note),
      beforeMarker.map(row => row.note), 'unrelated nonconflicting objects must stay intact');

    const before = new Map(beforeAll.map(object => [objectKey(object), object]));
    const afterAll = allObjects(db);
    for (const object of afterAll) {
      const prior = before.get(objectKey(object));
      if (prior) assert.equal(object.sql, prior.sql, `existing object ${object.name} must not be rewritten`);
    }
    const fresh = afterAll.filter(object => !before.has(objectKey(object)))
      .map(({ type, name, sql }) => ({ type, name, sql }))
      .sort((a, b) => `${a.type}:${a.name}`.localeCompare(`${b.type}:${b.name}`));
    const expectedNew = (await runOwnerDdl()).map(({ type, name, sql }) => ({ type, name, sql }))
      .sort((a, b) => `${a.type}:${a.name}`.localeCompare(`${b.type}:${b.name}`));
    assert.deepEqual(fresh, expectedNew, 'adoption must add exactly the shared-owner run DDL and nothing else');

    const mode = makeRunMode(db).read();
    assert.equal(mode.mode, 'paused');
    assert.match(mode.epoch, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert.ok(Number.isSafeInteger(mode.updatedAt));
    for (const table of RUN_TABLES) {
      assert.equal(Number(db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n), 0, `${table} must start empty`);
    }

    const allowed = new Set(['mailbox.db', 'mailbox.db-wal', 'mailbox.db-shm', 'mailbox.db-journal']);
    for (const name of readdirSync(dirname(file))) {
      if (!dirBefore.has(name)) assert.ok(allowed.has(name), `unexpected new file ${name}`);
    }

    const reopen = new DatabaseSync(file);
    try {
      assert.equal(reopen.prepare('PRAGMA user_version').get().user_version, 2, 'the adoption must be persisted');
      assert.deepEqual(v1Rows(reopen), beforeRows, 'a separate connection must see the same legacy rows');
      assert.deepEqual(plain(reopen.prepare('SELECT mode FROM crew_run_mode').all()), [{ mode: 'paused' }]);
      assert.deepEqual(integrityOf(reopen), ['ok']);
    } finally {
      reopen.close();
    }
  } finally {
    db.close();
  }
});

test('adoptMailboxV1 refuses version 0, future and already-2 mailboxes without any change', async t => {
  for (const version of [0, 3]) {
    const { file } = await copyFixture(t, `wrong-version-${version}`);
    const setup = new DatabaseSync(file);
    setup.exec(`PRAGMA user_version = ${version}`);
    setup.close();
    const db = new DatabaseSync(file);
    try {
      const beforeRows = v1Rows(db);
      assert.throws(() => adoptMailboxV1(db));
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, version);
      for (const name of [...RUN_TABLES, 'crew_run_mode']) assert.equal(tableExists(db, name), false);
      assert.deepEqual(v1Rows(db), beforeRows);
    } finally {
      db.close();
    }
  }

  {
    // The version is read genuinely from SQLite, not from a cached value:
    // another connection's committed change must be seen and refused.
    const { file } = await copyFixture(t, 'external-version');
    const db = new DatabaseSync(file);
    try {
      const other = new DatabaseSync(file);
      other.exec('PRAGMA user_version = 9');
      other.close();
      assert.throws(() => adoptMailboxV1(db));
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 9);
    } finally {
      db.close();
    }
  }

  {
    const { file } = await copyFixture(t, 'already-2');
    const db = new DatabaseSync(file);
    try {
      assert.deepEqual(adoptMailboxV1(db), { from: 1, to: 2, mode: 'paused' });
      const modeBefore = db.prepare('SELECT id, mode, epoch, updated_at FROM crew_run_mode').get();
      const rowsAfterAdoption = v1Rows(db);
      assert.throws(() => adoptMailboxV1(db), 'version 2 must never be repaired or repeated');
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
      assert.deepEqual(db.prepare('SELECT id, mode, epoch, updated_at FROM crew_run_mode').get(), modeBefore,
        'the existing paused mode row must not be replaced');
      assert.deepEqual(v1Rows(db), rowsAfterAdoption);
    } finally {
      db.close();
    }
  }
});

test('adoptMailboxV1 refuses an incomplete v1 mailbox and changes nothing', async t => {
  for (const drop of ['request_parts', 'crew_ask_replies']) {
    const { file } = await copyFixture(t, `incomplete-${drop}`);
    const setup = new DatabaseSync(file);
    try {
      const snapshot = v1Rows(setup);
      setup.exec(`DROP TABLE ${drop}`);
      const db = new DatabaseSync(file);
      try {
        assert.throws(() => adoptMailboxV1(db));
        assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
        for (const name of [...RUN_TABLES, 'crew_run_mode']) assert.equal(tableExists(db, name), false);
        const after = v1Rows(db, V1_TABLES.filter(table => table !== drop));
        delete snapshot[drop];
        assert.deepEqual(after, snapshot, 'the remaining tables must be untouched');
      } finally {
        db.close();
      }
    } finally {
      try { setup.close(); } catch { /* already closed on the happy path */ }
    }
  }
});

test('adoptMailboxV1 refuses partial or conflicting reserved run objects', async t => {
  {
    const { file } = await copyFixture(t, 'partial-run-object');
    const setup = new DatabaseSync(file);
    setup.exec('CREATE TABLE crew_runs (id TEXT PRIMARY KEY, unrelated INTEGER)');
    setup.close();
    const db = new DatabaseSync(file);
    try {
      const partialSql = db.prepare("SELECT sql FROM sqlite_master WHERE name='crew_runs'").get().sql;
      assert.throws(() => adoptMailboxV1(db));
      assert.equal(db.prepare("SELECT sql FROM sqlite_master WHERE name='crew_runs'").get().sql, partialSql,
        'the existing partial object must not be rewritten');
      assert.equal(tableExists(db, 'crew_run_mode'), false);
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
    } finally {
      db.close();
    }
  }
  {
    const { file } = await copyFixture(t, 'conflicting-mode-row');
    const setup = new DatabaseSync(file);
    setup.exec(`
      CREATE TABLE crew_run_mode (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        mode TEXT NOT NULL CHECK (mode IN ('paused', 'active')),
        epoch TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`);
    const epoch = randomUUID();
    setup.prepare('INSERT INTO crew_run_mode (id, mode, epoch, updated_at) VALUES (1,?,?,?)').run('active', epoch, 12345);
    setup.close();
    const db = new DatabaseSync(file);
    try {
      assert.throws(() => adoptMailboxV1(db));
      assert.deepEqual(plain(db.prepare('SELECT id, mode, epoch, updated_at FROM crew_run_mode').all()),
        [{ id: 1, mode: 'active', epoch, updated_at: 12345 }],
        'the conflicting mode row must not be repaired or replaced');
      for (const table of RUN_TABLES) assert.equal(tableExists(db, table), false);
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
    } finally {
      db.close();
    }
  }
  {
    const { file } = await copyFixture(t, 'reserved-view');
    const setup = new DatabaseSync(file);
    setup.exec('CREATE VIEW crew_run_steps AS SELECT 1 AS one');
    setup.close();
    const db = new DatabaseSync(file);
    try {
      assert.throws(() => adoptMailboxV1(db));
      assert.deepEqual(plain(db.prepare('SELECT one FROM crew_run_steps').all()), [{ one: 1 }], 'the reserved name must stay untouched');
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
    } finally {
      db.close();
    }
  }
});

test('a concurrent external writer is never stolen: adoption refuses with the writer intact', async t => {
  const { file } = await copyFixture(t, 'external-writer');
  const writer = new DatabaseSync(file);
  const db = new DatabaseSync(file);
  try {
    writer.exec('PRAGMA busy_timeout = 5000');
    writer.exec('BEGIN IMMEDIATE');
    writer.prepare('INSERT INTO adoption_marker (note) VALUES (?)').run('external uncommitted write');
    db.exec('PRAGMA busy_timeout = 0');

    assert.throws(() => adoptMailboxV1(db), 'adoption must refuse while another writer owns the database');
    assert.equal(writer.isTransaction, true, 'the external writer transaction must still be open');
    assert.equal(writer.prepare('PRAGMA user_version').get().user_version, 1);
    assert.equal(tableExists(writer, 'crew_runs'), false, 'no run object may appear under the external writer');
    assert.equal(Number(writer.prepare('SELECT COUNT(*) n FROM adoption_marker').get().n), 3,
      'the external writer still sees its own uncommitted row');
    writer.exec('COMMIT');

    const verify = new DatabaseSync(file);
    try {
      assert.equal(verify.prepare('PRAGMA user_version').get().user_version, 1);
      assert.equal(Number(verify.prepare('SELECT COUNT(*) n FROM adoption_marker').get().n), 3,
        'the committed external row must persist');
      for (const name of [...RUN_TABLES, 'crew_run_mode']) assert.equal(tableExists(verify, name), false);
    } finally {
      verify.close();
    }
    assert.deepEqual(adoptMailboxV1(db), { from: 1, to: 2, mode: 'paused' },
      'the refused adoption must not poison the mailbox');
  } finally {
    try { db.close(); } catch { /* nothing to preserve */ }
    try { writer.close(); } catch { /* nothing to preserve */ }
  }
});

test('a caller transaction is never ended: nested adoption refuses and the sentinel stays', async t => {
  const { file } = await copyFixture(t, 'nested-caller');
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec('CREATE TABLE caller_sentinel (value TEXT NOT NULL)');
    db.prepare('INSERT INTO caller_sentinel (value) VALUES (?)').run('caller-owned');

    assert.throws(() => adoptMailboxV1(db), 'adoption must refuse inside a caller-owned transaction');
    assert.equal(db.isTransaction, true, 'adoption must not end the caller transaction');
    assert.equal(db.prepare('SELECT value FROM caller_sentinel').get().value, 'caller-owned');
    assert.equal(tableExists(db, 'crew_run_mode'), false);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
    db.exec('COMMIT');
    assert.equal(db.prepare('SELECT value FROM caller_sentinel').get().value, 'caller-owned');

    assert.deepEqual(adoptMailboxV1(db), { from: 1, to: 2, mode: 'paused' },
      'the mailbox must remain adoptable after the caller finishes');
    assert.deepEqual(plain(db.prepare('SELECT * FROM caller_sentinel').all()), [{ value: 'caller-owned' }]);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  } finally {
    try { if (db.isTransaction) db.exec('ROLLBACK'); } catch { /* keep the original failure */ }
    db.close();
  }
});

test('a process exit before the version stamp rolls the whole adoption back', async t => {
  const { file } = await copyFixture(t, 'exit-before-stamp');
  const db = new DatabaseSync(file);
  const beforeRows = v1Rows(db);
  const beforeObjects = v1Objects(db);
  const beforeMarker = plain(db.prepare('SELECT * FROM adoption_marker ORDER BY id').all());
  db.close();

  const crash = runChild(['before-stamp', file, ADOPT_PATH]);
  assert.equal(crash.status, 90, `the child must die at the stamp intercept: ${crash.stderr}`);
  const observation = lastJson(crash.stdout);
  assert.equal(observation.tag, 'before-stamp');
  assert.equal(observation.version, 1, 'the version stamp must not have executed yet');
  assert.equal(observation.inTransaction, true, 'the adoption must own one transaction at the stamp');
  assert.equal(observation.crewRunModeTable, true, 'the run schema must be created before the version stamp');
  assert.deepEqual(observation.modeRow, [{ id: 1, mode: 'paused' }], 'the paused mode row must exist before the version stamp');

  const inspect = runChild(['inspect-mailbox', file, ADOPT_PATH]);
  assert.equal(inspect.status, 0, inspect.stderr);
  const state = lastJson(inspect.stdout);
  assert.equal(state.version, 1, 'a crash before the stamp must leave schema version 1');
  assert.deepEqual(state.integrity, ['ok']);
  assert.deepEqual(state.rows, beforeRows, 'the rolled-back adoption must not touch any prior row');
  assert.deepEqual(objectsByTable(state.objects, V1_TABLES), beforeObjects,
    'the exact v1 schema objects must survive the crash recovery');
  assert.deepEqual(state.marker, beforeMarker);
  assert.deepEqual(state.modeRow, null, 'no run mode row may persist');
  for (const object of state.objects) {
    assert.ok(!/^crew_run/.test(object.name), `no run object may persist: ${object.name}`);
  }
  for (const table of RUN_TABLES) assert.equal(state.runRows[table], null, `${table} must not exist`);
});

test('a process exit right before commit rolls the stamped adoption back', async t => {
  const { file } = await copyFixture(t, 'exit-before-commit');
  const db = new DatabaseSync(file);
  const beforeRows = v1Rows(db);
  const beforeObjects = v1Objects(db);
  db.close();

  const crash = runChild(['before-commit', file, ADOPT_PATH]);
  assert.equal(crash.status, 91, `the child must die before COMMIT: ${crash.stderr}`);
  const observation = lastJson(crash.stdout);
  assert.equal(observation.tag, 'before-commit');
  assert.equal(observation.version, 2, 'user_version=2 must be set last, before the single commit');
  assert.equal(observation.inTransaction, true, 'the adoption must still own the transaction at commit');
  assert.deepEqual(observation.modeRow, [{ id: 1, mode: 'paused' }], 'the paused mode row must already exist in the transaction');

  const inspect = runChild(['inspect-mailbox', file, ADOPT_PATH]);
  assert.equal(inspect.status, 0, inspect.stderr);
  const state = lastJson(inspect.stdout);
  assert.equal(state.version, 1, 'the uncommitted stamp must roll back with the crash');
  assert.deepEqual(state.integrity, ['ok']);
  assert.deepEqual(state.rows, beforeRows);
  assert.deepEqual(objectsByTable(state.objects, V1_TABLES), beforeObjects);
  for (const object of state.objects) {
    assert.ok(!/^crew_run/.test(object.name), `no run object may persist: ${object.name}`);
  }
});

test('a process exit right after commit leaves a fully durable adopted mailbox', async t => {
  const { file } = await copyFixture(t, 'exit-after-commit');
  const db = new DatabaseSync(file);
  const beforeRows = v1Rows(db);
  const beforeObjects = v1Objects(db);
  const beforeMarker = plain(db.prepare('SELECT * FROM adoption_marker ORDER BY id').all());
  db.close();

  const crash = runChild(['after-commit', file, ADOPT_PATH]);
  assert.equal(crash.status, 92, `the child must die after COMMIT: ${crash.stderr}`);
  const observation = lastJson(crash.stdout);
  assert.equal(observation.tag, 'after-commit');
  assert.equal(observation.version, 2, 'the committed stamp must be visible on the owning connection');
  assert.equal(observation.inTransaction, false, 'the single commit must have ended the adoption transaction');
  assert.deepEqual(observation.modeRow, [{ id: 1, mode: 'paused' }]);

  const inspect = runChild(['inspect-mailbox', file, ADOPT_PATH]);
  assert.equal(inspect.status, 0, inspect.stderr);
  const state = lastJson(inspect.stdout);
  assert.equal(state.version, 2, 'a separate process must see the durable adoption');
  assert.deepEqual(state.integrity, ['ok']);
  assert.deepEqual(state.rows, beforeRows, 'the adopted mailbox must keep every prior row');
  assert.deepEqual(objectsByTable(state.objects, V1_TABLES), beforeObjects);
  assert.deepEqual(state.marker, beforeMarker, 'unrelated objects must survive the crash');
  for (const table of RUN_TABLES) assert.equal(state.runRows[table], 0, `${table} must exist and be empty`);
  assert.equal(state.modeRow.length, 1);
  assert.equal(state.modeRow[0].mode, 'paused');
  assert.match(state.modeRow[0].epoch, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.ok(Number.isSafeInteger(state.modeRow[0].updated_at));
  const adopted = state.objects
    .filter(object => /^(crew_run|idx_crew_run|sqlite_autoindex_crew_run)/.test(object.name))
    .map(({ type, name, sql }) => ({ type, name, sql }))
    .sort((a, b) => `${a.type}:${a.name}`.localeCompare(`${b.type}:${b.name}`));
  const expectedNew = (await runOwnerDdl()).map(({ type, name, sql }) => ({ type, name, sql }))
    .sort((a, b) => `${a.type}:${a.name}`.localeCompare(`${b.type}:${b.name}`));
  assert.deepEqual(adopted, expectedNew, 'the durable run DDL must match the shared owner DDL');
});

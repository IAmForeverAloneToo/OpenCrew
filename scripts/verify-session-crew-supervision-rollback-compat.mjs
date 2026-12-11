// Positive compatibility control for later cutover tests: prove the exact old
// 0.4 host still opens a current schema-2 mailbox containing additive supervisor
// state. The supervisor state is generated on an isolated copy. Only its two
// tables are added to the owned current fixture, never a database restored.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { createAssignmentTools } from '../src/messaging/assignments.js';
import { makeRunMode } from '../src/messaging/run-mode.js';
import { createStageRunSupervisor } from '../src/messaging/supervision/run-supervisor.js';
import { fingerprintMailbox, assertMailboxPreserved } from './session-crew-mailbox-fingerprint.mjs';
import { createCutoverFixture, fixtureFileIdentity, settleFixtureMailbox, V040_MANIFEST, withFixtureDb } from './session-crew-cutover-native-fixture.mjs';

assert.equal(process.argv.length, 2);
const base = path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode');
const root = fs.mkdtempSync(path.join(base, 'sc-activation-qualification-'));
const source = fs.mkdtempSync(path.join(base, 'crew-supervisor-'));
const sourceDB = path.join(source, 'mailbox.db');
const record = { complete: false, synthetic: true, baseManifest: V040_MANIFEST, checks: [] };
const checked = name => { record.checks.push(name); console.log('PASS', name); };
const tableNames = ['crew_supervision_claims', 'crew_supervision_notices'];
let f;
try {
  f = await createCutoverFixture(root);
  const { host, manager, workers, identity } = f;
  await f.start();
  const runID = await f.tools(host.release, async ({ db, invoke, runMode }) => {
    const enroll = db.prepare("INSERT INTO workers(session_id,name,manager,hired_at,status) VALUES(?,?,?,?,'active')");
    workers.forEach((w, i) => enroll.run(w, `fixture-author-${i + 1}`, manager, Date.now()));
    runMode.set('active');
    await invoke('run_start', { brief: 'Synthetic layout feedback.', idempotency_key: 'rollback-positive-control',
      workers: workers.map((worker, i) => ({ worker, output: `Layout ${i + 1}` })) });
    const id = db.prepare('SELECT id FROM crew_runs WHERE manager_session=?').get(manager).id;
    await invoke('run', { run_id: id, action: 'advance' });
    const authors = db.prepare("SELECT worker,attempt_id FROM crew_run_steps WHERE run_id=? AND phase='author' ORDER BY slot").all(id);
    assert.equal(authors.length, 3);
    for (const [i, row] of authors.entries()) {
      await invoke('report', { attempt_id: row.attempt_id, state: 'picked_up' }, row.worker);
      await invoke('report', { attempt_id: row.attempt_id, state: 'submitted', text: `Synthetic layout ${i + 1}.` }, row.worker);
    }
    runMode.set('paused');
    return id;
  });
  const messages = f.inbox(); assert.equal(messages.length, 6);
  await host.stop();
  const original = settleFixtureMailbox(host);
  const copy = new DatabaseSync(host.mailbox, { readOnly: true });
  try { await backup(copy, sourceDB); } finally { copy.close(); }

  const db = new DatabaseSync(sourceDB);
  const additions = [];
  try {
    const mode = makeRunMode(db);
    const a = createAssignmentTools({ db, initialize: false, runMode: mode, getSessionInfo: async () => null,
      insertMail() { assert.fail('Additive compatibility fixture must never send.'); },
      async admitMail() { assert.fail('Additive fixture must never admit mail.'); } });
    mode.set('active');
    const supervisor = createStageRunSupervisor({ db, engine: { advanceSupervised() { throw new Error('Synthetic uncertainty after claim.'); } },
      assignmentAdapter: a.runAdapter, runMode: mode, binding: { manager, runID } });
    assert.equal((await supervisor.tick()).state, 'attention');
    assert.equal(supervisor.notices().length, 1);
    for (const name of tableNames) {
      const schema = db.prepare("SELECT sql FROM sqlite_schema WHERE name=? AND type='table'").get(name).sql;
      const columns = db.prepare(`PRAGMA table_info(${name})`).all().map(c => c.name);
      const rows = db.prepare(`SELECT * FROM ${name}`).all();
      assert.equal(rows.length, 1);
      assert(columns.every(c => /^[a-z_]+$/.test(c)));
      additions.push({ schema, name, columns, rows });
    }
  } finally { db.close(); }

  host.assertOffline();
  withFixtureDb(host.mailbox, target => {
    target.exec('BEGIN IMMEDIATE');
    for (const { schema, name, columns, rows } of additions) {
      target.exec(schema);
      const insert = target.prepare(`INSERT INTO ${name} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
      for (const row of rows) insert.run(...columns.map(key => row[key]));
    }
    target.exec('COMMIT');
  }, true);
  const withNewState = settleFixtureMailbox(host);
  assert.equal(withNewState.version, 2); assertMailboxPreserved(original, withNewState);
  assert.deepEqual(fixtureFileIdentity(host.mailbox), identity);
  checked('same schema-2 file and all original rows kept with additive supervisor uncertainty records');

  await f.start();
  assert.deepEqual(f.inbox(), messages);
  const board = await host.panel('crewRunPage', manager);
  assert.equal(board.status, 'ok');
  assert.equal(board.runs[0].runID, runID);
  assert.equal(board.runs[0].status, 'authoring');
  assert.deepEqual(withFixtureDb(host.mailbox, fingerprintMailbox), withNewState);
  checked('exact old 0.4 package booted on additive data and read the same run without replay');

  await f.tools(host.release, async ({ db, invoke }) => {
    await invoke('assign', { worker: workers[0], text: 'Synthetic generic work after old-runtime restore.', idempotency_key: 'rollback-generic-next' });
    assert.equal(db.prepare('SELECT count(*) n FROM crew_supervision_claims').get().n, 1);
    assert.equal(db.prepare('SELECT count(*) n FROM crew_supervision_notices').get().n, 1);
  });
  assert.equal(f.inbox().length, 7);
  await host.stop(); host.assertOffline();
  const latest = settleFixtureMailbox(host);
  assert.deepEqual(latest.tables.filter(t => tableNames.includes(t.name)), withNewState.tables.filter(t => tableNames.includes(t.name)));
  assert.deepEqual(fixtureFileIdentity(host.mailbox), identity);
  checked('0.4 assignment adapter produced new native admission without changing supervisor records');
  Object.assign(record, { pids: f.pids, complete: true, runID, schema: latest.version, admissions: 7,
    hostSha256: host.hostSha256, sourceTreeSha256: f.sourceTreeSha256, originalPermitSha256: f.permitHash,
    mailboxSha256: latest.sha256, mailboxIdentity: identity, supervisorCopy: source });
} finally {
  await f?.host.stop();
  f?.host.assertOffline();
  fs.writeFileSync(path.join(root, 'rollback-compatibility.json'), JSON.stringify(record, null, 2) + '\n', { flag: 'wx', flush: true });
  console.log(JSON.stringify({ root, source, complete: record.complete, checks: record.checks.length }));
}

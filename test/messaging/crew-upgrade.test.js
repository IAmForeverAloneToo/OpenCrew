import assert from 'node:assert/strict';
import { copyFileSync, constants, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { backup, DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { buildV1ReleaseFixture } from './fixtures/crew-v1-package.mjs';

test('development bootstrap refuses the default mailbox and staged path aliases before opening data', async t => {
  const base = join(process.env.LOCALAPPDATA, 'Temp', 'opencode');
  const root = mkdtempSync(join(base, 'crew-stage-safe-'));
  t.after(() => rmSync(root, { recursive: true }));
  const override = process.env.SESSION_LINK_DATA_DIR;
  let setup, runStageMailboxAllowed;
  try {
    delete process.env.SESSION_LINK_DATA_DIR;
    ({ setup, runStageMailboxAllowed } = await import('../../src/messaging/server.js?dev-default-guard'));
  } finally { if (override !== undefined) process.env.SESSION_LINK_DATA_DIR = override; }
  await assert.rejects(setup({ session: { hook() { assert.fail('cannot initialize default stage'); } } }), /No mailbox was opened/);
  assert.equal(runStageMailboxAllowed(base), false);
  assert.equal(runStageMailboxAllowed('relative-stage'), false);
  assert.equal(runStageMailboxAllowed(root), true);
  assert.equal(runStageMailboxAllowed(join(root, 'new', 'mailbox')), true);
  const sibling = join(root, 'only-a-test-directory');
  const alias = join(root, 'alias');
  mkdirSync(sibling);
  symlinkSync(sibling, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(runStageMailboxAllowed(alias), false);
  assert.equal(runStageMailboxAllowed(join(alias, 'child')), false);
});

test('initializing the packaged server adds tracking without changing retained legacy rows', async t => {
  const root = mkdtempSync(join(process.env.LOCALAPPDATA, 'Temp', 'opencode', 'crew-upgrade-'));
  const db = new DatabaseSync(join(root, 'mailbox.db'));
  const oldEnv = process.env.SESSION_LINK_DATA_DIR;
  let dispose;
  t.after(async () => { await dispose?.(); db.close(); rmSync(root, { recursive: true }); });
  db.exec(`
    CREATE TABLE mail(id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, from_session TEXT NOT NULL,
      from_agent TEXT, from_title TEXT, from_dir TEXT, to_session TEXT NOT NULL, to_title TEXT,
      text TEXT NOT NULL, reply_to TEXT, kind TEXT NOT NULL DEFAULT 'send', status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0, lease_until INTEGER NOT NULL DEFAULT 0, last_error TEXT,
      delivered_at INTEGER, conversation_id TEXT, next_retry_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE workers(session_id TEXT PRIMARY KEY,name TEXT NOT NULL,title TEXT,role TEXT,
      manager TEXT NOT NULL,hired_at INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'active',last_task_at INTEGER,fired_at INTEGER);
    CREATE TABLE conversations(id TEXT PRIMARY KEY,created_at INTEGER NOT NULL,from_session TEXT NOT NULL,
      from_title TEXT,to_session TEXT NOT NULL,to_title TEXT,state TEXT NOT NULL DEFAULT 'waiting',updated_at INTEGER NOT NULL);
    CREATE TABLE turns(id INTEGER PRIMARY KEY AUTOINCREMENT,conversation_id TEXT NOT NULL,seq INTEGER NOT NULL,
      sender_session TEXT NOT NULL,text TEXT NOT NULL,created_at INTEGER NOT NULL);
  `);
  const now = Date.now(), owner = 'ses_fixtureOwner', child = 'ses_fixtureChild';
  const old = now - 60 * 86400_000;
  db.prepare(`INSERT INTO workers(session_id,name,manager,hired_at,last_task_at) VALUES (?,?,?,?,?)`).run(child,'fixture hire',owner,now,now);
  db.prepare(`INSERT INTO mail(id,created_at,from_session,to_session,text,kind,attempts,next_retry_at) VALUES (?,?,?,?,?,'task',2,?)`)
    .run('sl_fixture_pending',now,owner,child,'synthetic queued task',now+3600000);
  db.prepare(`INSERT INTO conversations(id,created_at,from_session,to_session,updated_at) VALUES (?,?,?,?,?)`).run('cnv_fixture',now,owner,child,now);
  db.prepare(`INSERT INTO turns(conversation_id,seq,sender_session,text,created_at) VALUES (?,?,?,?,?)`).run('cnv_fixture',1,owner,'synthetic clarification',now);
  db.prepare(`INSERT INTO mail(id,created_at,from_session,to_session,text,status,delivered_at) VALUES (?,?,?,?,?,'delivered',?)`)
    .run('sl_fixture_old', old, owner, child, 'synthetic preserved old mail', old);
  db.prepare(`INSERT INTO conversations(id,created_at,from_session,to_session,state,updated_at) VALUES (?,?,?,?,'final',?)`)
    .run('cnv_fixture_old', old, owner, child, old);
  db.prepare(`INSERT INTO turns(conversation_id,seq,sender_session,text,created_at) VALUES (?,?,?,?,?)`)
    .run('cnv_fixture_old',1,child,'synthetic preserved old turn',old);
  const before = () => ['workers','mail','conversations','turns'].map(table => db.prepare(`SELECT * FROM ${table}`).all());
  const prior = before();
  process.env.SESSION_LINK_DATA_DIR = root;
  let setup;
  try { ({ setup } = await import('../../src/messaging/server.js?upgrade-fixture')); }
  finally { if (oldEnv === undefined) delete process.env.SESSION_LINK_DATA_DIR; else process.env.SESSION_LINK_DATA_DIR = oldEnv; }
  const tools = new Set();
  dispose = await setup({
    location: { directory: root }, session: { hook() {} },
    tool: { transform(edit) { edit({ add(tool) { tools.add(tool.name); } }); } },
  });
  assert.deepEqual(before(),prior);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  assert.equal(tools.size,22);
  assert(tools.has('session_link_assignments'));
  assert(tools.has('session_link_run_start'));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name IN ('assignments','assignment_attempts','assignment_closures','assignment_outbox','request_dispatches','request_items','request_parts')").get().n,7);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name IN ('crew_runs','crew_run_steps','crew_run_claims')").get().n,3);
});

test('a newer mailbox schema refuses to register tools without rewriting data or the schema version', async t => {
  const root = mkdtempSync(join(process.env.LOCALAPPDATA, 'Temp', 'opencode', 'crew-newer-schema-'));
  const db = new DatabaseSync(join(root, 'mailbox.db'));
  const oldEnv = process.env.SESSION_LINK_DATA_DIR;
  let dispose;
  t.after(async () => { await dispose?.(); db.close(); rmSync(root, { recursive: true }); });
  db.exec("PRAGMA user_version=3; CREATE TABLE sentinel(text TEXT); INSERT INTO sentinel VALUES ('retain');");
  process.env.SESSION_LINK_DATA_DIR = root;
  let setup;
  try { ({ setup } = await import('../../src/messaging/server.js?newer-schema-fixture')); }
  finally { if (oldEnv === undefined) delete process.env.SESSION_LINK_DATA_DIR; else process.env.SESSION_LINK_DATA_DIR = oldEnv; }
  let registrations = 0;
  dispose = await setup({ location: { directory: root }, session: { hook() {} }, tool: { transform() { registrations++; } } });
  assert.equal(registrations, 0);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3);
  assert.equal(db.prepare('SELECT text FROM sentinel').get().text, 'retain');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table'").get().n, 1);
});

test('schema 2 preserves legacy work and an old backup does not cover post-upgrade writes', async t => {
  const root = mkdtempSync(join(process.env.LOCALAPPDATA, 'Temp', 'opencode', 'crew-v1-upgrade-'));
  let dispose, db, restoredDb;
  t.after(async () => { await dispose?.(); restoredDb?.close(); db?.close(); rmSync(root, { recursive: true }); });
  const legacy = await buildV1ReleaseFixture(root, join(root, 'legacy-release'));
  const tools = new Map();
  const context = { location: { directory: root }, session: {
    hook() {}, async get({ sessionID }) { return { id: sessionID, projectID: 'synthetic', time: {} }; },
    async synthetic() {},
  }, tool: { transform(edit) { edit({ add(tool) { tools.set(tool.name, tool); } }); } } };
  const data = join(root, 'mailbox');
  const withData = async (load, directory = data) => {
    const prior = process.env.SESSION_LINK_DATA_DIR;
    try { process.env.SESSION_LINK_DATA_DIR = directory; return await load(); }
    finally { if (prior === undefined) delete process.env.SESSION_LINK_DATA_DIR; else process.env.SESSION_LINK_DATA_DIR = prior; }
  };
  const old = await withData(() => import(pathToFileURL(join(legacy.directory, 'index.js')).href));
  dispose = await old.setup(context);
  db = new DatabaseSync(join(data, 'mailbox.db'));
  db.prepare("INSERT INTO workers (session_id,name,manager,hired_at,status) VALUES (?,?,?,1,'active')")
    .run('ses_worker', 'synthetic', 'ses_manager');
  await tools.get('session_link_assign').execute({ worker: 'ses_worker', text: 'Synthetic v1 assignment.' }, { sessionID: 'ses_manager', id: 'call_v1' });
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
  const tables = ['assignments', 'assignment_attempts', 'assignment_outbox', 'mail', 'workers'];
  const snapshot = () => tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const prior = snapshot();
  assert.equal(prior[2][0]?.status, 'admitted');
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='crew_runs'").get().n, 0);
  await dispose(); dispose = undefined;
  const beforeFile = join(root, 'before-upgrade.db');
  await backup(db, beforeFile);
  tools.clear();
  const current = await withData(() => import('../../src/messaging/server.js?schema-v1-adoption'));
  dispose = await current.setup(context);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  assert.deepEqual(snapshot(), prior);
  assert(tools.has('session_link_run_start'));
  assert.equal(db.prepare('SELECT count(*) n FROM crew_runs').get().n, 0);
  const paused = await tools.get('session_link_run_start').execute({
    brief: 'A legacy mailbox does not opt into runs by migrating.',
    idempotency_key: 'migration-defaults-paused',
    workers: [1, 2, 3].map(i => ({ worker: `ses_migration_fixture_${i}`, output: `output-${i}.txt` })),
  }, { sessionID: 'ses_manager', id: 'call_paused_v2' });
  assert.match(paused.content, /paused/i);
  assert.equal(db.prepare('SELECT count(*) n FROM crew_runs').get().n, 0);

  await tools.get('session_link_assign').execute({ worker: 'ses_worker', text: 'Synthetic write after migration.' }, { sessionID: 'ses_manager', id: 'call_v2' });
  const newer = snapshot();
  assert.equal(newer[0].length, 2);
  assert.equal(newer[2].filter(row => row.status === 'admitted').length, 2);
  await dispose(); dispose = undefined;
  tools.clear();
  dispose = await old.setup(context);
  assert.equal(tools.size, 0, 'unmodified v1 code must refuse the upgraded mailbox');
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  assert.deepEqual(snapshot(), newer, 'the downgrade refusal preserves both assignments');
  await dispose(); dispose = undefined;

  const restored = join(root, 'restored-branch');
  mkdirSync(restored);
  copyFileSync(beforeFile, join(restored, 'mailbox.db'), constants.COPYFILE_EXCL);
  const olderCopy = await withData(() => import(pathToFileURL(join(legacy.directory, 'dist', 'index.js')).href + '?verify-restore-copy'), restored);
  dispose = await olderCopy.setup({ ...context, location: { directory: restored } });
  assert(tools.has('session_link_assign'), 'the old code can reopen a v1 snapshot');
  restoredDb = new DatabaseSync(join(restored, 'mailbox.db'), { readOnly: true });
  assert.deepEqual(tables.map(table => restoredDb.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()), prior);
  assert.deepEqual(snapshot(), newer, 'the actual upgraded fixture was not replaced');
});

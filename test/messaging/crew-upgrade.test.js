import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { TMP_ROOT } from '../helpers.js';

test('development bootstrap refuses the default mailbox and staged path aliases before opening data', async t => {
  const base = TMP_ROOT;
  const root = mkdtempSync(join(base, 'crew-stage-safe-'));
  t.after(() => rmSync(root, { recursive: true, maxRetries: 10 }));
  const override = process.env.OPENCREW_DATA_DIR;
  let setup, runStageMailboxAllowed;
  try {
    delete process.env.OPENCREW_DATA_DIR;
    ({ setup, runStageMailboxAllowed } = await import('../../src/messaging/server.js?dev-default-guard'));
  } finally { if (override !== undefined) process.env.OPENCREW_DATA_DIR = override; }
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
  const root = mkdtempSync(join(TMP_ROOT, 'crew-upgrade-'));
  const db = new DatabaseSync(join(root, 'mailbox.db'));
  const oldEnv = process.env.OPENCREW_DATA_DIR;
  let dispose;
  t.after(async () => { await dispose?.(); db.close(); rmSync(root, { recursive: true, maxRetries: 10 }); });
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
  process.env.OPENCREW_DATA_DIR = root;
  let setup;
  try { ({ setup } = await import('../../src/messaging/server.js?upgrade-fixture')); }
  finally { if (oldEnv === undefined) delete process.env.OPENCREW_DATA_DIR; else process.env.OPENCREW_DATA_DIR = oldEnv; }
  const tools = new Set();
  dispose = await setup({
    location: { directory: root }, session: { hook() {} },
    tool: { transform(edit) { edit({ add(tool) { tools.add(tool.name); } }); } },
  });
  assert.deepEqual(before(),prior);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  assert.equal(tools.size,26);
  assert(tools.has('opencrew_notes'));
  assert(tools.has('opencrew_assignments'));
  assert(tools.has('opencrew_run_start'));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name IN ('assignments','assignment_attempts','assignment_closures','assignment_outbox','request_dispatches','request_items','request_parts')").get().n,7);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name IN ('crew_runs','crew_run_steps','crew_run_claims')").get().n,3);
});

test('a newer mailbox schema registers only a tool that says why, without rewriting data or the schema version', async t => {
  const root = mkdtempSync(join(TMP_ROOT, 'crew-newer-schema-'));
  const db = new DatabaseSync(join(root, 'mailbox.db'));
  const oldEnv = process.env.OPENCREW_DATA_DIR;
  let dispose;
  t.after(async () => { await dispose?.(); db.close(); rmSync(root, { recursive: true, maxRetries: 10 }); });
  db.exec("PRAGMA user_version=3; CREATE TABLE sentinel(text TEXT); INSERT INTO sentinel VALUES ('retain');");
  process.env.OPENCREW_DATA_DIR = root;
  let setup;
  try { ({ setup } = await import('../../src/messaging/server.js?newer-schema-fixture')); }
  finally { if (oldEnv === undefined) delete process.env.OPENCREW_DATA_DIR; else process.env.OPENCREW_DATA_DIR = oldEnv; }
  const added = [];
  dispose = await setup({ location: { directory: root }, session: { hook() {} }, tool: { transform(edit) { edit({ add: def => added.push(def) }); } } });
  assert.deepEqual(added.map(def => def.name), ['opencrew_list']);
  const { content } = await added[0].execute({}, {});
  assert.match(content, /OpenCrew did not start: it could not open its mailbox/);
  assert.match(content, /Unsupported OpenCrew mailbox schema version 3/);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3);
  assert.equal(db.prepare('SELECT text FROM sentinel').get().text, 'retain');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table'").get().n, 1);
});

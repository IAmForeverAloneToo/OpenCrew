import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { readProductionNativeSession } from '../../scripts/session-crew-production-native-session.mjs';

function fixture(t) {
  const base = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : join(tmpdir(), 'opencode');
  mkdirSync(base, { recursive: true });
  const home = mkdtempSync(join(base, 'crew-native-identity-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.local', 'share', 'opencode'), dbFile = join(dir, 'opencode.db');
  const project = join(home, 'synthetic-project');
  mkdirSync(dir, { recursive: true });
  const write = fn => { const db = new DatabaseSync(dbFile); try { return fn(db); } finally { db.close(); } };
  write(db => {
    db.exec('CREATE TABLE session_v2(id TEXT PRIMARY KEY, project_id TEXT, directory TEXT, time_archived INTEGER, private TEXT)');
    db.prepare("INSERT INTO session_v2 VALUES('ses_fixture','project-fixture',?,NULL,'synthetic body never projected')").run(project);
  });
  const opts = { home, env: { USERPROFILE: home }, platform: 'win32' };
  return { home, dir, dbFile, project, write, opts, read: (id = 'ses_fixture') => readProductionNativeSession(id, opts) };
}

test('native identity returns only exact session scope, including current persisted archival state', t => {
  const f = fixture(t);
  const expected = { id: 'ses_fixture', projectID: 'project-fixture', location: { directory: f.project }, time: {} };
  assert.deepEqual(f.read(), expected);
  assert.equal(f.read('ses_nonexistent'), null);
  assert.throws(() => f.read('ses_bad extra'), /exact OpenCode session ID/);
  f.write(db => db.exec("UPDATE session_v2 SET time_archived=123 WHERE id='ses_fixture'"));
  assert.deepEqual(f.read(), { ...expected, time: { archived: 123 } });
  f.write(db => db.exec("UPDATE session_v2 SET project_id='' WHERE id='ses_fixture'"));
  assert.equal(f.read(), null);
});

test('the identity reader refuses alternate stores, hardlinks and junctions', t => {
  const f = fixture(t);
  assert.throws(() => readProductionNativeSession('ses_fixture', { ...f.opts, env: { ...f.opts.env, OPENCODE_DB: join(f.home, 'other.db') } }), /noncanonical/);
  const alias = join(f.home, 'linked.db');
  linkSync(f.dbFile, alias);
  assert.throws(() => f.read(), /plain canonical/);
  rmSync(alias);
  assert(f.read());
  const linked = join(f.home, 'linked-home');
  // Point the alias to the actual profile only for this test. Unlink it
  // explicitly so fixture cleanup never relies on recursive link handling.
  symlinkSync(f.home, linked, process.platform === 'win32' ? 'junction' : 'dir');
  try { assert.throws(() => readProductionNativeSession('ses_fixture', { ...f.opts, home: linked, env: { USERPROFILE: linked } }), /plain canonical/); }
  finally { rmSync(linked); }
});

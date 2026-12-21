// Upgrade compatibility for installs made before the OpenCrew rename:
// environment fallbacks, the in-place mailbox folder and the supervisor
// notice key column migration. Synthetic temp folders and in-memory SQLite only.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  DATA_DIR_NAME, LEGACY_DATA_DIR_NAME, defaultDataDir, defaultDataDirName, readEnv,
} from '../../src/messaging/legacy-names.js';
import {
  SUPERVISOR_CATALOG_DDL, applySupervisorCatalogDDL, ensureSupervisorCatalogInWrite, inspectSupervisorCatalog,
  upgradeLegacySupervisorCatalog,
} from '../../src/messaging/supervision/production-catalog.js';
import { readSupervisorNotices } from '../../src/messaging/supervision/run-supervisor.js';
import { quotedPeerBody } from '../../src/messaging/peer-text.js';

const LEGACY_DDL = SUPERVISOR_CATALOG_DDL.replaceAll('stall_key', 'incident_key');
const scope = { runID: 'run_synthetic', manager: 'ses_synthetic_manager' };

function legacyCatalog() {
  const db = new DatabaseSync(':memory:');
  db.exec(LEGACY_DDL);
  db.prepare(`INSERT INTO crew_supervision_notices (run_id,manager_session,incident_key,state,code,details,observed_at)
    VALUES (?,?,?,?,?,?,?)`).run(scope.runID, scope.manager, 'k1', 'stalled', 'worker-stalled', '[]', 1);
  return db;
}

const tableSql = db => db.prepare("SELECT sql FROM sqlite_master WHERE name='crew_supervision_notices'").get().sql;

test('OpenCrew environment variables fall back to their pre-rename names', () => {
  assert.equal(readEnv('OPENCREW_DATA_DIR', {}), undefined);
  assert.equal(readEnv('OPENCREW_DATA_DIR', { SESSION_LINK_DATA_DIR: '/legacy' }), '/legacy');
  assert.equal(readEnv('OPENCREW_DATA_DIR', { SESSION_LINK_DATA_DIR: '/legacy', OPENCREW_DATA_DIR: '/new' }), '/new');
  assert.equal(readEnv('OPENCREW_MANAGER_MODEL', { SESSION_CREW_MANAGER_MODEL: 'p/m' }), 'p/m');
  assert.equal(readEnv('OPENCREW_ALT_MODEL', { SESSION_CREW_ALT_MODEL: 'p/a' }), 'p/a');
});

test('the default mailbox folder keeps an upgraded install in place and prefers opencrew', t => {
  const home = mkdtempSync(join(tmpdir(), 'opencrew-rename-'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10 }));
  const parent = join(home, '.local', 'share', 'opencode');
  mkdirSync(parent, { recursive: true });
  assert.equal(defaultDataDirName(parent), DATA_DIR_NAME);
  mkdirSync(join(parent, LEGACY_DATA_DIR_NAME));
  assert.equal(defaultDataDirName(parent), LEGACY_DATA_DIR_NAME);
  assert.equal(defaultDataDir(home), join(parent, LEGACY_DATA_DIR_NAME));
  mkdirSync(join(parent, DATA_DIR_NAME));
  assert.equal(defaultDataDirName(parent), DATA_DIR_NAME);
});

test('the folder holding mailbox.db wins, and two mailboxes are refused', t => {
  const home = mkdtempSync(join(tmpdir(), 'opencrew-rename-'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10 }));
  const parent = join(home, '.local', 'share', 'opencode');
  mkdirSync(join(parent, LEGACY_DATA_DIR_NAME), { recursive: true });
  writeFileSync(join(parent, LEGACY_DATA_DIR_NAME, 'mailbox.db'), '');
  // An empty opencrew folder created first must not hide the real mailbox.
  mkdirSync(join(parent, DATA_DIR_NAME));
  assert.equal(defaultDataDirName(parent), LEGACY_DATA_DIR_NAME);
  writeFileSync(join(parent, DATA_DIR_NAME, 'mailbox.db'), '');
  assert.throws(() => defaultDataDirName(parent), /mailbox in both .* Nothing was opened, moved or deleted/);
  rmSync(join(parent, LEGACY_DATA_DIR_NAME), { recursive: true, maxRetries: 10 });
  assert.equal(defaultDataDirName(parent), DATA_DIR_NAME);
});

test('the earlier supervisor catalog is accepted and readable before migration', () => {
  const db = legacyCatalog();
  assert.deepEqual({ ...inspectSupervisorCatalog(db) }, { present: true, legacy: true });
  assert.equal(readSupervisorNotices(db, scope).length, 1);
});

test('migration renames incident_key to stall_key inside the authorized write and keeps rows', () => {
  const db = legacyCatalog();
  assert.throws(() => upgradeLegacySupervisorCatalog(db), /open caller transaction/);
  db.exec('BEGIN IMMEDIATE');
  ensureSupervisorCatalogInWrite(db);
  db.exec('COMMIT');
  assert.deepEqual({ ...inspectSupervisorCatalog(db) }, { present: true });
  const fresh = new DatabaseSync(':memory:');
  fresh.exec(SUPERVISOR_CATALOG_DDL);
  assert.equal(tableSql(db), tableSql(fresh));
  assert.deepEqual(db.prepare('SELECT stall_key, state FROM crew_supervision_notices').all().map(r => ({ ...r })),
    [{ stall_key: 'k1', state: 'stalled' }]);
});

test('a rolled-back write leaves the earlier catalog unchanged', () => {
  const db = legacyCatalog();
  db.exec('BEGIN IMMEDIATE');
  ensureSupervisorCatalogInWrite(db);
  db.exec('ROLLBACK');
  assert.equal(inspectSupervisorCatalog(db).legacy, true);
});

test('the stage DDL path upgrades the earlier catalog too', () => {
  const db = legacyCatalog();
  db.exec('BEGIN IMMEDIATE');
  applySupervisorCatalogDDL(db);
  db.exec('COMMIT');
  assert.deepEqual({ ...inspectSupervisorCatalog(db) }, { present: true });
});

test('a reshaped earlier catalog is still refused, not migrated', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(LEGACY_DDL.replace('observed_at INTEGER NOT NULL,', 'observed_at INTEGER NOT NULL, extra TEXT,'));
  assert.throws(() => inspectSupervisorCatalog(db), /does not have the exact supervisor (?:shape|definition)/);
  db.exec('BEGIN IMMEDIATE');
  assert.throws(() => ensureSupervisorCatalogInWrite(db), /Invalid supervisor catalog/);
  db.exec('ROLLBACK');
});

test('peer text cannot forge the current or the pre-rename envelope header', () => {
  assert.equal(quotedPeerBody('[opencrew] a\n  [session-link] b'), '[quoted opencrew] a\n  [quoted session-link] b');
});

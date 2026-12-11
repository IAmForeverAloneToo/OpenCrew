// Independent black-box qualification tests for the Session Crew 0.4
// activation installer: scripts/session-crew-activation-engine.mjs and the
// opt-in activation build of scripts/build-session-crew.mjs.
//
// This file owns only these tests. The engine and the activation builder are
// separate owners under parallel construction; when either side of the frozen
// contract has not landed yet, every affected test skips with an explicit
// "integration gap" reason instead of fabricating or stubbing the missing
// behavior. A skip is never counted as passed or native qualification.
//
// Every fixture is synthetic: a unique fake HOME layout under Temp/opencode,
// the exact 0.3.1 release package rebuilt from the frozen source commit by
// test/messaging/fixtures/crew-v031-package.mjs as the known installation, a
// schema-1 mailbox created by that genuine 0.3.1 package's own runtime, and
// the exact activation package built from the current source. No live plugin,
// mailbox, config, credential, host session or user data source is read or
// changed; nothing here launches the private Windows OpenCode 2.2.5 service
// (that native gate belongs to the orchestrator, not these source tests).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { dirname, join } from 'node:path';import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { buildSessionCrew } from '../../scripts/build-session-crew.mjs';
import { makeCrewRuns } from '../../src/messaging/crew-runs.js';
import { makeRunMode } from '../../src/messaging/run-mode.js';
import { buildV031ReleaseFixture } from './fixtures/crew-v031-package.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ENGINE_PATH = join(REPO_ROOT, 'scripts', 'session-crew-activation-engine.mjs');
const TEMP_BASE = join(process.env.LOCALAPPDATA ?? process.env.TEMP, 'Temp', 'opencode');
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// The frozen v1 mailbox contract: these 16 named tables must already exist for
// the activation installer to accept and adopt the baseline mailbox.
const V1_TABLES = [
  'mail', 'conversations', 'turns', 'workers', 'crew_ask_replies', 'waits',
  'assignments', 'assignment_attempts', 'assignment_reports', 'assignment_reviews',
  'assignment_closures', 'assignment_outbox', 'request_dispatches', 'request_items',
  'request_parts', 'sqlite_sequence',
];
const MARKER_TABLE = 'activation_marker';
const RUN_TABLES = ['crew_runs', 'crew_run_steps', 'crew_run_claims'];
// The five frozen boundaries, in order, each recorded red/green by the engine.
const BOUNDARIES = ['intent', 'baseline-retired', 'code-installed', 'mailbox-committed', 'permit-published'];
const MANAGER = 'ses_activation_manager';

// ------------------------------------------------------------------ helpers

function tempRoot(label) {
  fs.mkdirSync(TEMP_BASE, { recursive: true });
  return fs.mkdtempSync(join(TEMP_BASE, `crew-activation-${label}-`));
}

// node:sqlite returns null-prototype row objects; normalize snapshots so they
// compare cleanly across connections and processes.
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

const sha256OfFile = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function writeFile(file, content) {
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function integrityOf(db) {
  return db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check);
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function rowsOf(db, tables = [...V1_TABLES, MARKER_TABLE]) {
  const rows = {};
  for (const table of tables) rows[table] = plain(db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  return rows;
}

function objectsOf(db, tables = [...V1_TABLES, MARKER_TABLE]) {
  const marks = tables.map(() => '?').join(',');
  return plain(db.prepare(
    `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE tbl_name IN (${marks}) ORDER BY type, name`
  ).all(...tables));
}

function runRowsOf(db) {
  const rows = {};
  for (const table of RUN_TABLES) rows[table] = plain(db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  return rows;
}

function readVersion(mailboxPath) {
  const db = new DatabaseSync(mailboxPath);
  try { db.exec('PRAGMA busy_timeout = 5000'); return db.prepare('PRAGMA user_version').get().user_version; }
  finally { db.close(); }
}

function modeRowOf(mailboxPath) {
  const db = new DatabaseSync(mailboxPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return plain(db.prepare('SELECT id, mode, epoch, updated_at FROM crew_run_mode').all());
  } finally { db.close(); }
}

// The typed mailbox identity the permit pins: decimal strings from bigint stats.
function identityOf(file) {
  const stats = fs.statSync(file, { bigint: true });
  return { dev: stats.dev.toString(), ino: stats.ino.toString() };
}

// Full recursive file map of a directory: relative path (forward slashes) to
// content SHA-256. Directory entries are not tracked; files are.
function fileMap(directory) {
  const map = new Map();
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else map.set(rel, sha256OfFile(full));
    }
  };
  walk(directory, '');
  return map;
}

function containsMap(directory, map) {
  let actual;
  try { actual = fileMap(directory); } catch { return false; }
  for (const [rel, hash] of map) if (actual.get(rel) !== hash) return false;
  return true;
}

function allDirsUnder(root) {
  const dirs = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const full = join(dir, entry.name);
        dirs.push(full);
        walk(full);
      }
    }
  };
  walk(root);
  return dirs;
}

function allFilesUnder(root) {
  const files = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.push(full);
    }
  };
  walk(root);
  return files;
}

// Whole-home tree map: every path (files and directories) to a stable marker.
function treeMap(root) {
  const map = new Map();
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        map.set(rel, 'dir');
        walk(full, rel);
      } else {
        try { map.set(rel, sha256OfFile(full)); } catch { map.set(rel, 'unreadable'); }
      }
    }
  };
  walk(root, '');
  return map;
}

// ------------------------------------------------- parallel-construction gaps

// The activation engine and the activation builder are owned by other lanes.
// Probe both once; missing pieces become explicit per-test skips, never stubs.
let engine = null;
let engineGap = null;
try {
  const module = await import(pathToFileURL(ENGINE_PATH).href);
  if (typeof module.createActivationInstaller === 'function') engine = module;
  else engineGap = 'scripts/session-crew-activation-engine.mjs does not export createActivationInstaller';
} catch (error) {
  engineGap = `scripts/session-crew-activation-engine.mjs is not importable yet (${String(error?.code ?? error?.message ?? error)})`;
}

const probeRoot = tempRoot('probe');
let activation = null;
let builderGap = null;
try {
  const directory = join(probeRoot, 'activation');
  const built = buildSessionCrew(directory, { activation: true });
  const manifest = built.manifest;
  if (manifest.version !== '0.4.0' || manifest.profile !== 'activation-release' ||
      manifest.schemaVersion !== 1 || manifest.mailboxSchemaVersion !== 2) {
    builderGap = 'buildSessionCrew(dest,{activation:true}) does not produce the frozen activation package '
      + `(expected version 0.4.0, profile activation-release, schemaVersion 1, mailboxSchemaVersion 2; `
      + `got version ${String(manifest.version)}, profile ${String(manifest.profile)}, `
      + `schemaVersion ${String(manifest.schemaVersion)}, mailboxSchemaVersion ${String(manifest.mailboxSchemaVersion)})`;
  } else {
    activation = {
      directory,
      manifest,
      manifestSha256: sha256OfFile(join(directory, 'session-crew-manifest.json')),
      // The live tree hash map, including the manifest file itself, which the
      // builder does not self-list.
      liveFiles: new Map([...manifest.files.map(entry => [entry.path, entry.sha256]),
        ['session-crew-manifest.json', sha256OfFile(join(directory, 'session-crew-manifest.json'))]]),
    };
  }
} catch (error) {
  builderGap = `buildSessionCrew(dest,{activation:true}) failed: ${String(error?.message ?? error)}`;
}

// Returns true when the test body must stop because a frozen-contract owner
// has not landed yet; the skip reason names the concrete integration gap.
function contractReady(t) {
  if (engineGap) { t.skip(`integration gap: ${engineGap}`); return false; }
  if (builderGap) { t.skip(`integration gap: ${builderGap}`); return false; }
  return true;
}

// ------------------------------------------------------------ shared fixtures

let v031Root = null;
let v031Promise = null;
function v031() {
  v031Promise ??= (async () => {
    v031Root = tempRoot('v031');
    return buildV031ReleaseFixture(v031Root, join(v031Root, 'release-v031'));
  })();
  return v031Promise;
}

// One genuine, populated schema-1 mailbox, created by the exact 0.3.1 release
// package's own runtime with synthetic rows seeded directly. Every fake HOME
// gets an independent byte copy; no fixture step sleeps.
let seedRoot = null;
let seedPromise = null;
function seededMailbox() {
  seedPromise ??= (async () => {
    const pkg = await v031();
    seedRoot = tempRoot('seed');
    const dataDir = join(seedRoot, 'data');
    const dbPath = join(dataDir, 'mailbox.db');
    const info = {
      id: MANAGER, title: 'activation seed manager', agent: 'build', projectID: 'synthetic-activation',
      directory: seedRoot, location: { directory: seedRoot }, time: { created: 1, updated: 2, idle: 2 },
    };
    const context = {
      location: { directory: seedRoot },
      session: {
        hook() {},
        async get({ sessionID }) { return sessionID === MANAGER ? info : null; },
        async synthetic() {},
      },
      tool: { transform(edit) { edit({ add() {} }); } },
    };
    const priorEnv = process.env.SESSION_LINK_DATA_DIR;
    let plugin;
    try {
      process.env.SESSION_LINK_DATA_DIR = dataDir;
      plugin = await import(pathToFileURL(join(pkg.directory, 'index.js')).href + '?crew-activation-seed');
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
      seedWorker.run('ses_activation_worker_1', 'act-healthy', 'synthetic worker', 'synthetic role', MANAGER, now - 5000, 'active', null, null);
      seedWorker.run('ses_activation_worker_2', 'act-idle', 'synthetic worker', 'synthetic role', MANAGER, now - 4000, 'active', null, null);
      seedWorker.run('ses_activation_worker_3', 'act-retired', 'synthetic worker', 'synthetic role', MANAGER, now - 3000, 'fired', null, now - 2000);
      const seedMail = db.prepare(
        `INSERT INTO mail
           (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title,
            text, reply_to, kind, status, attempts, lease_until, last_error, delivered_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      );
      seedMail.run('mail_seed_delivered', now - 2000, MANAGER, 'build', 'activation seed manager', seedRoot,
        'ses_activation_worker_1', 'act-healthy', 'Synthetic delivered seed mail.', null, 'send', 'delivered', 1, 0, null, now - 1500);
      seedMail.run('mail_seed_pending', now - 1000, 'ses_activation_worker_1', 'build', 'act-healthy', seedRoot,
        MANAGER, 'activation seed manager', 'Synthetic pending seed mail.', null, 'send', 'pending', 0, 0, null, null);
      db.prepare('INSERT INTO waits (waiter, target, started_at, expires_at) VALUES (?,?,?,?)')
        .run('ses_activation_worker_1', MANAGER, now - 7_200_000, now - 3_600_000);
      db.exec('CREATE TABLE activation_marker (id INTEGER PRIMARY KEY, note TEXT NOT NULL)');
      db.prepare('INSERT INTO activation_marker (note) VALUES (?)').run('unrelated row one');
      db.prepare('INSERT INTO activation_marker (note) VALUES (?)').run('unrelated row two');
      db.exec('CREATE VIEW activation_marker_view AS SELECT note FROM activation_marker');
    } finally {
      await dispose();
      db.close();
    }
    assert.equal(fs.existsSync(`${dbPath}-wal`), false, 'the seeded mailbox must be quiesced before it is copied');
    const check = new DatabaseSync(dbPath);
    try {
      assert.equal(check.prepare('PRAGMA user_version').get().user_version, 1);
      assert.deepEqual(integrityOf(check), ['ok']);
      const tables = check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name).sort();
      assert.deepEqual(tables, [...V1_TABLES, MARKER_TABLE].sort(), 'the seed must hold the exact v1 tables plus the marker');
    } finally {
      check.close();
    }
    return dbPath;
  })();
  return seedPromise;
}

// The shared-owner run DDL the activation must reproduce exactly: what the
// current run modules create on a fresh schema-2 mailbox.
let runDdlRoot = null;
let runDdlObjects = null;
function runDdl() {
  if (runDdlObjects) return runDdlObjects;
  runDdlRoot = tempRoot('run-ddl');
  const db = new DatabaseSync(join(runDdlRoot, 'reference.db'));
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
  runDdlObjects = objects;
  return objects;
}

// Windows can briefly retain handles on just-closed SQLite files; retry the
// removal of a directory this run created before giving up.
function removeTempTree(root) {
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  catch { /* a failed assertion may leave a handle open; the base directory stays inspectable */ }
}

after(() => {
  for (const root of [probeRoot, v031Root, seedRoot, runDdlRoot]) {
    if (root) removeTempTree(root);
  }
});

// ----------------------------------------------------------------- fake HOME

// A fresh fake HOME layout: the exact 0.3.1 package as the known installation
// under .config/opencode/plugins/opencode-session-link, a schema-1 mailbox
// under .local/share/opencode/session-link/mailbox.db, unrelated user config,
// skill and native store files that activation must never touch, and the
// engine's durable work path .config/opencode/.session-crew-activation.
async function makeHome(t, label, options = {}) {
  const root = tempRoot(label);
  const home = join(root, 'home');
  const pluginDir = join(home, '.config', 'opencode', 'plugins', 'opencode-session-link');
  const dataDir = join(home, '.local', 'share', 'opencode', 'session-link');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.cpSync((await v031()).directory, pluginDir, { recursive: true });
  if (options.baselineExtra) {
    writeFile(join(pluginDir, options.baselineExtra), 'synthetic preserved legacy extra\n');
  }
  fs.copyFileSync(await seededMailbox(), join(dataDir, 'mailbox.db'));
  writeFile(join(home, '.config', 'opencode', 'opencode.json'), '// synthetic user config sentinel\n');
  writeFile(join(home, '.config', 'opencode', 'skills', 'session-link-manager', 'SKILL.md'), '# synthetic user skill sentinel\n');
  writeFile(join(home, '.local', 'share', 'opencode', 'native-store.db'), 'synthetic native store sentinel bytes');
  t.after(() => removeTempTree(root));
  return {
    root,
    home,
    pluginDir,
    dataDir,
    mailboxPath: join(dataDir, 'mailbox.db'),
    permitPath: join(dataDir, 'activation.json'),
    workDir: join(home, '.config', 'opencode', '.session-crew-activation'),
  };
}

// Snapshot of every guarantee the full activation must preserve: legacy rows
// and schema objects, run work, mailbox identity, the whole home tree and the
// original plugin tree.
function snapshot(ctx, tables = [...V1_TABLES, MARKER_TABLE]) {
  const db = new DatabaseSync(ctx.mailboxPath);
  let state;
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const hasRun = RUN_TABLES.every(table => tableExists(db, table));
    state = {
      rows: rowsOf(db, tables),
      objects: objectsOf(db, tables),
      all: plain(db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all()),
      runRows: hasRun ? runRowsOf(db) : null,
      modeRow: tableExists(db, 'crew_run_mode')
        ? plain(db.prepare('SELECT id, mode, epoch, updated_at FROM crew_run_mode').all())
        : null,
      version: db.prepare('PRAGMA user_version').get().user_version,
    };
  } finally {
    db.close();
  }
  state.identity = identityOf(ctx.mailboxPath);
  state.tree = treeMap(ctx.home);
  state.originalMap = fileMap(ctx.pluginDir);
  return state;
}

function makeInstaller(ctx, overrides = {}) {
  return engine.createActivationInstaller({
    home: ctx.home,
    packageDirectory: overrides.packageDirectory ?? activation.directory,
    expectedManifestSha256: overrides.expectedManifestSha256 ?? activation.manifestSha256,
    assertOffline: overrides.assertOffline ?? (() => true),
    onBoundary: overrides.onBoundary,
  });
}

function approvalOf(plan) {
  if (plan && typeof plan === 'object' && typeof plan.approval === 'string' && plan.approval) return plan.approval;
  if (typeof plan === 'string' && plan) return plan;
  assert.fail(`integration gap: preflight must return the plan digest as "approval"; got ${JSON.stringify(plan)}`);
}

// The boundary recorder normalizes whatever argument shape the engine uses,
// keeps the frozen boundary names with their red/green status, and answers
// first-appearance order and green completion.
function boundaryRecorder() {
  const records = [];
  const normalize = arg => (typeof arg === 'string' ? arg : String(arg?.phase ?? arg?.name ?? arg));
  const statusOf = arg => (arg && typeof arg === 'object' && typeof arg.status === 'string' ? arg.status : null);
  return {
    records,
    firstAppearance: () => {
      const order = [];
      for (const record of records) if (!order.includes(record.name)) order.push(record.name);
      return order;
    },
    greens: () => new Set(records.filter(record => record.status === 'green').map(record => record.name)),
    onBoundary: (name, detail) => { records.push({ name: normalize(name), status: statusOf(detail) }); },
  };
}

function assertProgressive(records) {
  let index = -1;
  for (const record of records) {
    const at = BOUNDARIES.indexOf(record.name);
    assert.ok(at >= 0, `unknown boundary recorded: ${record.name}`);
    assert.ok(at >= index, `recovery went backwards through the phases: ${records.map(item => item.name).join(', ')}`);
    index = at;
  }
}

// The runtime permit: exactly {version:1, planId, packageSha256,
// mailboxIdentity:{dev,ino}} with decimal-string bigint stats and the current
// package manifest SHA, published as a plain file in the canonical
// session-link data directory.
function assertPermit(ctx) {
  assert.equal(fs.lstatSync(ctx.permitPath).isFile(), true, 'the activation permit must be a plain file');
  const permit = JSON.parse(fs.readFileSync(ctx.permitPath, 'utf8'));
  assert.deepEqual(Object.keys(permit).sort(), ['mailboxIdentity', 'packageSha256', 'planId', 'version'],
    'the permit must hold exactly the frozen fields');
  assert.equal(permit.version, 1);
  assert.match(permit.planId, UUID_V4, 'planId must be a UUID');
  assert.equal(permit.packageSha256, activation.manifestSha256, 'packageSha256 must be the current package manifest SHA');
  assert.deepEqual(Object.keys(permit.mailboxIdentity).sort(), ['dev', 'ino']);
  assert.match(permit.mailboxIdentity.dev, /^\d+$/, 'dev must be a decimal bigint string');
  assert.match(permit.mailboxIdentity.ino, /^\d+$/, 'ino must be a decimal bigint string');
  assert.deepEqual(permit.mailboxIdentity, identityOf(ctx.mailboxPath),
    'the permit must pin the adopted mailbox by typed identity');
  return permit;
}

// The retained original 0.3.1 plugin tree, preserved byte-exact somewhere
// inside the canonical roots (discovered by content, not by name).
function findRetainedOriginal(ctx, originalMap) {
  for (const dir of allDirsUnder(ctx.home)) {
    if (dir === ctx.pluginDir) continue;
    if (containsMap(dir, originalMap)) return dir;
  }
  return null;
}

function isSqliteFile(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const header = Buffer.alloc(16);
      return fs.readSync(fd, header, 0, 16, 0) === 16 && header.subarray(0, 15).toString('latin1') === 'SQLite format 3';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

// The retained SQLite online backup of the original v1 mailbox, discovered by
// content anywhere inside the canonical roots except the live mailbox.
function findRetainedMailboxBackup(ctx, v1Rows) {
  const expected = JSON.stringify(v1Rows);
  for (const file of allFilesUnder(ctx.home)) {
    if (file === ctx.mailboxPath || file.startsWith(`${ctx.mailboxPath}-`)) continue;
    if (!isSqliteFile(file)) continue;
    try {
      const db = new DatabaseSync(file);
      try {
        if (db.prepare('PRAGMA user_version').get().user_version !== 1) continue;
        if (JSON.stringify(rowsOf(db)) !== expected) continue;
        return file;
      } finally {
        db.close();
      }
    } catch {
      continue;
    }
  }
  return null;
}

// Activation may change only its three canonical roots inside home: the plugin
// directory (plus retained siblings), the durable work directory, and the
// session-link data directory. User config, skills and the native store must
// survive byte-identical.
function assertHomeConfined(ctx, beforeTree) {
  const afterTree = treeMap(ctx.home);
  const allowed = rel => rel === '.config/opencode/plugins' || rel.startsWith('.config/opencode/plugins/')
    || rel === '.config/opencode/.session-crew-activation' || rel.startsWith('.config/opencode/.session-crew-activation/')
    || rel === '.local/share/opencode/session-link' || rel.startsWith('.local/share/opencode/session-link/');
  for (const rel of new Set([...beforeTree.keys(), ...afterTree.keys()])) {
    if (beforeTree.get(rel) === afterTree.get(rel)) continue;
    assert.ok(allowed(rel), `activation changed a path outside its canonical roots: ${rel}`);
  }
}

// Full data, schema and hash parity of a completed activation, measured
// against a "before" snapshot taken at the moment parity must hold from.
// original (defaults to before) is the pre-activation snapshot whose plugin
// tree and v1 rows the retained originals must match.
function assertFullActivation(ctx, before, original = before) {
  const permit = assertPermit(ctx);

  const db = new DatabaseSync(ctx.mailboxPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
    assert.deepEqual(integrityOf(db), ['ok']);
    assert.deepEqual(rowsOf(db), before.rows, 'every legacy row must be preserved exactly');
    assert.deepEqual(objectsOf(db), before.objects, 'the exact legacy schema objects must be unchanged');
    const beforeAll = new Map(before.all.map(object => [`${object.type}:${object.name}`, object]));
    const afterAll = plain(db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all());
    for (const object of afterAll) {
      const prior = beforeAll.get(`${object.type}:${object.name}`);
      if (prior) assert.equal(object.sql, prior.sql, `existing object ${object.name} must not be rewritten`);
    }
    // The run schema objects must be exactly the shared-owner run DDL, whether
    // they were just added by the activation or already existed.
    const expectedRun = runDdl();
    const runKeys = new Set(expectedRun.map(object => `${object.type}:${object.name}`));
    const runSql = new Map(expectedRun.map(object => [`${object.type}:${object.name}`, object.sql]));
    for (const key of runKeys) {
      assert.ok(afterAll.some(object => `${object.type}:${object.name}` === key),
        `the shared-owner run object ${key} must exist`);
    }
    for (const object of afterAll) {
      const key = `${object.type}:${object.name}`;
      if (runKeys.has(key)) assert.equal(object.sql, runSql.get(key), `run object ${object.name} must match the shared-owner DDL`);
    }
    const unexpected = afterAll
      .filter(object => !beforeAll.has(`${object.type}:${object.name}`) && !runKeys.has(`${object.type}:${object.name}`))
      .map(({ type, name }) => `${type}:${name}`);
    assert.deepEqual(unexpected, [], 'activation must not add schema objects beyond the shared-owner run DDL');
    if (before.runRows === null) {
      for (const table of RUN_TABLES) {
        assert.equal(Number(db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n), 0, `${table} must start empty`);
      }
    } else {
      assert.deepEqual(runRowsOf(db), before.runRows, 'existing run work must be retained, never restored away');
    }
    assert.equal(makeRunMode(db).read().mode, 'paused', 'the activated mailbox must be paused');
  } finally {
    db.close();
  }

  assert.deepEqual(identityOf(ctx.mailboxPath), before.identity, 'the mailbox must be adopted in place, never replaced');
  assert.deepEqual(fileMap(ctx.pluginDir), activation.liveFiles, 'the live plugin tree must be the exact activation package');
  assert.ok(findRetainedOriginal(ctx, original.originalMap), 'the original 0.3.1 plugin tree must be retained');
  assert.ok(findRetainedMailboxBackup(ctx, original.rows), 'a SQLite online backup of the v1 mailbox must be retained');
  assertHomeConfined(ctx, before.tree);
  return permit;
}

// A refused apply may leave the canonical activation work directory (lock or
// journal witnesses) behind for examination; nothing outside it may change.
function assertRefusalChangedNothing(ctx, before) {
  const after = snapshot(ctx);
  const strip = tree => new Map([...tree].filter(([rel]) =>
    rel !== '.config/opencode/.session-crew-activation' && !rel.startsWith('.config/opencode/.session-crew-activation/')));
  assert.deepEqual(strip(after.tree), strip(before.tree),
    'a refused apply must not change anything outside the activation work directory');
  assert.deepEqual(after.rows, before.rows, 'a refused apply must not touch any mailbox row');
  assert.deepEqual(after.objects, before.objects, 'a refused apply must not touch the schema');
  assert.deepEqual(after.identity, before.identity, 'a refused apply must not replace the mailbox file');
  assert.equal(after.version, before.version, 'a refused apply must not change the schema version');
}

// ------------------------------------------------------- forced-exit child

// Test-only wrapper: a separate real process that creates the installer over
// the same fake HOME and calls apply with the parent's approval, exiting with
// a deterministic code the moment the requested boundary is recorded.
const CHILD_SOURCE = String.raw`
const { writeSync } = require('node:fs');
const { pathToFileURL } = require('node:url');
const [enginePath, home, packageDirectory, expectedManifestSha256, approval, exitAfter, exitCodeText] = process.argv.slice(1);
function out(value) { writeSync(1, JSON.stringify(value) + '\n'); }
async function main() {
  const { createActivationInstaller } = await import(pathToFileURL(enginePath).href);
  const normalize = arg => (typeof arg === 'string' ? arg : String(arg && arg.phase ? arg.phase : arg));
  const installer = createActivationInstaller({
    home,
    packageDirectory,
    expectedManifestSha256,
    assertOffline: () => true,
    onBoundary: (...args) => {
      const name = normalize(args[0]);
      const detail = args[1];
      const status = detail && typeof detail === 'object' && typeof detail.status === 'string' ? detail.status : null;
      out({ boundary: name, status });
      if (name === exitAfter && (status === null || status === 'green')) process.exit(Number(exitCodeText));
    },
  });
  const result = await installer.apply({ approval });
  out({ done: true, resultType: typeof result });
}
main().catch(error => { out({ error: String(error && error.message ? error.message : error) }); process.exitCode = 1; });
`;

function childBoundaries(stdout) {
  return String(stdout).split(/\r?\n/).filter(Boolean)
    .map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(record => record && typeof record.boundary === 'string');
}

function firstAppearance(records) {
  const order = [];
  for (const record of records) if (!order.includes(record.boundary)) order.push(record.boundary);
  return order;
}

// ------------------------------------------------------------------- tests

test('the activation build produces the exact frozen activation package', t => {
  if (!contractReady(t)) return;
  const manifest = activation.manifest;
  assert.equal(manifest.version, '0.4.0');
  assert.equal(manifest.profile, 'activation-release');
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.mailboxSchemaVersion, 2);
  assert.ok(manifest.files.every(entry => /^[a-f0-9]{64}$/.test(entry.sha256) && Number.isInteger(entry.bytes)),
    'every packaged file must carry a sha256 and byte size');
  const plainBuild = buildSessionCrew(join(probeRoot, 'plain-dev'));
  assert.equal(plainBuild.manifest.profile, 'release', 'the normal dev package must remain stage-fenced, not activation');
  assert.notEqual(plainBuild.manifest.profile, 'activation-release');
});

test('the activation build refuses the coreOnly combination', t => {
  if (!contractReady(t)) return;
  assert.throws(() => buildSessionCrew(join(probeRoot, 'activation-core'), { activation: true, coreOnly: true }),
    /core|activation/i,
    'activation:true is incompatible with coreOnly and must be refused');
});

test('preflight is read-only and returns the plan digest approval without touching the home', async t => {
  if (!contractReady(t)) return;
  const ctx = await makeHome(t, 'preflight');
  const before = snapshot(ctx);
  const installer = makeInstaller(ctx);
  const approval = approvalOf(await installer.preflight());
  assert.ok(typeof approval === 'string' && approval.length >= 16, 'the plan digest must be a substantial digest');
  assert.deepEqual(snapshot(ctx), before, 'preflight must not change any fixture state');
  assert.equal(fs.existsSync(ctx.permitPath), false, 'preflight must not publish a permit');
  assert.equal(fs.existsSync(ctx.workDir), false, 'read-only preflight must not create the durable work directory');
});

test('apply completes the exact activation with full data, schema and hash parity', async t => {
  if (!contractReady(t)) return;
  const ctx = await makeHome(t, 'apply');
  const before = snapshot(ctx);
  let offlineCalls = 0;
  const checks = {
    'intent': () => {
      assert.deepEqual(fileMap(ctx.pluginDir), before.originalMap, 'intent must be sealed before any code cutover');
      assert.equal(readVersion(ctx.mailboxPath), 1, 'intent must be sealed before any mailbox cutover');
      assert.equal(fs.existsSync(ctx.permitPath), false);
      assert.equal(fs.existsSync(ctx.workDir), true, 'the durable work directory must exist once intent is sealed');
    },
    'baseline-retired': () => {
      assert.equal(containsMap(ctx.pluginDir, before.originalMap), false,
        'the retired baseline must no longer live intact at the canonical plugin path');
      assert.ok(findRetainedOriginal(ctx, before.originalMap), 'the retired original tree must already be retained');
    },
    'code-installed': () => {
      assert.deepEqual(fileMap(ctx.pluginDir), activation.liveFiles, 'the live plugin tree must be the activation package');
      assert.equal(readVersion(ctx.mailboxPath), 1, 'the mailbox must still be v1 before its own boundary');
      assert.equal(fs.existsSync(ctx.permitPath), false);
    },
    'mailbox-committed': () => {
      assert.equal(readVersion(ctx.mailboxPath), 2, 'the adopt must be committed at this boundary');
      assert.equal(modeRowOf(ctx.mailboxPath)[0]?.mode, 'paused', 'the adopted mailbox must be paused');
      assert.equal(fs.existsSync(ctx.permitPath), false, 'the permit must be published only after the mailbox commit');
    },
    'permit-published': () => {
      assertPermit(ctx);
    },
  };
  const recorder = boundaryRecorder();
  const installer = makeInstaller(ctx, {
    assertOffline: () => { offlineCalls += 1; return true; },
    onBoundary: (name, detail) => {
      recorder.onBoundary(name, detail);
      if (detail && typeof detail === 'object' && detail.status === 'green') {
        checks[typeof name === 'string' ? name : String(name?.phase ?? name)]?.();
      }
    },
  });
  const approval = approvalOf(await installer.preflight());
  await installer.apply({ approval });
  assert.deepEqual(recorder.firstAppearance(), BOUNDARIES, 'apply must cross the five frozen boundaries in order');
  assert.deepEqual([...recorder.greens()].sort(), [...BOUNDARIES].sort(),
    'a completed apply must record every boundary green');
  assert.ok(offlineCalls >= 2, `the offline predicate must be established repeatedly (saw ${offlineCalls})`);
  assertFullActivation(ctx, before);
});

test('filesystem aliases of the canonical paths are refused before any change', async t => {
  if (!contractReady(t)) return;
  if (process.platform === 'win32') {
    const ctx = await makeHome(t, 'alias-plugins');
    const outside = join(ctx.root, 'outside-plugins');
    fs.mkdirSync(outside, { recursive: true });
    fs.rmSync(join(ctx.home, '.config', 'opencode', 'plugins'), { recursive: true, force: true });
    let linked = true;
    try { fs.symlinkSync(outside, join(ctx.home, '.config', 'opencode', 'plugins'), 'junction'); }
    catch { linked = false; }
    if (linked) {
      const before = treeMap(ctx.home);
      await assert.rejects(async () => makeInstaller(ctx).preflight(), /link|alias|plain/i,
        'a junctioned plugins directory must be refused');
      assert.deepEqual(treeMap(ctx.home), before);
      assert.deepEqual(fs.readdirSync(outside), [], 'nothing may be written through the alias');
    }
  }
  {
    const ctx = await makeHome(t, 'alias-mailbox');
    const twin = join(ctx.root, 'mailbox-twin.db');
    fs.copyFileSync(ctx.mailboxPath, twin);
    fs.unlinkSync(ctx.mailboxPath);
    fs.linkSync(twin, ctx.mailboxPath);
    const before = treeMap(ctx.home);
    await assert.rejects(async () => makeInstaller(ctx).preflight(), /link|alias|plain|unsafe/i,
      'a hard-linked mailbox must be refused as an unsafe alias');
    assert.deepEqual(treeMap(ctx.home), before);
    assert.equal(sha256OfFile(twin), sha256OfFile(ctx.mailboxPath), 'the aliased bytes must be untouched');
  }
});

test('invalid artifacts, baselines and mailboxes are refused before any change', async t => {
  if (!contractReady(t)) return;
  const cases = [
    {
      label: 'wrong-manifest-sha',
      async setup(ctx) { return { expectedManifestSha256: '0'.repeat(64) }; },
    },
    {
      label: 'tampered-package',
      async setup(ctx) {
        const copy = join(ctx.root, 'tampered-package');
        fs.cpSync(activation.directory, copy, { recursive: true });
        fs.appendFileSync(join(copy, 'dist', 'assignments.js'), '// synthetic tamper\n');
        return { packageDirectory: copy };
      },
    },
    {
      label: 'unlisted-package-file',
      async setup(ctx) {
        const copy = join(ctx.root, 'extra-package');
        fs.cpSync(activation.directory, copy, { recursive: true });
        writeFile(join(copy, 'unlisted.mjs'), 'not qualified\n');
        return { packageDirectory: copy };
      },
    },
    {
      label: 'missing-baseline-file',
      async setup(ctx) {
        fs.rmSync(join(ctx.pluginDir, 'dist', 'requests.js'));
        return {};
      },
    },
    {
      label: 'drifted-baseline-file',
      async setup(ctx) {
        fs.appendFileSync(join(ctx.pluginDir, 'dist', 'requests.js'), '// synthetic drift\n');
        return {};
      },
    },
    {
      label: 'wrong-mailbox-version',
      async setup(ctx) {
        const db = new DatabaseSync(ctx.mailboxPath);
        db.exec('PRAGMA user_version = 0');
        db.close();
        return {};
      },
    },
    {
      label: 'active-wait-in-flight',
      // An active blocking wait means the baseline is not quiescent; the
      // offline activation must refuse it before any change.
      expectPreflightRefusal: /wait|quiesc|in.?flight/i,
      async setup(ctx) {
        const db = new DatabaseSync(ctx.mailboxPath);
        db.prepare('INSERT INTO waits (waiter, target, started_at, expires_at) VALUES (?,?,?,?)')
          .run('ses_activation_worker_2', MANAGER, Date.now() - 1000, Date.now() + 3_600_000);
        db.close();
        return {};
      },
    },
    {
      label: 'incomplete-mailbox',
      tables: [...V1_TABLES.filter(table => table !== 'request_parts'), MARKER_TABLE],
      async setup(ctx) {
        const db = new DatabaseSync(ctx.mailboxPath);
        db.exec('DROP TABLE request_parts');
        db.close();
        return {};
      },
    },
  ];
  for (const { label, setup, tables, expectPreflightRefusal } of cases) {
    const ctx = await makeHome(t, `invalid-${label}`);
    const overrides = await setup(ctx);
    const before = snapshot(ctx, tables);
    const installer = makeInstaller(ctx, overrides);
    if (expectPreflightRefusal) {
      await assert.rejects(async () => installer.preflight(), expectPreflightRefusal,
        `preflight must refuse the ${label} case before any change`);
    } else {
      let approval = null;
      try { approval = approvalOf(await installer.preflight()); } catch { /* refused at preflight */ }
      if (approval !== null) {
        await assert.rejects(() => installer.apply({ approval }), undefined, `apply must refuse the ${label} case`);
      }
    }
    assert.deepEqual(snapshot(ctx, tables), before, `the refused ${label} case must change nothing`);
    assert.equal(fs.existsSync(ctx.permitPath), false, 'no permit may be published by a refused plan');
  }
});

test('the offline guard refuses apply and never poisons the mailbox', async t => {
  if (!contractReady(t)) return;
  {
    const ctx = await makeHome(t, 'offline-first');
    const before = snapshot(ctx);
    const installer = makeInstaller(ctx, {
      assertOffline: () => { throw new Error('SYNTHETIC offline predicate refused'); },
    });
    const approval = approvalOf(await installer.preflight());
    await assert.rejects(() => installer.apply({ approval }));
    assertRefusalChangedNothing(ctx, before);
    await makeInstaller(ctx).apply({ approval });
    assertFullActivation(ctx, before);
  }
  {
    // The offline predicate is lost only after the intent is sealed, so the
    // interruption is genuinely mid-flight; the same approval must then
    // continue safe forward to the exact completed activation.
    const ctx = await makeHome(t, 'offline-midflight');
    const before = snapshot(ctx);
    let lost = false;
    const installer = makeInstaller(ctx, {
      assertOffline: () => {
        if (fs.existsSync(join(ctx.workDir, 'intent.json'))) lost = true;
        if (lost) throw new Error('SYNTHETIC offline predicate lost mid-flight');
      },
    });
    const approval = approvalOf(await installer.preflight());
    await assert.rejects(() => installer.apply({ approval }));
    assert.equal(readVersion(ctx.mailboxPath), 1, 'an interrupted activation must not have adopted the mailbox');
    assert.equal(fs.existsSync(ctx.permitPath), false, 'an interrupted activation must not have published the permit');
    await makeInstaller(ctx).recover({ approval });
    assertFullActivation(ctx, before);
  }
});

test('stale or foreign approvals are refused without any change', async t => {
  if (!contractReady(t)) return;
  {
    const ctx = await makeHome(t, 'stale-garbage');
    const before = snapshot(ctx);
    const installer = makeInstaller(ctx);
    approvalOf(await installer.preflight());
    await assert.rejects(() => installer.apply({ approval: 'synthetic-stale-approval' }));
    assertRefusalChangedNothing(ctx, before);
    assert.equal(fs.existsSync(ctx.permitPath), false);
  }
  {
    const homeA = await makeHome(t, 'stale-cross-a');
    const homeB = await makeHome(t, 'stale-cross-b');
    const before = snapshot(homeA);
    const foreignApproval = approvalOf(await makeInstaller(homeB).preflight());
    await assert.rejects(() => makeInstaller(homeA).apply({ approval: foreignApproval }),
      undefined, 'an approval minted for a different home must be refused as stale');
    assertRefusalChangedNothing(homeA, before);
    assert.equal(fs.existsSync(homeA.permitPath), false);
  }
  {
    const ctx = await makeHome(t, 'stale-drift');
    const installer = makeInstaller(ctx);
    const approval = approvalOf(await installer.preflight());
    fs.appendFileSync(join(ctx.pluginDir, 'dist', 'requests.js'), '// synthetic drift after preflight\n');
    await assert.rejects(() => installer.apply({ approval }),
      undefined, 'apply must re-read the full baseline hashes and refuse a drifted plan');
    assert.equal(readVersion(ctx.mailboxPath), 1);
    assert.equal(fs.existsSync(ctx.permitPath), false);
  }
  {
    const ctx = await makeHome(t, 'stale-reapply');
    const installer = makeInstaller(ctx);
    const approval = approvalOf(await installer.preflight());
    await installer.apply({ approval });
    const after = snapshot(ctx);
    const permit = assertPermit(ctx);
    await assert.rejects(() => installer.apply({ approval }),
      undefined, 'a completed plan must never be applied again');
    await assert.rejects(() => makeInstaller(ctx).apply({ approval }));
    assert.deepEqual(snapshot(ctx), after, 'the refused re-apply must change nothing');
    assert.deepEqual(assertPermit(ctx), permit, 'the published permit must be untouched');
  }
});

test('explicit child process exits after each recorded boundary recover safely forward', async t => {
  if (!contractReady(t)) return;
  const crashChecks = {
    'intent': ctx => {
      assert.equal(readVersion(ctx.mailboxPath), 1);
      assert.equal(fs.existsSync(ctx.permitPath), false);
      assert.equal(fs.existsSync(ctx.workDir), true, 'the sealed intent must survive the crash');
    },
    'baseline-retired': (ctx, before) => {
      assert.equal(containsMap(ctx.pluginDir, before.originalMap), false);
      assert.ok(findRetainedOriginal(ctx, before.originalMap), 'the retired original must already be retained');
    },
    'code-installed': ctx => {
      assert.deepEqual(fileMap(ctx.pluginDir), activation.liveFiles,
        'the code-installed crash state must hold the activation package at the canonical plugin path');
      assert.equal(readVersion(ctx.mailboxPath), 1, 'the mailbox must not be adopted before its boundary');
      assert.equal(fs.existsSync(ctx.permitPath), false);
    },
    'mailbox-committed': (ctx, before) => {
      assert.equal(readVersion(ctx.mailboxPath), 2);
      const mode = modeRowOf(ctx.mailboxPath);
      assert.equal(mode[0]?.mode, 'paused');
      assert.equal(fs.existsSync(ctx.permitPath), false, 'the permit must not exist before its own boundary');
      assert.deepEqual(identityOf(ctx.mailboxPath), before.identity);
      return mode[0].epoch;
    },
    'permit-published': ctx => {
      assertPermit(ctx);
    },
  };
  for (let index = 0; index < BOUNDARIES.length; index++) {
    const boundary = BOUNDARIES[index];
    const exitCode = 81 + index;
    const ctx = await makeHome(t, `exit-${index}-${boundary}`);
    const approval = approvalOf(await makeInstaller(ctx).preflight());
    const before = snapshot(ctx);

    const child = spawnSync(process.execPath,
      ['-e', CHILD_SOURCE, ENGINE_PATH, ctx.home, activation.directory, activation.manifestSha256, approval, boundary, String(exitCode)],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 120_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    assert.ok(!child.error, `the ${boundary} child failed to launch: ${child.error}`);
    assert.equal(child.status, exitCode,
      `the child must exit with ${exitCode} right after ${boundary}; stdout: ${child.stdout}; stderr: ${child.stderr}`);
    const records = childBoundaries(child.stdout);
    assert.deepEqual(firstAppearance(records), BOUNDARIES.slice(0, index + 1),
      `the dying child must have crossed exactly the boundary prefix up to ${boundary}`);
    assert.equal(records[records.length - 1].boundary, boundary, `the last record must be the ${boundary} exit boundary`);
    assert.ok(records[records.length - 1].status === null || records[records.length - 1].status === 'green',
      `the deterministic exit must sit at the green edge of ${boundary}`);

    const crashedEpoch = crashChecks[boundary]?.(ctx, before);
    const recorder = boundaryRecorder();
    await makeInstaller(ctx, { onBoundary: recorder.onBoundary }).recover({ approval });
    assertProgressive(recorder.records);
    if (boundary === 'mailbox-committed') {
      assert.equal(modeRowOf(ctx.mailboxPath)[0]?.mode, 'paused');
      assert.equal(modeRowOf(ctx.mailboxPath)[0]?.epoch, crashedEpoch,
        'recovery must never re-adopt the committed mailbox or churn its epoch');
    }
    assertFullActivation(ctx, before);
  }
});

test('an unlisted baseline file is refused as an inexact known installation', async t => {
  if (!contractReady(t)) return;
  const ctx = await makeHome(t, 'baseline-extra', { baselineExtra: 'dist/index.js.bak-pre-activation-20261127' });
  const before = snapshot(ctx);
  const installer = makeInstaller(ctx);
  await assert.rejects(async () => installer.preflight(), /unlisted|inventory/i,
    'the known installation must be the exact 0.3.1 inventory, with no extra files');
  assert.deepEqual(snapshot(ctx), before, 'the refused preflight must change nothing');
  assert.equal(fs.existsSync(ctx.permitPath), false);
});

test('historical backup files are bound to approval, archived unchanged, and never installed as active code', async t => {
  if (!contractReady(t)) return;
  const ctx = await makeHome(t, 'known-archives');
  const paths = ['dist/index.js.bak-pre-audit-20261118', 'dist/index.js.bak-pre-round2-20261118'];
  for (const [index, name] of paths.entries()) writeFile(join(ctx.pluginDir, name), `synthetic archive ${index}\n`);
  const installer = makeInstaller(ctx);
  const first = await installer.preflight();
  assert.deepEqual(first.baseline.plugin.archiveExtras.map(entry => entry.path), paths);
  fs.appendFileSync(join(ctx.pluginDir, paths[0]), 'new archived bytes\n');
  const before = snapshot(ctx);
  await assert.rejects(installer.apply({ approval: first.approval }), { code: 'ACTIVATION_APPROVAL_MISMATCH' });
  assert.deepEqual(snapshot(ctx), before);
  const accepted = await installer.preflight();
  assert.notEqual(accepted.approval, first.approval);
  const installed = await installer.apply({ approval: accepted.approval });
  for (const entry of accepted.baseline.plugin.archiveExtras) {
    assert.equal(sha256OfFile(join(installed.retained, entry.path)), entry.sha256);
    assert(!fs.existsSync(join(ctx.pluginDir, entry.path)));
  }
  assertFullActivation(ctx, before);
});

test('changed activation package bytes after preflight are refused before retiring the baseline', async t => {
  if (!contractReady(t)) return;
  const ctx = await makeHome(t, 'candidate-drift-after-preflight');
  const copy = join(ctx.root, 'candidate-copy');
  fs.cpSync(activation.directory, copy, { recursive: true });
  const installer = makeInstaller(ctx, { packageDirectory: copy });
  const { approval } = await installer.preflight();
  const before = snapshot(ctx);
  fs.appendFileSync(join(copy, 'README.md'), 'synthetic package drift');
  await assert.rejects(installer.apply({ approval }), /bytes do not match the manifest/);
  assert.deepEqual(snapshot(ctx), before);
  assert(!fs.existsSync(ctx.permitPath));
});

test('a supported catalog in non-WAL mode is refused before baseline retirement', async t => {
  if (!contractReady(t)) return;
  const ctx = await makeHome(t, 'non-wal-baseline');
  const installer = makeInstaller(ctx);
  const { approval } = await installer.preflight();
  const db = new DatabaseSync(ctx.mailboxPath);
  try { assert.equal(db.prepare('PRAGMA main.journal_mode=DELETE').get().journal_mode, 'delete'); }
  finally { db.close(); }
  const before = snapshot(ctx);
  await assert.rejects(async () => installer.preflight(), /already be in WAL mode/);
  await assert.rejects(installer.apply({ approval }), /already be in WAL mode/);
  assert.deepEqual(snapshot(ctx), before);
  assert(!fs.existsSync(ctx.permitPath));
  assert(!fs.existsSync(ctx.workDir));
});

test('post-permit recovery pauses and preserves new generic and run work without resend or restoration', async t => {
  if (!contractReady(t)) return;
  const ctx = await makeHome(t, 'post-work');
  const before = snapshot(ctx);
  const applyRecorder = boundaryRecorder();
  const installer = makeInstaller(ctx, { onBoundary: applyRecorder.onBoundary });
  const approval = approvalOf(await installer.preflight());
  await installer.apply({ approval });
  assert.deepEqual(applyRecorder.firstAppearance(), BOUNDARIES);
  assert.deepEqual([...applyRecorder.greens()].sort(), [...BOUNDARIES].sort());
  const firstPermit = assertPermit(ctx);

  // New generic mail and run work created after the activation completed.
  const db = new DatabaseSync(ctx.mailboxPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare(
      `INSERT INTO mail
         (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title,
          text, reply_to, kind, status, attempts, lease_until, last_error, delivered_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run('mail_post_permit', Date.now(), MANAGER, 'build', 'activation manager', ctx.root,
      'ses_activation_worker_1', 'act-healthy', 'Synthetic post-permit generic mail.', null, 'send', 'delivered', 1, 0, null, Date.now());
    const mode = makeRunMode(db);
    mode.set('active');
    const start = makeCrewRuns({
      db,
      runMode: mode,
      assignmentAdapter: {
        checkWorkers: async () => ({ ok: true }),
        submit: async () => ({}),
        lookup: async () => null,
      },
    }).tools.find(tool => tool.name === 'session_link_run_start');
    await start.execute({
      brief: 'Synthetic post-permit run brief.',
      idempotency_key: 'activation-post-work',
      workers: [
        { worker: 'ses_activation_worker_1', output: 'alpha' },
        { worker: 'ses_activation_worker_2', output: 'beta' },
        { worker: 'ses_activation_worker_3', output: 'gamma' },
      ],
    }, { sessionID: MANAGER, agent: 'build', id: 'call_post_work', messageID: 'msg_post_work' });
    assert.equal(makeRunMode(db).read().mode, 'active');
  } finally {
    db.close();
  }

  const afterWork = snapshot(ctx);
  assert.equal(afterWork.modeRow[0]?.mode, 'active');

  const recoverRecorder = boundaryRecorder();
  await makeInstaller(ctx, { onBoundary: recoverRecorder.onBoundary }).recover({ approval });
  assertProgressive(recoverRecorder.records);
  const permit = assertFullActivation(ctx, afterWork, before);
  assert.deepEqual(permit, firstPermit, 'recovery must keep the exact same published permit');
  assert.notDeepEqual(fileMap(ctx.pluginDir), before.originalMap,
    'recovery must never restore the original plugin tree over the activation');
  assert.ok(findRetainedOriginal(ctx, before.originalMap), 'the retained original must still exist untouched');
});

test('a byte-identical mailbox copy cannot replace the adopted typed identity', async t => {
  if (!contractReady(t)) return;
  const ctx = await makeHome(t, 'identity-swap');
  const installer = makeInstaller(ctx);
  const approval = approvalOf(await installer.preflight());
  await installer.apply({ approval });
  const permit = assertPermit(ctx);
  const before = snapshot(ctx);
  const mailboxHash = sha256OfFile(ctx.mailboxPath);

  const copied = join(ctx.root, 'mailbox-copy.db');
  fs.copyFileSync(ctx.mailboxPath, copied);
  const copiedIdentity = identityOf(copied);
  fs.unlinkSync(ctx.mailboxPath);
  fs.renameSync(copied, ctx.mailboxPath);
  assert.equal(sha256OfFile(ctx.mailboxPath), mailboxHash, 'the swapped file must carry the same bytes');
  assert.deepEqual(identityOf(ctx.mailboxPath), copiedIdentity);
  assert.notDeepEqual(identityOf(ctx.mailboxPath), permit.mailboxIdentity,
    'control: identical bytes under a new file must yield a different typed identity');

  await assert.rejects(() => makeInstaller(ctx).recover({ approval }),
    undefined, 'recovery must refuse a mailbox whose typed identity no longer matches the permit');
  assert.deepEqual(identityOf(ctx.mailboxPath), copiedIdentity, 'the engine must not blindly overwrite the swapped file');
  assert.deepEqual(JSON.parse(fs.readFileSync(ctx.permitPath, 'utf8')), permit, 'the permit must not be rewritten');
  assert.equal(readVersion(ctx.mailboxPath), 2, 'the swapped mailbox content must be left as-is');
});

// Focused supervision-cutover engine tests (deepwork crew-supervision-release,
// phase 2 engine lane): the offline cutover factory in
// scripts/session-crew-supervision-cutover.mjs against synthetic fixtures.
//
// All fixtures are synthetic and live under the approved Temp/opencode base.
// Real-file cases use the owned exact mkdtemp helper with the required
// sc-activation-qualification-* ancestry; the genuine 0.4.0 activation
// release is rebuilt byte-exact from its qualified source commit so the
// baseline manifest hashes to the frozen 4c79161f... digest. The real
// default home is never touched.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import {
  BASELINE_0_4, SupervisionEngineError, createSupervisionCutover,
} from '../../scripts/session-crew-supervision-cutover.mjs';
import { SUPERVISION_BASELINE_MANIFEST_SHA256, SUPERVISION_RELEASE_NAME } from '../../src/messaging/supervision-release-guard.js';
import { fingerprintMailbox } from '../../scripts/session-crew-mailbox-fingerprint.mjs';
import { makeRunMode } from '../../src/messaging/run-mode.js';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const sha256 = value => createHash('sha256').update(value).digest('hex');
const fileDigest = file => sha256(readFileSync(file));
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const tempBase = () => join(process.env.LOCALAPPDATA || tmpdir(), ...(process.env.LOCALAPPDATA ? ['Temp', 'opencode'] : ['opencode']));

// The exact qualified 0.4.0 activation release source commit; rebuilding its
// activation package reproduces the frozen baseline manifest digest.
const V040_COMMIT = '74fd606d8d176dda4249b23e8c5090611345b949';
const WORKER = 'ses_sc_engine_worker';
const MANAGER = 'ses_sc_engine_manager';

function removeTempTree(root) {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  catch { /* a failed assertion may leave a handle open; the base stays inspectable */ }
}

// The owned exact mkdtemp helper: only the approved
// Temp/opencode/sc-activation-qualification-[A-Za-z0-9]+ fixture roots.
function qualificationRoot(t) {
  mkdirSync(tempBase(), { recursive: true });
  const root = mkdtempSync(join(tempBase(), 'sc-activation-qualification-'));
  assert.match(dirname(root).replace(/\\/g, '/'), /\/opencode$/, 'the qualification fixture root must live under the approved opencode base');
  t.after(() => removeTempTree(root));
  return root;
}

function identityOf(file) {
  const stat = lstatSync(file, { bigint: true });
  assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n, `${file} must be one plain file for identity`);
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

function withDb(file, run, { readOnly = false } = {}) {
  const db = new DatabaseSync(file, { readOnly });
  try { db.exec('PRAGMA busy_timeout=5000'); return run(db); } finally { db.close(); }
}

// A writable fixture step that settles the mailbox again: checkpoint and no
// leftover sidecars, exactly like the native qualification fixtures.
function settleMailbox(file) {
  withDb(file, db => {
    const before = fingerprintMailbox(db);
    assert.equal(db.prepare('PRAGMA main.wal_checkpoint(TRUNCATE)').get().busy, 0);
    assert.deepEqual(fingerprintMailbox(db), before);
  });
  for (const suffix of ['-wal', '-shm', '-journal']) {
    assert.equal(existsSync(file + suffix), false, `the settled mailbox must not keep a ${suffix} sidecar`);
  }
}

// ----------------------------------------------------------------- fixtures

// The genuine 0.4.0 activation release, byte-exact, from its qualified source
// commit. The manifest digest must equal the frozen baseline pin.
let v040Promise = null;
let v040Root = null;
function v040() {
  v040Promise ??= (async () => {
    mkdirSync(tempBase(), { recursive: true });
    v040Root = mkdtempSync(join(tempBase(), 'sc-engine-v040-'));
    const isolated = join(v040Root, 'source-v040');
    const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: REPO, windowsHide: true });
    const files = git('ls-tree', '-r', '--name-only', V040_COMMIT, '--', 'src/messaging').toString('utf8').split(/\r?\n/)
      .filter(name => /^src\/messaging\/[a-z0-9-]+\.(?:js|cjs)$/.test(name));
    for (const rel of ['LICENSE', 'skills/session-link-manager/SKILL.md', 'docs/session-crew-activation-installer.md', 'scripts/build-session-crew.mjs', ...files]) {
      const file = join(isolated, rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, git('show', `${V040_COMMIT}:${rel}`), { flag: 'wx' });
    }
    const { buildSessionCrew } = await import(pathToFileURL(join(isolated, 'scripts/build-session-crew.mjs')).href);
    const built = buildSessionCrew(join(v040Root, 'package-040'), { activation: true });
    const digest = fileDigest(join(built.directory, 'session-crew-manifest.json'));
    assert.equal(digest, SUPERVISION_BASELINE_MANIFEST_SHA256, 'the rebuilt 0.4 package must hash to the frozen baseline manifest');
    assert.equal(built.manifest.version, '0.4.0');
    assert.equal(built.manifest.profile, 'activation-release');
    return { ...built, manifestSha256: digest };
  })();
  return v040Promise;
}

// One genuine, populated schema-2 mailbox created by the current development
// runtime (the same lineage the 0.4 activation adoption produced), seeded
// with synthetic core rows. Every case home gets an independent byte copy.
let templatePromise = null;
let templateRoot = null;
function templateMailbox() {
  templatePromise ??= (async () => {
    mkdirSync(tempBase(), { recursive: true });
    templateRoot = mkdtempSync(join(tempBase(), 'sc-engine-template-'));
    const home = join(templateRoot, 'home');
    mkdirSync(home);
    const dataDir = join(home, '.local', 'share', 'opencode', 'session-link');
    const dbPath = join(dataDir, 'mailbox.db');
    const priorProfile = process.env.USERPROFILE;
    const priorHome = process.env.HOME;
    process.env.USERPROFILE = home;
    if (priorHome !== undefined) process.env.HOME = home;
    try {
      const server = await import(pathToFileURL(join(REPO, 'src/messaging/server.js')).href + `?sc-engine-template=${Math.random()}`);
      const context = {
        location: { directory: templateRoot },
        session: { hook() {}, async get() { return null; }, async synthetic() {} },
        tool: { transform(edit) { edit({ add() {} }); } },
      };
      const dispose = await server.setup(context);
      await dispose();
    } finally {
      if (priorProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = priorProfile;
      if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome;
    }
    assert(existsSync(dbPath), 'the development runtime must have created the schema-2 template mailbox');
    const now = Date.now();
    withDb(dbPath, db => {
      makeRunMode(db, { initialize: true });
      db.prepare(
        `INSERT INTO workers (session_id, name, title, role, manager, hired_at, status, last_task_at, fired_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      ).run(WORKER, 'sc-engine', 'synthetic supervision fixture worker', 'synthetic role', MANAGER, now - 5000, 'active', null, null);
      db.prepare(
        `INSERT INTO mail
           (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title,
            text, reply_to, kind, status, attempts, lease_until, last_error, delivered_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run('mail_sc_seed_delivered', now - 4000, MANAGER, 'build', 'supervision fixture manager', templateRoot,
        WORKER, 'sc-engine', 'Synthetic delivered seed mail.', null, 'send', 'delivered', 1, 0, null, now - 3500);
      db.prepare(
        `INSERT INTO mail
           (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title,
            text, reply_to, kind, status, attempts, lease_until, last_error, delivered_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run('mail_sc_seed_terminal', now - 3000, WORKER, 'build', 'sc-engine', templateRoot,
        MANAGER, 'supervision fixture manager', 'Synthetic retained terminal mail.', null, 'send', 'failed', 1, 0, null, null);
      db.prepare('INSERT INTO waits (waiter, target, started_at, expires_at) VALUES (?,?,?,?)')
        .run(WORKER, MANAGER, now - 7_200_000, now - 3_600_000);
      db.prepare(
        `INSERT INTO assignments (id, manager_session, worker_session, worker_name, text, status, current_attempt_id, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      ).run('assign_sc_seed', MANAGER, WORKER, 'sc-engine', 'Synthetic seeded assignment.', 'assigned', 'attempt_sc_seed', now - 2000, now - 2000);
      db.prepare(
        `INSERT INTO assignment_reports (id, attempt_id, assignment_id, worker_session, state, text, applied, idempotency_source, idempotency_key, payload_hash, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      ).run('report_sc_seed', 'attempt_sc_seed', 'assign_sc_seed', WORKER, 'submitted', 'Synthetic seeded report.', 0,
        'test:message_id', 'report_sc_seed', sha256('report_sc_seed'), now - 1500);
    });
    settleMailbox(dbPath);
    withDb(dbPath, db => {
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
      assert.equal(makeRunMode(db).read().mode, 'paused');
    }, { readOnly: true });
    return dbPath;
  })();
  return templatePromise;
}

// The synthetic supervision candidate: the exact 0.4 release bytes with a
// bumped package.json and one additional dist file, listed by a fresh
// manifest pinning the frozen candidate fields (0.5.0-rc.1, profile
// supervision-cutover-qualification, manifest schema 2, mailbox schema 2).
let candidatePromise = null;
let candidateRoot = null;
function candidatePackage() {
  candidatePromise ??= (async () => {
    const v4 = await v040();
    candidateRoot = mkdtempSync(join(tempBase(), 'sc-engine-candidate-'));
    const dir = join(candidateRoot, 'candidate');
    cpSync(v4.directory, dir, { recursive: true });
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    pkg.version = '0.5.0-rc.1';
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
    writeFileSync(join(dir, 'dist', 'supervision-release-guard.js'), '// synthetic supervision cutover candidate bytes\n');
    const files = [];
    const walk = rel => {
      for (const entry of readdirSync(join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const child = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(child);
        else files.push(child);
      }
    };
    walk('');
    const manifest = {
      displayName: 'Session Crew',
      pluginID: 'opencode-session-link',
      version: '0.5.0-rc.1',
      schemaVersion: 2,
      mailboxSchemaVersion: 2,
      profile: 'supervision-cutover-qualification',
      files: files.filter(name => name !== 'session-crew-manifest.json').map(name => {
        const bytes = readFileSync(join(dir, name));
        return { path: name, sha256: sha256(bytes), bytes: bytes.length };
      }),
    };
    writeFileSync(join(dir, 'session-crew-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    return { directory: dir, manifestSha256: fileDigest(join(dir, 'session-crew-manifest.json')) };
  })();
  return candidatePromise;
}

// A fresh case home in its own qualification fixture root: the exact 0.4
// plugin tree, a settled seeded schema-2 mailbox, a valid original
// activation.json binding it, and the candidate package copied under the
// same fixture root (never inside the home).
async function makeHome(t) {
  const root = qualificationRoot(t);
  const home = join(root, 'home');
  const dataDir = join(home, '.local', 'share', 'opencode', 'session-link');
  const pluginDir = join(home, '.config', 'opencode', 'plugins', 'opencode-session-link');
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'mailbox.db');
  copyFileSync(await templateMailbox(), dbPath);
  cpSync((await v040()).directory, pluginDir, { recursive: true });
  const candidate = await candidatePackage();
  const packageDir = join(root, 'candidate');
  cpSync(candidate.directory, packageDir, { recursive: true });
  writeFileSync(join(dataDir, 'activation.json'), JSON.stringify({
    version: 1,
    planId: randomUUID(),
    packageSha256: SUPERVISION_BASELINE_MANIFEST_SHA256,
    mailboxIdentity: identityOf(dbPath),
  }));
  return {
    root, home, dataDir, pluginDir, dbPath,
    permitPath: join(dataDir, 'activation.json'),
    markerPath: join(dataDir, SUPERVISION_RELEASE_NAME),
    workDir: join(home, '.config', 'opencode', '.session-crew-supervision'),
    packageDir,
    manifestSha256: candidate.manifestSha256,
  };
}

function engine(ctx, overrides = {}) {
  return createSupervisionCutover({
    home: ctx.home,
    packageDirectory: overrides.packageDirectory ?? ctx.packageDir,
    expectedManifestSha256: overrides.expectedManifestSha256 ?? ctx.manifestSha256,
    assertOffline: overrides.assertOffline ?? (() => true),
    onBoundary: overrides.onBoundary,
  });
}

function assertRefused(promise, code) {
  return assert.rejects(promise, error => error instanceof SupervisionEngineError && error.code === code);
}

function assertRefusedSync(call, code) {
  assert.throws(call, error => error instanceof SupervisionEngineError && error.code === code);
}

function boundaryRecorder() {
  const records = [];
  return {
    records,
    firstAppearance: () => {
      const order = [];
      for (const record of records) if (!order.includes(record.name)) order.push(record.name);
      return order;
    },
    onBoundary: (name, record) => { records.push({ name, status: record.status }); },
  };
}

function crashAt(boundary, status) {
  return (name, record) => {
    if (name === boundary && record.status === status) throw new Error(`deterministic crash at ${boundary} ${status}`);
  };
}

const manifestDigestAt = dir => fileDigest(join(dir, 'session-crew-manifest.json'));
const pluginState = ctx => {
  if (!existsSync(ctx.pluginDir)) return 'absent';
  const digest = manifestDigestAt(ctx.pluginDir);
  if (digest === SUPERVISION_BASELINE_MANIFEST_SHA256) return 'baseline';
  if (digest === ctx.manifestSha256) return 'candidate';
  return 'unknown';
};

function assertMarkerShape(ctx, planId) {
  const marker = JSON.parse(readFileSync(ctx.markerPath, 'utf8'));
  assert.deepEqual(Object.keys(marker).sort(),
    ['baselineManifestSha256', 'mailboxIdentity', 'packageSha256', 'planId', 'version'],
    'the supervision marker must hold exactly the frozen fields');
  assert.equal(marker.version, 1);
  assert.match(marker.planId, UUID_V4, 'planId must be a UUID v4');
  assert.equal(marker.packageSha256, ctx.manifestSha256);
  assert.equal(marker.baselineManifestSha256, SUPERVISION_BASELINE_MANIFEST_SHA256);
  assert.deepEqual(marker.mailboxIdentity, identityOf(ctx.dbPath));
  if (planId !== undefined) assert.equal(marker.planId, planId);
  return marker;
}

// The mailbox was never written: same identity, same raw bytes, same logical
// fingerprint and unchanged schema and run policy.
function assertMailboxUntouched(ctx, before) {
  assert.deepEqual(identityOf(ctx.dbPath), before.identity, 'the mailbox must keep its exact file identity');
  assert.equal(fileDigest(ctx.dbPath), before.digest, 'the mailbox file bytes must be byte-identical');
  withDb(ctx.dbPath, db => {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
    assert.equal(makeRunMode(db).read().mode, 'paused');
    assert.equal(JSON.stringify(fingerprintMailbox(db)), JSON.stringify(before.fingerprint));
  }, { readOnly: true });
}

function mailboxSnapshot(ctx) {
  const snapshot = withDb(ctx.dbPath, db => fingerprintMailbox(db), { readOnly: true });
  return { identity: identityOf(ctx.dbPath), digest: fileDigest(ctx.dbPath), fingerprint: snapshot };
}

after(() => {
  for (const root of [v040Root, candidateRoot, templateRoot]) {
    if (root) removeTempTree(root);
  }
});

// ------------------------------------------------------------- factory guard

test('the owned fixture helper creates the exact approved qualification ancestry', async t => {
  const ctx = await makeHome(t);
  assert.match(ctx.root.replace(/\\/g, '/').split('/').pop(), /^sc-activation-qualification-[A-Za-z0-9]+$/,
    'mkdtemp must append only approved characters');
  assert.equal(ctx.home.endsWith(join('home')), true);
  assert.equal(pluginState(ctx), 'baseline', 'a fresh case home must hold the exact 0.4 baseline');
  assert.equal(existsSync(ctx.markerPath), false);
});

test('the factory refuses non-qualification homes, misplaced packages and invalid inputs', async t => {
  const ctx = await makeHome(t);
  const cases = [
    { home: homedir() },
    { home: join(tempBase(), 'not-a-qualification-home') },
  ];
  mkdirSync(join(tempBase(), 'not-a-qualification-home'), { recursive: true });
  for (const { home } of cases) {
    assert.throws(() => createSupervisionCutover({
      home, packageDirectory: ctx.packageDir, expectedManifestSha256: ctx.manifestSha256, assertOffline: () => true,
    }), error => error instanceof SupervisionEngineError && error.code === 'SUPERVISION_HOME_NOT_QUALIFIED');
  }
  // A linked component in the ancestry above the approved Temp base is an
  // alias: the hardened qualification-home guard refuses it up front (the
  // engine's component guard is the second, independent fence).
  const holder = mkdtempSync(join(tempBase(), 'sc-engine-link-'));
  const linkedLocal = join(holder, 'Local-link');
  symlinkSync(dirname(dirname(tempBase())), linkedLocal, 'junction');
  t.after(() => {
    try { rmdirSync(linkedLocal); } catch { /* the junction may already be gone */ }
    removeTempTree(holder);
  });
  const linkedHome = join(linkedLocal, 'Temp', 'opencode', basename(ctx.root), 'home');
  assert.throws(() => createSupervisionCutover({
    home: linkedHome, packageDirectory: ctx.packageDir,
    expectedManifestSha256: ctx.manifestSha256, assertOffline: () => true,
  }), error => error instanceof SupervisionEngineError && error.code === 'SUPERVISION_HOME_NOT_QUALIFIED');
  // Packages must live strictly inside the same fixture root, never elsewhere
  // and never inside the qualification home.
  const foreign = mkdtempSync(join(tempBase(), 'sc-engine-foreign-'));
  t.after(() => removeTempTree(foreign));
  cpSync(ctx.packageDir, join(foreign, 'candidate'), { recursive: true });
  for (const packageDirectory of [join(foreign, 'candidate'), join(ctx.home, 'inside-home-candidate')]) {
    mkdirSync(packageDirectory, { recursive: true });
    assert.throws(() => createSupervisionCutover({
      home: ctx.home, packageDirectory, expectedManifestSha256: ctx.manifestSha256, assertOffline: () => true,
    }), error => error instanceof SupervisionEngineError && error.code === 'SUPERVISION_PACKAGE_LOCATION');
  }
  assert.throws(() => createSupervisionCutover({
    home: ctx.home, packageDirectory: ctx.packageDir, expectedManifestSha256: 'nothex', assertOffline: () => true,
  }), TypeError);
  assert.throws(() => createSupervisionCutover({
    home: ctx.home, packageDirectory: ctx.packageDir, expectedManifestSha256: ctx.manifestSha256, assertOffline: () => true,
    onBoundary: 'not-a-function',
  }), TypeError);
  assert.throws(() => createSupervisionCutover({
    home: ctx.home, packageDirectory: ctx.packageDir, expectedManifestSha256: ctx.manifestSha256,
  }), TypeError);
  assert.throws(() => createSupervisionCutover({
    home: ctx.home, packageDirectory: ctx.packageDir, expectedManifestSha256: ctx.manifestSha256,
    assertOffline: () => true, unexpected: true,
  }), TypeError);
});

// --------------------------------------------------------------- preflight

test('preflight verifies the exact 0.4 baseline and offers the plan approval', async t => {
  const ctx = await makeHome(t);
  const plan = engine(ctx).preflight();
  assert.match(plan.approval, /^[a-f0-9]{64}$/, 'the approval must be the 64-hex plan digest');
  assert.equal(plan.baseline.plugin.manifestSha256, SUPERVISION_BASELINE_MANIFEST_SHA256);
  assert.equal(plan.baseline.plugin.version, '0.4.0');
  assert.equal(plan.baseline.plugin.files, (await v040()).manifest.files.length);
  assert.equal(plan.baseline.mailbox.schemaVersion, 2);
  assert.equal(plan.baseline.mailbox.mode, 'paused');
  assert.equal(plan.baseline.mailbox.deliveries, 0);
  assert.equal(plan.baseline.mailbox.waits, 0);
  assert.deepEqual(plan.baseline.mailbox.identity, identityOf(ctx.dbPath));
  assert.equal(plan.baseline.activationPermit.packageSha256, SUPERVISION_BASELINE_MANIFEST_SHA256);
  assert.equal(plan.package.version, '0.5.0-rc.1');
  assert.equal(plan.package.profile, 'supervision-cutover-qualification');
  assert.equal(plan.package.manifestSha256, ctx.manifestSha256);
  const report = engine(ctx).status();
  assert.equal(report.plugin, 'baseline-0.4.0');
  assert.equal(report.marker, 'absent');
  assert.equal(report.intent, null);
  assert.equal(report.activationPermit, 'intact');
  assert.deepEqual(report.boundaries, {});
});

test('preflight refuses unready, tampered or hardlinked baselines', async t => {
  const cases = {
    'an unlisted plugin file': async ctx => {
      writeFileSync(join(ctx.pluginDir, 'stowaway.txt'), 'unknown bytes\n');
      return 'SUPERVISION_PACKAGE_INVENTORY';
    },
    'a non-schema-2 mailbox': async ctx => {
      rmSync(ctx.dbPath);
      const db = new DatabaseSync(ctx.dbPath);
      db.close();
      return 'SUPERVISION_UNSUPPORTED_SCHEMA';
    },
    'an active run policy': async ctx => {
      withDb(ctx.dbPath, db => makeRunMode(db).set('active'));
      settleMailbox(ctx.dbPath);
      return 'SUPERVISION_NOT_PAUSED';
    },
    'a pending delivery': async ctx => {
      withDb(ctx.dbPath, db => db.prepare(
        `INSERT INTO mail (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title,
         text, reply_to, kind, status, attempts, lease_until) VALUES (?,?,?,?,?,?,?,?,?,?,?,'delivering',1,?)`,
      ).run('mail_sc_inflight', Date.now(), MANAGER, 'build', 'm', ctx.root, WORKER, 'w', 'text', null, 'send', Date.now() + 300_000));
      settleMailbox(ctx.dbPath);
      return 'SUPERVISION_WORK_IN_FLIGHT';
    },
    'pending generic mail without an assignment outbox': async ctx => {
      withDb(ctx.dbPath, db => db.prepare("UPDATE mail SET status='pending' WHERE id='mail_sc_seed_terminal'").run());
      settleMailbox(ctx.dbPath);
      return 'SUPERVISION_WORK_IN_FLIGHT';
    },
    'an active blocking wait': async ctx => {
      withDb(ctx.dbPath, db => db.prepare('INSERT INTO waits (waiter, target, started_at, expires_at) VALUES (?,?,?,?)')
        .run(WORKER, MANAGER, Date.now(), Date.now() + 3_600_000));
      settleMailbox(ctx.dbPath);
      return 'SUPERVISION_WORK_IN_FLIGHT';
    },
    'a missing activation permit': async ctx => {
      rmSync(ctx.permitPath);
      return 'SUPERVISION_ACTIVATION_PERMIT';
    },
    'a tampered activation permit': async ctx => {
      writeFileSync(ctx.permitPath, JSON.stringify({
        version: 1, planId: randomUUID(), packageSha256: '0'.repeat(64), mailboxIdentity: identityOf(ctx.dbPath),
      }));
      return 'SUPERVISION_ACTIVATION_PERMIT';
    },
    'a hardlinked mailbox file': async ctx => {
      linkSync(ctx.dbPath, join(ctx.dataDir, 'mailbox-alias.db'));
      t.after(() => rmSync(join(ctx.dataDir, 'mailbox-alias.db'), { force: true }));
      return 'SUPERVISION_NOT_PLAIN';
    },
  };
  for (const [label, prepare] of Object.entries(cases)) {
    const ctx = await makeHome(t);
    const expected = await prepare(ctx);
    assertRefusedSync(() => engine(ctx).preflight(), expected);
    assert.equal(pluginState(ctx), 'baseline', `${label} must not change the installed baseline`);
  }
});

// ------------------------------------------------------------------- apply

test('apply performs the exact one-shot cutover and publishes the marker last', async t => {
  const ctx = await makeHome(t);
  const before = mailboxSnapshot(ctx);
  const permitDigest = fileDigest(ctx.permitPath);
  const approval = engine(ctx).preflight().approval;
  const recorder = boundaryRecorder();
  const result = await engine(ctx, { onBoundary: recorder.onBoundary }).apply({ approval });
  assert.deepEqual(recorder.firstAppearance(),
    ['intent', 'code-staged', 'baseline-retired', 'code-installed', 'marker-published'],
    'the forward boundaries must appear in order');
  assert.equal(result.plugin, 'supervision-0.5.0-rc.1');
  assert.equal(result.approval, approval);
  assert.match(result.planId, UUID_V4);
  assert.equal(pluginState(ctx), 'candidate');
  assertMarkerShape(ctx, result.planId);
  // The retained 0.4 tree is preserved outside plugin discovery.
  const retained = join(ctx.workDir, `retained-${result.planId}`);
  assert.equal(manifestDigestAt(retained), SUPERVISION_BASELINE_MANIFEST_SHA256);
  // The stage was consumed by the atomic rename.
  assert.equal(existsSync(join(ctx.workDir, `staged-${result.planId}`)), false);
  // The mailbox and activation permit are untouched.
  assertMailboxUntouched(ctx, before);
  assert.equal(fileDigest(ctx.permitPath), permitDigest, 'activation.json must stay byte-identical');
  const report = engine(ctx).status();
  assert.equal(report.plugin, 'supervision-0.5.0-rc.1');
  assert.equal(report.marker, 'published');
  assert.equal(report.intent.planId, result.planId);
  assert.equal(report.intent.approval, approval);
  for (const boundary of ['intent', 'code-staged', 'baseline-retired', 'code-installed', 'marker-published']) {
    assert.equal(report.boundaries[boundary], 'green', `${boundary} must be green`);
  }
});

test('apply is one-shot, approval-bound and offline-gated', async t => {
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight().approval;
  await assert.rejects(engine(ctx).apply({}), error => error instanceof SupervisionEngineError && error.code === 'SUPERVISION_APPROVAL_INVALID');
  await assertRefused(engine(ctx).apply({ approval: 'a'.repeat(64) }), 'SUPERVISION_APPROVAL_MISMATCH');
  await assertRefused(engine(ctx, { assertOffline: () => Promise.resolve(true) }).apply({ approval }), 'SUPERVISION_NOT_OFFLINE');
  const offlineFailure = new Error('offline predicate refused');
  await assert.rejects(engine(ctx, { assertOffline: () => { throw offlineFailure; } }).apply({ approval }), error => error === offlineFailure);
  assert.equal(pluginState(ctx), 'baseline');
  assert.equal(existsSync(ctx.workDir), false, 'no durable artifacts may remain after refused applies');
  assert.equal(existsSync(ctx.markerPath), false);
  const done = await engine(ctx).apply({ approval });
  await assertRefused(engine(ctx).apply({ approval }), 'SUPERVISION_APPLY_IN_FLIGHT');
  const resuming = engine(ctx).preflight();
  assert.equal(resuming.approval, approval);
  assert.equal(resuming.resuming.markerPublished, true);
  assert.equal(resuming.resuming.planId, done.planId);
});

test('the retirement boundary rechecks offline status after its journal callback', async t => {
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight().approval;
  let stillOffline = true;
  const refusal = new Error('synthetic host started at the retirement boundary');
  const control = engine(ctx, {
    assertOffline() { if (!stillOffline) throw refusal; },
    onBoundary(name, record) { if (name === 'baseline-retired' && record.status === 'red') stillOffline = false; },
  });
  await assert.rejects(control.apply({ approval }), e => e === refusal);
  assert.equal(pluginState(ctx), 'baseline', 'retirement must not occur on an outdated quiet check');
  assert.equal(existsSync(ctx.markerPath), false);
});

test('both code directions revalidate the current mailbox immediately after the red boundary', async t => {
  for (const [operation, boundary, expected] of [['apply', 'baseline-retired', 'baseline'], ['recover', 'baseline-returned', 'candidate']]) {
    const ctx = await makeHome(t), approval = engine(ctx).preflight().approval;
    if (operation === 'recover') await engine(ctx).apply({ approval });
    const change = engine(ctx, { onBoundary(name, record) {
      if (name === boundary && record.status === 'red') withDb(ctx.dbPath, db => db.prepare(
        "UPDATE mail SET text='Authorized fixture edit during cutover.' WHERE id='mail_sc_seed_delivered'",
      ).run());
    } });
    await assertRefused(change[operation]({ approval }), 'SUPERVISION_BASELINE_CHANGED');
    assert.equal(pluginState(ctx), expected, 'unchanged installed package at refused rename');
    assert.equal(withDb(ctx.dbPath, db => db.prepare("SELECT text FROM mail WHERE id='mail_sc_seed_delivered'").get().text, { readOnly: true }), 'Authorized fixture edit during cutover.');
  }
});

test('the candidate must have exact manifest fields and the server entrypoint, even when repinned', async t => {
  for (const variant of ['extra field', 'missing entrypoint']) {
    const ctx = await makeHome(t), marker = join(ctx.packageDir, 'session-crew-manifest.json');
    const manifest = JSON.parse(readFileSync(marker, 'utf8'));
    if (variant === 'extra field') manifest.unexpected = true;
    else {
      rmSync(join(ctx.packageDir, 'index.js'));
      manifest.files = manifest.files.filter(entry => entry.path !== 'index.js');
    }
    writeFileSync(marker, JSON.stringify(manifest));
    assertRefusedSync(() => engine(ctx, { expectedManifestSha256: fileDigest(marker) }).preflight(), 'SUPERVISION_PACKAGE_FIELDS');
    assertRefusedSync(() => engine(ctx, { packageDirectory: ctx.home }), 'SUPERVISION_PACKAGE_LOCATION');
    assert.equal(pluginState(ctx), 'baseline');
  }
});

test('recovery refuses an unrelated stage and journal alias rather than moving installed code', async t => {
  const ctx = await makeHome(t), approval = engine(ctx).preflight().approval;
  await engine(ctx).apply({ approval });
  const other = join(ctx.workDir, 'staged-foreign-fixture'), journal = join(ctx.workDir, 'journal.jsonl');
  mkdirSync(other);
  await assertRefused(engine(ctx).recover({ approval }), 'SUPERVISION_CONFLICTING_ARTIFACTS');
  assert.equal(pluginState(ctx), 'candidate');
  rmdirSync(other);
  const alias = join(ctx.root, 'journal-alias.jsonl'), hash = fileDigest(journal);
  linkSync(journal, alias);
  await assertRefused(engine(ctx).recover({ approval }), 'SUPERVISION_JOURNAL_DAMAGED');
  assert.equal(fileDigest(alias), hash);
  assert.equal(pluginState(ctx), 'candidate');
});

// ----------------------------------------------------- conservative recovery

test('recover returns the exact 0.4 code from the tested forward journal boundaries', async t => {
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight().approval;
  const permitDigest = fileDigest(ctx.permitPath);
  const crashPoints = [
    ['intent', 'red'], ['intent', 'green'], ['code-staged', 'green'],
    ['baseline-retired', 'red'], ['baseline-retired', 'green'],
    ['code-installed', 'red'], ['code-installed', 'green'],
    ['marker-published', 'red'], ['marker-published', 'green'],
  ];
  let candidateEverInstalled = false;
  for (const [boundary, status] of crashPoints) {
    const before = mailboxSnapshot(ctx);
    await assert.rejects(
      engine(ctx, { onBoundary: crashAt(boundary, status) }).apply({ approval }),
      /deterministic crash/,
    );
    if (pluginState(ctx) === 'candidate') candidateEverInstalled = true;
    const markerBefore = existsSync(ctx.markerPath) ? fileDigest(ctx.markerPath) : null;
    const outcome = await engine(ctx).recover({ approval });
    assert.equal(outcome.recovered, true, `${boundary} ${status} must be recoverable`);
    assert.equal(outcome.plugin, 'baseline-0.4.0');
    assert.equal(outcome.approval, approval);
    assert.equal(pluginState(ctx), 'baseline', `the exact 0.4 code must be back after ${boundary} ${status}`);
    assert.equal(existsSync(ctx.markerPath), false, 'the marker must be revoked');
    if (markerBefore) assert.equal(fileDigest(join(ctx.workDir, `retracted-marker-${outcome.planId}.json`)), markerBefore);
    assert.equal(fileDigest(ctx.permitPath), permitDigest, 'activation.json must stay byte-identical');
    assertMailboxUntouched(ctx, before);
    assert.equal(outcome.boundaries['plan-retracted'], 'green');
    const work = readdirSync(ctx.workDir);
    assert.equal(work.some(entry => entry.startsWith('staged-') || entry.startsWith('retained-')), false,
      'no active cutover trees may remain');
    assert.ok(work.includes(`retracted-${outcome.planId}.json`), 'the sealed intent must be archived as evidence');
    if (boundary === 'code-staged' && status === 'green') {
      assert.ok(work.includes(`abandoned-${outcome.planId}`), 'uninstalled staged bytes must be kept outside plugin discovery');
    }
    if (pluginState(ctx) === 'baseline' && status === 'green' && (boundary === 'code-installed' || boundary === 'marker-published')) {
      assert.ok(existsSync(join(ctx.workDir, `rejected-${outcome.planId}`)), 'the installed candidate must be retained as rejected evidence');
    }
    // The returned profile can start a fresh plan with the same stable digest.
    const next = engine(ctx).preflight();
    assert.equal(next.approval, approval);
  }
  assert.ok(candidateEverInstalled, 'the loop must have reached an installed candidate');
});

test('a process exit between the two rollback renames recovers without deleting either tree', async t => {
  const ctx = await makeHome(t), before = mailboxSnapshot(ctx), approval = engine(ctx).preflight().approval;
  const applied = await engine(ctx).apply({ approval });
  const moduleURL = new URL('../../scripts/session-crew-supervision-cutover.mjs', import.meta.url).href;
  const script = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const [home,packageDirectory,expectedManifestSha256,approval,plugin,rejected]=process.argv.slice(1);
    const real = fs.renameSync;
    fs.renameSync = (from, to) => { real(from, to); if (from === plugin && to === rejected) process.exit(42); };
    syncBuiltinESMExports();
    const { createSupervisionCutover } = await import(${JSON.stringify(moduleURL)});
    await createSupervisionCutover({home,packageDirectory,expectedManifestSha256,assertOffline:()=>true}).recover({approval});
    process.exit(19);
  `;
  const rejected = join(ctx.workDir, `rejected-${applied.planId}`);
  const child = spawnSync(process.execPath, ['--input-type=module','-e',script,ctx.home,ctx.packageDir,ctx.manifestSha256,approval,ctx.pluginDir,rejected],
    { cwd: REPO, windowsHide: true, encoding: 'utf8', timeout: 20_000 });
  assert.equal(child.status, 42, child.stderr);
  assert(!existsSync(ctx.pluginDir));
  assert.equal(manifestDigestAt(rejected), ctx.manifestSha256);
  assertMailboxUntouched(ctx, before);
  const returned = await engine(ctx).recover({ approval });
  assert(returned.recovered);
  assert.equal(pluginState(ctx), 'baseline');
  assert.equal(manifestDigestAt(rejected), ctx.manifestSha256);
  assertMailboxUntouched(ctx, before);
});

test('real child-process exits leave recoverable code and stale locks without restoring data', async t => {
  const moduleURL = new URL('../../scripts/session-crew-supervision-cutover.mjs', import.meta.url).href;
  const childProgram = `
    import { createSupervisionCutover } from ${JSON.stringify(moduleURL)};
    const [home, packageDirectory, expectedManifestSha256, approval, op, wanted] = process.argv.slice(1);
    const e = createSupervisionCutover({ home, packageDirectory, expectedManifestSha256, assertOffline: () => true,
      onBoundary(name, record) { if (name === wanted && record.status === 'green') process.exit(42); } });
    await e[op]({ approval });
    process.exit(19);
  `;
  for (const [operation, boundary] of [['apply','baseline-retired'], ['apply','marker-published'], ['recover','marker-retracted']]) {
    const ctx = await makeHome(t), cutover = engine(ctx), approval = cutover.preflight().approval;
    const before = mailboxSnapshot(ctx), baselinePermit = fileDigest(ctx.permitPath);
    if (operation === 'recover') await cutover.apply({ approval });
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', childProgram, ctx.home, ctx.packageDir,
      ctx.manifestSha256, approval, operation, boundary], { cwd: REPO, windowsHide: true, encoding: 'utf8', timeout: 20_000 });
    assert.equal(child.status, 42, child.stderr);
    assert.equal(cutover.status().lock.stale, true, 'a real process exited before finally could release the lock');
    assertMailboxUntouched(ctx, before);
    const repaired = await cutover.recover({ approval });
    assert.equal(repaired.recovered, true);
    assert.equal(pluginState(ctx), 'baseline');
    assert(!existsSync(ctx.markerPath));
    assert.equal(fileDigest(ctx.permitPath), baselinePermit);
    assertMailboxUntouched(ctx, before);
  }
});

test('interrupted exclusive marker publication recovers both verified links, not two foreign files', async t => {
  const ctx = await makeHome(t), before = mailboxSnapshot(ctx), approval = engine(ctx).preflight().approval;
  const crash = new Error('synthetic process lost after the exclusive link');
  await assert.rejects(engine(ctx, {
    onBoundary(name, record) { if (name === 'marker-published' && record.evidence?.linkEstablished === true) throw crash; },
  }).apply({ approval }), e => e === crash);
  const marker = JSON.parse(readFileSync(ctx.markerPath, 'utf8'));
  const staged = `${ctx.markerPath}.tmp-${marker.planId}`;
  const stat = lstatSync(ctx.markerPath, { bigint: true });
  assert.equal(stat.nlink, 2n);
  assert.equal(stat.ino, lstatSync(staged, { bigint: true }).ino);
  const digest = fileDigest(ctx.markerPath);
  const result = await engine(ctx).recover({ approval });
  assert.equal(result.markerRetracted, true);
  assert(!existsSync(ctx.markerPath) && !existsSync(staged));
  assert.equal(fileDigest(join(ctx.workDir, `retracted-marker-${marker.planId}.json`)), digest);
  assertMailboxUntouched(ctx, before);
});

test('exclusive publication cannot overwrite a marker appearing after the last path check', async t => {
  const ctx = await makeHome(t), before = mailboxSnapshot(ctx), approval = engine(ctx).preflight().approval;
  const moduleURL = new URL('../../scripts/session-crew-supervision-cutover.mjs', import.meta.url).href;
  const childScript = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const [home, packageDirectory, expectedManifestSha256, approval, marker] = process.argv.slice(1);
    const original = fs.linkSync;
    fs.linkSync = (from, to) => {
      if (to === marker) fs.writeFileSync(to, 'Unrelated fixture marker bytes.', { flag:'wx' });
      return original(from, to);
    };
    syncBuiltinESMExports();
    const { createSupervisionCutover } = await import(${JSON.stringify(moduleURL)});
    const worker = createSupervisionCutover({home,packageDirectory,expectedManifestSha256,assertOffline:()=>true});
    try { await worker.apply({approval}); process.exit(19); }
    catch(error) { process.exit(error.code === 'SUPERVISION_MARKER_CONFLICT' ? 42 : 20); }
  `;
  const outcome = spawnSync(process.execPath, ['--input-type=module','-e',childScript,ctx.home,ctx.packageDir,ctx.manifestSha256,approval,ctx.markerPath],
    { cwd: REPO, windowsHide: true, encoding: 'utf8', timeout: 20_000 });
  assert.equal(outcome.status, 42, outcome.stderr);
  assert.equal(readFileSync(ctx.markerPath, 'utf8'), 'Unrelated fixture marker bytes.');
  assertMailboxUntouched(ctx, before);
});

test('return-side red boundaries can be interrupted and resumed with exact same-file data', async t => {
  for (const name of ['baseline-returned', 'marker-retracted', 'plan-retracted']) {
    const ctx = await makeHome(t), before = mailboxSnapshot(ctx), approval = engine(ctx).preflight().approval;
    await engine(ctx).apply({ approval });
    await assert.rejects(engine(ctx, { onBoundary: crashAt(name, 'red') }).recover({ approval }), /deterministic crash/);
    const r = await engine(ctx).recover({ approval });
    assert(r.recovered && r.markerRetracted);
    assert.equal(pluginState(ctx), 'baseline');
    assert(!existsSync(ctx.markerPath));
    assertMailboxUntouched(ctx, before);
  }
});

test('recover completes a hand-crafted mid-rename state between the install rename and its green record', async t => {
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight().approval;
  await assert.rejects(engine(ctx, { onBoundary: crashAt('code-installed', 'red') }).apply({ approval }), /deterministic crash/);
  // The process died right after the atomic install rename, before the green
  // record: the staged tree is already the live candidate.
  const stage = readdirSync(ctx.workDir).find(entry => entry.startsWith('staged-'));
  renameSync(join(ctx.workDir, stage), ctx.pluginDir);
  assert.equal(pluginState(ctx), 'candidate');
  const outcome = await engine(ctx).recover({ approval });
  assert.equal(outcome.recovered, true);
  assert.equal(pluginState(ctx), 'baseline');
  assert.equal(existsSync(ctx.markerPath), false);
  assert.ok(existsSync(join(ctx.workDir, `rejected-${outcome.planId}`)));
});

test('recover retains new rows, mutated rows and additive supervisor tables without writing the mailbox', async t => {
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight().approval;
  await engine(ctx).apply({ approval });
  // Authorized candidate work: rows added to existing core tables, existing
  // assignment status and report applied fields mutated, and an additive
  // supervisor table with rows. None of it may be rolled back.
  const now = Date.now();
  withDb(ctx.dbPath, db => {
    db.prepare(
      `INSERT INTO workers (session_id, name, title, role, manager, hired_at, status, last_task_at, fired_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run('ses_sc_engine_worker_2', 'sc-engine-2', 'synthetic supervisor worker', 'synthetic role', MANAGER, now - 1000, 'active', now, null);
    db.prepare(
      `INSERT INTO mail (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title,
       text, reply_to, kind, status, attempts, lease_until, delivered_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,'delivered',1,0,?)`,
    ).run('mail_sc_candidate_work', now - 500, WORKER, 'supervisor', 'sc-engine', ctx.root, MANAGER, 'm',
      'Synthetic candidate work mail.', null, 'send', now - 400);
    db.exec(`CREATE TABLE crew_supervisor_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      supervisor TEXT NOT NULL,
      updated_at INTEGER NOT NULL)`);
    db.prepare('INSERT INTO crew_supervisor_state (id, supervisor, updated_at) VALUES (1, ?, ?)').run(WORKER, now);
    db.prepare(`UPDATE assignments SET status='completed', updated_at=? WHERE id='assign_sc_seed'`).run(now);
    db.prepare(`UPDATE assignment_reports SET applied=1, text='Synthetic applied report.' WHERE id='report_sc_seed'`).run();
    db.prepare(`UPDATE mail SET status='delivered', delivered_at=? WHERE id='mail_sc_seed_terminal'`).run(now);
  });
  settleMailbox(ctx.dbPath);
  const latest = mailboxSnapshot(ctx);
  const outcome = await engine(ctx).recover({ approval });
  assert.equal(outcome.recovered, true);
  assert.equal(pluginState(ctx), 'baseline');
  assert.equal(existsSync(ctx.markerPath), false);
  assert.deepEqual(outcome.mailbox.identity, latest.identity);
  assert.equal(outcome.mailbox.latestFingerprint, latest.fingerprint.sha256);
  assert.equal(outcome.mailbox.unchangedAcrossRollback, true);
  // The rollback itself wrote nothing: identical raw bytes and fingerprint.
  assertMailboxUntouched(ctx, latest);
  withDb(ctx.dbPath, db => {
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM workers WHERE session_id='ses_sc_engine_worker_2'`).get().n, 1);
    assert.equal(db.prepare(`SELECT status FROM assignments WHERE id='assign_sc_seed'`).get().status, 'completed');
    assert.equal(db.prepare(`SELECT applied FROM assignment_reports WHERE id='report_sc_seed'`).get().applied, 1);
    assert.equal(db.prepare(`SELECT status FROM mail WHERE id='mail_sc_seed_terminal'`).get().status, 'delivered');
    assert.equal(db.prepare(`SELECT supervisor FROM crew_supervisor_state WHERE id=1`).get().supervisor, WORKER);
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM mail WHERE id='mail_sc_candidate_work'`).get().n, 1);
  }, { readOnly: true });
  // A later plan binds the latest logical state: the old approval no longer
  // matches, and preflight offers a fresh one.
  const fresh = engine(ctx).preflight();
  assert.match(fresh.approval, /^[a-f0-9]{64}$/);
  assert.notEqual(fresh.approval, approval);
  await assertRefused(engine(ctx).recover({ approval }), 'SUPERVISION_APPROVAL_MISMATCH');
});

test('recover refuses unsafe or tampered states without changing them', async t => {
  const tamperCases = {
    'an active run policy': { code: 'SUPERVISION_NOT_PAUSED', run: async ctx => {
      withDb(ctx.dbPath, db => makeRunMode(db).set('active'));
      settleMailbox(ctx.dbPath);
    } },
    'a pending delivery': { code: 'SUPERVISION_WORK_IN_FLIGHT', run: async ctx => {
      withDb(ctx.dbPath, db => db.prepare(
        `INSERT INTO mail (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title,
         text, reply_to, kind, status, attempts, lease_until) VALUES (?,?,?,?,?,?,?,?,?,?,?,'delivering',1,?)`,
      ).run('mail_sc_recover_inflight', Date.now(), MANAGER, 'build', 'm', ctx.root, WORKER, 'w', 'text', null, 'send', Date.now() + 300_000));
      settleMailbox(ctx.dbPath);
    } },
    'pending generic mail without an assignment outbox': { code: 'SUPERVISION_WORK_IN_FLIGHT', run: async ctx => {
      withDb(ctx.dbPath, db => db.prepare("UPDATE mail SET status='pending' WHERE id='mail_sc_seed_terminal'").run());
      settleMailbox(ctx.dbPath);
    } },
    'a tampered marker': { code: 'SUPERVISION_MARKER_CONFLICT', run: async ctx => {
      const marker = JSON.parse(readFileSync(ctx.markerPath, 'utf8'));
      marker.planId = randomUUID();
      writeFileSync(ctx.markerPath, JSON.stringify(marker));
    } },
    'edited marker bytes with unchanged parsed values': { code: 'SUPERVISION_MARKER_CONFLICT', run: async ctx => {
      writeFileSync(ctx.markerPath, `${readFileSync(ctx.markerPath, 'utf8')}\n`);
    } },
    'a replaced mailbox file': { code: 'SUPERVISION_MAILBOX_REPLACED', run: async ctx => {
      copyFileSync(await templateMailbox(), ctx.dbPath + '.new');
      renameSync(ctx.dbPath + '.new', ctx.dbPath);
    } },
    'a modified activation permit': { code: 'SUPERVISION_ACTIVATION_PERMIT', run: async ctx => {
      writeFileSync(ctx.permitPath, `${readFileSync(ctx.permitPath, 'utf8')} `);
    } },
    'unknown installed bytes': { code: 'SUPERVISION_AMBIGUOUS', run: async ctx => {
      writeFileSync(join(ctx.pluginDir, 'unknown-bytes.js'), '// tampered\n');
    } },
  };
  for (const [label, { code, run: tamper }] of Object.entries(tamperCases)) {
    const ctx = await makeHome(t);
    const approval = engine(ctx).preflight().approval;
    await engine(ctx).apply({ approval });
    assert.equal(pluginState(ctx), 'candidate');
    await tamper(ctx);
    const markerAfter = existsSync(ctx.markerPath) ? readFileSync(ctx.markerPath, 'utf8') : null;
    await assertRefused(engine(ctx).recover({ approval }), code);
    // The refusal changed nothing: the code stays where it was, and the
    // marker is never overwritten by a refusal.
    if (markerAfter !== null) {
      assert.equal(existsSync(ctx.markerPath), true, `${label}: the marker must not be deleted by a refusal`);
      assert.equal(readFileSync(ctx.markerPath, 'utf8'), markerAfter, `${label}: the marker bytes must be unchanged`);
    }
    if (label === 'unknown installed bytes') {
      assert.equal(existsSync(join(ctx.pluginDir, 'unknown-bytes.js')), true, 'the unknown bytes must be retained, not removed');
      assert.equal(pluginState(ctx), 'candidate', 'classification is manifest-digest based; the tree is otherwise intact');
    } else assert.equal(pluginState(ctx), 'candidate', `${label} must not change the installed code`);
  }
  // A marker without a sealed intent is ambiguous.
  const orphan = await makeHome(t);
  const orphanApproval = engine(orphan).preflight().approval;
  await engine(orphan).apply({ approval: orphanApproval });
  rmSync(join(orphan.workDir, 'intent.json'));
  await assertRefused(engine(orphan).recover({ approval: orphanApproval }), 'SUPERVISION_AMBIGUOUS');
});

test('recover on an untouched baseline reports nothing to recover', async t => {
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight().approval;
  const outcome = await engine(ctx).recover({ approval });
  assert.deepEqual({ ...outcome }, { recovered: false, phase: 'clean-baseline', approval });
  await assertRefused(engine(ctx).recover({ approval: 'b'.repeat(64) }), 'SUPERVISION_APPROVAL_MISMATCH');
  assert.equal(pluginState(ctx), 'baseline');
});

// -------------------------------------------------------------- lock rules

test('the cutover lock refuses garbage, busy holders and steals only provably stale ones', async t => {
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight().approval;
  mkdirSync(ctx.workDir, { recursive: true });
  const lockPath = join(ctx.workDir, 'installer.lock');
  writeFileSync(lockPath, 'not json at all');
  await assertRefused(engine(ctx).apply({ approval }), 'SUPERVISION_LOCK_UNREADABLE');
  // A live holder is busy; nothing changes.
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }));
  await assertRefused(engine(ctx).apply({ approval }), 'SUPERVISION_LOCK_BUSY');
  assert.equal(pluginState(ctx), 'baseline');
  // A provably dead holder (ESRCH) is the only stealable lock.
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(dead.status, 0);
  const deadPid = dead.pid;
  assert.notEqual(deadPid, 0);
  writeFileSync(lockPath, JSON.stringify({ pid: deadPid, at: Date.now() }));
  const reclaim = join(ctx.workDir, 'installer-reclaim.lock');
  const originalLock = readFileSync(lockPath, 'utf8');
  writeFileSync(reclaim, JSON.stringify({ pid: process.pid, at: Date.now() }));
  await assertRefused(engine(ctx).apply({ approval }), 'SUPERVISION_LOCK_BUSY');
  assert.equal(readFileSync(lockPath, 'utf8'), originalLock);
  rmSync(reclaim);
  const result = await engine(ctx).apply({ approval });
  assert.equal(pluginState(ctx), 'candidate');
  assert.match(result.planId, UUID_V4);
  const archived = readdirSync(ctx.workDir).find(n => /^retracted-lock-/.test(n));
  assert.equal(readFileSync(join(ctx.workDir, archived), 'utf8'), originalLock);
});

// Production supervision cutover engine tests:
// scripts/session-crew-supervision-cutover.mjs createProductionSupervisionCutover
// against synthetic fixtures (Phase 3 engine lane). Every case uses the exact
// rebuilt 0.4.0 activation release, a settled synthetic schema-2 mailbox and
// a synthetic supervision-release 0.5.0 candidate; no live profile, key,
// grant or user data is ever touched.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import {
  copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';

import {
  BASELINE_0_4, PRODUCTION_SUPERVISION_BOUNDARIES, SUPERVISION_GRANT_FILE_NAME, SupervisionEngineError,
  createProductionSupervisionCutover, createSupervisionCutover,
} from '../../scripts/session-crew-supervision-cutover.mjs';
import { SUPERVISION_BASELINE_MANIFEST_SHA256, SUPERVISION_RELEASE_NAME } from '../../src/messaging/supervision-release-guard.js';
import {
  canonicalProductionSupervisionPermit, readProductionSupervisionPermit,
} from '../../src/messaging/supervision/production-permit.js';
import { publicKeyFingerprint } from '../../src/messaging/supervision/grant.js';
import { fingerprintMailbox } from '../../scripts/session-crew-mailbox-fingerprint.mjs';
import { makeRunMode } from '../../src/messaging/run-mode.js';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const sha256 = value => createHash('sha256').update(value).digest('hex');
const fileDigest = file => sha256(readFileSync(file));
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const tempBase = () => join(process.env.LOCALAPPDATA || tmpdir(), ...(process.env.LOCALAPPDATA ? ['Temp', 'opencode'] : ['opencode']));

// The exact qualified 0.4.0 activation release source commit.
const V040_COMMIT = '74fd606d8d176dda4249b23e8c5090611345b949';
const WORKER = 'ses_sc_prod_engine_worker';
const MANAGER = 'ses_sc_prod_engine_manager';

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
    v040Root = mkdtempSync(join(tempBase(), 'sc-prod-v040-'));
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
// runtime, seeded with synthetic core rows. Every case home gets an
// independent byte copy.
let templatePromise = null;
let templateRoot = null;
function templateMailbox() {
  templatePromise ??= (async () => {
    mkdirSync(tempBase(), { recursive: true });
    templateRoot = mkdtempSync(join(tempBase(), 'sc-prod-template-'));
    const home = join(templateRoot, 'home');
    mkdirSync(home);
    const dataDir = join(home, '.local', 'share', 'opencode', 'session-link');
    const dbPath = join(dataDir, 'mailbox.db');
    const priorProfile = process.env.USERPROFILE;
    const priorHome = process.env.HOME;
    process.env.USERPROFILE = home;
    if (priorHome !== undefined) process.env.HOME = home;
    try {
      const server = await import(pathToFileURL(join(REPO, 'src/messaging/server.js')).href + `?sc-prod-template=${Math.random()}`);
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
      ).run(WORKER, 'sc-prod', 'synthetic production fixture worker', 'synthetic role', MANAGER, now - 5000, 'active', null, null);
      db.prepare(
        `INSERT INTO mail
           (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title,
            text, reply_to, kind, status, attempts, lease_until, last_error, delivered_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run('mail_sc_prod_seed_delivered', now - 4000, MANAGER, 'build', 'production fixture manager', templateRoot,
        WORKER, 'sc-prod', 'Synthetic delivered seed mail.', null, 'send', 'delivered', 1, 0, null, now - 3500);
      db.prepare(
        `INSERT INTO assignments (id, manager_session, worker_session, worker_name, text, status, current_attempt_id, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      ).run('assign_sc_prod_seed', MANAGER, WORKER, 'sc-prod', 'Synthetic seeded assignment.', 'assigned', 'attempt_sc_prod_seed', now - 2000, now - 2000);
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

// The synthetic production candidate: the exact 0.4 release bytes with a
// bumped package.json and one additional dist file, listed by a fresh
// manifest pinning the production fields (0.5.0, profile
// supervision-release, manifest schema 2, mailbox schema 2).
let candidatePromise = null;
let candidateRoot = null;
function productionPackage() {
  candidatePromise ??= (async () => {
    const v4 = await v040();
    candidateRoot = mkdtempSync(join(tempBase(), 'sc-prod-candidate-'));
    const dir = join(candidateRoot, 'candidate');
    cpSync(v4.directory, dir, { recursive: true });
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    pkg.version = '0.5.0';
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
    writeFileSync(join(dir, 'dist', 'production-supervision.js'), '// synthetic production supervision release bytes\n');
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
      version: '0.5.0',
      schemaVersion: 2,
      mailboxSchemaVersion: 2,
      profile: 'supervision-release',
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

// One synthetic operator Ed25519 key (never a live key), pinned as the
// canonical SPKI the engine seals into every plan.
const operator = generateKeyPairSync('ed25519');
const operatorPublicKey = operator.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
const operatorFingerprint = publicKeyFingerprint(operatorPublicKey);
// The verified qualification receipt bytes hash: synthetic here, pinned by
// the trusted internal entry.
const qualificationSha256 = sha256('synthetic qualification receipt bytes');

// A fresh case home in its own qualification fixture root: the exact 0.4
// plugin tree, a settled seeded schema-2 mailbox, a valid original
// activation.json binding it, the shared activation lock directory the 0.4
// installation created, and the production candidate package under the same
// fixture root.
async function makeHome(t) {
  const root = qualificationRoot(t);
  const home = join(root, 'home');
  const dataDir = join(home, '.local', 'share', 'opencode', 'session-link');
  const pluginDir = join(home, '.config', 'opencode', 'plugins', 'opencode-session-link');
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'mailbox.db');
  copyFileSync(await templateMailbox(), dbPath);
  cpSync((await v040()).directory, pluginDir, { recursive: true });
  const candidate = await productionPackage();
  const packageDir = join(root, 'candidate');
  cpSync(candidate.directory, packageDir, { recursive: true });
  writeFileSync(join(dataDir, 'activation.json'), JSON.stringify({
    version: 1,
    planId: randomUUID(),
    packageSha256: SUPERVISION_BASELINE_MANIFEST_SHA256,
    mailboxIdentity: identityOf(dbPath),
  }));
  mkdirSync(join(home, '.config', 'opencode', '.session-crew-activation'), { recursive: true });
  return {
    root, home, dataDir, pluginDir, dbPath,
    permitPath: join(dataDir, 'activation.json'),
    markerPath: join(dataDir, SUPERVISION_RELEASE_NAME),
    grantPath: join(dataDir, SUPERVISION_GRANT_FILE_NAME),
    workDir: join(home, '.config', 'opencode', '.session-crew-supervision-production'),
    rcWorkDir: join(home, '.config', 'opencode', '.session-crew-supervision'),
    activationDir: join(home, '.config', 'opencode', '.session-crew-activation'),
    lockPath: join(home, '.config', 'opencode', '.session-crew-activation', 'installer.lock'),
    packageDir,
    manifestSha256: candidate.manifestSha256,
    operatorPublicKey,
    qualificationSha256,
  };
}

function engine(ctx, overrides = {}) {
  return createProductionSupervisionCutover({
    home: ctx.home,
    packageDirectory: overrides.packageDirectory ?? ctx.packageDir,
    expectedManifestSha256: overrides.expectedManifestSha256 ?? ctx.manifestSha256,
    operatorPublicKey: Object.hasOwn(overrides, 'operatorPublicKey') ? overrides.operatorPublicKey : ctx.operatorPublicKey,
    qualificationSha256: overrides.qualificationSha256 ?? ctx.qualificationSha256,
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

// The published v2 permit: exact frozen shape, canonical bytes, bound to the
// plan, the original permit bytes and the pinned operator key.
function assertPermitShape(ctx, planId) {
  const permit = readProductionSupervisionPermit({ directory: ctx.dataDir, packageSha256: ctx.manifestSha256 });
  assert.equal(permit.version, 2);
  assert.equal(permit.planId, planId);
  assert.equal(permit.packageSha256, ctx.manifestSha256);
  assert.equal(permit.baselineManifestSha256, SUPERVISION_BASELINE_MANIFEST_SHA256);
  assert.deepEqual(permit.mailboxIdentity, identityOf(ctx.dbPath));
  assert.equal(permit.activationPermitSha256, fileDigest(ctx.permitPath));
  assert.equal(permit.operatorPublicKey, ctx.operatorPublicKey);
  assert.deepEqual(readFileSync(ctx.markerPath), canonicalProductionSupervisionPermit({
    version: 2,
    planId,
    baselineManifestSha256: SUPERVISION_BASELINE_MANIFEST_SHA256,
    packageSha256: ctx.manifestSha256,
    mailboxIdentity: identityOf(ctx.dbPath),
    activationPermitSha256: fileDigest(ctx.permitPath),
    operatorPublicKey: ctx.operatorPublicKey,
  }), 'only the exact canonical permit bytes may be published');
  return permit;
}

after(() => {
  for (const root of [v040Root, candidateRoot, templateRoot]) {
    if (root) removeTempTree(root);
  }
});

// ------------------------------------------------------------ factory guard

test('the production factory accepts any plain absolute home and validates its exact inputs', async t => {
  const ctx = await makeHome(t);
  // A plain home outside the qualification shape is accepted at construction
  // (read-only); the RC factory keeps refusing the same path.
  const plain = mkdtempSync(join(tempBase(), 'sc-prod-plain-home-'));
  t.after(() => removeTempTree(plain));
  const plainEngine = createProductionSupervisionCutover({
    home: plain, packageDirectory: ctx.packageDir, expectedManifestSha256: ctx.manifestSha256,
    operatorPublicKey: ctx.operatorPublicKey, qualificationSha256: ctx.qualificationSha256, assertOffline: () => true,
  });
  assert.equal(typeof plainEngine.status, 'function');
  assert.throws(() => createSupervisionCutover({
    home: plain, packageDirectory: ctx.packageDir, expectedManifestSha256: ctx.manifestSha256, assertOffline: () => true,
  }), error => error instanceof SupervisionEngineError && error.code === 'SUPERVISION_HOME_NOT_QUALIFIED');
  // Exact input contract: no unknown keys, no missing predicates, no bad
  // digests, and only a canonical operator SPKI.
  const base = { home: ctx.home, packageDirectory: ctx.packageDir, assertOffline: () => true };
  assert.throws(() => createProductionSupervisionCutover({ ...base, expectedManifestSha256: ctx.manifestSha256,
    operatorPublicKey: ctx.operatorPublicKey, qualificationSha256: ctx.qualificationSha256, unexpected: true }), TypeError);
  assert.throws(() => createProductionSupervisionCutover({ ...base, expectedManifestSha256: 'nothex',
    operatorPublicKey: ctx.operatorPublicKey, qualificationSha256: ctx.qualificationSha256 }), TypeError);
  assert.throws(() => createProductionSupervisionCutover({ ...base, expectedManifestSha256: ctx.manifestSha256,
    operatorPublicKey: ctx.operatorPublicKey, qualificationSha256: 'nothex' }), TypeError);
  assert.throws(() => createProductionSupervisionCutover({ home: ctx.home, packageDirectory: ctx.packageDir,
    expectedManifestSha256: ctx.manifestSha256,
    operatorPublicKey: ctx.operatorPublicKey, qualificationSha256: ctx.qualificationSha256 }), TypeError);
  assert.throws(() => createProductionSupervisionCutover({ ...base, expectedManifestSha256: ctx.manifestSha256,
    operatorPublicKey: ctx.operatorPublicKey, qualificationSha256: ctx.qualificationSha256,
    onBoundary: 'not-a-function' }), TypeError);
  // Padded base64, zero SPKI bytes and a non-Ed25519 SPKI are all refused.
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  for (const badKey of [
    `=${operatorPublicKey}`,
    'A'.repeat(59),
    rsa.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
  ]) {
    assert.throws(() => createProductionSupervisionCutover({ ...base, expectedManifestSha256: ctx.manifestSha256,
      operatorPublicKey: badKey, qualificationSha256: ctx.qualificationSha256 }),
    error => error.code === 'PRODUCTION_PERMIT_KEY');
  }
  // A missing package directory is refused before anything runs.
  assertRefusedSync(() => createProductionSupervisionCutover({ ...base, expectedManifestSha256: ctx.manifestSha256,
    operatorPublicKey: ctx.operatorPublicKey, qualificationSha256: ctx.qualificationSha256,
    packageDirectory: join(ctx.root, 'missing-package') }), 'SUPERVISION_PATH_MISSING');
});

// --------------------------------------------------------------- preflight

test('preflight verifies the exact 0.4 baseline and publishes the operator fingerprint for review', async t => {
  const ctx = await makeHome(t);
  const plan = engine(ctx).preflight();
  assert.match(plan.approval, /^[a-f0-9]{64}$/, 'the approval must be the 64-hex plan digest');
  assert.equal(plan.baseline.plugin.manifestSha256, SUPERVISION_BASELINE_MANIFEST_SHA256);
  assert.equal(plan.baseline.plugin.version, '0.4.0');
  assert.equal(plan.baseline.mailbox.schemaVersion, 2);
  assert.equal(plan.baseline.mailbox.mode, 'paused');
  assert.equal(plan.baseline.mailbox.deliveries, 0);
  assert.equal(plan.baseline.mailbox.waits, 0);
  assert.deepEqual(plan.baseline.mailbox.identity, identityOf(ctx.dbPath));
  assert.equal(plan.baseline.activationPermit.packageSha256, SUPERVISION_BASELINE_MANIFEST_SHA256);
  assert.equal(plan.package.version, '0.5.0');
  assert.equal(plan.package.profile, 'supervision-release');
  assert.equal(plan.package.manifestSha256, ctx.manifestSha256);
  assert.deepEqual(plan.operator, { publicKey: ctx.operatorPublicKey, spkiFingerprint: operatorFingerprint });
  assert.deepEqual(plan.qualification, { receiptSha256: ctx.qualificationSha256 });
  const report = engine(ctx).status();
  assert.equal(report.plugin, 'baseline-0.4.0');
  assert.equal(report.marker, 'absent');
  assert.equal(report.grant, 'absent');
  assert.equal(report.intent, null);
  assert.equal(report.activationPermit, 'intact');
  assert.deepEqual(report.boundaries, {});
  assert.equal(report.lock, null);
  assert.deepEqual(report.work, []);
  assert.equal(existsSync(ctx.rcWorkDir), false, 'the RC work root must stay untouched');
  assert.equal(existsSync(ctx.lockPath), false, 'preflight never creates the shared lock');
});

test('a keyless switch can install and return to 0.4 without accepting a keyed approval', async t => {
  const ctx = await makeHome(t);
  const manual = engine(ctx, { operatorPublicKey: null });
  const before = mailboxSnapshot(ctx), plan = manual.preflight();
  const keyedApproval = engine(ctx).preflight().approval;
  assert.notEqual(plan.approval, keyedApproval);
  assert.deepEqual(plan.operator, { publicKey: null, spkiFingerprint: null });
  await assert.rejects(manual.apply({ approval: keyedApproval }), /approval/i);
  const applied = await manual.apply({ approval: plan.approval });
  assert.equal(applied.operatorPublicKey, null);
  assert.equal(readProductionSupervisionPermit({ directory: ctx.dataDir, packageSha256: ctx.manifestSha256 }).operatorPublicKey, null);
  assertMailboxUntouched(ctx, before);
  assert.equal((await manual.recover({ approval: plan.approval })).recovered, true);
  assert.equal(pluginState(ctx), 'baseline');
  assert(!existsSync(ctx.markerPath));
  assertMailboxUntouched(ctx, before);
});

test('preflight refuses unready baselines and any pre-existing supervision grant', async t => {
  const cases = {
    'an active run policy': { code: 'SUPERVISION_NOT_PAUSED', run: ctx => {
      withDb(ctx.dbPath, db => makeRunMode(db).set('active'));
      settleMailbox(ctx.dbPath);
    } },
    'a tampered activation permit': { code: 'SUPERVISION_ACTIVATION_PERMIT', run: ctx => {
      writeFileSync(ctx.permitPath, JSON.stringify({
        version: 1, planId: randomUUID(), packageSha256: '0'.repeat(64), mailboxIdentity: identityOf(ctx.dbPath),
      }));
    } },
    'a hardlinked mailbox file': { code: 'SUPERVISION_NOT_PLAIN', run: ctx => {
      linkSync(ctx.dbPath, join(ctx.dataDir, 'mailbox-alias.db'));
    } },
    'a pre-existing supervision grant': { code: 'SUPERVISION_GRANT_PRESENT', run: ctx => {
      writeFileSync(ctx.grantPath, 'synthetic leftover grant bytes');
    } },
    'an unlisted plugin file': { code: 'SUPERVISION_PACKAGE_INVENTORY', run: ctx => {
      writeFileSync(join(ctx.pluginDir, 'stowaway.txt'), 'unknown bytes\n');
    } },
  };
  for (const [label, { code, run: prepare }] of Object.entries(cases)) {
    const ctx = await makeHome(t);
    prepare(ctx);
    assert.throws(() => engine(ctx).preflight(), error => {
      assert(error instanceof SupervisionEngineError && error.code === code,
        `${label}: expected ${code}, got ${error?.constructor?.name}:${error?.code}`);
      return true;
    });
    assert.equal(pluginState(ctx), 'baseline', `${label} must not change the installed baseline`);
  }
  // The same probe refuses apply with a valid approval for the current plan.
  const grantHome = await makeHome(t);
  const grantApproval = engine(grantHome).preflight().approval;
  writeFileSync(grantHome.grantPath, 'synthetic leftover grant bytes');
  assert.throws(() => engine(grantHome).preflight(), error => error.code === 'SUPERVISION_GRANT_PRESENT');
  await assertRefused(engine(grantHome).apply({ approval: grantApproval }), 'SUPERVISION_GRANT_PRESENT');
  assert.equal(pluginState(grantHome), 'baseline', 'the refused apply changed nothing');
});

// ------------------------------------------------------------------- apply

test('apply performs the exact one-shot cutover and publishes the canonical v2 permit last', async t => {
  const ctx = await makeHome(t);
  const before = mailboxSnapshot(ctx);
  const permitDigest = fileDigest(ctx.permitPath);
  const approval = engine(ctx).preflight().approval;
  const recorder = boundaryRecorder();
  const result = await engine(ctx, { onBoundary: recorder.onBoundary }).apply({ approval });
  assert.deepEqual(recorder.firstAppearance(),
    ['intent', 'code-staged', 'baseline-retired', 'code-installed', 'marker-published'],
    'the forward boundaries must appear in order');
  assert.equal(result.plugin, 'supervision-0.5.0');
  assert.equal(result.approval, approval);
  assert.match(result.planId, UUID_V4);
  assert.equal(result.qualificationSha256, ctx.qualificationSha256);
  assert.equal(result.operatorPublicKey, ctx.operatorPublicKey);
  assert.equal(result.operatorPublicKeyFingerprint, operatorFingerprint);
  assert.equal(pluginState(ctx), 'candidate');
  assertPermitShape(ctx, result.planId);
  // The retained 0.4 tree is preserved outside plugin discovery, inside the
  // production work root (never the RC one).
  const retained = join(ctx.workDir, `retained-${result.planId}`);
  assert.equal(manifestDigestAt(retained), SUPERVISION_BASELINE_MANIFEST_SHA256);
  assert.equal(existsSync(join(ctx.workDir, `staged-${result.planId}`)), false);
  assert.equal(existsSync(ctx.rcWorkDir), false, 'the RC work root must never be created');
  assertMailboxUntouched(ctx, before);
  assert.equal(fileDigest(ctx.permitPath), permitDigest, 'activation.json must stay byte-identical');
  // The shared lock was released; the activation directory survives.
  assert.equal(existsSync(ctx.lockPath), false, 'apply must release the shared installer lock');
  assert.equal(existsSync(ctx.activationDir), true);
  const report = engine(ctx).status();
  assert.equal(report.plugin, 'supervision-0.5.0');
  assert.equal(report.marker, 'published');
  assert.equal(report.grant, 'absent');
  assert.equal(report.intent.planId, result.planId);
  assert.equal(report.intent.approval, approval);
  for (const boundary of ['intent', 'code-staged', 'baseline-retired', 'code-installed', 'marker-published']) {
    assert.equal(report.boundaries[boundary], 'green', `${boundary} must be green`);
  }
  // The sealed intent pins the operator key and the qualification receipt.
  const intent = JSON.parse(readFileSync(join(ctx.workDir, 'intent.json'), 'utf8'));
  assert.deepEqual(Object.keys(intent).sort(), [
    'activationPermitSha256', 'baselineManifestSha256', 'createdAt', 'mailboxIdentity', 'mailboxPath',
    'operatorPublicKey', 'original', 'packageDirectory', 'packageSha256', 'planId', 'pluginDirectory',
    'qualificationSha256', 'type', 'version',
  ]);
  assert.equal(intent.type, 'production-supervision-cutover-intent');
  assert.equal(intent.operatorPublicKey, ctx.operatorPublicKey);
  assert.equal(intent.qualificationSha256, ctx.qualificationSha256);
  // A completed profile with an operator grant is a valid resuming state.
  writeFileSync(ctx.grantPath, 'synthetic operator grant bytes');
  const resuming = engine(ctx).preflight();
  assert.equal(resuming.approval, approval);
  assert.equal(resuming.resuming.markerPublished, true);
  assert.equal(resuming.resuming.planId, result.planId);
  await assertRefused(engine(ctx).apply({ approval }), 'SUPERVISION_APPLY_IN_FLIGHT');
});

test('apply is one-shot, approval-bound and offline-gated, and never writes a grant', async t => {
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
  assert.equal(existsSync(ctx.grantPath), false, 'the engine never writes a grant');
  const done = await engine(ctx).apply({ approval });
  assert.equal(pluginState(ctx), 'candidate');
  await assertRefused(engine(ctx).apply({ approval }), 'SUPERVISION_APPLY_IN_FLIGHT');
  assert.equal(existsSync(ctx.grantPath), false);
  // A different operator key or receipt hash pins a different plan.
  const other = await makeHome(t);
  const otherApproval = engine(other).preflight().approval;
  await assertRefused(engine(other, {
    operatorPublicKey: generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
  }).apply({ approval: otherApproval }), 'SUPERVISION_APPROVAL_MISMATCH');
  await assertRefused(engine(other, { qualificationSha256: sha256('a different receipt') })
    .apply({ approval: otherApproval }), 'SUPERVISION_APPROVAL_MISMATCH');
  assert.equal(pluginState(other), 'baseline');
  assert.notEqual(done.planId, undefined);
});

test('a grant appearing before publication refuses the marker and is archived on recovery', async t => {
  const ctx = await makeHome(t);
  const before = mailboxSnapshot(ctx);
  const approval = engine(ctx).preflight().approval;
  await assert.rejects(engine(ctx, {
    onBoundary(name, record) {
      if (name === 'code-installed' && record.status === 'green') {
        // The operator published a grant while the cutover was running.
        writeFileSync(ctx.grantPath, 'synthetic operator grant bytes');
      }
    },
  }).apply({ approval }), error => error instanceof SupervisionEngineError && error.code === 'SUPERVISION_GRANT_PRESENT');
  assert.equal(pluginState(ctx), 'candidate');
  assert.equal(existsSync(ctx.markerPath), false, 'the permit must not be published over an existing grant');
  assert.equal(existsSync(ctx.grantPath), true, 'the grant bytes are retained, never overwritten by the engine');
  assertMailboxUntouched(ctx, before);
  const recovered = await engine(ctx).recover({ approval });
  assert.equal(recovered.recovered, true);
  assert.equal(pluginState(ctx), 'baseline');
  assert.equal(recovered.grantArchived, true);
  assert.equal(existsSync(ctx.grantPath), false);
  assert.equal(readFileSync(join(ctx.workDir, `retracted-grant-${recovered.planId}.json`), 'utf8'), 'synthetic operator grant bytes');
  assertMailboxUntouched(ctx, before);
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
    assert.equal(outcome.grantArchived, false, 'no grant exists in these cases');
    assert.equal(pluginState(ctx), 'baseline', `the exact 0.4 code must be back after ${boundary} ${status}`);
    assert.equal(existsSync(ctx.markerPath), false, 'the v2 permit must be revoked');
    if (markerBefore) assert.equal(fileDigest(join(ctx.workDir, `retracted-marker-${outcome.planId}.json`)), markerBefore);
    assert.equal(fileDigest(ctx.permitPath), permitDigest, 'activation.json must stay byte-identical');
    assertMailboxUntouched(ctx, before);
    assert.equal(outcome.boundaries['plan-retracted'], 'green');
    const work = readdirSync(ctx.workDir);
    assert.equal(work.some(entry => entry.startsWith('staged-') || entry.startsWith('retained-')), false,
      'no active cutover trees may remain');
    assert.ok(work.includes(`retracted-${outcome.planId}.json`), 'the sealed intent must be archived as evidence');
    // The returned profile can start a fresh plan with the same stable digest.
    const next = engine(ctx).preflight();
    assert.equal(next.approval, approval);
  }
  assert.ok(candidateEverInstalled, 'the loop must have reached an installed candidate');
});

test('recover archives the current grant bytes and identity, even stale or invalid', async t => {
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight().approval;
  const applied = await engine(ctx).apply({ approval });
  // Authorized production work on the mailbox after publication, plus an
  // operator grant whose bytes are not even valid JSON: the archive keeps
  // the exact bytes either way, and the latest logical rows are preserved.
  const now = Date.now();
  withDb(ctx.dbPath, db => {
    db.prepare(
      `INSERT INTO mail (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title,
       text, reply_to, kind, status, attempts, lease_until, delivered_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,'delivered',1,0,?)`,
    ).run('mail_sc_prod_work', now - 500, WORKER, 'supervisor', 'sc-prod', ctx.root, MANAGER, 'm',
      'Synthetic production work mail.', null, 'send', now - 400);
  });
  settleMailbox(ctx.dbPath);
  writeFileSync(ctx.grantPath, 'not json at all - synthetic stale grant bytes');
  const latest = mailboxSnapshot(ctx);
  const grantStat = lstatSync(ctx.grantPath, { bigint: true });
  const outcome = await engine(ctx).recover({ approval });
  assert.equal(outcome.recovered, true);
  assert.equal(outcome.grantArchived, true);
  assert.equal(pluginState(ctx), 'baseline');
  assert.equal(existsSync(ctx.markerPath), false);
  const archive = join(ctx.workDir, `retracted-grant-${applied.planId}.json`);
  assert.equal(readFileSync(archive, 'utf8'), 'not json at all - synthetic stale grant bytes');
  const archivedStat = lstatSync(archive, { bigint: true });
  assert.equal(String(archivedStat.ino), String(grantStat.ino), 'the archive keeps the exact file identity');
  assert.deepEqual(outcome.mailbox.identity, latest.identity);
  assert.equal(outcome.mailbox.latestFingerprint, latest.fingerprint.sha256);
  assert.equal(outcome.mailbox.unchangedAcrossRollback, true);
  assertMailboxUntouched(ctx, latest);
  withDb(ctx.dbPath, db => {
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM mail WHERE id='mail_sc_prod_work'`).get().n, 1);
  }, { readOnly: true });
  // The journal records the grant-archived boundary pair for this plan.
  const journal = readFileSync(join(ctx.workDir, 'journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const pair = journal.filter(record => record.planId === applied.planId && record.boundary === 'grant-archived');
  assert.deepEqual(pair.map(record => record.status), ['red', 'green']);
});

test('grant edits at the exact boundary and archive collisions are refused without archiving', async t => {
  // An edit between the red boundary and the recheck archives nothing.
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight().approval;
  await engine(ctx).apply({ approval });
  writeFileSync(ctx.grantPath, 'synthetic operator grant bytes v1');
  await assert.rejects(engine(ctx, {
    onBoundary(name, record) {
      if (name === 'grant-archived' && record.status === 'red') {
        writeFileSync(ctx.grantPath, 'synthetic operator grant bytes v2');
      }
    },
  }).recover({ approval }), error => error instanceof SupervisionEngineError && error.code === 'SUPERVISION_GRANT_CHANGED');
  assert.equal(existsSync(ctx.grantPath), true, 'the edited grant stays in place');
  assert.equal(readdirSync(ctx.workDir).some(entry => entry.startsWith('retracted-grant-')), false, 'nothing was archived');
  assert.equal(existsSync(ctx.markerPath), true, 'the refusal changed nothing else');
  // The settled retry archives the final exact bytes.
  const retry = await engine(ctx).recover({ approval });
  assert.equal(retry.grantArchived, true);
  assert.equal(readFileSync(join(ctx.workDir, `retracted-grant-${retry.planId}.json`), 'utf8'), 'synthetic operator grant bytes v2');
  // An archive collision (both the grant and its archive exist) is ambiguous.
  const collision = await makeHome(t);
  const collisionApproval = engine(collision).preflight().approval;
  const done = await engine(collision).apply({ approval: collisionApproval });
  writeFileSync(collision.grantPath, 'synthetic operator grant bytes');
  writeFileSync(join(collision.workDir, `retracted-grant-${done.planId}.json`), 'pre-placed archive');
  await assertRefused(engine(collision).recover({ approval: collisionApproval }), 'SUPERVISION_AMBIGUOUS');
  assert.equal(existsSync(collision.grantPath), true, 'the grant was not moved');
  assert.equal(pluginState(collision), 'candidate', 'no code moved');
});

test('grant archival revalidates the durable bytes and identity after interruption', async t => {
  for (const damage of [null, 'bytes', 'journal']) {
    const ctx = await makeHome(t);
    const approval = engine(ctx).preflight().approval;
    const { planId } = await engine(ctx).apply({ approval });
    const archive = join(ctx.workDir, `retracted-grant-${planId}.json`);
    const body = 'synthetic retained grant bytes';
    writeFileSync(ctx.grantPath, body);
    await assert.rejects(engine(ctx, { onBoundary(name, row) {
      if (name !== 'grant-archived' || row.status !== 'red') return;
      renameSync(ctx.grantPath, archive);
      throw new Error('interrupted after grant rename');
    } }).recover({ approval }), /interrupted after grant rename/);
    assert(!existsSync(ctx.grantPath));
    assert(existsSync(ctx.markerPath));
    if (damage) {
      if (damage === 'bytes') writeFileSync(archive, 'synthetic changed grant archive');
      else {
        const journal = join(ctx.workDir, 'journal.jsonl');
        const records = readFileSync(journal, 'utf8').trimEnd().split('\n').map(JSON.parse);
        records.findLast(row => row.boundary === 'grant-archived').evidence = null;
        writeFileSync(journal, records.map(row => JSON.stringify(row)).join('\n') + '\n');
      }
      await assertRefused(engine(ctx).recover({ approval }), 'SUPERVISION_AMBIGUOUS');
      assert(existsSync(ctx.markerPath));
    } else {
      const returned = await engine(ctx).recover({ approval });
      assert.equal(returned.grantArchived, true);
      assert.equal(returned.boundaries['grant-archived'], 'green');
      assert.equal(readFileSync(archive, 'utf8'), body);
    }
  }
});

test('an archive appearing after the red fence never overwrites another file', async t => {
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight().approval;
  const { planId } = await engine(ctx).apply({ approval });
  const archive = join(ctx.workDir, `retracted-grant-${planId}.json`);
  writeFileSync(ctx.grantPath, 'current grant');
  await assertRefused(engine(ctx, { onBoundary(name, row) {
    if (name === 'grant-archived' && row.status === 'red') writeFileSync(archive, 'other file', { flag: 'wx' });
  } }).recover({ approval }), 'SUPERVISION_AMBIGUOUS');
  assert.equal(readFileSync(archive, 'utf8'), 'other file');
  assert.equal(readFileSync(ctx.grantPath, 'utf8'), 'current grant');
});

test('an unsafe or oversized current grant stops recovery before any code moves', async t => {
  const cases = {
    'an oversized grant': ctx => writeFileSync(ctx.grantPath, 'x'.repeat(8193)),
    'a hardlinked grant': ctx => linkSync(ctx.grantPath, join(ctx.dataDir, 'grant-alias.json')),
  };
  for (const [label, prepare] of Object.entries(cases)) {
    const ctx = await makeHome(t);
    const approval = engine(ctx).preflight().approval;
    await engine(ctx).apply({ approval });
    // The operator published a grant; the unsafe form appears before the
    // rollback starts.
    writeFileSync(ctx.grantPath, 'synthetic operator grant bytes');
    prepare(ctx);
    await assertRefused(engine(ctx).recover({ approval }), label === 'an oversized grant' ? 'SUPERVISION_GRANT_SIZE' : 'SUPERVISION_GRANT_NOT_PLAIN');
    assert.equal(pluginState(ctx), 'candidate', `${label}: the code must not have moved`);
    assert.equal(existsSync(ctx.markerPath), true, `${label}: the permit must not have been revoked`);
    assert.equal(existsSync(ctx.grantPath), true, `${label}: the grant bytes are retained`);
  }
});

test('recover preserves latest rows and refuses unsafe or tampered states without changing them', async t => {
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight().approval;
  await engine(ctx).apply({ approval });
  // Post-publication work is preserved; the tampered permit stops recovery.
  const now = Date.now();
  withDb(ctx.dbPath, db => {
    db.prepare(`UPDATE assignments SET status='completed', updated_at=? WHERE id='assign_sc_prod_seed'`).run(now);
  });
  settleMailbox(ctx.dbPath);
  const latest = mailboxSnapshot(ctx);
  const marker = JSON.parse(readFileSync(ctx.markerPath, 'utf8'));
  marker.activationPermitSha256 = '0'.repeat(64);
  writeFileSync(ctx.markerPath, JSON.stringify(marker));
  // Canonical bytes, but a value that no longer matches the sealed plan: the
  // permit is never overwritten and recovery stops.
  await assertRefused(engine(ctx).recover({ approval }), 'SUPERVISION_MARKER_CONFLICT');
  assert.equal(pluginState(ctx), 'candidate');
  assert.equal(existsSync(ctx.markerPath), true, 'the tampered permit is retained, never overwritten');
  // A non-canonical (re-spaced) permit with unchanged parsed values is
  // refused the same way.
  const ctx2 = await makeHome(t);
  const approval2 = engine(ctx2).preflight().approval;
  await engine(ctx2).apply({ approval: approval2 });
  writeFileSync(ctx2.markerPath, `${readFileSync(ctx2.markerPath, 'utf8')}\n`);
  await assertRefused(engine(ctx2).recover({ approval: approval2 }), 'SUPERVISION_MARKER_INVALID');
  assert.equal(pluginState(ctx2), 'candidate');
  assertMailboxUntouched(ctx2, mailboxSnapshot(ctx2));
  // An active run policy also stops the rollback.
  const ctx3 = await makeHome(t);
  const approval3 = engine(ctx3).preflight().approval;
  await engine(ctx3).apply({ approval: approval3 });
  withDb(ctx3.dbPath, db => makeRunMode(db).set('active'));
  settleMailbox(ctx3.dbPath);
  await assertRefused(engine(ctx3).recover({ approval: approval3 }), 'SUPERVISION_NOT_PAUSED');
  assert.equal(pluginState(ctx3), 'candidate');
  assert.equal(existsSync(ctx3.markerPath), true);
  assertMailboxUntouched(ctx, latest);
});

test('recover on an untouched baseline reports nothing to recover', async t => {
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight().approval;
  const outcome = await engine(ctx).recover({ approval });
  assert.deepEqual({ ...outcome }, { recovered: false, phase: 'clean-baseline', approval });
  await assertRefused(engine(ctx).recover({ approval: 'b'.repeat(64) }), 'SUPERVISION_APPROVAL_MISMATCH');
  assert.equal(pluginState(ctx), 'baseline');
});

// --------------------------------------------------- real process exits

test('real child-process exits leave recoverable code and stale shared locks', async t => {
  const moduleURL = new URL('../../scripts/session-crew-supervision-cutover.mjs', import.meta.url).href;
  const childProgram = `
    import { createProductionSupervisionCutover } from ${JSON.stringify(moduleURL)};
    const [home, packageDirectory, expectedManifestSha256, operatorPublicKey, qualificationSha256, approval, op, wanted] = process.argv.slice(1);
    const e = createProductionSupervisionCutover({ home, packageDirectory, expectedManifestSha256, operatorPublicKey,
      qualificationSha256, assertOffline: () => true,
      onBoundary(name, record) { if (name === wanted && record.status === 'green') process.exit(42); } });
    await e[op]({ approval });
    process.exit(19);
  `;
  // 1) A forward apply that dies right after the permit is published.
  const forward = await makeHome(t);
  const forwardApproval = engine(forward).preflight().approval;
  const forwardBefore = mailboxSnapshot(forward);
  const childApply = spawnSync(process.execPath, ['--input-type=module', '-e', childProgram, forward.home,
    forward.packageDir, forward.manifestSha256, forward.operatorPublicKey, forward.qualificationSha256,
    forwardApproval, 'apply', 'marker-published'], { cwd: REPO, windowsHide: true, encoding: 'utf8', timeout: 20_000 });
  assert.equal(childApply.status, 42, childApply.stderr);
  assert.equal(pluginState(forward), 'candidate');
  assert.equal(existsSync(forward.markerPath), true);
  assert.equal(engine(forward).status().lock.stale, true, 'a real process died holding the shared lock');
  assertMailboxUntouched(forward, forwardBefore);
  const repaired = await engine(forward).recover({ approval: forwardApproval });
  assert.equal(repaired.recovered, true);
  assert.equal(repaired.grantArchived, false);
  assert.equal(pluginState(forward), 'baseline');
  assert.equal(existsSync(forward.markerPath), false);
  assert.equal(existsSync(join(forward.workDir, `retracted-marker-${repaired.planId}.json`)), true, 'the v2 permit bytes must be archived');
  assertMailboxUntouched(forward, forwardBefore);
  // 2) A recovery that dies right after the grant is archived: the grant
  //    evidence and the returned code are already durable; the parent
  //    finishes the remaining retraction steps without repeating work.
  const granted = await makeHome(t);
  const grantedApproval = engine(granted).preflight().approval;
  const grantedBefore = mailboxSnapshot(granted);
  const grantedDone = await engine(granted).apply({ approval: grantedApproval });
  writeFileSync(granted.grantPath, 'synthetic operator grant bytes');
  const childRecover = spawnSync(process.execPath, ['--input-type=module', '-e', childProgram, granted.home,
    granted.packageDir, granted.manifestSha256, granted.operatorPublicKey, granted.qualificationSha256,
    grantedApproval, 'recover', 'grant-archived'], { cwd: REPO, windowsHide: true, encoding: 'utf8', timeout: 20_000 });
  assert.equal(childRecover.status, 42, childRecover.stderr);
  assert.equal(pluginState(granted), 'baseline');
  assert.equal(readFileSync(join(granted.workDir, `retracted-grant-${grantedDone.planId}.json`), 'utf8'), 'synthetic operator grant bytes');
  assert.equal(existsSync(granted.markerPath), true, 'the permit retraction had not run yet');
  const finished = await engine(granted).recover({ approval: grantedApproval });
  assert.equal(finished.recovered, true);
  assert.equal(finished.grantArchived, true);
  assert.equal(existsSync(granted.markerPath), false);
  assert.equal(existsSync(join(granted.workDir, `retracted-marker-${finished.planId}.json`)), true);
  assertMailboxUntouched(granted, grantedBefore);
});

// -------------------------------------------------------------- lock rules

test('the shared installer lock refuses garbage and busy holders and steals only provably stale ones', async t => {
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight().approval;
  writeFileSync(ctx.lockPath, 'not json at all');
  await assertRefused(engine(ctx).apply({ approval }), 'SUPERVISION_LOCK_UNREADABLE');
  // A live holder is busy; nothing changes.
  writeFileSync(ctx.lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }));
  await assertRefused(engine(ctx).apply({ approval }), 'SUPERVISION_LOCK_BUSY');
  assert.equal(pluginState(ctx), 'baseline');
  // A provably dead holder (ESRCH) is the only stealable lock.
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(dead.status, 0);
  assert.notEqual(dead.pid, 0);
  const originalActivationRecord = join(ctx.activationDir, 'intent.json');
  writeFileSync(originalActivationRecord, 'existing activation protocol artifact', { flag: 'wx' });
  writeFileSync(ctx.lockPath, JSON.stringify({ pid: dead.pid, at: Date.now() }));
  const originalLock = readFileSync(ctx.lockPath, 'utf8');
  const result = await engine(ctx).apply({ approval });
  assert.equal(pluginState(ctx), 'candidate');
  assert.match(result.planId, UUID_V4);
  // The stale lock was archived inside the PRODUCTION work root, never in
  // the shared activation directory, and the RC work root stays absent.
  const archived = readdirSync(ctx.workDir).find(name => /^retracted-lock-/.test(name));
  assert.equal(readFileSync(join(ctx.workDir, archived), 'utf8'), originalLock);
  assert.deepEqual(readdirSync(ctx.activationDir), ['intent.json'], 'the production switch leaves existing activation artifacts alone');
  assert.equal(readFileSync(originalActivationRecord, 'utf8'), 'existing activation protocol artifact');
  assert.equal(existsSync(ctx.rcWorkDir), false);
  // A leftover reclamation gate is a manual reconciliation case.
  const gated = await makeHome(t);
  const gatedApproval = engine(gated).preflight().approval;
  mkdirSync(gated.workDir, { recursive: true });
  writeFileSync(join(gated.workDir, 'installer-reclaim.lock'), JSON.stringify({ pid: process.pid, at: Date.now() }));
  await assertRefused(engine(gated).apply({ approval: gatedApproval }), 'SUPERVISION_LOCK_BUSY');
  assert.equal(pluginState(gated), 'baseline');
});

test('a replacement lock with the same PID is not the held cutover lock', async t => {
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight().approval;
  const original = join(ctx.root, 'removed-original-lock');
  await assertRefused(engine(ctx, { onBoundary(name, row) {
    if (name === 'baseline-retired' && row.status === 'red') {
      const record = readFileSync(ctx.lockPath);
      renameSync(ctx.lockPath, original);
      writeFileSync(ctx.lockPath, record, { flag: 'wx' });
    }
  } }).apply({ approval }), 'SUPERVISION_LOCK_BUSY');
  assert.equal(pluginState(ctx), 'baseline');
  assert(existsSync(ctx.lockPath), 'cleanup must retain a replacement even with identical bytes');
  assert.notDeepEqual(identityOf(ctx.lockPath), identityOf(original));
});

test('the production boundaries include grant-archived and the journal stays isolated from RC', async t => {
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight().approval;
  const applied = await engine(ctx).apply({ approval });
  writeFileSync(ctx.grantPath, 'synthetic operator grant bytes');
  const recovered = await engine(ctx).recover({ approval });
  assert.equal(recovered.grantArchived, true);
  assert.deepEqual(Object.keys(recovered.boundaries).sort(), PRODUCTION_SUPERVISION_BOUNDARIES.slice().sort());
  const journal = readFileSync(join(ctx.workDir, 'journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(journal.every(record => PRODUCTION_SUPERVISION_BOUNDARIES.includes(record.boundary)));
  assert.ok(journal.some(record => record.planId === applied.planId && record.boundary === 'grant-archived'));
  assert.equal(existsSync(ctx.rcWorkDir), false, 'the RC journal and work root were never touched');
});

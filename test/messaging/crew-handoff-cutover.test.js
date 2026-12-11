// Handoff-only cutover engine tests:
// scripts/session-crew-handoff-cutover.mjs createHandoffCutover against
// synthetic fixtures (deepwork crew-handoff-release, checkpoint 2 engine
// lane). Every case uses the exact rebuilt 0.5.0 supervision release, a
// settled synthetic schema-2 keyless mailbox and a synthetic handoff-only
// 0.5.1 candidate; no live profile, key, grant or user data is ever
// touched, and no native process proof is attempted in this lane.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';

import {
  HANDOFF_BASELINE, HANDOFF_BASELINE_MANIFEST_SHA256, HANDOFF_BOUNDARIES, HANDOFF_VERSION,
  HandoffCutoverError, createHandoffCutover,
} from '../../scripts/session-crew-handoff-cutover.mjs';
import { SUPERVISION_BASELINE_MANIFEST_SHA256 } from '../../src/messaging/supervision-release-guard.js';
import {
  canonicalProductionSupervisionPermit, readProductionSupervisionPermit,
} from '../../src/messaging/supervision/production-permit.js';
import { fingerprintMailbox } from '../../scripts/session-crew-mailbox-fingerprint.mjs';
import { runSupervisionControl } from '../../scripts/session-crew-supervision-control.mjs';
import { buildHandoffRelease } from '../../scripts/build-session-crew-handoff-release.mjs';
import { HANDOFF_MANIFEST_SHA256 } from '../../scripts/session-crew-production-proof.mjs';
import { makeRunMode } from '../../src/messaging/run-mode.js';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const sha256 = value => createHash('sha256').update(value).digest('hex');
const fileDigest = file => sha256(readFileSync(file));
const tempBase = () => join(process.env.LOCALAPPDATA || tmpdir(), ...(process.env.LOCALAPPDATA ? ['Temp', 'opencode'] : ['opencode']));

// The exact qualified 0.5.0 supervision release source commit: its
// deterministic build reproduces the frozen baseline manifest digest.
const V050_COMMIT = '446b4c9365acf2cf8c6a62ebf3297c42e8c26f4d';
const WORKER = 'ses_sc_handoff_engine_worker';
const MANAGER = 'ses_sc_handoff_engine_manager';

function removeTempTree(root) {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  catch { /* a failed assertion may leave a handle open; the base stays inspectable */ }
}

// The owned exact mkdtemp helper: only the approved
// Temp/opencode/sc-handoff-cutover-* fixture roots.
function fixtureRoot(t, prefix = 'sc-handoff-cutover-') {
  mkdirSync(tempBase(), { recursive: true });
  const root = mkdtempSync(join(tempBase(), prefix));
  assert.match(dirname(root).replace(/\\/g, '/'), /\/opencode$/, 'the fixture root must live under the approved opencode base');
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

// The genuine 0.5.0 supervision release, byte-exact, from its qualified
// source commit. The manifest digest must equal the frozen baseline pin.
let v050Promise = null;
let v050Root = null;
function v050() {
  v050Promise ??= (async () => {
    mkdirSync(tempBase(), { recursive: true });
    v050Root = mkdtempSync(join(tempBase(), 'sc-handoff-v050-'));
    const isolated = join(v050Root, 'source-050');
    const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: REPO, windowsHide: true });
    const files = git('ls-tree', '-r', '--name-only', V050_COMMIT, '--', 'src/messaging').toString('utf8').split(/\r?\n/)
      .filter(name => /^src\/messaging\/[a-z0-9-]+\.(?:js|cjs)$/.test(name) || /^src\/messaging\/supervision\/[a-z0-9-]+\.js$/.test(name));
    for (const rel of ['LICENSE', 'skills/session-link-manager/SKILL.md',
      'docs/session-crew-supervision-release-package.md', 'scripts/build-session-crew.mjs', ...files]) {
      const file = join(isolated, rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, git('show', `${V050_COMMIT}:${rel}`), { flag: 'wx' });
    }
    const { buildSessionCrew } = await import(pathToFileURL(join(isolated, 'scripts/build-session-crew.mjs')).href);
    const built = buildSessionCrew(join(v050Root, 'package-050'), { supervisionRelease: true });
    const digest = fileDigest(join(built.directory, 'session-crew-manifest.json'));
    assert.equal(digest, HANDOFF_BASELINE_MANIFEST_SHA256, 'the rebuilt 0.5.0 package must hash to the frozen baseline manifest');
    assert.equal(built.manifest.version, '0.5.0');
    assert.equal(built.manifest.profile, 'supervision-release');
    return { ...built, manifestSha256: digest };
  })();
  return v050Promise;
}

// One genuine, populated schema-2 mailbox created by the current development
// runtime, seeded with synthetic core rows. Every case home gets an
// independent byte copy.
let templatePromise = null;
let templateRoot = null;
function templateMailbox() {
  templatePromise ??= (async () => {
    mkdirSync(tempBase(), { recursive: true });
    templateRoot = mkdtempSync(join(tempBase(), 'sc-handoff-template-'));
    const home = join(templateRoot, 'home');
    mkdirSync(home);
    const dataDir = join(home, '.local', 'share', 'opencode', 'session-link');
    const dbPath = join(dataDir, 'mailbox.db');
    const priorProfile = process.env.USERPROFILE;
    const priorHome = process.env.HOME;
    process.env.USERPROFILE = home;
    if (priorHome !== undefined) process.env.HOME = home;
    try {
      const server = await import(pathToFileURL(join(REPO, 'src/messaging/server.js')).href + `?sc-handoff-template=${Math.random()}`);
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
      ).run(WORKER, 'sc-handoff', 'synthetic handoff fixture worker', 'synthetic role', MANAGER, now - 5000, 'active', null, null);
      db.prepare(
        `INSERT INTO mail
           (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title,
            text, reply_to, kind, status, attempts, lease_until, last_error, delivered_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run('mail_sc_handoff_seed_delivered', now - 4000, MANAGER, 'build', 'handoff fixture manager', templateRoot,
        WORKER, 'sc-handoff', 'Synthetic delivered seed mail.', null, 'send', 'delivered', 1, 0, null, now - 3500);
      db.prepare(
        `INSERT INTO assignments (id, manager_session, worker_session, worker_name, text, status, current_attempt_id, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      ).run('assign_sc_handoff_seed', MANAGER, WORKER, 'sc-handoff', 'Synthetic seeded assignment.', 'assigned', 'attempt_sc_handoff_seed', now - 2000, now - 2000);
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

// The synthetic handoff-only 0.5.1 candidate: the exact 0.5.0 release bytes
// with a bumped package.json, one additional dist file and a fresh manifest
// pinning the handoff fields (0.5.1, profile supervision-release, manifest
// schema 2, mailbox schema 2).
let candidatePromise = null;
let candidateRoot = null;
function handoffPackage() {
  candidatePromise ??= (async () => {
    const v5 = await v050();
    candidateRoot = mkdtempSync(join(tempBase(), 'sc-handoff-candidate-'));
    const dir = join(candidateRoot, 'candidate');
    cpSync(v5.directory, dir, { recursive: true });
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    pkg.version = HANDOFF_VERSION;
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
    writeFileSync(join(dir, 'dist', 'assignment-handoff.js'), '// synthetic handoff-only release bytes\n');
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
      version: HANDOFF_VERSION,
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

// A fresh case home in its own fixture root: the exact 0.5.0 plugin tree, a
// settled seeded schema-2 mailbox, both intact permits (the original 0.4
// activation.json and the keyless v2 supervision permit pinning the exact
// 0.5.0 baseline package), the shared activation lock directory and the
// handoff candidate package outside the home.
async function makeHome(t) {
  const root = fixtureRoot(t);
  const home = join(root, 'home');
  const dataDir = join(home, '.local', 'share', 'opencode', 'session-link');
  const pluginDir = join(home, '.config', 'opencode', 'plugins', 'opencode-session-link');
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'mailbox.db');
  copyFileSync(await templateMailbox(), dbPath);
  cpSync((await v050()).directory, pluginDir, { recursive: true });
  const candidate = await handoffPackage();
  const packageDir = join(root, 'candidate');
  cpSync(candidate.directory, packageDir, { recursive: true });
  const activationBytes = JSON.stringify({
    version: 1,
    planId: randomUUID(),
    packageSha256: SUPERVISION_BASELINE_MANIFEST_SHA256,
    mailboxIdentity: identityOf(dbPath),
  });
  const permitPath = join(dataDir, 'supervision-release.json');
  const activationPath = join(dataDir, 'activation.json');
  writeFileSync(activationPath, activationBytes);
  const permitRecord = {
    version: 2,
    planId: randomUUID(),
    baselineManifestSha256: SUPERVISION_BASELINE_MANIFEST_SHA256,
    packageSha256: HANDOFF_BASELINE_MANIFEST_SHA256,
    mailboxIdentity: identityOf(dbPath),
    activationPermitSha256: sha256(Buffer.from(activationBytes, 'utf8')),
    operatorPublicKey: null,
  };
  writeFileSync(permitPath, canonicalProductionSupervisionPermit(permitRecord));
  mkdirSync(join(home, '.config', 'opencode', '.session-crew-activation'), { recursive: true });
  return {
    root, home, dataDir, pluginDir, dbPath,
    activationPath, permitPath, permitRecord,
    grantPath: join(dataDir, 'supervision-grant.json'),
    workDir: join(home, '.config', 'opencode', '.session-crew-handoff'),
    activationDir: join(home, '.config', 'opencode', '.session-crew-activation'),
    lockPath: join(home, '.config', 'opencode', '.session-crew-activation', 'installer.lock'),
    packageDir,
    manifestSha256: candidate.manifestSha256,
  };
}

function engine(ctx, overrides = {}) {
  return createHandoffCutover({
    home: ctx.home,
    packageDirectory: overrides.packageDirectory ?? ctx.packageDir,
    expectedManifestSha256: overrides.expectedManifestSha256 ?? ctx.manifestSha256,
    assertOffline: overrides.assertOffline ?? (() => true),
    onBoundary: overrides.onBoundary,
  });
}

function assertRefused(promise, code) {
  return assert.rejects(promise, error => error instanceof HandoffCutoverError && error.code === code);
}

function assertRefusedSync(call, code) {
  assert.throws(call, error => error instanceof HandoffCutoverError && error.code === code);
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
  if (digest === HANDOFF_BASELINE_MANIFEST_SHA256) return 'baseline';
  if (digest === ctx.manifestSha256) return 'candidate';
  return 'unknown';
};

// The mailbox was never written: same identity, same raw bytes, same logical
// fingerprint, unchanged schema and run policy. (Read-only SQLite WAL opens
// inherently create empty -wal/-shm sidecars on this build — the same
// artifact any 0.5.0 reader leaves — so the no-write proof is the exact main
// file digest and fingerprint, not the sidecar names.)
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

test('the exact keyless handoff release retains pause and resume and returns the latest mode on rollback', { skip:process.platform!=='win32' }, async t => {
  const ctx=await makeHome(t);
  const archive=(await v050()).directory;
  const built=buildHandoffRelease({baselineDirectory:archive,outputDirectory:join(ctx.root,'real-handoff-candidate')});
  assert.equal(built.manifestSha256,HANDOFF_MANIFEST_SHA256);
  const cutover=engine(ctx,{packageDirectory:built.directory,expectedManifestSha256:built.manifestSha256});
  const switchCode=async action=>cutover.apply({action,approval:cutover.preflight(action).approval});
  const work=join(ctx.home,'.config','opencode','.session-crew-supervision-production');
  mkdirSync(work);
  const p=ctx.permitRecord, digest=mailboxSnapshot(ctx);
  writeFileSync(join(work,'intent.json'),JSON.stringify({type:'production-supervision-cutover-intent',version:1,
    planId:p.planId,createdAt:Date.now(),pluginDirectory:ctx.pluginDir,mailboxPath:ctx.dbPath,packageDirectory:archive,
    packageSha256:p.packageSha256,baselineManifestSha256:p.baselineManifestSha256,activationPermitSha256:p.activationPermitSha256,
    operatorPublicKey:null,mailboxIdentity:p.mailboxIdentity,qualificationSha256:'a'.repeat(64),
    original:{digest:digest.digest,fingerprint:digest.fingerprint}}));
  writeFileSync(join(work,'journal.jsonl'),['intent','code-staged','baseline-retired','code-installed','marker-published']
    .map(boundary=>JSON.stringify({type:'boundary',boundary,status:'green',planId:p.planId,at:Date.now(),evidence:{synthetic:true}})+'\n').join(''));
  const env={...process.env,HOME:ctx.home,USERPROFILE:ctx.home};
  for(const name of ['XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_STATE_HOME','OPENCODE_CONFIG_DIR','SESSION_LINK_DATA_DIR'])delete env[name];
  const control=args=>runSupervisionControl(args,{resolveHome:()=>ctx.home,platform:'win32',env,confirm:async()=>true});
  await switchCode('upgrade');
  const initial=await control(['status']);
  assert.equal(initial.mode,'paused');assert.equal(initial.supervisionConfigured,false);assert.equal(initial.profile,'supervision-0.5.1');
  assert.equal((await control(['resume'])).mode,'active');
  const paused=await control(['pause']);
  assert.equal(paused.mode,'paused');assert.notEqual(paused.epoch,initial.epoch);
  const out=join(ctx.root,'unavailable.json');
  await assert.rejects(control(['draft','--manager',MANAGER,'--run','run_12345678-1234-4123-8123-123456789abc',
    '--ttl-minutes','10','--out',out]),/no operator public key/);
  assert(!existsSync(out));
  settleMailbox(ctx.dbPath);
  const latest=mailboxSnapshot(ctx);
  await switchCode('rollback');
  assertMailboxUntouched(ctx,latest);
  const returned=await control(['status']);assert.equal(returned.epoch,paused.epoch);assert.equal(returned.profile,'supervision-0.5.0');
});

// The expected new 0.5.1 permit: the sealed record with only packageSha256
// replaced, in canonical bytes.
const upgradedPermitBytes = (ctx, packageSha256) => canonicalProductionSupervisionPermit({
  ...ctx.permitRecord, packageSha256,
});

after(() => {
  for (const root of [v050Root, candidateRoot, templateRoot]) {
    if (root) removeTempTree(root);
  }
});

// ------------------------------------------------------------ factory guard

test('the factory validates its exact inputs and freezes the action interface', async t => {
  const ctx = await makeHome(t);
  const api = engine(ctx);
  assert.deepEqual(Object.keys(api).sort(), ['apply', 'preflight']);
  assert.equal(typeof api.preflight, 'function');
  assert.equal(typeof api.apply, 'function');
  const base = { home: ctx.home, packageDirectory: ctx.packageDir, assertOffline: () => true };
  assert.throws(() => createHandoffCutover({ ...base, expectedManifestSha256: ctx.manifestSha256, unexpected: true }), TypeError);
  assert.throws(() => createHandoffCutover({ ...base, expectedManifestSha256: 'nothex' }), TypeError);
  assert.throws(() => createHandoffCutover({ ...base, expectedManifestSha256: ctx.manifestSha256, onBoundary: 'not-a-function' }), TypeError);
  assert.throws(() => createHandoffCutover({ home: ctx.home, packageDirectory: ctx.packageDir, expectedManifestSha256: ctx.manifestSha256 }), TypeError);
  assert.throws(() => createHandoffCutover({ home: 'relative/home', packageDirectory: ctx.packageDir, expectedManifestSha256: ctx.manifestSha256, assertOffline: () => true }), TypeError);
  assert.throws(() => createHandoffCutover({ home: join(ctx.root, 'missing'), packageDirectory: ctx.packageDir, expectedManifestSha256: ctx.manifestSha256, assertOffline: () => true }), HandoffCutoverError);
  assert.throws(() => createHandoffCutover({ home: ctx.home, packageDirectory: ctx.pluginDir, expectedManifestSha256: ctx.manifestSha256, assertOffline: () => true }), error => error instanceof HandoffCutoverError && error.code === 'HANDOFF_PACKAGE_LOCATION');
  assert.throws(() => api.preflight('rebase'), TypeError);
  await assert.rejects(() => api.apply({ action: 'rebase', approval: ctx.manifestSha256 }), TypeError);
  await assertRefused(engine(ctx).apply({ action: 'upgrade' }), 'HANDOFF_APPROVAL_INVALID');
});

// ------------------------------------------------------------- fresh upgrade

test('preflight upgrade reports the exact baseline without writing anything', async t => {
  const ctx = await makeHome(t);
  const before = mailboxSnapshot(ctx);
  const report = engine(ctx).preflight('upgrade');
  assert.match(report.approval, /^[a-f0-9]{64}$/);
  assert.equal(report.state.phase, 'fresh');
  assert.equal(report.state.baseline.plugin.version, '0.5.0');
  assert.equal(report.state.baseline.plugin.manifestSha256, HANDOFF_BASELINE_MANIFEST_SHA256);
  assert.equal(report.state.baseline.mailbox.mode, 'paused');
  assert.equal(report.state.baseline.mailbox.deliveries, 0);
  assert.equal(report.state.baseline.mailbox.waits, 0);
  assert.equal(report.state.baseline.supervisionPermit.packageSha256, HANDOFF_BASELINE_MANIFEST_SHA256);
  assert.equal(report.state.baseline.supervisionPermit.operatorPublicKey, null);
  assert.equal(report.state.package.version, HANDOFF_VERSION);
  assert.equal(report.state.package.manifestSha256, ctx.manifestSha256);
  assert.equal(existsSync(ctx.workDir), false, 'the read-only preflight must not create a work directory');
  assert.equal(existsSync(ctx.lockPath), false, 'the read-only preflight must not create a lock');
  assertMailboxUntouched(ctx, before);
  assert.equal(pluginState(ctx), 'baseline');
});

test('apply upgrade installs the exact 0.5.1 candidate and swaps only packageSha256 of the canonical permit', async t => {
  const ctx = await makeHome(t);
  const before = mailboxSnapshot(ctx);
  const activationDigest = fileDigest(ctx.activationPath);
  const permitDigest = fileDigest(ctx.permitPath);
  const approval = engine(ctx).preflight('upgrade').approval;
  const result = await engine(ctx).apply({ action: 'upgrade', approval });
  assert.equal(result.applied, true);
  assert.equal(result.phase, 'upgraded-to-0.5.1');
  assert.equal(result.approval, approval);
  assert.equal(pluginState(ctx), 'candidate');
  // Every boundary reached green, in the frozen forward order.
  const order = [];
  for (const boundary of HANDOFF_BOUNDARIES.slice(0, 5)) {
    assert.equal(result.boundaries[boundary], 'green', `${boundary} must be green`);
    order.push(boundary);
  }
  assert.deepEqual(Object.keys(result.boundaries).sort(), [...order].sort());
  // The permit is the canonical record with identical fields and action,
  // except packageSha256.
  const permit = readProductionSupervisionPermit({ directory: ctx.dataDir, packageSha256: ctx.manifestSha256 });
  assert.equal(permit.version, 2);
  assert.equal(permit.planId, ctx.permitRecord.planId);
  assert.equal(permit.baselineManifestSha256, SUPERVISION_BASELINE_MANIFEST_SHA256);
  assert.deepEqual(permit.mailboxIdentity, identityOf(ctx.dbPath));
  assert.equal(permit.activationPermitSha256, activationDigest);
  assert.equal(permit.operatorPublicKey, null);
  assert.deepEqual(readFileSync(ctx.permitPath), upgradedPermitBytes(ctx, ctx.manifestSha256),
    'only the exact canonical permit bytes may be published');
  // The exact old permit bytes are retained for the same-file rollback, and
  // the original activation permit is byte-identical.
  assert.equal(fileDigest(join(ctx.workDir, `permit-retained-${result.planId}.json`)), permitDigest);
  assert.equal(fileDigest(ctx.activationPath), activationDigest);
  // The retained 0.5.0 code tree exists; no rejected or abandoned trees.
  const work = readdirSync(ctx.workDir);
  assert.equal(work.includes(`retained-${result.planId}`), true);
  assert.equal(work.some(entry => entry.startsWith('staged-') || entry.startsWith('rejected-') || entry.startsWith('abandoned-')), false);
  assert.equal(existsSync(ctx.grantPath), false);
  // The engine never wrote the mailbox.
  assertMailboxUntouched(ctx, before);
  assert.equal(result.mailbox.fingerprint, before.fingerprint.sha256);
});

// ------------------------------------------------------------------ rollback

test('rollback returns the exact 0.5.0 bytes and the exact old permit on the same mailbox', async t => {
  const ctx = await makeHome(t);
  const before = mailboxSnapshot(ctx);
  const activationDigest = fileDigest(ctx.activationPath);
  const permitDigest = fileDigest(ctx.permitPath);
  const upgradeApproval = engine(ctx).preflight('upgrade').approval;
  const upgraded = await engine(ctx).apply({ action: 'upgrade', approval: upgradeApproval });
  const newBytes = upgradedPermitBytes(ctx, ctx.manifestSha256);
  // The rolling-back preflight binds the current state of the mailbox.
  const rolling = engine(ctx).preflight('rollback');
  assert.equal(rolling.state.phase, 'rolling-back');
  assert.equal(rolling.state.planId, upgraded.planId);
  assert.notEqual(rolling.approval, upgradeApproval);
  assert.equal(rolling.state.permit.pins, 'handoff-0.5.1');
  const result = await engine(ctx).apply({ action: 'rollback', approval: rolling.approval });
  assert.equal(result.rolledBack, true);
  assert.equal(result.phase, 'returned-to-0.5.0');
  assert.equal(result.plugin, 'baseline-0.5.0');
  assert.equal(pluginState(ctx), 'baseline');
  // The exact old permit bytes are back at the canonical path, the 0.5.1
  // permit bytes are archived as inert evidence, and the retained copy is
  // consumed.
  assert.equal(fileDigest(ctx.permitPath), permitDigest);
  assert.deepEqual(readFileSync(join(ctx.workDir, `permit-retracted-${upgraded.planId}.json`)), newBytes);
  assert.equal(existsSync(join(ctx.workDir, `permit-retained-${upgraded.planId}.json`)), false);
  assert.equal(fileDigest(ctx.activationPath), activationDigest);
  // The sealed plan is archived as retracted evidence and no active trees
  // remain; a fresh upgrade uses the same stable digest again.
  const work = readdirSync(ctx.workDir);
  assert.equal(work.includes(`retracted-${upgraded.planId}.json`), true);
  assert.equal(work.some(entry => entry.startsWith('staged-') || entry.startsWith('retained-')), false);
  assert.equal(work.includes('intent.json'), false);
  assert.equal(result.boundaries['plan-retracted'], 'green');
  assertMailboxUntouched(ctx, before);
  assert.equal(result.mailbox.unchangedAcrossRollback, true);
  const next = engine(ctx).preflight('upgrade');
  assert.equal(next.state.phase, 'fresh');
  assert.equal(next.approval, upgradeApproval);
});

test('rollback preserves the latest rows recorded after the upgrade', async t => {
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight('upgrade').approval;
  const upgraded = await engine(ctx).apply({ action: 'upgrade', approval });
  const sealedOriginal = upgraded.mailbox.fingerprint;
  // Authorized 0.5.1 runtime work on the mailbox after publication: one
  // added row and one updated row, both retained as the latest state.
  const now = Date.now();
  withDb(ctx.dbPath, db => {
    db.prepare(
      `INSERT INTO mail (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title,
       text, reply_to, kind, status, attempts, lease_until, last_error, delivered_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,'delivered',1,0,?,?)`,
    ).run('mail_sc_handoff_work', now - 500, WORKER, 'supervisor', 'sc-handoff', ctx.root, MANAGER, 'm',
      'Synthetic 0.5.1 runtime work.', null, 'send', now - 100);
    db.prepare(`UPDATE assignments SET status='completed', updated_at=? WHERE id='assign_sc_handoff_seed'`).run(now - 100);
  });
  settleMailbox(ctx.dbPath);
  const rolling = engine(ctx).preflight('rollback');
  const latest = withDb(ctx.dbPath, db => fingerprintMailbox(db), { readOnly: true });
  assert.notEqual(latest.sha256, sealedOriginal, 'the latest state must differ from the sealed original');
  const result = await engine(ctx).apply({ action: 'rollback', approval: rolling.approval });
  assert.equal(result.rolledBack, true);
  assert.equal(pluginState(ctx), 'baseline');
  assert.equal(result.mailbox.latestFingerprint, latest.sha256, 'the latest logical rows must be preserved');
  withDb(ctx.dbPath, db => {
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM mail WHERE id='mail_sc_handoff_work'`).get().n, 1);
    assert.equal(db.prepare(`SELECT status FROM assignments WHERE id='assign_sc_handoff_seed'`).get().status, 'completed');
  }, { readOnly: true });
  const after = withDb(ctx.dbPath, db => fingerprintMailbox(db), { readOnly: true });
  assert.equal(after.sha256, latest.sha256, 'the rollback itself wrote nothing');
});

test('a mailbox that changed after preflight refuses the older state-bound approval', async t => {
  const ctx = await makeHome(t);
  const upgradeApproval = engine(ctx).preflight('upgrade').approval;
  await engine(ctx).apply({ action: 'upgrade', approval: upgradeApproval });
  const rolling = engine(ctx).preflight('rollback');
  const now = Date.now();
  withDb(ctx.dbPath, db => {
    db.prepare(
      `INSERT INTO mail (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title,
       text, reply_to, kind, status, attempts, lease_until, last_error, delivered_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,'delivered',1,0,?,?)`,
    ).run('mail_sc_handoff_changed', now - 500, WORKER, 'supervisor', 'sc-handoff', ctx.root, MANAGER, 'm',
      'Synthetic changed state.', null, 'send', now - 100);
  });
  settleMailbox(ctx.dbPath);
  await assertRefused(engine(ctx).apply({ action: 'rollback', approval: rolling.approval }), 'HANDOFF_APPROVAL_MISMATCH');
  assert.equal(pluginState(ctx), 'candidate', 'nothing was moved by the refused rollback');
  // The upgrade side is equally state-bound before its plan is sealed.
  const ctx2 = await makeHome(t);
  const stale = engine(ctx2).preflight('upgrade').approval;
  withDb(ctx2.dbPath, db => {
    db.prepare(
      `INSERT INTO mail (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title,
       text, reply_to, kind, status, attempts, lease_until, last_error, delivered_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,'delivered',1,0,?,?)`,
    ).run('mail_sc_handoff_stale', now - 400, MANAGER, 'build', 'm', ctx2.root, WORKER, 'sc-handoff',
      'Synthetic stale state.', null, 'send', now - 100);
  });
  settleMailbox(ctx2.dbPath);
  await assertRefused(engine(ctx2).apply({ action: 'upgrade', approval: stale }), 'HANDOFF_APPROVAL_MISMATCH');
  assert.equal(pluginState(ctx2), 'baseline');
});

test('preflight rollback at a clean baseline reports at-baseline and apply changes nothing', async t => {
  const ctx = await makeHome(t);
  const before = mailboxSnapshot(ctx);
  const report = engine(ctx).preflight('rollback');
  assert.equal(report.state.phase, 'at-baseline');
  assert.equal(report.state.plugin, 'baseline-0.5.0');
  const result = await engine(ctx).apply({ action: 'rollback', approval: report.approval });
  assert.equal(result.rolledBack, false);
  assert.equal(result.phase, 'at-baseline');
  assert.equal(existsSync(ctx.workDir), false, 'a no-op rollback must not leave a work directory');
  assertMailboxUntouched(ctx, before);
});

// --------------------------------------------------- interrupted transitions

test('interrupted forward transitions resume idempotently with the same approval', async t => {
  const crashPoints = [
    ['intent', 'red'], ['intent', 'green'],
    ['code-staged', 'red'], ['code-staged', 'green'],
    ['baseline-retired', 'red'], ['baseline-retired', 'green'],
    ['code-installed', 'red'], ['code-installed', 'green'],
    ['permit-published', 'red'],
  ];
  let permitEverSwapped = false;
  for (const [boundary, status] of crashPoints) {
    const ctx = await makeHome(t);
    const before = mailboxSnapshot(ctx);
    const permitDigest = fileDigest(ctx.permitPath);
    const activationDigest = fileDigest(ctx.activationPath);
    const approval = engine(ctx).preflight('upgrade').approval;
    await assert.rejects(
      engine(ctx, { onBoundary: crashAt(boundary, status) }).apply({ action: 'upgrade', approval }),
      /deterministic crash/,
    );
    // The same approval resumes the interrupted plan to completion. A crash
    // before the one-flush seal leaves no sealed intent yet: the resume is a
    // fresh apply with the same approval, which is equally idempotent.
    const resumed = engine(ctx).preflight('upgrade');
    assert.equal(resumed.state.phase, boundary === 'intent' && status === 'red' ? 'fresh' : 'resuming');
    assert.equal(resumed.approval, approval);
    const result = await engine(ctx).apply({ action: 'upgrade', approval });
    assert.equal(result.applied, true, `${boundary} ${status} must be resumable`);
    assert.equal(pluginState(ctx), 'candidate');
    assert.equal(readProductionSupervisionPermit({ directory: ctx.dataDir, packageSha256: ctx.manifestSha256 }).packageSha256, ctx.manifestSha256);
    if (fileDigest(ctx.permitPath) !== permitDigest) permitEverSwapped = true;
    assert.equal(fileDigest(join(ctx.workDir, `permit-retained-${result.planId}.json`)), permitDigest,
      'the exact old permit bytes must be retained');
    assert.equal(fileDigest(ctx.activationPath), activationDigest, 'activation.json must stay byte-identical');
    assertMailboxUntouched(ctx, before);
    assert.equal(readdirSync(ctx.workDir).some(entry => entry.startsWith('staged-')), false,
      'the resumed plan must consume its staging tree');
  }
  assert.ok(permitEverSwapped, 'the loop must have reached the permit swap');
});

test('interrupted rollbacks resume idempotently with the same approval', async t => {
  const crashPoints = [
    ['baseline-returned', 'red'], ['baseline-returned', 'green'],
    ['permit-restored', 'red'], ['permit-restored', 'green'],
    ['plan-retracted', 'red'],
  ];
  for (const [boundary, status] of crashPoints) {
    const ctx = await makeHome(t);
    const approval = engine(ctx).preflight('upgrade').approval;
    const upgraded = await engine(ctx).apply({ action: 'upgrade', approval });
    const before = mailboxSnapshot(ctx);
    const rolling = engine(ctx).preflight('rollback');
    await assert.rejects(
      engine(ctx, { onBoundary: crashAt(boundary, status) }).apply({ action: 'rollback', approval: rolling.approval }),
      /deterministic crash/,
    );
    const result = await engine(ctx).apply({ action: 'rollback', approval: rolling.approval });
    assert.equal(result.rolledBack, true, `${boundary} ${status} must be resumable`);
    assert.equal(pluginState(ctx), 'baseline');
    assert.equal(fileDigest(join(ctx.workDir, `permit-retracted-${upgraded.planId}.json`)),
      sha256(upgradedPermitBytes(ctx, ctx.manifestSha256)), 'the 0.5.1 permit bytes are retained as evidence');
    assertMailboxUntouched(ctx, before);
    assert.equal(readdirSync(ctx.workDir).some(entry => entry.startsWith('staged-') || entry.startsWith('retained-')), false,
      'no active cutover trees may remain');
  }
});

test('a recorded rollback cannot reverse direction after a crash; finish returning the exact baseline', async t => {
  const ctx=await makeHome(t);
  const up=engine(ctx).preflight('upgrade').approval;
  const upgraded=await engine(ctx).apply({action:'upgrade',approval:up});
  const before=mailboxSnapshot(ctx);
  const rolling=engine(ctx).preflight('rollback');
  await assert.rejects(engine(ctx,{onBoundary:crashAt('permit-restored','red')}).apply({action:'rollback',approval:rolling.approval}),/deterministic crash/);
  const rejected=join(ctx.workDir,`rejected-${upgraded.planId}`);
  assert.equal(pluginState(ctx),'baseline');assert(existsSync(rejected));
  const evidence=fileDigest(join(rejected,'session-crew-manifest.json'));
  assertRefusedSync(()=>engine(ctx).preflight('upgrade'),'HANDOFF_ROLLBACK_IN_PROGRESS');
  await assertRefused(engine(ctx).apply({action:'upgrade',approval:up}),'HANDOFF_ROLLBACK_IN_PROGRESS');
  assert.equal(pluginState(ctx),'baseline');assert.equal(fileDigest(join(rejected,'session-crew-manifest.json')),evidence);
  assert.equal((await engine(ctx).apply({action:'rollback',approval:rolling.approval})).rolledBack,true);
  assert.equal(pluginState(ctx),'baseline');assertMailboxUntouched(ctx,before);
});

test('a pre-existing rejected tree refuses rollback before moving any installed code', async t => {
  const ctx=await makeHome(t);
  const up=engine(ctx).preflight('upgrade').approval;
  const upgraded=await engine(ctx).apply({action:'upgrade',approval:up});
  const occupied=join(ctx.workDir,`rejected-${upgraded.planId}`);
  mkdirSync(occupied);writeFileSync(join(occupied,'keep.txt'),'Keep this exact evidence.');
  const before=mailboxSnapshot(ctx);const permit=fileDigest(ctx.permitPath);
  await assertRefused(engine(ctx).apply({action:'rollback',approval:engine(ctx).preflight('rollback').approval}),'HANDOFF_AMBIGUOUS');
  assert.equal(pluginState(ctx),'candidate');assert.equal(fileDigest(ctx.permitPath),permit);
  assert.equal(readFileSync(join(occupied,'keep.txt'),'utf8'),'Keep this exact evidence.');assertMailboxUntouched(ctx,before);
});

test('a rollback resumes an interrupted permit swap whose live permit is missing', async t => {
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight('upgrade').approval;
  const upgraded = await engine(ctx).apply({ action: 'upgrade', approval });
  const permitDigest = fileDigest(join(ctx.workDir, `permit-retained-${upgraded.planId}.json`));
  // Simulate the crash window between the two permit renames of the restore:
  // the 0.5.1 permit is archived, the retained 0.5.0 bytes are not yet back.
  renameSync(ctx.permitPath, join(ctx.workDir, `permit-retracted-${upgraded.planId}.json`));
  const rolling = engine(ctx).preflight('rollback');
  assert.equal(rolling.state.phase, 'rolling-back');
  const result = await engine(ctx).apply({ action: 'rollback', approval: rolling.approval });
  assert.equal(result.rolledBack, true);
  assert.equal(pluginState(ctx), 'baseline');
  assert.equal(fileDigest(ctx.permitPath), permitDigest, 'the exact old permit bytes must be restored');
  assert.equal(existsSync(join(ctx.workDir, `permit-retained-${upgraded.planId}.json`)), false);
});

test('a two-link publication pair is normalized by the rollback before anything else', async t => {
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight('upgrade').approval;
  const upgraded = await engine(ctx).apply({ action: 'upgrade', approval });
  // Simulate the crash window after the no-replace link but before the
  // duplicate name was removed: both names are one file with the exact new
  // permit bytes.
  const temporary = `${ctx.permitPath}.tmp-${upgraded.planId}`;
  linkSync(ctx.permitPath, temporary);
  assert.equal(lstatSync(ctx.permitPath).nlink, 2);
  const rolling = engine(ctx).preflight('rollback');
  const result = await engine(ctx).apply({ action: 'rollback', approval: rolling.approval });
  assert.equal(result.rolledBack, true);
  assert.equal(existsSync(temporary), false, 'the duplicate publication name must be removed');
  assert.equal(pluginState(ctx), 'baseline');
});

test('a rollback deterministically reseals a plan interrupted before its one-flush seal', async t => {
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight('upgrade').approval;
  await assert.rejects(
    engine(ctx, { onBoundary: crashAt('intent', 'red') }).apply({ action: 'upgrade', approval }),
    /deterministic crash/,
  );
  const rolling = engine(ctx).preflight('rollback');
  assert.equal(rolling.state.phase, 'interrupted-seal');
  assert.match(rolling.state.planId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  const result = await engine(ctx).apply({ action: 'rollback', approval: rolling.approval });
  assert.equal(result.rolledBack, true);
  assert.equal(pluginState(ctx), 'baseline');
  assert.equal(result.boundaries['intent'], 'green');
  assert.equal(result.boundaries['plan-retracted'], 'green');
});

// ----------------------------------------------------------------- refusals

test('non-WAL, non-paused and in-flight mailboxes are refused before anything moves', async t => {
  // A non-WAL mailbox is not the supported activation layout.
  const wal = await makeHome(t);
  withDb(wal.dbPath, db => { db.exec('PRAGMA journal_mode=delete'); db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); });
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(wal.dbPath + suffix)) rmSync(wal.dbPath + suffix, { force: true });
  }
  assertRefusedSync(() => engine(wal).preflight('upgrade'), 'HANDOFF_CATALOG');
  assert.equal(pluginState(wal), 'baseline');
  // An active run policy is not a paused mailbox.
  const active = await makeHome(t);
  withDb(active.dbPath, db => { makeRunMode(db).set('active'); });
  settleMailbox(active.dbPath);
  assertRefusedSync(() => engine(active).preflight('upgrade'), 'HANDOFF_NOT_PAUSED');
  // Unconfirmed deliveries and active blocking waits refuse the cutover.
  const busy = await makeHome(t);
  const now = Date.now();
  withDb(busy.dbPath, db => {
    db.prepare(
      `INSERT INTO mail (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title,
       text, reply_to, kind, status, attempts, lease_until, last_error, delivered_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending',0,0,null,null)`,
    ).run('mail_sc_handoff_pending', now, MANAGER, 'build', 'm', busy.root, WORKER, 'sc-handoff',
      'Synthetic pending mail.', null, 'send');
  });
  settleMailbox(busy.dbPath);
  assertRefusedSync(() => engine(busy).preflight('upgrade'), 'HANDOFF_WORK_IN_FLIGHT');
});

test('a present supervision grant refuses both actions', async t => {
  const ctx = await makeHome(t);
  // The approval is taken while the profile is still clean, then the grant
  // appears: both the upgrade and the rollback refuse it and move nothing.
  const approval = engine(ctx).preflight('upgrade').approval;
  writeFileSync(ctx.grantPath, 'synthetic operator grant bytes');
  await assertRefused(engine(ctx).apply({ action: 'upgrade', approval }), 'HANDOFF_GRANT_PRESENT');
  assert.equal(pluginState(ctx), 'baseline');
  assert.equal(existsSync(ctx.grantPath), true, 'the grant bytes are retained, never overwritten by the engine');
  // After a completed upgrade, a grant equally refuses the rollback.
  const ctx2 = await makeHome(t);
  const upgradeApproval = engine(ctx2).preflight('upgrade').approval;
  await engine(ctx2).apply({ action: 'upgrade', approval: upgradeApproval });
  writeFileSync(ctx2.grantPath, 'synthetic operator grant bytes');
  const rollingApproval = engine(ctx2).preflight('rollback');
  await assertRefused(engine(ctx2).apply({ action: 'rollback', approval: rollingApproval.approval }), 'HANDOFF_GRANT_PRESENT');
  assert.equal(pluginState(ctx2), 'candidate');
  assert.equal(existsSync(ctx2.grantPath), true);
});

test('foreign, unknown or linked permit bytes are refused, never overwritten', async t => {
  // A permit pinning some other package than the exact 0.5.0 baseline.
  const foreign = await makeHome(t);
  writeFileSync(foreign.permitPath, canonicalProductionSupervisionPermit({
    ...foreign.permitRecord, packageSha256: sha256('some other package'),
  }));
  assertRefusedSync(() => engine(foreign).preflight('upgrade'), 'HANDOFF_PERMIT');
  assert.equal(pluginState(foreign), 'baseline');
  // Unknown bytes at the canonical permit path.
  const unknown = await makeHome(t);
  writeFileSync(unknown.permitPath, 'not json at all');
  assertRefusedSync(() => engine(unknown).preflight('upgrade'), 'HANDOFF_PERMIT');
  // A hardlink-aliased permit is not one plain file.
  const aliased = await makeHome(t);
  linkSync(aliased.permitPath, join(aliased.dataDir, 'permit-alias.json'));
  assertRefusedSync(() => engine(aliased).preflight('upgrade'), 'HANDOFF_PERMIT');
  rmSync(join(aliased.dataDir, 'permit-alias.json'), { force: true });
  // During a completed upgrade, foreign live permit bytes stop the rollback.
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight('upgrade').approval;
  await engine(ctx).apply({ action: 'upgrade', approval });
  writeFileSync(ctx.permitPath, canonicalProductionSupervisionPermit({
    ...ctx.permitRecord, packageSha256: sha256('a third package'),
  }));
  const rolling = engine(ctx).preflight('rollback');
  assert.equal(rolling.state.permit.pins, 'unknown');
  await assertRefused(engine(ctx).apply({ action: 'rollback', approval: rolling.approval }), 'HANDOFF_PERMIT_UNKNOWN');
  assert.equal(pluginState(ctx), 'candidate');
});

test('the frozen baseline pin refuses any other 0.5.0-shaped tree', async t => {
  const ctx = await makeHome(t);
  // Same profile, version and schema, but different bytes: its manifest
  // digest cannot be the pinned 0.5.0 artifact.
  const shapeRoot = fixtureRoot(t, 'sc-handoff-shape-');
  const dir = join(shapeRoot, 'candidate-shape');
  cpSync((await v050()).directory, dir, { recursive: true });
  writeFileSync(join(dir, 'dist', 'release-profile.js'),
    readFileSync(join(dir, 'dist', 'release-profile.js'), 'utf8') + '\n// a byte of drift\n');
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
    displayName: 'Session Crew', pluginID: 'opencode-session-link', version: '0.5.0',
    schemaVersion: 2, mailboxSchemaVersion: 2, profile: 'supervision-release',
    files: files.filter(name => name !== 'session-crew-manifest.json').map(name => {
      const bytes = readFileSync(join(dir, name));
      return { path: name, sha256: sha256(bytes), bytes: bytes.length };
    }),
  };
  writeFileSync(join(dir, 'session-crew-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  cpSync(dir, ctx.pluginDir, { recursive: true });
  assertRefusedSync(() => engine(ctx).preflight('upgrade'), 'HANDOFF_PACKAGE_MARKER');
});

test('tampered baseline or candidate bytes are refused before any move', async t => {
  const ctx = await makeHome(t);
  const distFile = join(ctx.pluginDir, 'dist', 'assignments.js');
  writeFileSync(distFile, readFileSync(distFile, 'utf8') + '\n// tampered\n');
  assertRefusedSync(() => engine(ctx).preflight('upgrade'), 'HANDOFF_PACKAGE_ENTRY');
  const ctx2 = await makeHome(t);
  const candidateFile = join(ctx2.packageDir, 'dist', 'assignment-handoff.js');
  writeFileSync(candidateFile, 'tampered candidate bytes\n');
  assertRefusedSync(() => engine(ctx2).preflight('upgrade'), 'HANDOFF_PACKAGE_ENTRY');
  assert.equal(pluginState(ctx2), 'baseline');
  // An unlisted stowaway file in the candidate package is refused too.
  const ctx3 = await makeHome(t);
  writeFileSync(join(ctx3.packageDir, 'stowaway.js'), 'unlisted\n');
  assertRefusedSync(() => engine(ctx3).preflight('upgrade'), 'HANDOFF_PACKAGE_INVENTORY');
});

test('a replaced mailbox file is refused through both permits', async t => {
  const ctx = await makeHome(t);
  const replacement = join(ctx.root, 'replacement.db');
  copyFileSync(ctx.dbPath, replacement);
  withDb(replacement, db => { makeRunMode(db).set('paused'); });
  // A true file replacement: remove the original, then move the copy in, so
  // the canonical path holds a different physical file than both permits pin.
  rmSync(ctx.dbPath);
  renameSync(replacement, ctx.dbPath);
  assertRefusedSync(() => engine(ctx).preflight('upgrade'), 'HANDOFF_MAILBOX_REPLACED');
});

test('offline must be synchronously proven before every step', async t => {
  const ctx = await makeHome(t);
  const before = mailboxSnapshot(ctx);
  const approval = engine(ctx).preflight('upgrade').approval;
  await assertRefused(engine(ctx, { assertOffline: () => false }).apply({ action: 'upgrade', approval }), 'HANDOFF_NOT_OFFLINE');
  assert.equal(pluginState(ctx), 'baseline');
  assert.equal(existsSync(ctx.workDir), false, 'a refused offline step must not leave a work directory');
  assertMailboxUntouched(ctx, before);
});

test('a live lock holder is refused and a provably dead one is archived through the gate', async t => {
  const ctx = await makeHome(t);
  const approval = engine(ctx).preflight('upgrade').approval;
  writeFileSync(ctx.lockPath, `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`);
  await assertRefused(engine(ctx).apply({ action: 'upgrade', approval }), 'HANDOFF_LOCK_BUSY');
  assert.equal(existsSync(ctx.lockPath), true, 'the live holder lock is never removed');
  assert.equal(pluginState(ctx), 'baseline');
  // A provably dead holder is reclaimed only through the existing gate.
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
  assert.equal(child.status, 0);
  writeFileSync(ctx.lockPath, `${JSON.stringify({ pid: child.pid, at: Date.now() - 60000 })}\n`);
  const result = await engine(ctx).apply({ action: 'upgrade', approval });
  assert.equal(result.applied, true);
  assert.equal(pluginState(ctx), 'candidate');
  assert.equal(readdirSync(ctx.workDir).some(entry => entry.startsWith('retracted-lock-')), true,
    'the stale lock is archived as evidence inside the work root');
  assert.equal(existsSync(ctx.lockPath), false, 'the engine releases its own lock');
});

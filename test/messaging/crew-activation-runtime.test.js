// Focused activation-lane tests: the explicit 0.4.0 activation build, the
// shared permit reader, the release profile, and the activation runtime's
// startup validation (including refusals that must not write anything).
//
// All fixtures are synthetic and live under the approved Temp/opencode base.
// Fake homes are used only through os.homedir() with USERPROFILE redirected
// in an isolated test process; the real default home is never touched.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test, { after } from 'node:test';
import { buildSessionCrew } from '../../scripts/build-session-crew.mjs';
import { ACTIVATION_PERMIT_NAME, readActivationPermit } from '../../src/messaging/activation-permit.js';
import { ACTIVATION_PROFILE, ACTIVATION_VERSION, readActivationProfile, readReleaseProfile, verifyManifestFiles } from '../../src/messaging/release-profile.js';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const sha256 = value => createHash('sha256').update(value).digest('hex');
const tempBase = () => join(process.env.LOCALAPPDATA || tmpdir(), ...(process.env.LOCALAPPDATA ? ['Temp', 'opencode'] : ['opencode']));

function fixture(t, prefix) {
  mkdirSync(tempBase(), { recursive: true });
  const dir = mkdtempSync(join(tempBase(), `${prefix}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setHome(t, home) {
  const priorProfile = process.env.USERPROFILE;
  const priorHome = process.env.HOME;
  process.env.USERPROFILE = home;
  if (priorHome !== undefined) process.env.HOME = home;
  t.after(() => {
    if (priorProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = priorProfile;
    if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome;
  });
}

const dataDirOf = home => join(home, '.local', 'share', 'opencode', 'session-link');
const mailboxOf = home => join(dataDirOf(home), 'mailbox.db');

// Recursive file snapshot: relative path -> content hash (or 'dir').
function snapshot(root) {
  const out = {};
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { out[rel] = 'dir'; walk(join(dir, entry.name), rel); }
      else if (entry.isFile()) out[rel] = sha256(readFileSync(join(dir, entry.name)));
      else out[rel] = 'other';
    }
  };
  walk(root, '');
  return out;
}

function writePermit(home, packageSha256, overrides = {}) {
  const identity = statSync(mailboxOf(home), { bigint: true });
  const permit = {
    version: 1,
    planId: overrides.planId ?? '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    packageSha256,
    mailboxIdentity: { dev: String(identity.dev), ino: String(identity.ino) },
    ...overrides.permit,
  };
  writeFileSync(join(dataDirOf(home), ACTIVATION_PERMIT_NAME), `${JSON.stringify(permit, null, 2)}\n`);
  return permit;
}

function hostContext(projectDir) {
  const names = new Set();
  const context = {
    location: { directory: projectDir },
    session: { hook() {} },
    tool: { transform(edit) { edit({ add(tool) { names.add(tool.name); } }); } },
  };
  return { context, names };
}

// Shared, lazily created resources live for the whole file and are removed by
// a single file-level hook, not by the first test that touched them.
let activationPackage = null;
let activationPackageBase = null;
async function activationBuild() {
  if (!activationPackage) {
    mkdirSync(tempBase(), { recursive: true });
    activationPackageBase = mkdtempSync(join(tempBase(), 'activation-package-'));
    const built = buildSessionCrew(join(activationPackageBase, 'activation-pkg'), { activation: true });
    activationPackage = { ...built, manifestSha256: sha256(readFileSync(join(built.directory, 'session-crew-manifest.json'))) };
  }
  return activationPackage;
}

let templateHome = null;
let templateBase = null;
async function schema2TemplateHome(t) {
  if (!templateHome) {
    mkdirSync(tempBase(), { recursive: true });
    templateBase = mkdtempSync(join(tempBase(), 'activation-template-'));
    templateHome = join(templateBase, 'home');
    mkdirSync(templateHome);
    setHome(t, templateHome);
    const devServer = await import(`${pathToFileURL(join(REPO, 'src', 'messaging', 'server.js')).href}?fixture=${Math.random()}`);
    const { context } = hostContext(join(templateBase, 'project'));
    const dispose = await devServer.setup(context);
    await dispose();
  }
  return templateHome;
}

after(() => {
  if (activationPackageBase) rmSync(activationPackageBase, { recursive: true, force: true });
  if (templateBase) rmSync(templateBase, { recursive: true, force: true });
});

function caseHome(t, tag) {
  const base = fixture(t, `activation-${tag}-`);
  const home = join(base, 'home');
  mkdirSync(home);
  cpSync(templateHome, home, { recursive: true });
  return { home, base };
}

let importCounter = 0;
async function importActivationRuntime(pkg) {
  importCounter += 1;
  return import(`${pathToFileURL(join(pkg.directory, 'dist', 'index.js')).href}?case=${importCounter}`);
}

function openMailbox(home) {
  return new DatabaseSync(mailboxOf(home));
}

// ---------- build API ----------

test('the activation build is exactly 0.4.0 activation-release with schema1 manifest and mailbox2', t => {
  const base = fixture(t, 'activation-build-');
  const a = buildSessionCrew(join(base, 'a'), { activation: true });
  const b = buildSessionCrew(join(base, 'b'), { activation: true });
  assert.equal(a.manifest.version, '0.4.0');
  assert.equal(a.manifest.profile, ACTIVATION_PROFILE);
  assert.equal(a.manifest.schemaVersion, 1);
  assert.equal(a.manifest.mailboxSchemaVersion, 2);
  assert.equal(JSON.parse(readFileSync(join(a.directory, 'package.json'), 'utf8')).version, '0.4.0');
  assert.deepEqual(a.manifest, b.manifest);
  const paths = a.manifest.files.map(f => f.path);
  assert(paths.includes('dist/activation-permit.js'));
  assert(paths.includes('dist/release-profile.js'));
  assert(paths.includes('gui-experimental.cjs'));
  assert(paths.includes('skills/session-link-manager/SKILL.md'));
  assert.equal(sha256(readFileSync(join(a.directory, 'session-crew-manifest.json'))), sha256(readFileSync(join(b.directory, 'session-crew-manifest.json'))));

  assert.throws(() => buildSessionCrew(join(base, 'c'), { activation: true, coreOnly: true }), /cannot be built core-only/);
  assert(!existsSync(join(base, 'c')));
});

test('dev and core builds keep their versions and the development stage fence', t => {
  const base = fixture(t, 'activation-devbuild-');
  const dev = buildSessionCrew(join(base, 'dev'));
  assert.equal(dev.manifest.version, '0.4.0-dev');
  assert.equal(dev.manifest.profile, 'release');
  const core = buildSessionCrew(join(base, 'core'), { coreOnly: true });
  assert.equal(core.manifest.version, '0.4.0-dev');
  assert.equal(core.manifest.profile, 'core-qualification');
  // The development source tree is not an activation code tree.
  assert.equal(readActivationProfile(), null);
  assert.equal(readReleaseProfile(), null);
});

test('the CLI builds the activation package only with an explicit --activation flag', t => {
  const base = fixture(t, 'activation-cli-');
  const out = execFileSync(process.execPath, [join(REPO, 'scripts', 'build-session-crew.mjs'), join(base, 'pkg'), '--activation'], { encoding: 'utf8' });
  const built = JSON.parse(out);
  assert.equal(built.manifest.version, '0.4.0');
  assert.equal(built.manifest.profile, ACTIVATION_PROFILE);
  assert.equal(built.manifest.schemaVersion, 1);
  assert.equal(built.manifest.mailboxSchemaVersion, 2);
  let failed;
  try {
    execFileSync(process.execPath, [join(REPO, 'scripts', 'build-session-crew.mjs'), join(base, 'both'), '--core-only', '--activation']);
    failed = null;
  } catch (error) { failed = error; }
  assert(failed, 'combined flags must fail');
  assert.equal(failed.status, 2);
  assert.match(String(failed.stderr), /Usage/);
  assert(!existsSync(join(base, 'both')));
});

// ---------- shared permit reader ----------

test('readActivationPermit accepts only the exact frozen permit shape', t => {
  const base = fixture(t, 'activation-permit-');
  const dir = join(base, 'mailbox');
  mkdirSync(dir);
  const good = {
    version: 1,
    // The installer publishes a UUID v4 plan digest; any one-line opaque id is
    // accepted, including this exact form.
    planId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    packageSha256: 'a'.repeat(64),
    mailboxIdentity: { dev: '1234567890123456789', ino: '9876543210987654321' },
  };
  const put = value => writeFileSync(join(dir, ACTIVATION_PERMIT_NAME), typeof value === 'string' ? value : `${JSON.stringify(value)}\n`);
  put(good);
  assert.deepEqual(
    readActivationPermit({ directory: dir, packageSha256: 'a'.repeat(64) }),
    { version: 1, planId: good.planId, packageSha256: 'a'.repeat(64), mailboxIdentity: { dev: '1234567890123456789', ino: '9876543210987654321' } },
  );
  assert.throws(() => readActivationPermit({ directory: dir, packageSha256: 'b'.repeat(64) }), /pins package/);

  const badPermits = [
    ['not json', 'not valid JSON'],
    ['array', '[1,2]'],
    ['wrong version', { ...good, version: 2 }],
    ['string version', { ...good, version: '1' }],
    ['extra key', { ...good, extra: 1 }],
    ['missing key', { version: 1, planId: 'p', packageSha256: 'a'.repeat(64) }],
    ['identity extra key', { ...good, mailboxIdentity: { dev: '1', ino: '2', nlink: '1' } }],
    ['non-canonical decimal', { ...good, mailboxIdentity: { dev: '007', ino: '2' } }],
    ['negative decimal', { ...good, mailboxIdentity: { dev: '-1', ino: '2' } }],
    ['float identity', { ...good, mailboxIdentity: { dev: '1.0', ino: '2' } }],
    ['numeric identity', { ...good, mailboxIdentity: { dev: 1, ino: 2 } }],
    ['empty planId', { ...good, planId: '' }],
    ['control chars in planId', { ...good, planId: 'a\nb' }],
    ['bad package sha', { ...good, packageSha256: 'A'.repeat(64) }],
  ];
  for (const [label, value] of badPermits) {
    put(value);
    assert.throws(() => readActivationPermit({ directory: dir, packageSha256: 'a'.repeat(64) }), { name: 'ActivationPermitError' }, label);
  }
  rmSync(join(dir, ACTIVATION_PERMIT_NAME));
  assert.throws(() => readActivationPermit({ directory: dir, packageSha256: 'a'.repeat(64) }), { code: 'ACTIVATION_PERMIT_MISSING' });
  assert.throws(() => readActivationPermit({ directory: dir }), /packageSha256/);
  assert.throws(() => readActivationPermit({ directory: dir, packageSha256: 'a'.repeat(64), extra: 1 }), /accepts only/);
});

test('a linked activation permit is refused', t => {
  const base = fixture(t, 'activation-permit-link-');
  const dir = join(base, 'mailbox');
  mkdirSync(dir);
  const permit = { version: 1, planId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301', packageSha256: 'a'.repeat(64), mailboxIdentity: { dev: '1', ino: '2' } };
  const permitPath = join(dir, ACTIVATION_PERMIT_NAME);
  writeFileSync(permitPath, JSON.stringify(permit));
  // A hard link needs no special privilege on Windows and must also be
  // refused: the published permit is a single plain file.
  linkSync(permitPath, join(base, 'alias.json'));
  assert.throws(() => readActivationPermit({ directory: dir, packageSha256: 'a'.repeat(64) }), { code: 'ACTIVATION_PERMIT_NOT_PLAIN' });
  rmSync(join(base, 'alias.json'));
  assert.deepEqual(
    readActivationPermit({ directory: dir, packageSha256: 'a'.repeat(64) }),
    { ...permit, mailboxIdentity: { dev: '1', ino: '2' } },
  );
  try {
    rmSync(permitPath);
    symlinkSync(join(base, 'real.json'), permitPath);
  } catch {
    t.skip('symlinks are not available in this environment');
    return;
  }
  writeFileSync(join(base, 'real.json'), JSON.stringify(permit));
  assert.throws(() => readActivationPermit({ directory: dir, packageSha256: 'a'.repeat(64) }), { code: 'ACTIVATION_PERMIT_NOT_PLAIN' });
});

// ---------- release profile ----------

test('the release profile pins the activation values and verifies package bytes', t => {
  const base = fixture(t, 'activation-profile-');
  const pkg = join(base, 'pkg');
  mkdirSync(join(pkg, 'dist'), { recursive: true });
  const source = 'export const x = 1;\n';
  writeFileSync(join(pkg, 'dist', 'index.js'), source);
  const manifest = {
    displayName: 'Session Crew', pluginID: 'opencode-session-link', version: '0.4.0', schemaVersion: 1, mailboxSchemaVersion: 2,
    profile: 'activation-release',
    files: [{ path: 'dist/index.js', sha256: sha256(Buffer.from(source)), bytes: Buffer.byteLength(source) }],
  };
  const putManifest = () => writeFileSync(join(pkg, 'session-crew-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  putManifest();
  const profile = readActivationProfile(join(pkg, 'dist'));
  assert.equal(profile.version, ACTIVATION_VERSION);
  assert.equal(profile.profile, ACTIVATION_PROFILE);
  assert.equal(typeof profile.manifestSha256, 'string');
  assert.equal(verifyManifestFiles(profile), true);

  manifest.version = '0.4.1';
  putManifest();
  assert.throws(() => readActivationProfile(join(pkg, 'dist')), /exactly 0\.4\.0/);

  manifest.version = '0.4.0';
  manifest.profile = 'release';
  putManifest();
  assert.equal(readActivationProfile(join(pkg, 'dist')), null);

  manifest.profile = 'activation-release';
  putManifest();
  writeFileSync(join(pkg, 'dist', 'index.js'), 'export const x = 2;\n'); // tampered bytes
  const tampered = readActivationProfile(join(pkg, 'dist'));
  assert.throws(() => verifyManifestFiles(tampered), /does not match the release manifest/);
});

// ---------- activation runtime startup ----------

test('the activation runtime starts on a paused and an active canonical default mailbox', async t => {
  const pkg = await activationBuild();
  const template = await schema2TemplateHome(t);

  for (const mode of ['paused', 'active']) {
    const { home, base } = caseHome(t, `start-${mode}`);
    if (mode === 'active') {
      const db = openMailbox(home);
      db.prepare(`UPDATE crew_run_mode SET mode='active' WHERE id=1`).run();
      db.close();
    }
    writePermit(home, pkg.manifestSha256);
    setHome(t, home);
    const logPath = join(dataDirOf(home), 'session-link.log');
    const logBefore = readFileSync(logPath, 'utf8');
    const runtime = await importActivationRuntime(pkg);
    const { context, names } = hostContext(join(base, 'project'));
    const dispose = await runtime.setup(context);
    try {
      assert.equal(names.size, 22);
      assert(names.has('session_link_send'));
      assert(names.has('session_link_run_start'));
      // Log side effects are allowed only after verification passed.
      assert.match(readFileSync(logPath, 'utf8').slice(logBefore.length), /setup complete/);
    } finally {
      await dispose();
    }
    const db = openMailbox(home);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
    assert.equal(db.prepare('SELECT mode FROM crew_run_mode').get().mode, mode);
    db.close();
  }
});

test('refusals happen before any write: missing or malformed permit, incompatible package', async t => {
  const pkg = await activationBuild();
  await schema2TemplateHome(t);
  const cases = [
    ['missing-permit', home => {}],
    ['malformed-permit', home => writeFileSync(join(dataDirOf(home), ACTIVATION_PERMIT_NAME), '{')],
    ['incompatible-package', home => writePermit(home, 'c'.repeat(64))],
  ];
  for (const [label, mutate] of cases) {
    const { home } = caseHome(t, `refuse-${label}`);
    mutate(home);
    setHome(t, home);
    const runtime = await importActivationRuntime(pkg);
    const before = snapshot(home);
    await assert.rejects(() => runtime.setup(hostContext(join(home, 'project')).context), /activation refused startup/);
    assert.deepEqual(snapshot(home), before, label);
  }
});

test('a missing mailbox or an empty home is refused without creating anything', async t => {
  const pkg = await activationBuild();
  const base = fixture(t, 'activation-nodir-');
  const home = join(base, 'home');
  mkdirSync(home);
  setHome(t, home);
  const runtime = await importActivationRuntime(pkg);
  await assert.rejects(() => runtime.setup(hostContext(home).context), /activation refused startup/);
  assert.deepEqual(readdirSync(home), []);
});

test('a schema-1 mailbox is refused without any migration or table creation', async t => {
  const pkg = await activationBuild();
  const base = fixture(t, 'activation-schema1-');
  const home = join(base, 'home');
  mkdirSync(dataDirOf(home), { recursive: true });
  const db = new DatabaseSync(mailboxOf(home));
  db.exec('PRAGMA user_version = 1');
  db.exec('CREATE TABLE legacy (id TEXT)');
  db.close();
  writePermit(home, pkg.manifestSha256);
  setHome(t, home);
  const before = snapshot(home);
  const runtime = await importActivationRuntime(pkg);
  await assert.rejects(() => runtime.setup(hostContext(home).context), /not exactly 2/);
  assert.deepEqual(snapshot(home), before);
  const check = new DatabaseSync(mailboxOf(home));
  assert.equal(check.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get().n, 1);
  check.close();
});

test('a missing run-mode policy or invalid mode is refused without repair', async t => {
  const pkg = await activationBuild();
  await schema2TemplateHome(t);
  for (const [label, sql] of [
    ['missing-policy', 'DROP TABLE crew_run_mode'],
    ['invalid-policy', `UPDATE crew_run_mode SET epoch='not-a-uuid' WHERE id=1`],
    ['missing-admission-trigger', 'DROP TRIGGER trg_assignment_outbox_mail_status'],
    ['different-admission-trigger', `DROP TRIGGER trg_request_items_admission;
      CREATE TRIGGER trg_request_items_admission AFTER UPDATE ON mail BEGIN SELECT 1; END;`],
  ]) {
    const { home } = caseHome(t, `mode-${label}`);
    const db = openMailbox(home);
    db.exec(sql);
    db.close();
    writePermit(home, pkg.manifestSha256);
    setHome(t, home);
    const before = snapshot(home);
    const runtime = await importActivationRuntime(pkg);
    const { context, names } = hostContext(join(home, 'project'));
    await assert.rejects(() => runtime.setup(context), /activation refused startup/);
    assert.equal(names.size, 0);
    const after = snapshot(home);
    // A read-only SQLite open can materialize WAL/SHM metadata. It must
    // not write a frame, touch the database, log, or repair the catalog.
    for (const name of Object.keys(after).filter(name => !(name in before))) {
      assert.match(name, /\/mailbox\.db-(?:wal|shm)$/);
      if (name.endsWith('-wal')) assert.equal(statSync(join(home, name)).size, 0);
      delete after[name];
    }
    assert.deepEqual(after, before, label);
    const check = new DatabaseSync(mailboxOf(home), { readOnly: true });
    assert.equal(check.prepare(`SELECT count(*) n FROM sqlite_master WHERE type='table' AND name='crew_run_mode'`).get().n,
      label === 'missing-policy' ? 0 : 1);
    check.close();
  }
});

test('a linked mailbox sidecar is refused before SQLite or tool setup', async t => {
  const pkg = await activationBuild();
  await schema2TemplateHome(t);
  const { home, base } = caseHome(t, 'linked-sidecar');
  writePermit(home, pkg.manifestSha256);
  const witness = join(base, 'sidecar-witness.txt');
  writeFileSync(witness, 'synthetic witness');
  linkSync(witness, mailboxOf(home) + '-wal');
  setHome(t, home);
  const runtime = await importActivationRuntime(pkg);
  const { context, names } = hostContext(join(home, 'project'));
  await assert.rejects(() => runtime.setup(context), /sidecar.*not a plain, single-link/);
  assert.equal(names.size, 0);
  assert.equal(readFileSync(witness, 'utf8'), 'synthetic witness');
});

test('links anywhere in the activation path are refused', async t => {
  const pkg = await activationBuild();
  await schema2TemplateHome(t);
  let linksAvailable = true;

  const permitLink = caseHome(t, 'link-permit');
  writePermit(permitLink.home, pkg.manifestSha256);
  linksAvailable = replaceWithLink(join(dataDirOf(permitLink.home), ACTIVATION_PERMIT_NAME)) && linksAvailable;
  setHome(t, permitLink.home);
  let runtime = await importActivationRuntime(pkg);
  await assert.rejects(() => runtime.setup(hostContext(permitLink.home).context), /activation refused startup/);

  const dbLink = caseHome(t, 'link-mailbox');
  writePermit(dbLink.home, pkg.manifestSha256);
  linksAvailable = replaceWithLink(mailboxOf(dbLink.home)) && linksAvailable;
  setHome(t, dbLink.home);
  runtime = await importActivationRuntime(pkg);
  await assert.rejects(() => runtime.setup(hostContext(dbLink.home).context), /activation refused startup/);

  if (!linksAvailable) t.skip('symlinks are not available in this environment');
});

function replaceWithLink(path) {
  const real = `${path}.real`;
  cpSync(path, real);
  rmSync(path);
  try {
    symlinkSync(real, path);
    return true;
  } catch {
    // Leave the file absent: a missing mailbox/permit must also be refused.
    return false;
  }
}

test('an alternative data env is refused even when it points at the canonical mailbox', async t => {
  const pkg = await activationBuild();
  await schema2TemplateHome(t);
  const { home } = caseHome(t, 'env-override');
  writePermit(home, pkg.manifestSha256);
  setHome(t, home);
  const prior = process.env.SESSION_LINK_DATA_DIR;
  process.env.SESSION_LINK_DATA_DIR = dataDirOf(home);
  try {
    const runtime = await importActivationRuntime(pkg);
    await assert.rejects(() => runtime.setup(hostContext(home).context), /activation refused startup/);
  } finally {
    if (prior === undefined) delete process.env.SESSION_LINK_DATA_DIR; else process.env.SESSION_LINK_DATA_DIR = prior;
  }
});

test('tampered package bytes are refused even with a permit for the intact manifest', async t => {
  const pkg = await activationBuild();
  await schema2TemplateHome(t);
  const base = fixture(t, 'activation-tamper-');
  const tamperedDir = join(base, 'pkg');
  cpSync(pkg.directory, tamperedDir, { recursive: true });
  const target = join(tamperedDir, 'dist', 'delivery.js');
  writeFileSync(target, `${readFileSync(target, 'utf8')}\n// tampered\n`);
  const tamperedPkg = { directory: tamperedDir };
  const { home } = caseHome(t, 'tamper');
  writePermit(home, pkg.manifestSha256);
  setHome(t, home);
  const runtime = await importActivationRuntime(tamperedPkg);
  await assert.rejects(() => runtime.setup(hostContext(home).context), /activation refused startup/);
});

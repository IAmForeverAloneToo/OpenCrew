// Focused supervision-cutover candidate tests: the frozen 0.5.0-rc.1 build,
// the shared supervision-release marker reader, the qualification-home
// check, and the candidate runtime's startup validation (including
// refusals that must not write anything and the intact 0.4 activation
// permit contract).
//
// All fixtures are synthetic and live under the approved Temp/opencode base
// in sc-activation-qualification-* private homes. Fake homes are used only
// through redirected USERPROFILE/HOME/LOCALAPPDATA in an isolated test
// process; the real default home is never touched.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test, { after } from 'node:test';
import { buildOpenCrew } from '../../scripts/build-opencrew.mjs';
import { ACTIVATION_PERMIT_NAME } from '../../src/messaging/activation-permit.js';
import {
  SUPERVISION_BASELINE_MANIFEST_SHA256, SUPERVISION_RELEASE_NAME, isSupervisionQualificationHome, readSupervisionCutoverPermit,
} from '../../src/messaging/supervision-release-guard.js';
import {
  SUPERVISION_CUTOVER_PROFILE, SUPERVISION_CUTOVER_VERSION, readSupervisionCutoverProfile,
} from '../../src/messaging/release-profile.js';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const sha256 = value => createHash('sha256').update(value).digest('hex');
// Capture the approved temp base before any test redirects LOCALAPPDATA.
const TEMP_BASE = join(process.env.LOCALAPPDATA || tmpdir(), ...(process.env.LOCALAPPDATA ? ['Temp', 'opencode'] : ['opencode']));

function fixture(t, prefix) {
  mkdirSync(TEMP_BASE, { recursive: true });
  const dir = mkdtempSync(join(TEMP_BASE, `${prefix}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A private qualification home: .../sc-activation-qualification-<tag+random>/home.
// The tag must stay alphanumeric: the runtime accepts exactly
// sc-activation-qualification-[A-Za-z0-9]+ as the parent directory name, and
// the home must sit directly under the approved Temp/opencode base.
function qualificationHome(t, tag) {
  mkdirSync(TEMP_BASE, { recursive: true });
  const parent = mkdtempSync(join(TEMP_BASE, `sc-activation-qualification-${tag}`));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const home = join(parent, 'home');
  mkdirSync(home);
  return home;
}

function setQualificationEnv(t, home) {
  const priorProfile = process.env.USERPROFILE;
  const priorHome = process.env.HOME;
  const priorLocal = process.env.LOCALAPPDATA;
  mkdirSync(join(home, 'AppData', 'Local'), { recursive: true });
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  process.env.LOCALAPPDATA = join(home, 'AppData', 'Local');
  t.after(() => {
    if (priorProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = priorProfile;
    if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome;
    if (priorLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = priorLocal;
  });
}

const dataDirOf = home => join(home, '.local', 'share', 'opencode', 'opencrew');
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

function mailboxIdentity(home) {
  const stat = statSync(mailboxOf(home), { bigint: true });
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

// The original 0.4 activation permit: intact, pinning the exact frozen 0.4
// manifest SHA and this exact mailbox.
function writeActivationPermit(home, packageSha256 = SUPERVISION_BASELINE_MANIFEST_SHA256) {
  const identity = mailboxIdentity(home);
  const permit = {
    version: 1,
    planId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    packageSha256,
    mailboxIdentity: identity,
  };
  writeFileSync(join(dataDirOf(home), ACTIVATION_PERMIT_NAME), `${JSON.stringify(permit, null, 2)}\n`);
  return permit;
}

// The secondary supervision-release marker: exact baseline, exact candidate
// package, same exact mailbox identity.
function writeSupervisionMarker(home, packageSha256, overrides = {}) {
  const marker = {
    version: 1,
    planId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    baselineManifestSha256: SUPERVISION_BASELINE_MANIFEST_SHA256,
    packageSha256,
    mailboxIdentity: mailboxIdentity(home),
    ...overrides,
  };
  writeFileSync(join(dataDirOf(home), SUPERVISION_RELEASE_NAME), `${JSON.stringify(marker, null, 2)}\n`);
  return marker;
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
let candidatePackage = null;
let candidatePackageBase = null;
function candidateBuild() {
  if (!candidatePackage) {
    mkdirSync(TEMP_BASE, { recursive: true });
    candidatePackageBase = mkdtempSync(join(TEMP_BASE, 'supervision-cutover-package-'));
    const built = buildOpenCrew(join(candidatePackageBase, 'supervision-cutover-pkg'), { supervisionCutover: true });
    candidatePackage = { ...built, manifestSha256: sha256(readFileSync(join(built.directory, 'opencrew-manifest.json'))) };
  }
  return candidatePackage;
}

let templateHome = null;
let templateBase = null;
async function schema2TemplateHome(t) {
  if (!templateHome) {
    mkdirSync(TEMP_BASE, { recursive: true });
    // The qualification layout the candidate requires: a private home named
    // exactly "home" inside sc-activation-qualification-<id> under the
    // approved Temp/opencode base. The dev server's stage fence accepts it,
    // so the development tree can build the synthetic schema-2 mailbox here.
    templateBase = mkdtempSync(join(TEMP_BASE, 'sc-activation-qualification-'));
    templateHome = join(templateBase, 'home');
    mkdirSync(templateHome);
    const priorProfile = process.env.USERPROFILE;
    const priorHome = process.env.HOME;
    process.env.USERPROFILE = templateHome;
    if (priorHome !== undefined) process.env.HOME = templateHome;
    t.after(() => {
      if (priorProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = priorProfile;
      if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome;
    });
    const devServer = await import(`${pathToFileURL(join(REPO, 'src', 'messaging', 'server.js')).href}?fixture=${Math.random()}`);
    const { context } = hostContext(join(templateBase, 'project'));
    const dispose = await devServer.setup(context);
    await dispose();
  }
  return templateHome;
}

after(() => {
  if (candidatePackageBase) rmSync(candidatePackageBase, { recursive: true, force: true });
  if (templateBase) rmSync(templateBase, { recursive: true, force: true });
});

function caseHome(t, tag) {
  const home = qualificationHome(t, tag);
  cpSync(templateHome, home, { recursive: true });
  return home;
}

let importCounter = 0;
async function importCandidateRuntime(pkg) {
  importCounter += 1;
  return import(`${pathToFileURL(join(pkg.directory, 'dist', 'index.js')).href}?case=${importCounter}`);
}

function openMailbox(home) {
  return new DatabaseSync(mailboxOf(home));
}

function snapshotEnv() {
  return { profile: process.env.USERPROFILE, home: process.env.HOME, local: process.env.LOCALAPPDATA };
}

function restoreEnv(saved) {
  const names = { profile: 'USERPROFILE', home: 'HOME', local: 'LOCALAPPDATA' };
  for (const key of Object.keys(names)) {
    if (saved[key] === undefined) delete process.env[names[key]]; else process.env[names[key]] = saved[key];
  }
}

// ---------- build API ----------

test('the supervision cutover build is exactly 0.5.0-rc.1 with profile, manifest schema 2 and mailbox 2', t => {
  const base = fixture(t, 'supervision-cutover-build-');
  const a = buildOpenCrew(join(base, 'a'), { supervisionCutover: true });
  const b = buildOpenCrew(join(base, 'b'), { supervisionCutover: true });
  assert.equal(a.manifest.version, SUPERVISION_CUTOVER_VERSION);
  assert.equal(a.manifest.profile, SUPERVISION_CUTOVER_PROFILE);
  assert.equal(a.manifest.schemaVersion, 2);
  assert.equal(a.manifest.mailboxSchemaVersion, 2);
  assert.equal(JSON.parse(readFileSync(join(a.directory, 'package.json'), 'utf8')).version, SUPERVISION_CUTOVER_VERSION);
  const readme = readFileSync(join(a.directory, 'README.md'), 'utf8');
  assert.match(readme, /0\.5\.0-rc\.1 private cutover candidate/);
  assert.doesNotMatch(readme, /0\.4 development qualification only/);
  assert.deepEqual(a.manifest, b.manifest);
  assert.equal(sha256(readFileSync(join(a.directory, 'opencrew-manifest.json'))), sha256(readFileSync(join(b.directory, 'opencrew-manifest.json'))));
  const paths = a.manifest.files.map(f => f.path);
  assert(paths.includes('dist/supervision-release-guard.js'));
  assert(paths.includes('dist/release-profile.js'));
  assert(paths.includes('dist/activation-permit.js'));
  assert(paths.includes('gui-experimental.cjs'));
  assert(paths.includes('skills/opencrew-manager/SKILL.md'));
  // No stage supervisor code ships in the candidate.
  assert(!paths.some(p => p.startsWith('dist/supervision/')));
  assert(!readFileSync(join(a.directory, 'index.js'), 'utf8').includes('attachStageSupervision'));

  for (const [label, combo] of [
    ['activation', { activation: true }],
    ['coreOnly', { coreOnly: true }],
    ['supervisionStage', { supervisionStage: true }],
  ]) {
    assert.throws(() => buildOpenCrew(join(base, `x${label}`), { supervisionCutover: true, ...combo }), /exclusive/, label);
  }
  assert.throws(() => buildOpenCrew(join(base, 'y'), { supervisionCutover: 'yes' }), TypeError);
  // Activation, stage and dev profiles are unchanged by the new lane.
  assert.equal(buildOpenCrew(join(base, 'act'), { activation: true }).manifest.profile, 'activation-release');
  assert.equal(buildOpenCrew(join(base, 'stage'), { supervisionStage: true }).manifest.profile, 'supervision-stage');
  assert.equal(buildOpenCrew(join(base, 'dev')).manifest.profile, 'release');
  assert.equal(readSupervisionCutoverProfile(), null);
});

test('the CLI builds the supervision cutover candidate only with an explicit --supervision-cutover flag', t => {
  const base = fixture(t, 'supervision-cutover-cli-');
  const out = execFileSync(process.execPath, [join(REPO, 'scripts', 'build-opencrew.mjs'), join(base, 'pkg'), '--supervision-cutover'], { encoding: 'utf8' });
  const built = JSON.parse(out);
  assert.equal(built.manifest.version, SUPERVISION_CUTOVER_VERSION);
  assert.equal(built.manifest.profile, SUPERVISION_CUTOVER_PROFILE);
  assert.equal(built.manifest.schemaVersion, 2);
  assert.equal(built.manifest.mailboxSchemaVersion, 2);
  let failed;
  try {
    execFileSync(process.execPath, [join(REPO, 'scripts', 'build-opencrew.mjs'), join(base, 'both'), '--activation', '--supervision-cutover']);
    failed = null;
  } catch (error) { failed = error; }
  assert(failed, 'combined flags must fail');
  assert.equal(failed.status, 2);
  assert.match(String(failed.stderr), /Usage/);
  assert(!existsSync(join(base, 'both')));
});

// ---------- shared marker reader ----------

test('readSupervisionCutoverPermit accepts only the exact frozen marker shape', t => {
  const base = fixture(t, 'supervision-release-reader-');
  const dir = join(base, 'mailbox');
  mkdirSync(dir);
  const good = {
    version: 1,
    planId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    baselineManifestSha256: SUPERVISION_BASELINE_MANIFEST_SHA256,
    packageSha256: 'a'.repeat(64),
    mailboxIdentity: { dev: '1234567890123456789', ino: '9876543210987654321' },
  };
  const put = value => writeFileSync(join(dir, SUPERVISION_RELEASE_NAME), typeof value === 'string' ? value : `${JSON.stringify(value)}\n`);
  put(good);
  assert.deepEqual(
    readSupervisionCutoverPermit({ directory: dir, packageSha256: 'a'.repeat(64) }),
    {
      version: 1, planId: good.planId, baselineManifestSha256: SUPERVISION_BASELINE_MANIFEST_SHA256,
      packageSha256: 'a'.repeat(64), mailboxIdentity: { dev: '1234567890123456789', ino: '9876543210987654321' },
    },
  );
  assert.throws(() => readSupervisionCutoverPermit({ directory: dir, packageSha256: 'b'.repeat(64) }), { code: 'SUPERVISION_RELEASE_PACKAGE_MISMATCH' });

  const badMarkers = [
    ['not json', 'not valid JSON'],
    ['array', '[1,2]'],
    ['wrong version', { ...good, version: 2 }],
    ['string version', { ...good, version: '1' }],
    ['extra key', { ...good, extra: 1 }],
    ['missing baseline', (({ baselineManifestSha256, ...rest }) => rest)(good)],
    ['foreign baseline', { ...good, baselineManifestSha256: 'c'.repeat(64) }],
    ['uppercase baseline', { ...good, baselineManifestSha256: SUPERVISION_BASELINE_MANIFEST_SHA256.toUpperCase() }],
    ['identity extra key', { ...good, mailboxIdentity: { dev: '1', ino: '2', nlink: '1' } }],
    ['non-canonical decimal', { ...good, mailboxIdentity: { dev: '007', ino: '2' } }],
    ['negative decimal', { ...good, mailboxIdentity: { dev: '-1', ino: '2' } }],
    ['float identity', { ...good, mailboxIdentity: { dev: '1.0', ino: '2' } }],
    ['numeric identity', { ...good, mailboxIdentity: { dev: 1, ino: 2 } }],
    ['zero ino', { ...good, mailboxIdentity: { dev: '1', ino: '0' } }],
    ['empty planId', { ...good, planId: '' }],
    ['non-uuid planId', { ...good, planId: '3f2504e0-4f89-11d3-9a0c-0305e82c3301' }],
    ['bad package sha', { ...good, packageSha256: 'A'.repeat(64) }],
    ['oversized file', ' '.repeat(4097)],
  ];
  for (const [label, value] of badMarkers) {
    put(value);
    assert.throws(() => readSupervisionCutoverPermit({ directory: dir, packageSha256: 'a'.repeat(64) }), { name: 'SupervisionReleaseError' }, label);
  }
  rmSync(join(dir, SUPERVISION_RELEASE_NAME));
  assert.throws(() => readSupervisionCutoverPermit({ directory: dir, packageSha256: 'a'.repeat(64) }), { code: 'SUPERVISION_RELEASE_MISSING' });
  assert.throws(() => readSupervisionCutoverPermit({ directory: dir }), /packageSha256/);
  assert.throws(() => readSupervisionCutoverPermit({ directory: dir, packageSha256: 'a'.repeat(64), extra: 1 }), /accepts only/);
});

test('a linked supervision release marker is refused', t => {
  const base = fixture(t, 'supervision-release-link-');
  const dir = join(base, 'mailbox');
  mkdirSync(dir);
  const marker = {
    version: 1, planId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    baselineManifestSha256: SUPERVISION_BASELINE_MANIFEST_SHA256, packageSha256: 'a'.repeat(64),
    mailboxIdentity: { dev: '1', ino: '2' },
  };
  const markerPath = join(dir, SUPERVISION_RELEASE_NAME);
  writeFileSync(markerPath, JSON.stringify(marker));
  // A hard link needs no special privilege on Windows and must also be
  // refused: the published marker is a single plain file.
  linkSync(markerPath, join(base, 'alias.json'));
  assert.throws(() => readSupervisionCutoverPermit({ directory: dir, packageSha256: 'a'.repeat(64) }), { code: 'SUPERVISION_RELEASE_NOT_PLAIN' });
  rmSync(join(base, 'alias.json'));
  assert.deepEqual(
    readSupervisionCutoverPermit({ directory: dir, packageSha256: 'a'.repeat(64) }),
    { ...marker, mailboxIdentity: { dev: '1', ino: '2' } },
  );
  try {
    rmSync(markerPath);
    symlinkSync(join(base, 'real.json'), markerPath);
  } catch {
    t.skip('symlinks are not available in this environment');
    return;
  }
  writeFileSync(join(base, 'real.json'), JSON.stringify(marker));
  assert.throws(() => readSupervisionCutoverPermit({ directory: dir, packageSha256: 'a'.repeat(64) }), { code: 'SUPERVISION_RELEASE_NOT_PLAIN' });
});

// ---------- qualification home check ----------

test('isSupervisionQualificationHome accepts only the exact private qualification layout', t => {
  const good = qualificationHome(t, 'shape');
  assert.equal(basename(good), 'home');
  assert.match(basename(dirname(good)), /^sc-activation-qualification-[A-Za-z0-9]+$/);
  assert.equal(isSupervisionQualificationHome(good), true);
  assert.equal(isSupervisionQualificationHome(dirname(good)), false);

  const rejected = [
    ['non-string', undefined],
    ['empty', ''],
    ['plain temp dir', fixture(t, 'supervision-cutover-shape-')],
    ['home basename wrong', join(qualificationHome(t, 'shape'), '..', 'h0me')],
    ['parent not qualified', join(mkdtempSync(join(fixture(t, 'supervision-cutover-shape-'), 'activation-qualification-')), 'home')],
    ['parent suffix punct', join(mkdtempSync(join(fixture(t, 'supervision-cutover-shape-'), 'sc-activation-qualification-a_')), 'home')],
    ['missing home', join(mkdtempSync(join(fixture(t, 'supervision-cutover-shape-'), 'sc-activation-qualification-')), 'home')],
  ];
  for (const [label, value] of rejected) {
    assert.equal(isSupervisionQualificationHome(value), false, label);
  }
  // The default real home is never a qualification home.
  assert.equal(isSupervisionQualificationHome(process.env.USERPROFILE || process.env.HOME || '/home/user'), false);
});

test('a linked component in the qualification layout is refused', t => {
  const base = fixture(t, 'supervision-cutover-link-');
  const real = join(base, 'real-home');
  mkdirSync(real);
  const linked = join(base, 'sc-activation-qualification-link1', 'home');
  mkdirSync(join(base, 'sc-activation-qualification-link1'));
  try {
    symlinkSync(real, linked);
  } catch {
    t.skip('symlinks are not available in this environment');
    return;
  }
  assert.equal(isSupervisionQualificationHome(linked), false);
});

// ---------- candidate runtime startup ----------

test('the candidate runtime starts on the paused redirected private qualification mailbox', async t => {
  const pkg = candidateBuild();
  await schema2TemplateHome(t);
  const home = caseHome(t, 'start');
  writeActivationPermit(home);
  writeSupervisionMarker(home, pkg.manifestSha256);
  const original = openMailbox(home);
  try { original.prepare('INSERT INTO waits (waiter,target,started_at,expires_at) VALUES (?,?,?,?)').run('ses_fixture_waiter', 'ses_fixture_target', 1, 2); }
  finally { original.close(); }
  setQualificationEnv(t, home);
  const logPath = join(dataDirOf(home), 'opencrew.log');
  const logBefore = readFileSync(logPath, 'utf8');
  const runtime = await importCandidateRuntime(pkg);
  const { context, names } = hostContext(join(home, 'project'));
  const dispose = await runtime.setup(context);
  try {
    assert.equal(names.size, 22);
    assert(names.has('opencrew_send'));
    assert(names.has('opencrew_run_start'));
    // Log side effects are allowed only after verification passed.
    assert.match(readFileSync(logPath, 'utf8').slice(logBefore.length), /setup complete/);
  } finally {
    await dispose();
  }
  const db = openMailbox(home);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  assert.equal(db.prepare('SELECT mode FROM crew_run_mode').get().mode, 'paused');
  assert.equal(db.prepare('SELECT count(*) n FROM waits WHERE waiter=?').get('ses_fixture_waiter').n, 1,
    'candidate startup must not prune pre-existing transient rows during a code-only qualification');
  db.close();
  // Both published markers stay intact after a candidate session.
  assert.equal(JSON.parse(readFileSync(join(dataDirOf(home), ACTIVATION_PERMIT_NAME))).packageSha256, SUPERVISION_BASELINE_MANIFEST_SHA256);
  const marker = JSON.parse(readFileSync(join(dataDirOf(home), SUPERVISION_RELEASE_NAME)));
  assert.equal(marker.baselineManifestSha256, SUPERVISION_BASELINE_MANIFEST_SHA256);
  assert.equal(marker.packageSha256, pkg.manifestSha256);
  assert.deepEqual(marker.mailboxIdentity, mailboxIdentity(home));
});

test('refusals happen before any write: invalid markers, foreign baseline or candidate, active run mode, schema drift', async t => {
  const pkg = candidateBuild();
  await schema2TemplateHome(t);
  const cases = [
    ['missingMarker', home => writeActivationPermit(home)],
    ['malformedMarker', home => { writeActivationPermit(home); writeFileSync(join(dataDirOf(home), SUPERVISION_RELEASE_NAME), '{'); }],
    ['foreignBaseline', home => { writeActivationPermit(home); writeSupervisionMarker(home, pkg.manifestSha256, { baselineManifestSha256: 'd'.repeat(64) }); }],
    ['foreignCandidate', home => { writeActivationPermit(home); writeSupervisionMarker(home, 'e'.repeat(64)); }],
    ['foreignActivationPermit', home => { writeActivationPermit(home, 'c'.repeat(64)); writeSupervisionMarker(home, pkg.manifestSha256); }],
    ['activeRunMode', home => {
      writeActivationPermit(home);
      writeSupervisionMarker(home, pkg.manifestSha256);
      const db = openMailbox(home);
      db.prepare(`UPDATE crew_run_mode SET mode='active' WHERE id=1`).run();
      db.close();
    }],
    ['schema1Mailbox', home => {
      rmSync(dataDirOf(home), { recursive: true, force: true });
      mkdirSync(dataDirOf(home), { recursive: true });
      const db = new DatabaseSync(mailboxOf(home));
      db.exec('PRAGMA user_version = 1');
      db.exec('CREATE TABLE legacy (id TEXT)');
      db.close();
      writeActivationPermit(home);
      writeSupervisionMarker(home, pkg.manifestSha256);
    }],
    ['markerPinsOtherMailbox', home => {
      writeActivationPermit(home);
      writeSupervisionMarker(home, pkg.manifestSha256, { mailboxIdentity: { dev: '1', ino: '2' } });
    }],
  ];
  for (const [label, mutate] of cases) {
    const home = caseHome(t, `refuse${label}`);
    mutate(home);
    setQualificationEnv(t, home);
    const runtime = await importCandidateRuntime(pkg);
    const before = snapshot(home);
    await assert.rejects(() => runtime.setup(hostContext(home).context), /supervision cutover refused startup/, label);
    const after = snapshot(home);
    // A read-only SQLite open can materialize WAL/SHM metadata. It must not
    // write a frame, touch the database, log, or repair the catalog.
    for (const name of Object.keys(after).filter(name => !(name in before))) {
      assert.match(name, /\/mailbox\.db-(?:wal|shm)$/, label);
      if (name.endsWith('-wal')) assert.equal(statSync(join(home, name)).size, 0, label);
      delete after[name];
    }
    assert.deepEqual(after, before, label);
  }
});

test('an unfenced home is refused without creating anything', async t => {
  const pkg = candidateBuild();
  await schema2TemplateHome(t);
  // A plain private home that is not the qualification layout, with every
  // marker correctly published for its own mailbox.
  const base = fixture(t, 'supervision-cutover-unfenced-');
  const home = join(base, 'home');
  mkdirSync(home);
  cpSync(templateHome, home, { recursive: true });
  writeActivationPermit(home);
  writeSupervisionMarker(home, pkg.manifestSha256);
  setQualificationEnv(t, home);
  const runtime = await importCandidateRuntime(pkg);
  const before = snapshot(home);
  await assert.rejects(() => runtime.setup(hostContext(home).context), /supervision cutover refused startup/);
  assert.deepEqual(snapshot(home), before);
});

test('a qualification home without a mailbox is refused without creating anything', async t => {
  const pkg = candidateBuild();
  const home = qualificationHome(t, 'nodir');
  setQualificationEnv(t, home);
  const runtime = await importCandidateRuntime(pkg);
  await assert.rejects(() => runtime.setup(hostContext(home).context), /supervision cutover refused startup/);
  assert.deepEqual(readdirSync(home), ['AppData']);
});

// LOCALAPPDATA and USERPROFILE redirection is checked on Windows only.
test('unredirected environment variables are refused before any write', { skip: process.platform !== 'win32' }, async t => {
  const pkg = candidateBuild();
  await schema2TemplateHome(t);

  // LOCALAPPDATA left pointing at the real profile is refused.
  const local = caseHome(t, 'unredirectedLocal');
  writeActivationPermit(local);
  writeSupervisionMarker(local, pkg.manifestSha256);
  const saved = snapshotEnv();
  process.env.USERPROFILE = local;
  if (saved.home !== undefined) process.env.HOME = local;
  try {
    const runtime = await importCandidateRuntime(pkg);
    await assert.rejects(() => runtime.setup(hostContext(local).context), /LOCALAPPDATA is not redirected/);
  } finally {
    restoreEnv(saved);
  }

  // The real default profile (nothing redirected at all) is never opened.
  const real = caseHome(t, 'realProfile');
  writeActivationPermit(real);
  writeSupervisionMarker(real, pkg.manifestSha256);
  const before = snapshot(real);
  const runtime = await importCandidateRuntime(pkg);
  await assert.rejects(() => runtime.setup(hostContext(real).context), /supervision cutover refused startup/);
  assert.deepEqual(snapshot(real), before);

  // An alternative data env is refused even when it points at the
  // qualification mailbox.
  const env = caseHome(t, 'envOverride');
  writeActivationPermit(env);
  writeSupervisionMarker(env, pkg.manifestSha256);
  setQualificationEnv(t, env);
  const prior = process.env.OPENCREW_DATA_DIR;
  process.env.OPENCREW_DATA_DIR = dataDirOf(env);
  try {
    const envRuntime = await importCandidateRuntime(pkg);
    await assert.rejects(() => envRuntime.setup(hostContext(env).context), /supervision cutover refused startup/);
  } finally {
    if (prior === undefined) delete process.env.OPENCREW_DATA_DIR; else process.env.OPENCREW_DATA_DIR = prior;
  }
});

test('tampered candidate package bytes are refused even with markers for the intact manifest', async t => {
  const pkg = candidateBuild();
  await schema2TemplateHome(t);
  const base = fixture(t, 'supervision-cutover-tamper-');
  const tamperedDir = join(base, 'pkg');
  cpSync(pkg.directory, tamperedDir, { recursive: true });
  const target = join(tamperedDir, 'dist', 'delivery.js');
  writeFileSync(target, `${readFileSync(target, 'utf8')}\n// tampered\n`);
  const tamperedPkg = { directory: tamperedDir };
  const home = caseHome(t, 'tamper');
  writeActivationPermit(home);
  writeSupervisionMarker(home, pkg.manifestSha256);
  setQualificationEnv(t, home);
  const runtime = await importCandidateRuntime(tamperedPkg);
  const before = snapshot(home);
  await assert.rejects(() => runtime.setup(hostContext(home).context), /supervision cutover refused startup/);
  assert.deepEqual(snapshot(home), before);
});

test('the candidate never attaches a supervisor or accepts stage enrollment', async t => {
  const pkg = candidateBuild();
  await schema2TemplateHome(t);
  const home = caseHome(t, 'noSupervisor');
  writeActivationPermit(home);
  writeSupervisionMarker(home, pkg.manifestSha256);
  setQualificationEnv(t, home);
  const runtime = await importCandidateRuntime(pkg);
  await assert.rejects(
    () => runtime.setup(hostContext(home).context, () => { throw new Error('supervisor attached'); }),
    /dedicated stage mailbox/,
  );
});

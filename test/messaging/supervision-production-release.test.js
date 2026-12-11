// Focused supervision-release production tests: the frozen 0.5.0 build
// (profile supervision-release, manifest schema 2, mailbox schema 2, the
// exact nested production supervisor catalog), the v2 production permit
// reader and canonical emitter, the release profile constants, and the
// production runtime's startup validation (refusals that must not write
// anything, active-mode restart recovery, and the private integration
// seam handed to the package-loaded production supervisor).
//
// All fixtures are synthetic and live under the approved Temp/opencode
// base in redirected private homes; the real default home is never
// touched. If the package's supervisor sources are missing, the build
// assertions fail instead of silently skipping the release tests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test, { after } from 'node:test';
import { buildSessionCrew } from '../../scripts/build-session-crew.mjs';
import { ACTIVATION_PERMIT_NAME } from '../../src/messaging/activation-permit.js';
import { SUPERVISION_BASELINE_MANIFEST_SHA256, SUPERVISION_RELEASE_NAME } from '../../src/messaging/supervision-release-guard.js';
import {
  SUPERVISION_RELEASE_PROFILE, SUPERVISION_RELEASE_VERSION, readSupervisionReleaseProfile,
} from '../../src/messaging/release-profile.js';
import {
  canonicalProductionSupervisionPermit, readProductionSupervisionPermit,
} from '../../src/messaging/supervision/production-permit.js';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const sha256 = value => createHash('sha256').update(value).digest('hex');
// Capture the approved temp base before any test redirects LOCALAPPDATA.
const TEMP_BASE = join(process.env.LOCALAPPDATA || tmpdir(), ...(process.env.LOCALAPPDATA ? ['Temp', 'opencode'] : ['opencode']));
// The nested production supervisor catalog is exactly this frozen set.
const NESTED_PRODUCTION_MODULES = Object.freeze([
  'dist/supervision/authority.js',
  'dist/supervision/author-plan.js',
  'dist/supervision/grant-file.js',
  'dist/supervision/grant.js',
  'dist/supervision/production-catalog.js',
  'dist/supervision/production-host.js',
  'dist/supervision/production-permit.js',
  'dist/supervision/run-supervisor.js',
]);
// Lane B owns these two modules; the release build must package them.

const operatorKey = generateKeyPairSync('ed25519');
const OPERATOR_SPKI = operatorKey.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');

function fixture(t, prefix) {
  mkdirSync(TEMP_BASE, { recursive: true });
  const dir = mkdtempSync(join(TEMP_BASE, `${prefix}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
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

function mailboxIdentity(home) {
  const stat = statSync(mailboxOf(home), { bigint: true });
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

// The original 0.4 activation permit: intact, pinning the exact frozen 0.4
// manifest SHA and this exact mailbox.
function writeActivationPermit(home, packageSha256 = SUPERVISION_BASELINE_MANIFEST_SHA256) {
  const permit = {
    version: 1,
    planId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    packageSha256,
    mailboxIdentity: mailboxIdentity(home),
  };
  writeFileSync(join(dataDirOf(home), ACTIVATION_PERMIT_NAME), `${JSON.stringify(permit, null, 2)}\n`);
  return permit;
}

// The production supervision-release v2 permit: exact baseline, exact
// production package, same exact mailbox, whole-file hash of the unchanged
// original activation permit, canonical operator Ed25519 SPKI.
function writeProductionPermit(home, packageSha256, operatorPublicKey = OPERATOR_SPKI, overrides = {}) {
  const permit = {
    version: 2,
    planId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    baselineManifestSha256: SUPERVISION_BASELINE_MANIFEST_SHA256,
    packageSha256,
    mailboxIdentity: mailboxIdentity(home),
    activationPermitSha256: sha256(readFileSync(join(dataDirOf(home), ACTIVATION_PERMIT_NAME))),
    operatorPublicKey,
    ...overrides,
  };
  writeFileSync(join(dataDirOf(home), SUPERVISION_RELEASE_NAME), JSON.stringify(permit));
  return permit;
}

function hostContext(projectDir) {
  const names = new Set();
  const context = {
    location: { directory: projectDir, project: { id: 'proj-supervision-release-fixture' } },
    session: { hook() {} },
    tool: { transform(edit) { edit({ add(tool) { names.add(tool.name); } }); } },
  };
  return { context, names };
}

function snapshotEnv() {
  return {
    profile: process.env.USERPROFILE, home: process.env.HOME, appdata: process.env.APPDATA,
    local: process.env.LOCALAPPDATA, xdg: process.env.XDG_DATA_HOME, data: process.env.SESSION_LINK_DATA_DIR,
  };
}

function restoreEnv(saved) {
  const names = { profile: 'USERPROFILE', home: 'HOME', appdata: 'APPDATA', local: 'LOCALAPPDATA', xdg: 'XDG_DATA_HOME', data: 'SESSION_LINK_DATA_DIR' };
  for (const key of Object.keys(names)) {
    if (saved[key] === undefined) delete process.env[names[key]]; else process.env[names[key]] = saved[key];
  }
}

// Apply a set of environment variables for one sub-case and restore the
// previous values when the sub-case ends (t.after only cleans up at the
// very end of the whole test).
async function withEnv(overrides, fn) {
  const saved = snapshotEnv();
  const prior = {};
  for (const name of ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'XDG_DATA_HOME', 'SESSION_LINK_DATA_DIR']) {
    prior[name] = process.env[name];
    if (overrides[name] !== undefined) process.env[name] = overrides[name];
  }
  try {
    return await fn();
  } finally {
    for (const name of Object.keys(prior)) {
      if (prior[name] === undefined) delete process.env[name]; else process.env[name] = prior[name];
    }
    restoreEnv(saved);
  }
}

// The production runtime's trusted-process-env home: the canonical Windows
// default homedir with every service variable redirected to its canonical
// location under the same (fixture) home.
function setProductionEnv(t, home, overrides = {}) {
  const saved = snapshotEnv();
  mkdirSync(join(home, 'AppData', 'Local'), { recursive: true });
  mkdirSync(join(home, 'AppData', 'Roaming'), { recursive: true });
  const env = {
    USERPROFILE: home,
    HOME: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    ...overrides,
  };
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined) process.env[name] = value;
  }
  t.after(() => restoreEnv(saved));
}

// Shared, lazily created resources live for the whole file and are removed by
// a single file-level hook, not by the first test that touched them.
let releasePackage = null;
let releasePackageBase = null;
function releaseBuild() {
  if (!releasePackage) {
    mkdirSync(TEMP_BASE, { recursive: true });
    releasePackageBase = mkdtempSync(join(TEMP_BASE, 'supervision-release-package-'));
    const built = buildSessionCrew(join(releasePackageBase, 'supervision-release-pkg'), { supervisionRelease: true });
    releasePackage = { ...built, manifestSha256: sha256(readFileSync(join(built.directory, 'session-crew-manifest.json'))) };
  }
  return releasePackage;
}

let templateHome = null;
let templateBase = null;
async function schema2TemplateHome(t) {
  if (!templateHome) {
    mkdirSync(TEMP_BASE, { recursive: true });
    // A plain synthetic home under the approved Temp/opencode base. The dev
    // server's stage fence accepts it (LOCALAPPDATA is still the real one at
    // template creation time), so the development tree can build the
    // synthetic schema-2 mailbox that production copies adopt.
    templateBase = mkdtempSync(join(TEMP_BASE, 'supervision-production-home-'));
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
  if (releasePackageBase) rmSync(releasePackageBase, { recursive: true, force: true });
  if (templateBase) rmSync(templateBase, { recursive: true, force: true });
});

function caseHome(t, tag) {
  const home = join(fixture(t, 'supervision-production-case-'), `home-${tag}`);
  mkdirSync(home);
  cpSync(templateHome, home, { recursive: true });
  return home;
}

let importCounter = 0;
async function importReleaseRuntime(pkg) {
  importCounter += 1;
  return import(`${pathToFileURL(join(pkg.directory, 'dist', 'index.js')).href}?case=${importCounter}`);
}

function openMailbox(home) {
  return new DatabaseSync(mailboxOf(home));
}

// A recording stand-in for the package-loaded production supervisor: it
// asserts the exact verified seam the runtime hands over and never grants
// anything itself.
function recordingSupervisor() {
  const calls = [];
  const attach = async seam => {
    calls.push(seam);
    return Object.freeze({ readNotes: () => [], async dispose() {} });
  };
  return { attach, calls };
}

// ---------- build API (no lane B sources required for the guards) ----------

test('the supervision release build guards: option typing, exclusivity and unchanged old profiles', t => {
  const base = fixture(t, 'supervision-release-guards-');
  assert.throws(() => buildSessionCrew(join(base, 'a'), { supervisionRelease: 'yes' }), TypeError);
  for (const [label, combo] of [
    ['activation', { activation: true }],
    ['coreOnly', { coreOnly: true }],
    ['supervisionStage', { supervisionStage: true }],
    ['supervisionCutover', { supervisionCutover: true }],
  ]) {
    assert.throws(() => buildSessionCrew(join(base, `x${label}`), { supervisionRelease: true, ...combo }), /exclusive/, label);
  }
  // The already-qualified lanes keep their exact profiles and versions.
  assert.equal(buildSessionCrew(join(base, 'act'), { activation: true }).manifest.profile, 'activation-release');
  assert.equal(buildSessionCrew(join(base, 'stage'), { supervisionStage: true }).manifest.profile, 'supervision-stage');
  assert.equal(buildSessionCrew(join(base, 'cutover'), { supervisionCutover: true }).manifest.profile, 'supervision-cutover-qualification');
  assert.equal(buildSessionCrew(join(base, 'dev')).manifest.profile, 'release');
  assert.equal(buildSessionCrew(join(base, 'core'), { coreOnly: true }).manifest.profile, 'core-qualification');
  // A development source tree is never the supervision release profile.
  assert.equal(readSupervisionReleaseProfile(), null);
});

test('the supervision release build packages the exact frozen production artifact', t => {
  const base = fixture(t, 'supervision-release-build-');
  const a = buildSessionCrew(join(base, 'a'), { supervisionRelease: true });
  const b = buildSessionCrew(join(base, 'b'), { supervisionRelease: true });
  assert.equal(a.manifest.version, SUPERVISION_RELEASE_VERSION);
  assert.equal(a.manifest.version, '0.5.0');
  assert.equal(a.manifest.profile, SUPERVISION_RELEASE_PROFILE);
  assert.equal(a.manifest.profile, 'supervision-release');
  assert.equal(a.manifest.schemaVersion, 2);
  assert.equal(a.manifest.mailboxSchemaVersion, 2);
  assert.equal(JSON.parse(readFileSync(join(a.directory, 'package.json'), 'utf8')).version, SUPERVISION_RELEASE_VERSION);
  const readme = readFileSync(join(a.directory, 'README.md'), 'utf8');
  assert.match(readme, /Session Crew 0\.5\.0 supervision release/);
  assert.doesNotMatch(readme, /0\.4 development qualification only/);
  assert.deepEqual(a.manifest, b.manifest);
  assert.equal(sha256(readFileSync(join(a.directory, 'session-crew-manifest.json'))), sha256(readFileSync(join(b.directory, 'session-crew-manifest.json'))));
  const paths = a.manifest.files.map(f => f.path);
  // Exactly the frozen nested production supervisor catalog, nothing else.
  assert.deepEqual(paths.filter(p => p.startsWith('dist/supervision/')).sort(), [...NESTED_PRODUCTION_MODULES].sort());
  // No stage opt-in and no offline signer ship in the production package.
  assert(!paths.includes('dist/supervision/host.js'));
  assert(!readFileSync(join(a.directory, 'index.js'), 'utf8').includes('attachStageSupervision'));
  assert(!paths.some(p => /signer/i.test(p)));
  // The wrapper passes the production attach function in the third setup
  // slot, never in the stage slot.
  const entry = readFileSync(join(a.directory, 'index.js'), 'utf8');
  assert.match(entry, /import \{ attachProductionSupervision \} from '\.\/dist\/supervision\/production-host\.js';/);
  assert.match(entry, /core\.setup\(context, undefined, attachProductionSupervision\)/);
  // Dependencies of the nested catalog are packaged alongside it.
  for (const dep of ['dist/release-profile.js', 'dist/activation-permit.js', 'dist/supervision-release-guard.js',
    'dist/stage-mailbox.js', 'dist/crew-board.js', 'dist/peer-text.js', 'dist/crew-runs.js', 'dist/run-mode.js']) {
    assert(paths.includes(dep), dep);
  }
  assert(paths.includes('gui-experimental.cjs'));
  assert(paths.includes('skills/session-link-manager/SKILL.md'));
});

test('the CLI builds the supervision release only with an explicit --supervision-release flag', t => {
  const base = fixture(t, 'supervision-release-cli-');
  let failed;
  try {
    execFileSync(process.execPath, [join(REPO, 'scripts', 'build-session-crew.mjs'), join(base, 'both'), '--activation', '--supervision-release']);
    failed = null;
  } catch (error) { failed = error; }
  assert(failed, 'combined flags must fail');
  assert.equal(failed.status, 2);
  assert.match(String(failed.stderr), /Usage/);
  assert(!existsSync(join(base, 'both')));
  const out = execFileSync(process.execPath, [join(REPO, 'scripts', 'build-session-crew.mjs'), join(base, 'pkg'), '--supervision-release'], { encoding: 'utf8' });
  const built = JSON.parse(out);
  assert.equal(built.manifest.version, SUPERVISION_RELEASE_VERSION);
  assert.equal(built.manifest.profile, SUPERVISION_RELEASE_PROFILE);
  assert.equal(built.manifest.schemaVersion, 2);
  assert.equal(built.manifest.mailboxSchemaVersion, 2);
});

// ---------- production permit reader and canonical emitter (pure) ----------

test('readProductionSupervisionPermit accepts only the exact frozen v2 shape', t => {
  const base = fixture(t, 'production-permit-reader-');
  const dir = join(base, 'mailbox');
  mkdirSync(dir);
  const good = {
    version: 2,
    planId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    baselineManifestSha256: SUPERVISION_BASELINE_MANIFEST_SHA256,
    packageSha256: 'a'.repeat(64),
    mailboxIdentity: { dev: '1234567890123456789', ino: '9876543210987654321' },
    activationPermitSha256: 'b'.repeat(64),
    operatorPublicKey: OPERATOR_SPKI,
  };
  const put = value => writeFileSync(join(dir, SUPERVISION_RELEASE_NAME), typeof value === 'string' ? value : JSON.stringify(value));
  put(good);
  assert.deepEqual(
    readProductionSupervisionPermit({ directory: dir, packageSha256: 'a'.repeat(64) }),
    {
      version: 2, planId: good.planId, baselineManifestSha256: SUPERVISION_BASELINE_MANIFEST_SHA256,
      packageSha256: 'a'.repeat(64), mailboxIdentity: { dev: '1234567890123456789', ino: '9876543210987654321' },
      activationPermitSha256: 'b'.repeat(64), operatorPublicKey: OPERATOR_SPKI,
    },
  );
  assert.throws(() => readProductionSupervisionPermit({ directory: dir, packageSha256: 'c'.repeat(64) }), { code: 'PRODUCTION_PERMIT_PACKAGE_MISMATCH' });

  const badPermits = [
    ['not json', 'not valid JSON'],
    ['duplicate key', JSON.stringify(good).replace('"version":2', '"version":2,"version":2')],
    ['noncanonical trailing newline', JSON.stringify(good) + '\n'],
    ['BOM', '\ufeff' + JSON.stringify(good)],
    ['out-of-range file identity', { ...good, mailboxIdentity: { dev: '0', ino: '18446744073709551616' } }],
    ['array', '[1,2]'],
    ['candidate v1 shape', (({ activationPermitSha256, operatorPublicKey, ...v1 }) => ({ ...v1, version: 1 }))(good)],
    ['string version', { ...good, version: '2' }],
    ['extra key', { ...good, extra: 1 }],
    ['missing activation hash', (({ activationPermitSha256, ...rest }) => rest)(good)],
    ['missing operator key', (({ operatorPublicKey, ...rest }) => rest)(good)],
    ['foreign baseline', { ...good, baselineManifestSha256: 'd'.repeat(64) }],
    ['uppercase baseline', { ...good, baselineManifestSha256: SUPERVISION_BASELINE_MANIFEST_SHA256.toUpperCase() }],
    ['bad activation hash', { ...good, activationPermitSha256: 'B'.repeat(64) }],
    ['identity extra key', { ...good, mailboxIdentity: { dev: '1', ino: '2', nlink: '1' } }],
    ['non-canonical decimal', { ...good, mailboxIdentity: { dev: '007', ino: '2' } }],
    ['numeric identity', { ...good, mailboxIdentity: { dev: 1, ino: 2 } }],
    ['zero ino', { ...good, mailboxIdentity: { dev: '1', ino: '0' } }],
    ['empty planId', { ...good, planId: '' }],
    ['non-uuid planId', { ...good, planId: '3f2504e0-4f89-11d3-9a0c-0305e82c3301' }],
    ['bad package sha', { ...good, packageSha256: 'A'.repeat(64) }],
    ['padded key', { ...good, operatorPublicKey: `${OPERATOR_SPKI}=` }],
    ['tampered key', { ...good, operatorPublicKey: `A${OPERATOR_SPKI.slice(1)}` }],
    ['x25519 key', { ...good, operatorPublicKey: generateKeyPairSync('x25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') }],
    ['short key', { ...good, operatorPublicKey: OPERATOR_SPKI.slice(0, 58) }],
    ['oversized file', ' '.repeat(4097)],
  ];
  for (const [label, value] of badPermits) {
    put(value);
    assert.throws(() => readProductionSupervisionPermit({ directory: dir, packageSha256: 'a'.repeat(64) }), { name: 'ProductionSupervisionPermitError' }, label);
  }
  rmSync(join(dir, SUPERVISION_RELEASE_NAME));
  assert.throws(() => readProductionSupervisionPermit({ directory: dir, packageSha256: 'a'.repeat(64) }), { code: 'PRODUCTION_PERMIT_MISSING' });
  assert.throws(() => readProductionSupervisionPermit({ directory: dir }), /packageSha256/);
  assert.throws(() => readProductionSupervisionPermit({ directory: dir, packageSha256: 'a'.repeat(64), extra: 1 }), /accepts only/);
});

test('a hardlinked permit or a junction access path is refused', t => {
  const base = fixture(t, 'production-permit-link-');
  const dir = join(base, 'mailbox');
  mkdirSync(dir);
  const permit = {
    version: 2, planId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    baselineManifestSha256: SUPERVISION_BASELINE_MANIFEST_SHA256, packageSha256: 'a'.repeat(64),
    mailboxIdentity: { dev: '1', ino: '2' }, activationPermitSha256: 'b'.repeat(64), operatorPublicKey: OPERATOR_SPKI,
  };
  const permitPath = join(dir, SUPERVISION_RELEASE_NAME);
  writeFileSync(permitPath, JSON.stringify(permit));
  // A hard link needs no special privilege on Windows and must also be
  // refused: the published permit is a single plain file.
  linkSync(permitPath, join(base, 'alias.json'));
  assert.throws(() => readProductionSupervisionPermit({ directory: dir, packageSha256: 'a'.repeat(64) }), { code: 'PRODUCTION_PERMIT_NOT_PLAIN' });
  rmSync(join(base, 'alias.json'));
  assert.deepEqual(readProductionSupervisionPermit({ directory: dir, packageSha256: 'a'.repeat(64) }), permit);
  const linkedDir = join(base, 'dir-alias');
  symlinkSync(dir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => readProductionSupervisionPermit({ directory: linkedDir, packageSha256: 'a'.repeat(64) }), { code: 'PRODUCTION_PERMIT_NOT_PLAIN' });
});

test('canonicalProductionSupervisionPermit emits deterministic canonical bytes', () => {
  const permit = {
    version: 2,
    planId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    baselineManifestSha256: SUPERVISION_BASELINE_MANIFEST_SHA256,
    packageSha256: 'a'.repeat(64),
    mailboxIdentity: { dev: '1234567890123456789', ino: '9876543210987654321' },
    activationPermitSha256: 'b'.repeat(64),
    operatorPublicKey: OPERATOR_SPKI,
  };
  const bytes = canonicalProductionSupervisionPermit(permit);
  assert(Buffer.isBuffer(bytes));
  assert.deepEqual(JSON.parse(bytes.toString('utf8')), JSON.parse(JSON.stringify(permit)));
  assert.deepEqual(canonicalProductionSupervisionPermit(JSON.parse(JSON.stringify(permit))), bytes);
  for (const [label, value] of [
    ['v1 shape', { ...permit, version: 1 }],
    ['extra field', { ...permit, extra: 1 }],
    ['numeric identity', { ...permit, mailboxIdentity: { dev: 1, ino: 2 } }],
    ['bad key', { ...permit, operatorPublicKey: 'not-a-key' }],
    ['null', null],
    ['array', [permit]],
  ]) {
    assert.throws(() => canonicalProductionSupervisionPermit(value), { name: 'ProductionSupervisionPermitError' }, label);
  }
});

// ---------- production runtime startup ----------

test('the production runtime starts on a canonical redirected home with an active run mode and no grant', async t => {
  const pkg = releaseBuild();
  await schema2TemplateHome(t);
  const home = caseHome(t, 'start-active');
  writeActivationPermit(home);
  writeProductionPermit(home, pkg.manifestSha256);
  const original = openMailbox(home);
  original.prepare('INSERT INTO waits (waiter,target,started_at,expires_at) VALUES (?,?,?,?)').run('ses_fixture_waiter', 'ses_fixture_target', 1, 2);
  original.prepare(`UPDATE crew_run_mode SET mode='active' WHERE id=1`).run();
  original.close();
  setProductionEnv(t, home);
  const logPath = join(dataDirOf(home), 'session-link.log');
  const logBefore = readFileSync(logPath, 'utf8');
  const runtime = await importReleaseRuntime(pkg);
  const recorder = recordingSupervisor();
  const { context, names } = hostContext(join(home, 'project'));
  const dispose = await runtime.setup(context, undefined, recorder.attach);
  try {
    assert.equal(names.size, 22);
    assert(names.has('session_link_send'));
    assert(names.has('session_link_run_start'));
    assert.match(readFileSync(logPath, 'utf8').slice(logBefore.length), /setup complete/);
    // The exact private integration seam, and nothing else.
    assert.equal(recorder.calls.length, 1);
    const seam = recorder.calls[0];
    assert.deepEqual(Object.keys(seam).sort(),
      ['assignmentAdapter', 'context', 'db', 'directory', 'engine', 'getSessionInfo', 'isVerifiedMailbox', 'release', 'runMode']);
    assert.equal(seam.directory, dataDirOf(home));
    assert.equal(seam.context, context);
    assert.equal(seam.release.packageSha256, pkg.manifestSha256);
    assert.equal(seam.release.publicKey, OPERATOR_SPKI);
    assert.deepEqual(seam.release.mailboxIdentity, mailboxIdentity(home));
    assert.equal(typeof seam.engine.advanceSupervised, 'function');
    assert.equal(typeof seam.assignmentAdapter.lookup, 'function');
    assert.equal(typeof seam.runMode.read, 'function');
    assert.equal(typeof seam.isVerifiedMailbox, 'function');
    assert.equal(seam.isVerifiedMailbox(seam.db), true);
    // A different database handle is not the verified mailbox.
    const foreign = openMailbox(templateHome);
    try { assert.equal(seam.isVerifiedMailbox(foreign), false); } finally { foreign.close(); }
    assert.equal(seam.isVerifiedMailbox(null), false);
    assert.equal(seam.isVerifiedMailbox({ prepare() { return { all: () => [{ name: 'main', file: mailboxOf(home) }] }; } }), false,
      'an adapter that only claims the same path is not the verified connection');
  } finally {
    await dispose();
  }
  const db = openMailbox(home);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  assert.equal(db.prepare('SELECT mode FROM crew_run_mode').get().mode, 'active');
  assert.equal(db.prepare('SELECT count(*) n FROM waits WHERE waiter=?').get('ses_fixture_waiter').n, 1,
    'production startup must not prune pre-existing transient rows');
  assert.equal(db.prepare(`SELECT count(*) n FROM sqlite_master WHERE name IN ('crew_supervision_claims','crew_supervision_notices')`).get().n, 0,
    'no supervisor DDL happens without authorization');
  db.close();
  // No operator grant was published and both permits stay intact.
  assert(!existsSync(join(dataDirOf(home), 'supervision-grant.json')));
  assert.equal(JSON.parse(readFileSync(join(dataDirOf(home), ACTIVATION_PERMIT_NAME))).packageSha256, SUPERVISION_BASELINE_MANIFEST_SHA256);
  const permit = JSON.parse(readFileSync(join(dataDirOf(home), SUPERVISION_RELEASE_NAME)));
  assert.equal(permit.packageSha256, pkg.manifestSha256);
  assert.deepEqual(permit.mailboxIdentity, mailboxIdentity(home));
});

test('a manual-only permit registers the run tools without attaching a supervisor', async t => {
  const pkg = releaseBuild();
  await schema2TemplateHome(t);
  const home = caseHome(t, 'manual-only');
  writeActivationPermit(home);
  writeProductionPermit(home, pkg.manifestSha256, null);
  assert.equal(readProductionSupervisionPermit({ directory: dataDirOf(home), packageSha256: pkg.manifestSha256 }).operatorPublicKey, null);
  setProductionEnv(t, home);
  const runtime = await importReleaseRuntime(pkg);
  const { context, names } = hostContext(join(home, 'project'));
  let attaches = 0;
  const dispose = await runtime.setup(context, undefined, () => { attaches++; });
  try {
    assert.equal(attaches, 0);
    for (const name of ['session_link_send', 'session_link_run_start', 'session_link_run']) assert(names.has(name), name);
  } finally { await dispose(); }
  const db = openMailbox(home);
  try { assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name GLOB 'crew_supervision_*'").get().n, 0); }
  finally { db.close(); }
});

test('the production runtime also starts with a paused run mode after restart', async t => {
  const pkg = releaseBuild();
  await schema2TemplateHome(t);
  const home = caseHome(t, 'start-paused');
  writeActivationPermit(home);
  writeProductionPermit(home, pkg.manifestSha256);
  setProductionEnv(t, home);
  const runtime = await importReleaseRuntime(pkg);
  const recorder = recordingSupervisor();
  const dispose = await runtime.setup(hostContext(join(home, 'project')).context, undefined, recorder.attach);
  try {
    assert.equal(recorder.calls.length, 1);
  } finally {
    await dispose();
  }
  const db = openMailbox(home);
  assert.equal(db.prepare('SELECT mode FROM crew_run_mode').get().mode, 'paused');
  db.close();
});

test('refusals happen before any write: missing, mismatched or wrong-shape permits, drift or aliases', async t => {
  const pkg = releaseBuild();
  await schema2TemplateHome(t);
  const cases = [
    ['missingPermit', home => writeActivationPermit(home)],
    ['missingOriginalPermit', home => {
      writeActivationPermit(home);
      writeProductionPermit(home, pkg.manifestSha256);
      rmSync(join(dataDirOf(home), ACTIVATION_PERMIT_NAME));
    }],
    ['malformedPermit', home => { writeActivationPermit(home); writeFileSync(join(dataDirOf(home), SUPERVISION_RELEASE_NAME), '{'); }],
    ['candidateV1Shape', home => {
      writeActivationPermit(home);
      writeFileSync(join(dataDirOf(home), SUPERVISION_RELEASE_NAME), `${JSON.stringify({
        version: 1, planId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
        baselineManifestSha256: SUPERVISION_BASELINE_MANIFEST_SHA256, packageSha256: pkg.manifestSha256,
        mailboxIdentity: mailboxIdentity(home),
      })}\n`);
    }],
    ['foreignPackage', home => { writeActivationPermit(home); writeProductionPermit(home, 'e'.repeat(64)); }],
    ['foreignBaseline', home => { writeActivationPermit(home); writeProductionPermit(home, pkg.manifestSha256, OPERATOR_SPKI, { baselineManifestSha256: 'd'.repeat(64) }); }],
    ['foreignActivationPermit', home => { writeActivationPermit(home, 'c'.repeat(64)); writeProductionPermit(home, pkg.manifestSha256); }],
    ['activationBytesChanged', home => {
      writeActivationPermit(home);
      writeProductionPermit(home, pkg.manifestSha256);
      appendFileSync(join(dataDirOf(home), ACTIVATION_PERMIT_NAME), ' ');
    }],
    ['permitPinsOtherMailbox', home => { writeActivationPermit(home); writeProductionPermit(home, pkg.manifestSha256, OPERATOR_SPKI, { mailboxIdentity: { dev: '1', ino: '2' } }); }],
    ['schema1Mailbox', home => {
      rmSync(dataDirOf(home), { recursive: true, force: true });
      mkdirSync(dataDirOf(home), { recursive: true });
      const db = new DatabaseSync(mailboxOf(home));
      db.exec('PRAGMA user_version = 1');
      db.exec('CREATE TABLE legacy (id TEXT)');
      db.close();
      writeActivationPermit(home);
      writeProductionPermit(home, pkg.manifestSha256);
    }],
    ['nonWalMailbox', home => {
      writeActivationPermit(home);
      writeProductionPermit(home, pkg.manifestSha256);
      const db = openMailbox(home);
      db.exec('PRAGMA journal_mode = delete');
      db.close();
    }],
  ];
  for (const [label, mutate] of cases) {
    const home = caseHome(t, `refuse${label}`);
    mutate(home);
    setProductionEnv(t, home);
    const runtime = await importReleaseRuntime(pkg);
    const before = snapshot(home);
    await assert.rejects(() => runtime.setup(hostContext(home).context, undefined, recordingSupervisor().attach), /supervision release refused startup/, label);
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

test('the read-only runs panel reports a production attach failure without hiding ordinary tools', async t => {
  await schema2TemplateHome(t);
  const pkg = releaseBuild(), home = caseHome(t, 'attach-unavailable');
  writeActivationPermit(home);
  writeProductionPermit(home, pkg.manifestSha256);
  setProductionEnv(t, home);
  const runtime = await importReleaseRuntime(pkg);
  const { context, names } = hostContext(join(home, 'project'));
  const manager = 'ses_fixture_manager';
  context.session.get = async () => ({ id: manager, projectID: context.location.project.id, location: context.location });
  let handlers;
  context.rpc = { register(_definition, registered) { handlers = registered; return { dispose() {} }; } };
  const dispose = await runtime.setup(context, undefined, () => { throw new Error('synthetic attach failure'); });
  try {
    assert(names.has('session_link_send'));
    const page = await handlers.crewRunPage({ manager });
    assert.equal(page.status, 'ok');
    assert(page.notes.some(note => note.startsWith('Supervisor unavailable in this project.')));
    assert(!page.notes.some(note => note.includes('synthetic attach failure')));
  } finally { await dispose(); }
});

test('noncanonical environments and data dirs are refused before any write', async t => {
  const pkg = releaseBuild();
  await schema2TemplateHome(t);

  // An alternative data env is refused even when it points at the
  // production mailbox.
  {
    const home = caseHome(t, 'envOverride');
    writeActivationPermit(home);
    writeProductionPermit(home, pkg.manifestSha256);
    mkdirSync(join(home, 'AppData', 'Local'), { recursive: true });
    mkdirSync(join(home, 'AppData', 'Roaming'), { recursive: true });
    const before = snapshot(home);
    await withEnv({ USERPROFILE: home, HOME: home, APPDATA: join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: join(home, 'AppData', 'Local'), XDG_DATA_HOME: join(home, '.local', 'share'),
      SESSION_LINK_DATA_DIR: dataDirOf(home) }, async () => {
      const runtime = await importReleaseRuntime(pkg);
      await assert.rejects(() => runtime.setup(hostContext(home).context, undefined, recordingSupervisor().attach), /supervision release refused startup/);
    });
    assert.deepEqual(snapshot(home), before);
  }
  // A noncanonical XDG_DATA_HOME is refused; the canonical one is not.
  {
    const home = caseHome(t, 'xdgNoncanonical');
    writeActivationPermit(home);
    writeProductionPermit(home, pkg.manifestSha256);
    mkdirSync(join(home, 'AppData', 'Local'), { recursive: true });
    mkdirSync(join(home, 'AppData', 'Roaming'), { recursive: true });
    const before = snapshot(home);
    await withEnv({ USERPROFILE: home, HOME: home, APPDATA: join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: join(home, 'AppData', 'Local'), XDG_DATA_HOME: join(home, 'elsewhere', 'share') }, async () => {
      const runtime = await importReleaseRuntime(pkg);
      await assert.rejects(() => runtime.setup(hostContext(home).context, undefined, recordingSupervisor().attach), /XDG_DATA_HOME/);
    });
    assert.deepEqual(snapshot(home), before);
  }
  // A noncanonical LOCALAPPDATA is refused.
  {
    const home = caseHome(t, 'localNoncanonical');
    writeActivationPermit(home);
    writeProductionPermit(home, pkg.manifestSha256);
    mkdirSync(join(home, 'AppData', 'Local'), { recursive: true });
    mkdirSync(join(home, 'AppData', 'Roaming'), { recursive: true });
    const before = snapshot(home);
    await withEnv({ USERPROFILE: home, HOME: home, APPDATA: join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: join(home, 'elsewhere', 'Local'), XDG_DATA_HOME: join(home, '.local', 'share') }, async () => {
      const runtime = await importReleaseRuntime(pkg);
      await assert.rejects(() => runtime.setup(hostContext(home).context, undefined, recordingSupervisor().attach), /LOCALAPPDATA/);
    });
    assert.deepEqual(snapshot(home), before);
  }
  // A home without the canonical mailbox chain is refused without
  // creating anything.
  {
    mkdirSync(TEMP_BASE, { recursive: true });
    const home = mkdtempSync(join(TEMP_BASE, 'supervision-production-nodir-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    await withEnv({ USERPROFILE: home, HOME: home, APPDATA: join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: join(home, 'AppData', 'Local'), XDG_DATA_HOME: join(home, '.local', 'share') }, async () => {
      const runtime = await importReleaseRuntime(pkg);
      await assert.rejects(() => runtime.setup(hostContext(home).context, undefined, recordingSupervisor().attach), /supervision release refused startup/);
      // Nothing at all was created in the unfenced home.
      assert.deepEqual(readdirSync(home), []);
    });
  }
});

test('tampered production package bytes are refused even with a permit for the intact manifest', async t => {
  const pkg = releaseBuild();
  await schema2TemplateHome(t);
  const base = fixture(t, 'supervision-release-tamper-');
  const tamperedDir = join(base, 'pkg');
  cpSync(pkg.directory, tamperedDir, { recursive: true });
  const target = join(tamperedDir, 'dist', 'delivery.js');
  writeFileSync(target, `${readFileSync(target, 'utf8')}\n// tampered\n`);
  const tamperedPkg = { directory: tamperedDir };
  const home = caseHome(t, 'tamper');
  writeActivationPermit(home);
  writeProductionPermit(home, pkg.manifestSha256);
  setProductionEnv(t, home);
  const runtime = await importReleaseRuntime(tamperedPkg);
  const before = snapshot(home);
  await assert.rejects(() => runtime.setup(hostContext(home).context, undefined, recordingSupervisor().attach), /supervision release refused startup/);
  assert.deepEqual(snapshot(home), before);
});

test('production writable open cannot create a replacement if the verified mailbox disappears', async t => {
  await schema2TemplateHome(t);
  const pkg = releaseBuild(), home = caseHome(t, 'open-disappearance');
  const directory = join(fixture(t, 'production-open-race-code'), 'instrumented-package');
  cpSync(pkg.directory, directory, { recursive: true });
  const runtimeFile = join(directory, 'dist', 'index.js');
  const source = readFileSync(runtimeFile, 'utf8'), anchor = '  const db = open(false);';
  assert.equal(source.split(anchor).length, 2);
  const instrumented = Buffer.from(source.replace(anchor, "  const { renameSync: simulateDisappearance } = await import('node:fs');\n  simulateDisappearance(dbPath, dbPath + '.held');\n" + anchor));
  writeFileSync(runtimeFile, instrumented);
  const manifestFile = join(directory, 'session-crew-manifest.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  Object.assign(manifest.files.find(row => row.path === 'dist/index.js'), { bytes: instrumented.length, sha256: sha256(instrumented) });
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  writeFileSync(manifestFile, manifestBytes);
  writeActivationPermit(home);
  writeProductionPermit(home, sha256(manifestBytes));
  const file = mailboxOf(home), held = file + '.held';
  const original = sha256(readFileSync(file));
  setProductionEnv(t, home);
  const runtime = await importReleaseRuntime({ directory });
  const recorder = recordingSupervisor();
  await assert.rejects(() => runtime.setup(hostContext(home).context, undefined, recorder.attach), /mailbox .*failed production supervision validation/);
  assert.equal(recorder.calls.length, 0);
  assert(existsSync(held), 'the disappearance must happen inside the actual writable open boundary');
  assert.equal(existsSync(file), false, 'startup must not create a new mailbox at the old name');
  assert.equal(sha256(readFileSync(held)), original);
});

test('a production attach function is refused outside the verified supervision-release runtime', async t => {
  await schema2TemplateHome(t);
  const priorProfile = process.env.USERPROFILE;
  const priorHome = process.env.HOME;
  process.env.USERPROFILE = templateHome;
  if (priorHome !== undefined) process.env.HOME = templateHome;
  try {
    const devServer = await import(`${pathToFileURL(join(REPO, 'src', 'messaging', 'server.js')).href}?guard=${Math.random()}`);
    await assert.rejects(
      () => devServer.setup(hostContext(join(templateBase, 'project')).context, undefined, recordingSupervisor().attach),
      /Production supervision can only be attached by the verified supervision-release runtime/,
    );
  } finally {
    if (priorProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = priorProfile;
    if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome;
  }
});

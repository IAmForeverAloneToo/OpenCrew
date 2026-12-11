// Checkpoint 14 installer lane tests: scripts/session-crew-fresh-install.mjs.
//
// The fresh installer targets the exact archived qualified keyless 0.5.0
// artifact (read-only under LOCALAPPDATA/OpenCode/SessionCrew/qualified) and
// installs it into blank synthetic fixture homes under the approved temp
// root only. No live profile, config, plugin path or credential is ever
// read or written, nothing is started, downloaded, deployed or committed.
// The trusted initializeFreshCrewMailbox bootstrap is a separate lane; these
// tests inject a contract double that stages the same validated fresh
// mailbox state the frozen bootstrap contract promises (schema 2, WAL, one
// paused run-mode row).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createFreshCrewInstaller } from '../../scripts/session-crew-fresh-install.mjs';
import { initializeFreshCrewMailbox } from '../../scripts/session-crew-fresh-mailbox.mjs';
import { inspectHandoffPackage } from '../../scripts/build-session-crew-handoff-release.mjs';
import { readActivationPermit } from '../../src/messaging/activation-permit.js';
import { readProductionSupervisionPermit } from '../../src/messaging/supervision/production-permit.js';
import { SUPERVISION_BASELINE_MANIFEST_SHA256 } from '../../src/messaging/supervision-release-guard.js';

const ARCHIVE = join(process.env.LOCALAPPDATA || tmpdir(), 'OpenCode', 'SessionCrew', 'qualified', '0.5.0-67fc1422', 'package');
const PINNED_MANIFEST = '07de07646a25477d21b9787d2c9d4e529099ee08b74e896b5f33c85ba9ca202b';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const isWin32 = process.platform === 'win32';

function fixtureRoot(t) {
  const base = process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, 'Temp', 'opencode')
    : join(tmpdir(), 'opencode');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'crew-fresh-install-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function blankHome(t) {
  const home = join(fixtureRoot(t), 'home');
  mkdirSync(home);
  return home;
}

function pathsFor(home) {
  const configRoot = join(home, '.config', 'opencode');
  return {
    configRoot,
    json: join(configRoot, 'opencode.json'),
    jsonc: join(configRoot, 'opencode.jsonc'),
    plugins: join(configRoot, 'plugins'),
    plugin: join(configRoot, 'plugins', 'opencode-session-link'),
    dataRoot: join(home, '.local', 'share', 'opencode'),
    mailbox: join(home, '.local', 'share', 'opencode', 'session-link'),
    lock: join(home, '.session-crew-fresh-install.lock'),
  };
}

const listHome = home => readdirSync(home).sort();

const freshInitializeMailbox = initializeFreshCrewMailbox;

function makeInstaller(home, {
  initializeMailbox = freshInitializeMailbox,
  assertOffline = () => true,
  onBoundary,
  packageDirectory = ARCHIVE,
} = {}) {
  return createFreshCrewInstaller({ home, packageDirectory, assertOffline, initializeMailbox, onBoundary });
}

test('preflight is non-writing, metadata-only and frozen on a blank home', async t => {
  const home = blankHome(t);
  // A plain empty plugins directory is still a blank profile.
  mkdirSync(join(home, '.config', 'opencode', 'plugins'), { recursive: true });
  const installer = makeInstaller(home);
  assert.equal(Object.isFrozen(installer), true);
  assert.equal(typeof installer.preflight, 'function');
  assert.equal(typeof installer.apply, 'function');

  const plan = await installer.preflight();
  assert.equal(Object.isFrozen(plan), true);
  assert.deepEqual(Object.keys(plan).sort(), ['approval', 'boundaries', 'configName', 'destinations', 'installedRunMode',
    'installer', 'keyless', 'manifestSha256', 'operatorPublicKey', 'packageDirectory', 'packageFileCount',
    'packageVersion', 'requiredAbsent', 'targetHome']);
  assert.equal(plan.installer, 'session-crew-fresh-install');
  assert.equal(plan.targetHome, home);
  assert.equal(plan.packageDirectory, ARCHIVE);
  assert.equal(plan.packageVersion, '0.5.0');
  assert.equal(plan.packageFileCount, 34);
  assert.equal(plan.manifestSha256, PINNED_MANIFEST);
  assert.equal(plan.keyless, true);
  assert.equal(plan.operatorPublicKey, null);
  assert.equal(plan.installedRunMode, 'paused');
  assert.equal(plan.configName, 'opencode.json');
  const p = pathsFor(home);
  assert.deepEqual(plan.destinations, { mailbox: p.mailbox, plugin: p.plugin, config: p.json });
  assert.deepEqual(plan.requiredAbsent, [p.json, p.jsonc, p.mailbox, p.plugin].sort());
  assert.deepEqual(plan.boundaries, ['intent', 'lock-acquired', 'mailbox-staged', 'package-staged',
    'mailbox-published', 'package-published', 'config-published', 'install-verified']);
  assert.match(plan.approval, /^[0-9a-f]{64}$/);
  // Non-writing: only the pre-created empty plugins chain exists.
  assert.deepEqual(listHome(home), ['.config']);
  assert.deepEqual(readdirSync(p.plugins), []);
});

test('apply installs the pinned keyless 0.5.0 release into a blank profile', async t => {
  const home = blankHome(t);
  const p = pathsFor(home);
  const offlineCalls = [];
  const installer = makeInstaller(home, { assertOffline: h => { offlineCalls.push(h); return true; } });
  const plan = await installer.preflight();

  const receipt = await installer.apply({ approval: plan.approval });
  assert.equal(Object.isFrozen(receipt), true);
  assert.equal(receipt.applied, true);
  assert.equal(receipt.targetHome, home);
  assert.equal(receipt.packageVersion, '0.5.0');
  assert.equal(receipt.manifestSha256, PINNED_MANIFEST);
  assert.equal(receipt.operatorPublicKey, null);
  assert.equal(receipt.installedRunMode, 'paused');
  assert.equal(receipt.stagingCleanupComplete, true);
  assert.equal(receipt.lockReleased, true);
  assert.match(receipt.planId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(receipt.published, { mailbox: p.mailbox, plugin: p.plugin, config: p.json });

  // The offline writer fence gated the apply start and every publication.
  assert.deepEqual(offlineCalls, [home, home, home, home]);

  // The fresh mailbox directory holds exactly the database and both bound
  // production protocol permits — no sample rows, no old gear, nothing else.
  assert.deepEqual(readdirSync(p.mailbox).sort(), ['activation.json', 'mailbox.db', 'supervision-release.json']);
  const db = new DatabaseSync(join(p.mailbox, 'mailbox.db'));
  try {
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('PRAGMA main.user_version').get().user_version, 2);
    const runMode = db.prepare('SELECT mode FROM crew_run_mode').all();
    assert.equal(runMode.length, 1);
    assert.equal(runMode[0].mode, 'paused');
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  } finally { db.close(); }

  // Both permits validate through the production readers, bind the same
  // bigint mailbox identity, and are keyless.
  const activationPermit = readActivationPermit({ directory: p.mailbox, packageSha256: SUPERVISION_BASELINE_MANIFEST_SHA256 });
  const productionPermit = readProductionSupervisionPermit({ directory: p.mailbox, packageSha256: PINNED_MANIFEST });
  assert.equal(activationPermit.version, 1);
  assert.equal(activationPermit.packageSha256, SUPERVISION_BASELINE_MANIFEST_SHA256);
  assert.equal(activationPermit.planId, receipt.planId);
  assert.equal(productionPermit.version, 2);
  assert.equal(productionPermit.baselineManifestSha256, SUPERVISION_BASELINE_MANIFEST_SHA256);
  assert.equal(productionPermit.packageSha256, PINNED_MANIFEST);
  assert.equal(productionPermit.operatorPublicKey, null);
  assert.equal(productionPermit.planId, receipt.planId);
  assert.equal(productionPermit.activationPermitSha256, sha256(readFileSync(join(p.mailbox, 'activation.json'))));
  const stat = lstatSync(join(p.mailbox, 'mailbox.db'), { bigint: true });
  assert.equal(String(stat.dev), activationPermit.mailboxIdentity.dev);
  assert.equal(String(stat.ino), activationPermit.mailboxIdentity.ino);
  assert.equal(productionPermit.mailboxIdentity.dev, activationPermit.mailboxIdentity.dev);
  assert.equal(productionPermit.mailboxIdentity.ino, activationPermit.mailboxIdentity.ino);
  assert.deepEqual(receipt.mailboxIdentity, { dev: String(stat.dev), ino: String(stat.ino) });

  // The published package is the exact pinned artifact, independently verified.
  const published = inspectHandoffPackage(p.plugin, PINNED_MANIFEST);
  assert.equal(published.version, '0.5.0');
  assert.equal(published.fileCount, 34);

  // The explicit file URI config is the final commit, created and never overwritten.
  assert(!existsSync(p.jsonc));
  assert.deepEqual(JSON.parse(readFileSync(p.json, 'utf8')), { plugin: [pathToFileURL(p.plugin).href] });

  // No installer state remains in the home root.
  assert.deepEqual(listHome(home), ['.config', '.local']);
});

test('zero work on an existing config in either accepted spelling', async t => {
  for (const name of ['opencode.json', 'opencode.jsonc']) {
    const home = blankHome(t);
    const p = pathsFor(home);
    mkdirSync(p.configRoot, { recursive: true });
    writeFileSync(join(p.configRoot, name), '{"plugin":[]}\n');
    const installer = makeInstaller(home);
    await assert.rejects(() => installer.preflight(), /already exists/);
    await assert.rejects(() => installer.apply({ approval: 'a'.repeat(64) }), /already exists/);
    assert.deepEqual(readdirSync(p.configRoot).sort(), [name]);
    assert.deepEqual(listHome(home), ['.config']);
    assert(!existsSync(p.lock));
  }
});

test('a hardlinked existing config is refused conservatively', async t => {
  const home = blankHome(t);
  const p = pathsFor(home);
  mkdirSync(p.configRoot, { recursive: true });
  const source = join(home, 'hardlink-source');
  writeFileSync(source, '{}');
  linkSync(source, p.json);
  assert.equal(lstatSync(p.json).nlink, 2);
  await assert.rejects(() => makeInstaller(home).preflight(), /already exists \(a file\)/);
  assert.deepEqual(listHome(home).sort(), ['.config', 'hardlink-source']);
});

test('zero work on an existing plugin, other plugin names or older backups', async t => {
  for (const entry of ['opencode-session-link', 'some-other-plugin', 'opencode-session-link.bak', 'opencode-session-link-0.4']) {
    const home = blankHome(t);
    const p = pathsFor(home);
    mkdirSync(join(p.plugins, entry), { recursive: true });
    const installer = makeInstaller(home);
    await assert.rejects(() => installer.preflight(), /not empty/);
    await assert.rejects(() => installer.apply({ approval: 'b'.repeat(64) }), /not empty/);
    assert(!existsSync(p.mailbox));
    assert(!existsSync(p.json));
    assert.deepEqual(listHome(home), ['.config']);
  }
});

test('any other preexisting entry in the config directory fails the blank-profile check', async t => {
  const home = blankHome(t);
  const p = pathsFor(home);
  mkdirSync(p.configRoot, { recursive: true });
  writeFileSync(join(p.configRoot, 'service.json'), '{}');
  await assert.rejects(() => makeInstaller(home).preflight(), /blank profile is required and nothing existing is touched/);
  assert.deepEqual(readdirSync(p.configRoot), ['service.json']);
});

test('zero work on an existing, legacy or linked mailbox footprint', async t => {
  const cases = [
    ['directory', home => mkdirSync(pathsFor(home).mailbox, { recursive: true })],
    ['file', home => { mkdirSync(pathsFor(home).dataRoot, { recursive: true }); writeFileSync(pathsFor(home).mailbox, 'x'); }],
    ['legacy sibling', home => mkdirSync(join(pathsFor(home).dataRoot, 'session-link-old'), { recursive: true })],
  ];
  for (const [, setup] of cases) {
    const home = blankHome(t);
    setup(home);
    const installer = makeInstaller(home);
    await assert.rejects(() => installer.preflight(), /session-link/);
    await assert.rejects(() => installer.apply({ approval: 'c'.repeat(64) }), /session-link/);
    assert(!existsSync(pathsFor(home).json));
    assert(!existsSync(pathsFor(home).plugin));
    assert(!existsSync(pathsFor(home).lock));
  }
  if (isWin32) {
    const home = blankHome(t);
    const p = pathsFor(home);
    mkdirSync(p.dataRoot, { recursive: true });
    const target = join(home, 'junction-target');
    mkdirSync(target);
    symlinkSync(target, p.mailbox, 'junction');
    await assert.rejects(() => makeInstaller(home).preflight(), /session-link/);
    rmSync(p.mailbox, { force: true });
  }
});

test('junctions in the canonical profile chain fail conservatively', async t => {
  for (const chain of [['.config', 'opencode'], ['.local', 'share', 'opencode']]) {
    const home = blankHome(t);
    const target = join(home, 'alias-target');
    mkdirSync(target);
    let current = home;
    for (const segment of chain.slice(0, -1)) { current = join(current, segment); mkdirSync(current); }
    symlinkSync(target, join(current, chain[chain.length - 1]), isWin32 ? 'junction' : 'dir');
    await assert.rejects(() => makeInstaller(home).preflight(), /plain directories are allowed/);
    assert.deepEqual(readdirSync(target), []);
  }
});

test('a partial fresh-install footprint refuses further automatic installation', async t => {
  const home = blankHome(t);
  const p = pathsFor(home);
  const lockBytes = `${JSON.stringify({ v: 1, planId: 'x', createdAt: 'y' })}\n`;
  writeFileSync(p.lock, lockBytes);
  const installer = makeInstaller(home);
  await assert.rejects(() => installer.preflight(), error => {
    assert.match(error.message, /previous fresh-install attempt/);
    assert.match(error.message, /Operational disposition: the exclusive installer lock/);
    assert.match(error.message, /Reconcile these paths manually/);
    return true;
  });
  await assert.rejects(() => installer.apply({ approval: 'd'.repeat(64) }), /previous fresh-install attempt/);
  // Nothing was deleted or overwritten by the refusal itself.
  assert.equal(readFileSync(p.lock, 'utf8'), lockBytes);
  assert(!existsSync(p.mailbox));
  assert(!existsSync(p.plugin));
  assert(!existsSync(p.json));
});

test('an interrupted publication leaves the mailbox first, never retries and deletes nothing', async t => {
  const home = blankHome(t);
  const p = pathsFor(home);
  const boundaries = [];
  const installer = makeInstaller(home, {
    onBoundary: (name, record) => {
      boundaries.push(`${name}:${record.status}`);
      if (name === 'package-published' && record.status === 'red') throw new Error('injected interruption');
    },
  });
  const plan = await installer.preflight();
  await assert.rejects(() => installer.apply({ approval: plan.approval }), /injected interruption/);
  assert.ok(boundaries.includes('mailbox-published:green'));
  assert.ok(!boundaries.includes('package-published:green'));

  // Mailbox and both permits are published; the plugin and config are not.
  assert.deepEqual(readdirSync(p.mailbox).sort(), ['activation.json', 'mailbox.db', 'supervision-release.json']);
  readActivationPermit({ directory: p.mailbox, packageSha256: SUPERVISION_BASELINE_MANIFEST_SHA256 });
  readProductionSupervisionPermit({ directory: p.mailbox, packageSha256: PINNED_MANIFEST });
  assert(!existsSync(p.plugin));
  assert(!existsSync(p.json));
  // The interrupted attempt's lock and staging remain as the disposition.
  assert(existsSync(p.lock));
  const stages = () => readdirSync(home).filter(name => name.startsWith('.session-crew-fresh-install-staging-'));
  assert.equal(stages().length, 1);

  // No retry on partial: both a new preflight and the same approval refuse.
  await assert.rejects(() => installer.preflight(), /previous fresh-install attempt/);
  await assert.rejects(() => installer.apply({ approval: plan.approval }), /previous fresh-install attempt/);
  // And nothing was recovered by deletion.
  assert(existsSync(p.lock));
  assert.equal(stages().length, 1);
  assert(existsSync(join(p.mailbox, 'mailbox.db')));
});

test('an approval that does not bind the current state is refused with zero work', async t => {
  const home = blankHome(t);
  const p = pathsFor(home);
  const installer = makeInstaller(home);
  const plan = await installer.preflight();
  // A changed target state is caught by the fresh state check itself.
  mkdirSync(p.mailbox, { recursive: true });
  await assert.rejects(() => installer.apply({ approval: plan.approval }), /session-link/);
  // The stale state is left untouched (no deletion, no lock, no staging).
  assert(existsSync(p.mailbox));
  assert(!existsSync(p.lock));
  assert.deepEqual(listHome(home), ['.local']);
  // An approval minted for a different home never binds this one.
  const other = blankHome(t);
  const otherPlan = await makeInstaller(other).preflight();
  const third = blankHome(t);
  await assert.rejects(() => makeInstaller(third).apply({ approval: otherPlan.approval }), /does not bind to the currently verified target state/);
  assert(!existsSync(pathsFor(third).lock));
  assert.deepEqual(listHome(third), []);
});

test('a tampered release package is refused before any output', async t => {
  const root = fixtureRoot(t);
  const home = join(root, 'home');
  mkdirSync(home);
  const tampered = join(root, 'tampered');
  cpSync(ARCHIVE, tampered, { recursive: true });
  appendFileSync(join(tampered, 'dist', 'crew-board.js'), ' ');
  const installer = makeInstaller(home, { packageDirectory: tampered });
  await assert.rejects(() => installer.preflight(), /does not match the release manifest/);
  assert.deepEqual(listHome(home), []);
});

test('a failing initializeMailbox leaves nothing published', async t => {
  const home = blankHome(t);
  const p = pathsFor(home);
  const installer = makeInstaller(home, { initializeMailbox: () => { throw new Error('injected bootstrap refusal'); } });
  const plan = await installer.preflight();
  await assert.rejects(() => installer.apply({ approval: plan.approval }), /injected bootstrap refusal/);
  assert(!existsSync(p.mailbox));
  assert(!existsSync(p.plugin));
  assert(!existsSync(p.json));
  assert(existsSync(p.lock));
});

test('a wrongly staged mailbox is rejected before publication', async t => {
  const home = blankHome(t);
  const p = pathsFor(home);
  const wrongSchema = db => {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA user_version = 1');
  };
  const installer = makeInstaller(home, { initializeMailbox: wrongSchema });
  const plan = await installer.preflight();
  await assert.rejects(() => installer.apply({ approval: plan.approval }), /mailbox schema version 2/);
  assert(!existsSync(p.mailbox) && !existsSync(p.plugin) && !existsSync(p.json));

  // A second, distinct blank home: the first refusal left its own lock.
  const home2 = blankHome(t);
  const p2 = pathsFor(home2);
  const noPausedRow = db => {
    initializeFreshCrewMailbox(db);
    db.exec("UPDATE main.crew_run_mode SET mode='active'");
  };
  const installer2 = makeInstaller(home2, { initializeMailbox: noPausedRow });
  const plan2 = await installer2.preflight();
  await assert.rejects(() => installer2.apply({ approval: plan2.approval }), /paused run-mode policy/);
  assert(!existsSync(p2.mailbox) && !existsSync(p2.plugin) && !existsSync(p2.json));
});

test('plausible schema version and paused policy cannot stand in for the complete activation catalog',async t=>{
  const home=blankHome(t);
  const p=pathsFor(home);
  const installer=makeInstaller(home,{initializeMailbox(db){
    initializeFreshCrewMailbox(db);
    db.exec('DROP TRIGGER main.trg_assignment_outbox_mail_status');
  }});
  await assert.rejects(installer.apply({approval:(await installer.preflight()).approval}),/exact activation catalog/);
  assert(!existsSync(p.mailbox)&&!existsSync(p.plugin)&&!existsSync(p.json));
});

test('a config appearing at the publication boundary is retained byte for byte',async t=>{
  const home=blankHome(t);
  const p=pathsFor(home);
  const sentinel='{"theme":"synthetic concurrent config"}\n';
  const installer=makeInstaller(home,{onBoundary(name,record){
    if(name==='config-published'&&record.status==='red')writeFileSync(p.json,sentinel,{flag:'wx'});
  }});
  const {approval}=await installer.preflight();
  await assert.rejects(installer.apply({approval}),/config destination.*already exists/);
  assert.equal(readFileSync(p.json,'utf8'),sentinel);
  assert(existsSync(p.lock));
  await assert.rejects(installer.apply({approval}),/previous fresh-install attempt/);
  assert.equal(readFileSync(p.json,'utf8'),sentinel);
});

test('the offline writer fence gates every publication', async t => {
  const home = blankHome(t);
  const p = pathsFor(home);
  let calls = 0;
  const fence = h => { calls += 1; return calls < 2; };
  const installer = makeInstaller(home, { assertOffline: fence });
  const plan = await installer.preflight();
  assert.equal(calls, 0, 'the non-writing preflight never fences');
  await assert.rejects(() => installer.apply({ approval: plan.approval }), /offline writer fence/);
  assert(!existsSync(p.mailbox));
  assert(!existsSync(p.plugin));
  assert(!existsSync(p.json));
  assert(existsSync(p.lock));
});

test('the factory validates its frozen options surface', async t => {
  const home = blankHome(t);
  assert.throws(() => createFreshCrewInstaller({ home }), TypeError);
  assert.throws(() => createFreshCrewInstaller({ home, packageDirectory: ARCHIVE }), TypeError);
  assert.throws(() => createFreshCrewInstaller({ home, packageDirectory: ARCHIVE, assertOffline: () => true }), TypeError);
  assert.throws(() => createFreshCrewInstaller({
    home, packageDirectory: ARCHIVE, assertOffline: () => true, initializeMailbox: freshInitializeMailbox, extra: 1,
  }), /got extra/);
  assert.throws(() => createFreshCrewInstaller({
    home, packageDirectory: ARCHIVE, assertOffline: () => true, initializeMailbox: freshInitializeMailbox, onBoundary: 'no',
  }), TypeError);
  const installer = makeInstaller(home);
  await assert.rejects(() => installer.apply(), TypeError);
  await assert.rejects(() => installer.apply({}), TypeError);
  await assert.rejects(() => installer.apply({ approval: 'zz' }), TypeError);
  await assert.rejects(() => installer.apply({ approval: 'A'.repeat(64) }), TypeError);
  await assert.rejects(() => installer.apply({ approval: 'a'.repeat(64), force: true }), TypeError);
  assert.deepEqual(listHome(home), []);
});

test('the real bootstrap initializeFreshCrewMailbox installs end to end', async t => {
  const home = blankHome(t);
  const p = pathsFor(home);
  // The separately owned bootstrap lane's real trusted function, wired
  // through the frozen injected initializeMailbox seam exactly as the
  // manager lane will wire it.
  const installer = createFreshCrewInstaller({
    home, packageDirectory: ARCHIVE, assertOffline: () => true,
    initializeMailbox: initializeFreshCrewMailbox,
  });
  const plan = await installer.preflight();
  const receipt = await installer.apply({ approval: plan.approval });
  assert.equal(receipt.applied, true);
  assert.deepEqual(readdirSync(p.mailbox).sort(), ['activation.json', 'mailbox.db', 'supervision-release.json']);
  const db = new DatabaseSync(join(p.mailbox, 'mailbox.db'));
  try {
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('PRAGMA main.user_version').get().user_version, 2);
    assert.equal(db.prepare('SELECT mode FROM crew_run_mode').all().length, 1);
    assert.equal(db.prepare('SELECT mode FROM crew_run_mode').all()[0].mode, 'paused');
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  } finally { db.close(); }
  readActivationPermit({ directory: p.mailbox, packageSha256: SUPERVISION_BASELINE_MANIFEST_SHA256 });
  readProductionSupervisionPermit({ directory: p.mailbox, packageSha256: PINNED_MANIFEST });
  assert.equal(inspectHandoffPackage(p.plugin, PINNED_MANIFEST).fileCount, 34);
  assert.deepEqual(JSON.parse(readFileSync(p.json, 'utf8')), { plugin: [pathToFileURL(p.plugin).href] });
  assert.deepEqual(listHome(home), ['.config', '.local']);
});

test('a non-existent home is refused because only an existing plain home is targetable', async t => {
  const root = fixtureRoot(t);
  const home = join(root, 'missing-home');
  await assert.rejects(() => makeInstaller(home).preflight(), /does not exist/);
});

test('a package inside the target home is refused', async t => {
  const root = fixtureRoot(t);
  const home = join(root, 'home');
  mkdirSync(home);
  const inside = join(home, 'release');
  cpSync(ARCHIVE, inside, { recursive: true });
  await assert.rejects(() => makeInstaller(home, { packageDirectory: inside }).preflight(), /must live outside the target home/);
});

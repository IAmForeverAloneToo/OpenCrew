// Exact private Windows rehearsal of the supported 0.5 code switch. Never
// target the installed profile. Production CLI qualification is emitted only
// after an entire clean-source rehearsal, including fault tests and rollback.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createCutoverFixture, fixtureFileIdentity, settleFixtureMailbox, V040_MANIFEST, withFixtureDb } from './session-crew-cutover-native-fixture.mjs';
import { fingerprintMailbox } from './session-crew-mailbox-fingerprint.mjs';
import { runProductionInstaller } from './session-crew-install-supervision.mjs';
import { assertDefaultProductionWindowsProfile, assertProductionRegistration } from './session-crew-production-machine.mjs';
import { readProductionNativeSession } from './session-crew-production-native-session.mjs';
import { CUTOVER_PROOF_CHECKS, makeProductionInstallProof, productionInstallerSourceDigest, readProductionInstallProof, PRODUCTION_HOST, PRODUCTION_MANIFEST, RUNTIME_PROOF_SHA256 } from './session-crew-production-proof.mjs';
import { GRANT_NAME } from '../src/messaging/supervision/grant.js';

assert.equal(process.argv.length, 2, 'This verifier takes no profile, target or credential input.');
const repo = fileURLToPath(new URL('../', import.meta.url));
const local = process.env.LOCALAPPDATA;
const root = fs.mkdtempSync(path.join(local, 'Temp', 'opencode', 'sc-activation-qualification-'));
const kit = path.join(local, 'OpenCode', 'SessionCrew', 'development-proofs', `production-runtime-${PRODUCTION_MANIFEST.slice(0, 12)}`);
const mark = 'session-crew-manifest.json';
const sha = value => createHash('sha256').update(value).digest('hex');
const hash = file => sha(fs.readFileSync(file));
const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], { cwd: repo, encoding: 'utf8', timeout: 8000, windowsHide: true }).trim();
const sourceCommit = git('rev-parse', 'HEAD');
const clean = () => git('status', '--porcelain=v1', '--untracked-files=normal') === '';
const cleanAtStart = clean();
const checks = [], pids = [];
const check = name => { assert.equal(name, CUTOVER_PROOF_CHECKS[checks.length]); checks.push(name); console.log('PASS', name); };
const wait = async (read, label, limit = 25_000) => {
  const until = Date.now() + limit;
  do { const value = await read(); if (value) return value; await delay(100); } while (Date.now() < until);
  throw new Error(`Private install qualification did not reach ${label}.`);
};
const status = { complete: false, synthetic: true, sourceCommit, cleanAtStart, checks, pids };
let fixture, keyFile, phase = 'tests';

function verifiedPackage(directory, digest) {
  assert.equal(hash(path.join(directory, mark)), digest);
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, mark), 'utf8'));
  for (const item of manifest.files) {
    assert(/^(?:[\w.-]+\/)*[\w.-]+$/.test(item.path) && !item.path.split('/').includes('..'));
    const file = path.join(directory, item.path), stat = fs.lstatSync(file);
    assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1);
    assert.equal(stat.size, item.bytes); assert.equal(hash(file), item.sha256);
  }
  return manifest;
}

try {
  const sourceSha256 = productionInstallerSourceDigest();
  // No qualification from a passing native boot alone: interruption and
  // authorization suites run as a child before the real service launches.
  execFileSync(process.execPath, ['--test', 'test/messaging/supervision-production-cutover.test.js',
    'test/messaging/supervision-control.test.js', 'test/messaging/supervision-install-operator.test.js',
    'test/messaging/production-native-session.test.js'],
  { cwd: repo, timeout: 120_000, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'] });
  check('interrupted-code-switch-recovery');

  phase = 'fixture';
  assert.equal(hash(path.join(kit, 'production-supervisor-qualification.json')), RUNTIME_PROOF_SHA256);
  const qualifiedPackage = path.join(kit, 'private-candidate');
  const candidate = path.join(root, 'candidate');
  verifiedPackage(qualifiedPackage, PRODUCTION_MANIFEST);
  fs.cpSync(qualifiedPackage, candidate, { recursive: true, force: false, errorOnExist: true });
  const manifest = verifiedPackage(candidate, PRODUCTION_MANIFEST);
  fixture = await createCutoverFixture(root);
  const { host, manager, workers, identity, permitFile, permitHash } = fixture;
  assert.equal(host.hostSha256, PRODUCTION_HOST);
  const env = { USERPROFILE: host.home, HOME: host.home, LOCALAPPDATA: path.join(host.home, 'AppData', 'Local'),
    APPDATA: path.join(host.home, 'AppData', 'Roaming') };
  const fixtureOpts = { home: host.home, env, platform: 'win32' };
  const mailbox = path.dirname(host.mailbox), productionPermit = path.join(mailbox, 'supervision-release.json');
  const grant = path.join(mailbox, GRANT_NAME), read = fn => withFixtureDb(host.mailbox, fn);
  const run = () => read(db => db.prepare('SELECT id,status FROM crew_runs').get());
  const steps = phaseName => read(db => db.prepare('SELECT slot,worker,attempt_id FROM crew_run_steps WHERE phase=? ORDER BY slot').all(phaseName));
  const mode = () => read(db => db.prepare('SELECT mode,epoch FROM crew_run_mode').get());
  const tables = () => read(db => db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name GLOB 'crew_supervision_*'").all());
  const mailKeys = () => read(db => db.prepare('SELECT id,to_session,status,attempts FROM mail ORDER BY id').all());
  const uniqueAdmissions = count => {
    const rows = mailKeys();
    if (rows.length !== count || !rows.every(r => r.status === 'delivered' && r.attempts === 1)) return false;
    const map = new Map(rows.map(r => ['msg_session_link_' + sha(r.id), r.to_session]));
    const native = withFixtureDb(host.database, db => db.prepare("SELECT id,session_id FROM session_inbox WHERE id GLOB 'msg_session_link_*' UNION ALL SELECT id,session_id FROM session_message WHERE type='synthetic' AND id GLOB 'msg_session_link_*'").all());
    return map.size === count && native.length === count && new Set(native.map(r => r.id)).size === count && native.every(r => map.get(r.id) === r.session_id);
  };
  const actor = generateKeyPairSync('ed25519');
  const operatorPublicKey = actor.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const dummyProofPath = path.join(root, 'synthetic-bootstrap-witness');
  // The private rehearsal has no final receipt until it finishes. Use its
  // trusted internal injection seam, never the default CLI for fixture paths.
  const qualificationSha256 = sha(`private-rehearsal:${root}:${RUNTIME_PROOF_SHA256}`);
  let proofReads = 0;
  const args = (action, approval, publicKey) => [action, '--package', candidate, '--proof', dummyProofPath,
    ...(publicKey === null ? [] : ['--operator-public-key', publicKey]),
    ...(approval ? ['--approve', approval] : [])];
  const installer = (action, approval, publicKey = operatorPublicKey) => runProductionInstaller(args(action, approval, publicKey), {
    resolveHome: () => host.home, assumeOffline: home => { assert.equal(home, host.home); assertDefaultProductionWindowsProfile(home, { env }); host.assertOffline(); },
    verifyRegistration: home => { assert.equal(home, host.home); assertProductionRegistration(home); },
    verifyBinary: digest => { assert.equal(digest, host.hostSha256); host.verifyBundledBinary(); },
    readProof: file => { assert.equal(file, dummyProofPath); proofReads++; return { manifestSha256: PRODUCTION_MANIFEST,
      hostSha256: host.hostSha256, qualificationSha256 }; },
  });
  await fixture.start();
  for (const action of ['preflight','apply','recover']) await assert.rejects(installer(action, action === 'preflight' ? undefined : 'a'.repeat(64)), /still running|not reconciled|offline/i);
  assert.equal(proofReads, 0);
  assert.equal(hash(path.join(host.plugin, mark)), V040_MANIFEST);
  assert(!fs.existsSync(productionPermit));
  check('running-host-refuses-all-installer-operations');

  const report = async (phaseName, pkg) => {
    const exact = steps(phaseName); assert.equal(exact.length, 3);
    await fixture.tools(pkg, async ({ invoke }) => {
      for (const item of exact) {
        await invoke('report', { attempt_id: item.attempt_id, state: 'picked_up' }, item.worker);
        await invoke('report', { attempt_id: item.attempt_id, state: 'submitted', text: `Synthetic bookstore ${phaseName} ${item.slot}.` }, item.worker);
      }
    });
  };
  await fixture.tools(host.release, async ({ db, runMode, invoke }) => {
    runMode.set('active');
    const insert = db.prepare("INSERT INTO workers(session_id,name,manager,hired_at,status) VALUES(?,?,?,?,'active')");
    workers.forEach((worker, i) => insert.run(worker, `option-${i + 1}`, manager, Date.now()));
    await invoke('run_start', { brief: 'Compare these fictional bookstore names for readability.', idempotency_key: 'private-install-bookstore',
      workers: workers.map((worker, i) => ({ worker, output: `Fictional option ${i + 1}` })) });
    await invoke('run', { run_id: run().id, action: 'advance' });
  });
  await report('author', host.release);
  const authorBindings = steps('author'), runID = run().id;
  assert(uniqueAdmissions(6));
  await fixture.tools(host.release, ({ runMode }) => runMode.set('paused'));
  await host.stop();
  const original = settleFixtureMailbox(host);
  phase = 'apply';
  const plan = await installer('preflight');
  assert.match(plan.approval, /^[a-f0-9]{64}$/);
  await installer('apply', plan.approval);
  verifiedPackage(host.plugin, PRODUCTION_MANIFEST);
  assert.deepEqual(fixtureFileIdentity(host.mailbox), identity);
  assert.equal(hash(permitFile), permitHash);
  assert.deepEqual(read(fingerprintMailbox), original);
  assert.equal(mode().mode, 'paused');
  assert(!fs.existsSync(grant) && fs.existsSync(productionPermit));
  check('exact-same-file-paused-cutover');

  await fixture.start('installed', manifest);
  const { runSupervisionControl } = await import('./session-crew-supervision-control.mjs');
  const confirmed = [];
  const controls = argv => runSupervisionControl(argv, {
    resolveHome: () => host.home, env, platform: 'win32',
    getSessionInfo: id => readProductionNativeSession(id, fixtureOpts),
    confirm(action) { confirmed.push(action); return true; },
  });
  assert.equal((await controls(['status'])).mode, 'paused');
  await controls(['resume']);
  assert.equal(mode().mode, 'active');
  const waiting = read(fingerprintMailbox);
  const inertUntil = Date.now() + 2600;
  do { assert.deepEqual(read(fingerprintMailbox), waiting); assert.deepEqual(tables(), []); await delay(150); } while (Date.now() < inertUntil);
  assert(uniqueAdmissions(6));
  check('default-inert-host');

  // The private test signer is deliberately outside the isolated OpenCode
  // profile. This fixture does not claim a separate Windows login sandbox.
  phase = 'grant';
  const signerDir = path.join(root, 'offline-test-operator');
  fs.mkdirSync(signerDir);
  keyFile = path.join(signerDir, 'fixture-private.pem');
  fs.writeFileSync(keyFile, actor.privateKey.export({ format: 'pem', type: 'pkcs8' }), { flag: 'wx', mode: 0o600 });
  const draft = path.join(signerDir, 'unsigned.json'), envelope = path.join(signerDir, 'signed.json');
  await controls(['draft', '--manager', manager, '--run', runID, '--ttl-minutes', '10', '--out', draft]);
  execFileSync(process.execPath, [path.join(repo, 'scripts', 'session-crew-sign-grant.mjs'), 'sign', draft, keyFile, envelope],
    { cwd: repo, timeout: 12_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  fs.unlinkSync(keyFile); keyFile = undefined;
  await controls(['publish', '--grant', envelope]);
  assert.equal(hash(envelope), hash(grant));
  await wait(() => uniqueAdmissions(9) && steps('review').length === 3 && steps('review').every(r => r.attempt_id), 'single reviews');
  const reviewBindings = steps('review');
  await report('review', host.plugin);
  await wait(() => run().status === 'ready_for_decision' && uniqueAdmissions(12), 'the passive decision notice');
  assert.equal(read(db => db.prepare('SELECT count(*) n FROM assignment_reviews').get().n), 0);
  assert.deepEqual(steps('author'), authorBindings);
  assert.deepEqual(steps('review'), reviewBindings);
  check('signed-operator-publication-and-single-admission');

  const active = mode();
  await controls(['pause']);
  assert.equal(mode().mode, 'paused');
  assert.notEqual(mode().epoch, active.epoch);
  assert.deepEqual(confirmed, ['resume', 'publish', 'pause']);
  assert.deepEqual(steps('review'), reviewBindings);
  assert(uniqueAdmissions(12));
  await host.stop();
  const latest = settleFixtureMailbox(host);
  assert.notEqual(latest.sha256, original.sha256);
  check('operator-pause-retains-work');

  phase = 'recover';
  const recovery = await installer('preflight');
  assert.equal(recovery.approval, plan.approval);
  const returned = await installer('recover', recovery.approval);
  assert.equal(returned.recovered, true);
  assert.deepEqual(fixtureFileIdentity(host.mailbox), identity);
  assert.deepEqual(read(fingerprintMailbox), latest);
  assert(!fs.existsSync(grant) && !fs.existsSync(productionPermit));
  assert.equal(hash(permitFile), permitHash);
  verifiedPackage(host.plugin, V040_MANIFEST);
  const work = path.join(host.home, '.config', 'opencode', '.session-crew-supervision-production');
  const archived = fs.readdirSync(work).filter(file => file.startsWith('retracted-grant-'));
  assert.equal(archived.length, 1);
  assert.equal(hash(path.join(work, archived[0])), hash(envelope));
  check('code-only-return-on-latest-mailbox');

  await fixture.start();
  const board = await host.panel('crewRunPage', manager);
  assert.equal(board.runs?.[0]?.runID, runID);
  assert.equal(board.runs[0].status, 'ready_for_decision');
  assert(uniqueAdmissions(12));
  await host.stop();
  assert.deepEqual(settleFixtureMailbox(host), latest);
  check('exact-baseline-reopens-latest-state-without-replay');

  phase = 'keyless-cutover';
  const manualPlan = await installer('preflight', undefined, null);
  assert.equal(manualPlan.supervisionConfigured, false);
  assert.equal(manualPlan.operatorKeyFingerprint, null);
  const manualInstall = await installer('apply', manualPlan.approval, null);
  assert.equal(manualInstall.operatorPublicKey, null);
  assert.equal(JSON.parse(fs.readFileSync(productionPermit, 'utf8')).operatorPublicKey, null);
  assert.deepEqual(read(fingerprintMailbox), latest);
  await fixture.start('installed', manifest);
  const manualStatus = await controls(['status']);
  assert.equal(manualStatus.mode, 'paused');
  assert.equal(manualStatus.supervisionConfigured, false);
  const manualBoard = await host.panel('crewRunPage', manager);
  assert(manualBoard.notes.some(note => note === 'Automatic reviews are off. Manual runs are available.'));
  assert(!manualBoard.notes.some(note => note.startsWith('Supervisor history:')));
  await controls(['resume']);
  const blockedDraft = path.join(root, 'must-not-create-a-grant.json');
  await assert.rejects(controls(['draft', '--manager', manager, '--run', runID, '--ttl-minutes', '10', '--out', blockedDraft]), /Automatic reviews are off/);
  await assert.rejects(controls(['publish', '--grant', envelope]), /Automatic reviews are off/);
  assert(!fs.existsSync(blockedDraft) && !fs.existsSync(grant));
  await fixture.tools(host.plugin, async ({ invoke }) => {
    await invoke('run_start', { brief: 'A manual-only follow-up on the fictional bookstore.', idempotency_key: 'private-keyless-manual-run',
      workers: workers.map((worker, i) => ({ worker, output: `Manual option ${i + 1}` })) });
  });
  assert.equal(read(db => db.prepare("SELECT count(*) n FROM crew_runs WHERE status='prepared' AND id<>?").get(runID).n), 1);
  assert(uniqueAdmissions(12));
  await controls(['pause']);
  await host.stop();
  const manualLatest = settleFixtureMailbox(host);
  assert.equal((await installer('recover', manualPlan.approval, null)).recovered, true);
  verifiedPackage(host.plugin, V040_MANIFEST);
  assert.deepEqual(read(fingerprintMailbox), manualLatest);
  assert.deepEqual(fixtureFileIdentity(host.mailbox), identity);
  assert.equal(hash(permitFile), permitHash);
  assert(uniqueAdmissions(12) && !fs.existsSync(grant) && !fs.existsSync(productionPermit));
  check('keyless-install-allows-manual-runs-and-code-only-return');
  Object.assign(status, { packageSha256: PRODUCTION_MANIFEST, hostSha256: host.hostSha256, onceOnlyAdmissions: 12,
    originalPermitSha256: permitHash, mailboxIdentity: identity, latestMailboxSha256: manualLatest.sha256 });
  pids.push(...fixture.pids);
  assert.equal(new Set(pids).size, pids.length);
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  host.assertOffline();
  check('final-readback-and-all-fixture-services-stopped');

  assert.equal(productionInstallerSourceDigest(), sourceSha256, 'Installer source changed during rehearsal.');
  status.complete = true;
  if (cleanAtStart && clean() && git('rev-parse', 'HEAD') === sourceCommit) {
    const proof = makeProductionInstallProof({ sourceSha256, sourceCommit, checks });
    const file = path.join(root, 'production-install-qualification.json');
    fs.writeFileSync(file, JSON.stringify(proof) + '\n', { flag: 'wx', flush: true });
    const reheard = readProductionInstallProof(file);
    assert.equal(reheard.sourceCommit, sourceCommit);
    assert.equal(reheard.sourceSha256, sourceSha256);
    assert.equal(reheard.qualificationSha256, hash(file));
    status.qualificationWritten = true;
  }
} finally {
  if (keyFile && fs.existsSync(keyFile)) fs.unlinkSync(keyFile);
  await fixture?.host.stop();
  fixture?.host.assertOffline();
  if (!status.complete) status.lastPhase = phase;
  fs.writeFileSync(path.join(root, 'private-install-witness.json'), JSON.stringify(status, null, 2) + '\n', { flag: 'wx', flush: true });
  console.log(JSON.stringify({ root, completedChecks: checks.length, qualificationWritten: status.qualificationWritten === true }));
}

// Host qualification for the exact production-shaped package, not its
// installer. The private Windows service runs with Opencode simulation and
// no driver/provider credentials; review transport still uses native resume.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buildSessionCrew } from './build-session-crew.mjs';
import { createCutoverFixture, fixtureFileIdentity, settleFixtureMailbox, V040_MANIFEST, withFixtureDb } from './session-crew-cutover-native-fixture.mjs';
import { fingerprintMailbox } from './session-crew-mailbox-fingerprint.mjs';
import { canonicalGrantPayload, GRANT_NAME } from '../src/messaging/supervision/grant.js';
import { draftSupervisionGrant } from '../src/messaging/supervision/authority.js';
import { canonicalProductionSupervisionPermit } from '../src/messaging/supervision/production-permit.js';

assert.equal(process.argv.length, 2, 'This qualification takes no operator or live paths.');
const root = fs.mkdtempSync(path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode', 'sc-activation-qualification-'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const shaFile = file => hash(fs.readFileSync(file));
const plain = value => JSON.parse(JSON.stringify(value));
const markerName = 'session-crew-manifest.json';
const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
function sourceWitness() {
  const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], {
    cwd: sourceRoot, encoding: 'utf8', timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  try {
    const commit = git('rev-parse', '--verify', 'HEAD');
    if (!/^[a-f0-9]{40}$/.test(commit)) return null;
    return { commit, clean: git('status', '--porcelain=v1', '--untracked-files=normal') === '' };
  } catch { return null; }
}
const checks = [], receipt = { complete: false, checks, synthetic: true, simulationMode: true, source: sourceWitness() };
const reportCheck = label => { checks.push(label); console.log('PASS', label); };
const eventually = async (reader, label, timeout = 25_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const observed = await reader();
    if (observed) return observed;
    await delay(100);
  }
  throw new Error(`Private supervisor fixture timed out: ${label}`);
};

let f, phase = 'seed';
try {
  f = await createCutoverFixture(root);
  const { host, manager, workers } = f;
  const db = host.mailbox, mailDirectory = path.dirname(db);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519'); // memory-only fixture key
  const outsider = generateKeyPairSync('ed25519').privateKey;
  const candidate = buildSessionCrew(path.join(root, 'production-host-package'), { supervisionRelease: true });
  assert.equal(candidate.manifest.version, '0.5.0');
  assert.equal(candidate.manifest.profile, 'supervision-release');
  assert.equal(candidate.manifest.mailboxSchemaVersion, 2);
  const packageSha256 = shaFile(path.join(candidate.directory, markerName));
  const grantFile = path.join(mailDirectory, GRANT_NAME), permitFile = path.join(mailDirectory, 'supervision-release.json');
  const read = func => withFixtureDb(db, func);
  const containsTables = () => read(d => d.prepare("SELECT count(*) n FROM main.sqlite_schema WHERE name IN ('crew_supervision_claims','crew_supervision_notices')").get().n);
  const runStatus = () => read(d => d.prepare('SELECT id,status FROM crew_runs').get());
  const phaseRows = phase => read(d => d.prepare('SELECT worker,slot,attempt_id,proof_report_id FROM crew_run_steps WHERE phase=? ORDER BY slot').all(phase));
  const ledger = () => read(d => d.prepare('SELECT id,to_session,attempts,status,kind FROM mail ORDER BY id').all());
  const nativeRows = () => withFixtureDb(host.database, d => d.prepare(`SELECT id,session_id,'inbox' AS place FROM session_inbox
    WHERE id GLOB 'msg_session_link_*'
    UNION ALL SELECT id,session_id,'message' AS place FROM session_message WHERE type='synthetic' AND id GLOB 'msg_session_link_*'
    ORDER BY id`).all());
  const exactAdmissions = count => {
    const expected = new Map(ledger().map(m => {
      if (m.status !== 'delivered' || m.attempts !== 1) return [null, null];
      return ['msg_session_link_' + hash(m.id), m.to_session];
    }));
    if (expected.has(null)) return false;
    const rows = nativeRows();
    return expected.size === count && rows.length === count && new Set(rows.map(r => r.id)).size === count &&
      rows.every(r => expected.get(r.id) === r.session_id);
  };
  const nativeReport = async (pkg, phase, body) => {
    const roster = phaseRows(phase); assert.equal(roster.length, 3);
    return f.tools(pkg, async ({ invoke }) => {
      for (const r of roster) {
        assert(r.attempt_id);
        await invoke('report', { attempt_id: r.attempt_id, state: 'picked_up' }, r.worker);
        await invoke('report', { attempt_id: r.attempt_id, state: 'submitted', text: `${body} ${r.slot}.` }, r.worker);
      }
    });
  };
  const writeGrant = (payload, key = privateKey) => {
    assert(!fs.existsSync(grantFile));
    const canonical = canonicalGrantPayload(payload);
    const envelope = Buffer.from(JSON.stringify({ payload: JSON.parse(canonical), signature: sign(null, canonical, key).toString('base64url') }));
    fs.writeFileSync(grantFile, envelope, { flag: 'wx', flush: true });
    return envelope;
  };
  let inspectedGrant = 0;
  const retireGrant = () => fs.renameSync(grantFile, path.join(root, `inspected-grant-${++inspectedGrant}.json`));
  const noAutomaticWrite = async (label, before, expectedPhase) => {
    const end = Date.now() + 5500;
    do {
      assert.equal(runStatus().status, expectedPhase, label);
      assert.deepEqual(read(fingerprintMailbox), before, label);
      await delay(125);
    } while (Date.now() < end);
  };
  const readProjectScope = async () => await host.sessionInfo(manager);
  // Transitional rollout is deliberately manual in this isolated fixture.
  // The production switcher's approval and rollback are not qualified here.
  await f.start();
  await f.tools(host.release, async ({ db: d, invoke, runMode }) => {
    runMode.set('active');
    const into = d.prepare("INSERT INTO workers (session_id,name,manager,hired_at,status) VALUES (?,?,?,?,'active')");
    workers.forEach((worker, i) => into.run(worker, `synthetic-author-${i + 1}`, manager, Date.now()));
    await invoke('run_start', { brief: 'Compare three fictional bookstore names for readability.', idempotency_key: 'native-production-supervisor',
      workers: workers.map((worker, i) => ({ worker, output: `Fictional option ${i + 1}` })) });
    await invoke('run', { run_id: runStatus().id, action: 'advance' });
  });
  await nativeReport(host.release, 'author', 'Synthetic bookstore option');
  assert(exactAdmissions(6));
  const originalAuthors = phaseRows('author').map(r => [r.worker, r.slot, r.attempt_id]);
  const runID = runStatus().id;
  await host.stop();
  const beforeInstall = settleFixtureMailbox(host);
  assert(!fs.existsSync(permitFile) && !fs.existsSync(grantFile));
  const retained = path.join(root, 'baseline-code-outside-plugin-discovery');
  fs.renameSync(host.plugin, retained);
  assert.equal(shaFile(path.join(retained, markerName)), V040_MANIFEST);
  fs.cpSync(candidate.directory, host.plugin, { recursive: true, force: false, errorOnExist: true });

  phase = 'missing-startup-permit';
  const missingPID = await host.start('installed'); f.pids.push(missingPID);
  await host.pluginState('failed');
  await host.stop();
  assert.deepEqual(settleFixtureMailbox(host), beforeInstall);
  assert.equal(shaFile(f.permitFile), f.permitHash);
  reportCheck('exact production build refuses a missing startup permit without opening the mailbox for changes');

  const permit = canonicalProductionSupervisionPermit({ version: 2, planId: randomUUID(), baselineManifestSha256: V040_MANIFEST,
    packageSha256, mailboxIdentity: f.identity, activationPermitSha256: f.permitHash,
    operatorPublicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') });
  fs.writeFileSync(permitFile, permit, { flag: 'wx', flush: true });
  phase = 'no-grant';
  await f.start('installed', candidate.manifest);
  assert.deepEqual(read(fingerprintMailbox), beforeInstall);
  assert.equal(containsTables(), 0);
  await noAutomaticWrite('no grant on active startup', beforeInstall, 'authoring');
  assert(exactAdmissions(6));
  reportCheck('active service without a signed grant kept the ready author work and created no supervision tables');

  const details = await readProjectScope();
  const createDraft = async () => f.tools(host.plugin, async ({ db: d, runMode, assignmentAdapter }) => {
    // `tools` projects its private adapter into the owned fixture only.
    const draft = draftSupervisionGrant({ db: d, assignmentAdapter, runMode, release: { packageSha256, mailboxIdentity: f.identity },
      nativeManager: details, runID, now: Date.now() - 50, durationMs: 360_000 });
    assert.deepEqual(draft.slots.map(s => [s.worker,s.slot,s.attemptID]), originalAuthors);
    return JSON.parse(draft.bytes);
  });
  const originalPayload = await createDraft();
  phase = 'invalid-grants';
  writeGrant(originalPayload, outsider);
  await noAutomaticWrite('another signer', beforeInstall, 'authoring'); retireGrant();
  writeGrant({ ...originalPayload, projectID: 'wrong-fixture-project' });
  await noAutomaticWrite('wrong native project', beforeInstall, 'authoring'); retireGrant();
  await f.tools(host.plugin, ({ runMode }) => { runMode.set('paused'); runMode.set('active'); });
  const priorEpoch = read(fingerprintMailbox);
  writeGrant(originalPayload);
  await noAutomaticWrite('forbidden stale grant after pause/resume', priorEpoch, 'authoring'); retireGrant();
  assert.equal(containsTables(), 0); assert(exactAdmissions(6));
  reportCheck('wrong signer, wrong project and old epoch could not trigger new review work');

  const current = await createDraft();
  phase = 'signed-review-dispatch';
  const grantBytes = writeGrant(current);
  await eventually(() => exactAdmissions(9) && phaseRows('review').length === 3 &&
    phaseRows('review').every(r => r.attempt_id) && runStatus().status === 'reviewing' &&
    read(d => d.prepare("SELECT status FROM crew_supervision_claims WHERE run_id=? AND action='dispatch_reviews'").get(runID)?.status) === 'returned',
    'three reviews and a durable supervisor receipt from the exact signed operator grant');
  const reviews = phaseRows('review');
  const epoch = read(d => d.prepare('SELECT epoch FROM crew_run_mode').get().epoch);
  phase = 'active-restart';
  await host.stop();
  const beforeRestart = settleFixtureMailbox(host);
  await f.start('installed', candidate.manifest);
  assert.equal(read(d => d.prepare('SELECT epoch FROM crew_run_mode').get().epoch), epoch);
  assert.deepEqual(phaseRows('review'), reviews);
  assert(exactAdmissions(9));
  assert.deepEqual(read(fingerprintMailbox), beforeRestart);
  reportCheck('enrolled run dispatched only its three reviews and restarted active with original attempts and no replay');

  retireGrant();
  phase = 'withdrawal-and-reconciliation';
  await nativeReport(host.plugin, 'review', 'Synthetic cross-review of the named option');
  const beforeReconcile = read(fingerprintMailbox);
  await noAutomaticWrite('removed grant', beforeReconcile, 'reviewing');
  assert(exactAdmissions(12));
  fs.writeFileSync(grantFile, grantBytes, { flag: 'wx', flush: true });
  await eventually(async () => {
    const board = await host.panel('crewRunPage', manager);
    return board.runs?.[0]?.runID === runID && board.runs[0].status === 'ready_for_decision' &&
      board.notes?.filter(note => /No approval was recorded\./.test(note)).length === 1;
  }, 'passive ready notice on the exact run');
  const unrelatedBoard = await host.panel('crewRunPage', workers[0]);
  assert.equal(unrelatedBoard.status, 'ok');
  assert.deepEqual(unrelatedBoard.runs, []);
  assert(!unrelatedBoard.notes?.some(note => /Supervisor history/.test(note)));
  assert(exactAdmissions(12));
  assert.equal(read(d => d.prepare('SELECT count(*) n FROM assignment_reviews').get().n), 0);
  assert.deepEqual(phaseRows('author').map(r => [r.worker,r.slot,r.attempt_id]), originalAuthors);
  reportCheck('removed grant stopped reconciliation; valid same-epoch grant completed a passive decision notice without approval');

  phase = 'final-readback';
  await f.tools(host.plugin, ({ runMode }) => { runMode.set('paused'); });
  await host.stop(); host.assertOffline();
  assert.equal(read(d => d.prepare('SELECT mode FROM crew_run_mode').get().mode), 'paused');
  assert.deepEqual(fixtureFileIdentity(db), f.identity);
  assert.equal(shaFile(f.permitFile), f.permitHash);
  assert.equal(shaFile(permitFile), hash(permit));
  assert.equal(shaFile(path.join(host.plugin, markerName)), packageSha256);
  for (const entry of candidate.manifest.files) assert.equal(shaFile(path.join(host.plugin, entry.path)), entry.sha256);
  assert(new Set(f.pids).size === f.pids.length);
  for (const pid of f.pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  reportCheck('exact installed fixture bytes, original mailbox identity, paused mode, twelve single admissions and process exit verified');

  // Compatibility check only: exchange code manually in this private fixture.
  // The production installer, approvals and interrupted rollback are not
  // exercised here. Keep the current DB, both code trees and permit evidence.
  phase = 'baseline-reads-latest-mailbox';
  const latest = settleFixtureMailbox(host);
  const candidateArchive = path.join(root, 'qualified-production-code');
  fs.renameSync(host.plugin, candidateArchive);
  fs.renameSync(permitFile, path.join(root, 'fixture-production-permit.json'));
  retireGrant();
  fs.renameSync(retained, host.plugin);
  assert.equal(shaFile(path.join(host.plugin, markerName)), V040_MANIFEST);
  for (const entry of f.manifest.files) assert.equal(shaFile(path.join(host.plugin, entry.path)), entry.sha256);
  await f.start();
  const oldBoard = await host.panel('crewRunPage', manager);
  assert.equal(oldBoard.runs?.[0]?.runID, runID);
  assert.equal(oldBoard.runs[0].status, 'ready_for_decision');
  assert(!oldBoard.notes?.some(note => /Supervisor history/.test(note)));
  assert(exactAdmissions(12));
  await host.stop(); host.assertOffline();
  assert.deepEqual(settleFixtureMailbox(host), latest);
  assert.deepEqual(fixtureFileIdentity(db), f.identity);
  assert.equal(shaFile(f.permitFile), f.permitHash);
  assert(new Set(f.pids).size === f.pids.length);
  for (const pid of f.pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  reportCheck('exact 0.4 code on the latest production mailbox retained every record and did not replay work');
  if (receipt.source?.clean) assert.deepEqual(sourceWitness(), receipt.source, 'Qualified source drifted during the fixture run.');
  Object.assign(receipt, { complete: true, packageSha256, pids: f.pids, runID, hostSha256: host.hostSha256, admissions: 12,
    latestMailboxSha256: latest.sha256, originalPermitSha256: f.permitHash, baselineReadabilityVerified: true, candidateArchive });
} finally {
  await f?.host.stop(); f?.host.assertOffline();
  if (!receipt.complete) {
    receipt.lastPhase = phase;
    receipt.pids = f?.pids ?? [];
    try {
      receipt.readback = withFixtureDb(f.host.mailbox, db => ({
        runStates: db.prepare('SELECT status,count(*) n FROM crew_runs GROUP BY status ORDER BY status').all(),
        steps: db.prepare('SELECT phase,state,count(*) n FROM crew_run_steps GROUP BY phase,state ORDER BY phase,state').all(),
        mail: db.prepare('SELECT kind,status,attempts,count(*) n FROM mail GROUP BY kind,status,attempts ORDER BY kind,status,attempts').all(),
        supervisorTables: db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name IN ('crew_supervision_claims','crew_supervision_notices') ORDER BY name").all().map(row => row.name),
      }));
    } catch { /* Preserve the primary failure if the fixture cannot be read. */ }
  }
  fs.writeFileSync(path.join(root, 'production-supervisor-qualification.json'), JSON.stringify(plain(receipt), null, 2) + '\n', { flag: 'wx', flush: true });
  console.log(JSON.stringify({ root, checks: checks.length, complete: receipt.complete }));
}

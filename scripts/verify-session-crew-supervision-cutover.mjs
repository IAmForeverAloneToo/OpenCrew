// Private code cutover followed by rollback to exact 0.4 on the current
// schema-2 database. No CLI install target, network provider or Desktop window.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildSessionCrew } from './build-session-crew.mjs';
import { createSupervisionCutover } from './session-crew-supervision-cutover.mjs';
import { createCutoverFixture, fixtureFileIdentity, settleFixtureMailbox, V040_MANIFEST, withFixtureDb } from './session-crew-cutover-native-fixture.mjs';
import { fingerprintMailbox } from './session-crew-mailbox-fingerprint.mjs';
import { readSupervisionCutoverPermit } from '../src/messaging/supervision-release-guard.js';

assert.equal(process.argv.length, 2, 'This fixture takes no live paths or package arguments.');
const base = path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode');
const root = fs.mkdtempSync(path.join(base, 'sc-activation-qualification-'));
const hash = value => createHash('sha256').update(value).digest('hex');
const fileHash = file => hash(fs.readFileSync(file));
const marker = 'session-crew-manifest.json';
function verifyPackage(dir, manifest, digest) {
  assert.equal(fileHash(path.join(dir, marker)), digest);
  for (const entry of manifest.files) {
    assert(/^(?:[\w.-]+\/)*[\w.-]+$/.test(entry.path) && !entry.path.split('/').includes('..'));
    const file = path.join(dir, entry.path), stat = fs.lstatSync(file);
    assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1);
    assert.equal(stat.size, entry.bytes);
    assert.equal(fileHash(file), entry.sha256);
  }
}
const proof = { baseline: V040_MANIFEST, synthetic: true, complete: false, checks: [] };
const check = label => { proof.checks.push(label); console.log('PASS', label); };
let f;
try {
  f = await createCutoverFixture(root);
  const { host, manager, workers, identity, permitFile, permitHash } = f;
  const secondary = path.join(path.dirname(host.mailbox), 'supervision-release.json');
  assert(!fs.existsSync(secondary));
  const candidate = buildSessionCrew(path.join(root, 'candidate-package'), { supervisionCutover: true });
  const expectedManifestSha256 = fileHash(path.join(candidate.directory, marker));
  assert.equal(candidate.manifest.profile, 'supervision-cutover-qualification');
  assert.equal(candidate.manifest.mailboxSchemaVersion, 2);
  assert.notEqual(expectedManifestSha256, V040_MANIFEST);
  await f.start();
  const runID = await f.tools(host.release, async ({ db, invoke, runMode }) => {
    const insertWorker = db.prepare("INSERT INTO workers(session_id,name,manager,hired_at,status) VALUES(?,?,?,?,'active')");
    workers.forEach((w, i) => insertWorker.run(w, `author-${i + 1}`, manager, Date.now()));
    runMode.set('active');
    await invoke('run_start', { brief: 'Synthetic layout check.', idempotency_key: 'cutover-current-records',
      workers: workers.map((worker, i) => ({ worker, output: `Option ${i + 1}` })) });
    const id = db.prepare('SELECT id FROM crew_runs WHERE manager_session=?').get(manager).id;
    await invoke('run', { run_id: id, action: 'advance' });
    runMode.set('paused');
    return id;
  });
  const beforeAdmission = f.inbox(); assert.equal(beforeAdmission.length, 3);
  await host.stop();
  const before = settleFixtureMailbox(host);
  let observedRefusals = 0;
  const cutover = createSupervisionCutover({ home: host.home, packageDirectory: candidate.directory, expectedManifestSha256,
    assertOffline() { try { host.assertOffline(); return true; } catch (error) { observedRefusals++; throw error; } } });
  const plan = await cutover.preflight(); assert.match(plan.approval, /^[a-f0-9]{64}$/);
  await f.start();
  await assert.rejects(async () => cutover.apply({ approval: plan.approval }), /running|offline|stopped|reconciled/i);
  assert(observedRefusals > 0, 'The running-host guard was not observed.');
  verifyPackage(host.plugin, f.manifest, V040_MANIFEST);
  assert(!fs.existsSync(secondary));
  assert.deepEqual(fixtureFileIdentity(host.mailbox), identity);
  assert.equal(fileHash(permitFile), permitHash);
  assert.deepEqual(f.inbox(), beforeAdmission);
  await host.stop();
  assert.deepEqual(settleFixtureMailbox(host), before);
  assert.equal((await cutover.preflight()).approval, plan.approval);
  check('a running private host refused the code switch and kept its original package, mailbox and marker state');
  const applied = await cutover.apply({ approval: plan.approval });
  assert.deepEqual(fixtureFileIdentity(host.mailbox), identity);
  assert.equal(fileHash(permitFile), permitHash);
  verifyPackage(host.plugin, candidate.manifest, expectedManifestSha256);
  const permit = readSupervisionCutoverPermit({ directory: path.dirname(host.mailbox), packageSha256: expectedManifestSha256 });
  assert.equal(permit.planId, applied.planId);
  assert.deepEqual(permit.mailboxIdentity, identity);
  assert.equal(permit.baselineManifestSha256, V040_MANIFEST);
  const candidateMarkerSha256 = fileHash(secondary);
  assert.deepEqual(withFixtureDb(host.mailbox, fingerprintMailbox), before);
  check('cutover installed exact candidate bytes without altering the mailbox or original permit');

  // Explicit negative control on the same installed candidate bytes. Withdraw
  // only the fixture's secondary marker, not the original 0.4 permit, then
  // restore that exact file outside the service lifetime.
  const heldMarker = path.join(root, 'held-secondary-permit.json');
  assert(!fs.existsSync(heldMarker));
  fs.renameSync(secondary, heldMarker);
  try {
    const pid = await host.start('installed');
    assert(!f.pids.includes(pid)); f.pids.push(pid);
    await host.pluginState('failed');
    assert.deepEqual(f.inbox(), beforeAdmission);
    assert.deepEqual(withFixtureDb(host.mailbox, fingerprintMailbox), before);
  } finally {
    await host.stop(); host.assertOffline();
    assert(!fs.existsSync(secondary));
    fs.renameSync(heldMarker, secondary);
  }
  check('the exact installed candidate refused startup without its own secondary marker');

  await f.start('installed', candidate.manifest);
  assert.deepEqual(f.inbox(), beforeAdmission);
  assert.deepEqual(withFixtureDb(host.mailbox, fingerprintMailbox), before);
  assert.equal((await host.panel('crewRunPage', manager)).runs[0].runID, runID);
  // Use the installed candidate's exact current adapter logic, not a fake
  // row inserted into the DB to simulate post-upgrade work.
  const reportID = await f.tools(host.plugin, async ({ db, invoke, runMode }) => {
    assert.equal(runMode.read().mode, 'paused');
    const slot = db.prepare("SELECT attempt_id,worker FROM crew_run_steps WHERE run_id=? AND phase='author' AND slot=1").get(runID);
    await invoke('report', { attempt_id: slot.attempt_id, state: 'picked_up' }, slot.worker);
    await invoke('report', { attempt_id: slot.attempt_id, state: 'submitted', text: 'Synthetic report created under the candidate.' }, slot.worker);
    await invoke('assign', { worker: workers[1], text: 'Synthetic generic assignment admitted after upgrade.', idempotency_key: 'cutover-generic-post' });
    return db.prepare("SELECT id FROM assignment_reports WHERE attempt_id=? AND state='submitted' AND applied=1").get(slot.attempt_id).id;
  });
  const withWork = f.inbox(); assert.equal(withWork.length, 5);
  await host.stop(); const latest = settleFixtureMailbox(host);
  assert.notEqual(latest.sha256, before.sha256);
  check('candidate boot preserved queued work; its adapter created a new report and assignment with native admissions');

  const recovery = await cutover.recover({ approval: plan.approval });
  verifyPackage(host.plugin, f.manifest, V040_MANIFEST);
  assert.equal(fileHash(permitFile), permitHash);
  assert(!fs.existsSync(secondary), 'Rolled back candidate must no longer have startup authority.');
  assert.deepEqual(fs.readdirSync(path.dirname(host.plugin)), [path.basename(host.plugin)]);
  const history = path.join(path.dirname(path.dirname(host.plugin)), '.session-crew-supervision');
  const retiredCandidate = path.join(history, `rejected-${applied.planId}`);
  const archivedMarker = path.join(history, `retracted-marker-${applied.planId}.json`);
  assert.equal(recovery.rejected, retiredCandidate);
  verifyPackage(retiredCandidate, candidate.manifest, expectedManifestSha256);
  assert.equal(fileHash(archivedMarker), candidateMarkerSha256);
  assert.deepEqual(fixtureFileIdentity(host.mailbox), identity);
  assert.deepEqual(withFixtureDb(host.mailbox, fingerprintMailbox), latest);
  check('rollback returned to exact 0.4 code, not an older mailbox snapshot');

  await f.start();
  assert.deepEqual(f.inbox(), withWork);
  assert.equal((await host.panel('crewRunPage', manager)).runs[0].runID, runID);
  const ledger = withFixtureDb(host.mailbox, db => {
    assert.equal(db.prepare('SELECT mode FROM crew_run_mode').get().mode, 'paused');
    assert(db.prepare("SELECT 1 FROM assignment_reports WHERE id=? AND state='submitted' AND applied=1").get(reportID));
    return db.prepare('SELECT id,to_session,status,attempts FROM mail ORDER BY id').all();
  });
  assert.equal(ledger.length, 5);
  const expected = new Map(ledger.map(m => { assert(m.status === 'delivered' && m.attempts === 1); return ['msg_session_link_' + hash(m.id), m.to_session]; }));
  assert(f.inbox().every(m => expected.get(m.id) === m.session_id));
  assert.equal(withFixtureDb(host.database, db => db.prepare("SELECT count(*) n FROM session_message WHERE type='assistant'").get().n), 0);
  assert.deepEqual(withFixtureDb(host.mailbox, fingerprintMailbox), latest);
  await host.stop(); host.assertOffline();
  check('exact 0.4 host recovered the run and new work without duplicate admission');
  for (const pid of f.pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  Object.assign(proof, { complete: true, candidate: expectedManifestSha256, hostSha256: host.hostSha256, pids: f.pids, runID, admissions: ledger.length,
    sourceTreeSha256: f.sourceTreeSha256, mailboxIdentity: identity, currentMailboxSha256: latest.sha256,
    originalPermitSha256: permitHash, candidateMarkerSha256, archivedMarker, retiredCandidate, planId: applied.planId });
} finally {
  await f?.host.stop(); f?.host.assertOffline();
  fs.writeFileSync(path.join(root, 'supervision-cutover-qualification.json'), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx', flush: true });
  console.log(JSON.stringify({ root, complete: proof.complete, checks: proof.checks.length }));
}

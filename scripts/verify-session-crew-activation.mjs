// The only native activation proof producer. It builds exact bytes, creates
// its own home, uses the real private service, and never runs the live CLI.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildV031ReleaseFixture } from '../test/messaging/fixtures/crew-v031-package.mjs';
import { buildSessionCrew } from './build-session-crew.mjs';
import { createActivationInstaller } from './session-crew-activation-engine.mjs';
import { createActivationNativeHarness } from './session-crew-activation-native.mjs';
import { ACTIVATION_CHECKS, ACTIVATION_HOST_VERSION, ACTIVATION_PROOF_KIND, activationSourceDigest } from './session-crew-activation-proof.mjs';
import { assertMailboxPreserved, fingerprintMailbox } from './session-crew-mailbox-fingerprint.mjs';

assert(process.platform === 'win32' && process.argv.length === 2, 'Run with no arguments on the qualification Windows host.');
const base = path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode');
const checkout = fileURLToPath(new URL('../', import.meta.url));
const sourceSha256 = activationSourceDigest();
// Run fault tests first and give their subprocess its own temp namespace.
// It cannot collide with another qualification run's native receipts.
const unitsRoot = fs.mkdtempSync(path.join(base, 'sc-activation-offline-suite-'));
const local = path.join(unitsRoot, 'Local'), temp = path.join(local, 'Temp');
fs.mkdirSync(path.join(temp, 'opencode'), { recursive: true });
const offline = execFileSync(process.execPath, ['--test', '--test-reporter=spec', 'test/messaging/crew-activation-install.test.js'],
  { cwd: checkout, encoding: 'utf8', windowsHide: true, timeout: 160_000,
    env: { ...process.env, LOCALAPPDATA: local, TEMP: temp, TMP: temp, FORCE_COLOR: '0' } });
const count = /(?:^|\n)ℹ tests (\d+)\r?(?:\n|$)/.exec(offline);
assert(count && Number(count[1]) >= 5, 'The installer test lane was missing or too small.');
assert.match(offline, /(?:^|\n)ℹ fail 0\r?(?:\n|$)/);
assert.match(offline, /(?:^|\n)ℹ skipped 0\r?(?:\n|$)/);
assert.equal(activationSourceDigest(), sourceSha256);
const root = fs.mkdtempSync(path.join(base, 'sc-activation-qualification-'));
const host = createActivationNativeHarness(root);
const release = buildSessionCrew(host.release, { activation: true });
const sha = data => createHash('sha256').update(data).digest('hex');
const manifestSha256 = sha(fs.readFileSync(path.join(host.release, 'session-crew-manifest.json')));
const proof = { kind: ACTIVATION_PROOF_KIND, version: 1, hostVersion: ACTIVATION_HOST_VERSION, synthetic: true,
  manifestSha256, sourceSha256, hostSha256: host.hostSha256, complete: false, checks: [], services: [] };
const proofFile = path.join(root, 'activation-qualification.json');
const progressFile = path.join(root, 'activation-checks.jsonl');
const check = id => {
  assert.equal(id, ACTIVATION_CHECKS[proof.checks.length]);
  proof.checks.push(id);
  fs.appendFileSync(progressFile, JSON.stringify({ id }) + '\n', { flush: true });
  console.log('PASS', id);
};
const gui = manifest => manifest.files.find(e => e.path === 'gui-experimental.cjs').sha256;
const identity = file => { const st = fs.lstatSync(file, { bigint: true }); return [String(st.dev), String(st.ino)]; };

function useDb(file, fn, writable = false) {
  assert(fs.lstatSync(file).isFile() && fs.lstatSync(file).nlink === 1);
  const db = new DatabaseSync(file, { readOnly: !writable });
  try { db.exec('PRAGMA busy_timeout=5000'); return fn(db); }
  finally { db.close(); }
}
const inbox = () => useDb(host.database, db => db.prepare('SELECT id, session_id, type, delivery, enqueued_seq, time_created, payload FROM session_inbox ORDER BY id').all());
const calls = new Map();
const syntheticIds = new Set();

// Native service already exposes real fixture sessions. Exercise the exact
// package tool logic without a model; only queue delivery with resume:false.
async function packageTools(packageDir, action, withRuns = false) {
  // The installed path starts with v1 and is renamed to v2 later. Import
  // v2 from the verified byte-identical candidate, not the v1 ESM cache key.
  assert(packageDir === (withRuns ? host.release : host.plugin));
  const module = name => import(pathToFileURL(path.join(packageDir, 'dist', name)).href);
  const { createAssignmentTools } = await module('assignments.js');
  const { makeSyntheticDelivery } = await module('delivery.js');
  const db = new DatabaseSync(host.mailbox);
  db.exec('PRAGMA busy_timeout=5000');
  try {
    const runMode = withRuns ? (await module('run-mode.js')).makeRunMode(db) : undefined;
    const assign = createAssignmentTools({ db, runMode,
      getSessionInfo: id => host.sessionInfo(id),
      insertMail(row) {
        db.prepare(`INSERT INTO mail(id,created_at,from_session,from_agent,from_title,from_dir,to_session,to_title,text,reply_to,kind,status)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending')`).run(row.id, row.created_at, row.from_session, row.from_agent, row.from_title, row.from_dir,
          row.to_session, row.to_title, row.text, row.reply_to ?? null, row.kind);
      },
      async admitMail(row) {
        const claimed = db.prepare("UPDATE mail SET status='delivering', attempts=attempts+1, lease_until=? WHERE id=? AND status='pending'")
          .run(Date.now() + 120000, row.id);
        assert.equal(claimed.changes, 1, 'The fixture adapter must own this admission.');
        const wire = makeSyntheticDelivery(row, row.text);
        calls.set(wire.id, (calls.get(wire.id) ?? 0) + 1);
        await host.deliver(wire);
        db.prepare("UPDATE mail SET status='delivered',delivered_at=?,lease_until=0 WHERE id=? AND status='delivering'").run(Date.now(), row.id);
        return { ok: true, status: 'admitted' };
      },
    });
    const tools = [...assign.tools];
    if (withRuns) tools.push(...(await module('crew-runs.js')).makeCrewRuns({ db, runMode, assignmentAdapter: assign.runAdapter }).tools);
    const invoke = (name, input, sessionID) => {
      assert(syntheticIds.has(sessionID));
      const tool = tools.find(t => t.name === `session_link_${name}`);
      assert(tool, name);
      return tool.execute(input, { sessionID, agent: 'general', messageID: 'msg_activation_fixture', id: `call_${randomUUID()}` });
    };
    return await action(invoke, db, runMode);
  } finally { db.close(); }
}

async function start(target, state, manifest) {
  const pid = await host.start(target);
  assert(!proof.services.includes(pid));
  proof.services.push(pid);
  await host.pluginState(state, state === 'active' ? gui(manifest) : undefined);
  return pid;
}
async function stop(pid) {
  assert.equal(await host.stop(), pid);
  host.assertOffline();
}

function settleForColdBoot() {
  host.assertOffline();
  const settled = useDb(host.mailbox, db => {
    const before = fingerprintMailbox(db);
    assert.equal(db.prepare('PRAGMA main.wal_checkpoint(TRUNCATE)').get().busy, 0);
    const after = fingerprintMailbox(db);
    assert.deepEqual(after, before);
    return after;
  }, true);
  for (const suffix of ['-wal', '-shm', '-journal']) assert(!fs.existsSync(host.mailbox + suffix));
  return settled;
}

try {
  check('interrupted-install-recovery-tests');
  proof.services.push(await host.qualifyHome());
  const legacy = await buildV031ReleaseFixture(root, host.plugin);
  for (const archive of ['dist/index.js.bak-pre-audit-20261118', 'dist/index.js.bak-pre-round2-20261118']) {
    fs.writeFileSync(path.join(host.plugin, archive), `Synthetic historical archive: ${archive}\n`, { flag: 'wx' });
  }
  const oldPid = await start('legacy', 'active', legacy.manifest);
  const roster = [];
  for (const role of ['manager', 'author one', 'author two', 'author three']) {
    const session = await host.createSession(`Activation fixture ${role}`);
    syntheticIds.add(session.id);
    roster.push(session.id);
  }
  const [manager, ...workers] = roster;
  await packageTools(host.plugin, async (invoke, db) => {
    const insert = db.prepare("INSERT INTO workers(session_id,name,manager,hired_at,status) VALUES(?,?,?,?,'active')");
    workers.forEach((worker, i) => insert.run(worker, `fixture-author-${i + 1}`, manager, Date.now()));
    await invoke('assign', { worker: workers[0], idempotency_key: 'before-upgrade', text: 'Synthetic work before upgrading.' }, manager);
  });
  const oldInbox = inbox();
  assert.equal(oldInbox.length, 1);
  assert.equal(useDb(host.mailbox, db => db.prepare('PRAGMA main.user_version').get().user_version), 1);
  check('exact-legacy-package-on-private-host');
  await stop(oldPid);

  const installer = createActivationInstaller({ home: host.home, packageDirectory: host.release,
    expectedManifestSha256: manifestSha256, assertOffline: host.assertOffline });
  const before = useDb(host.mailbox, fingerprintMailbox);
  const priorIdentity = identity(host.mailbox);
  const originalPlan = await installer.preflight();
  assert.match(originalPlan.approval, /^[a-f0-9]{64}$/);

  // OpenCode scans the whole plugins/ directory before explicit config. A
  // refusal test beside the legacy install could observe its active plugin
  // with the same ID instead of the activation build under test.
  const refusedRoot = fs.mkdtempSync(path.join(base, 'sc-activation-qualification-'));
  const refusedHost = createActivationNativeHarness(refusedRoot);
  buildSessionCrew(refusedHost.release, { activation: true });
  assert.equal(sha(fs.readFileSync(path.join(refusedHost.release, 'session-crew-manifest.json'))), manifestSha256);
  try {
    proof.services.push(await refusedHost.qualifyHome());
    fs.mkdirSync(path.dirname(refusedHost.mailbox));
    const source = new DatabaseSync(host.mailbox, { readOnly: true });
    try { await backup(source, refusedHost.mailbox); } finally { source.close(); }
    const refusalPid = await refusedHost.start('unpermitted-package');
    proof.services.push(refusalPid);
    await refusedHost.pluginState('failed');
    assert.deepEqual(useDb(refusedHost.mailbox, fingerprintMailbox), before);
    assert.equal(await refusedHost.stop(), refusalPid);
    refusedHost.assertOffline();
  } finally { await refusedHost.stop(); }
  check('activation-runtime-refuses-unprepared-mailbox');

  const busyPid = await start('legacy', 'active', legacy.manifest);
  await assert.rejects(async () => installer.apply({ approval: originalPlan.approval }), /still running|offline|reconciled/i);
  assert(!fs.existsSync(path.join(path.dirname(host.mailbox), 'activation.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(host.plugin, 'package.json'), 'utf8')).version, '0.3.1');
  check('active-host-refuses-install');
  await stop(busyPid);

  assert.equal((await installer.preflight()).approval, originalPlan.approval);
  const applied = await installer.apply({ approval: originalPlan.approval });
  const archives = originalPlan.baseline.plugin.archiveExtras;
  assert.equal(archives.length, 2);
  for (const entry of archives) {
    assert.equal(sha(fs.readFileSync(path.join(applied.retained, entry.path))), entry.sha256);
    assert(!fs.existsSync(path.join(host.plugin, entry.path)));
  }
  const prepared = useDb(host.mailbox, fingerprintMailbox);
  const storedPermit = JSON.parse(fs.readFileSync(path.join(path.dirname(host.mailbox), 'activation.json'), 'utf8'));
  assert.equal(storedPermit.packageSha256, manifestSha256);
  assert.equal(prepared.version, 2);
  assert.deepEqual(identity(host.mailbox), priorIdentity);
  assertMailboxPreserved(before, prepared);
  assert.equal(sha(fs.readFileSync(path.join(host.plugin, 'session-crew-manifest.json'))), manifestSha256);
  assert.deepEqual(inbox(), oldInbox);
  check('verified-backup-and-exact-offline-install');

  assert.deepEqual(settleForColdBoot(), prepared);
  const upgradedPid = await start('installed', 'active', release.manifest);
  assert.deepEqual(useDb(host.mailbox, fingerprintMailbox), prepared);
  assert.equal((await host.panel('crewWorkPage', manager)).status, 'ok');
  assert.equal(useDb(host.mailbox, db => db.prepare('SELECT mode FROM crew_run_mode').get().mode), 'paused');
  check('exact-activation-package-starts-paused');

  const runID = await packageTools(host.release, async (invoke, db, runMode) => {
    runMode.set('active'); // Explicit test-only opt-in, never an installer side effect.
    await invoke('run_start', { idempotency_key: 'after-upgrade', brief: 'Synthetic cross-review exercise.',
      workers: workers.map((worker, i) => ({ worker, output: `output-${i}.txt` })) }, manager);
    const run = db.prepare('SELECT id FROM crew_runs WHERE manager_session=?').get(manager);
    assert(run?.id);
    await invoke('run', { run_id: run.id, action: 'advance' }, manager);
    const attempts = db.prepare("SELECT id,worker_session FROM assignment_attempts WHERE idempotency_source='run' ORDER BY rowid").all();
    assert.equal(attempts.length, 3);
    await invoke('report', { attempt_id: attempts[0].id, state: 'picked_up' }, attempts[0].worker_session);
    await invoke('report', { attempt_id: attempts[0].id, state: 'submitted', text: 'Synthetic post-upgrade submission.' }, attempts[0].worker_session);
    return run.id;
  }, true);
  const latestInbox = inbox();
  const admitted = useDb(host.mailbox, db => {
    assert.equal(db.prepare("SELECT COUNT(*) n FROM assignment_reports WHERE state='submitted' AND applied=1").get().n, 1);
    return db.prepare("SELECT o.mail_id,o.recipient_session,m.attempts FROM assignment_outbox o JOIN mail m ON m.id=o.mail_id WHERE o.status='admitted' AND m.status='delivered'").all();
  });
  const expected = admitted.map(r => ['msg_session_link_' + sha(r.mail_id), r.recipient_session]).sort((a, b) => a[0].localeCompare(b[0]));
  assert.equal(admitted.length, 5);
  assert.deepEqual(latestInbox.map(r => [r.id, r.session_id]), expected);
  assert.equal(calls.size, expected.length);
  assert(expected.every(([id]) => calls.get(id) === 1) && admitted.every(row => row.attempts === 1));
  check('new-work-and-native-admission');
  await stop(upgradedPid);

  const latest = useDb(host.mailbox, fingerprintMailbox);
  await installer.recover({ approval: originalPlan.approval });
  const recovered = useDb(host.mailbox, fingerprintMailbox);
  const unchanged = { ...latest, tables: latest.tables.filter(t => t.name !== 'crew_run_mode') };
  assertMailboxPreserved(unchanged, recovered);
  assert.deepEqual(identity(host.mailbox), priorIdentity);
  assert.equal(useDb(host.mailbox, db => db.prepare('SELECT mode FROM crew_run_mode').get().mode), 'paused');
  assert.deepEqual(inbox(), latestInbox);
  check('same-mailbox-forward-recovery');

  assert.deepEqual(settleForColdBoot(), recovered);
  const recoveredPid = await start('installed', 'active', release.manifest);
  const board = await host.panel('crewRunPage', manager);
  assert(board.status === 'ok' && board.runs.some(row => row.runID === runID));
  assert.deepEqual(useDb(host.mailbox, fingerprintMailbox), recovered);
  assert.deepEqual(inbox(), latestInbox);
  assert.equal(useDb(host.database, db => db.prepare("SELECT COUNT(*) n FROM session_message WHERE type='assistant'").get().n), 0);
  await stop(recoveredPid);
  check('final-native-readback-and-clean-stop');

  assert.equal(activationSourceDigest(), sourceSha256);
  host.verifyBundledBinary();
  assert.equal(sha(fs.readFileSync(path.join(host.release, 'session-crew-manifest.json'))), manifestSha256);
  proof.complete = true;
} catch (error) {
  if (!fs.existsSync(root)) console.error('The owned native fixture vanished; no qualification receipt was issued.');
  throw error;
} finally {
  try { await host.stop(); host.assertOffline(); }
  catch (error) { proof.complete = false; throw error; }
  finally {
    if (fs.existsSync(root)) {
      fs.writeFileSync(proofFile, JSON.stringify(proof, null, 2) + '\n', { flag: 'wx', flush: true });
      console.log(JSON.stringify({ root, package: host.release, proof: proofFile, complete: proof.complete, checks: proof.checks.length, manifestSha256 }));
    } else if (proof.complete) throw new Error('No native qualification receipt: the owned fixture vanished.');
  }
}

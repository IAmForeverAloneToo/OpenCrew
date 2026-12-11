// Runs the installed-release operator against a disposable Windows home and
// the real bundled service. Fixed synthetic submissions, no model calls.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createActivationInstaller } from './session-crew-activation-engine.mjs';
import { createActivationNativeHarness } from './session-crew-activation-native.mjs';
import { readActivationProof } from './session-crew-activation-proof.mjs';
import { fingerprintMailbox } from './session-crew-mailbox-fingerprint.mjs';
import { runLiveModeOperator } from './session-crew-live-run-mode.mjs';
import { buildV031ReleaseFixture } from '../test/messaging/fixtures/crew-v031-package.mjs';

const [artifact, proofFile, ...extra] = process.argv.slice(2);
assert(artifact && proofFile && path.isAbsolute(artifact) && path.isAbsolute(proofFile) && extra.length === 0,
  'Usage: node scripts/verify-session-crew-live-run-mode.mjs <qualified package directory> <activation qualification receipt>');
const proof = readActivationProof(proofFile);
const hash = data => createHash('sha256').update(data).digest('hex');
assert.equal(hash(fs.readFileSync(path.join(artifact, 'session-crew-manifest.json'))), proof.manifestSha256);
const root = fs.mkdtempSync(path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode', 'sc-activation-qualification-'));
const host = createActivationNativeHarness(root);
assert.equal(host.hostSha256, proof.hostSha256);
const checks = [], pids = [];
const operatorFile = fileURLToPath(new URL('./session-crew-live-run-mode.mjs', import.meta.url));
const operatorSha256 = hash(fs.readFileSync(operatorFile));
const record = { complete: false, synthetic: true, usedModel: false, checks, pids, packageSha256: proof.manifestSha256,
  hostSha256: host.hostSha256, operatorSha256 };
const check = name => {
  checks.push(name);
  fs.appendFileSync(path.join(root, 'operator-progress.jsonl'), JSON.stringify({ name, at: Date.now() }) + '\n', { flush: true });
  console.log('PASS', name);
};
const gui = manifest => manifest.files.find(entry => entry.path === 'gui-experimental.cjs').sha256;
const deployed = JSON.parse(fs.readFileSync(path.join(artifact, 'session-crew-manifest.json'), 'utf8'));
const useDb = (file, fn, write = false) => {
  const db = new DatabaseSync(file, { readOnly: !write });
  try { db.exec('PRAGMA busy_timeout=5000'); return fn(db); } finally { db.close(); }
};
const fingerprint = () => useDb(host.mailbox, fingerprintMailbox);
const nonPolicy = () => fingerprint().tables.filter(t => t.name !== 'crew_run_mode');
const inbox = () => useDb(host.database, db => db.prepare('SELECT id,session_id,delivery FROM session_inbox ORDER BY id').all());
const operator = name => runLiveModeOperator([name], { resolveHome: () => host.home, env: { USERPROFILE: host.home },
  confirm: async action => action === name });
const cliStatus = () => {
  const env = { ...process.env, USERPROFILE: host.home, HOME: host.home };
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'OPENCODE_CONFIG_DIR', 'SESSION_LINK_DATA_DIR']) delete env[k];
  return JSON.parse(execFileSync(process.execPath, [operatorFile, 'status'],
    { env, encoding: 'utf8', timeout: 15_000, windowsHide: true }));
};
const activeIds = new Set();
const nativeIds = new Map();

async function tools(work) {
  // Use the exact installed implementation; substitute only agent turns and
  // native admission with a checked queue call that cannot wake a model.
  const mod = name => import(pathToFileURL(path.join(host.plugin, 'dist', name)).href);
  const { createAssignmentTools } = await mod('assignments.js');
  const { makeCrewRuns } = await mod('crew-runs.js');
  const { makeRunMode } = await mod('run-mode.js');
  const { makeSyntheticDelivery } = await mod('delivery.js');
  const db = new DatabaseSync(host.mailbox);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const runMode = makeRunMode(db);
    const assign = createAssignmentTools({ db, runMode, initialize: false, getSessionInfo: host.sessionInfo,
      insertMail(row) {
        assert(activeIds.has(row.to_session));
        // Reserve the synthetic delivery inside the same transaction, so the
        // running native poller never competes for undispatched fixture mail.
        db.prepare(`INSERT INTO mail (id,created_at,from_session,from_agent,from_title,from_dir,to_session,to_title,
          text,reply_to,kind,status,attempts,lease_until) VALUES (?,?,?,?,?,?,?,?,?,?,?,'delivering',1,?)`).run(
          row.id, row.created_at, row.from_session, row.from_agent, row.from_title, row.from_dir, row.to_session,
          row.to_title, row.text, row.reply_to ?? null, row.kind, Date.now() + 600_000);
      },
      async admitMail(row) {
        const wire = makeSyntheticDelivery(row, row.text);
        assert(!nativeIds.has(wire.id), 'The same native message was dispatched twice.');
        await host.deliver(wire); // Always queues with resume:false.
        nativeIds.set(wire.id, wire.sessionID);
        assert.equal(db.prepare("UPDATE mail SET status='delivered',delivered_at=?,lease_until=0 WHERE id=? AND status='delivering' AND attempts=1")
          .run(Date.now(), row.id).changes, 1);
        return { ok: true, status: 'admitted' };
      },
    });
    const runs = makeCrewRuns({ db, runMode, assignmentAdapter: assign.runAdapter, initialize: false });
    const runTool = (name, input, sessionID) => {
      assert(activeIds.has(sessionID));
      const tool = [...assign.tools, ...runs.tools].find(tool => tool.name === 'session_link_' + name);
      assert(tool);
      return tool.execute(input, { sessionID, agent: 'general', id: `call_${randomUUID()}`, messageID: 'msg_private_run_mode_probe' });
    };
    return await work({ db, runTool, runs });
  } finally { db.close(); }
}

try {
  pids.push(await host.qualifyHome());
  const legacy = await buildV031ReleaseFixture(root, host.plugin);
  pids.push(await host.start('legacy'));
  await host.pluginState('active', gui(legacy.manifest));
  assert.equal(await host.stop(), pids.at(-1));
  host.assertOffline();
  useDb(host.mailbox, db => assert.equal(db.prepare('PRAGMA main.wal_checkpoint(TRUNCATE)').get().busy, 0), true);
  const installer = createActivationInstaller({ home: host.home, packageDirectory: artifact,
    expectedManifestSha256: proof.manifestSha256, assertOffline: host.assertOffline });
  await installer.apply({ approval: installer.preflight().approval });
  pids.push(await host.start('installed'));
  await host.pluginState('active', gui(deployed));
  assert.equal(cliStatus().mode, 'paused');
  check('exact activated package and production status command');

  for (const label of ['manager', 'author one', 'author two', 'author three']) {
    activeIds.add((await host.createSession(`Activation fixture live-mode ${label}`)).id);
  }
  const [manager, ...workers] = activeIds;
  const input = { brief: 'Compare three short names for a fictional bookstore.', idempotency_key: 'live-mode-qualification',
    workers: workers.map((worker, slot) => ({ worker, output: `Option ${slot + 1}` })) };
  const attempts = () => useDb(host.mailbox, db => db.prepare("SELECT id,worker_session FROM assignment_attempts WHERE idempotency_source='run' ORDER BY rowid").all());
  const prepare = (runTool, name, data) => runTool(name, data, manager);
  const advance = (runTool, run_id) => prepare(runTool, 'run', { run_id, action: 'advance' });
  const submit = async (runTool, list, prefix) => {
    for (const [slot, item] of list.entries()) {
      await runTool('report', { attempt_id: item.id, state: 'picked_up' }, item.worker_session);
      await runTool('report', { attempt_id: item.id, state: 'submitted', text: `${prefix} ${slot + 1}.` }, item.worker_session);
    }
  };
  await tools(async ({ db, runTool }) => {
    const enrol = db.prepare("INSERT INTO workers(session_id,name,manager,hired_at,status) VALUES(?,?,?,?,'active')");
    workers.forEach((id, i) => enrol.run(id, `author-${i + 1}`, manager, Date.now()));
    await assert.rejects(async () => prepare(runTool, 'run_start', input), /paused/);
  });
  const original = nonPolicy();
  const active = await operator('resume');
  assert.equal(active.mode, 'active'); assert.deepEqual(nonPolicy(), original); assert.deepEqual(inbox(), []);
  check('resume while service runs writes only policy and wakes nothing');

  const runID = await tools(async ({ db, runTool }) => {
    await prepare(runTool, 'run_start', input);
    assert.deepEqual(attempts(), []);
    const id = db.prepare('SELECT id FROM crew_runs WHERE manager_session=?').get(manager).id;
    await advance(runTool, id);
    const authors = attempts(); assert.equal(authors.length, 3);
    await submit(runTool, authors, 'Fictional bookstore option');
    return id;
  });
  const beforeRestart = nonPolicy(), admitted = inbox();
  const paused = await operator('pause');
  assert.equal(paused.mode, 'paused'); assert.notEqual(paused.epoch, active.epoch);
  assert.deepEqual(nonPolicy(), beforeRestart); assert.deepEqual(inbox(), admitted);
  assert.equal(await host.stop(), pids.at(-1)); host.assertOffline();
  pids.push(await host.start('installed'));
  await host.pluginState('active', gui(deployed));
  assert.equal(cliStatus().epoch, paused.epoch);
  assert((await host.panel('crewRunPage', manager)).runs.some(run => run.runID === runID));
  await tools(async ({ runTool }) => { await assert.rejects(async () => advance(runTool, runID), /paused/); });
  assert.deepEqual(nonPolicy(), beforeRestart); assert.deepEqual(inbox(), admitted);
  assert.equal(new Set(pids).size, pids.length);
  check('restart retains paused epoch, all author work, and exact existing admissions');

  assert.equal((await operator('resume')).mode, 'active');
  assert.deepEqual(inbox(), admitted);
  await tools(async ({ runTool, runs }) => {
    const first = attempts();
    await advance(runTool, runID);
    const all = attempts(); assert.equal(all.length, 6); assert.deepEqual(all.slice(0, 3), first);
    await submit(runTool, all.slice(3), 'Cross-review of the assigned option');
    await advance(runTool, runID);
    assert.equal(runs.readRun({ manager, runID }).status, 'ready_for_decision');
    const previousInbox = inbox();
    await advance(runTool, runID);
    assert.deepEqual(attempts(), all); assert.deepEqual(inbox(), previousInbox);
  });
  const seen = inbox();
  const ledger = useDb(host.mailbox, db => ({
    messages: db.prepare("SELECT id,to_session,status,attempts FROM mail ORDER BY id").all(),
    reports: db.prepare("SELECT count(*) n FROM assignment_reports WHERE applied=1 AND state='submitted'").get().n,
  }));
  assert.equal(ledger.reports, 6);
  assert.equal(ledger.messages.length, seen.length); assert.equal(seen.length, nativeIds.size);
  const expected = new Map(ledger.messages.map(row => {
    assert.equal(row.status, 'delivered'); assert.equal(row.attempts, 1); return ['msg_session_link_' + hash(row.id), row.to_session];
  }));
  assert(seen.every(item => item.delivery === 'queue' && expected.get(item.id) === item.session_id && nativeIds.get(item.id) === item.session_id));
  assert.equal(useDb(host.database, db => db.prepare("SELECT count(*) n FROM session_message WHERE type='assistant'").get().n), 0);
  assert.equal((await operator('pause')).mode, 'paused');
  check('one completed review cycle, all six submissions retained, no repeated native admissions');
  record.runID = runID;
  record.nativeAdmissions = seen.length;
  await host.stop(); host.assertOffline();
  assert.equal(hash(fs.readFileSync(operatorFile)), operatorSha256);
  record.complete = true;
} finally {
  await host.stop(); host.assertOffline();
  fs.writeFileSync(path.join(root, 'operator-qualification.json'), JSON.stringify(record, null, 2) + '\n', { flag: 'wx', flush: true });
  console.log(JSON.stringify({ root, complete: record.complete, checks: checks.length, nativeAdmissions: record.nativeAdmissions }));
}

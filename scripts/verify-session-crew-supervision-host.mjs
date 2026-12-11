// Exact stage package on a private paired OpenCode 2.2.5 service. Synthetic
// author/review reports only; stage transport admits mail without waking models.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { buildSessionCrew } from './build-session-crew.mjs';
import { createActivationNativeHarness } from './session-crew-activation-native.mjs';
import { readCrewPanelViaRenderer } from './session-crew-native-gui-route.mjs';
import { createAssignmentTools } from '../src/messaging/assignments.js';
import { makeCrewRuns } from '../src/messaging/crew-runs.js';
import { makeRunMode } from '../src/messaging/run-mode.js';
import { STAGE_OPT_IN_FILE } from '../src/messaging/supervision/host.js';

const args = process.argv.slice(2);
const desktopWindow = args.length === 1 && args[0] === '--desktop-window';
assert(args.length === 0 || desktopWindow, 'The isolated Desktop launch requires --desktop-window.');
const base = path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode');
const root = fs.mkdtempSync(path.join(base, 'sc-activation-qualification-'));
const host = createActivationNativeHarness(root);
const { manifest } = buildSessionCrew(host.stagePackage, { supervisionStage: true });
const stageDB = path.join(host.stageDirectory, 'mailbox.db');
const permitFile = path.join(host.stageDirectory, STAGE_OPT_IN_FILE);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const manifestHash = sha(fs.readFileSync(path.join(host.stagePackage, 'session-crew-manifest.json')));
const guiHash = manifest.files.find(f => f.path === 'gui-experimental.cjs').sha256;
const ids = new Set(), checks = [], pids = [];
const receipt = { complete: false, checks, pids, manifestHash, hostSha256: host.hostSha256, synthetic: true, modelCalls: 0, desktopWindowRequested: desktopWindow };
const check = name => { checks.push(name); console.log('PASS', name); };
const useDb = (file, fn) => { const db = new DatabaseSync(file, { readOnly: true }); try { db.exec('PRAGMA busy_timeout=3000'); return fn(db); } finally { db.close(); } };
const inbox = () => useDb(host.database, db => db.prepare('SELECT id,session_id FROM session_inbox ORDER BY id').all());
const until = async (test, label, timeout = 18_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await test(); if (result) return result; await delay(100); }
  throw new Error(`Fixture did not settle: ${label}`);
};

let db, manager, runID, a, engine, runMode;
function connect() {
  db = new DatabaseSync(stageDB);
  db.exec('PRAGMA busy_timeout=3000');
  runMode = makeRunMode(db);
  a = createAssignmentTools({ db, runMode, getSessionInfo: host.sessionInfo, initialize: false,
    insertMail(row) {
      db.prepare(`INSERT INTO mail (id,created_at,from_session,from_agent,from_title,from_dir,to_session,to_title,text,reply_to,kind,status)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending')`).run(row.id, row.created_at, row.from_session, row.from_agent, row.from_title,
        row.from_dir, row.to_session, row.to_title, row.text, row.reply_to ?? null, row.kind);
    },
    // No fixture calls host.deliver here. Only the actually loaded plugin's
    // normal poller may claim and admit these synthetic rows to Windows OpenCode.
    async admitMail(row) {
      const read = db.prepare("SELECT status FROM mail WHERE id=? AND status IN ('delivered','failed')");
      const m = await until(() => read.get(row.id), 'native plugin mail claim');
      assert.equal(m.status, 'delivered');
      return { ok: true, status: 'admitted' };
    },
  });
  engine = makeCrewRuns({ db, assignmentAdapter: a.runAdapter, runMode, initialize: false });
}
const runCalls = (name, input, sessionID = manager) => {
  assert(ids.has(sessionID));
  const target = [...engine.tools, ...a.tools].find(t => t.name === `session_link_${name}`);
  return target.execute(input, { sessionID, agent: 'general', id: `call_${randomUUID()}`, messageID: 'msg_fixture' });
};
const countReviews = () => db.prepare("SELECT count(*) n FROM crew_run_steps WHERE run_id=? AND phase='review'").get(runID).n;
const tablePresent = name => db.prepare('SELECT 1 FROM main.sqlite_schema WHERE type=? AND name=?').get('table', name);
async function report(phase) {
  const steps = db.prepare('SELECT attempt_id,worker FROM crew_run_steps WHERE run_id=? AND phase=? ORDER BY slot').all(runID, phase);
  assert.equal(steps.length, 3);
  for (const [i,r] of steps.entries()) {
    assert(r.attempt_id);
    await runCalls('report', { attempt_id: r.attempt_id, state: 'picked_up' }, r.worker);
    await runCalls('report', { attempt_id: r.attempt_id, state: 'submitted', text: `Private fixture ${phase} text. Option ${i+1}.` }, r.worker);
  }
}
function writePermit(doc) {
  assert(!fs.existsSync(permitFile));
  fs.writeFileSync(permitFile, JSON.stringify(doc), { flag: 'wx', flush: true });
}

function liveWitness() {
  // Only hashes and process identifiers escape this check. No credentials
  // or settings are copied from the live OpenCode profile.
  const config = path.join(process.env.USERPROFILE, '.config', 'opencode', 'opencode.jsonc');
  const serviceFile = path.join(process.env.USERPROFILE, '.local', 'state', 'opencode', 'service.json');
  const registration = fs.readFileSync(serviceFile);
  const pid = JSON.parse(registration).pid;
  assert(Number.isSafeInteger(pid) && pid > 0);
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = `
    $ErrorActionPreference='Stop'
    $server = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -Property Name,ParentProcessId,CreationDate
    if (!$server -or $server.Name -ine 'opencode-cli.exe') { throw 'Original service not found' }
    $desktop = Get-CimInstance Win32_Process -Filter ('ProcessId='+$server.ParentProcessId) -Property Name,ProcessId,CreationDate
    if (!$desktop -or $desktop.Name -ine 'OpenCode.exe') { throw 'Original Desktop not found' }
    $keyPath=('Software','Classes','opencode','shell','open','command' -join [char]92)
    $k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($keyPath)
    $value=if ($k) { [string]$k.GetValue('') } else { '' }
    $digest=([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($value)))).Replace('-','').ToLowerInvariant()
    [pscustomobject]@{desktopPID=[int]$desktop.ProcessId;desktopStart=$desktop.CreationDate.ToString('o');serviceStart=$server.CreationDate.ToString('o');protocolDigest=$digest;registered=[bool]$value}|ConvertTo-Json -Compress
  `;
  const parsed = JSON.parse(execFileSync(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }));
  assert(parsed.registered && Number.isSafeInteger(parsed.desktopPID));
  return { ...parsed, servicePID: pid, configSha256: sha(fs.readFileSync(config)), registrationSha256: sha(registration) };
}

const live = desktopWindow ? liveWitness() : null;

try {
  pids.push(await host.qualifyHome());
  pids.push(await host.start('supervision')); await host.pluginState('active', guiHash);
  for (const label of ['manager', '1', '2', '3', 'outsider']) {
    const info = await host.createSession(`Activation fixture staged supervisor ${label}`);
    assert(!ids.has(info.id)); ids.add(info.id);
  }
  const idsArray = [...ids]; [manager] = idsArray;
  const [w1,w2,w3,outsider] = idsArray.slice(1);
  connect();
  runMode.set('active');
  for (const worker of [w1,w2,w3]) db.prepare("INSERT INTO workers(session_id,name,manager,hired_at,status) VALUES(?,?,?,?,'active')").run(worker, worker, manager, Date.now());
  await runCalls('run_start', { idempotency_key: 'stage-wrapper-native', brief: 'Synthetic formatting choices.',
    workers: [w1,w2,w3].map((worker,i) => ({ worker, output: `Output ${i + 1}` })) });
  runID = db.prepare('SELECT id FROM crew_runs').get().id;
  await runCalls('run', { run_id: runID, action: 'advance' });
  await report('author');
  const original = inbox(); assert.equal(original.length, 6);
  assert(!tablePresent('crew_supervision_claims')); assert.equal(countReviews(), 0);
  check('no opt-in: completed authors did not activate supervision');

  const details = await host.sessionInfo(manager), stat = fs.lstatSync(stageDB, { bigint: true });
  const permit = { version: 1, runID, manager, directory: host.location, projectID: details.projectID,
    mailboxIdentity: { dev: String(stat.dev), ino: String(stat.ino) } };
  await host.setStageLoaded(false);
  writePermit({ ...permit, manager: outsider });
  await host.setStageLoaded(true);
  assert(!tablePresent('crew_supervision_claims')); assert.equal(countReviews(), 0);
  assert.deepEqual(inbox(), original);
  await host.setStageLoaded(false); fs.unlinkSync(permitFile);
  check('wrong manager and unenrolled host instances cannot advance the run');

  writePermit(permit); const pause = runMode.set('paused');
  await host.setStageLoaded(true);
  assert(tablePresent('crew_supervision_claims'));
  assert.equal(db.prepare('SELECT count(*) n FROM crew_supervision_claims').get().n, 0);
  await host.setStageLoaded(false);
  runMode.set('active');
  const end = Date.now() + 2400;
  while (Date.now() < end) { assert.equal(countReviews(), 0, 'An unloaded loop kept acting.'); await delay(100); }
  assert.deepEqual(inbox(), original);
  const restartPause = runMode.set('paused'); assert.notEqual(restartPause.epoch, pause.epoch);
  db.close(); db = null;
  assert.equal(await host.stop(), pids.at(-1)); host.assertOffline();
  pids.push(await host.start('supervision')); await host.pluginState('active', guiHash);
  connect(); assert.equal(runMode.read().epoch, restartPause.epoch);
  assert.equal(countReviews(), 0); assert.deepEqual(inbox(), original);
  check('native unload stopped the timer; full private service restart preserved the pause and original admissions');

  runMode.set('active');
  await until(() => countReviews() === 3 && db.prepare("SELECT count(*) n FROM crew_supervision_claims WHERE action='dispatch_reviews' AND status='returned'").get().n === 1,
    'host-owned review tick');
  await report('review');
  await until(() => db.prepare('SELECT status FROM crew_runs WHERE id=?').get(runID)?.status === 'ready_for_decision' &&
    db.prepare("SELECT count(*) n FROM crew_supervision_notices WHERE run_id=? AND code='human-decision-required'").get(runID).n === 1, 'host-owned final tick and durable notice');
  const beforePanel = inbox();
  const works = await host.panel('crewRunPage', manager);
  assert.equal(works.runs[0].status, 'ready_for_decision');
  assert.equal(works.notes.filter(n => n.includes('No approval was recorded.')).length, 1);
  const other = await host.panel('crewRunPage', outsider);
  assert.deepEqual(other.runs, []);
  assert(!JSON.stringify(other.notes).includes('Supervisor'));
  const elsewhere = await until(async () => {
    // A previously untouched location can need its first plugin boot.
    try { return await host.crossLocationRunPanel(manager); } catch { return null; }
  }, 'scoped run panel in separate location');
  assert.equal(elsewhere.status, 'unavailable');
  assert(!Object.hasOwn(elsewhere, 'notes'));
  const rendererCode = await host.guiBundle(); assert.equal(sha(rendererCode), guiHash);
  const rendered = await readCrewPanelViaRenderer({ code: rendererCode, pluginID: 'opencode-session-link', session: details,
    view: 'runs', expectedMethod: 'crewRunPage', targetInput: { manager, limit: 10 },
    request: (input, options, method) => {
      assert.equal(input.manager, manager);
      assert.equal(path.resolve(options.location.directory).toLowerCase(), path.resolve(host.location).toLowerCase());
      return host.panel(method, manager);
    } });
  const find = (node, f) => f(node) ? node : node.children.map(c => find(c, f)).find(Boolean);
  const notes = find(rendered, n => n.attrs['data-crew-notes'] === 'present');
  assert(notes?.textContent.includes('Supervisor history: Ready for your decision. No approval was recorded.'));
  check('exact hosted renderer displayed passive history; an unrelated manager did not receive it');

  const after = inbox(), emitted = db.prepare('SELECT id,to_session,attempts,status FROM mail').all();
  assert.deepEqual(after, beforePanel);
  const matched = new Map(emitted.map(m => { assert(m.attempts === 1 && m.status === 'delivered'); return ['msg_session_link_' + sha(m.id), m.to_session]; }));
  assert.equal(after.length, 12); assert.equal(matched.size, after.length); assert(after.every(row => matched.get(row.id) === row.session_id));
  assert.equal(db.prepare('SELECT count(*) n FROM crew_supervision_notices').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM assignment_reviews').get().n, 0);
  assert.equal(useDb(host.database, d => d.prepare("SELECT count(*) n FROM session_message WHERE type='assistant'").get().n), 0);
  for (const item of manifest.files) assert.equal(sha(fs.readFileSync(path.join(host.stagePackage, item.path))), item.sha256);
  assert.equal(new Set(pids).size, pids.length);
  check('no duplicate native admission, model turn, manager wake or approval');
  receipt.admissions = after.length;
  if (desktopWindow) {
    const { inspectIsolatedRunWindow } = await import('./session-crew-isolated-window.mjs');
    const scope = await host.stageWindowScope();
    assert.equal(scope.servicePID, pids.at(-1));
    assert.notEqual(scope.servicePID, live.servicePID);
    const paused = runMode.set('paused');
    receipt.window = await inspectIsolatedRunWindow({ ...scope, cycle: 'supervision-notice', seeded: {
      label: details.title, managerID: manager, runID, workers: [w1,w2,w3,w1,w2,w3],
      marker: 'Synthetic formatting choices.', outputs: [1,2,3].map(n => ({ output: `Output ${n}` })),
      notice: 'Supervisor history: Ready for your decision. No approval was recorded.',
    } });
    assert.notEqual(receipt.window.desktopPID, live.desktopPID);
    assert.equal((await host.stageWindowScope()).servicePID, scope.servicePID);
    assert.deepEqual(runMode.read(), paused);
    assert.deepEqual(inbox(), after);
    assert.deepEqual(liveWitness(), live);
    receipt.liveUnchanged = true;
    check('actual isolated Desktop rendered the passive notice; the original Desktop and service did not restart');
  }
  db.close(); db = null;
  assert.equal(await host.stop(), pids.at(-1)); host.assertOffline();
  receipt.complete = true;
} finally {
  db?.close(); await host.stop(); host.assertOffline();
  if (live) assert.deepEqual(liveWitness(), live, 'Live service, configuration or link-handler target changed.');
  fs.writeFileSync(path.join(root, 'supervision-host-qualification.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', flush: true });
  console.log(JSON.stringify({ root, complete: receipt.complete, checks: checks.length, mailbox: stageDB }));
}

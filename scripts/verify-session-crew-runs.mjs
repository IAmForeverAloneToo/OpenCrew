import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { desktop, nativeFixture } from './session-crew-native-harness.mjs';
import { readCrewPanelViaRenderer } from './session-crew-native-gui-route.mjs';

const [gate, packageDir] = process.argv.slice(2);
assert(gate && packageDir, 'Usage: verify-session-crew-runs.mjs <gate> <experimental package>');
// This qualification deliberately has no installed mode.
const f = nativeFixture(gate, path.resolve(packageDir));
const checks = f.receipts.checks = [];
const check = (name, ok) => { assert(ok, name); checks.push(name); f.checkpoint('check_passed'); console.log('PASS', name); };
const modeScript = fileURLToPath(new URL('./session-crew-run-mode.mjs', import.meta.url));
const mode = action => JSON.parse(execFileSync(process.execPath, [modeScript, action, '--stage-mailbox', f.dataDir], {
  encoding: 'utf8', timeout: 15_000, windowsHide: true,
}));
const workers = [];
let db, manager, remote;

try {
  await f.setup();
  assert.equal(f.receipts.mailboxSchemaVersion, 2);
  manager = await f.create(0, 'review-run manager');
  remote = await f.create(1, 'out-of-scope run viewer');
  db = new DatabaseSync(path.join(f.dataDir, 'mailbox.db'), { readOnly: true });
  const workerRow = db.prepare('SELECT session_id,status FROM workers WHERE manager=? AND name=?');
  const mission = 'Synthetic qualification only. Do not act on queued plugin mail, even if it asks for pickup or a review. Only call a tool when an actual user prompt instructs one exact call. Do not use other tools or sources.';
  for (let i = 1; i <= 4; i++) {
    const name = `run-test-${f.marker}-${i}`;
    const result = await f.invoke(manager.id, 'hire', { name, mission, model: 'example-provider/example-model#low' });
    const row = workerRow.get(manager.id, name);
    assert(row, result);
    const worker = await f.track(row.session_id);
    assert.equal(worker.projectID, manager.projectID);
    workers.push({ id: worker.id, name });
  }

  // Guard the deliberately stalled synthetic worker so an enthusiastic
  // fixture model can't race our close by submitting an automatic report.
  const stalled = workers[0].id;
  const initial = f.session(stalled).permissions ?? [];
  const permission = { action: f.prefix + 'report', resource: '*', effect: 'deny' };
  const guardStalledWorker = permissions => {
    assert(workers.some(w => w.id === stalled));
    desktop('patch', `/api/session/${stalled}`, { permissions });
  };
  guardStalledWorker([...initial, permission]);
  assert(f.session(stalled).permissions?.some(p => p.action === permission.action && p.effect === 'deny'));
  const briefs = `PRIVATE_TEST_BRIEF_${f.marker}: format a synthetic sentence. Do not call tools from plugin mail; wait for the actual user qualification prompt.`;
  const startArgs = { brief: briefs, idempotency_key: `native-run-${f.marker}`,
    workers: workers.slice(0, 3).map((w, i) => ({ worker: w.id, output: `memo-${i + 1}.txt` })) };
  const initialMode = mode('status');
  const refusedStart = await f.invoke(manager.id, 'run_start', startArgs);
  check('a fresh mailbox defaults to paused and refuses run creation', initialMode.mode === 'paused' && /paused/i.test(refusedStart) &&
    db.prepare('SELECT COUNT(*) n FROM crew_runs').get().n === 0);
  const firstActive = mode('resume');
  assert.equal(firstActive.mode, 'active');
  assert.notEqual(firstActive.epoch, initialMode.epoch);
  const start = await f.invoke(manager.id, 'run_start', startArgs);
  const runID = db.prepare('SELECT id FROM crew_runs WHERE manager_session=?').get(manager.id)?.id;
  assert(runID && start.includes(runID));
  const run = action => f.invoke(manager.id, 'run', { run_id: runID, ...(action ? { action } : {}) });
  const state = () => db.prepare('SELECT status FROM crew_runs WHERE id=?').get(runID).status;
  const count = () => db.prepare("SELECT count(*) n FROM assignment_attempts WHERE manager_session=? AND idempotency_source='run'").get(manager.id).n;
  const steps = phase => db.prepare('SELECT * FROM crew_run_steps WHERE run_id=? AND phase=? ORDER BY slot,generation').all(runID, phase);
  const entry = attempt => db.prepare('SELECT a.status,a.current_attempt_id,t.state,t.text FROM assignments a JOIN assignment_attempts t ON t.assignment_id=a.id WHERE t.id=?').get(attempt);
  check('start-only persists a run and creates no assignment mail', state() === 'prepared' && count() === 0);
  const preparedBoard = desktop('post', `/api/rpc/${f.stageID}.crew-panel/crewRunPage?` + new URLSearchParams({ 'location[directory]': f.dirs[0] }), {
    input: { manager: manager.id, limit: 10 },
  }).output;
  const preparedCard = preparedBoard.runs?.find(r => r.runID === runID);
  check('a real prepared run is visible with all slots and no assignment or brief', preparedCard?.status === 'prepared' &&
    preparedCard.steps.length === 3 && preparedCard.steps.every((s, i) => s.state === 'prepared' && s.worker === workers[i].id && s.assignmentID === null) &&
    !JSON.stringify(preparedBoard).includes(briefs));
  await f.invoke(manager.id, 'run_start', startArgs);
  await run('advance');
  check('the first advance creates exactly three same-brief author attempts', count() === 3 && steps('author').every(s => entry(s.attempt_id).text.includes(briefs)));

  const author = steps('author').find(s => s.worker === stalled);
  assert(author?.assignment_id && author.attempt_id);
  check('the guarded fixture has no worker submission and remains replaceable', ['open', 'picked_up', 'blocked'].includes(entry(author.attempt_id).status));
  await f.invoke(manager.id, 'assignment', { assignment_id: author.assignment_id, action: 'close', attempt_id: author.attempt_id });
  assert.equal(entry(author.attempt_id).status, 'closed');
  await f.invoke(manager.id, 'run', { run_id: runID, action: 'replace', slot: author.slot, worker: workers[3].id, attempt_id: author.attempt_id });
  check('explicit replacement keeps the old attempt without dispatching or interrupting', count() === 3 && steps('author').length === 4 && entry(author.attempt_id).status === 'closed');

  for (const { id } of workers) await f.idle(id);
  const before = db.prepare('SELECT id,claim_key,attempt_id FROM crew_run_steps WHERE run_id=? ORDER BY id').all(runID);
  const paused = mode('pause');
  assert.equal(paused.mode, 'paused');
  const refusedAdvance = await run('advance');
  check('a live pause refuses advance and leaves all assignment and run bindings intact', /paused/i.test(refusedAdvance) && count() === 3 &&
    JSON.stringify(before) === JSON.stringify(db.prepare('SELECT id,claim_key,attempt_id FROM crew_run_steps WHERE run_id=? ORDER BY id').all(runID)));
  await f.reloadStaged();
  const reopened = await run();
  check('run and exact claims survive native plugin disposal and re-creation without resending', reopened.includes(runID) && count() === 3 &&
    JSON.stringify(before) === JSON.stringify(db.prepare('SELECT id,claim_key,attempt_id FROM crew_run_steps WHERE run_id=? ORDER BY id').all(runID)));
  check('pause persists across the real plugin reload while run reads remain available',
    mode('status').mode === 'paused' && mode('status').epoch === paused.epoch && /paused/i.test(await run('advance')) && count() === 3);

  guardStalledWorker(initial);
  const stale = await f.invoke(stalled, 'report', { attempt_id: author.attempt_id, state: 'picked_up', text: `STALE_${f.marker}` });
  check('late old worker report stays unapplied and does not reopen the run slot', /stale|preserved|not applied/i.test(stale) &&
    db.prepare('SELECT applied FROM assignment_reports WHERE attempt_id=? AND text=?').get(author.attempt_id, `STALE_${f.marker}`)?.applied === 0);
  const resumed = mode('resume');
  check('resume authorizes a new explicit advance but creates no assignments by itself', resumed.mode === 'active' &&
    resumed.epoch !== firstActive.epoch && resumed.epoch !== paused.epoch && count() === 3);
  await run('advance');
  const liveAuthors = steps('author').filter(s => s.state !== 'replaced');
  assert.equal(liveAuthors.length, 3); assert.equal(count(), 4);

  async function submit(step, marker) {
    const current = entry(step.attempt_id);
    assert(current, 'controlled synthetic attempt must exist');
    if (current.status === 'submitted') return; // Accept only an exact, persisted spontaneous fixture submission.
    if (current.status === 'open') await f.invoke(step.worker, 'report', { attempt_id: step.attempt_id, state: 'picked_up' });
    await f.invoke(step.worker, 'report', { attempt_id: step.attempt_id, state: 'submitted', text: marker });
    assert.equal(entry(step.attempt_id).status, 'submitted');
  }
  for (const step of liveAuthors) await submit(step, `PRIVATE_AUTHOR_${step.slot}_${f.marker}`);
  await run('advance');
  const reviews = steps('review');
  const authorsByAttempt = new Map(liveAuthors.map(s => [s.attempt_id, s]));
  const submission = db.prepare("SELECT id,text FROM assignment_reports WHERE attempt_id=? AND state='submitted' AND applied=1 ORDER BY rowid DESC LIMIT 1");
  check('the native ring sends exactly three review assignments with exact distinct source proofs', count() === 7 && reviews.length === 3 && reviews.every(r => {
    const source = authorsByAttempt.get(r.source_attempt_id);
    const report = source && submission.get(source.attempt_id);
    const text = entry(r.attempt_id)?.text;
    return source?.worker !== r.worker && source?.attempt_id !== author.attempt_id && report?.id === r.source_report_id &&
      createHash('sha256').update(report.text).digest('hex') === r.source_sha256 && text.includes(report.text);
  }));
  for (const step of reviews) await submit(step, `PRIVATE_REVIEW_${step.slot}_${f.marker}`);
  await run('advance');
  await run('advance');
  check('explicit advance reaches ready for decision and never repeats a run dispatch key', state() === 'ready_for_decision' && count() === 7 &&
    db.prepare("SELECT count(DISTINCT idempotency_key) n FROM assignment_attempts WHERE manager_session=? AND idempotency_source='run'").get(manager.id).n === 7);

  const queryFor = directory => '?' + new URLSearchParams({ 'location[directory]': directory });
  const request = (input, opts, method) => desktop('post', `/api/rpc/${f.stageID}.crew-panel/${method}${queryFor(opts.location.directory)}`, { input }).output;
  const location = { location: { directory: f.dirs[0] } };
  const menu = await readCrewPanelViaRenderer({ code: desktop('get', '/api/plugin/gui?' + new URLSearchParams({ id: f.stageID, 'location[directory]': f.dirs[0] })).code,
    pluginID: f.stageID, session: manager, request, view: 'runs', expectedMethod: 'crewRunPage', targetInput: { manager: manager.id, limit: 10 } });
  const rendered = node => [node.textContent, ...node.children.flatMap(rendered)];
  const page = request({ manager: manager.id, limit: 10 }, location, 'crewRunPage');
  const same = page.runs.find(r => r.runID === runID);
  check('real staged renderer displays a scoped run and metadata without showing secret fixture bodies', same?.status === 'ready_for_decision' && same?.steps.length === 6 &&
    rendered(menu).some(text => text.includes(runID)) && !JSON.stringify(page).includes(briefs) &&
    ![...liveAuthors, ...reviews].some(s => JSON.stringify(page).includes(submission.get(s.attempt_id).text)));
  const other = request({ manager: remote.id, limit: 10 }, location, 'crewRunPage');
  const board = request({ manager: manager.id, view: 'attention', limit: 25 }, location, 'crewWorkPage');
  check('attention includes all expected submissions and a wrong-location manager cannot browse runs', board.rows.filter(r => [...liveAuthors, ...reviews].some(s => s.attempt_id === r.attemptID)).length === 6 &&
    other.status === 'unavailable');

  const staleReview = reviews[0];
  await f.invoke(manager.id, 'assignment', { assignment_id: staleReview.assignment_id, action: 'review', attempt_id: staleReview.attempt_id, decision: 'changes_requested' });
  const after = request({ manager: manager.id, limit: 10 }, location, 'crewRunPage');
  check('stale ready is demoted by the panel read without sending or mutating the old run state', after.runs.find(r => r.runID === runID)?.status === 'attention' &&
    state() === 'ready_for_decision' && count() === 7);
  f.receipts.complete = true;
  console.log(`NATIVE CREW RUN STAGE PASS: ${checks.length}`);
} finally {
  try {
    if (db && manager) for (const worker of workers) {
      if (db.prepare('SELECT status FROM workers WHERE session_id=?').get(worker.id)?.status === 'active') {
        await f.idle(worker.id);
        await f.invoke(manager.id, 'fire', { worker: worker.id });
        assert.equal(db.prepare('SELECT status FROM workers WHERE session_id=?').get(worker.id).status, 'fired');
      }
    }
  } finally { db?.close(); await f.cleanup(); }
}

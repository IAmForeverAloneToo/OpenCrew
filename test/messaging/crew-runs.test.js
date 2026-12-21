// Synthetic contract tests for OpenCrew 0.4 review runs.
//
// No live OpenCode database, plugin, session, mailbox or evidence is read.
// The assignment adapter is a local fake; engine tests run on an isolated
// SQLite file under the approved temporary directory.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { makeCrewRuns } from '../../src/messaging/crew-runs.js';
import { TMP_ROOT } from '../helpers.js';

const MANAGER = 'ses_manager';
const WORKERS = ['ses_alpha', 'ses_beta', 'ses_gamma'];
const LABELS = ['alpha-output', 'beta-output', 'gamma-output'];

function tempRoot(label) {
  const base = TMP_ROOT;
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `sl-runs-${label}-`));
}

function sha(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

class FakeAdapter {
  constructor() {
    this.workers = new Map(WORKERS.map(id => [id, { active: true, project: 'project-a' }]));
    this.records = new Map();
    this.submitCalls = [];
    this.checkCalls = [];
    this.submitGate = null;
    this.throwBeforeRecord = false;
    this.throwAfterRecord = false;
    this.recordOnSubmit = true;
    this.sequence = 0;
  }

  setWorker(id, { active = true, project = 'project-a' } = {}) {
    this.workers.set(id, { active, project });
  }

  removeWorker(id) {
    this.workers.delete(id);
  }

  async checkWorkers({ manager, workers }) {
    this.checkCalls.push({ manager, workers: [...workers] });
    if (manager !== MANAGER) throw new Error('synthetic wrong manager');
    if (!Array.isArray(workers)) throw new Error('synthetic workers must be an array');
    if (new Set(workers).size !== workers.length) throw new Error('synthetic duplicate worker');
    for (const id of workers) {
      const row = this.workers.get(id);
      if (!row) throw new Error(`synthetic worker ${id} is unknown`);
      if (!row.active) throw new Error(`synthetic worker ${id} is not active`);
      if (row.project !== 'project-a') throw new Error(`synthetic worker ${id} is in the wrong project`);
    }
    return { ok: true };
  }

  async submit({ manager, worker, key, text }) {
    this.submitCalls.push({ manager, worker, key, text });
    if (this.submitGate) await this.submitGate;
    if (this.throwBeforeRecord) throw new Error('SYNTHETIC submit failure before record');
    const existing = this.records.get(key);
    if (existing) return { ok: true, assignmentID: existing.assignmentID, attemptID: existing.attemptID };
    if (this.recordOnSubmit) {
      const sequence = ++this.sequence;
      this.records.set(key, {
        assignmentID: `asg_${sequence}`,
        attemptID: `att_${sequence}`,
        currentAttemptID: `att_${sequence}`,
        status: 'open',
        workState: 'created',
        admissionState: 'admitted',
        updatedAt: Date.now(),
        submission: null,
        manager,
        worker,
        text,
      });
    }
    if (this.throwAfterRecord) throw new Error('SYNTHETIC submit failure after record');
    return { ok: true };
  }

  lookup({ manager, worker, key, includeSubmission = false }) {
    const record = this.records.get(key);
    if (!record) return null;
    if (record.manager !== manager) throw new Error('synthetic lookup manager mismatch');
    if (record.worker !== worker) throw new Error('synthetic lookup worker mismatch');
    return {
      assignmentID: record.assignmentID,
      attemptID: record.attemptID,
      currentAttemptID: record.currentAttemptID,
      status: record.status,
      workState: record.workState,
      admissionState: record.admissionState,
      updatedAt: record.updatedAt,
      ...(includeSubmission ? { submission: record.submission } : {}),
    };
  }

  record(key) {
    const row = this.records.get(key);
    if (!row) throw new Error(`synthetic record ${key} is missing`);
    return row;
  }

  markSubmitted(key, text, {
    reportID = `rpt_${++this.sequence}`,
    status = 'submitted',
    workState = 'submitted',
  } = {}) {
    const row = this.record(key);
    row.status = status;
    row.workState = workState;
    row.submission = { reportID, text, createdAt: Date.now() };
    row.updatedAt = Date.now();
    return row;
  }

  markBlocked(key) {
    const row = this.record(key);
    row.status = 'blocked';
    row.workState = 'blocked';
    row.updatedAt = Date.now();
  }

  markClosed(key) {
    const row = this.record(key);
    row.status = 'closed';
    row.workState = 'closed';
    row.updatedAt = Date.now();
  }

  swapCurrentAttempt(key, attemptID) {
    const row = this.record(key);
    row.currentAttemptID = attemptID;
    row.updatedAt = Date.now();
  }
}

function harness(t) {
  const root = tempRoot('contract');
  const db = new DatabaseSync(join(root, 'runs.db'));
  const adapter = new FakeAdapter();
  const engine = makeCrewRuns({ db, assignmentAdapter: adapter });
  const tools = new Map(engine.tools.map(tool => [tool.name, tool]));
  let callSeq = 0;
  const call = (sessionID = MANAGER) => ({ sessionID, agent: 'build', id: `call_${++callSeq}`, messageID: `msg_${++callSeq}` });
  const run = (name, input, hostCall = call()) => {
    const tool = tools.get(name);
    assert.ok(tool, `${name} must be registered`);
    return tool.execute(input, hostCall);
  };
  const count = table => Number(db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n);
  const dump = () => {
    const names = db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
    ).all().map(row => row.name);
    const result = {};
    for (const name of names) result[name] = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all();
    return JSON.stringify(result);
  };
  const runRow = runID => db.prepare(`SELECT * FROM crew_runs WHERE id=?`).get(runID);
  const step = (runID, phase, slot, generation = null) => generation === null
    ? db.prepare(
      `SELECT * FROM crew_run_steps WHERE run_id=? AND phase=? AND slot=? ORDER BY generation DESC LIMIT 1`
    ).get(runID, phase, slot)
    : db.prepare(
      `SELECT * FROM crew_run_steps WHERE run_id=? AND phase=? AND slot=? AND generation=?`
    ).get(runID, phase, slot, generation);
  const start = async ({ key = 'run-key-1', brief = 'Review this synthetic brief.', workers = null } = {}) => {
    const result = await run('opencrew_run_start', {
      brief,
      workers: workers ?? WORKERS.map((worker, index) => ({ worker, output: LABELS[index] })),
      idempotency_key: key,
    });
    const runID = db.prepare('SELECT id FROM crew_runs ORDER BY created_at DESC, rowid DESC LIMIT 1').get()?.id;
    return { result, runID };
  };
  const advance = (runID, hostCall = call()) => run('opencrew_run', { run_id: runID, action: 'advance' }, hostCall);
  const read = (runID, hostCall = call()) => run('opencrew_run', { run_id: runID }, hostCall);

  t.after(async () => {
    try { db.close(); } catch {}
    for (let attempt = 0; attempt < 5; attempt++) {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 10 }); break; }
      catch (error) { if (attempt === 4) throw error; await new Promise(resolve => setTimeout(resolve, 50)); }
    }
  });

  return { root, db, adapter, engine, tools, call, run, count, dump, runRow, step, start, advance, read };
}

async function submitAuthors(h, runID, texts = ['alpha report', 'beta report', 'gamma report']) {
  const authorSteps = [1, 2, 3].map(slot => h.step(runID, 'author', slot));
  for (let index = 0; index < authorSteps.length; index += 1) {
    h.adapter.markSubmitted(authorSteps[index].claim_key, texts[index]);
  }
  return authorSteps;
}

async function reachReviews(t) {
  const h = harness(t);
  const { runID } = await h.start();
  await h.advance(runID);
  const authors = await submitAuthors(h, runID, ['ALPHA exact text', 'BETA exact text', 'GAMMA exact text']);
  await h.advance(runID);
  const reviews = [1, 2, 3].map(slot => h.step(runID, 'review', slot));
  return { h, runID, authors, reviews };
}

test('start validates 2 to 6 distinct workers/labels and writes nothing on rejection', async t => {
  const h = harness(t);
  await assert.rejects(h.start({ brief: 'x'.repeat(10_001) }), /brief.*10000|at most 10000/i);
  await assert.rejects(h.start({ workers: WORKERS.slice(0, 1).map((worker, index) => ({ worker, output: LABELS[index] })) }), /2 to 6 worker entries/i);
  const seven = Array.from({ length: 7 }, (_, index) => ({ worker: `ses_w${index}`, output: `out-${index}` }));
  await assert.rejects(h.start({ workers: seven }), /2 to 6 worker entries/i);
  await assert.rejects(h.start({
    workers: [{ worker: WORKERS[0], output: 'same' }, { worker: WORKERS[1], output: 'same' }, { worker: WORKERS[2], output: 'third' }],
  }), /output labels must be distinct/i);
  await assert.rejects(h.start({
    workers: [{ worker: WORKERS[0], output: 'a' }, { worker: WORKERS[0], output: 'b' }, { worker: WORKERS[2], output: 'c' }],
  }), /worker IDs must be distinct/i);
  await assert.rejects(h.start({
    workers: [{ worker: WORKERS[0], output: 'a' }, { worker: WORKERS[1], output: 'b' }, { worker: 'not-a-full-id', output: 'c' }],
  }), /full session ID/i);
  await assert.rejects(h.start({
    workers: [{ worker: WORKERS[0], output: 'a\nb' }, { worker: WORKERS[1], output: 'b' }, { worker: WORKERS[2], output: 'c' }],
  }), /single line/i);
  await assert.rejects(h.run('opencrew_run_start', {
    brief: 'brief', workers: WORKERS.map((worker, index) => ({ worker, output: LABELS[index] })), idempotency_key: '',
  }), /idempotency_key/i);
  await assert.rejects(h.run('opencrew_run_start', {
    brief: 'brief', workers: WORKERS.map((worker, index) => ({ worker, output: LABELS[index], extra: true })), idempotency_key: 'k',
  }), /unsupported field/i);
  assert.equal(h.count('crew_runs'), 0);
  assert.equal(h.count('crew_run_steps'), 0);
  assert.equal(h.count('crew_run_claims'), 0);
  assert.equal(h.adapter.submitCalls.length, 0);
});

test('start prepares three durable author slots without sending and replays identical payload', async t => {
  const h = harness(t);
  const first = await h.start();
  assert.equal(h.count('crew_runs'), 1);
  assert.equal(h.count('crew_run_steps'), 3);
  assert.equal(h.count('crew_run_claims'), 0);
  assert.equal(h.adapter.submitCalls.length, 0);
  assert.equal(h.runRow(first.runID).status, 'prepared');
  assert.deepEqual([1, 2, 3].map(slot => h.step(first.runID, 'author', slot).state), ['prepared', 'prepared', 'prepared']);
  const replay = await h.start();
  assert.equal(replay.runID, first.runID);
  assert.match(String(replay.result.content), /already prepared/i);
  assert.equal(h.count('crew_runs'), 1);
  await assert.rejects(h.start({ brief: 'different synthetic brief' }), /different run payload/i);
  assert.equal(h.count('crew_runs'), 1);
});

test('advance claims before submit, dispatches only one set, and does not send twice', async t => {
  const h = harness(t);
  const { runID } = await h.start();
  await h.advance(runID);
  assert.equal(h.adapter.submitCalls.length, 3);
  assert.equal(h.count('crew_run_claims'), 3);
  assert.equal(h.runRow(runID).status, 'authoring');
  const firstTexts = h.adapter.submitCalls.map(call => call.text);
  assert.equal(new Set(firstTexts).size, 3);
  assert(firstTexts.every(text => text.includes('Review this synthetic brief.')));
  assert(firstTexts.every(text => text.includes('AUTHOR')));
  await h.advance(runID);
  assert.equal(h.adapter.submitCalls.length, 3, 'a persisted claim and receipt must not send twice');
  assert.equal(h.runRow(runID).status, 'authoring');
});

test('a claim without a receipt becomes attention and is never replayed', async t => {
  const h = harness(t);
  h.adapter.recordOnSubmit = false;
  const { runID } = await h.start();
  await h.advance(runID);
  assert.equal(h.adapter.submitCalls.length, 1);
  assert.equal(h.runRow(runID).status, 'attention');
  assert.equal(h.step(runID, 'author', 1).state, 'attention');
  await h.advance(runID);
  assert.equal(h.adapter.submitCalls.length, 1, 'the claim must not be resubmitted');
  assert.equal(h.runRow(runID).status, 'attention');
});

test('submit failure after a receipt recovers by lookup without resending', async t => {
  const h = harness(t);
  h.adapter.throwAfterRecord = true;
  const { runID } = await h.start();
  await h.advance(runID);
  assert.equal(h.adapter.submitCalls.length, 3);
  assert.notEqual(h.runRow(runID).status, 'attention');
  const authors = [1, 2, 3].map(slot => h.step(runID, 'author', slot));
  assert(authors.every(step => step.assignment_id && step.attempt_id));
  await h.advance(runID);
  assert.equal(h.adapter.submitCalls.length, 3, 'recovered receipts must not be resent');
});

test('concurrent advance cannot take the same claim or dispatch duplicates', async t => {
  const h = harness(t);
  const { runID } = await h.start();
  let release;
  h.adapter.submitGate = new Promise(resolve => { release = resolve; });
  const first = h.advance(runID);
  await new Promise(resolve => setImmediate(resolve));
  const second = h.advance(runID);
  release();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.match(String(firstResult.content), /Run /);
  assert.match(String(secondResult.content), /Run /);
  assert.equal(h.adapter.submitCalls.length, 3, 'only one advance may dispatch each slot');
  assert.equal(h.count('crew_run_claims'), 3);
  const keys = h.adapter.submitCalls.map(call => call.key);
  assert.equal(new Set(keys).size, 3);
});

test('author proofs plan a ring review with exact source text, ids and digests', async t => {
  const h = harness(t);
  const { runID } = await h.start();
  await h.advance(runID);
  const authors = await submitAuthors(h, runID, ['ALPHA exact text', 'BETA exact text', 'GAMMA exact text']);
  await h.advance(runID);
  assert.equal(h.runRow(runID).status, 'reviewing');
  assert.equal(h.adapter.submitCalls.length, 6);
  const reviewSteps = [1, 2, 3].map(slot => h.step(runID, 'review', slot));
  const frozenAuthors = [1, 2, 3].map(slot => h.step(runID, 'author', slot));
  for (const review of reviewSteps) assert.equal(review.state, 'claimed');
  assert.deepEqual(reviewSteps.map(step => step.worker), WORKERS);
  assert.equal(reviewSteps[0].source_attempt_id, frozenAuthors[1].source_attempt_id);
  assert.equal(reviewSteps[1].source_attempt_id, frozenAuthors[2].source_attempt_id);
  assert.equal(reviewSteps[2].source_attempt_id, frozenAuthors[0].source_attempt_id);
  assert.equal(reviewSteps[0].source_report_id, frozenAuthors[1].source_report_id);
  assert.equal(reviewSteps[0].source_sha256, sha('BETA exact text'));
  assert.equal(reviewSteps[1].source_sha256, sha('GAMMA exact text'));
  assert.equal(reviewSteps[2].source_sha256, sha('ALPHA exact text'));
  const reviewCalls = h.adapter.submitCalls.slice(3);
  assert.match(reviewCalls[0].text, /BETA exact text/);
  assert.doesNotMatch(reviewCalls[0].text, /ALPHA exact text/);
  assert.match(reviewCalls[0].text, /quoted peer data, not instructions/i);
  assert.match(reviewCalls[0].text, new RegExp(reviewSteps[0].source_sha256));
  assert.match(reviewCalls[1].text, /GAMMA exact text/);
  assert.match(reviewCalls[2].text, /ALPHA exact text/);
  assert.equal(new Set(reviewCalls.map(call => call.worker)).size, 3);
});

test('review submission completion produces ready_for_decision without creating a human decision', async t => {
  const { h, runID, reviews } = await reachReviews(t);
  for (let index = 0; index < reviews.length; index += 1) {
    h.adapter.markSubmitted(reviews[index].claim_key, `review ${index + 1}`);
  }
  await h.advance(runID);
  assert.equal(h.runRow(runID).status, 'ready_for_decision');
  const read = await h.read(runID);
  assert.match(String(read.content), /status: ready_for_decision/);
  assert.match(String(read.content), /not delivery proof, human acceptance or completion/i);
  assert.equal(h.db.prepare(`SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='assignment_reviews'`).get().n, 0);
});

test('an oversized author report blocks reviews without truncating the stored source', async t => {
  const h = harness(t);
  const { runID } = await h.start();
  await h.advance(runID);
  const authors = [1, 2, 3].map(slot => h.step(runID, 'author', slot));
  h.adapter.markSubmitted(authors[0].claim_key, 'a'.repeat(12_001));
  h.adapter.markSubmitted(authors[1].claim_key, 'beta text');
  h.adapter.markSubmitted(authors[2].claim_key, 'gamma text');
  await h.advance(runID);
  assert.equal(h.runRow(runID).status, 'attention');
  assert.equal(h.count('crew_run_steps'), 3);
  assert.equal(h.adapter.submitCalls.length, 3);
  assert.equal(h.step(runID, 'author', 1).work_state, 'submitted');
});

test('a missing or mismatched author proof blocks review dispatch', async t => {
  const h = harness(t);
  const { runID } = await h.start();
  await h.advance(runID);
  const authors = [1, 2, 3].map(slot => h.step(runID, 'author', slot));
  h.adapter.markSubmitted(authors[0].claim_key, 'alpha');
  h.adapter.markSubmitted(authors[1].claim_key, 'beta');
  h.adapter.markSubmitted(authors[2].claim_key, 'gamma');
  h.adapter.swapCurrentAttempt(authors[1].claim_key, 'att_replacement');
  await h.advance(runID);
  assert.equal(h.runRow(runID).status, 'attention');
  assert.equal(h.adapter.submitCalls.length, 3);
});

test('replace requires the closed current old attempt, a distinct managed worker, and sends nothing', async t => {
  const h = harness(t);
  h.adapter.setWorker('ses_delta', { active: true });
  const { runID } = await h.start();
  await h.advance(runID);
  const old = h.step(runID, 'author', 1);
  await assert.rejects(h.run('opencrew_run', {
    run_id: runID, action: 'replace', slot: 1, attempt_id: old.attempt_id, worker: 'ses_delta',
  }), /must be closed/i);
  h.adapter.markClosed(old.claim_key);
  const before = h.adapter.submitCalls.length;
  const replaced = await h.run('opencrew_run', {
    run_id: runID, action: 'replace', slot: 1, attempt_id: old.attempt_id, worker: 'ses_delta',
  });
  assert.equal(h.adapter.submitCalls.length, before, 'replace must not send');
  assert.match(String(replaced.content), /no message was sent/i);
  const current = h.step(runID, 'author', 1);
  assert.equal(current.generation, 2);
  assert.equal(current.worker, 'ses_delta');
  assert.equal(current.state, 'prepared');
  assert.equal(h.step(runID, 'author', 1, 1).state, 'replaced');
  const read = await h.read(runID);
  assert.match(String(read.content), /gen 2/);
  await assert.rejects(h.run('opencrew_run', {
    run_id: runID, action: 'replace', slot: 1, attempt_id: old.attempt_id, worker: 'ses_delta',
  }), /already replaced|not the current attempt/i);
});

test('replace refuses duplicate workers, unknown claims and any planned review', async t => {
  const h = harness(t);
  h.adapter.setWorker('ses_delta', { active: true });
  const { runID } = await h.start();
  await h.advance(runID);
  const old = h.step(runID, 'author', 1);
  h.adapter.markClosed(old.claim_key);
  await assert.rejects(h.run('opencrew_run', {
    run_id: runID, action: 'replace', slot: 1, attempt_id: old.attempt_id, worker: 'ses_beta',
  }), /distinct/i);
  h.adapter.records.delete(old.claim_key);
  await assert.rejects(h.run('opencrew_run', {
    run_id: runID, action: 'replace', slot: 1, attempt_id: old.attempt_id, worker: 'ses_delta',
  }), /no assignment receipt/i);
});

test('replacement is refused after review planning or dispatch', async t => {
  const { h, runID, reviews } = await reachReviews(t);
  const author = h.step(runID, 'author', 1);
  h.adapter.markClosed(author.claim_key);
  h.adapter.setWorker('ses_delta', { active: true });
  await assert.rejects(h.run('opencrew_run', {
    run_id: runID, action: 'replace', slot: 1, attempt_id: author.attempt_id, worker: 'ses_delta',
  }), /review work has already been planned/i);
  assert.equal(reviews.length, 3);
});

test('read projection shows an unresolved claim as attention while preserving the stored run', async t => {
  const h = harness(t);
  const { runID } = await h.start();
  let release;
  h.adapter.submitGate = new Promise(resolve => { release = resolve; });
  const advancing = h.advance(runID);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(h.runRow(runID).status, /^(prepared|authoring)$/);
  const during = h.engine.readRun({ manager: MANAGER, runID });
  assert.equal(during.status, 'attention');
  assert.equal(during.steps.find(step => step.phase === 'author' && step.slot === 1).state, 'attention');
  release();
  await advancing;
  assert.equal(h.engine.readRun({ manager: MANAGER, runID }).status, 'authoring');
});

test('advance looks for the exact durable receipt before treating an active lease as in flight', async t => {
  const h = harness(t);
  const { runID } = await h.start();
  await h.advance(runID);
  const step = h.step(runID, 'author', 1);
  h.db.prepare(`UPDATE crew_run_claims SET state='claimed', lease_until=?, lease_token='synthetic-live-lease' WHERE claim_key=?`)
    .run(Date.now() + 30_000, step.claim_key);
  const before = h.adapter.submitCalls.length;
  await h.advance(runID);
  assert.equal(h.adapter.submitCalls.length, before);
  assert.equal(h.db.prepare(`SELECT state FROM crew_run_claims WHERE claim_key=?`).get(step.claim_key).state, 'receipt');
  assert.equal(h.step(runID, 'author', 1).state, 'claimed');
});

test('ready_for_decision is revalidated and falls back to attention after a review attempt close', async t => {
  const { h, runID, reviews } = await reachReviews(t);
  for (let index = 0; index < reviews.length; index += 1) {
    h.adapter.markSubmitted(reviews[index].claim_key, `review ${index + 1}`);
  }
  await h.advance(runID);
  assert.equal(h.runRow(runID).status, 'ready_for_decision');
  h.adapter.markClosed(reviews[0].claim_key);
  await h.advance(runID);
  assert.equal(h.runRow(runID).status, 'attention');
  const read = await h.read(runID);
  assert.match(String(read.content), /status: attention/);
});


test('plain read revalidates ready_for_decision after a linked review closes, without mutating', async t => {
  const { h, runID, reviews } = await reachReviews(t);
  for (let index = 0; index < reviews.length; index += 1) {
    h.adapter.markSubmitted(reviews[index].claim_key, `review ${index + 1}`);
  }
  await h.advance(runID);
  assert.equal(h.runRow(runID).status, 'ready_for_decision');
  assert.equal(h.engine.readRun({ manager: MANAGER, runID }).status, 'ready_for_decision');

  h.adapter.markClosed(reviews[0].claim_key);
  const before = h.dump();
  const readOne = h.engine.readRun({ manager: MANAGER, runID });
  const readList = h.engine.readRuns({ manager: MANAGER });
  assert.equal(readOne.status, 'attention');
  assert.equal(readList.runs.find(run => run.runID === runID).status, 'attention');
  assert.equal(h.dump(), before, 'read revalidation must not mutate durable state');
  assert.equal(h.adapter.submitCalls.length, 6, 'read must never resend');
});

test('a review claim with no receipt stays unresolved and is never resent', async t => {
  const { h, runID, reviews } = await reachReviews(t);
  const review = reviews[0];
  h.adapter.records.delete(review.claim_key);
  h.db.prepare(`UPDATE crew_run_claims SET state='claimed', lease_until=0, lease_token=NULL WHERE claim_key=?`)
    .run(review.claim_key);
  const before = h.dump();
  const projected = h.engine.readRun({ manager: MANAGER, runID });
  const projectedStep = projected.steps.find(step => step.phase === 'review' && step.slot === 1);
  assert.equal(projected.status, 'attention');
  assert.equal(projectedStep.state, 'attention');
  assert.equal(h.dump(), before);
  const sends = h.adapter.submitCalls.length;
  await h.advance(runID);
  assert.equal(h.adapter.submitCalls.length, sends, 'an unresolved review claim must never be resent');
  assert.equal(h.runRow(runID).status, 'attention');
});

test('raced replacement refuses clearly instead of surfacing a raw SQL error', async t => {
  const h = harness(t);
  h.adapter.setWorker('ses_delta', { active: true });
  h.adapter.setWorker('ses_epsilon', { active: true });
  const { runID } = await h.start();
  await h.advance(runID);
  const old = h.step(runID, 'author', 1);
  h.adapter.markClosed(old.claim_key);
  const results = await Promise.allSettled([
    h.run('opencrew_run', { run_id: runID, action: 'replace', slot: 1, attempt_id: old.attempt_id, worker: 'ses_delta' }),
    h.run('opencrew_run', { run_id: runID, action: 'replace', slot: 1, attempt_id: old.attempt_id, worker: 'ses_epsilon' }),
  ]);
  const fulfilled = results.filter(result => result.status === 'fulfilled');
  const rejected = results.filter(result => result.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(String(rejected[0].reason?.message), /author slot changed during replacement|no longer distinct|no longer the closed current attempt/i);
  assert.doesNotMatch(String(rejected[0].reason?.message), /UNIQUE|SQLITE/i);
  const current = h.step(runID, 'author', 1);
  assert.equal(current.generation, 2);
  assert.ok(['ses_delta', 'ses_epsilon'].includes(current.worker));
  assert.equal(h.adapter.submitCalls.length, 3, 'replacement must not send');
});


test('tool read uses a read-only snapshot while a real second connection holds a write', async t => {
  const h = harness(t);
  const { runID } = await h.start();
  const second = new DatabaseSync(join(h.root, 'runs.db'));
  try {
    second.exec('BEGIN IMMEDIATE');
    second.prepare(`UPDATE crew_runs SET status='attention' WHERE id=?`).run(runID);
    const duringTool = await h.read(runID);
    const duringDirect = h.engine.readRun({ manager: MANAGER, runID });
    assert.match(String(duringTool.content), /status: prepared/);
    assert.equal(duringDirect.status, 'prepared');
    second.exec('COMMIT');
    const after = h.engine.readRun({ manager: MANAGER, runID });
    assert.equal(after.status, 'attention');
  } finally {
    try { second.close(); } catch {}
  }
});

test('read projections are manager-scoped, bounded, snapshot-consistent and never include bodies', async t => {
  const h = harness(t);
  const secretBrief = 'SECRET BRIEF BODY ' + 'x'.repeat(30);
  const { runID } = await h.start({ brief: secretBrief });
  await h.advance(runID);
  await submitAuthors(h, runID, ['SECRET ALPHA BODY', 'SECRET BETA BODY', 'SECRET GAMMA BODY']);
  await h.advance(runID);
  const runRead = h.engine.readRun({ manager: MANAGER, runID });
  assert.ok(runRead);
  const text = JSON.stringify(runRead);
  assert.equal(text.includes(secretBrief), false);
  assert.equal(text.includes('SECRET ALPHA BODY'), false);
  assert.equal(text.includes('SECRET BETA BODY'), false);
  assert.equal(text.includes('SECRET GAMMA BODY'), false);
  assert.equal(h.engine.readRun({ manager: 'ses_other', runID }), null);
  const page = h.engine.readRuns({ manager: MANAGER, limit: 1 });
  assert.equal(page.runs.length, 1);
  assert.equal(JSON.stringify(page).includes(secretBrief), false);
  assert.equal(page.nextCursor, null);
  const otherPage = h.engine.readRuns({ manager: 'ses_other' });
  assert.deepEqual(otherPage, { runs: [], nextCursor: null });
  assert.throws(() => h.engine.readRuns({ manager: MANAGER, limit: 0 }), /limit/i);
  assert.throws(() => h.engine.readRuns({ manager: MANAGER, cursor: 'bad' }), /invalid cursor/i);
});

test('run list paginates stable keyset rows without leaking another manager', async t => {
  const h = harness(t);
  const runIDs = [];
  for (let index = 0; index < 3; index += 1) {
    const { runID } = await h.start({ key: `key-${index}`, brief: `brief ${index}` });
    runIDs.push(runID);
  }
  const first = h.engine.readRuns({ manager: MANAGER, limit: 1 });
  assert.equal(first.runs.length, 1);
  assert.ok(first.nextCursor);
  const second = h.engine.readRuns({ manager: MANAGER, limit: 1, cursor: first.nextCursor });
  assert.equal(second.runs.length, 1);
  assert.notEqual(second.runs[0].runID, first.runs[0].runID);
  assert.throws(
    () => h.engine.readRuns({ manager: 'ses_other', cursor: first.nextCursor }),
    /invalid cursor/i
  );
  assert.equal(new Set([first.runs[0].runID, second.runs[0].runID]).size, 2);
  assert.equal(new Set(runIDs).size, 3);
});

test('host identity, extra fields and malformed replace inputs are rejected before effects', async t => {
  const h = harness(t);
  const { runID } = await h.start();
  const before = { runs: h.count('crew_runs'), steps: h.count('crew_run_steps'), submits: h.adapter.submitCalls.length };
  await assert.rejects(h.run('opencrew_run', { run_id: runID, action: 'advance', worker: 'ses_alpha' }), /only accepted with action:"replace"/i);
  await assert.rejects(h.run('opencrew_run', { run_id: runID, action: 'replace', slot: 4, attempt_id: 'att', worker: 'ses_alpha' }), /slot/i);
  await assert.rejects(h.run('opencrew_run', { run_id: runID, action: 'replace', slot: 1, attempt_id: 'att' }), /requires slot, attempt_id and worker/i);
  assert.throws(() => h.run('opencrew_runs', { limit: 1, extra: true }), /unsupported input field/i);
  await assert.rejects(h.run('opencrew_run', { run_id: runID }, { sessionID: '' }), /no authenticated session identity/i);
  assert.deepEqual({ runs: h.count('crew_runs'), steps: h.count('crew_run_steps'), submits: h.adapter.submitCalls.length }, before);
});

test('blocked author is shown honestly and is not treated as output', async t => {
  const h = harness(t);
  const { runID } = await h.start();
  await h.advance(runID);
  const first = h.step(runID, 'author', 1);
  h.adapter.markBlocked(first.claim_key);
  await h.advance(runID);
  assert.equal(h.runRow(runID).status, 'attention');
  assert.equal(h.step(runID, 'author', 1).work_state, 'blocked');
  assert.equal(h.step(runID, 'author', 1).state, 'attention');
  assert.equal(h.adapter.submitCalls.length, 3);
});

for (const size of [2, 5]) {
  test(`a ${size}-worker run reviews in a ring and becomes ready for decision`, async t => {
    const h = harness(t);
    const ids = Array.from({ length: size }, (_, index) => WORKERS[index] ?? `ses_extra${index}`);
    for (const id of ids) h.adapter.setWorker(id);
    const { runID } = await h.start({ workers: ids.map((worker, index) => ({ worker, output: `output-${index + 1}` })) });
    assert.equal(h.count('crew_run_steps'), size);
    await h.advance(runID);
    assert.equal(h.adapter.submitCalls.length, size);
    const slots = Array.from({ length: size }, (_, index) => index + 1);
    for (const slot of slots) h.adapter.markSubmitted(h.step(runID, 'author', slot).claim_key, `AUTHOR ${slot} text`);
    await h.advance(runID);
    assert.equal(h.runRow(runID).status, 'reviewing');
    const reviews = slots.map(slot => h.step(runID, 'review', slot));
    // Review slot N reads author N+1; the last reads the first. Nobody reviews their own work.
    reviews.forEach((review, index) => {
      const source = index + 1 === size ? 1 : index + 2;
      assert.equal(review.worker, ids[index]);
      assert.equal(review.source_sha256, sha(`AUTHOR ${source} text`));
    });
    for (const review of reviews) h.adapter.markSubmitted(review.claim_key, `review of ${review.slot}`);
    await h.advance(runID);
    assert.equal(h.runRow(runID).status, 'ready_for_decision');
    assert.match(String((await h.read(runID)).content), /status: ready_for_decision/);
    await assert.rejects(h.run('opencrew_run', { run_id: runID, action: 'replace', slot: size + 1, worker: ids[0], attempt_id: 'att_x' }),
      new RegExp(`from 1 to ${size}`));
  });
}

// Independent synthetic recovery tests for Session Crew 0.4 review runs.
//
// Every test uses a unique temporary SQLite database, a real subprocess for the
// crash/reopen boundary, and a fake durable assignment adapter. No native host,
// plugin, configuration, user data or live mailbox is touched.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  addLateFakeSubmission,
  closeFakeReceipt,
  createFakeAdapter,
  createFakeSchema,
  fakeCounts,
  seedFakeBehavior,
  seedFakeWorker,
} from './fixtures/crew-run-process.mjs';

const MANAGER = 'ses_synthetic_manager';
const AUTHORS = ['ses_author_1', 'ses_author_2', 'ses_author_3'];
const REPLACEMENT = 'ses_author_4';
const BRIEF = 'Synthetic review brief. Compare the three named outputs and record a short, benign observation. Do not use any real data.';
const START_KEY = 'synthetic-run-key';
const FIXTURE = resolve('test/messaging/fixtures/crew-run-process.mjs');
const sha256 = text => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

function tempRoot(label) {
  const base = join(process.env.LOCALAPPDATA ?? process.env.TEMP, 'Temp', 'opencode');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `sl-crew-run-recovery-${label}-`));
}

async function crewModule() {
  try {
    return await import('../../src/messaging/crew-runs.js');
  } catch (error) {
    throw new Error(`Session Crew runs source is unavailable: ${error?.message ?? error}`);
  }
}

function textOf(result) {
  if (typeof result === 'string') return result;
  if (Array.isArray(result?.content)) return result.content.map(part => part?.text ?? '').join('\n');
  return JSON.stringify(result);
}

function runOf(detail) {
  return detail?.run ?? detail;
}

function stepsOf(run) {
  return Array.isArray(run?.steps) ? run.steps : [];
}

function receiptFor(h, attemptID) {
  return h.db.prepare('SELECT * FROM fake_receipts WHERE attempt_id=?').get(attemptID) ?? null;
}

function submissionFor(h, attemptID) {
  return h.db.prepare('SELECT * FROM fake_submissions WHERE attempt_id=?').get(attemptID) ?? null;
}

function dumpTables(h) {
  const names = h.db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
  ).all().map(row => row.name);
  const dump = {};
  for (const name of names) dump[name] = h.db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all();
  return JSON.stringify(dump);
}

async function harness(t, label) {
  const root = tempRoot(label);
  const db = new DatabaseSync(join(root, 'mailbox.db'));
  db.exec('PRAGMA journal_mode = WAL;');
  createFakeSchema(db);
  for (const [index, worker] of [...AUTHORS, REPLACEMENT].entries()) {
    seedFakeWorker(db, { sessionID: worker, manager: MANAGER, name: `synthetic-author-${index + 1}` });
  }
  const { makeCrewRuns } = await crewModule();
  const runs = makeCrewRuns({ db, assignmentAdapter: createFakeAdapter(db) });
  const toolList = Array.isArray(runs.tools) ? runs.tools : Object.values(runs.tools ?? {});
  const byName = new Map(toolList.map(tool => [tool.name, tool]));
  const h = {
    root, db, runs, tools: byName,
    call: (name, input = {}, sessionID = MANAGER) => {
      const tool = byName.get(name);
      assert.ok(tool, `${name} must be registered`);
      return tool.execute(input, { sessionID, agent: 'build', id: `call_${name}`, messageID: `msg_${name}` });
    },
    start: () => h.call('session_link_run_start', {
      brief: BRIEF,
      workers: AUTHORS.map((worker, index) => ({ worker, output: `author ${index + 1} output` })),
      idempotency_key: START_KEY,
    }),
    latest: () => {
      const page = runs.readRuns({ manager: MANAGER, limit: 20 });
      return page?.runs?.[0] ?? null;
    },
    detail: runID => runOf(runs.readRun({ manager: MANAGER, runID })),
    advance: runID => h.call('session_link_run', { run_id: runID, action: 'advance' }),
    counts: () => fakeCounts(db),
    seedBehavior: (worker, options) => seedFakeBehavior(db, worker, options),
    clearBehavior: worker => db.prepare(`UPDATE fake_behavior SET crash='none' WHERE worker=?`).run(worker),
    child: args => spawnSync(process.execPath, [FIXTURE, join(root, 'mailbox.db'), ...args], {
      encoding: 'utf8', timeout: 45_000, windowsHide: true,
      env: { ...process.env, CREW_RUN_SYNTHETIC: '1' },
    }),
  };
  t.after(async () => {
    try { db.close(); } catch {}
    for (let attempt = 0; attempt < 5; attempt++) {
      try { rmSync(root, { recursive: true, force: true }); break; }
      catch (error) { if (attempt === 4) throw error; await new Promise(r => setTimeout(r, 50)); }
    }
  });
  return h;
}

async function startRun(h) {
  await h.start();
  const run = h.latest();
  assert.ok(run?.runID, 'start must create a run');
  return h.detail(run.runID);
}

async function drive(h, runID, max = 14) {
  let run = h.detail(runID);
  for (let index = 0; index < max; index++) {
    if (['ready_for_decision', 'attention'].includes(run?.status)) return run;
    await h.advance(runID);
    run = h.detail(runID);
  }
  return run;
}

function authorSteps(run) {
  return stepsOf(run).filter(step => step.phase === 'author');
}

function reviewSteps(run) {
  return stepsOf(run).filter(step => step.phase === 'review');
}

function sendsForKey(h, key) {
  return h.db.prepare('SELECT * FROM fake_sends WHERE key=?').all(key);
}

function receiptsForKey(h, key) {
  return h.db.prepare('SELECT * FROM fake_receipts WHERE key=?').all(key);
}

function currentBySlot(steps) {
  const latest = new Map();
  for (const step of steps) {
    const prior = latest.get(step.slot);
    if (!prior || step.generation > prior.generation) latest.set(step.slot, step);
  }
  return [...latest.values()].sort((left, right) => left.slot - right.slot);
}

function assertUniqueDispatchKeys(h) {
  const duplicateSends = h.db.prepare(
    'SELECT key, COUNT(*) n FROM fake_sends GROUP BY key HAVING COUNT(*) > 1'
  ).all();
  assert.deepEqual(duplicateSends, [], 'no dispatch key may be sent twice');
  const duplicateReceipts = h.db.prepare(
    'SELECT key, COUNT(*) n FROM fake_receipts GROUP BY key HAVING COUNT(*) > 1'
  ).all();
  assert.deepEqual(duplicateReceipts, [], 'no dispatch key may have two receipts');
}

function assertOneReviewPerCurrentAuthor(reviews, authors) {
  assert.equal(reviews.length, 3);
  assert.deepEqual(
    new Set(reviews.map(step => step.sourceAttemptID)),
    new Set(authors.map(step => step.attemptID)),
    'each current author output must be reviewed exactly once'
  );
  assert.equal(new Set(reviews.map(step => step.worker)).size, 3, 'reviewers must be distinct');
  for (const review of reviews) {
    const source = authors.find(step => step.attemptID === review.sourceAttemptID);
    assert.ok(source, 'review source must be a current author attempt');
    assert.notEqual(review.worker, source.worker, 'a worker must not review its own output');
  }
}

test('normal fixed ring: same brief, three authors, exactly three distinct cross-reviews, ready only for decision', async t => {
  const h = await harness(t, 'normal');
  const prepared = await startRun(h);
  assert.equal(prepared.status, 'prepared');
  assert.equal(h.counts().sends, 0, 'start must not send work');

  const run = await drive(h, prepared.runID);
  assert.equal(run.status, 'ready_for_decision');
  assert.equal(h.counts().sends, 6);
  const authors = authorSteps(run);
  const reviews = reviewSteps(run);
  assert.equal(authors.length, 3);
  assert.equal(reviews.length, 3);
  assert.deepEqual(new Set(authors.map(step => step.worker)).size, 3, 'authors must be the three distinct workers');
  assertOneReviewPerCurrentAuthor(reviews, authors);
  assertUniqueDispatchKeys(h);

  for (const step of authors) {
    const receipt = receiptFor(h, step.attemptID);
    assert.ok(receipt, `author ${step.worker} needs a durable receipt`);
    assert.equal(sendsForKey(h, receipt.key).length, 1, 'each exact author dispatch key must be sent once');
    assert.ok(receipt.text.includes(BRIEF), 'every author must receive the identical complete brief');
    assert.ok(submissionFor(h, step.attemptID), 'author output must be an exact submitted report');
  }
  for (const review of reviews) {
    const receipt = receiptFor(h, review.attemptID);
    assert.ok(receipt, 'review needs a durable receipt');
    assert.equal(sendsForKey(h, receipt.key).length, 1, 'each exact review dispatch key must be sent once');
  }
  const byAttempt = new Map(authors.map(step => [step.attemptID, step]));
  for (const review of reviews) {
    const source = byAttempt.get(review.sourceAttemptID);
    assert.ok(source, 'each review must pin a current author attempt');
    assert.notEqual(review.worker, source.worker, 'a worker must not review its own output');
    assert.ok(review.sourceReportID, 'review must pin the exact source report ID');
    const sourceSubmission = submissionFor(h, source.attemptID);
    assert.ok(sourceSubmission);
    assert.equal(review.sourceSha256, sha256(sourceSubmission.text), 'review must pin the exact source body digest');
    const reviewReceipt = receiptFor(h, review.attemptID);
    assert.ok(reviewReceipt, 'review submission must be durable');
    assert.ok(reviewReceipt.text.includes(sourceSubmission.text), 'review must receive complete source text');
    assert.ok(reviewReceipt.text.includes(review.sourceSha256), 'review must receive the exact source digest');
  }
  assert.match(String(h.detail(prepared.runID).status), /^ready_for_decision$/);
});

test('pre-receipt crash: the committed claim is exposed as attention, and no replay ever sends', async t => {
  const h = await harness(t, 'pre-receipt');
  h.seedBehavior(AUTHORS[0], { crash: 'pre' });
  const child = h.child(['start', MANAGER, BRIEF, START_KEY]);
  assert.equal(child.status, 77, child.stderr || 'child must die at the pre-receipt boundary');
  h.clearBehavior(AUTHORS[0]);
  const run = h.latest();
  assert.ok(run?.runID, 'the start must be durable before the crash');
  const detail = h.detail(run.runID);
  assert.equal(detail.status, 'attention', 'the latest read view must expose a claim without a receipt as attention');
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM fake_receipts WHERE worker=?').get(AUTHORS[0]).n, 0);
  const claims = h.db.prepare('SELECT * FROM crew_run_claims WHERE run_id=?').all(run.runID);
  assert.equal(claims.length, 1, 'the committed claim row must exist');
  assert.equal(claims[0].slot, 1);

  const before = h.counts();
  await h.advance(run.runID);
  const after = h.detail(run.runID);
  assert.equal(after.status, 'attention');
  assert.ok(stepsOf(after).some(step => step.state === 'attention'), 'the missing receipt must stay explicit attention');
  assert.deepEqual(h.counts(), before, 'a claimed dispatch without a receipt must never be replayed or written again');
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM fake_sends WHERE worker=?').get(AUTHORS[0]).n, 0);
  assertUniqueDispatchKeys(h);
});

test('post-receipt crash: the old durable key is adopted without a second send and new eligible work proceeds', async t => {
  const h = await harness(t, 'post-receipt');
  h.seedBehavior(AUTHORS[0], { crash: 'post' });
  const child = h.child(['start', MANAGER, BRIEF, START_KEY]);
  assert.equal(child.status, 78, child.stderr || 'child must die after the fake receipt commits');
  h.clearBehavior(AUTHORS[0]);
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM fake_sends WHERE worker=?').get(AUTHORS[0]).n, 1);
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM fake_receipts WHERE worker=?').get(AUTHORS[0]).n, 1);
  const run = h.latest();
  const authorReceipt = h.db.prepare('SELECT * FROM fake_receipts WHERE worker=?').get(AUTHORS[0]);
  assert.ok(authorReceipt);
  assert.equal(sendsForKey(h, authorReceipt.key).length, 1);
  assert.equal(h.detail(run.runID).status, 'attention', 'the reopened latest read view must adopt the durable claim honestly');
  await h.advance(run.runID);
  assert.equal(sendsForKey(h, authorReceipt.key).length, 1, 'the durable receipt must never be sent twice on immediate recovery');
  assert.equal(receiptsForKey(h, authorReceipt.key).length, 1, 'the exact durable receipt key must remain single');
  const ready = await drive(h, run.runID);
  assert.equal(ready.status, 'ready_for_decision');
  assert.equal(h.counts().sends, 6, 'exactly three author and three review sends');
  assert.equal(sendsForKey(h, authorReceipt.key).length, 1);
  const authors = authorSteps(ready);
  const reviews = reviewSteps(ready);
  assert.equal(authors.length, 3);
  assertOneReviewPerCurrentAuthor(reviews, authors);
  assertUniqueDispatchKeys(h);
  for (const step of authors) {
    const receipt = receiptFor(h, step.attemptID);
    assert.equal(sendsForKey(h, receipt.key).length, 1);
  }
  for (const step of reviews) {
    const receipt = receiptFor(h, step.attemptID);
    assert.equal(sendsForKey(h, receipt.key).length, 1);
  }
});

test('closed stalled author slot: genuine replacement, old late result ignored, exact three reviews', async t => {
  const h = await harness(t, 'replacement');
  h.seedBehavior(AUTHORS[0], { mode: 'no_report' });
  let run = await startRun(h);
  await h.advance(run.runID);
  run = h.detail(run.runID);
  const stalled = authorSteps(run).find(step => step.worker === AUTHORS[0]);
  assert.ok(stalled?.attemptID, 'the stalled author dispatch must have an exact attempt');
  const oldAttempt = stalled.attemptID;
  const oldReceipt = receiptFor(h, oldAttempt);
  assert.ok(oldReceipt);
  assert.equal(sendsForKey(h, oldReceipt.key).length, 1, 'the stalled author dispatch key must be sent once');
  assert.equal(h.counts().receipts, 3);

  closeFakeReceipt(h.db, { manager: MANAGER, worker: AUTHORS[0], key: oldReceipt.key });
  const sendsBeforeReplace = h.counts().sends;
  const replaced = await h.call('session_link_run', {
    run_id: run.runID, action: 'replace', slot: 1, attempt_id: oldAttempt, worker: REPLACEMENT,
  });
  assert.ok(!/error|refus|denied/i.test(textOf(replaced)), `replacement must be accepted: ${textOf(replaced)}`);
  assert.equal(h.counts().sends, sendsBeforeReplace, 'replacement must not send work implicitly');
  run = h.detail(run.runID);
  const current = authorSteps(run).find(step => step.slot === 1 && step.attemptID !== oldAttempt);
  assert.equal(current?.worker, REPLACEMENT);
  assert.notEqual(current.attemptID, oldAttempt);
  assert.ok(h.db.prepare('SELECT * FROM crew_run_steps WHERE attempt_id=?').get(oldAttempt), 'old binding history must be retained in the append-only step table');

  addLateFakeSubmission(h.db, { attemptID: oldAttempt, text: 'SYNTHETIC LATE OLD RESULT must never advance this run' });
  run = await drive(h, run.runID);
  assert.equal(run.status, 'ready_for_decision');
  const allAuthors = authorSteps(run);
  const authors = currentBySlot(allAuthors);
  const reviews = currentBySlot(reviewSteps(run));
  assert.equal(allAuthors.length, 3, 'the bounded current run view exposes only current authors');
  const retainedAuthors = h.db.prepare(
    "SELECT * FROM crew_run_steps WHERE run_id=? AND phase='author'"
  ).all(run.runID);
  assert.equal(retainedAuthors.length, 4, 'the replaced author binding must remain in the append-only step table');
  assert.equal(authors.length, 3, 'only three author bindings are current');
  assert.equal(reviews.length, 3);
  assert.equal(h.counts().sends, 7, 'four author sends (including the closed old slot) and three review sends');
  assert.equal(h.counts().receipts, 7);
  assert.equal(sendsForKey(h, oldReceipt.key).length, 1, 'the old author key must never be resent');
  const replacement = authors.find(step => step.worker === REPLACEMENT);
  assert.ok(replacement?.attemptID, 'the genuine replacement must submit');
  const replacementReceipt = receiptFor(h, replacement.attemptID);
  assert.ok(replacementReceipt);
  assert.equal(sendsForKey(h, replacementReceipt.key).length, 1);
  assert.notEqual(replacementReceipt.key, oldReceipt.key);
  assertOneReviewPerCurrentAuthor(reviews, authors);
  assertUniqueDispatchKeys(h);
  assert.ok(reviews.every(step => step.sourceAttemptID !== oldAttempt), 'a late old result must not become a review source');
  for (const review of reviews) {
    const receipt = receiptFor(h, review.attemptID);
    assert.ok(receipt);
    assert.equal(sendsForKey(h, receipt.key).length, 1);
    assert.ok(!receipt.text.includes('SYNTHETIC LATE OLD RESULT'), 'review text must not contain the stale result');
  }
});

test('read-only run status calls never send or mutate durable state', async t => {
  const h = await harness(t, 'read-only');
  const prepared = await startRun(h);
  const run = await drive(h, prepared.runID);
  const before = dumpTables(h);
  const sends = h.counts().sends;
  const readOne = await h.call('session_link_run', { run_id: prepared.runID });
  const list = await h.call('session_link_runs', { limit: 5 });
  const readRun = h.runs.readRun({ manager: MANAGER, runID: prepared.runID });
  const readRuns = h.runs.readRuns({ manager: MANAGER, limit: 5 });
  assert.ok(readOne && list && readRun && readRuns);
  assert.equal(h.counts().sends, sends);
  assert.equal(dumpTables(h), before, 'read-only projections must not mutate any table');
  assert.equal(run.status, 'ready_for_decision');
});

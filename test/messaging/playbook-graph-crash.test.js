// Independent checkpoint-7 fault-injection tests for the Session Crew
// playbook graph run controller's dispatch crash windows.
//
// This lane owns only this file and its synthetic child fixture
// (scripts/session-crew-playbook-graph-crash-fixture.mjs); no existing file
// is modified. Every case uses the REAL graph controller
// (createPlaybookGraphRuns), the REAL createAssignmentTools runAdapter and
// the REAL playbook library around one injected trusted synthetic host (fake
// session info, synthetic owned workers, a unique local SQLite mailbox under
// the approved temp root). No live OpenCode database, plugin, host, mailbox,
// profile, config, credential or evidence is touched, and no model or
// network is used.
//
// Each crash window is proven with a deterministic real Node child-process
// exit (process.exit at the exact point in the real control flow — not a
// thrown exception, not a mocked result, never a hand-seeded success):
//
//   after-claim  (exit 70) — after the controller's durable dispatch claim
//                            transaction commits, before the assignment
//                            adapter commits anything
//   after-commit (exit 71) — after the real assignment/attempt/outbox/mail
//                            commit inside runAdapter.submit, before the
//                            controller observes the receipt
//
// The parent then reads the complete durable state, restarts with a clean
// controller instance on the exact same run and verifies: a stale claim
// without a receipt becomes attention and is never resent; a committed
// exact receipt is recovered by original-attempt lookup with no delta or
// outbox replay; and a durable step is never confused with new unrelated
// work issued to the same worker session.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createPlaybookGraphRuns } from '../../src/messaging/playbooks/graph-runs.js';
import { createPlaybookLibrary } from '../../src/messaging/playbooks/library.js';
import { makeRunMode } from '../../src/messaging/run-mode.js';
import {
  BRIEF, DISPATCH_TABLE, EXIT_AFTER_CLAIM, EXIT_AFTER_COMMIT, INSTR_A,
  MANAGER, RUNS_TABLE, TEXT_A, TEXT_B, WORKER_A, WORKER_B,
  WORKER_BINDINGS, crashFixtureBase, createGraphHarness, initializeSyntheticMailbox,
  saveDefaultPlaybooks, seedSyntheticWorkers,
} from '../../scripts/session-crew-playbook-graph-crash-fixture.mjs';

const FIXTURE = fileURLToPath(new URL('../../scripts/session-crew-playbook-graph-crash-fixture.mjs', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const managerCall = Object.freeze({ sessionID: MANAGER });
const LEDGER_TABLES = Object.freeze(['assignments', 'assignment_attempts', 'assignment_outbox', 'assignment_reports', 'mail']);

const sha256Text = value => createHash('sha256').update(value, 'utf8').digest('hex');
const stepOf = (result, id) => result.steps.find(step => step.id === id);

function tempRoot(label) {
  const base = crashFixtureBase();
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `sl-pb-graph-crash-${label}-`));
}

function runChild(mode, dbPath, runID) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [FIXTURE, mode, dbPath, runID], {
      cwd: REPO_ROOT, stdio: ['ignore', 'ignore', 'pipe'], timeout: 15_000,
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', rejectRun);
    child.on('close', (code, signal) => resolveRun({ code, signal, stderr }));
  });
}

async function harness(t, label) {
  const root = tempRoot(label);
  const dbPath = join(root, 'mailbox.db');
  const db = new DatabaseSync(dbPath);
  initializeSyntheticMailbox(db);
  const runMode = makeRunMode(db, { initialize: true });
  runMode.set('active');
  seedSyntheticWorkers(db);
  const base = createGraphHarness(db, { crash: 'none', graphInitialize: true });
  await saveDefaultPlaybooks(base);

  let callSeq = 0;
  const call = (sessionID = MANAGER) => Object.freeze({
    sessionID, agent: 'build', id: `call_${++callSeq}`, messageID: `msg_${++callSeq}`,
  });
  const tools = new Map(base.assignment.tools.map(tool => [tool.name, tool]));
  const restarts = [];

  const h = {
    root, dbPath, db, ...base,
    prepare: (key = 'graph-crash-key') => base.runs.prepare({
      team: { id: 'crew', revision: 1 },
      workflow: { id: 'graph', revision: 1 },
      workers: WORKER_BINDINGS,
      idempotency_key: key,
      brief: BRIEF,
    }, managerCall),
    report: async (attemptID, text, sessionID) => {
      await tools.get('session_link_report')
        .execute({ attempt_id: attemptID, state: 'picked_up' }, call(sessionID));
      await tools.get('session_link_report')
        .execute({ attempt_id: attemptID, state: 'submitted', text }, call(sessionID));
    },
    // A clean controller restart: fresh library and controller instances on
    // the same committed database, with a counting adapter around the real
    // runAdapter so every submit key is observable.
    restart: () => {
      const reopened = new DatabaseSync(dbPath);
      restarts.push(reopened);
      const stack = createGraphHarness(reopened);
      const submits = [];
      const adapter = Object.freeze({
        checkWorkers: stack.assignment.runAdapter.checkWorkers,
        lookup: stack.assignment.runAdapter.lookup,
        submit: async (input, epoch, checkDispatch) => {
          submits.push(input.key);
          return stack.assignment.runAdapter.submit(input, epoch, checkDispatch);
        },
      });
      const library = createPlaybookLibrary({ db: reopened, resolveScope: stack.resolveScope });
      const runs = createPlaybookGraphRuns({
        db: reopened, library, resolveScope: stack.resolveScope, assignmentAdapter: adapter, runMode: stack.runMode,
      });
      return { runs, submits };
    },
    counts: () => ({
      runs: Number(db.prepare(`SELECT COUNT(*) n FROM ${RUNS_TABLE}`).get().n),
      dispatch: Number(db.prepare(`SELECT COUNT(*) n FROM ${DISPATCH_TABLE}`).get().n),
      assignments: Number(db.prepare(`SELECT COUNT(*) n FROM assignments`).get().n),
      attempts: Number(db.prepare(`SELECT COUNT(*) n FROM assignment_attempts`).get().n),
      outbox: Number(db.prepare(`SELECT COUNT(*) n FROM assignment_outbox`).get().n),
      mail: Number(db.prepare(`SELECT COUNT(*) n FROM mail`).get().n),
    }),
    claimFor: (runID, stepID) => db.prepare(
      `SELECT * FROM ${DISPATCH_TABLE} WHERE run_id=? AND step_id=?`
    ).get(runID, stepID) ?? null,
    attemptForKey: key => db.prepare(
      `SELECT * FROM assignment_attempts WHERE manager_session=? AND idempotency_source='run' AND idempotency_key=?`
    ).get(MANAGER, key) ?? null,
    outboxForAttempt: attemptID => db.prepare(
      `SELECT * FROM assignment_outbox WHERE attempt_id=?`
    ).get(attemptID) ?? null,
    mailRow: id => db.prepare(`SELECT * FROM mail WHERE id=?`).get(id) ?? null,
    ledger: () => {
      const snapshot = {};
      for (const table of LEDGER_TABLES) {
        snapshot[table] = new Set(
          db.prepare(`SELECT * FROM ${table} ORDER BY id`).all().map(row => JSON.stringify(row)),
        );
      }
      return snapshot;
    },
  };

  t.after(async () => {
    for (const reopened of restarts) reopened.close();
    try { db.close(); } catch { /* already closed */ }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try { rmSync(root, { recursive: true, force: true }); break; }
      catch (error) { if (attempt === 4) throw error; await new Promise(wait => setTimeout(wait, 50)); }
    }
  });
  return h;
}

// Every pre-existing durable ledger row must survive unchanged; the only new
// rows allowed are the exact fresh dispatches for the listed reserved keys,
// each with its own single assignment, outbox row and mail row.
function assertLedgerStable(h, before, { newAttemptKeys = [] } = {}) {
  for (const table of LEDGER_TABLES) {
    const current = new Set(
      h.db.prepare(`SELECT * FROM ${table} ORDER BY id`).all().map(row => JSON.stringify(row)),
    );
    for (const serialized of before[table]) {
      assert.ok(current.has(serialized), `${table} row changed or vanished: ${serialized.slice(0, 160)}`);
    }
  }
  const newRows = table => h.db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()
    .map(row => JSON.stringify(row))
    .filter(serialized => !before[table].has(serialized))
    .map(serialized => JSON.parse(serialized));
  const newAttempts = newRows('assignment_attempts');
  assert.deepEqual(newAttempts.map(row => row.idempotency_key), newAttemptKeys,
    'the only new assignment attempts are the exact fresh dispatches');
  assert.ok(newAttempts.every(row => row.idempotency_source === 'run'));
  const newAttemptIDs = new Set(newAttempts.map(row => row.id));
  const newAssignments = newRows('assignments');
  assert.ok(newAssignments.every(row => newAttemptIDs.has(row.current_attempt_id)),
    'every new assignment belongs to a new fresh attempt');
  const newOutbox = newRows('assignment_outbox');
  assert.ok(newOutbox.every(row => newAttemptIDs.has(row.attempt_id)),
    'every new outbox row belongs to a new fresh attempt');
  const newMailIds = new Set(newOutbox.map(row => row.mail_id));
  const newMail = newRows('mail');
  assert.ok(newMail.every(row => newMailIds.has(row.id)),
    'every new mail row is the exact admission mail of a new fresh attempt');
  assert.equal(newAssignments.length, newAttemptKeys.length);
  assert.equal(newOutbox.length, newAttemptKeys.length);
  assert.equal(newMail.length, newAttemptKeys.length);
}

// Wait until the durable claim lease recorded by the crashed child is stale.
// The lease deadline is read from the committed claim row, so the wait is
// derived from durable state, not from a guessed duration.
async function waitPastLease(leaseUntil) {
  const remaining = Number(leaseUntil) - Date.now() + 500;
  if (remaining > 0) await new Promise(wait => setTimeout(wait, remaining));
  assert.ok(Date.now() > Number(leaseUntil), 'the durable claim lease is stale before the restart advance');
}

test('control: the same child process without a crash point records the receipt itself', async t => {
  const h = await harness(t, 'control');
  const prepared = await h.prepare('control-key');
  assert.match(prepared.runID, /^pbgraph_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepEqual(h.counts(), { runs: 1, dispatch: 0, assignments: 0, attempts: 0, outbox: 0, mail: 0 });

  const done = await runChild('none', h.dbPath, prepared.runID);
  assert.equal(done.code, 0, `child stderr: ${done.stderr}`);
  assert.equal(done.signal, null);

  // The child's own controller observed and recorded the receipt: this is the
  // distinct control both crash windows are measured against.
  const claim = h.claimFor(prepared.runID, 'draft-a');
  assert.equal(claim.state, 'receipt');
  assert.ok(claim.assignment_id && claim.attempt_id);
  assert.equal(claim.claim_key, `run_${prepared.runID}:draft-a`);
  assert.equal(claim.admission_state, 'admitted');
  const attempt = h.attemptForKey(`run_${prepared.runID}:draft-a`);
  assert.equal(attempt.id, claim.attempt_id);
  assert.equal(attempt.text, claim.body, 'the dispatched task bytes equal the frozen claim body');
  assert.deepEqual(h.counts(), { runs: 1, dispatch: 1, assignments: 1, attempts: 1, outbox: 1, mail: 1 });

  const restarted = h.restart();
  const observed = await restarted.runs.read({ run_id: prepared.runID }, managerCall);
  assert.equal(stepOf(observed, 'draft-a').dispatch.status, 'admitted');
  assert.equal(stepOf(observed, 'draft-a').dispatch.attemptID, claim.attempt_id);
  assert.equal(observed.advanced, null);

  const next = await restarted.runs.advance({ run_id: prepared.runID }, managerCall);
  assert.equal(next.advanced, 'draft-b');
  assert.deepEqual(restarted.submits, [`run_${prepared.runID}:draft-b`]);
  assert.equal(stepOf(next, 'publish').dispatch.claimed, false);
});

test('child refuses foreign fixture paths, missing mailboxes, and linked mailbox files before opening SQLite', async t => {
  const base = crashFixtureBase();
  mkdirSync(base, { recursive: true });
  const outside = mkdtempSync(join(base, 'not-a-crash-fixture-'));
  const inside = tempRoot('fence');
  t.after(() => { rmSync(inside, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  const outsideDb = join(outside, 'mailbox.db');
  const insideDb = join(inside, 'mailbox.db');
  const sample = Buffer.from('Synthetic sentinel; SQLite must never open it.');
  const runID = 'pbgraph_00000000-0000-0000-0000-000000000000';
  writeFileSync(outsideDb, sample, { flag: 'wx' });
  assert.equal((await runChild('none', outsideDb, runID)).code, 64);
  assert.equal((await runChild('none', insideDb, runID)).code, 64);
  assert.equal(existsSync(insideDb), false);
  linkSync(outsideDb, insideDb);
  assert.equal((await runChild('none', insideDb, runID)).code, 64);
  assert.deepEqual(readFileSync(outsideDb), sample);
  assert.deepEqual(readFileSync(insideDb), sample);
});

test('a hard exit after the durable claim but before the assignment commit leaves a stale claim that becomes attention, never a resend', async t => {
  const h = await harness(t, 'after-claim');
  const { runID } = await h.prepare('crash-a-key');
  const claimKey = `run_${runID}:draft-a`;

  const crashed = await runChild('after-claim', h.dbPath, runID);
  assert.equal(crashed.code, EXIT_AFTER_CLAIM, `child stderr: ${crashed.stderr}`);
  assert.equal(crashed.signal, null);

  // Complete durable state at the crash point: the controller's claim
  // transaction committed, and nothing else exists.
  const claim = h.claimFor(runID, 'draft-a');
  assert.equal(claim.state, 'claimed');
  assert.equal(claim.claim_key, claimKey);
  assert.equal(claim.body_sha256, sha256Text(claim.body), 'the exact initial generation is committed with its hash');
  assert.ok(claim.body.includes(INSTR_A) && claim.body.includes(BRIEF));
  assert.equal(claim.assignment_id, null);
  assert.equal(h.attemptForKey(claimKey), null, 'no assignment, attempt, outbox or mail was committed');
  assert.deepEqual(h.counts(), { runs: 1, dispatch: 1, assignments: 0, attempts: 0, outbox: 0, mail: 0 });

  // Issue new unrelated work for the same worker session through the real
  // adapter, after the crash: the durable crashed step must never be
  // reconciled with, or resent because of, that unrelated task.
  const unrelated = await h.assignment.runAdapter.submit(
    { manager: MANAGER, worker: WORKER_A, key: 'run_unrelated_same_worker_a', text: 'SYNTHETIC unrelated same-worker task A.' },
    h.runMode.begin(),
  );
  assert.ok(unrelated.assignmentID && unrelated.attemptID);
  assert.equal(h.assignment.runAdapter.lookup(
    { manager: MANAGER, worker: WORKER_A, key: claimKey, includeSubmission: false }), null,
    'the unrelated same-worker task is not a receipt for the crashed step');

  const before = h.ledger();

  // Restart with a clean controller on the exact same run. While the claim
  // lease is live the read-only projection reports an in-flight dispatch, not
  // attention, and writes nothing.
  const restarted = h.restart();
  const inflight = await restarted.runs.read({ run_id: runID }, managerCall);
  assert.equal(stepOf(inflight, 'draft-a').dispatch.status, 'pending');
  assert.equal(stepOf(inflight, 'draft-a').dispatch.claimed, true);
  assert.equal(inflight.advanced, null);

  await waitPastLease(claim.lease_until);

  const result = await restarted.runs.advance({ run_id: runID }, managerCall);
  const draftA = stepOf(result, 'draft-a').dispatch;
  assert.equal(draftA.status, 'attention');
  assert.equal(draftA.lastError, 'claim without an assignment receipt; it will not be replayed automatically.');
  assert.equal(draftA.assignmentID, null);
  assert.equal(draftA.attemptID, null);
  assert.equal(result.advanced, 'draft-b', 'the restart moves on to the next eligible step');
  assert.equal(stepOf(result, 'draft-b').dispatch.status, 'admitted');
  assert.deepEqual(restarted.submits, [`run_${runID}:draft-b`],
    'only the fresh step was submitted; the crashed claim was never resent');

  const stale = h.claimFor(runID, 'draft-a');
  assert.equal(stale.state, 'attention');
  assert.equal(Number(stale.lease_until), 0);
  assert.equal(h.attemptForKey(claimKey), null,
    'no assignment, attempt, outbox or mail was ever created for the crashed claim');
  assert.equal(h.db.prepare(
    `SELECT COUNT(*) n FROM assignment_attempts WHERE idempotency_key=?`).get(claimKey).n, 0);
  assertLedgerStable(h, before, { newAttemptKeys: [`run_${runID}:draft-b`] });

  // Repeated restarts never replay the crashed step either.
  const again = await restarted.runs.advance({ run_id: runID }, managerCall);
  assert.equal(again.advanced, null, 'the review is still blocked: no dependency report exists');
  assert.deepEqual(restarted.submits, [`run_${runID}:draft-b`]);
});

test('a hard exit after the assignment commit but before the receipt observation recovers by original-attempt lookup with no delta or outbox replay', async t => {
  const h = await harness(t, 'after-commit');
  const { runID } = await h.prepare('crash-b-key');
  const claimKey = `run_${runID}:draft-a`;

  const crashed = await runChild('after-commit', h.dbPath, runID);
  assert.equal(crashed.code, EXIT_AFTER_COMMIT, `child stderr: ${crashed.stderr}`);
  assert.equal(crashed.signal, null);

  // Complete durable state at the crash point: the real assignment adapter
  // committed the assignment, attempt, outbox and admission mail, while the
  // controller never observed the receipt.
  const claim = h.claimFor(runID, 'draft-a');
  assert.equal(claim.state, 'claimed', 'the controller never recorded the receipt before the hard exit');
  assert.equal(claim.assignment_id, null);
  assert.equal(claim.attempt_id, null);
  assert.equal(claim.work_state, null);
  assert.equal(claim.admission_state, null);
  assert.equal(claim.body_sha256, sha256Text(claim.body), 'the exact initial generation is committed with its hash');
  const originalAttempt = h.attemptForKey(claimKey);
  assert.ok(originalAttempt, 'the assignment adapter committed the attempt under the reserved claim key');
  assert.equal(originalAttempt.text, claim.body,
    'the committed task bytes equal the frozen claim body: the exact generation before and after the commit');
  assert.equal(originalAttempt.idempotency_key, claimKey);
  const originalAssignmentID = originalAttempt.assignment_id;
  const originalOutbox = h.outboxForAttempt(originalAttempt.id);
  assert.equal(originalOutbox.status, 'admitted');
  const originalMail = h.mailRow(originalOutbox.mail_id);
  assert.equal(originalMail.status, 'delivered');
  assert.deepEqual(h.counts(), { runs: 1, dispatch: 1, assignments: 1, attempts: 1, outbox: 1, mail: 1 });

  // Issue new unrelated work for the same worker session after the crash.
  const unrelated = await h.assignment.runAdapter.submit(
    { manager: MANAGER, worker: WORKER_A, key: 'run_unrelated_same_worker_b', text: 'SYNTHETIC unrelated same-worker task B.' },
    h.runMode.begin(),
  );
  assert.ok(unrelated.assignmentID && unrelated.attemptID);

  const before = h.ledger();

  // Restart with a clean controller on the exact same run.
  const restarted = h.restart();
  const result = await restarted.runs.advance({ run_id: runID }, managerCall);
  const draftA = stepOf(result, 'draft-a').dispatch;
  assert.equal(draftA.status, 'admitted');
  assert.equal(draftA.assignmentID, originalAssignmentID,
    'the restart reconciles the committed receipt, not the unrelated same-worker task');
  assert.equal(draftA.attemptID, originalAttempt.id,
    'the restart looks up the exact original attempt; no new dispatch was made');
  assert.equal(result.advanced, 'draft-b', 'the restart moves on to the next eligible step');
  assert.equal(stepOf(result, 'draft-b').dispatch.status, 'admitted');
  assert.equal(stepOf(result, 'publish').dispatch.claimed, false,
    'issuing unrelated same-worker work never releases the unreviewed publisher step');
  assert.deepEqual(restarted.submits, [`run_${runID}:draft-b`],
    'the committed step was never resubmitted; only the fresh step was dispatched');

  const receipt = h.claimFor(runID, 'draft-a');
  assert.equal(receipt.state, 'receipt');
  assert.equal(receipt.assignment_id, originalAssignmentID);
  assert.equal(receipt.attempt_id, originalAttempt.id);
  assert.equal(receipt.admission_state, 'admitted');
  assert.equal(receipt.work_state, 'created');
  assert.equal(receipt.last_error, null);

  // No delta and no outbox replay for the committed step: the exact original
  // rows survive byte-identical and nothing new was keyed to the claim.
  assert.equal(h.attemptForKey(claimKey).id, originalAttempt.id);
  assert.equal(h.db.prepare(
    `SELECT COUNT(*) n FROM assignment_attempts WHERE idempotency_key=?`).get(claimKey).n, 1);
  assert.equal(h.outboxForAttempt(originalAttempt.id).id, originalOutbox.id);
  assert.equal(h.outboxForAttempt(originalAttempt.id).status, 'admitted');
  assert.equal(h.mailRow(originalOutbox.mail_id).id, originalMail.id);
  assert.equal(h.mailRow(originalOutbox.mail_id).status, 'delivered');
  assertLedgerStable(h, before, { newAttemptKeys: [`run_${runID}:draft-b`] });

  // The original attempt keeps feeding the graph downstream: after both
  // drafts report, the review step receives the exact original attempt's
  // applied report text, proving the recomputed dependency generation still
  // matches the crashed child's committed bytes.
  await h.report(originalAttempt.id, TEXT_A, WORKER_A);
  await h.report(stepOf(result, 'draft-b').dispatch.attemptID, TEXT_B, WORKER_B);
  const reviewed = await restarted.runs.advance({ run_id: runID }, managerCall);
  assert.equal(reviewed.advanced, 'review');
  const reviewClaim = h.claimFor(runID, 'review');
  assert.ok(reviewClaim.body.includes(TEXT_A), 'the exact original draft-a report bytes are included');
  assert.ok(reviewClaim.body.includes(TEXT_B));
  assert.ok(reviewClaim.body.includes(`attempt ${originalAttempt.id}`),
    'the framing pins the original attempt, not a replacement');
  assert.ok(reviewClaim.body.includes(`assignment ${originalAssignmentID}`));
  assert.ok(reviewClaim.body.includes(sha256Text(TEXT_A)));
  assert.equal(reviewClaim.body_sha256, sha256Text(reviewClaim.body));
  assert.deepEqual(restarted.submits, [`run_${runID}:draft-b`, `run_${runID}:review`],
    'no further submit happened for the recovered step');
});

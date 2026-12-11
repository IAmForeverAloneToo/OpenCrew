// Explicitly bound coordination for the fixed three-author review round.
// Stage supervision uses its dedicated stage mailbox; production supervision
// uses the verified production mailbox callback and the signed operator grant.
// No host tool/RPC, model calls, retries or process starts live in this module.
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isSupervisorStageMailbox } from '../stage-mailbox.js';
import { readExactSessionInfo } from '../crew-board.js';
import { applySupervisorCatalogDDL, ensureSupervisorCatalogInWrite, inspectSupervisorCatalog, supervisorCatalogReadable } from './production-catalog.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const digest = value => hash(JSON.stringify(value));
const slots = [1, 2, 3];
const validPhase = steps => steps.length === 3 && steps.every((s, i) => s.slot === slots[i]) && new Set(steps.map(s => s.worker)).size === 3;
const waits = ['created', 'picked_up'];
const submitted = ['submitted', 'accepted', 'reviewed'];
const maxAge = 86_400_000;
const claimGraceMs = 120_000;
const sealPattern = /^[0-9a-f]{64}$/;

function transact(db, mode, operation) {
  db.exec(`BEGIN ${mode}`);
  try {
    const outcome = operation();
    db.exec('COMMIT');
    return outcome;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* keep the original failure */ }
    throw error;
  }
}

function bindingOf(binding) {
  if (!binding || Object.keys(binding).sort().join(',') !== 'manager,runID' ||
      typeof binding.manager !== 'string' || !/^ses_[a-zA-Z0-9_-]{1,127}$/.test(binding.manager) ||
      typeof binding.runID !== 'string' || !/^run_[a-z0-9-]{1,96}$/.test(binding.runID)) {
    throw new Error('Supply one exact operator-bound manager and run.');
  }
  return Object.freeze({ manager: binding.manager, runID: binding.runID });
}

// Uses attempt/outbox rows via the authoritative private run adapter. Never
// infers work from run projection states, transcript text, model or idle.
function inspectStep(db, adapter, binding, step, now, stallMs) {
  const ref = { phase: step.phase, slot: step.slot, generation: step.generation, attemptID: step.attempt_id };
  const attention = code => ({ ...ref, flag: 'attention', code });
  if (step.state === 'prepared') return { ...ref, flag: 'prepared', code: 'manual-dispatch-required' };
  const claim = db.prepare('SELECT * FROM crew_run_claims WHERE claim_key=?').get(step.claim_key);
  if (!claim || claim.run_id !== binding.runID || claim.step_id !== step.id || claim.phase !== step.phase ||
      claim.slot !== step.slot || claim.generation !== step.generation) return attention('invalid-claim');
  if (claim.state === 'attention' || step.state === 'attention') return attention('run-step-needs-reconciliation');
  let receipt;
  try { receipt = adapter.lookup({ manager: binding.manager, worker: step.worker, key: step.claim_key, includeSubmission: true }); }
  catch { return attention('receipt-lookup-unavailable'); }
  if (!receipt) {
    if (claim.state === 'claimed' && !step.attempt_id && Number.isSafeInteger(claim.lease_until) && now < claim.lease_until) {
      return { ...ref, flag: 'waiting', code: 'awaiting-receipt' };
    }
    return attention('dispatch-outcome-uncertain');
  }
  if (!receipt.assignmentID || !receipt.attemptID || receipt.attemptID !== receipt.currentAttemptID ||
      (step.attempt_id && (step.attempt_id !== receipt.attemptID || step.assignment_id !== receipt.assignmentID))) return attention('attempt-mismatch');
  ref.attemptID = receipt.attemptID;
  if (receipt.workState === 'blocked') return attention('worker-blocked');
  if (receipt.workState === 'closed' || receipt.status === 'closed') return attention('attempt-closed');
  if (['superseded', 'failed'].includes(receipt.admissionState)) return attention('admission-refused');
  // A late native admission is progress. Transport retry timestamps do not
  // extend the deadline while admission remains unconfirmed.
  const admitted = receipt.admissionState === 'admitted' ? db.prepare(`SELECT admitted_at FROM assignment_outbox
    WHERE attempt_id=? AND kind='assignment' ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(receipt.attemptID)?.admitted_at : null;
  const updated = Math.max(receipt.updatedAt, admitted ?? 0);
  if (receipt.admissionState !== 'admitted' || !submitted.includes(receipt.workState)) {
    if (!['pending', 'admitted'].includes(receipt.admissionState) || !waits.includes(receipt.workState) ||
        !Number.isSafeInteger(updated) || updated < 0 || updated > now) return attention('progress-unknown');
    const code = receipt.admissionState === 'pending' ? 'awaiting-admission' : receipt.workState === 'created' ? 'awaiting-pickup' : 'awaiting-submission';
    return { ...ref, flag: now - updated >= stallMs ? 'stalled' : 'waiting', code };
  }
  const report = receipt.submission;
  if (typeof report?.reportID !== 'string' || !report.reportID || typeof report.text !== 'string' || !report.text.trim()) return attention('submission-proof-missing');
  if (step.phase === 'author' && report.text.length > 12_000) return attention('author-output-over-bound');
  const sha256 = hash(report.text);
  if (step.state === 'submitted' && (step.proof_report_id !== report.reportID || step.proof_sha256 !== sha256 ||
      (step.phase === 'author' && (step.source_attempt_id !== receipt.attemptID || step.source_report_id !== report.reportID || step.source_sha256 !== sha256)))) {
    return attention('submission-proof-changed');
  }
  return { ...ref, flag: 'confirmed', reportID: report.reportID, sha256, assignmentID: receipt.assignmentID };
}

function observation(db, adapter, binding, now, stallMs) {
  const unavailable = { state: 'unavailable', code: 'run-not-in-scope', rows: [] };
  const run = db.prepare('SELECT manager_session,status FROM crew_runs WHERE id=?').get(binding.runID);
  if (!run || run.manager_session !== binding.manager) return unavailable;
  const steps = db.prepare(`SELECT s.* FROM crew_run_steps s WHERE s.run_id=? AND s.generation=(
    SELECT MAX(x.generation) FROM crew_run_steps x WHERE x.run_id=s.run_id AND x.phase=s.phase AND x.slot=s.slot)
    ORDER BY phase,slot LIMIT 7`).all(binding.runID);
  const authors = steps.filter(s => s.phase === 'author'), reviews = steps.filter(s => s.phase === 'review');
  const rows = steps.map(s => inspectStep(db, adapter, binding, s, now, stallMs));
  const result = (state, code, details) => ({ state, code, rows, ...details });
  if (!validPhase(authors) || (reviews.length && !validPhase(reviews)) || steps.length !== authors.length + reviews.length) {
    return result('attention', reviews.length ? 'partial-or-invalid-review-plan' : 'invalid-author-plan');
  }
  if (rows.some(r => r.flag === 'attention')) return result('attention', 'step-needs-attention');
  const authorProofs = rows.filter(s => s.phase === 'author' && s.flag === 'confirmed');
  if (reviews.some(s => s.state === 'prepared') || (reviews.length && authorProofs.length !== 3)) return result('attention', 'partial-or-invalid-review-plan');
  for (const review of reviews) {
    const source = authorProofs[review.slot % 3];
    if (review.worker !== authors[review.slot - 1].worker || review.source_attempt_id !== source.attemptID ||
      review.source_report_id !== source.reportID || review.source_sha256 !== source.sha256) return result('attention', 'review-source-pin-changed');
  }
  if (run.status === 'attention') return result('attention', 'run-needs-manual-reconciliation');
  if (run.status === 'ready_for_decision') {
    return reviews.length === 3 && steps.every(s => s.state === 'submitted') && rows.every(s => s.flag === 'confirmed')
      ? result('ready_for_decision', 'human-decision-required') : result('attention', 'ready-proof-unavailable');
  }
  if (rows.some(r => r.flag === 'prepared') && rows.some(r => r.flag !== 'prepared')) return result('attention', 'partial-author-dispatch');
  if (rows.some(r => r.flag === 'stalled')) return result('stalled', 'no-confirmed-progress');
  if (rows.every(r => r.flag === 'prepared')) return result('waiting', 'manual-author-dispatch-required');
  const authorFingerprint = authorProofs.length === 3 ? digest(authorProofs) : null;
  if (authorFingerprint && reviews.length === 0) return result('eligible', 'dispatch_reviews', { authorFingerprint });
  if (reviews.length === 3 && rows.every(r => r.flag === 'confirmed')) return result('eligible', 'reconcile_ready', { authorFingerprint, fullFingerprint: digest(rows) });
  return result('waiting', 'awaiting-run-progress');
}

// Shared supervision loop. The flavor supplies the authority callbacks and
// the catalog write hook; this core never decides authority on its own.
function createRunSupervisorCore({ db, engine, assignmentAdapter, runMode, scope, stallMs, clock,
  mailboxOk, bindingLost, authorize, authorizeNative, beforeTick, catalogPresent = () => true, prepareWrite = () => {} }) {
  const readNow = () => {
    const now = clock();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('No valid supervisor clock.');
    return now;
  };
  const probe = now => observation(db, assignmentAdapter, scope, now, stallMs);
  const claimFor = action => db.prepare('SELECT * FROM crew_supervision_claims WHERE run_id=? AND action=?').get(scope.runID, action);
  function record(result, now) {
    if (!['stalled', 'attention', 'ready_for_decision'].includes(result.state)) return result;
    // No text, storage errors, timestamps or poll counters in the identity.
    // A repeated situation is quiet across subsequent ticks/processes.
    const details = result.rows.filter(r => ['attention', 'stalled'].includes(r.flag));
    const key = digest([result.state, result.code, details]);
    prepareWrite(db);
    const insert = db.prepare(`INSERT OR IGNORE INTO crew_supervision_notices
      (run_id,manager_session,stall_key,state,code,details,observed_at) VALUES(?,?,?,?,?,?,?)`).run(scope.runID, scope.manager,
      key, result.state, result.code, JSON.stringify(details), now);
    return { ...result, noticeCreated: insert.changes === 1 };
  }

  const stopped = () => ({ state: 'stopped', code: 'supervisor-stopped', rows: [] });
  function claim(signal) {
    return transact(db, 'IMMEDIATE', () => {
      if (mailboxOk() !== true) throw new Error(bindingLost);
      if (signal?.aborted || authorize() !== true) return { result: stopped() };
      const policy = runMode.read();
      if (policy.mode !== 'active') return { result: { state: 'paused', code: 'operator-pause', rows: [] } };
      const now = readNow(), observed = probe(now);
      // An absent catalog has no prior claims. Inspect it without creating
      // tables for a valid grant that is still waiting on author work.
      const present = catalogPresent();
      const current = present ? db.prepare(`SELECT created_at FROM crew_supervision_claims
        WHERE run_id=? AND manager_session=? AND status='claimed' AND epoch=? ORDER BY created_at DESC LIMIT 1`).get(scope.runID, scope.manager, policy.epoch) : null;
      if (current && now - current.created_at < claimGraceMs) {
        return { result: { ...observed, state: 'waiting', code: 'automatic-action-in-progress-or-unconfirmed' } };
      }
      if (observed.state !== 'eligible') return { result: record(observed, now) };
      const old = present ? claimFor(observed.code) : null;
      if (old) return { result: record({ ...observed, state: 'attention', code: 'automatic-action-already-attempted' }, now) };
      // The first authorized write is also the only place the additive
      // supervisor catalog may be created.
      prepareWrite(db);
      const token = randomUUID();
      db.prepare(`INSERT INTO crew_supervision_claims(run_id,manager_session,action,token,epoch,status,created_at)
        VALUES(?,?,?,?,?,'claimed',?)`).run(scope.runID, scope.manager, observed.code, token, policy.epoch, now);
      return { observed, token, epoch: policy.epoch };
    });
  }

  async function tick({ signal } = {}) {
    if (signal?.aborted || authorize() !== true || await beforeTick() !== true) return stopped();
    const turn = claim(signal);
    if (turn.result) return turn.result;
    const { observed, token, epoch } = turn;
    let status = 'uncertain';
    try {
      const returned = await engine.advanceSupervised({ ...scope, epoch, checkDispatch(kind, slot, native) {
        // The final assignment commit is the distinct 'new_review_commit'
        // kind: it must carry an actual native manager payload and can never
        // fall through to the optional plan-only check.
        const reviewKind = kind === 'new_review' || kind === 'new_review_commit';
        if (signal?.aborted || authorize() !== true || mailboxOk() !== true ||
            (native !== undefined && authorizeNative(native) !== true) ||
            (kind === 'new_review_commit' && native === undefined) ||
            (reviewKind && observed.code !== 'dispatch_reviews') || !catalogPresent()) return false;
        runMode.requireEpoch(epoch);
        const saved = claimFor(observed.code);
        if (saved?.token !== token || saved.manager_session !== scope.manager || saved.epoch !== epoch || saved.status !== 'claimed') return false;
        const now = readNow();
        if (now < saved.created_at || now - saved.created_at >= claimGraceMs) return false;
        const row = db.prepare('SELECT manager_session,status FROM crew_runs WHERE id=?').get(scope.runID);
        if (row?.manager_session !== scope.manager || !['authoring', 'reviewing'].includes(row.status)) return false;
        const fresh = probe(now);
        const authors = fresh.rows.filter(r => r.phase === 'author' && r.flag === 'confirmed');
        if (authors.length !== 3 || digest(authors) !== observed.authorFingerprint) return false;
        if (reviewKind) {
          if (!slots.includes(slot)) return false;
          const reviews = fresh.rows.filter(r => r.phase === 'review');
          // A freshly claimed current slot may not have an assignment yet.
          // An earlier missing, blocked, or unadmitted slot never authorizes
          // sending the next one. Let an operator reconcile a partial round.
          for (const earlier of slots.slice(0, slot - 1)) {
            const r = reviews.find(x => x.slot === earlier);
            if (!r || (r.flag !== 'confirmed' && !(r.flag === 'waiting' && ['awaiting-pickup', 'awaiting-submission'].includes(r.code)))) return false;
          }
          if (reviews.some(r => r.slot > slot || (r.slot === slot && !['prepared', 'waiting'].includes(r.flag)))) return false;
        }
        // Final reconciliation never gets permission to create a new review.
        return observed.code !== 'reconcile_ready' || (fresh.state === 'eligible' && fresh.code === observed.code && fresh.fullFingerprint === observed.fullFingerprint);
      } });
      if (returned?.ok === true) status = 'returned';
    } catch { /* Permit loss, write races and throws are not authority to replay. */ }
    return transact(db, 'IMMEDIATE', () => {
      if (mailboxOk() !== true) throw new Error(bindingLost);
      // This is a receipt for existing work, not permission to reconstruct
      // a missing catalog or notice a completion on a replaced claim.
      if (!catalogPresent()) throw new Error('Supervisor catalog disappeared after the action; it was not recreated.');
      const receipt = db.prepare(`UPDATE crew_supervision_claims SET status=? WHERE run_id=? AND token=? AND status='claimed'`).run(status, scope.runID, token);
      if (receipt.changes !== 1) throw new Error('The exact supervisor claim is no longer current.');
      const now = readNow(), observedAfter = probe(now);
      if (status === 'returned' || ['attention', 'ready_for_decision'].includes(observedAfter.state)) return record(observedAfter, now);
      return record({ ...observedAfter, state: 'attention', code: 'automatic-action-already-attempted' }, now);
    });
  }

  const notices = () => supervisorCatalogReadable(db) ? readNotices(db, scope) : [];
  // Explicitly started by a fixture owner. A tick can take longer than the
  // requested interval; this loop never overlaps its own turns. A storage
  // failure ends the loop instead of retrying an action with unknown outcome.
  function start({ intervalMs = 5_000 } = {}) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 100 || intervalMs > 600_000) throw new Error('Invalid supervision interval.');
    const controller = new AbortController();
    const done = (async () => {
      while (!controller.signal.aborted) {
        const result = await tick({ signal: controller.signal });
        if (['ready_for_decision', 'unavailable', 'stopped'].includes(result.state)) return result;
        try { await delay(intervalMs, { signal: controller.signal }); }
        catch (error) { if (error.name !== 'AbortError') throw error; }
      }
      return stopped();
    })();
    return Object.freeze({ done, stop: () => { controller.abort(); return done; } });
  }
  return Object.freeze({ tick, notices, start });
}

export function createStageRunSupervisor({ db, engine, assignmentAdapter, runMode, binding, stallMs = 600_000, clock = Date.now,
  authorize = () => true, authorizeManager = () => true, beforeTick = async () => true }) {
  if (!isSupervisorStageMailbox(db) || typeof engine?.advanceSupervised !== 'function' || typeof assignmentAdapter?.lookup !== 'function' ||
      typeof runMode?.read !== 'function' || typeof runMode?.requireEpoch !== 'function') throw new Error('Run supervision requires its dedicated stage mailbox and private adapters.');
  const scope = bindingOf(binding);
  if (!Number.isSafeInteger(stallMs) || stallMs < 1 || stallMs > maxAge || [clock, authorize, authorizeManager, beforeTick].some(fn => typeof fn !== 'function')) throw new Error('Invalid supervision configuration.');
  if (authorize() !== true) throw new Error('No current supervision opt-in.');
  const bound = db.prepare('SELECT manager_session FROM crew_runs WHERE id=?').get(scope.runID);
  if (bound?.manager_session !== scope.manager) throw new Error('No run matches the supervisor binding.');
  transact(db, 'IMMEDIATE', () => applySupervisorCatalogDDL(db));
  return createRunSupervisorCore({ db, engine, assignmentAdapter, runMode, scope, stallMs, clock,
    mailboxOk: () => isSupervisorStageMailbox(db),
    bindingLost: 'Supervisor stage binding was lost.',
    authorize,
    // A plan-only check has no native manager; a supplied one must be the
    // exact operator-bound session.
    authorizeNative: native => !native || authorizeManager(native?.managerInfo) === true,
    beforeTick });
}

/**
 * Production supervisor over the exact signed operator grant. Every authority
 * input comes from the caller's verified startup adapter: the release trust
 * pin, the verified mailbox callback and the signed grant authority. The
 * supervisor validates the additive catalog (never creates it here) and only
 * creates it inside an authorized write, so a default-inert service performs
 * no DDL and no write.
 */
export function createProductionRunSupervisor({ db, engine, assignmentAdapter, runMode, binding, authority, isVerifiedMailbox,
  grantSeal, getSessionInfo, stallMs = 600_000, clock = Date.now }) {
  if (typeof isVerifiedMailbox !== 'function' || !authority || typeof authority.readCurrent !== 'function' ||
      typeof getSessionInfo !== 'function' || typeof grantSeal !== 'string' || !sealPattern.test(grantSeal)) {
    throw new TypeError('Production run supervision requires the verified mailbox callback, the signed grant authority, its exact seal and the host session reader.');
  }
  if (typeof engine?.advanceSupervised !== 'function' || typeof assignmentAdapter?.lookup !== 'function' ||
      typeof runMode?.read !== 'function' || typeof runMode?.requireEpoch !== 'function') {
    throw new Error('Production run supervision requires its private engine and adapter bridge.');
  }
  const scope = bindingOf(binding);
  if (!Number.isSafeInteger(stallMs) || stallMs < 1 || stallMs > maxAge || typeof clock !== 'function') throw new Error('Invalid supervision configuration.');
  const mailboxOk = () => isVerifiedMailbox(db) === true;
  // The current grant must still be the exact sealed one that started this
  // supervisor; a rotated or replaced grant never inherits in-flight work.
  const currentSealed = ({ nativeManager } = {}) => {
    if (!mailboxOk()) return null;
    try {
      const current = authority.readCurrent({ nativeManager });
      return current?.seal === grantSeal ? current : null;
    } catch { return null; }
  };
  const authorize = () => currentSealed() !== null;
  const beforeTick = async () => currentSealed({
    nativeManager: await readExactSessionInfo(getSessionInfo, scope.manager),
  }) !== null;
  if (authorize() !== true) throw new Error('No current supervision grant.');
  let bound;
  try { bound = db.prepare('SELECT manager_session FROM crew_runs WHERE id=?').get(scope.runID); }
  catch { bound = undefined; }
  if (bound?.manager_session !== scope.manager) throw new Error('No run matches the supervisor binding.');
  // Either both exact tables and no unknown triggers, or none. This never
  // creates or writes anything; creation happens only inside an authorized
  // write through prepareWrite below.
  inspectSupervisorCatalog(db);
  return createRunSupervisorCore({ db, engine, assignmentAdapter, runMode, scope, stallMs, clock,
    mailboxOk,
    bindingLost: 'The verified production mailbox binding was lost.',
    authorize,
    // The final assignment commit must be authorized by an actual freshly
    // read native manager. An omitted managerInfo is never a confirmed
    // identity, and only the same sealed grant can authorize the write.
    authorizeNative: native => {
      if (!native || typeof native !== 'object' || !native.managerInfo || typeof native.managerInfo !== 'object') return false;
      return currentSealed({ nativeManager: native.managerInfo }) !== null;
    },
    beforeTick,
    catalogPresent: () => inspectSupervisorCatalog(db).present,
    prepareWrite: ensureSupervisorCatalogInWrite });
}

function readNotices(db, scope) {
  return db.prepare(`SELECT state,code,details,observed_at AS observedAt FROM crew_supervision_notices
    WHERE run_id=? AND manager_session=? ORDER BY observed_at DESC, rowid DESC LIMIT 50`).all(scope.runID, scope.manager)
    .map(row => ({ ...row, details: JSON.parse(row.details) }));
}

// Passive, catalog-safe notice read for production hosts: an absent, partial
// or unprovable catalog reads as no notices. Nothing is created or repaired.
export function readSupervisorNotices(db, scope) {
  const checked = bindingOf(scope);
  if (!supervisorCatalogReadable(db)) return [];
  return db.prepare(`SELECT state,code,observed_at AS observedAt FROM crew_supervision_notices
    WHERE run_id=? AND manager_session=? ORDER BY observed_at DESC, rowid DESC LIMIT 50`).all(checked.runID, checked.manager);
}

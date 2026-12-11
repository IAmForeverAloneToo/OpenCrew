// Read-only snapshot of the exact author work the operator is authorizing.
// Run report bodies and draft briefs are never read or put in a grant.
import { createHash } from 'node:crypto';

const runPattern = /^run_[a-z0-9-]{1,96}$/;
const sessionPattern = /^ses_[A-Za-z0-9_-]{1,127}$/;
const shaPattern = /^[a-f0-9]{64}$/;
const liveAttemptStates = new Set(['created', 'picked_up', 'submitted', 'accepted', 'reviewed']);
const liveRunStates = new Set(['authoring', 'reviewing', 'ready_for_decision']);
const id = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);

/**
 * If a transaction already exists, use that caller-owned snapshot and never
 * end it. Otherwise BEGIN DEFERRED makes all lookups a single read snapshot.
 * The adapter must read the same database handle. The return contains only
 * the minimum IDs needed to show the operator what each slot refers to.
 */
export function readSupervisionAuthorPlan({ db, assignmentAdapter, manager, runID, forEnrollment = false }) {
  if (typeof manager !== 'string' || !sessionPattern.test(manager) || typeof runID !== 'string' || !runPattern.test(runID) ||
      typeof forEnrollment !== 'boolean') return null;
  const inspect = () => {
    const run = db.prepare('SELECT manager_session,status,payload_hash FROM crew_runs WHERE id=?').get(runID);
    if (run?.manager_session !== manager || !shaPattern.test(run?.payload_hash ?? '') || !liveRunStates.has(run.status) ||
        (forEnrollment && run.status !== 'authoring')) return null;
    if (forEnrollment && db.prepare("SELECT 1 FROM crew_run_steps WHERE run_id=? AND phase='review' LIMIT 1").get(runID)) return null;

    const steps = db.prepare(`SELECT s.id,s.slot,s.generation,s.worker,s.state,s.claim_key,s.assignment_id,s.attempt_id
      FROM crew_run_steps s WHERE s.run_id=? AND s.phase='author' AND s.generation=(
        SELECT MAX(m.generation) FROM crew_run_steps m WHERE m.run_id=s.run_id AND m.phase=s.phase AND m.slot=s.slot)
      ORDER BY s.slot LIMIT 4`).all(runID);
    if (steps.length !== 3 || new Set(steps.map(s => s.worker)).size !== 3) return null;
    const claimFor = db.prepare('SELECT run_id,step_id,phase,slot,generation,state FROM crew_run_claims WHERE claim_key=?');
    const workerFor = db.prepare('SELECT manager,status FROM workers WHERE session_id=?');
    const slots = [];
    for (const [i, step] of steps.entries()) {
      if (step.slot !== i + 1 || !Number.isSafeInteger(step.generation) || step.generation < 1 ||
          !sessionPattern.test(step.worker ?? '') || step.worker === manager || !id(step.id) || !id(step.assignment_id) || !id(step.attempt_id) ||
          !['claimed', 'submitted'].includes(step.state)) return null;
      if (step.claim_key !== `run_${runID}_a${step.slot}_g${step.generation}`) return null;
      const claim = claimFor.get(step.claim_key);
      if (!claim || claim.run_id !== runID || claim.step_id !== step.id || claim.phase !== 'author' || claim.slot !== step.slot ||
          claim.generation !== step.generation || claim.state !== 'receipt') return null;
      const worker = workerFor.get(step.worker);
      if (worker?.status !== 'active' || worker.manager !== manager) return null;
      const receipt = assignmentAdapter.lookup({ manager, worker: step.worker, key: step.claim_key, includeSubmission: false });
      // A block doesn't replace the authorized attempt. Keep identity valid
      // for an existing grant so the supervisor can record the block without
      // authorizing review; its independent proof gate treats it as attention.
      const canObserve = !forEnrollment && receipt?.workState === 'blocked';
      if (receipt?.assignmentID !== step.assignment_id || receipt.attemptID !== step.attempt_id || receipt.currentAttemptID !== step.attempt_id ||
          receipt.admissionState !== 'admitted' || (!canObserve && !liveAttemptStates.has(receipt.workState)) || receipt.status === 'closed') return null;
      slots.push(Object.freeze({ slot: step.slot, generation: step.generation, worker: step.worker,
        stepID: step.id, assignmentID: step.assignment_id, attemptID: step.attempt_id }));
    }
    if (new Set(slots.map(s => s.assignmentID)).size !== 3 || new Set(slots.map(s => s.attemptID)).size !== 3) return null;
    const authorDigest = createHash('sha256').update(JSON.stringify(['opencrew/author-plan-v1', manager, runID, run.payload_hash, slots])).digest('hex');
    return Object.freeze({ authorDigest, slots: Object.freeze(slots) });
  };

  if (db.isTransaction) return inspect();
  db.exec('BEGIN DEFERRED');
  try {
    const result = inspect();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { if (db.isTransaction) db.exec('ROLLBACK'); } catch { /* keep the original failure */ }
    throw error;
  }
}

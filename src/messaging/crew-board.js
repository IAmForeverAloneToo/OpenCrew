// Read-only assignment and run board for the OpenCrew panel.
//
// The panel RPC has no caller identity, so nothing here authorizes an action.
// The manager session is a display selector that the caller (crew-panel.js) has
// already checked at this plugin's native location. This module only projects
// metadata; it never dispatches, advances, replaces, closes, reviews, approves,
// wakes or writes anything. It does not import the run engine, server or any
// workflow module: the controller's readRuns projection is injected by the caller.

import { isAbsolute, resolve } from 'node:path';
import {
  ManagerControlError, readCursor, readLimit, requireInput, sessionState,
  workerProject,
} from './manager-controls.js';

export const WORK_DEFAULT_LIMIT = 25;
export const WORK_MAX_LIMIT = 50;
export const RUN_DEFAULT_LIMIT = 10;
export const RUN_MAX_LIMIT = 10;
export const WORK_VIEWS = ['attention', 'active'];
export const WORK_KEYS = ['manager', 'view', 'limit', 'cursor'];
export const RUN_KEYS = ['manager', 'limit', 'cursor'];

const MANAGER_ID = /^ses_[A-Za-z0-9_-]{1,124}$/;
const MAX_MANAGER_CHARS = 128;
const MAX_CURSOR_CHARS = 400;
const MAX_ID_CHARS = 200;
const MAX_NAME_CHARS = 200;
const MAX_OUTPUT_CHARS = 200;
const WORK_SCAN_MAX = 500;
const WORK_CHUNK = 50;

const WORK_ACTIVE_SQL = "a.status IN ('open','picked_up','blocked','submitted','changes_requested')";
// Work of a fired worker needs the manager: nobody can report on it anymore.
const WORK_ATTENTION_SQL = `${WORK_ACTIVE_SQL} AND (a.status IN ('blocked','changes_requested','submitted') OR o.status='failed' OR o.id IS NULL OR w.status='fired')`;

const ASSIGNMENT_STATES = ['open', 'picked_up', 'blocked', 'submitted', 'reviewed', 'accepted', 'changes_requested', 'closed'];
const WORK_STATES = ['created', 'picked_up', 'blocked', 'submitted', 'reviewed', 'accepted', 'superseded', 'closed'];
const ADMISSION_STATES = ['admitted', 'failed', 'pending', 'superseded'];
const RUN_STATUSES = ['prepared', 'authoring', 'reviewing', 'attention', 'ready_for_decision'];
const STEP_STATES = ['prepared', 'claimed', 'submitted', 'attention', 'replaced'];
const PHASES = ['author', 'review'];

export function readManagerID(input) {
  const manager = typeof input?.manager === 'string' ? input.manager : '';
  if (!manager || manager !== manager.trim() || manager.length > MAX_MANAGER_CHARS || !MANAGER_ID.test(manager)) {
    throw new ManagerControlError('"manager" must be the exact session id shown by the panel.');
  }
  return manager;
}

// Windows paths compare case-insensitively; lexical resolution avoids treating
// two spellings of one directory as different locations.
function sameDirectory(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !isAbsolute(a) || !isAbsolute(b)) return false;
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

// Exact locality without a project claim. Used only when the roster could not
// verify a worker's project: the directory must still be this plugin's own.
export function atPanelDirectory(info, location) {
  if (!info || typeof info !== 'object' || !location || typeof location !== 'object') return false;
  return sameDirectory(info.location?.directory ?? info.directory, location.directory);
}

// Fail closed: a session is displayable only when its native location is this
// plugin's location. When the plugin knows its project id, the session must
// report the same project as well.
export function atPanelLocation(info, location) {
  if (!info || typeof info !== 'object' || !location || typeof location !== 'object') return false;
  const directory = info.location?.directory ?? info.directory;
  if (!sameDirectory(directory, location.directory)) return false;
  const expectedProject = location.project?.id;
  if (typeof expectedProject === 'string' && expectedProject) {
    if (typeof info.projectID !== 'string' || info.projectID !== expectedProject) return false;
  }
  return true;
}

// A verified known project must equal the manager's verified project. An
// unverified worker project is accepted only at this exact directory. A known
// worker project cannot be reconciled against an unknown manager project.
export function workerInScope(info, managerProject, location) {
  if (!info || typeof info !== 'object') return false;
  const project = workerProject(info);
  if (project === 'unknown') return atPanelDirectory(info, location);
  if (typeof managerProject !== 'string' || !managerProject || managerProject === 'unknown') return false;
  return project === managerProject;
}

// The host lookup must return the exact native session that was requested.
// A corrupt or swapped reply is treated as unknown, never as that session.
export async function readExactSessionInfo(getSessionInfo, sessionID) {
  if (typeof getSessionInfo !== 'function' || typeof sessionID !== 'string' || !sessionID) return null;
  let info = null;
  try { info = await getSessionInfo(sessionID); } catch { return null; }
  if (!info || typeof info !== 'object' || info.id !== sessionID) return null;
  return info;
}

export function readWorkInput(input) {
  const value = requireInput(input, WORK_KEYS, 'crewWorkPage');
  const manager = readManagerID(value);
  const view = value.view === undefined ? 'attention' : value.view;
  if (!WORK_VIEWS.includes(view)) {
    throw new ManagerControlError('"view" must be "attention" or "active".');
  }
  const limit = readLimit(value, WORK_DEFAULT_LIMIT, WORK_MAX_LIMIT);
  const cursor = value.cursor === undefined ? '' : readCursor(value, 'crewWorkPage');
  if (cursor.length > MAX_CURSOR_CHARS) {
    throw new ManagerControlError('invalid cursor. Pass the cursor value from a previous crewWorkPage response.');
  }
  return { manager, view, limit, cursor };
}

export function readRunInput(input) {
  const value = requireInput(input, RUN_KEYS, 'crewRunPage');
  const manager = readManagerID(value);
  const limit = readLimit(value, RUN_DEFAULT_LIMIT, RUN_MAX_LIMIT);
  const cursor = value.cursor === undefined ? '' : readCursor(value, 'crewRunPage');
  if (cursor.length > MAX_CURSOR_CHARS) {
    throw new ManagerControlError('invalid cursor. Pass the cursor value from a previous crewRunPage response.');
  }
  return { manager, limit, cursor };
}

function boundedId(value) {
  return typeof value === 'string' && value && value.length <= MAX_ID_CHARS ? value : null;
}

function boundedName(value) {
  return typeof value === 'string' && value && value.length <= MAX_NAME_CHARS ? value : null;
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function maxTimestamp(...values) {
  let max = null;
  for (const value of values) {
    const number = finiteNumber(value);
    if (number !== null && (max === null || number > max)) max = number;
  }
  return max;
}

function encodeWorkCursor(manager, view, anchor) {
  const payload = {
    v: 1,
    manager,
    view,
    createdAt: Number(anchor.createdAt),
    id: String(anchor.id),
  };
  const cursor = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  if (cursor.length > MAX_CURSOR_CHARS) {
    throw new ManagerControlError('the assignment page cursor could not be encoded safely.');
  }
  return cursor;
}

export function decodeWorkCursor(cursor, manager, view) {
  if (!cursor) return null;
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new ManagerControlError('invalid cursor. Pass the cursor value from a previous crewWorkPage response.');
  }
  if (!parsed || parsed.v !== 1 || parsed.manager !== manager || parsed.view !== view ||
    !Number.isInteger(parsed.createdAt) || typeof parsed.id !== 'string' || !parsed.id ||
    parsed.id.length > MAX_ID_CHARS) {
    throw new ManagerControlError('invalid cursor. Pass the cursor value from the same manager and view.');
  }
  return { createdAt: parsed.createdAt, id: parsed.id };
}

function admissionView(row) {
  if (row.outbox_id === null || row.outbox_id === undefined) return null;
  if (row.outbox_status === 'admitted') return 'admitted';
  if (row.outbox_superseded_at !== null && row.outbox_superseded_at !== undefined) return 'superseded';
  return ADMISSION_STATES.includes(row.outbox_status) ? row.outbox_status : null;
}

function attentionReason(row) {
  // Submitted work of a fired worker can still be reviewed as usual. Any
  // other open work of a fired worker has nobody left to finish it.
  if (row.ledger_worker_status === 'fired' && row.assignment_status !== 'submitted') return 'worker_retired';
  // A missing outbox record means delivery was never verified. A known pending
  // row is an ordinary queue entry, not an attention reason.
  if (row.outbox_id === null || row.outbox_id === undefined) return 'unconfirmed_delivery';
  if (row.outbox_status === 'failed') return 'failed_delivery';
  if (row.assignment_status === 'blocked') return 'blocked';
  if (row.assignment_status === 'changes_requested') return 'changes_requested';
  if (row.assignment_status === 'submitted') return 'awaiting_review';
  return null;
}

function projectWorkRow(row, info) {
  const assignmentID = boundedId(row.assignment_id);
  const workerID = boundedId(row.worker_session);
  if (!assignmentID || !workerID) return null;

  // The assignment's current_attempt_id pointer is not itself proof. Only an
  // attempt row joined back to this exact assignment, manager and worker is
  // verified. A corrupt pointer leaves the own assignment row visible with
  // attempt/work/admission unknown, never with another task's values.
  const verifiedAttempt = row.verified_attempt_id;
  let attemptID = null;
  let workState = null;
  let admissionState = null;
  let reason = 'unconfirmed_delivery';
  let updatedAt = maxTimestamp(row.assignment_updated_at);
  if (verifiedAttempt !== null && verifiedAttempt !== undefined) {
    attemptID = boundedId(verifiedAttempt);
    if (!attemptID) return null;
    workState = WORK_STATES.includes(row.attempt_state) ? row.attempt_state : null;
    admissionState = admissionView(row);
    reason = attentionReason(row);
    updatedAt = maxTimestamp(row.assignment_updated_at, row.attempt_updated_at, row.outbox_updated_at);
  }

  const assignmentState = ASSIGNMENT_STATES.includes(row.assignment_status) ? row.assignment_status : 'unknown';
  return {
    assignmentID,
    attemptID,
    workerID,
    workerName: boundedName(row.ledger_worker_name) ?? boundedName(row.worker_name) ?? 'unknown',
    workerState: sessionState(info),
    assignmentState,
    workState,
    admissionState,
    updatedAt,
    reason,
  };
}

// Page active or attention assignment work through an immutable created
// keyset. The cursor advances past every scanned candidate, including omitted
// rows, so a filtered page cannot duplicate or skip a later candidate.
export async function readCrewWorkPage({ db, manager, managerProject, getSessionInfo, location, options }) {
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('the assignment board requires the mailbox database');
  }
  const notes = [];
  let anchor = decodeWorkCursor(options.cursor, manager, options.view);

  const select = (current, limit) => {
    const conditions = ['a.manager_session = ?', options.view === 'attention' ? WORK_ATTENTION_SQL : WORK_ACTIVE_SQL];
    const params = [manager];
    if (current) {
      conditions.push('(a.created_at < ? OR (a.created_at = ? AND a.id < ?))');
      params.push(current.createdAt, current.createdAt, current.id);
    }
    params.push(limit);
    return db.prepare(
      `SELECT a.id AS assignment_id, a.worker_session, a.worker_name,
              a.status AS assignment_status,
              a.created_at, a.updated_at AS assignment_updated_at,
              t.id AS verified_attempt_id, t.state AS attempt_state, t.updated_at AS attempt_updated_at,
              o.id AS outbox_id, o.status AS outbox_status,
              o.superseded_at AS outbox_superseded_at, o.updated_at AS outbox_updated_at,
              w.session_id AS ledger_worker_id, w.name AS ledger_worker_name, w.status AS ledger_worker_status
       FROM assignments a
       LEFT JOIN workers w
         ON w.session_id = a.worker_session AND w.manager = a.manager_session
       LEFT JOIN assignment_attempts t
         ON t.id = a.current_attempt_id
        AND t.assignment_id = a.id
        AND t.manager_session = a.manager_session
        AND t.worker_session = a.worker_session
       LEFT JOIN assignment_outbox o
         ON o.id = (
           SELECT o2.id FROM assignment_outbox o2
           WHERE o2.attempt_id = a.current_attempt_id
             AND o2.assignment_id = a.id
             AND o2.kind = 'assignment'
             AND o2.recipient_session = a.worker_session
            ORDER BY o2.created_at DESC, o2.rowid DESC LIMIT 1
         )
        AND o.assignment_id = a.id
        AND o.kind = 'assignment'
        AND o.recipient_session = a.worker_session
       WHERE ${conditions.join(' AND ')}
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT ?`
    ).all(...params);
  };

  const rows = [];
  let scanned = 0;
  let omittedUnverified = 0;
  let omittedLedger = 0;
  let omittedMalformed = 0;
  let unverifiedAttempt = 0;
  let complete = false;
  let capped = false;
  const infoCache = new Map();
  const infoFor = async (sessionID) => {
    if (infoCache.has(sessionID)) return infoCache.get(sessionID);
    const info = await readExactSessionInfo(getSessionInfo, sessionID);
    infoCache.set(sessionID, info);
    return info;
  };

  while (rows.length < options.limit) {
    if (scanned >= WORK_SCAN_MAX) { capped = true; break; }
    const chunkLimit = Math.min(WORK_CHUNK, WORK_SCAN_MAX - scanned);
    const candidates = select(anchor, chunkLimit + 1);
    const hasMore = candidates.length > chunkLimit;
    const chunk = candidates.slice(0, chunkLimit);
    if (chunk.length === 0) { complete = true; break; }

    let stopped = false;
    for (let index = 0; index < chunk.length; index += 1) {
      const candidate = chunk[index];
      scanned += 1;
      const createdAt = finiteNumber(candidate.created_at);
      const assignmentID = boundedId(candidate.assignment_id);
      // Without a valid immutable sort key the page cannot advance safely.
      // Fail closed instead of re-reading the same corrupt row forever.
      if (createdAt === null || !assignmentID) {
        throw new Error('the assignment board returned a malformed sort key');
      }
      anchor = { createdAt, id: assignmentID };
      if (!candidate.ledger_worker_id) { omittedLedger += 1; continue; }

      const info = await infoFor(candidate.worker_session);
      if (!workerInScope(info, managerProject, location)) { omittedUnverified += 1; continue; }

      const row = projectWorkRow(candidate, info);
      if (!row) { omittedMalformed += 1; continue; }
      if (row.attemptID === null) unverifiedAttempt += 1;
      rows.push(row);
      if (rows.length === options.limit) {
        if (index === chunk.length - 1 && !hasMore) complete = true;
        stopped = true;
        break;
      }
    }
    if (stopped) break;
    if (!hasMore) { complete = true; break; }
  }

  const nextCursor = complete || !anchor ? null : encodeWorkCursor(manager, options.view, anchor);
  if (omittedUnverified > 0) {
    notes.push(`${omittedUnverified} assignment(s) were omitted because the worker could not be verified in this project.`);
  }
  if (omittedLedger > 0) {
    notes.push(`${omittedLedger} assignment(s) were omitted because the worker ledger row is missing or belongs to another manager.`);
  }
  if (omittedMalformed > 0) {
    notes.push(`${omittedMalformed} assignment(s) were omitted because their identity metadata was unreadable.`);
  }
  if (unverifiedAttempt > 0) {
    notes.push(`${unverifiedAttempt} assignment(s) have an unverified current attempt; work and admission are shown as unknown.`);
  }
  if (capped) {
    notes.push(`Read stopped after ${WORK_SCAN_MAX} assignment rows; more may match. Use the cursor to continue.`);
  }
  return { rows, nextCursor, notes };
}

function projectRunStep(step) {
  if (!step || typeof step !== 'object') return null;
  if (!PHASES.includes(step.phase)) return null;
  if (!Number.isInteger(step.slot) || step.slot < 1 || step.slot > 3) return null;
  const worker = boundedId(step.worker);
  if (!worker) return null;
  const output = typeof step.output === 'string' ? step.output : '';
  if (!output || output.length > MAX_OUTPUT_CHARS || /[\r\n]/.test(output)) return null;
  if (!Number.isInteger(step.generation) || step.generation < 1) return null;
  if (!STEP_STATES.includes(step.state)) return null;
  const assignmentID = step.assignmentID === null || step.assignmentID === undefined ? null : boundedId(step.assignmentID);
  const attemptID = step.attemptID === null || step.attemptID === undefined ? null : boundedId(step.attemptID);
  if ((step.assignmentID !== null && step.assignmentID !== undefined && !assignmentID) ||
    (step.attemptID !== null && step.attemptID !== undefined && !attemptID)) return null;
  const workState = step.workState === null || step.workState === undefined
    ? null
    : (WORK_STATES.includes(step.workState) ? step.workState : null);
  const admissionState = step.admissionState === null || step.admissionState === undefined
    ? null
    : (ADMISSION_STATES.includes(step.admissionState) ? step.admissionState : null);
  return {
    phase: step.phase,
    slot: step.slot,
    worker,
    output,
    generation: step.generation,
    state: step.state,
    assignmentID,
    attemptID,
    workState,
    admissionState,
    updatedAt: finiteNumber(step.updatedAt),
  };
}

function redactedRun(run) {
  return {
    runID: run.runID,
    status: 'attention',
    createdAt: finiteNumber(run.createdAt),
    updatedAt: finiteNumber(run.updatedAt),
    steps: [],
  };
}

// Project a bounded readRuns page. A run whose current worker is outside this
// project, cannot be verified, or has an unreadable step is returned with the
// manager's run ID only: status attention and no steps, worker IDs or output
// labels. No brief, report, review, source proof or error text is ever copied.
export async function readCrewRunPage({ readRuns, manager, managerProject, getSessionInfo, location, options }) {
  if (typeof readRuns !== 'function') {
    throw new ManagerControlError('the run board is not available in this build.');
  }
  const page = await readRuns({
    manager,
    limit: options.limit,
    ...(options.cursor ? { cursor: options.cursor } : {}),
  });
  if (!page || typeof page !== 'object' || !Array.isArray(page.runs)) {
    throw new Error('the run board returned a malformed page');
  }
  if (page.runs.length > options.limit) {
    throw new Error('the run board returned more runs than requested');
  }
  if (page.nextCursor !== null && page.nextCursor !== undefined &&
    (typeof page.nextCursor !== 'string' || !page.nextCursor || page.nextCursor.length > MAX_CURSOR_CHARS)) {
    throw new Error('the run board returned a malformed cursor');
  }

  const notes = [];
  const infoCache = new Map();
  const infoFor = async (sessionID) => {
    if (infoCache.has(sessionID)) return infoCache.get(sessionID);
    const info = await readExactSessionInfo(getSessionInfo, sessionID);
    infoCache.set(sessionID, info);
    return info;
  };

  const runs = [];
  let redacted = 0;
  for (const run of page.runs) {
    if (!run || typeof run !== 'object') throw new Error('the run board returned a malformed run row');
    const runID = boundedId(run.runID);
    if (!runID) throw new Error('the run board returned a malformed run id');
    if (!RUN_STATUSES.includes(run.status) || !Array.isArray(run.steps)) {
      redacted += 1;
      runs.push(redactedRun({ ...run, runID }));
      continue;
    }

    const steps = [];
    const seen = new Set();
    let bad = false;
    for (const rawStep of run.steps) {
      const step = projectRunStep(rawStep);
      if (!step) { bad = true; break; }
      const key = `${step.phase}:${step.slot}`;
      if (seen.has(key)) { bad = true; break; }
      seen.add(key);
      const info = await infoFor(step.worker);
      if (!workerInScope(info, managerProject, location)) { bad = true; break; }
      steps.push(step);
    }
    if (bad) {
      redacted += 1;
      runs.push(redactedRun({ ...run, runID }));
      continue;
    }
    runs.push({
      runID,
      status: run.status,
      createdAt: finiteNumber(run.createdAt),
      updatedAt: finiteNumber(run.updatedAt),
      steps,
    });
  }
  if (redacted > 0) {
    notes.push(`${redacted} run(s) are shown as attention because a current worker could not be verified in this project or a step was unreadable.`);
  }
  return { runs, nextCursor: typeof page.nextCursor === 'string' ? page.nextCursor : null, notes };
}

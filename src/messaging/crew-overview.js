// One-call crew snapshot for the live OpenCrew panel.
//
// The panel shows, for each of the manager's workers in this project: whether
// it is running, its live tracked tasks in plain words (the one that needs the
// manager first), whether a task stalled or needs the manager, and the
// worker's latest reply. Everything is
// read in one RPC so the window can refresh on every change event without
// paging or a second round trip.
//
// Scope is the same as the roster: the manager's own workers whose project
// matches the manager's, or whose unverified project is at this exact panel
// directory. Text that leaves this module is bounded: a one-line task summary,
// a short role and a short reply excerpt, never a whole brief or report.
// Nothing here writes, wakes or dispatches.
//
// A worker that leads its own crew (sub-crews.js) carries that crew as a
// nested, read-only tree: names, state and the task each one is on. Its
// workers report to it, so their needs are the lead's, not the manager's,
// and they are not counted as needing the manager.

import { readWorkerRoster, sessionState } from './manager-controls.js';
import { atPanelDirectory } from './crew-board.js';
import { makeWorkerModelView } from './worker-model.js';
import { leadOf } from './sub-crews.js';

export const OVERVIEW_MAX_WORKERS = 60;
// Live tasks listed per worker; the rest are counted.
export const OVERVIEW_MAX_TASKS = 8;
// Sub-crew members shown across the whole panel, and how deep.
export const OVERVIEW_MAX_SUB_WORKERS = 40;
const SUB_CREW_LEVELS = 3;
const LIVE_STATUSES = ['open', 'picked_up', 'blocked', 'changes_requested', 'submitted'];
const SUMMARY_CHARS = 140;
const ROLE_CHARS = 120;
const EXCERPT_CHARS = 240;
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}​-‏‪-‮⁦-⁩]+/gu;

// Collapse whitespace and controls to one display line.
export function oneLineText(value, max) {
  if (typeof value !== 'string') return '';
  const flat = value.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return flat.slice(0, Math.max(1, max - 1)).trimEnd() + '…';
}

// The first meaningful line of a task, without the markdown or quote markers
// a manager often starts with.
export function taskSummary(text) {
  if (typeof text !== 'string') return '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^(?:\s*(?:>|#{1,6}|[-*•]|\d+[.)])(?=\s))+/, '').trim();
    if (line) return oneLineText(line, SUMMARY_CHARS);
  }
  return '';
}

function tableExists(db, name) {
  return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name));
}

function finite(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

// What the task is doing now, in the panel's words, and what (if anything)
// the person watching the panel must do about it. A submitted report is the
// manager session's to review: it is sent the report and, if its turn ends
// without a review, one reminder. Only when that reminder went unanswered,
// or the report could not reach it, does the review need the person.
export function taskPhase({ status, workState, admission, stalled, reviewOverdue = false }) {
  if (status === 'accepted' || status === 'reviewed') return { phase: 'done', needs: null };
  if (status === 'closed') return { phase: 'closed', needs: null };
  if (admission === 'failed' && ['open', 'picked_up'].includes(status)) return { phase: 'undelivered', needs: 'delivery' };
  if (stalled) return { phase: 'stalled', needs: 'stalled' };
  if (status === 'blocked') return { phase: 'blocked', needs: 'blocked' };
  if (status === 'submitted') return { phase: 'review', needs: reviewOverdue ? 'review' : null };
  if (status === 'changes_requested') return { phase: 'changes', needs: 'changes' };
  if (status === 'picked_up' || workState === 'picked_up') return { phase: 'working', needs: null };
  if (status === 'open') return { phase: admission === 'admitted' ? 'delivered' : 'queued', needs: null };
  return { phase: 'unknown', needs: null };
}

const ASSIGNMENT_COLUMNS = 'id, manager_session, text, status, current_attempt_id, created_at, updated_at';

// Every live task of a worker, newest first, and the one the card leads
// with: the newest that needs the manager, else the newest live one. A
// worker with nothing live shows its last finished task.
function readTasks(db, workerID, assignmentsReady, reviewer = null) {
  const none = { task: null, tasks: [], moreTasks: 0 };
  if (!assignmentsReady) return none;
  const marks = LIVE_STATUSES.map(() => '?').join(',');
  const live = db.prepare(
    `SELECT ${ASSIGNMENT_COLUMNS} FROM assignments WHERE worker_session=? AND status IN (${marks})
     ORDER BY created_at DESC, id DESC LIMIT ?`
  ).all(workerID, ...LIVE_STATUSES, OVERVIEW_MAX_TASKS + 1);
  if (!live.length) {
    const last = db.prepare(
      `SELECT ${ASSIGNMENT_COLUMNS} FROM assignments WHERE worker_session=? ORDER BY created_at DESC, id DESC LIMIT 1`
    ).get(workerID);
    return last ? { task: describeTask(db, last, reviewer), tasks: [], moreTasks: 0 } : none;
  }
  let moreTasks = 0;
  if (live.length > OVERVIEW_MAX_TASKS) {
    live.length = OVERVIEW_MAX_TASKS;
    const total = db.prepare(`SELECT COUNT(*) AS n FROM assignments WHERE worker_session=? AND status IN (${marks})`).get(workerID, ...LIVE_STATUSES);
    moreTasks = Math.max(0, Number(total?.n ?? 0) - OVERVIEW_MAX_TASKS);
  }
  const tasks = live.map(row => describeTask(db, row, reviewer));
  // Then a report waiting for the manager's review, then the newest.
  return { task: tasks.find(task => task.needs) ?? tasks.find(task => task.phase === 'review') ?? tasks[0], tasks, moreTasks };
}

// reviewer: { session, idleAt } of the manager whose panel this is, or null
// (a sub-crew member, reviewed by its lead).
function describeTask(db, assignment, reviewer = null) {
  const attempt = db.prepare(
    `SELECT id, revision, state, text, idempotency_source, created_at, updated_at FROM assignment_attempts WHERE id=?`
  ).get(assignment.current_attempt_id) ?? null;
  const outbox = db.prepare(
    `SELECT status, superseded_at, admitted_at FROM assignment_outbox
     WHERE attempt_id=? AND kind='assignment' ORDER BY created_at DESC, id DESC LIMIT 1`
  ).get(assignment.current_attempt_id) ?? null;
  const watch = kind => db.prepare(
    `SELECT created_at, status, admitted_at FROM assignment_outbox WHERE attempt_id=? AND kind=? ORDER BY created_at DESC, id DESC LIMIT 1`
  ).get(assignment.current_attempt_id, kind) ?? null;
  const nudge = watch('nudge');
  const stall = watch('stall');
  const admission = outbox
    ? (outbox.status === 'admitted' ? 'admitted' : outbox.superseded_at ? 'superseded' : outbox.status)
    : 'pending';
  const status = assignment.status;
  const workState = attempt?.state ?? null;
  const open = ['open', 'picked_up'].includes(status) && ['created', 'picked_up'].includes(workState);
  const stalled = Boolean(stall) && open;
  let review = null;
  if (status === 'submitted' && workState === 'submitted') {
    const report = watch('report');
    const reminder = watch('review_nudge');
    const sentAt = report?.status === 'admitted' ? finite(report.admitted_at) : null;
    const remindedAt = reminder?.status === 'admitted' ? finite(reminder.admitted_at) : null;
    const ownReview = reviewer && reviewer.session === assignment.manager_session;
    // The reminder reached the manager and its turn after it ended with no
    // review, or the report or reminder could not be delivered.
    const ignored = Boolean(ownReview && remindedAt !== null && reviewer.idleAt !== null && reviewer.idleAt > remindedAt);
    const undeliverable = Boolean(ownReview && (report?.status === 'failed' || reminder?.status === 'failed'));
    review = { sentAt, remindedAt, overdue: ignored || undeliverable };
  }
  const { phase, needs } = taskPhase({ status, workState, admission, stalled, reviewOverdue: review?.overdue === true });
  const handOffable = stalled || status === 'blocked' || status === 'changes_requested';
  // A revision sent by a change request can still go to another worker
  // until this one picks it up. It is not retried: it was just sent.
  const freshRevision = status === 'open' && workState === 'created' && attempt?.idempotency_source === 'review';
  return {
    assignmentID: assignment.id,
    attemptID: assignment.current_attempt_id,
    revision: Number.isSafeInteger(attempt?.revision) ? attempt.revision : null,
    status,
    workState,
    admission,
    phase,
    needs,
    summary: taskSummary(attempt?.text || assignment.text) || '(no task text)',
    createdAt: finite(assignment.created_at),
    updatedAt: finite(attempt?.updated_at ?? assignment.updated_at),
    admittedAt: finite(outbox?.admitted_at),
    nudgedAt: open ? finite(nudge?.created_at) : null,
    stalledAt: stalled ? finite(stall?.created_at) : null,
    canRetry: handOffable,
    canHandOff: handOffable || freshRevision,
    canClose: ['open', 'picked_up', 'blocked', 'changes_requested'].includes(status),
    canReview: status === 'submitted',
    review,
  };
}

// The worker's latest words to its manager: a tracked report with text, or a
// direct message. Only a short excerpt leaves this module.
function readReply(db, workerID, manager, task, tables) {
  const candidates = [];
  if (tables.reports && task) {
    const report = db.prepare(
      `SELECT state, text, created_at FROM assignment_reports
       WHERE assignment_id=? AND text IS NOT NULL AND text != '' ORDER BY created_at DESC, id DESC LIMIT 1`
    ).get(task.assignmentID);
    if (report) candidates.push({ kind: 'report', state: report.state, text: report.text, at: finite(report.created_at) });
  }
  if (tables.mail) {
    const mail = db.prepare(
      `SELECT kind, text, created_at FROM mail WHERE from_session=? AND to_session=? AND kind IN ('send','ask','converse')
       ORDER BY created_at DESC LIMIT 1`
    ).get(workerID, manager);
    if (mail) candidates.push({ kind: 'message', state: null, text: mail.text, at: finite(mail.created_at) });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  const latest = candidates[0];
  const excerpt = oneLineText(latest.text, EXCERPT_CHARS);
  if (!excerpt) return null;
  return { kind: latest.kind, state: latest.state, excerpt, at: latest.at };
}

function sessionTime(info, key) {
  return finite(info?.time?.[key]);
}

// The active crew a worker leads, as a tree. room.left bounds the total.
async function readSubCrew(db, lead, { getSessionInfo, tables, room, level }) {
  if (level > SUB_CREW_LEVELS) return null;
  const rows = db.prepare(`SELECT * FROM workers WHERE manager=? AND status='active' ORDER BY hired_at ASC, session_id ASC LIMIT 50`).all(lead);
  let teamSize = null;
  try { teamSize = leadOf(db, lead)?.team_size ?? null; } catch { teamSize = null; }
  if (!rows.length && !teamSize) return null;
  const members = [];
  let more = 0;
  for (const row of rows) {
    if (room.left <= 0) { more += 1; continue; }
    room.left -= 1;
    let info = null;
    try { info = await getSessionInfo(row.session_id); } catch { info = null; }
    const state = sessionState(info);
    let task = null;
    try { ({ task } = readTasks(db, row.session_id, tables.assignments)); } catch { task = null; }
    members.push({
      sessionID: row.session_id,
      name: oneLineText(row.name, 100) || 'unnamed',
      role: oneLineText(row.role === '(no role description)' ? '' : row.role, ROLE_CHARS),
      state,
      busySince: state === 'running' ? sessionTime(info, 'busy') : null,
      idleSince: state === 'idle' ? sessionTime(info, 'idle') : null,
      task: task ? { phase: task.phase, needs: task.needs, summary: task.summary, updatedAt: task.updatedAt } : null,
      crew: await readSubCrew(db, row.session_id, { getSessionInfo, tables, room, level: level + 1 }),
    });
  }
  const count = node => (node?.members ?? []).reduce((n, m) => n + 1 + count(m.crew), 0);
  const crew = { teamSize, members, more };
  return { ...crew, total: count(crew) + more };
}

export async function readCrewOverview({
  db, manager, managerProject, getSessionInfo, getModelScope, location, retired = false, now = Date.now(),
}) {
  const notes = [];
  const roster = await readWorkerRoster({
    db, manager, getSessionInfo,
    input: { mine: true, cross_project: false, all: retired === true, q: '', limit: 100 },
  });
  for (const note of roster.notes) if (!notes.includes(note)) notes.push(note);

  const tables = {
    assignments: tableExists(db, 'assignments') && tableExists(db, 'assignment_attempts') && tableExists(db, 'assignment_outbox'),
    reports: tableExists(db, 'assignment_reports'),
    mail: tableExists(db, 'mail'),
  };
  const modelView = makeWorkerModelView(getModelScope);
  // The manager's own session is read only when it was reminded to review.
  const reviewer = { session: manager, idleAt: null };
  try {
    if (tables.assignments && db.prepare(
      `SELECT 1 FROM assignment_outbox o JOIN assignments a ON a.id=o.assignment_id
       WHERE a.manager_session=? AND a.status='submitted' AND o.kind='review_nudge' LIMIT 1`
    ).get(manager)) {
      const info = await getSessionInfo(manager);
      if (sessionState(info) === 'idle') reviewer.idleAt = sessionTime(info, 'idle');
    }
  } catch { reviewer.idleAt = null; }
  const subRoom = { left: OVERVIEW_MAX_SUB_WORKERS };
  const workers = [];
  let omitted = 0;
  for (const row of roster.rows) {
    if (row.project === 'unknown' ? !atPanelDirectory(row.info, location) : row.project !== managerProject) {
      omitted += 1;
      continue;
    }
    if (workers.length >= OVERVIEW_MAX_WORKERS) { omitted += 1; continue; }
    const id = row.worker.session_id;
    let task = null;
    let tasks = [];
    let moreTasks = 0;
    let reply = null;
    try {
      ({ task, tasks, moreTasks } = readTasks(db, id, tables.assignments, reviewer));
      reply = readReply(db, id, manager, task, tables);
    } catch {
      notes.push('Some task details could not be read; the rest of the crew is shown.');
    }
    let model = null;
    try { model = await modelView(row.info); } catch { model = null; }
    let crew = null;
    if (row.worker.status === 'active') {
      try { crew = await readSubCrew(db, id, { getSessionInfo, tables, room: subRoom, level: 1 }); }
      catch { notes.push('A sub-crew could not be read; the rest of the crew is shown.'); }
    }
    workers.push({
      sessionID: id,
      name: oneLineText(row.worker.name, 100) || 'unnamed',
      role: oneLineText(row.worker.role === '(no role description)' ? '' : row.worker.role, ROLE_CHARS),
      state: row.state,
      retired: row.worker.status !== 'active',
      hiredAt: finite(row.worker.hired_at),
      busySince: row.state === 'running' ? sessionTime(row.info, 'busy') : null,
      idleSince: row.state === 'idle' ? sessionTime(row.info, 'idle') : null,
      model,
      task,
      tasks,
      moreTasks,
      reply,
      crew,
    });
  }
  if (omitted > 0) notes.push(`${omitted} worker(s) outside this project or view were left out.`);

  // Needs-you first, then running, then everyone else by most recent change.
  const rank = worker => (worker.retired ? 3 : worker.task?.needs ? 0 : worker.state === 'running' ? 1 : 2);
  const changed = worker => Math.max(worker.task?.updatedAt ?? 0, worker.reply?.at ?? 0, worker.hiredAt ?? 0);
  workers.sort((a, b) => rank(a) - rank(b) || changed(b) - changed(a) || a.sessionID.localeCompare(b.sessionID));

  const active = workers.filter(worker => !worker.retired);
  const counts = {
    workers: active.length,
    running: active.filter(worker => worker.state === 'running').length,
    idle: active.filter(worker => worker.state === 'idle').length,
    needsYou: workers.filter(worker => worker.task?.needs).length,
    stalled: workers.filter(worker => worker.tasks.some(task => task.needs === 'stalled')).length,
    retired: workers.length - active.length,
    subWorkers: active.reduce((n, worker) => n + (worker.crew?.total ?? 0), 0),
  };
  return { now, counts, workers, more: roster.nextCursor !== null, notes };
}

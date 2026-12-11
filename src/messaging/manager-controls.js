// Manager ownership and truthful scoped discovery for Session Link.
//
// Everything in this module is either a pure input/normalisation helper or a
// read surface over the injected mailbox and public 2.2.5 session API. It does
// not decide who the caller is: server.js passes the host-authenticated
// call.sessionID. Roster reads are bounded and discovery never falls back to a
// direct SQLite read of OpenCode's private database.

import { isAbsolute } from 'node:path';

export const ROSTER_DEFAULT_LIMIT = 25;
export const ROSTER_MAX_LIMIT = 100;
export const DISCOVERY_DEFAULT_LIMIT = 50;
export const DISCOVERY_MAX_LIMIT = 100;
const ROSTER_SCAN_MAX = 500;
const MAX_SEARCH_CHARS = 200;
const MAX_WORKER_KEY_CHARS = 200;

const ROSTER_KEYS = ['mine', 'cross_project', 'all', 'q', 'limit', 'cursor'];
const DISCOVERY_KEYS = ['all', 'cross_project', 'archived', 'q', 'limit', 'cursor'];
const ASSIGN_KEYS = ['worker', 'text'];
const SET_MODEL_KEYS = ['worker', 'model', 'effort', 'variant'];
const FIRE_KEYS = ['worker', 'delete_session'];
const STOP_KEYS = ['worker'];

export class ManagerControlError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ManagerControlError';
  }
}

export function managerOf(call) {
  const id = typeof call?.sessionID === 'string' ? call.sessionID.trim() : '';
  if (!id) throw new ManagerControlError('this tool call has no authenticated session identity; no worker action was taken.');
  return id;
}

// The host does not enforce JSON-Schema additionalProperties (2.2.5), so every
// manager tool re-validates its own keys before doing anything.
export function requireInput(input, allowed, label) {
  const value = input === undefined || input === null ? {} : input;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ManagerControlError(`${label} input must be an object.`);
  }
  const extra = Object.keys(value).filter(key => !allowed.includes(key));
  if (extra.length) {
    throw new ManagerControlError(`unsupported input field(s): ${extra.join(', ')}. ${label} accepts only ${allowed.join(', ')}.`);
  }
  return value;
}

export function readWorkerKey(input) {
  const key = typeof input?.worker === 'string' ? input.worker.trim() : '';
  if (!key) throw new ManagerControlError('"worker" must be a non-empty string.');
  if (key.length > MAX_WORKER_KEY_CHARS) {
    throw new ManagerControlError(`"worker" must be at most ${MAX_WORKER_KEY_CHARS} characters.`);
  }
  return key;
}

export function readText(input) {
  const text = typeof input?.text === 'string' ? input.text.trim() : '';
  if (!text) throw new ManagerControlError('"text" must be a non-empty string.');
  return text;
}

export function readBoolean(input, key, fallback) {
  if (input?.[key] === undefined) return fallback;
  if (typeof input[key] !== 'boolean') throw new ManagerControlError(`"${key}" must be a boolean.`);
  return input[key];
}

export function readLimit(input, fallback, max) {
  if (input?.limit === undefined) return fallback;
  const value = input.limit;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw new ManagerControlError(`"limit" must be an integer from 1 to ${max}.`);
  }
  return value;
}

export function readQuery(input) {
  if (input?.q === undefined) return '';
  if (typeof input.q !== 'string') throw new ManagerControlError('"q" must be a string.');
  if (input.q.length > MAX_SEARCH_CHARS) {
    throw new ManagerControlError(`"q" must be at most ${MAX_SEARCH_CHARS} characters.`);
  }
  return input.q.trim();
}

export function readCursor(input, label) {
  if (input?.cursor === undefined) return '';
  if (typeof input.cursor !== 'string' || !input.cursor.trim()) {
    throw new ManagerControlError(`invalid cursor. Pass the cursor value from a previous ${label} response.`);
  }
  return input.cursor;
}

// ---- worker ownership ----

// Exact full session ID or exact recorded name, restricted to the authenticated
// manager and, unless explicitly requested otherwise, to active ledger rows.
// Prefixes are deliberately not accepted for mutations.
export function findOwnedWorker(db, manager, key, { activeOnly = true } = {}) {
  const status = activeOnly ? ` AND status='active'` : '';
  const byId = db.prepare(`SELECT * FROM workers WHERE session_id=? AND manager=?${status}`).get(key, manager);
  if (byId) return byId;
  const byName = db.prepare(
    `SELECT * FROM workers WHERE name=? AND manager=?${status} ORDER BY hired_at DESC, session_id ASC`
  ).all(key, manager);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) return { ambiguous: byName };
  return null;
}

export function requireOwnedWorker(db, manager, key) {
  const worker = findOwnedWorker(db, manager, key);
  if (!worker) {
    throw new ManagerControlError(`no active worker named or with ID "${key}" is managed by this session (not found).`);
  }
  if (worker.ambiguous) {
    const matches = worker.ambiguous.map(row => `${row.name} (${row.session_id})`).join(', ');
    throw new ManagerControlError(`ambiguous worker name "${key}" matches ${matches}. Use the full session ID.`);
  }
  return worker;
}

export function recheckOwnedWorker(db, manager, sessionID) {
  return db.prepare(`SELECT * FROM workers WHERE session_id=? AND manager=? AND status='active'`).get(sessionID, manager) ?? null;
}

// ---- live state ----

export function sessionState(info) {
  if (!info || typeof info !== 'object') return 'unknown';
  if (info.time?.archived !== undefined && info.time.archived !== null) return 'archived';
  if (!info.time || typeof info.time !== 'object') return 'unknown';
  const hasBusy = info.time.busy !== undefined && info.time.busy !== null;
  const hasIdle = info.time.idle !== undefined && info.time.idle !== null;
  if (!hasBusy && !hasIdle) return 'idle';
  if ((hasBusy && !(typeof info.time.busy === 'number' && Number.isFinite(info.time.busy))) ||
    (hasIdle && !(typeof info.time.idle === 'number' && Number.isFinite(info.time.idle)))) return 'unknown';
  const busy = hasBusy ? info.time.busy : 0;
  const idle = hasIdle ? info.time.idle : 0;
  return busy > idle ? 'running' : 'idle';
}

export function workerProject(info) {
  return typeof info?.projectID === 'string' && info.projectID ? info.projectID : 'unknown';
}

// ---- roster cursor (opaque to callers, stable order hired_at DESC, id ASC) ----

export function encodeRosterCursor(worker) {
  const hiredAt = Number(worker?.hired_at ?? worker?.hiredAt);
  const sessionID = String(worker?.session_id ?? worker?.sessionID ?? '');
  return Buffer.from(JSON.stringify({ v: 1, h: hiredAt, s: sessionID })).toString('base64url');
}

export function decodeRosterCursor(cursor) {
  if (!cursor) return null;
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new ManagerControlError('invalid cursor. Pass the cursor value from a previous session_link_workers response.');
  }
  if (!parsed || parsed.v !== 1 || !Number.isFinite(parsed.h) ||
    typeof parsed.s !== 'string' || !parsed.s) {
    throw new ManagerControlError('invalid cursor. Pass the cursor value from a previous session_link_workers response.');
  }
  return { hiredAt: parsed.h, sessionID: parsed.s };
}


// ---- scoped roster (reusable read surface for tools and a later panel) ----
//
// Default: the caller's own workers in the caller's project. mine:false widens
// to every manager in the same project. cross_project:true widens to all
// projects (own workers unless mine:false). Rows whose session can no longer be
// read are labelled unknown, never idle. Own rows are not hidden merely because
// their project cannot be checked.
export async function readWorkerRoster({ db, manager, input, getSessionInfo, match }) {
  const options = requireInput(input, ROSTER_KEYS, 'session_link_workers');
  const mine = readBoolean(options, 'mine', true);
  const crossProject = readBoolean(options, 'cross_project', false);
  const includeRetired = readBoolean(options, 'all', false);
  const q = readQuery(options);
  const limit = readLimit(options, ROSTER_DEFAULT_LIMIT, ROSTER_MAX_LIMIT);
  let anchor = decodeRosterCursor(readCursor(options, 'session_link_workers'));

  let callerInfo = null;
  try { callerInfo = await getSessionInfo(manager); } catch { /* unknown project, still own rows */ }
  const callerProject = workerProject(callerInfo);

  if (!crossProject && !mine && callerProject === 'unknown') {
    throw new ManagerControlError("cannot determine this session's project; pass cross_project:true or mine:true.");
  }

  const needle = q.toLowerCase();
  // Internal pre-read narrowing for callers that must not search fields they
  // do not expose. It runs before any session read, so a nonmatching row costs
  // no native lookup. It is never accepted from tool or RPC input.
  const prefilter = typeof match === 'function' ? match : null;
  const rows = [];
  let scanned = 0;
  let omittedUnknownProject = 0;
  let complete = false;
  let capHit = false;

  // Bounded stable scan: check literal search before native reads. SQLite
  // lower() is ASCII-only, so it cannot be an authoritative search filter.
  // Advance past every scanned row, including search and project exclusions.
  while (rows.length < limit) {
    if (scanned >= ROSTER_SCAN_MAX) { capHit = true; break; }
    const chunkLimit = Math.min(limit - rows.length, ROSTER_SCAN_MAX - scanned);
    const conditions = [];
    const params = [];
    if (mine) { conditions.push('manager=?'); params.push(manager); }
    if (!includeRetired) conditions.push("status='active'");
    if (anchor) {
      conditions.push('(hired_at < ? OR (hired_at = ? AND session_id > ?))');
      params.push(anchor.hiredAt, anchor.hiredAt, anchor.sessionID);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const chunk = db.prepare(
      `SELECT * FROM workers ${where} ORDER BY hired_at DESC, session_id ASC LIMIT ?`
    ).all(...params, chunkLimit);
    if (chunk.length === 0) { complete = true; break; }
    for (const worker of chunk) {
      scanned++;
      anchor = { hiredAt: Number(worker.hired_at), sessionID: worker.session_id };
      if (needle && ![worker.name, worker.role, worker.title, worker.session_id, worker.manager]
        .some(value => typeof value === 'string' && value.toLowerCase().includes(needle))) continue;
      if (prefilter) {
        let keep = false;
        try { keep = prefilter(worker) === true; } catch { keep = false; }
        if (!keep) continue;
      }
      let info = null;
      try { info = await getSessionInfo(worker.session_id); } catch { /* unknown */ }
      const state = sessionState(info);
      const project = workerProject(info);
      if (!crossProject) {
        if (!mine && project !== callerProject) {
          if (project === 'unknown') omittedUnknownProject++;
          continue;
        }
        if (mine && callerProject !== 'unknown' && project !== callerProject && project !== 'unknown') continue;
      }
      rows.push({ worker, info, state, project });
    }
    if (chunk.length < chunkLimit) { complete = true; break; }
    if (rows.length >= limit) { complete = false; break; }
  }

  const nextCursor = complete || !anchor ? null : encodeRosterCursor(anchor);
  const notes = [];
  if (!crossProject && callerProject === 'unknown') {
    notes.push('The caller project could not be determined; own worker rows are shown with project: unknown.');
  }
  if (omittedUnknownProject > 0) {
    notes.push(`${omittedUnknownProject} scanned worker(s) with an unverifiable project were omitted from the same-project scope.`);
  }
  if (capHit) notes.push(`Read stopped after ${ROSTER_SCAN_MAX} ledger rows; more may match. Use the cursor to continue.`);
  const scope = crossProject
    ? (mine ? 'own+all-projects' : 'all-projects')
    : (mine ? 'own+same-project' : 'same-project');
  return { rows, nextCursor, scope, callerProject, notes, limit, scanned, complete };
}

// ---- fire (retire only) ----

export function fireOwnedWorker({ db, manager, input }) {
  const options = requireInput(input, FIRE_KEYS, 'session_link_fire');
  if (options.delete_session !== undefined) {
    if (typeof options.delete_session !== 'boolean') {
      throw new ManagerControlError('"delete_session" must be a boolean.');
    }
    if (options.delete_session) {
      throw new ManagerControlError('delete_session is not supported; fire retires without stopping or deleting.');
    }
  }
  const worker = requireOwnedWorker(db, manager, readWorkerKey(options));
  const changed = db.prepare(
    `UPDATE workers SET status='fired', fired_at=? WHERE session_id=? AND manager=? AND status='active'`
  ).run(Date.now(), worker.session_id, manager);
  if (Number(changed.changes ?? 0) !== 1) {
    throw new ManagerControlError(`no active worker named or with ID "${worker.name}" is managed by this session (not found).`);
  }
  return worker;
}

// ---- stop (interruption request, never a cancellation claim) ----

export async function stopOwnedWorker({ db, manager, input, session }) {
  const options = requireInput(input, STOP_KEYS, 'session_link_stop_worker');
  const worker = requireOwnedWorker(db, manager, readWorkerKey(options));
  const label = `worker "${worker.name}" (${worker.session_id})`;

  let before = null;
  let beforeError = null;
  try {
    before = await session.get({ sessionID: worker.session_id });
  } catch (error) {
    beforeError = error?.message ?? String(error);
  }

  // The session read is asynchronous; re-check the original session ID (never a
  // re-resolved mutable name) so a retire/re-hire during the await cannot
  // authorize interrupting the old session.
  if (!recheckOwnedWorker(db, manager, worker.session_id)) {
    throw new ManagerControlError(`this session no longer manages worker "${worker.name}" (${worker.session_id}); no interruption was requested.`);
  }

  if (!before) {
    return {
      worker, attempted: false, before: 'unknown', after: 'unknown',
      message: `Stop not attempted: ${label} is observed unknown.` +
        (beforeError ? ` Session read failed: ${beforeError}.` : ''),
    };
  }
  const beforeState = sessionState(before);
  if (beforeState === 'archived') {
    return { worker, attempted: false, before: 'archived', after: 'archived', message: `Stop not attempted: ${label} is observed archived.` };
  }
  if (beforeState !== 'running') {
    return { worker, attempted: false, before: beforeState, after: beforeState, message: `Stop not attempted: ${label} is observed ${beforeState}.` };
  }

  let failure = null;
  try {
    if (typeof session.interrupt !== 'function') throw new Error('this host does not support session interruption');
    await session.interrupt({ sessionID: worker.session_id });
  } catch (error) {
    failure = error?.message ?? String(error);
  }

  let after = 'unknown';
  try {
    after = sessionState(await session.get({ sessionID: worker.session_id }));
  } catch { /* observed unknown */ }

  const attempted = failure
    ? `attempted=yes (request failed: ${failure})`
    : 'attempted=yes';
  return {
    worker, attempted: true, before: 'running', after, failure,
    message: `Stop request for ${label}: ${attempted}; observed before=running; observed after=${after}. ` +
      'Interruption was requested only; it does not cancel external processes, OS jobs, or work already done, and cleanup is not guaranteed.',
  };
}

// ---- discovery (public session.list pagination, pinned 2.2.5) ----

export function normalizeDirectory(dir, platform = process.platform) {
  if (typeof dir !== 'string') return '';
  // Windows paths are case-insensitive and accept either separator. Other
  // platforms are case-sensitive and treat a backslash as a filename byte.
  const value = platform === 'win32' ? dir.replace(/\\/g, '/').toLowerCase() : dir;
  const stripped = value.replace(/\/+$/, '');
  if (stripped) return stripped;
  return value.startsWith('/') ? '/' : '';
}

// Trust only a page that matches the filters we asked the host for. A
// malformed reply or a row from another project/archive/parent scope is denied
// instead of being displayed as if it belonged here.
function validateDiscoveryPage(response, filters) {
  const data = Array.isArray(response?.data) ? response.data : Array.isArray(response) ? response : null;
  if (!data) {
    throw new ManagerControlError('session discovery returned a malformed page (no session list); no results were trusted.');
  }
  for (const info of data) {
    if (!info || typeof info.id !== 'string' || !info.id) {
      throw new ManagerControlError('session discovery returned a malformed session row; no results were trusted.');
    }
    if (filters.project && info.projectID !== filters.project) {
      throw new ManagerControlError('session discovery returned a session outside the requested project; no results were trusted.');
    }
    if (filters.directory &&
      normalizeDirectory(info.location?.directory ?? info.directory) !== normalizeDirectory(filters.directory)) {
      throw new ManagerControlError('session discovery returned a session outside the requested directory; no results were trusted.');
    }
    if (filters.parentID === null && (info.parentID ?? info.parent_id)) {
      throw new ManagerControlError('session discovery returned a child session when roots were requested; no results were trusted.');
    }
    if (filters.archived === false && info.time?.archived !== undefined && info.time.archived !== null) {
      throw new ManagerControlError('session discovery returned an archived session when active sessions were requested; no results were trusted.');
    }
    if (filters.archived === true && (info.time?.archived === undefined || info.time.archived === null)) {
      throw new ManagerControlError('session discovery returned an active session when archived sessions were requested; no results were trusted.');
    }
  }
  const next = response?.cursor?.next;
  if (next !== undefined && next !== null && typeof next !== 'string') {
    throw new ManagerControlError('session discovery returned a malformed cursor; no results were trusted.');
  }
  return { data, next: typeof next === 'string' ? next : null };
}

// Fetch exactly the visible rows still needed (limit - collected) per native
// page. Filters the host cannot express (literal title match, excluding self)
// run after each page; a filtered-empty page with a next cursor is reported as
// "more pages exist", never as "nothing found".
export async function discoverSessions({ session, manager, callerInfo, input, approvedChildren = new Set() }) {
  const options = requireInput(input, DISCOVERY_KEYS, 'session_link_list');
  const includeChildren = readBoolean(options, 'all', false);
  const crossProject = readBoolean(options, 'cross_project', false);
  const archived = readBoolean(options, 'archived', false);
  const q = readQuery(options);
  const limit = readLimit(options, DISCOVERY_DEFAULT_LIMIT, DISCOVERY_MAX_LIMIT);
  const cursor = readCursor(options, 'session_link_list');

  const filters = { order: 'desc', archived };
  // Roots only unless an active legacy hire is a native child. The ledger is a
  // local approved-child predicate; ordinary subagent children stay hidden.
  if (!includeChildren && approvedChildren.size === 0) filters.parentID = null;
  if (!crossProject) {
    const project = callerInfo?.projectID;
    const directory = callerInfo?.location?.directory;
    if (typeof project === 'string' && project) filters.project = project;
    else if (typeof directory === 'string' && isAbsolute(directory)) filters.directory = directory;
    else {
      throw new ManagerControlError("cannot determine this session's project or directory; pass cross_project:true to search all projects.");
    }
  }
  // The host search is LIKE '%q%' (raw % and _ are wildcards). It is a superset
  // prefilter only; the literal, case-insensitive re-filter below is authoritative.
  if (q && /^[\x00-\x7F]*$/.test(q)) filters.search = q;
  if (cursor) filters.cursor = cursor;

  const needle = q.toLowerCase();
  const collected = [];
  const seenIds = new Set();
  const seenCursors = new Set(cursor ? [cursor] : []);
  let nextCursor = null;
  let rawCount = 0;
  let pages = 0;
  let fetchLimit = limit;
  let capped = false;
  let limitOverrun = false;
  const MAX_PAGES = 10;
  while (true) {
    filters.limit = fetchLimit;
    let response;
    try {
      response = await session.list(filters);
    } catch (error) {
      throw new ManagerControlError(`session discovery failed: ${error?.message ?? error}`);
    }
    const page = validateDiscoveryPage(response, filters);
    rawCount += page.data.length;
    pages++;
    if (page.data.length > fetchLimit) limitOverrun = true;
    for (const info of page.data) {
      if (info.id === manager || seenIds.has(info.id)) continue;
      const parentId = info.parentID ?? info.parent_id ?? null;
      if (!includeChildren && parentId && !approvedChildren.has(info.id)) continue;
      if (needle) {
        const title = typeof info.title === 'string' ? info.title : '';
        if (!title.toLowerCase().includes(needle)) continue;
      }
      seenIds.add(info.id);
      collected.push({
        id: info.id,
        title: info.title ?? '',
        agent: info.agent ?? '',
        directory: info.location?.directory ?? info.directory ?? '',
        projectID: info.projectID ?? 'unknown',
        updated: info.time?.updated ?? null,
        parentId: info.parentID ?? info.parent_id ?? null,
      });
    }
    nextCursor = page.next;
    const remaining = limit - collected.length;
    if (!nextCursor) break;
    // A repeated cursor is a host anomaly even when this page was full enough
    // to end the request. Fail closed instead of returning a loop cursor.
    if (seenCursors.has(nextCursor)) {
      throw new ManagerControlError('session discovery returned a repeated cursor; no results were trusted.');
    }
    if (remaining <= 0) break;
    seenCursors.add(nextCursor);
    // Continue across pages that are entirely hidden by local filters (self,
    // unapproved children, literal q) so a filtered first page cannot hide a
    // later visible row. The scan stays bounded; when the bound is reached the
    // last native cursor is returned as honest continuation, never "none".
    if (pages >= MAX_PAGES) { capped = true; break; }
    fetchLimit = remaining;
    filters.cursor = nextCursor;
  }
  return {
    sessions: collected, nextCursor, rawCount, q, crossProject, includeChildren, archived,
    pages, capped, limitOverrun,
  };
}

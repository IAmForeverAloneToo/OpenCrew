// Read-only Session Crew side panel: server half.
//
// Trust model (OpenCode 2.2.5):
//  - RPC carries no caller identity, so the panel can never act as anyone. It
//    only displays metadata and offers native tab navigation.
//  - The supplied manager session is a display selector, not an identity: it is
//    accepted only when the host reports it at this plugin instance's own
//    location and project. Nothing cross-project is read or returned.
//  - The roster read is the shared readWorkerRoster with mine:true and
//    cross_project:false. Only an explicit field allowlist leaves this module.
//    Role, title, assignment text, reports, evidence and credentials never do.
//  - Every method is a read. No session, mailbox, ledger or assignment row is
//    created, changed, woken or deleted here.

import { makeWorkerModelView } from './worker-model.js';
import {
  ManagerControlError, readBoolean, readCursor, readLimit, readQuery,
  readWorkerRoster, requireInput, workerProject,
} from './manager-controls.js';
import {
  atPanelDirectory, atPanelLocation, readCrewRunPage, readCrewWorkPage,
  readExactSessionInfo, readManagerID, readRunInput, readWorkInput,
} from './crew-board.js';

// A distinct id so a future RPC in the same plugin cannot shadow this one.
export const CREW_PANEL_ID = 'opencode-session-link.crew-panel';
export const PANEL_DEFAULT_LIMIT = 25;
export const PANEL_MAX_LIMIT = 100;
const PANEL_KEYS = ['manager', 'q', 'limit', 'cursor', 'all'];
const UNAVAILABLE_REASON = 'that session is not visible from this panel location';

// Preserve the previous named export; the implementation now lives in
// crew-board.js so the new page readers share the same location guard.
export { atPanelLocation };

const ANY_OBJECT = { type: 'object' };
// Must stay identical to the definition inlined in gui-experimental.cjs.
export const DEFINITION = {
  id: CREW_PANEL_ID,
  methods: {
    crewState: {
      input: {
        type: 'object',
        properties: {
          manager: { type: 'string', minLength: 4, maxLength: 128 },
          q: { type: 'string', maxLength: 200 },
          limit: { type: 'number', minimum: 1, maximum: PANEL_MAX_LIMIT },
          cursor: { type: 'string', minLength: 1, maxLength: 400 },
          all: { type: 'boolean' },
        },
        required: ['manager'],
        additionalProperties: false,
      },
      output: ANY_OBJECT,
    },
    crewWorkPage: {
      input: {
        type: 'object',
        properties: {
          manager: { type: 'string', minLength: 4, maxLength: 128 },
          view: { type: 'string', enum: ['attention', 'active'] },
          limit: { type: 'number', minimum: 1, maximum: 50 },
          cursor: { type: 'string', minLength: 1, maxLength: 400 },
        },
        required: ['manager'],
        additionalProperties: false,
      },
      output: ANY_OBJECT,
    },
    crewRunPage: {
      input: {
        type: 'object',
        properties: {
          manager: { type: 'string', minLength: 4, maxLength: 128 },
          limit: { type: 'number', minimum: 1, maximum: 10 },
          cursor: { type: 'string', minLength: 1, maxLength: 400 },
        },
        required: ['manager'],
        additionalProperties: false,
      },
      output: ANY_OBJECT,
    },
  },
  events: {},
};

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function failure(code, reason) {
  return { status: 'error', code, reason };
}

export function readPanelInput(input) {
  const value = requireInput(input, PANEL_KEYS, 'Session Crew panel');
  const manager = readManagerID(value);
  const q = readQuery(value);
  const limit = readLimit(value, PANEL_DEFAULT_LIMIT, PANEL_MAX_LIMIT);
  const cursor = value.cursor === undefined ? '' : readCursor(value, 'crew panel');
  if (cursor.length > 400) throw new ManagerControlError('invalid cursor. Pass the cursor value from a previous panel page.');
  const all = readBoolean(value, 'all', false);
  return { manager, q, limit, cursor, all };
}

// Accepts the tracked-assignment record from assignments.js
// ({ assignmentId, attemptId, revision, assignmentStatus, workState,
// admissionState, updatedAt }) and the older nested snapshot shape. Only the
// assignment identity, its status, work state, admission state and update time
// are read. Assignment text, attempts and reports are never touched.
function stateText(value) {
  return typeof value === 'string' && value.trim() && value.trim().length <= 40 ? value.trim() : null;
}

export function readAssignmentView(value) {
  if (value === undefined || value === null) return null;
  try {
    if (typeof value !== 'object') {
      return { id: null, state: 'unknown', workState: null, admissionState: null, updated: null, unavailable: true };
    }
    const record = value.assignment && typeof value.assignment === 'object' ? value.assignment : value;
    const rawId = record.assignmentId ?? record.id;
    const id = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : '';
    if (!id || id.length > 120) {
      return { id: null, state: 'unknown', workState: null, admissionState: null, updated: null, unavailable: true };
    }
    const state = stateText(record.assignmentStatus ?? record.status ?? record.state) ?? 'unknown';
    const workState = stateText(record.workState);
    const admissionState = stateText(record.admissionState);
    const rawUpdated = record.updatedAt ?? record.updated_at ?? record.updated;
    const updated = typeof rawUpdated === 'number' && Number.isFinite(rawUpdated)
      ? rawUpdated
      : (typeof rawUpdated === 'string' && rawUpdated.length <= 100 ? rawUpdated : null);
    return { id, state, workState, admissionState, updated };
  } catch {
    // A hostile or corrupt record is reported, never repaired or echoed.
    return { id: null, state: 'unknown', workState: null, admissionState: null, updated: null, unavailable: true };
  }
}

function searchMatches(worker, needle) {
  if (!needle) return true;
  return [worker.name, worker.session_id]
    .some(value => typeof value === 'string' && value.toLowerCase().includes(needle));
}

// Page the shared roster with a pre-read name/session-id filter. The filter
// runs before any worker session read, so an unmatched search costs no native
// lookups beyond the manager locality check. The shared roster's own q is not
// used because it also matches role and title, which this panel must not expose
// even as a search oracle.
async function readPanelPage({ db, manager, managerProject, getSessionInfo, latestAssignment, getModelScope, location, options, notes }) {
  const needle = options.q.toLowerCase();
  const roster = await readWorkerRoster({
    db,
    manager,
    getSessionInfo: id => readExactSessionInfo(getSessionInfo, id),
    input: {
      mine: true,
      cross_project: false,
      all: options.all,
      q: '',
      limit: options.limit,
      ...(options.cursor ? { cursor: options.cursor } : {}),
    },
    match: worker => searchMatches(worker, needle),
  });
  for (const note of roster.notes) if (!notes.includes(note)) notes.push(note);

  let omittedUnverified = 0;
  let omittedProject = 0;
  const visible = [];
  for (const row of roster.rows) {
    // A verified same-project row stays visible even from another directory.
    // An unverified project is projected only at this exact directory, and a
    // known different project is never projected. The project decision is the
    // disk-independent project id, not a directory string.
    if (row.project === 'unknown') {
      if (!atPanelDirectory(row.info, location)) {
        omittedUnverified += 1;
        continue;
      }
    } else if (row.project !== managerProject) {
      omittedProject += 1;
      continue;
    }
    visible.push(row);
  }

  let assignmentUnavailable = 0;
  const rows = [];
  const modelView = makeWorkerModelView(getModelScope);
  for (const row of visible) {
    let assignment = null;
    if (typeof latestAssignment === 'function') {
      try {
        assignment = readAssignmentView(await latestAssignment(row.worker.session_id));
      } catch {
        assignment = { id: null, state: 'unknown', workState: null, admissionState: null, updated: null, unavailable: true };
      }
    }
    if (assignment?.unavailable) assignmentUnavailable += 1;
    rows.push({
      sessionID: row.worker.session_id,
      name: typeof row.worker.name === 'string' && row.worker.name ? row.worker.name : 'unknown',
      state: row.state,
      retired: row.worker.status !== 'active',
      model: await modelView(row.info),
      assignment,
    });
  }
  if (typeof latestAssignment !== 'function') {
    if (rows.length) notes.push('Tracked assignment status is not wired in this build.');
  } else if (assignmentUnavailable > 0) {
    notes.push(`${assignmentUnavailable} worker(s) have no readable assignment record; the rest of each row is shown.`);
  }
  if (omittedUnverified > 0) {
    notes.push(`${omittedUnverified} worker(s) could not be verified at this location and were omitted.`);
  }
  if (omittedProject > 0) {
    notes.push(`${omittedProject} worker(s) could not be shown in the verified project scope and were omitted.`);
  }
  return { workers: rows, nextCursor: roster.nextCursor, scope: roster.scope ?? 'own+same-project' };
}

export function makePanelHandlers({ context, db, getSessionInfo, latestAssignment, getModelScope, readRuns, readRunNotes }) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('the crew panel requires the mailbox database');
  if (typeof getSessionInfo !== 'function') throw new TypeError('the crew panel requires getSessionInfo');

  return {
    async crewState(input) {
      let options;
      try {
        options = readPanelInput(input);
      } catch (error) {
        return failure('INVALID_INPUT', messageOf(error));
      }

      let managerInfo = null;
      managerInfo = await readExactSessionInfo(getSessionInfo, options.manager);
      // Unknown and out-of-location managers get the same answer.
      if (!managerInfo || !atPanelLocation(managerInfo, context?.location)) {
        return { status: 'unavailable', reason: UNAVAILABLE_REASON };
      }

      const notes = [];
      try {
        const page = await readPanelPage({
          db, manager: options.manager, managerProject: workerProject(managerInfo),
          getSessionInfo, latestAssignment, getModelScope, notes, options,
          location: context.location,
        });
        return {
          status: 'ok',
          scope: page.scope,
          workers: page.workers,
          nextCursor: page.nextCursor,
          notes,
        };
      } catch (error) {
        if (error instanceof ManagerControlError) return failure('INVALID_INPUT', error.message);
        // Do not echo SQL, paths or host internals to the window.
        return failure('UNAVAILABLE', 'the worker roster could not be read from this location');
      }
    },

    async crewWorkPage(input) {
      let options;
      try {
        options = readWorkInput(input);
      } catch (error) {
        return failure('INVALID_INPUT', messageOf(error));
      }

      let managerInfo = null;
      managerInfo = await readExactSessionInfo(getSessionInfo, options.manager);
      if (!managerInfo || !atPanelLocation(managerInfo, context?.location)) {
        return { status: 'unavailable', reason: UNAVAILABLE_REASON };
      }

      try {
        const page = await readCrewWorkPage({
          db, manager: options.manager, managerProject: workerProject(managerInfo),
          getSessionInfo, location: context.location, options,
        });
        return { status: 'ok', view: options.view, rows: page.rows, nextCursor: page.nextCursor, notes: page.notes };
      } catch (error) {
        if (error instanceof ManagerControlError) return failure('INVALID_INPUT', error.message);
        return failure('UNAVAILABLE', 'the assignment board could not be read from this location');
      }
    },

    async crewRunPage(input) {
      let options;
      try {
        options = readRunInput(input);
      } catch (error) {
        return failure('INVALID_INPUT', messageOf(error));
      }

      let managerInfo = null;
      managerInfo = await readExactSessionInfo(getSessionInfo, options.manager);
      if (!managerInfo || !atPanelLocation(managerInfo, context?.location)) {
        return { status: 'unavailable', reason: UNAVAILABLE_REASON };
      }
      if (typeof readRuns !== 'function') {
        return { status: 'unavailable', reason: 'the run board is not available in this build' };
      }

      try {
        const page = await readCrewRunPage({
          readRuns, manager: options.manager, managerProject: workerProject(managerInfo),
          getSessionInfo, location: context.location, options,
        });
        let notices = [];
        try {
          if (typeof readRunNotes === 'function') {
            const extra = readRunNotes({ manager: options.manager, runs: page.runs });
            if (Array.isArray(extra)) notices = extra.slice(0, 5).filter(note => typeof note === 'string' && note.length <= 1500);
          }
        } catch { /* Optional history must not hide the underlying read-only board. */ }
        return { status: 'ok', runs: page.runs, nextCursor: page.nextCursor, notes: [...page.notes, ...notices] };
      } catch (error) {
        if (error instanceof ManagerControlError) return failure('INVALID_INPUT', error.message);
        return failure('UNAVAILABLE', 'the run board could not be read from this location');
      }
    },
  };
}

// Registers the read-only panel RPC and returns its disposer. Wiring lives in
// the plugin setup; this module neither registers tools nor opens a session.
export async function registerCrewPanel({ context, db, getSessionInfo, latestAssignment, getModelScope, readRuns, readRunNotes } = {}) {
  if (!context || typeof context.rpc?.register !== 'function') {
    throw new Error('this OpenCode host does not provide plugin RPC; the crew panel was not registered');
  }
  const handlers = makePanelHandlers({ context, db, getSessionInfo, latestAssignment, getModelScope, readRuns, readRunNotes });
  const registration = await context.rpc.register(DEFINITION, handlers);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    try { registration?.dispose?.(); } catch { /* cleanup must not break plugin teardown */ }
  };
}

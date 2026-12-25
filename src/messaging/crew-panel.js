// OpenCrew side panel: server half.
//
// Trust model (OpenCode 2.2.5):
//  - RPC carries no caller identity. The supplied manager session is accepted
//    only when the host reports it at this plugin instance's own location and
//    project. Nothing cross-project is read or returned.
//  - Reads (crewState, crewWorkPage, crewRunPage, crewOverview, crewNotes)
//    never create, change, wake or delete anything. crewOverview returns
//    bounded one-line task summaries and reply excerpts, never whole briefs or
//    reports. crewNotes returns the crew's own notes board (note text and
//    evidence, both capped when posted) and, on request, its Markdown export.
//  - crewAct runs the same manager tools a manager session calls (hire,
//    assign, retry, hand off, review, close, stop, fire), as that manager,
//    with every one of the tool's own ownership and project checks. It is the
//    person at the desktop acting for their own manager session. A plugin
//    option, panelActions: false, turns it off.
//  - The changed event carries only a reason and a time. Panels refetch.

import { makeWorkerModelView } from './worker-model.js';
import {
  ManagerControlError, readBoolean, readCursor, readLimit, readQuery,
  readWorkerRoster, requireInput, workerProject,
} from './manager-controls.js';
import {
  atPanelDirectory, atPanelLocation, readCrewRunPage, readCrewWorkPage,
  readExactSessionInfo, readManagerID, readRunInput, readWorkInput,
} from './crew-board.js';
import { ALL_SESSIONS_KEYS } from './crew-settings.js';
import { oneLineText, readCrewOverview, taskSummary } from './crew-overview.js';

// A distinct id so a future RPC in the same plugin cannot shadow this one.
export const CREW_PANEL_ID = 'opencrew.crew-panel';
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
    crewOverview: {
      input: {
        type: 'object',
        properties: {
          manager: { type: 'string', minLength: 4, maxLength: 128 },
          retired: { type: 'boolean' },
        },
        required: ['manager'],
        additionalProperties: false,
      },
      output: ANY_OBJECT,
    },
    crewNotes: {
      input: {
        type: 'object',
        properties: {
          manager: { type: 'string', minLength: 4, maxLength: 128 },
          q: { type: 'string', maxLength: 200 },
          kind: { type: 'string', enum: ['finding', 'lead', 'ruled_out', 'question'] },
          all: { type: 'boolean' },
          cursor: { type: 'string', minLength: 1, maxLength: 20 },
          markdown: { type: 'boolean' },
        },
        required: ['manager'],
        additionalProperties: false,
      },
      output: ANY_OBJECT,
    },
    crewSettings: {
      input: {
        type: 'object',
        properties: {
          manager: { type: 'string', minLength: 4, maxLength: 128 },
          set: {
            type: 'object',
            properties: {
              stallAfterMs: { type: 'number', minimum: 0, maximum: 86400000 },
              reviewAfterMs: { type: 'number', minimum: 0, maximum: 86400000 },
              keepWarmMs: { type: 'number', minimum: 0, maximum: 86400000 },
              reuseIdleWorkers: { type: 'boolean' },
              keepGoing: { type: 'boolean' },
              finalCheck: { type: 'boolean' },
            },
            additionalProperties: false,
          },
          reset: { type: 'array', maxItems: 6, items: { type: 'string', enum: ['stallAfterMs', 'reviewAfterMs', 'keepWarmMs', 'reuseIdleWorkers', 'keepGoing', 'finalCheck'] } },
          all: { type: 'boolean' },
        },
        required: ['manager'],
        additionalProperties: false,
      },
      output: ANY_OBJECT,
    },
    crewAct: {
      input: {
        type: 'object',
        properties: {
          manager: { type: 'string', minLength: 4, maxLength: 128 },
          action: { type: 'string', enum: ['hire', 'assign', 'retry', 'handoff', 'review', 'close', 'stop', 'fire',
            'goal_create', 'goal_update', 'queue_add', 'queue_cancel', 'queue_pause', 'queue_resume', 'budget_set', 'budget_remove',
            'note_post', 'note_retract', 'checklist_pause', 'checklist_resume', 'checklist_drop'] },
          requestID: { type: 'string', minLength: 8, maxLength: 80 },
          worker: { type: 'string', minLength: 1, maxLength: 128 },
          name: { type: 'string', maxLength: 100 },
          role: { type: 'string', maxLength: 500 },
          text: { type: 'string', maxLength: 20000 },
          model: { type: 'string', maxLength: 200 },
          tier: { type: 'string', enum: ['light', 'standard', 'strong'] },
          assignmentID: { type: 'string', minLength: 1, maxLength: 200 },
          attemptID: { type: 'string', minLength: 1, maxLength: 200 },
          reason: { type: 'string', maxLength: 2000 },
          decision: { type: 'string', enum: ['accepted', 'changes_requested'] },
          title: { type: 'string', maxLength: 200 },
          goalID: { type: 'string', minLength: 1, maxLength: 200 },
          parentGoal: { type: 'string', minLength: 1, maxLength: 200 },
          status: { type: 'string', enum: ['active', 'done', 'dropped'] },
          itemID: { type: 'string', minLength: 1, maxLength: 200 },
          every: { type: 'string', maxLength: 20 },
          priority: { type: 'number', minimum: -100, maximum: 100 },
          scope: { type: 'string', enum: ['each', 'worker', 'crew'] },
          limitUsd: { type: 'number', minimum: 0.01, maximum: 1000000 },
          period: { type: 'string', enum: ['monthly', 'total'] },
          evidence: { type: 'string', maxLength: 2000 },
          source: { type: 'string', maxLength: 300 },
          confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
          noteKind: { type: 'string', enum: ['finding', 'lead', 'ruled_out', 'question'] },
          noteID: { type: 'string', minLength: 6, maxLength: 40 },
        },
        required: ['manager', 'action', 'requestID'],
        additionalProperties: false,
      },
      output: ANY_OBJECT,
    },
  },
  events: {
    changed: {
      schema: {
        type: 'object',
        properties: {
          reason: { type: 'string', maxLength: 40 },
          at: { type: 'number' },
        },
        required: ['reason', 'at'],
        additionalProperties: false,
      },
    },
  },
};

// Goals, the queue and budgets: the person's own organization actions. Each
// runs the manager's opencrew_goal, opencrew_queue or opencrew_budget tool.
export const ORGANIZATION_ACTIONS = ['goal_create', 'goal_update', 'queue_add', 'queue_cancel', 'queue_pause', 'queue_resume', 'budget_set', 'budget_remove'];
// Crew notes: the person adds a note to the board or withdraws one.
export const NOTE_ACTIONS = ['note_post', 'note_retract'];
// The session's checklist (checklist.js): stop it, continue it, remove it.
export const CHECKLIST_ACTIONS = ['checklist_pause', 'checklist_resume', 'checklist_drop'];
const REPLAY_LIMIT = 200;
export const PANEL_ACTIONS = ['hire', 'assign', 'retry', 'handoff', 'review', 'close', 'stop', 'fire', ...ORGANIZATION_ACTIONS, ...NOTE_ACTIONS, ...CHECKLIST_ACTIONS];
const ACT_KEYS = ['manager', 'action', 'requestID', 'worker', 'name', 'role', 'text', 'model', 'tier', 'assignmentID', 'attemptID', 'reason', 'decision',
  'title', 'goalID', 'parentGoal', 'status', 'itemID', 'every', 'priority', 'scope', 'limitUsd', 'period',
  'evidence', 'source', 'confidence', 'noteKind', 'noteID'];
const NOTE_KEYS = ['manager', 'q', 'kind', 'all', 'cursor', 'markdown'];
const NOTE_ID = /^note_[a-f0-9]{6,20}$/;
const ORGANIZATION_TOOL = { goal: 'goal', queue: 'queue', budget: 'budget' };
const GOAL_ID = /^goal_[A-Za-z0-9_-]{1,190}$/;
const ITEM_ID = /^(job|sch)_[A-Za-z0-9_-]{1,190}$/;
const EVERY = /^\s*\d{1,6}\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)?\s*$/i;
const REQUEST_ID = /^[A-Za-z0-9_-]{8,80}$/;
const SESSION_ID = /^ses_[A-Za-z0-9_-]{1,124}$/;

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function failure(code, reason) {
  return { status: 'error', code, reason };
}

export function readPanelInput(input) {
  const value = requireInput(input, PANEL_KEYS, 'OpenCrew panel');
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

function optionalText(value, key, max, { multiline = false } = {}) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > max) {
    throw new ManagerControlError(`"${key}" must be text of at most ${max} characters.`);
  }
  if (!multiline && /[\r\n]/.test(value)) throw new ManagerControlError(`"${key}" must be one line.`);
  return value.trim();
}

function requiredText(value, key, max, options) {
  const text = optionalText(value, key, max, options);
  if (!text) throw new ManagerControlError(`"${key}" is required for this action.`);
  return text;
}

// Strict recheck of the panel action input. The host does not enforce the
// JSON schema (2.2.5), so every key and its shape is checked again here.
export function readActInput(input) {
  const value = requireInput(input, ACT_KEYS, 'crewAct');
  const manager = readManagerID(value);
  const action = value.action;
  if (!PANEL_ACTIONS.includes(action)) throw new ManagerControlError(`"action" must be one of ${PANEL_ACTIONS.join(', ')}.`);
  if (typeof value.requestID !== 'string' || !REQUEST_ID.test(value.requestID)) {
    throw new ManagerControlError('"requestID" must be 8 to 80 letters, digits, - or _.');
  }
  const out = { manager, action, requestID: value.requestID };
  const tier = () => {
    if (value.tier === undefined || value.tier === '') return undefined;
    if (!['light', 'standard', 'strong'].includes(value.tier)) throw new ManagerControlError('"tier" must be light, standard or strong.');
    return value.tier;
  };
  const worker = () => {
    const id = requiredText(value.worker, 'worker', 128);
    if (!SESSION_ID.test(id)) throw new ManagerControlError('"worker" must be the exact worker session id shown by the panel.');
    return id;
  };
  const attempt = () => requiredText(value.attemptID, 'attemptID', 200);
  const goal = (key, required) => {
    const id = required ? requiredText(value[key], key, 200) : optionalText(value[key], key, 200);
    if (!id) return undefined;
    if (!GOAL_ID.test(id)) throw new ManagerControlError(`"${key}" must be a goal id shown by the panel (goal_...).`);
    return id;
  };
  const optionalWorker = () => (value.worker === undefined ? undefined : worker());
  const scope = () => {
    if (!['each', 'worker', 'crew'].includes(value.scope)) throw new ManagerControlError('"scope" must be each, worker or crew.');
    out.scope = value.scope;
    if (value.scope === 'worker') out.worker = worker();
    else if (value.worker !== undefined) throw new ManagerControlError('"worker" only applies to scope "worker".');
  };
  switch (action) {
    case 'hire':
      out.name = requiredText(value.name, 'name', 100);
      out.role = optionalText(value.role, 'role', 500) ?? '';
      out.text = requiredText(value.text, 'text', 20000, { multiline: true });
      out.model = optionalText(value.model, 'model', 200) || undefined;
      out.tier = tier();
      if (out.model && out.tier) throw new ManagerControlError('Choose a model or a tier, not both.');
      if (!out.tier) delete out.tier;
      break;
    case 'assign':
      out.worker = worker();
      out.text = requiredText(value.text, 'text', 20000, { multiline: true });
      out.goalID = goal('goalID', false);
      if (!out.goalID) delete out.goalID;
      out.tier = tier();
      if (!out.tier) delete out.tier;
      break;
    case 'retry':
      out.worker = worker();
      out.attemptID = attempt();
      out.text = requiredText(value.text, 'text', 20000, { multiline: true });
      break;
    case 'handoff':
      out.worker = worker();
      out.attemptID = attempt();
      // Optional: without it the new worker gets the attempt's own task text.
      out.text = optionalText(value.text, 'text', 20000, { multiline: true }) || undefined;
      out.reason = requiredText(value.reason, 'reason', 2000, { multiline: true });
      break;
    case 'review':
      out.assignmentID = requiredText(value.assignmentID, 'assignmentID', 200);
      out.attemptID = attempt();
      if (!['accepted', 'changes_requested'].includes(value.decision)) {
        throw new ManagerControlError('"decision" must be accepted or changes_requested.');
      }
      out.decision = value.decision;
      out.text = optionalText(value.text, 'text', 20000, { multiline: true }) || undefined;
      if (out.decision === 'changes_requested' && !out.text) {
        throw new ManagerControlError('Say what should change; the note is required to request changes.');
      }
      break;
    case 'close':
      out.assignmentID = requiredText(value.assignmentID, 'assignmentID', 200);
      out.attemptID = attempt();
      out.text = optionalText(value.text, 'text', 20000, { multiline: true }) || undefined;
      break;
    case 'stop':
    case 'fire':
      out.worker = worker();
      break;
    case 'goal_create':
      out.title = requiredText(value.title, 'title', 200);
      out.text = optionalText(value.text, 'text', 20000, { multiline: true }) || undefined;
      out.parentGoal = goal('parentGoal', false);
      break;
    case 'goal_update':
      out.goalID = goal('goalID', true);
      if (!['active', 'done', 'dropped'].includes(value.status)) throw new ManagerControlError('"status" must be active, done or dropped.');
      out.status = value.status;
      break;
    case 'queue_add': {
      out.text = requiredText(value.text, 'text', 20000, { multiline: true });
      out.worker = optionalWorker();
      out.goalID = goal('goalID', false);
      const every = optionalText(value.every, 'every', 20);
      if (every) {
        if (!EVERY.test(every)) throw new ManagerControlError('"every" must be an interval like 30m, 2h or 1d.');
        out.every = every;
      }
      if (value.priority !== undefined) {
        if (!Number.isSafeInteger(value.priority) || value.priority < -100 || value.priority > 100) {
          throw new ManagerControlError('"priority" must be a whole number from -100 to 100.');
        }
        out.priority = value.priority;
      }
      break;
    }
    case 'queue_cancel':
      out.itemID = requiredText(value.itemID, 'itemID', 200);
      if (!ITEM_ID.test(out.itemID)) throw new ManagerControlError('"itemID" must be a queued task (job_...) or schedule (sch_...) id shown by the panel.');
      break;
    case 'queue_pause':
    case 'queue_resume':
      out.itemID = optionalText(value.itemID, 'itemID', 200) || undefined;
      if (out.itemID && !/^sch_[A-Za-z0-9_-]{1,190}$/.test(out.itemID)) {
        throw new ManagerControlError('"itemID" must be a schedule id (sch_...); leave it out to pause or resume the whole queue.');
      }
      break;
    case 'budget_set':
      scope();
      if (typeof value.limitUsd !== 'number' || !Number.isFinite(value.limitUsd) || value.limitUsd < 0.01 || value.limitUsd > 1_000_000) {
        throw new ManagerControlError('"limitUsd" must be a dollar amount from 0.01 to 1000000.');
      }
      out.limitUsd = Math.round(value.limitUsd * 100) / 100;
      if (value.period !== undefined && !['monthly', 'total'].includes(value.period)) throw new ManagerControlError('"period" must be monthly or total.');
      out.period = value.period ?? 'monthly';
      break;
    case 'budget_remove':
      scope();
      break;
    case 'note_post':
      out.text = requiredText(value.text, 'text', 500);
      out.evidence = optionalText(value.evidence, 'evidence', 2000, { multiline: true }) || undefined;
      out.source = optionalText(value.source, 'source', 300) || undefined;
      if (value.confidence !== undefined && !['low', 'medium', 'high'].includes(value.confidence)) throw new ManagerControlError('"confidence" must be low, medium or high.');
      out.confidence = value.confidence;
      if (value.noteKind !== undefined && !['finding', 'lead', 'ruled_out', 'question'].includes(value.noteKind)) {
        throw new ManagerControlError('"noteKind" must be finding, lead, ruled_out or question.');
      }
      out.noteKind = value.noteKind;
      break;
    case 'note_retract':
      out.noteID = requiredText(value.noteID, 'noteID', 40);
      if (!NOTE_ID.test(out.noteID)) throw new ManagerControlError('"noteID" must be a note id shown by the panel (note_...).');
      out.reason = optionalText(value.reason, 'reason', 300) || undefined;
      break;
    default:
      break;
  }
  for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
  return out;
}

// Tool replies start with "Error" (or the wrapper's "opencrew error") when
// nothing was done. Everything else is a completed or accepted action.
function toolOutcome(result) {
  const content = typeof result?.content === 'string' ? result.content : '';
  const failed = !content || /^(error\b|opencrew error)/i.test(content.trim());
  return { status: failed ? 'error' : 'ok', message: oneLineText(content || 'The action returned no reply.', 600) };
}

// The full task text of one of this manager's attempts, or null.
export function handoffText(db, attemptID, manager) {
  try {
    const row = db.prepare('SELECT text FROM assignment_attempts WHERE id=? AND manager_session=?').get(attemptID, manager);
    return typeof row?.text === 'string' && row.text.trim() ? row.text : null;
  } catch {
    return null;
  }
}

function actionInput(act) {
  switch (act.action) {
    case 'hire':
      // The person chose to hire, so the reuse check (worker-reuse.js) is skipped.
      return ['hire', { name: act.name, ...(act.role ? { role: act.role } : {}), mission: act.text, fresh: true, ...(act.model ? { model: act.model } : {}), ...(act.tier ? { tier: act.tier } : {}) }];
    case 'assign':
      return ['assign', { worker: act.worker, text: act.text, ...(act.goalID ? { goal: act.goalID } : {}), ...(act.tier ? { tier: act.tier } : {}) }];
    case 'retry':
      return ['assign', { worker: act.worker, text: act.text, retry_of: act.attemptID }];
    case 'handoff':
      return ['assign', { worker: act.worker, text: act.text, handoff_of: act.attemptID, handoff_reason: act.reason }];
    case 'review':
      return ['assignment', { assignment_id: act.assignmentID, action: 'review', attempt_id: act.attemptID, decision: act.decision, ...(act.text ? { text: act.text } : {}) }];
    case 'close':
      return ['assignment', { assignment_id: act.assignmentID, action: 'close', attempt_id: act.attemptID, ...(act.text ? { text: act.text } : {}) }];
    case 'stop':
      return ['stop', { worker: act.worker }];
    case 'fire':
      return ['fire', { worker: act.worker }];
    case 'goal_create':
      return [ORGANIZATION_TOOL.goal, { action: 'create', title: act.title, ...(act.text ? { brief: act.text } : {}), ...(act.parentGoal ? { parent_goal: act.parentGoal } : {}) }];
    case 'goal_update':
      return [ORGANIZATION_TOOL.goal, { action: 'update', goal_id: act.goalID, status: act.status }];
    case 'queue_add':
      return [ORGANIZATION_TOOL.queue, {
        action: 'add', text: act.text, ...(act.worker ? { worker: act.worker } : {}), ...(act.goalID ? { goal: act.goalID } : {}),
        ...(act.every ? { every: act.every } : {}), ...(act.priority !== undefined ? { priority: act.priority } : {}),
        // A repeated click or a retried RPC finds the task it already queued.
        idempotency_key: `panel:${act.requestID}`,
      }];
    case 'queue_cancel':
      return [ORGANIZATION_TOOL.queue, { action: 'cancel', id: act.itemID }];
    case 'queue_pause':
      return [ORGANIZATION_TOOL.queue, { action: 'pause', ...(act.itemID ? { id: act.itemID } : {}) }];
    case 'queue_resume':
      return [ORGANIZATION_TOOL.queue, { action: 'resume', ...(act.itemID ? { id: act.itemID } : {}) }];
    case 'budget_set':
      return [ORGANIZATION_TOOL.budget, { action: 'set', scope: act.scope, ...(act.worker ? { worker: act.worker } : {}), limit_usd: act.limitUsd, period: act.period }];
    case 'budget_remove':
      return [ORGANIZATION_TOOL.budget, { action: 'remove', scope: act.scope, ...(act.worker ? { worker: act.worker } : {}) }];
    case 'note_post':
      return ['notes', {
        action: 'post', text: act.text, ...(act.evidence ? { evidence: act.evidence } : {}), ...(act.source ? { source: act.source } : {}),
        ...(act.confidence ? { confidence: act.confidence } : {}), ...(act.noteKind ? { kind: act.noteKind } : {}),
      }];
    case 'note_retract':
      return ['notes', { action: 'retract', note_id: act.noteID, ...(act.reason ? { reason: act.reason } : {}) }];
    case 'checklist_pause':
    case 'checklist_resume':
    case 'checklist_drop':
      return ['checklist', { action: act.action.slice('checklist_'.length) }];
    default:
      return [null, null];
  }
}

// A short line for the manager's panel note and the log. The full tool reply
// goes back to the window only.
function actionSummary(db, act, message) {
  const find = pattern => pattern.exec(message)?.[1] ?? null;
  let workerName = null;
  if (act.worker) {
    try { workerName = db.prepare('SELECT name FROM workers WHERE session_id=?').get(act.worker)?.name ?? null; } catch { /* id only */ }
  }
  const who = act.worker ? `"${oneLineText(workerName ?? '', 100) || 'worker'}" (${act.worker})` : '';
  const task = act.text ? `"${taskSummary(act.text)}"` : '';
  const goalTitle = (id) => {
    try { return oneLineText(db.prepare('SELECT title FROM org_goals WHERE id=?').get(id)?.title ?? '', 100); } catch { return ''; }
  };
  const goalName = (id) => (goalTitle(id) ? `"${goalTitle(id)}" (${id})` : id);
  const money = value => `$${value.toFixed(2)}`;
  const budgetSubject = act.scope === 'crew' ? 'the whole crew' : act.scope === 'each' ? 'each worker without its own budget' : who;
  const ids = [find(/\b(asg_[A-Za-z0-9_-]+)/), find(/\b(att_[A-Za-z0-9_-]+)/)].filter(Boolean).join(', ');
  const tail = ids ? ` [${ids}]` : '';
  switch (act.action) {
    case 'hire': return `hired "${oneLineText(act.name, 100)}"${find(/\((ses_[A-Za-z0-9_-]+)/) ? ` (${find(/\((ses_[A-Za-z0-9_-]+)/)})` : ''} with the mission ${task}`;
    case 'assign': return `assigned ${task} to ${who}${tail}`;
    case 'retry': return `sent ${who} a new attempt of ${act.attemptID}: ${task}${tail}`;
    case 'handoff': return `handed attempt ${act.attemptID} off to ${who}: ${task}${tail}`;
    case 'review': return act.decision === 'accepted' ? `accepted assignment ${act.assignmentID}` : `requested changes on assignment ${act.assignmentID}${/sent to the worker as revision/.test(message) ? ' (the worker was sent a new revision)' : ''}`;
    case 'close': return `closed assignment ${act.assignmentID}`;
    case 'stop': return `asked ${who} to stop its current turn`;
    case 'fire': return `fired ${who} (the session is kept)`;
    case 'goal_create': {
      const id = find(/\b(goal_[A-Za-z0-9_-]+)/);
      return `created goal "${oneLineText(act.title, 100)}"${id ? ` (${id})` : ''}${act.parentGoal ? ` under ${goalName(act.parentGoal)}` : ''}`;
    }
    case 'goal_update': {
      const cancelled = find(/(\d+) queued task/);
      const name = goalName(act.goalID);
      const verb = act.status === 'done' ? `marked goal ${name} done` : act.status === 'dropped' ? `dropped goal ${name}` : `reopened goal ${name}`;
      return `${verb}${cancelled ? ` (${cancelled} queued task(s) for it were cancelled)` : ''}`;
    }
    case 'queue_add': {
      const target = act.worker ? `for ${who}` : 'for any free worker';
      const goalPart = act.goalID ? ` toward goal ${goalName(act.goalID)}` : '';
      if (act.every) return `scheduled ${task} every ${act.every.replace(/\s+/g, '')} ${target}${goalPart}${find(/\b(sch_[A-Za-z0-9_-]+)/) ? ` [${find(/\b(sch_[A-Za-z0-9_-]+)/)}]` : ''}`;
      return `queued ${task} ${target}${goalPart}${find(/\b(job_[A-Za-z0-9_-]+)/) ? ` [${find(/\b(job_[A-Za-z0-9_-]+)/)}]` : ''}`;
    }
    case 'queue_cancel': return act.itemID.startsWith('sch_') ? `removed schedule ${act.itemID}` : `cancelled queued task ${act.itemID}`;
    case 'queue_pause': return act.itemID ? `paused schedule ${act.itemID}` : 'paused the queue (running work continues)';
    case 'queue_resume': return act.itemID ? `resumed schedule ${act.itemID}` : 'resumed the queue';
    case 'budget_set': return `set a budget of ${money(act.limitUsd)} ${act.period === 'total' ? 'in total' : 'per month'} for ${budgetSubject}`;
    case 'budget_remove': return `removed the budget for ${budgetSubject}`;
    case 'note_post': {
      const id = find(/\b(note_[a-f0-9]+)/);
      const verb = /^Already on the board/.test(message) ? 'confirmed the crew note' : 'added a crew note';
      return `${verb} "${taskSummary(act.text)}"${id ? ` (${id})` : ''}`;
    }
    case 'note_retract': return `retracted crew note ${act.noteID}${act.reason ? `: "${taskSummary(act.reason)}"` : ''}`;
    case 'checklist_pause': return 'stopped the checklist; the current turn still ends by itself';
    case 'checklist_resume': return 'the session continues with the open items in a few seconds';
    case 'checklist_drop': return 'removed the checklist';
    default: return act.action;
  }
}

export function makePanelHandlers({
  context, db, getSessionInfo, latestAssignment, getModelScope, readRuns, readRunNotes,
  actions, actionsEnabled = true, onAction, readOrganization, readRouting, readNotes, readChecklist, settings, onSettings,
}) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('the crew panel requires the mailbox database');
  if (typeof getSessionInfo !== 'function') throw new TypeError('the crew panel requires getSessionInfo');
  const canAct = actionsEnabled !== false && actions && typeof actions === 'object' &&
    ['hire', 'assign', 'assignment', 'stop', 'fire'].every(key => typeof actions[key] === 'function');

  const replays = new Map();

  async function panelManager(manager) {
    const info = await readExactSessionInfo(getSessionInfo, manager);
    return info && atPanelLocation(info, context?.location) ? info : null;
  }

  return {
    async crewOverview(input) {
      let manager;
      let retired = false;
      try {
        const value = requireInput(input, ['manager', 'retired'], 'crewOverview');
        manager = readManagerID(value);
        retired = readBoolean(value, 'retired', false);
      } catch (error) {
        return failure('INVALID_INPUT', messageOf(error));
      }
      const managerInfo = await panelManager(manager);
      if (!managerInfo) return { status: 'unavailable', reason: UNAVAILABLE_REASON };
      try {
        const overview = await readCrewOverview({
          db, manager, managerProject: workerProject(managerInfo), getSessionInfo, getModelScope,
          location: context.location, retired,
        });
        let organization;
        // Goals, queue and budgets are extra; the crew still shows without them.
        try { organization = typeof readOrganization === 'function' ? readOrganization(manager) : undefined; }
        catch { organization = undefined; }
        let routing;
        try { routing = typeof readRouting === 'function' ? readRouting(manager) : undefined; }
        catch { routing = undefined; }
        let noteBoard;
        try { noteBoard = typeof readNotes?.summary === 'function' ? readNotes.summary(manager) ?? undefined : undefined; }
        catch { noteBoard = undefined; }
        let checklist;
        try { checklist = readChecklist?.(manager) ?? undefined; } catch { checklist = undefined; }
        return { status: 'ok', actions: canAct, ...overview, ...(organization ? { organization } : {}), ...(routing ? { routing } : {}), ...(noteBoard ? { noteBoard } : {}), ...(checklist ? { checklist } : {}) };
      } catch (error) {
        if (error instanceof ManagerControlError) return failure('INVALID_INPUT', error.message);
        return failure('UNAVAILABLE', 'the crew could not be read from this location');
      }
    },

    async crewAct(input) {
      if (!canAct) return failure('DISABLED', 'Panel actions are turned off for this plugin (panelActions: false). Ask the manager session instead.');
      let act;
      try {
        act = readActInput(input);
      } catch (error) {
        return failure('INVALID_INPUT', messageOf(error));
      }
      const managerInfo = await panelManager(act.manager);
      if (!managerInfo || managerInfo.time?.archived != null) return { status: 'unavailable', reason: UNAVAILABLE_REASON };
      if (act.action === 'handoff' && !act.text) {
        // The panel only shows a one-line summary, so a hand-off without text
        // passes on the whole task as the manager wrote it. Only this
        // manager's own attempt is read; the tool still checks everything.
        const own = handoffText(db, act.attemptID, act.manager);
        if (!own) return { status: 'error', action: act.action, message: 'That task could not be read for this manager. Write the task for the new worker.' };
        act.text = own;
      }
      const [tool, toolInput] = actionInput(act);
      if (typeof actions[tool] !== 'function') {
        if (tool === 'notes') return failure('DISABLED', 'Crew notes are turned off in this install (plugin option notes).');
        if (tool === 'checklist') return failure('DISABLED', 'The checklist is not available in this install.');
        const what = tool === 'goal' ? 'Goals are' : tool === 'queue' ? 'The queue is' : tool === 'budget' ? 'Budgets are' : 'This action is';
        return failure('DISABLED', `${what} turned off in this install (plugin option organization).`);
      }
      // Creating a goal or a schedule has no idempotency key of its own. A
      // repeated request id gets the first reply back instead of a second one.
      const replayKey = `${act.manager}\n${act.requestID}`;
      if (replays.has(replayKey)) return replays.get(replayKey);
      // The same call identity a tool call from the manager session carries.
      // The request id makes a repeated click or a retried RPC reuse the same
      // idempotency key, so it cannot create a second assignment.
      const call = {
        sessionID: act.manager,
        agent: typeof managerInfo.agent === 'string' && managerInfo.agent ? managerInfo.agent : 'general',
        id: `panel_${act.requestID}`,
        messageID: `panel_${act.requestID}`,
      };
      let outcome;
      try {
        outcome = toolOutcome(await actions[tool](toolInput, call));
      } catch (error) {
        outcome = {
          status: 'error',
          message: error instanceof ManagerControlError ? oneLineText(error.message, 600) : 'The action failed inside OpenCrew. See the OpenCrew log.',
        };
      }
      if (outcome.status !== 'ok') return { status: outcome.status, action: act.action, message: outcome.message };
      const summary = actionSummary(db, act, outcome.message);
      // The checklist tells the session itself (checklist.js).
      try { if (tool !== 'checklist') await onAction?.({ manager: act.manager, action: act.action, worker: act.worker ?? null, summary }); }
      catch { /* the action itself already happened */ }
      const reply = { status: 'ok', action: act.action, message: outcome.message, summary: oneLineText(summary, 300) };
      if (ORGANIZATION_ACTIONS.includes(act.action) || NOTE_ACTIONS.includes(act.action)) {
        replays.set(replayKey, reply);
        if (replays.size > REPLAY_LIMIT) replays.delete(replays.keys().next().value);
      }
      return reply;
    },

    // The crew settings of this session (crew-settings.js): read them, or
    // change some and read them back. A change counts as a panel action, so
    // panelActions: false makes them read-only too, all but keepGoing and
    // finalCheck.
    async crewSettings(input) {
      let manager;
      let change = null;
      try {
        const value = requireInput(input, ['manager', 'set', 'reset', 'all'], 'crewSettings');
        manager = readManagerID(value);
        if (value.set !== undefined || value.reset !== undefined) {
          if (value.set !== undefined && (!value.set || typeof value.set !== 'object' || Array.isArray(value.set))) throw new ManagerControlError('"set" must be an object');
          if (value.reset !== undefined && !Array.isArray(value.reset)) throw new ManagerControlError('"reset" must be a list of setting names');
          change = { set: value.set ?? {}, reset: value.reset ?? [], all: readBoolean(value, 'all', false) };
        }
      } catch (error) {
        return failure('INVALID_INPUT', messageOf(error));
      }
      const managerInfo = await panelManager(manager);
      if (!managerInfo) return { status: 'unavailable', reason: UNAVAILABLE_REASON };
      if (!settings || typeof settings.read !== 'function') return { status: 'disabled', reason: 'Crew settings are not available in this install.' };
      if (change) {
        // What a session does by itself can always be turned off, also from a
        // read-only panel.
        const readOnly = [...Object.keys(change.set), ...change.reset].some(key => !ALL_SESSIONS_KEYS.includes(key));
        if (!canAct && readOnly) return failure('DISABLED', 'Panel actions are turned off for this plugin (panelActions: false), so crew settings are read-only.');
        if (managerInfo.time?.archived != null) return { status: 'unavailable', reason: UNAVAILABLE_REASON };
        try {
          settings.write(manager, change);
        } catch (error) {
          return failure('INVALID_INPUT', oneLineText(messageOf(error), 300));
        }
        try { await onSettings?.(manager); } catch { /* the change is saved */ }
      }
      try {
        return { status: 'ok', actions: canAct, ...settings.read(manager) };
      } catch {
        return failure('UNAVAILABLE', 'the crew settings could not be read');
      }
    },

    async crewNotes(input) {
      let options;
      try {
        const value = requireInput(input, NOTE_KEYS, 'crewNotes');
        const manager = readManagerID(value);
        const q = value.q === undefined ? '' : optionalText(value.q, 'q', 200);
        if (value.kind !== undefined && !['finding', 'lead', 'ruled_out', 'question'].includes(value.kind)) {
          throw new ManagerControlError('"kind" must be finding, lead, ruled_out or question.');
        }
        if (value.cursor !== undefined && (typeof value.cursor !== 'string' || !/^[1-9][0-9]{0,15}$/.test(value.cursor))) {
          throw new ManagerControlError('invalid cursor. Pass the cursor value from a previous notes page.');
        }
        options = {
          manager, q, kind: value.kind ?? null, all: readBoolean(value, 'all', false),
          cursor: value.cursor ?? null, markdown: readBoolean(value, 'markdown', false),
        };
      } catch (error) {
        return failure('INVALID_INPUT', messageOf(error));
      }
      const managerInfo = await panelManager(options.manager);
      if (!managerInfo) return { status: 'unavailable', reason: UNAVAILABLE_REASON };
      if (typeof readNotes?.page !== 'function') return { status: 'disabled', reason: 'Crew notes are turned off in this install (plugin option notes).' };
      try {
        const { manager, ...query } = options;
        return { status: 'ok', actions: canAct, ...readNotes.page(manager, query) };
      } catch (error) {
        if (error instanceof ManagerControlError) return failure('INVALID_INPUT', error.message);
        return failure('UNAVAILABLE', 'the crew notes could not be read from this location');
      }
    },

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

// Registers the panel RPC and returns its disposer. The disposer also carries
// notify(reason), which emits the changed event to every open panel. Emits are
// coalesced: at most one per EMIT_GAP_MS, the last reason wins. Wiring lives
// in the plugin setup; this module neither registers tools nor opens a session.
export const EMIT_GAP_MS = 250;
export async function registerCrewPanel({
  context, db, getSessionInfo, latestAssignment, getModelScope, readRuns, readRunNotes,
  actions, actionsEnabled, onAction, readOrganization, readRouting, readNotes, readChecklist, settings,
} = {}) {
  if (!context || typeof context.rpc?.register !== 'function') {
    throw new Error('this OpenCode host does not provide plugin RPC; the crew panel was not registered');
  }
  let notify = () => {};
  const handlers = makePanelHandlers({
    context, db, getSessionInfo, latestAssignment, getModelScope, readRuns, readRunNotes, actions, actionsEnabled, readOrganization, readRouting, readNotes,
    readChecklist, settings, onSettings: async () => { notify('settings'); },
    onAction: async (done) => {
      try { await onAction?.(done); } finally { notify('action'); }
    },
  });
  const registration = await context.rpc.register(DEFINITION, handlers);
  let disposed = false;
  let timer = null;
  let pending = null;
  let last = 0;
  const emit = () => {
    timer = null;
    if (disposed || !pending) return;
    const reason = pending;
    pending = null;
    last = Date.now();
    try {
      const sent = registration?.events?.emit?.('changed', { reason: oneLineText(reason, 40) || 'changed', at: last });
      if (sent && typeof sent.catch === 'function') sent.catch(() => {});
    } catch { /* a panel that misses one event catches up on its safety refresh */ }
  };
  notify = (reason = 'changed') => {
    if (disposed) return;
    pending = typeof reason === 'string' ? reason : 'changed';
    if (timer) return;
    const wait = Math.max(0, EMIT_GAP_MS - (Date.now() - last));
    timer = setTimeout(emit, wait);
    timer.unref?.();
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (timer) clearTimeout(timer);
    try { registration?.dispose?.(); } catch { /* cleanup must not break plugin teardown */ }
  };
  dispose.notify = notify;
  dispose.handlers = handlers;
  return dispose;
}

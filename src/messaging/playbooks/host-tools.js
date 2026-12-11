// Host adapter for the private playbook stage.
//
// This module turns trusted host facts into the two pieces the playbook tools
// need: a fail-closed scope resolver bound to this plugin's exact native
// project and directory, and OpenCode 2.2.5 tool descriptors that re-validate
// every exact field the host schema cannot enforce (the 2.2.5 host passes
// unsupported properties straight through to the handler).
//
// It grants no authority: identity comes only from the host-authenticated
// call.sessionID, verified independently against the native session record.
// Stored peer data carries no human grants, results are small JSON
// projections with no raw scope dumps, and no GUI or RPC surface lives here.
// Registration, stage wiring and packaging belong to the manager assembly.

import { isAbsolute, resolve } from 'node:path';
import { types } from 'node:util';
import { ManagerControlError, requireInput } from '../manager-controls.js';

const SESSION_ID = /^ses_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_PROJECT_ID_CHARS = 128;

const SAVE_KEYS = ['kind', 'id', 'expectedRevision', 'definition'];
const READ_KEYS = ['kind', 'id', 'revision'];
const LIST_KEYS = ['kind', 'after', 'limit'];
const FILE_SCOPE_KEYS = ['run_id', 'step_id', 'attempt_id'];
const FILE_KEYS = ['action', ...FILE_SCOPE_KEYS, 'content_base64'];
const RUN_KEYS = ['action', 'team', 'workflow', 'worker', 'workers', 'idempotency_key', 'brief', 'run_id', 'step_id', 'attempt_id', 'reason'];
const RUN_ACTION_KEYS = new Map(Object.entries({
  prepare: ['team', 'workflow', 'idempotency_key', 'brief'],
  read: ['run_id'],
  advance: ['run_id'],
  replace: ['run_id', 'step_id', 'attempt_id', 'worker', 'reason'],
  decision: ['run_id'],
}));

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function ownData(record, key) {
  const field = Object.getOwnPropertyDescriptor(record, key);
  if (!field) return undefined;
  if (!Object.hasOwn(field, 'value')) throw new TypeError('Expected a native data property.');
  return field.value;
}

function optionsObject(value, label, allowed) {
  if (!isPlainObject(value)) throw new TypeError(`${label} requires an options object.`);
  return requireInput(value, allowed, label);
}

// Windows paths compare case-insensitively; lexical resolution avoids treating
// two spellings of one directory as different locations without ever widening
// the match to a different directory.
function sameDirectory(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !isAbsolute(a) || !isAbsolute(b)) return false;
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function readTrustedLocation(location) {
  if (!isPlainObject(location)) {
    throw new TypeError('makePlaybookScope requires the trusted host location object.');
  }
  if (typeof location.directory !== 'string' || !isAbsolute(location.directory)) {
    throw new TypeError('makePlaybookScope requires the plugin absolute native directory.');
  }
  const project = location.project;
  if (!isPlainObject(project)) {
    throw new TypeError('makePlaybookScope requires the plugin native project binding.');
  }
  const projectID = project.id;
  if (typeof projectID !== 'string' || !projectID ||
      projectID.length > MAX_PROJECT_ID_CHARS || !PROJECT_ID.test(projectID)) {
    throw new TypeError('makePlaybookScope requires an exact native project id.');
  }
  return Object.freeze({ directory: location.directory, projectID });
}

// Identity comes only from the exact native own data call.sessionID; nothing
// else in the call can name an actor. Malformed calls fail closed.
function readCallSessionID(call) {
  if (!isPlainObject(call)) return null;
  let sessionID;
  try { sessionID = ownData(call, 'sessionID'); } catch { return null; }
  if (typeof sessionID !== 'string' || !SESSION_ID.test(sessionID)) return null;
  return sessionID;
}

// Fail-closed scope resolver for the playbook library and run controller.
// Every check must pass independently: the host lookup must return the exact
// requested session, the session must not be archived, its native project
// must equal the plugin's own project, and its native directory must be the
// plugin's directory. There is no project-only or directory-only fallback,
// so a foreign project never resolves through a shared directory and a
// foreign directory never resolves through a shared project.
export function makePlaybookScope(options) {
  const record = optionsObject(options, 'makePlaybookScope', ['getSessionInfo', 'location']);
  if (typeof record.getSessionInfo !== 'function') {
    throw new TypeError('makePlaybookScope requires the host getSessionInfo(sessionID) lookup.');
  }
  const getSessionInfo = record.getSessionInfo;
  const bound = readTrustedLocation(record.location);
  const directory = bound.directory;
  const projectID = bound.projectID;

  function verifyNative(info, sessionID, expectedProject = projectID) {
    try {
      if (expectedProject !== projectID) return null;
      if (!isPlainObject(info) || ownData(info, 'id') !== sessionID || ownData(info, 'projectID') !== projectID) return null;
      const time = ownData(info, 'time');
      if (time !== undefined && (!isPlainObject(time) || ownData(time, 'archived') != null)) return null;
      const location = ownData(info, 'location');
      if (location !== undefined && !isPlainObject(location)) return null;
      const nativeDirectory = location === undefined ? ownData(info, 'directory') : ownData(location, 'directory');
      if (!sameDirectory(nativeDirectory, directory)) return null;
      return Object.freeze({ manager: sessionID, projectID });
    } catch { return null; }
  }

  async function resolveScope(call) {
    const sessionID = readCallSessionID(call);
    if (sessionID === null) return null;
    try {
      const candidate = getSessionInfo(sessionID);
      if (types.isProxy(candidate)) return null;
      return verifyNative(types.isPromise(candidate) ? await candidate : candidate, sessionID);
    } catch { return null; }
  }
  return Object.freeze(Object.assign(resolveScope, { verifyNative }));
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return Object.freeze(value);
}

// The 2.2.5 host does not enforce JSON-Schema additionalProperties, so every
// tool re-validates its own exact keys before doing anything. Symbol keys are
// invisible to that check and are rejected here as well.
function strictOptions(input, allowed, label) {
  if (!isPlainObject(input)) throw new ManagerControlError(`${label} input must be a plain object.`);
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key === 'symbol') throw new ManagerControlError(`${label} input must not contain symbol properties.`);
    const field = Object.getOwnPropertyDescriptor(input, key);
    if (!field?.enumerable || !Object.hasOwn(field, 'value')) {
      throw new ManagerControlError(`${label} input must contain only plain data fields.`);
    }
  }
  return requireInput(input, allowed, label);
}

function jsonContent(value) {
  return { content: JSON.stringify(value ?? null) };
}

function toolDescriptor(name, description, input, execute) {
  return Object.freeze({ name, description, input: deepFreeze(input), execute });
}

const SAVE_INPUT = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['team', 'workflow'], description: 'Definition kind' },
    id: { type: 'string', description: 'Lowercase identifier, at most 32 characters of a-z, 0-9, _ and -' },
    expectedRevision: { type: 'integer', description: 'Revision this save expects to replace; 0 creates a new definition' },
    definition: { type: 'object', description: 'Team or workflow definition; the exact shape is validated after admission' },
  },
  required: ['kind', 'id', 'expectedRevision', 'definition'],
  additionalProperties: false,
};

const READ_INPUT = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['team', 'workflow'], description: 'Definition kind' },
    id: { type: 'string', description: 'Definition identifier' },
    revision: { type: 'integer', description: 'Exact revision; omit for the latest' },
  },
  required: ['kind', 'id'],
  additionalProperties: false,
};

const LIST_INPUT = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['team', 'workflow'], description: 'Definition kind' },
    after: { type: 'string', description: 'Opaque id cursor from a previous response' },
    limit: { type: 'integer', description: 'Page size from 1 to 50' },
  },
  required: ['kind'],
  additionalProperties: false,
};

const RUN_INPUT = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['prepare', 'read', 'advance', 'replace', 'decision'], description: 'prepare and replace record intent without sending; read and decision are read-only; advance releases at most one eligible step' },
    team: { type: 'object', description: 'Exact {id, revision} team pin for prepare' },
    workflow: { type: 'object', description: 'Exact {id, revision} workflow pin for prepare' },
    worker: { type: 'string', description: 'Exact full worker session ID for one-step prepare or graph replacement' },
    workers: { type: 'array', items: { type: 'object', properties: {
      role: { type: 'string' }, worker: { type: 'string' },
    }, required: ['role', 'worker'], additionalProperties: false }, description: 'Exact role-to-worker bindings for a multi-step text plan. Use instead of worker.' },
    idempotency_key: { type: 'string', description: 'Bounded caller key scoped to this manager session for prepare' },
    brief: { type: 'string', description: 'Bounded byte-preserved task brief for prepare' },
    run_id: { type: 'string', description: 'Exact run ID for read, advance, graph replacement or decision readiness' },
    step_id: { type: 'string', description: 'Exact graph step ID for replacement' },
    attempt_id: { type: 'string', description: 'Exact original closed attempt ID for graph replacement' },
    reason: { type: 'string', description: 'Why the original closed attempt needs a replacement worker' },
  },
  required: ['action'],
  additionalProperties: false,
};

const FILE_INPUT = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['put', 'read'], description: 'Upload immutable bytes as the exact assigned worker, or read the current snapshot as its manager' },
    run_id: { type: 'string', description: 'Exact graph run ID' },
    step_id: { type: 'string', description: 'Exact file-output step ID' },
    attempt_id: { type: 'string', description: 'Exact current tracked assignment attempt' },
    content_base64: { type: 'string', description: 'For put only: complete bytes, no more than 16 KiB decoded, in canonical standard base64' },
  },
  required: ['action', ...FILE_SCOPE_KEYS],
  additionalProperties: false,
};

// File bytes are supplied explicitly. There is no path, actor or label input,
// and no ability to select a blob by digest outside the exact attempt.
export function createPlaybookFileTool(options) {
  const controller = optionsObject(options, 'createPlaybookFileTool', ['uploadFile', 'readFile']);
  if (typeof controller.uploadFile !== 'function' || typeof controller.readFile !== 'function') {
    throw new TypeError('createPlaybookFileTool requires both graph file methods.');
  }
  return toolDescriptor('session_link_playbook_file',
    'Attach exact file bytes to one admitted file-output graph attempt. Put is worker-only and never submits a report. Read is manager-only for the exact current attempt. A path is not accepted.',
    FILE_INPUT, async (input, call) => {
      const wire = strictOptions(input, FILE_KEYS, 'session_link_playbook_file');
      if (wire.action !== 'put' && wire.action !== 'read') {
        throw new ManagerControlError('File action must be "put" or "read".');
      }
      const cut = {};
      for(const key of FILE_SCOPE_KEYS) {
        if (!Object.hasOwn(wire, key) || typeof wire[key] !== 'string' || !wire[key]) {
          throw new ManagerControlError(`File action requires "${key}".`);
        }
        cut[key] = wire[key];
      }
      if (wire.action === 'read') {
        if (Object.hasOwn(wire, 'content_base64')) throw new ManagerControlError('File read does not accept "content_base64".');
        return jsonContent(await controller.readFile(cut, call));
      }
      if (!Object.hasOwn(wire, 'content_base64') || typeof wire.content_base64 !== 'string') {
        throw new ManagerControlError('File put requires "content_base64".');
      }
      return jsonContent(await controller.uploadFile({ ...cut, content_base64: wire.content_base64 }, call));
    });
}

// Frozen tool descriptors. Each execute re-validates the exact wire
// shape and forwards to the trusted library or run controller with the
// original host call; results are small JSON projections only.
export function createPlaybookTools(options) {
  const record = optionsObject(options, 'createPlaybookTools', ['library', 'runs']);
  const library = record.library;
  if (!isPlainObject(library)) throw new TypeError('createPlaybookTools requires a playbook library.');
  for (const key of ['save', 'read', 'list']) {
    if (typeof library[key] !== 'function') throw new TypeError(`createPlaybookTools requires library.${key}.`);
  }
  const runs = record.runs;
  if (!isPlainObject(runs)) throw new TypeError('createPlaybookTools requires a playbook runs controller.');
  for (const key of ['prepare', 'read', 'advance', 'replace']) {
    if (typeof runs[key] !== 'function') throw new TypeError(`createPlaybookTools requires runs.${key}.`);
  }
  if (Object.hasOwn(runs, 'decision') && typeof runs.decision !== 'function') {
    throw new TypeError('createPlaybookTools requires runs.decision to be a read-only handler when supplied.');
  }

  async function save(input, call) {
    const wire = strictOptions(input, SAVE_KEYS, 'session_link_playbook_save');
    return jsonContent(await library.save(wire, call));
  }

  async function read(input, call) {
    const wire = strictOptions(input, READ_KEYS, 'session_link_playbook_read');
    return jsonContent(await library.read(wire, call));
  }

  async function list(input, call) {
    const wire = strictOptions(input, LIST_KEYS, 'session_link_playbook_list');
    return jsonContent(await library.list(wire, call));
  }

  async function run(input, call) {
    const wire = strictOptions(input, RUN_KEYS, 'session_link_playbook_run');
    const action = wire.action;
    const baseKeys = typeof action === 'string' ? RUN_ACTION_KEYS.get(action) : undefined;
    if (!baseKeys) throw new ManagerControlError('"action" must be "prepare", "read", "advance", "replace" or "decision".');
    let keys = baseKeys;
    if (action === 'prepare') {
      const single = Object.hasOwn(wire, 'worker');
      const multiple = Object.hasOwn(wire, 'workers');
      if (single === multiple) throw new ManagerControlError('prepare requires exactly one of "worker" or "workers".');
      keys = [...baseKeys, single ? 'worker' : 'workers'];
    }
    // Strict per-action key sets: exactly the documented fields for this
    // action, nothing shared with the other actions.
    for (const key of RUN_KEYS) {
      if (key === 'action' || !Object.hasOwn(wire, key)) continue;
      if (!keys.includes(key)) {
        throw new ManagerControlError(`session_link_playbook_run action "${action}" does not accept "${key}".`);
      }
    }
    for (const key of keys) {
      if (!Object.hasOwn(wire, key) || wire[key] === undefined) {
        throw new ManagerControlError(`session_link_playbook_run action "${action}" requires "${key}".`);
      }
    }
    // Forward the cut-only input (never the action discriminator) and the
    // original host call; the controller re-validates the exact body.
    const cut = {};
    for (const key of keys) cut[key] = wire[key];
    if (action === 'decision' && !Object.hasOwn(runs, 'decision')) {
      throw new ManagerControlError('Decision readiness is not available here. No decision was recorded.');
    }
    return jsonContent(await runs[action](cut, call));
  }

  return Object.freeze([
    toolDescriptor(
      'session_link_playbook_save',
      'Save one immutable team or workflow definition revision for this exact manager and project. Stored playbook data carries no human grants or authority; existing revisions are never rewritten.',
      SAVE_INPUT,
      save,
    ),
    toolDescriptor(
      'session_link_playbook_read',
      'Read one stored playbook definition revision for this exact manager and project. Omit revision for the latest. Read-only.',
      READ_INPUT,
      read,
    ),
    toolDescriptor(
      'session_link_playbook_list',
      'List the latest revision of each stored playbook definition of one kind for this exact manager and project. Bounded read-only page.',
      LIST_INPUT,
      list,
    ),
    toolDescriptor(
      'session_link_playbook_run',
      'Prepare, read, advance or replace a step in a pinned playbook run. Prepare records the pinned plan without sending; read is read-only; advance releases at most one eligible step. Replace records a new worker for an exact closed graph attempt. Decision only checks readiness and identifies exact outputs; it never records approval.',
      RUN_INPUT,
      run,
    ),
  ]);
}

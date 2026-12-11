import { resolve } from 'node:path';
import { types } from 'node:util';
import { ManagerControlError } from '../manager-controls.js';
import { makePlaybookScope } from '../playbooks/host-tools.js';

const actions = new Map([
  ['create', [['title', 'brief', 'idempotency_key'], []]],
  ['list', [[], ['limit', 'after']]],
  ['read', [['goal_id'], []]],
  ['delegate', [['goal_id', 'manager'], []]],
  ['revoke', [['goal_id', 'grant_id'], []]],
  ['link', [['goal_id', 'kind', 'id'], []]],
]);
const queueActions = new Map([
  ['enqueue', [['goal_id', 'text', 'idempotency_key'], []]],
  ['list', [['goal_id'], ['limit', 'after']]],
  ['claim', [['goal_id', 'job_id', 'worker'], []]],
  ['reconcile', [['goal_id', 'job_id'], []]],
]);
const sessionIDPattern = /^ses_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function plain(value) {
  if (value === null || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function ownData(value, key) {
  const property = Object.getOwnPropertyDescriptor(value, key);
  if (!property) return undefined;
  if (!property.enumerable || !Object.hasOwn(property, 'value')) throw new ManagerControlError(`Goal field "${String(key)}" must be own enumerable data.`);
  return property.value;
}

// The issuer of session identity is the OpenCode host, not the tool input.
function actorOf(call) {
  const id = plain(call) ? ownData(call, 'sessionID') : undefined;
  if (typeof id !== 'string' || !sessionIDPattern.test(id)) throw new ManagerControlError('Goal actions need an exact native caller session.');
  return id;
}

export function makeOrganizationScope({ getSessionInfo, location }) {
  const { directory, project } = location;
  const projectID = project?.id;
  const resolver = makePlaybookScope({ getSessionInfo, location: { directory, project: { id: projectID } } });
  const canonical = resolve(directory);
  const scope = Object.freeze({ projectID, directory: process.platform === 'win32' ? canonical.toLowerCase() : canonical });
  function verifyManagerInfo(info, id) {
    if (typeof id !== 'string' || !sessionIDPattern.test(id)) return false;
    try {
      return !!resolver.verifyNative(info, id, scope.projectID) && plain(ownData(info, 'time')) && ownData(info, 'parentID') == null;
    } catch { return false; }
  }
  async function sessionInfo(id) {
    if (typeof id !== 'string' || !sessionIDPattern.test(id)) return null;
    try {
      const candidate = getSessionInfo(id);
      if (types.isProxy(candidate)) return null;
      const info = types.isPromise(candidate) ? await candidate : candidate;
      return verifyManagerInfo(info, id) ? info : null;
    } catch { return null; }
  }
  async function allowSession(id) {
    return (await sessionInfo(id)) !== null;
  }
  async function inspectIdle(id, reportAt) {
    if (!Number.isSafeInteger(reportAt) || reportAt < 1) return false;
    try {
      const info = await sessionInfo(id);
      if (info === null || !verifyManagerInfo(info, id)) return false;
      const time = ownData(info, 'time');
      const idle = ownData(time, 'idle');
      const busy = ownData(time, 'busy');
      return Number.isSafeInteger(idle) && idle >= reportAt &&
        (busy == null || (Number.isSafeInteger(busy) && busy >= 0 && busy < idle));
    } catch { return false; }
  }
  return Object.freeze({ scope, allowSession, verifyManagerInfo, inspectIdle });
}

function createTool(controller, shapes, fields, name, label, description) {
  const allowed = [...shapes.keys()];
  if (!plain(controller) || allowed.some(action => typeof controller[action] !== 'function')) throw new TypeError(`${label} tool requires a trusted controller.`);
  const properties = Object.freeze({ action: Object.freeze({ type: 'string', enum: Object.freeze(allowed) }), ...fields });
  return Object.freeze({
    name, description,
    input: Object.freeze({ type: 'object', properties, required: Object.freeze(['action']), additionalProperties: false }),
    async execute(input, call) {
      const actor = actorOf(call);
      if (!plain(input)) throw new ManagerControlError(`${label} input must be a plain data record.`);
      const action = ownData(input, 'action');
      const shape = shapes.get(action);
      if (!shape) throw new ManagerControlError(`${label} action must be one of: ${allowed.join(', ')}.`);
      const [required, optional] = shape;
      const cut = {};
      for (const key of Reflect.ownKeys(input)) {
        if (key === 'action') continue;
        if (!required.includes(key) && !optional.includes(key)) throw new ManagerControlError(`${label} action ${action} does not accept "${String(key)}".`);
        const value = ownData(input, key);
        const valid = key === 'limit' ? Number.isSafeInteger(value) : typeof value === 'string';
        if (!valid) throw new ManagerControlError(`Invalid ${label.toLowerCase()} input "${key}".`);
        cut[key] = value;
      }
      for (const key of required) {
        if (!Object.hasOwn(cut, key)) throw new ManagerControlError(`${label} action ${action} requires "${key}".`);
      }
      const result = await controller[action](Object.freeze(cut), actor);
      return { content: JSON.stringify(result ?? null) };
    },
  });
}

const string = Object.freeze({ type: 'string' });
const integer = Object.freeze({ type: 'integer' });
const paging = Object.freeze({ limit: integer, after: string });

export function createOrganizationGoalTool(goals) {
  return createTool(goals, actions, {
    title: string, brief: string, idempotency_key: string, goal_id: string, grant_id: string,
    manager: Object.freeze({ type: 'string', description: 'Delegate target, not the caller identity.' }),
    kind: Object.freeze({ type: 'string', enum: Object.freeze(['assignment', 'run']) }),
    id: Object.freeze({ type: 'string', description: 'Exact existing work ID owned by the caller.' }),
    ...paging,
  }, 'session_link_goal', 'Goal',
  'Create or read a project goal, delegate or revoke access to that goal, or link your own exact existing assignment or playbook run. No action transfers worker ownership, sends a message, advances a run, or records an approval.');
}

export function createOrganizationQueueTool(queue) {
  return createTool(queue, queueActions, {
    goal_id: string, text: string, idempotency_key: string, job_id: string,
    worker: Object.freeze({ type: 'string', description: 'Exact session ID of an active worker you manage.' }),
    ...paging,
  }, 'session_link_queue', 'Queue',
  'Enqueue work on a goal, list visible queued jobs, claim one exact job for your own worker, or reconcile your earlier claim. Only a new claim can dispatch. Uncertain claims keep their slot; reconciliation never resends.');
}

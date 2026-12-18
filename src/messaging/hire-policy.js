import { isAbsolute, resolve } from 'node:path';
import { restrictWorkerRules, sessionDirectory } from './worker-placement.js';

const SESSION = /^ses_[\w-]{1,124}$/;

export function readHireGrants(options) {
  const grants = options?.hireDelegations;
  if (grants === undefined) return [];
  if (!Array.isArray(grants) || grants.length > 64) throw new Error('Invalid OpenCrew hireDelegations configuration.');
  return Object.freeze(grants.map(rule => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule) || Object.keys(rule).length !== 3 ||
        typeof rule.caller !== 'string' || !SESSION.test(rule.caller) ||
        typeof rule.manager !== 'string' || !SESSION.test(rule.manager) ||
        typeof rule.projectID !== 'string' || !rule.projectID || rule.projectID !== rule.projectID.trim() ||
        !Object.hasOwn(rule, 'caller') || !Object.hasOwn(rule, 'manager') || !Object.hasOwn(rule, 'projectID')) {
      throw new Error('Each OpenCrew hire delegation needs exact caller, manager and projectID values.');
    }
    return Object.freeze({ caller: rule.caller, manager: rule.manager, projectID: rule.projectID });
  }));
}

export function authorizeHire(grants, caller, manager, projectID) {
  if (typeof caller !== 'string' || !SESSION.test(caller) ||
      typeof manager !== 'string' || !SESSION.test(manager)) throw new Error('An exact session identity is required to hire.');
  if (caller === manager) return;
  if (!grants.some(rule => rule.caller === caller && rule.manager === manager &&
      rule.projectID === projectID)) {
    throw new Error('Hiring for another session requires an explicit configured delegation to that manager and project. No worker was created.');
  }
}

const key = dir => typeof dir === 'string' && isAbsolute(dir)
  ? process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir)
  : null;

const isAgentId = id => typeof id === 'string' && id.length > 0;
const sameSession = (a, b) => a === b || (typeof a?.id === 'string' && a.id === b?.id);

async function readAgent({ getScope, directory, id }) {
  if (typeof id !== 'string' || !id || !key(directory)) throw new Error('Could not identify the agent permission policy.');
  const scope = await getScope(directory);
  const reply = await scope.agent?.get({ agentID: id });
  if (key(reply?.location?.directory) !== key(directory) || reply?.data?.id !== id ||
      !Array.isArray(reply.data.permissions)) {
    throw new Error('Could not verify an agent permission policy at its OpenCode location. No worker was created.');
  }
  return reply.data;
}

export async function resolveHirePermissions({ getScope, caller, callerAgent, manager, workerAgent }) {
  const callerDir = sessionDirectory(caller);
  const managerDir = sessionDirectory(manager);
  // Check both the authenticated tool caller's active agent and session's
  // configured agent when they differ. Trust neither the mission nor role text.
  // A session started without choosing an agent (for example `opencode run`
  // without --agent) stores none; the agent the call runs under then stands
  // for it. With no agent at all, nothing can be checked, so hiring is refused.
  const callerAgents = [...new Set([caller.agent, callerAgent].filter(isAgentId))];
  if (!callerAgents.length) throw new Error('Could not identify the calling agent. No worker was created.');
  const subjects = callerAgents.map(id => [callerDir, id]);
  if (isAgentId(manager.agent)) subjects.push([managerDir, manager.agent]);
  else if (!sameSession(manager, caller)) {
    throw new Error('The manager session has no agent recorded, so its permissions cannot be checked. No worker was created.');
  }
  const cache = new Map();
  const load = ([directory, id]) => {
    const cacheKey = JSON.stringify([key(directory), id]);
    if (!cache.has(cacheKey)) cache.set(cacheKey, readAgent({ getScope, directory, id }));
    return cache.get(cacheKey);
  };
  const inherited = [...new Set(await Promise.all(subjects.map(load)))];
  const selected = await load([managerDir, workerAgent]);
  // The worker runs as the selected agent, and the caller's and manager's
  // agents and session rules may only narrow that, never widen it. Rules are
  // added in an order that keeps each policy's own order: an agent that
  // denies `*` and then allows a few tools still has those tools.
  const sessions = sameSession(manager, caller) ? [caller] : [caller, manager];
  return restrictWorkerRules(selected.permissions, [
    ...inherited.map(agent => ({ rules: agent.permissions, agent: true })),
    ...sessions.filter(info => info?.permissions !== undefined).map(info => ({ rules: info.permissions, agent: false })),
  ]);
}

// Agents a hire falls back to, in order, when the caller names none. Build
// comes first: OpenCode Desktop's chat box can show it, so a worker's tab
// shows the agent it really runs as (the hire adds general's limits to it, see
// worker-agent.js). OpenCode's `general`, then OpenCrew's fixer, stand in when
// a project has no Build agent.
export const DEFAULT_WORKER_AGENTS = Object.freeze(['build', 'general', 'opencrew-fixer']);

async function agentExists(scope, directory, id) {
  try {
    const reply = await scope?.agent?.get({ agentID: id });
    return reply?.data?.id === id && key(reply?.location?.directory) === key(directory);
  } catch {
    return false;
  }
}

// The agent a new worker runs as. A named agent must exist at the manager's
// location. With none named, the first available default is used, and `note`
// says when that is not `build`.
export async function chooseWorkerAgent({ getScope, manager, requested }) {
  const directory = sessionDirectory(manager);
  const scope = await getScope(directory);
  if (requested) {
    if (await agentExists(scope, directory, requested)) return { agent: requested, note: '' };
    throw new Error(`Agent ${requested} is not available in this project. Use an agent the project has, or leave agent out.`);
  }
  for (const id of DEFAULT_WORKER_AGENTS) {
    if (!(await agentExists(scope, directory, id))) continue;
    const note = id === DEFAULT_WORKER_AGENTS[0] ? ''
      : ` OpenCode's build agent is not available in this project (another plugin may have removed it), so the worker runs as ${id}. Pass agent to choose another.`;
    return { agent: id, note };
  }
  throw new Error(`None of the default worker agents (${DEFAULT_WORKER_AGENTS.join(', ')}) is available in this project. Pass agent with an agent this project has.`);
}

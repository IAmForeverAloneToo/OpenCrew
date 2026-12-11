import { isAbsolute, resolve } from 'node:path';
import { sessionDirectory, workerPermissionRules } from './worker-placement.js';

const SESSION = /^ses_[\w-]{1,124}$/;

export function readHireGrants(options) {
  const grants = options?.hireDelegations;
  if (grants === undefined) return [];
  if (!Array.isArray(grants) || grants.length > 64) throw new Error('Invalid Session Crew hireDelegations configuration.');
  return Object.freeze(grants.map(rule => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule) || Object.keys(rule).length !== 3 ||
        typeof rule.caller !== 'string' || !SESSION.test(rule.caller) ||
        typeof rule.manager !== 'string' || !SESSION.test(rule.manager) ||
        typeof rule.projectID !== 'string' || !rule.projectID || rule.projectID !== rule.projectID.trim() ||
        !Object.hasOwn(rule, 'caller') || !Object.hasOwn(rule, 'manager') || !Object.hasOwn(rule, 'projectID')) {
      throw new Error('Each Session Crew hire delegation needs exact caller, manager and projectID values.');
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
  const subjects = [[callerDir, caller.agent], [callerDir, callerAgent || caller.agent], [managerDir, manager.agent]];
  const cache = new Map();
  const load = ([directory, id]) => {
    const cacheKey = JSON.stringify([key(directory), id]);
    if (!cache.has(cacheKey)) cache.set(cacheKey, readAgent({ getScope, directory, id }));
    return cache.get(cacheKey);
  };
  const inherited = await Promise.all(subjects.map(load));
  const selected = await load([managerDir, workerAgent]);
  // Conditional asks must not override a selected worker agent's existing
  // deny under OpenCode's last-match algorithm. When an inherited agent has
  // no */* fallback, conservatively retain its implicit ask for unknown actions.
  const fallback = inherited.some(agent => !agent.permissions.some(rule => rule?.action === '*' && rule?.resource === '*'))
    ? { permissions: [{ action: '*', resource: '*', effect: 'ask' }] } : {};
  return workerPermissionRules(fallback, ...inherited, caller, manager, selected);
}

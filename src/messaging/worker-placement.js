import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

function absoluteDirectory(dir, label) {
  if (typeof dir !== 'string' || !isAbsolute(dir) || /[\r\n\0]/.test(dir)) {
    throw new Error(`${label} must be an absolute path to an existing directory.`);
  }
  try {
    if (statSync(dir).isDirectory()) return realpathSync.native(dir);
  } catch { /* Do not mistake an inaccessible path for an existing directory. */ }
  throw new Error(`${label} must be an absolute path to an existing directory.`);
}

export function sessionDirectory(info) {
  return info?.location?.directory ?? info?.directory;
}

export function planWorkerPlacement(manager, output) {
  const directory = sessionDirectory(manager);
  if (typeof manager?.projectID !== 'string' || !manager.projectID) {
    throw new Error('Could not identify the manager’s OpenCode project. No worker was created.');
  }
  const root = absoluteDirectory(directory, 'The manager’s working directory');
  if (output === undefined || output === '') return { directory, projectID: manager.projectID };
  const requested = absoluteDirectory(output, 'The output folder');
  // Check the canonical path, not a prefix: siblings and junctions must not
  // put assignments outside the manager's workspace by accident.
  const inside = relative(root, requested);
  if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new Error('The output folder must be inside the manager’s working directory. To hire in another project, designate a manager session in that project.');
  }
  return { directory, projectID: manager.projectID, outputDirectory: requested };
}

export function atWorkerLocation(info, placement) {
  const actual = sessionDirectory(info);
  // Use native location semantics, not just realpath equality. Two lexical
  // locations for one physical folder can have different project config.
  return typeof actual === 'string' && isAbsolute(actual) &&
    relative(resolve(placement.directory), resolve(actual)) === '' && info.projectID === placement.projectID;
}

export function workerPermissionRules(...sessions) {
  // Keep explicit per-session restrictions, never copy an allow onto a new
  // agent. A deny from either session wins over any inherited ask. The host
  // adds the selected worker agent's normal policy independently.
  const byEffect = { ask: new Map(), deny: new Map() };
  for (const info of sessions) {
    const rules = info?.permissions;
    if (rules === undefined) continue;
    if (!Array.isArray(rules)) throw new Error('Could not read the session’s permission rules.');
    for (const rule of rules) {
      if (!rule || !['allow', 'ask', 'deny'].includes(rule.effect) ||
        typeof rule.action !== 'string' || typeof rule.resource !== 'string') {
        throw new Error('Could not read the session’s permission rules.');
      }
      if (rule.effect === 'allow') continue;
      const clean = { action: rule.action, resource: rule.resource, effect: rule.effect };
      byEffect[rule.effect].set(JSON.stringify(clean), clean);
    }
  }
  return [...byEffect.ask.values(), ...byEffect.deny.values()];
}

export function confirmWorkerSession(info, placement, requiredRules) {
  if (!info || info.parentID != null || info.parent_id != null) {
    throw new Error('OpenCode did not return an independent root session.');
  }
  if (!atWorkerLocation(info, placement)) {
    throw new Error('OpenCode did not place the worker in the manager’s project and location.');
  }
  const observed = Array.isArray(info.permissions) ? info.permissions.map(r => ({ action: r.action, resource: r.resource, effect: r.effect })) : null;
  if (requiredRules.length && JSON.stringify(observed) !== JSON.stringify(requiredRules)) {
    throw new Error('OpenCode did not retain the worker’s required session restrictions.');
  }
}

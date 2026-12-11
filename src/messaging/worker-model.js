import { isAbsolute, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sessionDirectory } from './worker-placement.js';

const DEFAULT = 'default';
const token = (value, label, pattern) => {
  if (typeof value !== 'string' || !pattern.test(value.trim())) throw new Error(`Invalid ${label}.`);
  return value.trim();
};

export function parseWorkerModel({ model, effort, variant } = {}) {
  let ref;
  const efforts = [];
  if (model !== undefined) {
    const raw = token(model, 'model reference', /^[^\s\p{Cc}]+$/u);
    const [name, suffix, ...extra] = raw.split('#');
    if (extra.length || !name) throw new Error('Use model as providerID/modelID#effort.');
    const slash = name.indexOf('/');
    const id = slash < 0 ? name : name.slice(slash + 1);
    const providerID = slash < 0 ? undefined : name.slice(0, slash);
    if (providerID === '' || !id || id.split('/').some(part => !part)) throw new Error('Use model as providerID/modelID.');
    ref = providerID === undefined ? { id } : { providerID, id };
    if (suffix !== undefined) efforts.push(suffix);
  }
  if (effort !== undefined) efforts.push(effort);
  if (variant !== undefined) efforts.push(variant);
  const distinct = new Set(efforts.map(item => token(item, 'reasoning effort', /^[^\s#/\p{Cc}]+$/u)));
  if (distinct.size > 1) throw new Error('Conflicting effort selections. Set one variant or use matching values.');
  return { ref, variant: distinct.values().next().value };
}

export function sameModelSelection(a, b) {
  if (a == null || b == null) return a == null && b == null;
  return a.providerID === b.providerID && a.id === b.id && (a.variant ?? DEFAULT) === (b.variant ?? DEFAULT);
}

export function describeWorkerModel(model) {
  return model ? `${model.providerID}/${model.id}#${model.variant ?? DEFAULT}` : 'agent/project default (unpinned)';
}

const directoryKey = dir => typeof dir === 'string' && isAbsolute(dir)
  ? (process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir)) : null;

const unknownSelection = pinned => ({ pinned, providerID: null, id: null, effort: null, source: 'unknown' });

function displaySelection(model, source) {
  const pinned = source === 'session';
  if (typeof model?.providerID !== 'string' || !model.providerID || typeof model?.id !== 'string' || !model.id) {
    return unknownSelection(pinned);
  }
  const effort = model.variant == null ? DEFAULT
    : typeof model.variant === 'string' && model.variant ? model.variant : null;
  // Do not spread native model or agent records: they can hold credentials.
  return { pinned, providerID: model.providerID, id: model.id, effort, source };
}

// Request-local, read-only view of saved/configured selection, not a claim
// about a past/in-flight request or the provider's effective reasoning budget.
export function makeWorkerModelView(getScope) {
  const agents = new Map();
  const defaults = new Map();
  const scopes = new Map();
  const scoped = (reply, key) => key && directoryKey(reply?.location?.directory) === key;
  const memo = (map, key, load) => {
    if (!map.has(key)) map.set(key, Promise.resolve().then(load).catch(() => unknownSelection(false)));
    return map.get(key);
  };
  return async info => {
    if (info?.model != null) return displaySelection(info.model, 'session');
    const directory = sessionDirectory(info);
    const key = directoryKey(directory);
    if (!key || typeof info?.agent !== 'string' || !info.agent || typeof getScope !== 'function') return unknownSelection(false);
    return memo(agents, JSON.stringify([key, info.agent]), async () => {
      const scope = await memo(scopes, key, () => getScope(directory));
      if (typeof scope?.agent?.get !== 'function') return unknownSelection(false);
      const reply = await scope.agent.get({ agentID: info.agent });
      if (!scoped(reply, key) || reply.data?.id !== info.agent) return unknownSelection(false);
      if (reply.data.model != null) return displaySelection(reply.data.model, 'agent');
      if (typeof scope.model?.default !== 'function') return unknownSelection(false);
      return memo(defaults, key, async () => {
        const fallback = await scope.model.default();
        if (!scoped(fallback, key)) return unknownSelection(false);
        return displaySelection(fallback.data, 'project');
      });
    });
  };
}

// On 2.2.5 model.list/default stay bound to their plugin instance's location,
// even with a location argument. Use the target's instance, not the caller's.
export function registerWorkerModelScope(scopes, context) {
  const key = directoryKey(context.location?.directory);
  if (!key) return () => {};
  scopes.set(key, context);
  return () => { if (scopes.get(key) === context) scopes.delete(key); };
}

export async function getWorkerModelScope(scopes, context, directory) {
  const key = directoryKey(directory);
  if (!key) throw new Error('Could not identify the target OpenCode location.');
  if (!scopes.has(key) && typeof context.agent?.list === 'function') {
    // Unlike model.list, the agent API boots the requested location.
    await context.agent.list({ location: { directory } });
    const deadline = performance.now() + 3000;
    while (!scopes.has(key) && performance.now() < deadline) await delay(50);
  }
  const scope = scopes.get(key);
  if (!scope?.model || typeof scope.model.list !== 'function') {
    throw new Error('The target project’s Session Link model catalogue is unavailable. Open the project and retry.');
  }
  return scope;
}

export async function selectWorkerModel({ selection, target, getScope }) {
  if (!selection.ref && selection.variant === undefined) return undefined;
  const directory = sessionDirectory(target);
  const scope = await getScope(directory);
  const key = directoryKey(directory);
  const checked = (reply, name) => {
    if (!key || directoryKey(reply?.location?.directory) !== key) throw new Error(`Could not verify the target project’s ${name}.`);
    return reply.data;
  };
  let base = selection.ref ?? target.model;
  if (!base && target.agent) {
    const agent = checked(await scope.agent.get({ agentID: target.agent }), 'agent default');
    if (!agent) throw new Error('The worker’s configured agent is unavailable.');
    base = agent.model;
  }
  if (!base) base = checked(await scope.model.default(), 'default model');
  const available = checked(await scope.model.list(), 'model catalogue');
  if (selection.ref && !base?.providerID && Array.isArray(available)) {
    const providers = [...new Set(available.filter(entry => entry.id === base.id && typeof entry.providerID === 'string' && entry.providerID).map(entry => entry.providerID))];
    if (providers.length !== 1) throw new Error(providers.length
      ? `Model ID ${base.id} is ambiguous in the worker’s project. Use providerID/modelID.`
      : `Model ID ${base.id} is not available in the worker’s project. Use an available providerID/modelID.`);
    base = { ...base, providerID: providers[0] };
  }
  if (!Array.isArray(available) || !base?.providerID || !base?.id) throw new Error('Could not resolve a worker model; supply an explicit model.');
  const item = available.find(entry => entry.providerID === base.providerID && entry.id === base.id);
  if (!item) throw new Error(`Model ${base.providerID}/${base.id} is not available in the worker’s project.`);
  const selectedVariant = selection.variant ?? DEFAULT;
  const variants = (item.variants ?? []).map(variant => variant.id);
  if (selectedVariant !== DEFAULT && !variants.includes(selectedVariant)) {
    throw new Error(`Effort "${selectedVariant}" is not available for ${base.providerID}/${base.id}. Valid: ${[...new Set([DEFAULT, ...variants])].join(', ')}.`);
  }
  return { providerID: base.providerID, id: base.id, variant: selectedVariant };
}

export async function changeManagedWorkerModel({ input, manager, findWorker, session, getScope, changing }) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    !Object.keys(input).every(key => ['worker', 'model', 'effort', 'variant'].includes(key))) {
    throw new Error('Use only worker, model, effort or variant.');
  }
  if (typeof input.worker !== 'string' || !input.worker.trim()) throw new Error('Supply a worker name or full session ID.');
  const worker = findWorker(input.worker.trim(), manager);
  if (!worker) throw new Error('No active worker with that name or ID is managed by this session.');
  const selection = parseWorkerModel(input);
  if (!selection.ref && selection.variant === undefined) throw new Error('Supply a model, an effort, or both.');
  const sessionID = worker.session_id;
  if (changing.has(sessionID)) throw new Error('A model change for this worker is already in progress.');
  changing.add(sessionID);
  try {
    const before = await session.get({ sessionID });
    if (!before || before.time?.archived) throw new Error('This worker is archived or unavailable.');
    const model = await selectWorkerModel({ selection, target: before, getScope });
    const current = await session.get({ sessionID });
    if (!current || current.time?.archived || current.agent !== before.agent ||
      directoryKey(sessionDirectory(current)) !== directoryKey(sessionDirectory(before)) ||
      !sameModelSelection(current.model, before.model)) throw new Error('The worker changed during validation. Retry against its current selection.');
    // Recheck authorization after asynchronous validation (e.g. firing).
    if (!findWorker(sessionID, manager)) throw new Error('This session no longer manages that active worker.');
    if (sameModelSelection(current.model, model)) return { worker, model, changed: false };
    await session.switchModel({ sessionID, model });
    const after = await session.get({ sessionID });
    if (!sameModelSelection(after?.model, model)) throw new Error('OpenCode did not confirm the requested model selection. Inspect the worker before retrying.');
    return { worker, model, changed: true };
  } finally {
    changing.delete(sessionID);
  }
}

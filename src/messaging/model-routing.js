// OpenCrew model routing: named model tiers for workers.
//
// A manager names a tier (light, standard or strong) instead of a model when
// it hires a worker or hands one a task. The plugin option `routing` maps
// each tier to a model. A tier the option leaves out uses the model line of
// its role agent (light: opencrew-explorer, standard: opencrew-fixer, strong:
// opencrew-reviewer); with neither, the worker keeps the default model. A
// hire that names no tier takes the tier of its agent when that agent is a
// role agent, and otherwise behaves exactly as before routing existed.
//
// Budgets: when the budget that covers a worker (the crew budget, for a new
// hire) is at `downgradeAt` (default 80%) or more, a tiered choice steps down
// one tier. A routed worker above light also steps down once a month when its
// spend crosses that line, and the budget warning says so. An explicit model
// is never changed by routing.
//
// The routing_workers table only remembers which tier each worker runs on, so
// that the roster, the panel and budget step-downs can see it. It is
// additive: no core table changes.

import { ManagerControlError, findOwnedWorker } from './manager-controls.js';
import { describeWorkerModel, parseWorkerModel } from './worker-model.js';
import { sessionDirectory } from './worker-placement.js';

export const TIERS = Object.freeze(['light', 'standard', 'strong']);
export const ROLE_TIERS = Object.freeze({ 'opencrew-explorer': 'light', 'opencrew-fixer': 'standard', 'opencrew-reviewer': 'strong' });
const TIER_AGENTS = Object.freeze({ light: 'opencrew-explorer', standard: 'opencrew-fixer', strong: 'opencrew-reviewer' });
export const ROUTING_TABLES = Object.freeze(['routing_workers']);
const DEFAULT_DOWNGRADE_AT = 0.8;

// The tool argument, kept short: it is sent with every request that offers
// the tool. opencrew_hire is offered to every session, so there it goes
// without a description (the manager skill explains the tiers). A fresh
// object each time, so a host that edits schemas cannot share one.
export const tierProperty = ({ brief = false } = {}) => ({ type: 'string', enum: [...TIERS],
  ...(brief ? {} : { description: 'Model tier: light checks, standard fixes, strong reviews/hard bugs' }) });

export function readRoutingOptions(options) {
  const value = options?.routing;
  if (value === false) return Object.freeze({ enabled: false, tiers: Object.freeze({}), roles: Object.freeze({}), downgradeAt: null, warnings: Object.freeze([]) });
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const warnings = [];
  if (value !== undefined && value !== true && raw !== value) warnings.push('routing must be an object or false; using the defaults.');
  const tiers = {};
  for (const tier of TIERS) {
    const model = raw[tier];
    tiers[tier] = null;
    if (model === undefined || model === null || model === '') continue;
    try {
      if (!parseWorkerModel({ model }).ref) throw new Error('no model');
      tiers[tier] = model.trim();
    } catch {
      warnings.push(`routing.${tier} is not a providerID/modelID; ignored.`);
    }
  }
  const roles = { ...ROLE_TIERS };
  if (raw.roles !== undefined) {
    if (raw.roles && typeof raw.roles === 'object' && !Array.isArray(raw.roles)) {
      for (const [agent, tier] of Object.entries(raw.roles)) {
        if (tier === null || tier === 'none') delete roles[agent];
        else if (TIERS.includes(tier)) roles[agent] = tier;
        else warnings.push(`routing.roles.${agent} must be light, standard, strong or null; ignored.`);
      }
    } else warnings.push('routing.roles must map agent IDs to tiers; ignored.');
  }
  let downgradeAt = DEFAULT_DOWNGRADE_AT;
  if (raw.downgradeAt === false) downgradeAt = null;
  else if (raw.downgradeAt !== undefined) {
    if (typeof raw.downgradeAt === 'number' && raw.downgradeAt > 0 && raw.downgradeAt <= 1) downgradeAt = raw.downgradeAt;
    else warnings.push(`routing.downgradeAt must be above 0 and at most 1, or false; using ${DEFAULT_DOWNGRADE_AT}.`);
  }
  return Object.freeze({ enabled: true, tiers: Object.freeze(tiers), roles: Object.freeze(roles), downgradeAt, warnings: Object.freeze(warnings) });
}

export function stepDown(tier) {
  const index = TIERS.indexOf(tier);
  return index > 0 ? TIERS[index - 1] : tier;
}

export function applyRoutingSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS routing_workers (
      session_id TEXT PRIMARY KEY,
      tier TEXT NOT NULL,
      asked TEXT NOT NULL,
      source TEXT NOT NULL,
      stepped_period TEXT,
      updated_at INTEGER NOT NULL
    );
  `);
}

const percent = fraction => `${Math.round(fraction * 100)}%`;
const monthKey = time => {
  const d = new Date(time);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};

// Model strings from agent records: providerID/modelID#variant.
function modelString(model) {
  if (typeof model?.providerID !== 'string' || !model.providerID || typeof model?.id !== 'string' || !model.id) return null;
  const variant = typeof model.variant === 'string' && model.variant && model.variant !== 'default' ? `#${model.variant}` : '';
  return `${model.providerID}/${model.id}${variant}`;
}

// A tier's model with an effort the caller named replacing the tier's own.
function tierSelection(model, effort) {
  return parseWorkerModel(effort === undefined ? { model } : { model: model.split('#')[0], effort });
}

// Edit distance, for "did you mean" on a mistyped model name.
function distance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}

// What is wrong with one routing entry against the model catalogue, or null.
// catalogue: [{ providerID, id, variants?: [{ id }] }].
export function routingModelProblem(tier, model, catalogue) {
  const { ref, variant } = parseWorkerModel({ model });
  const name = model.split('#')[0];
  const matches = catalogue.filter(entry => entry?.id === ref.id && (ref.providerID === undefined || entry.providerID === ref.providerID));
  if (!matches.length) {
    const names = catalogue.filter(entry => typeof entry?.providerID === 'string' && typeof entry?.id === 'string')
      .map(entry => `${entry.providerID}/${entry.id}`);
    const sameId = names.filter(full => full.endsWith(`/${ref.id}`));
    let near = sameId[0] ?? null;
    if (!near) {
      let best = Infinity;
      for (const full of names) {
        const d = distance(name.toLowerCase(), full.toLowerCase());
        if (d < best) { best = d; near = full; }
      }
      if (best > Math.max(2, Math.floor(name.length / 5))) near = null;
    }
    return `routing.${tier} is "${model}", which is not one of OpenCode's models${near ? `; did you mean ${near}?` : '.'}`;
  }
  if (matches.length > 1) return `routing.${tier} is "${model}", which several providers have; write it as providerID/modelID.`;
  if (variant !== undefined && variant !== 'default') {
    const variants = (matches[0].variants ?? []).map(item => item?.id).filter(Boolean);
    if (!variants.includes(variant)) {
      return `routing.${tier} asks for effort "${variant}", which ${matches[0].providerID}/${matches[0].id} does not have (it has: ${['default', ...variants].join(', ')}).`;
    }
  }
  return null;
}

export function createModelRouting({ db, options, getScope, getSessionInfo, changeModel, pressure, log = () => {} }) {
  const config = readRoutingOptions(options);
  applyRoutingSchema(db);
  for (const warning of config.warnings) log(`routing: ${warning}`);

  // Tiers whose routing model OpenCode does not have, from checkModels:
  // tier -> one sentence. Hires and tasks on such a tier are refused with
  // the sentence, instead of failing later in the hire with a bare error.
  const problems = new Map();

  // Checks the routing option's models against the model catalogue once
  // OpenCrew starts, so a typo shows at once (log, panel, roster) and not
  // when a hire fails in the middle of a job. listModels returns the
  // catalogue ({ data: [...] } or a list). OpenCode loads providers after
  // plugins start, so a name whose provider has no models yet is checked
  // again later; only the last try (final) reports it. Returns
  // { problems, pending } (tiers still waiting), or null when the catalogue
  // could not be read. Nothing is refused until a problem is certain.
  async function checkModels(listModels, { final = true } = {}) {
    const named = TIERS.filter(tier => config.tiers[tier]);
    if (!config.enabled || !named.length) return { problems: [], pending: [] };
    let catalogue;
    try {
      const reply = await listModels();
      catalogue = Array.isArray(reply) ? reply : Array.isArray(reply?.data) ? reply.data : null;
    } catch (e) {
      log(`routing: could not read OpenCode's models to check the routing option: ${e?.message ?? e}`);
      return null;
    }
    if (!catalogue) return null;
    const providers = new Set(catalogue.map(entry => entry?.providerID));
    const pending = [];
    for (const tier of named) {
      const model = config.tiers[tier];
      const problem = routingModelProblem(tier, model, catalogue);
      const provider = parseWorkerModel({ model }).ref.providerID;
      if (problem && !final && (provider === undefined || !providers.has(provider))) {
        pending.push(tier);
        continue;
      }
      if (problems.get(tier) === (problem ?? undefined)) continue;
      if (!problem) {
        problems.delete(tier);
        continue;
      }
      problems.set(tier, problem);
      log(`routing: ${problem} Hires and tasks on the ${tier} tier are refused until the plugin option is fixed and OpenCode restarted.`);
    }
    return { problems: [...problems.values()], pending };
  }

  // Runs checkModels at start and again while names wait for their
  // provider. onChange runs when the problems change. Returns a stop function.
  function watchModels(listModels, { onChange = () => {}, delays = [2_000, 5_000, 15_000, 30_000, 60_000] } = {}) {
    let timer = null;
    let stopped = false;
    let last = '[]';
    const again = attempt => {
      if (stopped || attempt >= delays.length) return;
      timer = setTimeout(() => { void run(attempt + 1); }, delays[attempt]);
      timer.unref?.();
    };
    const run = async attempt => {
      timer = null;
      if (stopped) return;
      let result = null;
      try {
        result = await checkModels(listModels, { final: attempt >= delays.length });
      } catch (e) {
        log(`routing: the model check failed: ${e?.message ?? e}`);
      }
      if (stopped) return;
      // OpenCode may not list its models yet at startup: try again later.
      if (!result) { again(attempt); return; }
      const now = JSON.stringify(result.problems);
      if (now !== last) {
        last = now;
        try { onChange(result.problems); } catch { /* the panel refresh is best effort */ }
      }
      if (result.pending.length) again(attempt);
    };
    void run(0);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }

  function requireUsableTier(tier) {
    const problem = problems.get(tier);
    if (problem) {
      throw new ManagerControlError(`the ${tier} tier cannot be used: ${problem} Ask the user to fix the routing option in opencode.json and restart OpenCode. Until then use another tier, or name a model.`);
    }
  }

  // { fraction, whose } for the budget nearest its limit, or null.
  function pressureOf(manager, worker) {
    try {
      const value = pressure?.(manager, worker);
      return value && Number.isFinite(value.fraction) ? value : null;
    } catch {
      return null;
    }
  }
  const hot = p => config.downgradeAt != null && p != null && p.fraction >= config.downgradeAt;

  // The model a tier runs on in a project: the routing option, else the model
  // line of the tier's role agent, else null (the default model).
  async function tierModel(tier, directory) {
    requireUsableTier(tier);
    if (config.tiers[tier]) return config.tiers[tier];
    try {
      const scope = await getScope(directory);
      const reply = await scope?.agent?.get?.({ agentID: TIER_AGENTS[tier] });
      return modelString(reply?.data?.model);
    } catch {
      return null;
    }
  }

  function record(sessionID, { tier, asked, source }, time = Date.now()) {
    if (!tier) {
      db.prepare('DELETE FROM routing_workers WHERE session_id=?').run(sessionID);
      return;
    }
    db.prepare(`INSERT INTO routing_workers (session_id, tier, asked, source, stepped_period, updated_at) VALUES (?,?,?,?,NULL,?)
      ON CONFLICT(session_id) DO UPDATE SET tier=excluded.tier, asked=excluded.asked, source=excluded.source, stepped_period=NULL, updated_at=excluded.updated_at`)
      .run(sessionID, tier, asked ?? tier, source, time);
  }

  function forget(sessionID) {
    db.prepare('DELETE FROM routing_workers WHERE session_id=?').run(sessionID);
  }

  function readTier(sessionID) {
    const row = db.prepare('SELECT tier, asked, source FROM routing_workers WHERE session_id=?').get(sessionID);
    return row ? { tier: row.tier, asked: row.asked, source: row.source, stepped: row.tier !== row.asked } : null;
  }

  function checkTier(tier) {
    if (!config.enabled) throw new ManagerControlError('model tiers are turned off in this install (plugin option routing: false). Use model instead.');
    if (!TIERS.includes(tier)) throw new ManagerControlError('"tier" must be light, standard or strong.');
  }

  // Decide a new hire's model. Returns the parsed selection for
  // selectWorkerModel, the tier to remember and a note for the reply.
  async function planHire({ input, agent, manager, directory }) {
    const named = input?.tier;
    if (named !== undefined) {
      checkTier(named);
      if (input.model !== undefined) throw new ManagerControlError('use model or tier, not both.');
    }
    const effort = input?.effort ?? input?.variant;
    const p = pressureOf(manager, null);
    if (!config.enabled || input?.model !== undefined) {
      const note = config.enabled && input?.model !== undefined && hot(p)
        ? ` Note: ${p.whose} is at ${percent(p.fraction)} of its budget; a lower tier would last longer.` : '';
      return { selection: parseWorkerModel(input), route: null, note };
    }
    const asked = named ?? config.roles[agent] ?? null;
    if (!asked) return { selection: parseWorkerModel(input), route: null, note: '' };
    const source = named ? 'tier' : 'role';
    const tier = hot(p) ? stepDown(asked) : asked;
    const route = { tier, asked, source };
    let note = tier !== asked ? ` ${p.whose[0].toUpperCase()}${p.whose.slice(1)} is at ${percent(p.fraction)} of its budget, so the worker runs on the ${tier} tier instead of ${asked}.` : '';
    // A role agent with no routing entry for its tier already runs on its
    // own model line: nothing to pin.
    if (source === 'role' && tier === asked && !config.tiers[tier]) return { selection: parseWorkerModel(input), route, note };
    const model = await tierModel(tier, directory);
    if (!model) {
      if (source === 'tier' || tier !== asked) note += ` The ${tier} tier has no model set, so the agent or project default model is used.`;
      return { selection: parseWorkerModel(input), route, note };
    }
    return { selection: tierSelection(model, effort), route, note };
  }

  // Move one of the manager's workers to a tier (a task's tier, or
  // opencrew_set_model). Returns a sentence for the reply.
  async function routeWorker({ manager, worker: key, tier: asked, effort }) {
    checkTier(asked);
    if (typeof key !== 'string' || !key.trim()) throw new ManagerControlError('supply a worker name or full session ID.');
    const row = findOwnedWorker(db, manager, key.trim());
    if (!row || row.ambiguous) throw new ManagerControlError(row?.ambiguous ? 'several active workers have that name; use the full session ID.' : 'no active worker with that name or ID is managed by this session.');
    const p = pressureOf(manager, row.session_id);
    const tier = hot(p) ? stepDown(asked) : asked;
    const stepped = tier !== asked ? ` (${p.whose} is at ${percent(p.fraction)} of its budget, so ${tier} instead of ${asked})` : '';
    const info = await getSessionInfo(row.session_id);
    if (!info) throw new ManagerControlError('this worker\'s session is unavailable.');
    const model = await tierModel(tier, sessionDirectory(info));
    if (!model) {
      record(row.session_id, { tier, asked, source: 'tier' });
      return ` ${row.name} is on the ${tier} tier${stepped}; that tier has no model set, so it keeps its current model.`;
    }
    const result = await changeModel(manager, row.session_id, tierSelectionInput(model, effort));
    record(row.session_id, { tier, asked, source: 'tier' });
    return ` ${row.name} runs on the ${tier} tier${stepped}: ${describeWorkerModel(result.model)}.`;
  }

  function tierSelectionInput(model, effort) {
    return effort === undefined ? { model } : { model: model.split('#')[0], effort };
  }

  // opencrew_assign takes an optional tier: the worker moves to it before the
  // task is delivered, so the task runs on the tier's model.
  function wrapAssign(def) {
    if (!config.enabled) return def;
    return {
      ...def,
      input: { ...def.input, properties: { ...def.input.properties, tier: tierProperty() } },
      async execute(input, call) {
        if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.hasOwn(input, 'tier')) return def.execute(input, call);
        const { tier, ...rest } = input;
        const manager = typeof call?.sessionID === 'string' ? call.sessionID.trim() : '';
        if (!manager) throw new ManagerControlError('this tool call has no authenticated session identity; no worker action was taken.');
        let note;
        try {
          note = await routeWorker({ manager, worker: rest.worker, tier });
        } catch (e) {
          throw new ManagerControlError(`${String(e?.message ?? e).replace(/\.?$/, '.')} No assignment was created.`);
        }
        const result = await def.execute(rest, call);
        return result && typeof result.content === 'string' ? { ...result, content: `${result.content}${note}` } : result;
      },
    };
  }

  // Budget step-downs, run with the budget check before notices are written.
  // Returns Map(worker session -> sentence) for the notices to carry.
  async function budgetSteps(time = Date.now()) {
    const steps = new Map();
    if (!config.enabled || config.downgradeAt == null) return steps;
    const period = monthKey(time);
    const rows = db.prepare(`SELECT r.session_id, r.tier, w.manager, w.name FROM routing_workers r JOIN workers w ON w.session_id=r.session_id
      WHERE w.status='active' AND r.tier<>'light' AND (r.stepped_period IS NULL OR r.stepped_period<>?)`).all(period);
    for (const row of rows) {
      const p = pressureOf(row.manager, row.session_id);
      if (!hot(p)) continue;
      const lower = stepDown(row.tier);
      // One attempt per month, whatever happens, so a failure never repeats
      // every check.
      db.prepare('UPDATE routing_workers SET stepped_period=?, updated_at=? WHERE session_id=?').run(period, time, row.session_id);
      try {
        const info = await getSessionInfo(row.session_id);
        const model = info ? await tierModel(lower, sessionDirectory(info)) : null;
        if (!model) {
          log(`routing: ${row.session_id} stays on ${row.tier}; the ${lower} tier has no model set`);
          continue;
        }
        const result = await changeModel(row.manager, row.session_id, { model });
        db.prepare('UPDATE routing_workers SET tier=?, updated_at=? WHERE session_id=?').run(lower, time, row.session_id);
        steps.set(row.session_id, `${row.name} now runs on the ${lower} tier (${describeWorkerModel(result.model)}) instead of ${row.tier}.`);
      } catch (e) {
        log(`routing: step-down of ${row.session_id} failed: ${e?.message ?? e}`);
      }
    }
    return steps;
  }

  // For the roster and the panel.
  function overview(manager) {
    const workers = {};
    if (config.enabled) {
      for (const row of db.prepare(`SELECT r.* FROM routing_workers r JOIN workers w ON w.session_id=r.session_id WHERE w.manager=?`).all(manager)) {
        workers[row.session_id] = { tier: row.tier, asked: row.asked, stepped: row.tier !== row.asked };
      }
    }
    // A tier whose model OpenCode lacks says so where the panel shows tiers.
    const tiers = Object.fromEntries(TIERS.map(tier => [tier, problems.has(tier) ? `${config.tiers[tier]} (not one of OpenCode's models: fix the routing option)` : config.tiers[tier]]));
    return { enabled: config.enabled, tiers, workers, ...(problems.size ? { problems: Object.fromEntries(problems) } : {}) };
  }

  return Object.freeze({ config, planHire, record, forget, readTier, routeWorker, wrapAssign, budgetSteps, overview, checkModels, watchModels,
    problems: () => [...problems.values()] });
}

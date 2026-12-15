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

function readRules(rules) {
  if (!Array.isArray(rules)) throw new Error('Could not read the session’s permission rules.');
  return rules.map(rule => {
    if (!rule || !['allow', 'ask', 'deny'].includes(rule.effect) ||
      typeof rule.action !== 'string' || typeof rule.resource !== 'string') {
      throw new Error('Could not read the session’s permission rules.');
    }
    return { action: rule.action, resource: rule.resource, effect: rule.effect };
  });
}

export function workerPermissionRules(...sessions) {
  // Used only when the worker agent's own rules are unknown. Keep explicit
  // per-session restrictions, never copy an allow onto a new agent. A deny
  // from either session wins over any inherited ask.
  const byEffect = { ask: new Map(), deny: new Map() };
  for (const info of sessions) {
    if (info?.permissions === undefined) continue;
    for (const clean of readRules(info.permissions)) {
      if (clean.effect !== 'allow') byEffect[clean.effect].set(JSON.stringify(clean), clean);
    }
  }
  return [...byEffect.ask.values(), ...byEffect.deny.values()];
}

// OpenCode (2.x) checks a tool call against the agent's rules followed by the
// session's rules and takes the LAST rule whose action and resource match
// (`*` matches anything, `?` one character, a trailing ` *` also matches
// nothing). No match means ask. An `allow` whose action is a pattern never
// matches these actions, which must be allowed by name.
const NAMED_ALLOW_ONLY = ['artifact_publish'];
const UNKNOWN = Symbol('unknown');
const normal = text => text.replaceAll('\\', '/');
const isPattern = text => /[*?]/.test(text);
const isAll = text => /^\*+$/.test(text);

function wildcard(value, pattern, ignoreCase) {
  let source = normal(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  if (source.endsWith(' .*')) source = `${source.slice(0, -3)}( .*)?`;
  return new RegExp(`^${source}$`, ignoreCase ? 'si' : 's').test(normal(value));
}

// Does `pattern` match the literal `text`? UNKNOWN when the answer depends on
// letter case, which OpenCode ignores for some paths on some machines.
function literalMatch(text, pattern) {
  const exact = wildcard(text, pattern, false);
  return exact === wildcard(text, pattern, true) ? exact : UNKNOWN;
}

// The fixed text a pattern's matches must start and end with. A trailing
// ` *` also matches nothing, so `git *` matches `git` too.
function ends(pattern) {
  const text = normal(pattern);
  const head = text.endsWith(' *') ? text.slice(0, -2) : text;
  const start = head.search(/[*?]/);
  const last = Math.max(text.lastIndexOf('*'), text.lastIndexOf('?'));
  return { prefix: start < 0 ? head : head.slice(0, start), suffix: last < 0 ? text : text.slice(last + 1) };
}

// Does `outer` match every string `inner` matches? false when unsure.
function contains(outer, inner) {
  if (isAll(outer) || normal(outer) === normal(inner)) return true;
  if (!isPattern(inner)) return literalMatch(inner, outer) === true;
  const o = normal(outer), { prefix, suffix } = ends(inner);
  let m;
  if ((m = /^\*+([^*?]+)$/.exec(o))) return suffix.endsWith(m[1]);
  if ((m = /^([^*?]+)\*+$/.exec(o))) return !o.endsWith(' *') && prefix.startsWith(m[1]);
  if ((m = /^\*+([^*?]+)\*+$/.exec(o))) return prefix.includes(m[1]) || suffix.includes(m[1]);
  return false;
}

// Can no string match both patterns? false when unsure.
function disjoint(a, b) {
  const x = ends(a), y = ends(b);
  const apart = (p, q, fit) => !fit(p, q) && !fit(q, p);
  const lower = text => text.toLowerCase();
  return apart(lower(x.prefix), lower(y.prefix), (p, q) => p.startsWith(q)) ||
    apart(lower(x.suffix), lower(y.suffix), (p, q) => p.endsWith(q));
}

// `src/*` and `*.env` meet in `src/*.env`, when no string can share the
// start and end text (`ab*` and `*bc` both match `abc`, which `ab*bc` does not).
function joined(a, b) {
  const head = /^([^*?]+)\*+$/.exec(normal(a)), tail = /^\*+([^*?]+)$/.exec(normal(b));
  if (!head || !tail || normal(a).endsWith(' *')) return null;
  const [start, end] = [head[1].toLowerCase(), tail[1].toLowerCase()];
  for (let k = 1; k <= Math.min(start.length, end.length); k++) if (start.endsWith(end.slice(0, k))) return null;
  return `${head[1]}*${tail[1]}`;
}

// One pattern for the strings both patterns match, null for none, or UNKNOWN
// when that cannot be written as a single pattern.
function meet(a, b) {
  if (contains(b, a)) return a;
  if (contains(a, b)) return b;
  if (!isPattern(a) && literalMatch(a, b) === false) return null;
  if (!isPattern(b) && literalMatch(b, a) === false) return null;
  if (isPattern(a) && isPattern(b) && disjoint(a, b)) return null;
  return joined(a, b) ?? joined(b, a) ?? UNKNOWN;
}

// Does `later` match every call `earlier` matches? Then `earlier` never decides.
function covers(later, earlier) {
  if (later.effect === 'allow' && NAMED_ALLOW_ONLY.some(name => later.action !== name && wildcard(name, earlier.action, false))) return false;
  return contains(later.action, earlier.action) && contains(later.resource, earlier.resource);
}

const overlaps = (a, b) => meet(a.action, b.action) !== null && meet(a.resource, b.resource) !== null;
const unshadowed = rules => rules.filter((rule, i) => !rules.slice(i + 1).some(later => covers(later, rule)));

// The same rules with every allow raised to ask. An ask made from a pattern
// allow can match actions the allow never could; those are settled by name.
function raise(rules) {
  const out = rules.map(rule => ({ ...rule, effect: rule.effect === 'allow' ? 'ask' : rule.effect }));
  for (const name of NAMED_ALLOW_ONLY) {
    if (!rules.some(rule => rule.effect === 'allow' && rule.action !== name && wildcard(name, rule.action, false))) continue;
    for (const rule of rules) {
      if (rule.effect === 'allow' && rule.action !== name) continue;
      if (!wildcard(name, rule.action, false)) continue;
      out.push({ action: name, resource: rule.resource, effect: rule.effect === 'allow' ? 'ask' : rule.effect });
    }
  }
  return out;
}

// Replay `rules` (a policy that matches every call) only where `scope`
// matches, in order, so the replayed rules decide those calls as `rules`
// would. A rule that cannot be cut to `scope` is replaced by something at
// least as strict: a deny denies all of `scope`, an ask raises what came
// before it to ask, an allow is left out.
function replay(rules, scope, exact = { value: true }) {
  let out = [];
  for (const rule of rules) {
    const action = meet(rule.action, scope.action);
    const resource = meet(rule.resource, scope.resource);
    if (action === null || resource === null) continue;
    if (rule.effect === 'allow' && action !== rule.action && NAMED_ALLOW_ONLY.includes(action)) continue;
    if (action !== UNKNOWN && resource !== UNKNOWN) { out.push({ action, resource, effect: rule.effect }); continue; }
    exact.value = false;
    if (rule.effect === 'deny') out.push({ action: scope.action, resource: scope.resource, effect: 'deny' });
    else if (rule.effect === 'ask') out = unshadowed([...out, ...raise(out)]);
  }
  return out;
}

// The session rules for a worker whose agent has `agentRules`. Each source
// can only make a call stricter (deny over ask over allow), never looser:
// its allow only lifts its own earlier restriction, and calls it does not
// restrict are left to the agent. Order is kept, so an agent that denies `*`
// and then allows a few tools keeps those tools. A source is
// { rules, agent }; for an agent, a call none of its rules match is an ask,
// as in OpenCode.
export function restrictWorkerRules(agentRules, sources) {
  const base = [{ action: '*', resource: '*', effect: 'ask' }, ...readRules(agentRules)];
  const added = [];
  for (const source of sources) {
    const own = readRules(source.rules);
    // An agent asks when none of its rules match. After a `*` allow that is
    // left only for the actions such an allow cannot match.
    const fallback = own.some(rule => rule.effect === 'allow' && isAll(rule.action) && isAll(rule.resource))
      ? NAMED_ALLOW_ONLY.map(action => ({ action, resource: '*', effect: 'ask' }))
      : [{ action: '*', resource: '*', effect: 'ask' }];
    const rules = unshadowed(source.agent ? [...fallback, ...own] : own);
    const current = [...base, ...added];
    // Every value a step sets is at least as strict as `current`, so where
    // an exact replay of `current` already denies, a rule adds nothing.
    const cut = (rule, raised) => {
      const exact = { value: true };
      const out = replay(current, rule, exact);
      return { rules: unshadowed(raised ? raise(out) : out), exact: exact.value };
    };
    const denied = ({ rules: cutRules, exact }) => exact && cutRules.every(r => r.effect === 'deny');
    const step = [];
    for (const rule of rules) {
      if (rule.effect === 'deny') {
        if (!denied(cut(rule))) step.push(rule);
      } else if (rule.effect === 'ask') {
        // Ask here, but keep whatever is already denied.
        const below = cut(rule, true);
        if (denied(below)) continue;
        step.push(rule);
        if (below.rules.some(r => r.effect === 'deny')) step.push(...below.rules);
      } else if (step.some(earlier => overlaps(earlier, rule))) {
        // This source lifts its own earlier restriction here: the call goes
        // back to what the agent and earlier sources say.
        const before = [...current, ...step];
        step.push(...replay(current, rule));
        // A pattern allow never matches the actions that need an allow by
        // name, so for those the earlier restriction stands.
        for (const name of NAMED_ALLOW_ONLY) {
          if (rule.action !== name && wildcard(name, rule.action, false)) step.push(...replay(before, { action: name, resource: rule.resource }));
        }
      }
    }
    added.push(...step);
  }
  return unshadowed(added);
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

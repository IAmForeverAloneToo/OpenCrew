// Sub-crews: a worker that its manager hired as a lead may hire and run a
// small crew of its own, so a big job can be split the way an org chart
// splits it.
//
// Rules:
// - A top-level session (never a worker) hires as before. A retired worker
//   cannot hire.
// - A worker may hire only if its manager hired it with team_size N. It may
//   then keep at most N active workers.
// - Crews go at most maxDepth levels of workers below the top manager
//   (default 2: workers and their workers).
// - Ownership does not change: each worker reports to the session that hired
//   it, so a sub-worker's reports, stall notices and budget notices go to its
//   lead, never past it. The top manager hears only the lead.
// - Firing or stopping a lead also fires or stops its crew, at every depth.
//
// The lead record is its own table, written in the same transaction as the
// worker row, so core tables are not altered.

import { ManagerControlError } from './manager-controls.js';

export const SUB_CREW_DEFAULTS = Object.freeze({ maxDepth: 2, maxTeamSize: 4 });
const MAX_DEPTH = 4;
const MAX_TEAM_SIZE = 10;
// Guards against a corrupt ledger with a cycle or an absurd chain.
const WALK_MAX = 8;
const TREE_MAX = 200;

// Plugin option subCrews: false turns sub-crews off (workers cannot hire);
// { maxDepth, maxTeamSize } changes the limits. Values out of range fall
// back to the defaults.
export function readSubCrewOptions(options) {
  const raw = options?.subCrews;
  if (raw === false) return Object.freeze({ enabled: false, maxDepth: 1, maxTeamSize: 0 });
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const int = (v, min, max, fallback) => (Number.isInteger(v) && v >= min && v <= max ? v : fallback);
  const maxDepth = int(value.maxDepth, 1, MAX_DEPTH, SUB_CREW_DEFAULTS.maxDepth);
  const maxTeamSize = int(value.maxTeamSize, 1, MAX_TEAM_SIZE, SUB_CREW_DEFAULTS.maxTeamSize);
  return Object.freeze({ enabled: maxDepth > 1, maxDepth, maxTeamSize });
}

export function applySubCrewSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS crew_leads (
      session_id TEXT PRIMARY KEY,
      manager TEXT NOT NULL,
      team_size INTEGER NOT NULL,
      depth INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
}

function hasTable(db, name) {
  return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name));
}

// The active managers above a session, nearest first. Empty for a session
// that is not an active worker (a top-level manager).
export function managersAbove(db, session) {
  const chain = [];
  let current = session;
  for (let step = 0; step < WALK_MAX; step++) {
    const row = db.prepare(`SELECT manager FROM workers WHERE session_id=? AND status='active'`).get(current);
    if (!row || row.manager === session || chain.includes(row.manager)) break;
    chain.push(row.manager);
    current = row.manager;
  }
  return chain;
}

// The top-level manager a session works for (itself when it is not a worker).
export function rootManagerOf(db, session) {
  return managersAbove(db, session).at(-1) ?? session;
}

// Every worker below a manager, parents before their workers, with its depth
// below that manager (1 = the manager's own worker).
export function descendantsOf(db, manager, { activeOnly = true } = {}) {
  const status = activeOnly ? ` AND status='active'` : '';
  const out = [];
  const seen = new Set([manager]);
  let level = [manager];
  for (let depth = 1; level.length && depth <= WALK_MAX && out.length < TREE_MAX; depth++) {
    const next = [];
    for (const parent of level) {
      const rows = db.prepare(`SELECT * FROM workers WHERE manager=?${status} ORDER BY hired_at ASC, session_id ASC`).all(parent);
      for (const row of rows) {
        if (seen.has(row.session_id) || out.length >= TREE_MAX) continue;
        seen.add(row.session_id);
        out.push({ ...row, depth });
        next.push(row.session_id);
      }
    }
    level = next;
  }
  return out;
}

// The lead record of an active worker, or null when it may not hire.
export function leadOf(db, session) {
  if (!hasTable(db, 'crew_leads')) return null;
  return db.prepare(
    `SELECT l.* FROM crew_leads l JOIN workers w ON w.session_id=l.session_id AND w.manager=l.manager AND w.status='active'
     WHERE l.session_id=?`
  ).get(session) ?? null;
}

function activeCount(db, manager) {
  return Number(db.prepare(`SELECT COUNT(*) n FROM workers WHERE manager=? AND status='active'`).get(manager)?.n ?? 0);
}

// What a lead shows in a roster or the panel: its limit and current size.
export function teamOf(db, session) {
  const lead = leadOf(db, session);
  const size = activeCount(db, session);
  if (!lead && !size) return null;
  return { teamSize: lead?.team_size ?? null, workers: size };
}

export function readTeamSize(input) {
  const value = input?.team_size;
  if (value === undefined || value === null) return 0;
  if (!Number.isInteger(value) || value < 0) throw new ManagerControlError('"team_size" must be a whole number.');
  return value;
}

// Checks a hire for `manager` before anything is created. Returns the new
// worker's depth and the team size it may lead (0: it may not hire).
export function checkSubCrewHire(db, config, { manager, teamSize = 0 }) {
  const above = managersAbove(db, manager);
  const depth = above.length + 1;
  if (!above.length) {
    // A retired worker is not a free top-level manager: its turn may still
    // be running after the fire.
    const past = db.prepare(`SELECT manager FROM workers WHERE session_id=? ORDER BY hired_at DESC LIMIT 1`).get(manager);
    if (past) throw new ManagerControlError(`you were a worker of ${past.manager} and were retired, so you cannot hire.`);
  }
  if (above.length) {
    const lead = leadOf(db, manager);
    if (!lead || !config.enabled) {
      throw new ManagerControlError(`you are a worker of ${above[0]} and were not hired to lead a crew, so you cannot hire. Do the work yourself, or tell your manager what help it needs.`);
    }
    if (above.length >= config.maxDepth) {
      throw new ManagerControlError(`crews go at most ${config.maxDepth} levels below the top manager, so you cannot hire. Do the work yourself, or tell your manager.`);
    }
    const size = activeCount(db, manager);
    if (size >= lead.team_size) {
      throw new ManagerControlError(`your crew is full (${size} of ${lead.team_size} workers). Give the work to one of them, fire one first, or ask your manager.`);
    }
  }
  if (teamSize > 0) {
    if (!config.enabled) throw new ManagerControlError('sub-crews are turned off in this install (plugin option subCrews), so team_size is not accepted. No worker was created.');
    if (teamSize > config.maxTeamSize) throw new ManagerControlError(`"team_size" must be from 1 to ${config.maxTeamSize}. No worker was created.`);
    if (depth >= config.maxDepth) {
      throw new ManagerControlError(`a worker at this level cannot lead a crew: crews go at most ${config.maxDepth} levels below the top manager. Hire it without team_size. No worker was created.`);
    }
  }
  return { depth, teamSize };
}

// Inside the hire transaction: the crew may have filled up while the session
// was being created.
export function recheckTeamRoom(db, manager) {
  if (!managersAbove(db, manager).length) return;
  const lead = leadOf(db, manager);
  if (!lead || activeCount(db, manager) >= lead.team_size) {
    throw Object.assign(new ManagerControlError('your crew filled up while this worker was being created.'), { code: 'team_full' });
  }
}

export function recordLead(db, { session, manager, teamSize, depth, now }) {
  if (!(teamSize > 0)) return;
  db.prepare(`INSERT INTO crew_leads (session_id, manager, team_size, depth, created_at) VALUES (?,?,?,?,?)
    ON CONFLICT(session_id) DO UPDATE SET manager=excluded.manager, team_size=excluded.team_size, depth=excluded.depth`)
    .run(session, manager, teamSize, depth, now);
}

// The lines a lead's mission adds, so it knows how to run its crew cheaply.
export function leadMissionLines(teamSize) {
  return [
    '',
    `You lead a crew: you may hire up to ${teamSize} worker(s) of your own with opencrew_hire and give them tracked work with opencrew_assign. Load the opencrew-manager skill before you hire.`,
    'Their reports, stall notices and budget notices come to you, not to your manager. Review their work, then give your manager one combined result: do not forward each report.',
    'Your crew\'s spend counts toward your own budget. Fire your workers when the job is done.',
  ];
}

// Retires every active worker below `lead` (the lead itself is retired by
// the caller) and closes all the work they hold or manage. Runs inside the
// caller's transaction. closeWork(manager, worker) closes one worker's work
// and returns the closed items.
export function retireSubCrew(db, lead, { closeWork, now }) {
  const members = descendantsOf(db, lead, { activeOnly: true });
  const retired = [];
  let closed = 0;
  for (const member of members) {
    const changed = db.prepare(`UPDATE workers SET status='fired', fired_at=? WHERE session_id=? AND manager=? AND status='active'`)
      .run(now, member.session_id, member.manager).changes;
    if (!changed) continue;
    retired.push(member);
    closed += closeWork(member.manager, member.session_id).length;
  }
  // The retired leads' backlog would wait forever for workers that are gone.
  let cancelled = 0;
  const leads = [lead, ...retired.map(member => member.session_id)];
  if (hasTable(db, 'org_queue')) {
    for (const id of leads) {
      cancelled += db.prepare(`UPDATE org_queue SET status='cancelled', updated_at=? WHERE manager_session=? AND status IN ('queued','failed')`).run(now, id).changes;
    }
  }
  if (hasTable(db, 'org_schedules')) {
    for (const id of leads) {
      db.prepare(`UPDATE org_schedules SET status='removed', updated_at=? WHERE manager_session=? AND status<>'removed'`).run(now, id);
    }
  }
  return { retired, closed, cancelled };
}

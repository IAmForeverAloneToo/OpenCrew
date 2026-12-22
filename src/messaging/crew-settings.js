// Per-session crew settings, set from the panel's Settings view.
//
// A manager session can change some of the plugin options for its own crew:
// how long before an idle worker is reminded (stallAfterMs), how long before
// a manager is reminded to review a report (reviewAfterMs), how long it is
// kept warm while it waits on work (keepWarmMs), and whether a hire is
// refused while a free worker could take the task (reuseIdleWorkers). It can
// also turn off that it keeps going until the job is done (keepGoing) and the
// separate check at the end (finalCheck). What a session does not set comes
// from opencode.json; for the last two, first from the setting for all
// sessions.
//
// A sub-crew follows its lead's settings, and the lead its own manager's: the
// nearest session up the chain that set a value wins. Stored in a table of
// its own; no core table is changed.

export const CREW_SETTING_KEYS = Object.freeze(['stallAfterMs', 'reviewAfterMs', 'keepWarmMs', 'reuseIdleWorkers', 'keepGoing', 'finalCheck']);
const BOOLEANS = new Set(['reuseIdleWorkers', 'keepGoing', 'finalCheck']);

// Settings that also have a value for all sessions, stored under this name.
export const ALL_SESSIONS_KEYS = Object.freeze(['keepGoing', 'finalCheck']);
const ALL = '*';

const DAY_MS = 86_400_000;
const LIMITS = Object.freeze({
  stallAfterMs: { min: 60_000, max: DAY_MS },
  reviewAfterMs: { min: 10_000, max: DAY_MS },
  keepWarmMs: { min: 60_000, max: DAY_MS },
});
// How far up a chain of sub-crews a setting is looked for.
const MAX_DEPTH = 6;

const SCHEMA = `CREATE TABLE IF NOT EXISTS crew_settings (
  manager_session TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (manager_session, key)
)`;

export class CrewSettingError extends Error {}

// A value the panel may store, or an error that says what is allowed.
export function readCrewSetting(key, value) {
  if (!CREW_SETTING_KEYS.includes(key)) throw new CrewSettingError(`unknown setting "${key}"`);
  if (BOOLEANS.has(key)) {
    if (typeof value !== 'boolean') throw new CrewSettingError(`"${key}" must be true or false`);
    return value;
  }
  const { min, max } = LIMITS[key];
  if (value === 0) return 0;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new CrewSettingError(`"${key}" must be 0 (off) or between ${min / 1000} seconds and one day, in milliseconds`);
  }
  return value;
}

const parse = (key, text) => {
  try { return readCrewSetting(key, JSON.parse(text)); } catch { return undefined; }
};

// defaults: the values from opencode.json, as the server runs with them.
export function createCrewSettings({ db, defaults, now = () => Date.now() }) {
  db.exec(SCHEMA);
  const base = Object.freeze({ ...defaults });
  const selectOwn = db.prepare(`SELECT key, value FROM crew_settings WHERE manager_session=?`);
  const selectOne = db.prepare(`SELECT value FROM crew_settings WHERE manager_session=? AND key=?`);
  const upsert = db.prepare(`INSERT INTO crew_settings (manager_session, key, value, updated_at) VALUES (?,?,?,?)
    ON CONFLICT(manager_session, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`);
  const remove = db.prepare(`DELETE FROM crew_settings WHERE manager_session=? AND key=?`);
  const leadOf = db.prepare(`SELECT manager FROM workers WHERE session_id=? AND status='active' LIMIT 1`);
  const anyShort = db.prepare(`SELECT key, value FROM crew_settings WHERE key IN ('stallAfterMs','reviewAfterMs')`);

  function own(manager) {
    const out = {};
    for (const row of selectOwn.all(manager)) {
      const value = parse(row.key, row.value);
      if (value !== undefined) out[row.key] = value;
    }
    return out;
  }

  // The value that applies to this session's crew: its own, else its lead's
  // (for a sub-crew), else opencode.json's.
  function value(manager, key, fallback = base[key]) {
    let session = manager;
    for (let depth = 0; depth < MAX_DEPTH && typeof session === 'string' && session; depth += 1) {
      const row = selectOne.get(session, key);
      const found = row ? parse(key, row.value) : undefined;
      if (found !== undefined) return found;
      session = leadOf.get(session)?.manager;
    }
    return allSessions(key) ?? fallback;
  }
  function allSessions(key) {
    if (!ALL_SESSIONS_KEYS.includes(key)) return undefined;
    const row = selectOne.get(ALL, key);
    return row ? parse(key, row.value) : undefined;
  }

  return {
    // What a session gets when it sets nothing itself.
    get defaults() {
      return Object.fromEntries(Object.entries(base).map(([key, v]) => [key, allSessions(key) ?? v]));
    },
    own,
    value,
    effective(manager) {
      return Object.fromEntries(CREW_SETTING_KEYS.map(key => [key, value(manager, key)]));
    },
    // set: { key: value } to store; reset: keys to go back to the default;
    // all: for every session instead of this one.
    write(session, { set = {}, reset = [], all = false } = {}) {
      const manager = all ? ALL : session;
      const other = all && [...Object.keys(set), ...reset].find(key => !ALL_SESSIONS_KEYS.includes(key));
      if (other) throw new CrewSettingError(`"${other}" is set per session; its default comes from opencode.json`);
      const clean = Object.entries(set).map(([key, v]) => [key, readCrewSetting(key, v)]);
      for (const key of reset) if (!CREW_SETTING_KEYS.includes(key)) throw new CrewSettingError(`unknown setting "${key}"`);
      const at = now();
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const key of reset) remove.run(manager, key);
        for (const [key, v] of clean) upsert.run(manager, key, JSON.stringify(v), at);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
        throw error;
      }
      return own(session);
    },
    // The shortest stall or review time any session set, so the watch runs
    // often enough for it even when opencode.json turns both off.
    shortestWatch() {
      let shortest = Infinity;
      for (const row of anyShort.all()) {
        const v = parse(row.key, row.value);
        if (v) shortest = Math.min(shortest, v);
      }
      return shortest;
    },
  };
}

// Keep waiting managers' prompt caches warm.
//
// A provider's prompt cache lasts about five minutes. A manager that assigns
// work and ends its turn is woken by the first report; when that comes more
// than five minutes later, the whole context is written to the cache again at
// the write price (on the benchmark's models, 25 times the price of reading
// it). OpenCode cannot ask for the provider's one-hour cache, but it can run
// a transient request on a session (session.generate) that reads the cache
// and so keeps it alive, without adding anything to the session's history.
//
// While a session has tracked work out (an assignment open, picked up or with
// changes requested) and sits idle, it gets one such keep-alive request every
// four minutes, for at most keepWarmMs after its turn ended (default one hour,
// 0 turns this off). Each one costs a cache read of the context and a few
// output tokens. OpenCode does not add it to the session's cost, so the
// keep_warm table counts them (sent). Several OpenCode windows on one mailbox
// claim each keep-alive in that table, so a session is warmed once per
// interval.

const SCHEMA = `CREATE TABLE IF NOT EXISTS keep_warm (
  session_id TEXT PRIMARY KEY,
  warmed_at INTEGER NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0
)`;

export const KEEP_WARM_EVERY_MS = 240_000;
export const DEFAULT_KEEP_WARM_MS = 3_600_000;
export const KEEP_WARM_PROMPT = 'This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK';

export function readKeepWarmMs(options) {
  const value = options?.keepWarmMs;
  if (value === undefined) return DEFAULT_KEEP_WARM_MS;
  if (value === 0 || value === false) return 0;
  return Number.isSafeInteger(value) && value >= 60_000 && value <= 86_400_000 ? value : DEFAULT_KEEP_WARM_MS;
}

// keepWarmFor(manager, fallback) gives one manager's own keep-warm time
// (crew-settings.js). With it the keep-warm runs even when the option is off,
// for the managers that turned it on.
export function createKeepWarm({ db, session, getSessionInfo, sessionState, options, keepWarmFor, log = () => {}, now = () => Date.now() }) {
  const keepWarmMs = readKeepWarmMs(options);
  if ((!keepWarmMs && typeof keepWarmFor !== 'function') || typeof session?.generate !== 'function') return null;
  const limitFor = (sessionID) => {
    const value = typeof keepWarmFor === 'function' ? keepWarmFor(sessionID, keepWarmMs) : keepWarmMs;
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
  };
  db.exec(SCHEMA);
  const inflight = new Set();

  const waiting = () => db.prepare(`SELECT DISTINCT manager_session AS id FROM assignments
    WHERE status IN ('open','picked_up','changes_requested')`).all().map(row => row.id);

  // One instance wins each interval: the row moves only when its last
  // keep-alive (or the end of the turn) is an interval old.
  function claim(sessionID, since, at) {
    db.prepare(`INSERT OR IGNORE INTO keep_warm (session_id, warmed_at) VALUES (?, 0)`).run(sessionID);
    const moved = db.prepare(`UPDATE keep_warm SET warmed_at=?, sent=sent+1 WHERE session_id=? AND warmed_at<=? AND ?<=?`)
      .run(at, sessionID, at - KEEP_WARM_EVERY_MS, since, at - KEEP_WARM_EVERY_MS);
    return (moved.changes ?? 0) > 0;
  }

  // Returns the sessions it started a keep-alive for.
  async function tick() {
    const started = [];
    for (const sessionID of waiting()) {
      if (inflight.has(sessionID)) continue;
      const limit = limitFor(sessionID);
      if (!limit) continue;
      const info = await getSessionInfo(sessionID);
      if (sessionState(info) !== 'idle') continue;
      const idleAt = Number(info?.time?.idle);
      if (!Number.isFinite(idleAt) || idleAt <= 0) continue;
      const at = now();
      if (at - idleAt > limit) continue;
      if (!claim(sessionID, idleAt, at)) continue;
      inflight.add(sessionID);
      started.push(sessionID);
      Promise.resolve()
        .then(() => session.generate({ sessionID, prompt: KEEP_WARM_PROMPT }))
        .catch(error => log(`keep-warm of ${sessionID} failed: ${error?.message ?? error}`))
        .finally(() => inflight.delete(sessionID));
    }
    return started;
  }

  return { keepWarmMs, tick };
}

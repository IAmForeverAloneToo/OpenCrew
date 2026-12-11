// Helpers for opencode-session-link that are pure functions of a SQLite handle (unit-testable in isolation).

export function ensureWaitsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS waits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      waiter TEXT NOT NULL,
      target TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_waits_waiter ON waits(waiter);
  `);
}

// Record "waiter is blocked waiting on target" (self-expiring so a crashed process cannot wedge the graph).
export function registerWait(db, waiter, target, ttlMs, now = Date.now()) {
  const r = db.prepare(`INSERT INTO waits (waiter, target, started_at, expires_at) VALUES (?,?,?,?)`).run(waiter, target, now, now + ttlMs);
  return Number(r.lastInsertRowid);
}

export function clearWait(db, id) {
  db.prepare(`DELETE FROM waits WHERE id=?`).run(id);
}

// If blocking `caller` on any of `targets` would close a wait cycle (target -> ... -> caller),
// return the cycle path [caller, ..., caller]; otherwise null.
export function findWaitCycle(db, caller, targets, now = Date.now()) {
  const stmt = db.prepare(`SELECT target FROM waits WHERE waiter=? AND expires_at > ?`);
  for (const start of targets) {
    const seen = new Set();
    const queue = [[start, [caller, start]]];
    while (queue.length) {
      const [node, path] = queue.shift();
      if (node === caller) return path;
      if (seen.has(node)) continue;
      seen.add(node);
      for (const r of stmt.all(node, now)) queue.push([r.target, [...path, r.target]]);
    }
  }
  return null;
}

// Expire ephemeral locks and update stale conversations without erasing history.
export function expireTransientState(db, { now = Date.now(), waitingExpireMs = 86_400_000 } = {}) {
  return {
    waitsExpired: db.prepare(`DELETE FROM waits WHERE expires_at < ?`).run(now).changes ?? 0,
    convsExpired: db.prepare(`UPDATE conversations SET state='timeout', updated_at=? WHERE state='waiting' AND updated_at < ?`).run(now, now - waitingExpireMs).changes ?? 0,
  };
}

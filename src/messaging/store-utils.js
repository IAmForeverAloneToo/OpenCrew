// Helpers for OpenCrew that are pure functions of a SQLite handle (unit-testable in isolation).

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

// Mailbox retention. Delivered or failed mail, finished conversations and
// their turns, and recorded ask answers older than the retention window are
// deleted in bounded batches. Rows the ledgers still point at are kept:
// tracked assignment mail (assignment_outbox), dispatched requests
// (request_items) and the mail of conversations that are still kept.
// Workers, assignments, requests and runs are never pruned here.
export function pruneMailbox(db, { now = Date.now(), retentionMs, batch = 2000 } = {}) {
  const result = { mail: 0, conversations: 0, turns: 0, askReplies: 0 };
  if (!Number.isSafeInteger(retentionMs) || retentionMs <= 0) return result;
  const cutoff = now - retentionMs;
  const has = name => Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name));
  const tx = work => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* keep the original failure */ }
      throw error;
    }
  };

  if (has('conversations') && has('turns')) {
    tx(() => {
      const ids = db.prepare(
        `SELECT id FROM conversations WHERE state IN ('final','timeout') AND updated_at < ? ORDER BY updated_at ASC LIMIT ?`
      ).all(cutoff, batch).map(row => row.id);
      const turns = db.prepare(`DELETE FROM turns WHERE conversation_id=?`);
      const conversation = db.prepare(`DELETE FROM conversations WHERE id=?`);
      for (const id of ids) {
        result.turns += Number(turns.run(id).changes ?? 0);
        result.conversations += Number(conversation.run(id).changes ?? 0);
      }
    });
  }

  if (has('mail')) {
    const keep = [];
    if (has('assignment_outbox')) keep.push(`NOT EXISTS (SELECT 1 FROM assignment_outbox o WHERE o.mail_id = m.id)`);
    if (has('request_items')) keep.push(`NOT EXISTS (SELECT 1 FROM request_items r WHERE r.mail_id = m.id)`);
    // A conversation that is still kept needs its delivery marks to know
    // which turns the other side has already seen.
    if (has('converse_mail') && has('conversations')) {
      keep.push(`NOT EXISTS (SELECT 1 FROM converse_mail cm JOIN conversations c ON c.id = cm.conversation_id WHERE cm.mail_id = m.id)`);
    }
    result.mail = tx(() => Number(db.prepare(
      `DELETE FROM mail WHERE rowid IN (
         SELECT m.rowid FROM mail m
         WHERE m.status IN ('delivered','failed') AND m.created_at < ?
           ${keep.map(clause => `AND ${clause}`).join(' ')}
         ORDER BY m.created_at ASC LIMIT ?)`
    ).run(cutoff, batch).changes ?? 0));
    if (has('converse_mail')) {
      tx(() => db.prepare(
        `DELETE FROM converse_mail WHERE rowid IN (
           SELECT c.rowid FROM converse_mail c LEFT JOIN mail m ON m.id = c.mail_id WHERE m.id IS NULL LIMIT ?)`
      ).run(batch));
    }
  }

  if (has('crew_ask_replies')) {
    result.askReplies = tx(() => Number(db.prepare(
      `DELETE FROM crew_ask_replies WHERE rowid IN (SELECT rowid FROM crew_ask_replies WHERE created_at < ? ORDER BY created_at ASC LIMIT ?)`
    ).run(cutoff, batch).changes ?? 0));
    if (has('crew_ask_timeouts')) {
      tx(() => db.prepare(`DELETE FROM crew_ask_timeouts WHERE created_at < ?`).run(cutoff));
    }
  }
  return result;
}

// Worker model failures.
//
// When a worker's model call fails for good (out of credits, a usage limit,
// an unknown or unavailable model, a provider outage), OpenCode ends its turn
// with an error and the worker stops. It cannot report, and a stall reminder
// would fail the same way, so without this its manager learns nothing for two
// stall windows and then reads that the worker "went idle". An untracked hire
// mission would never be noticed at all.
//
// OpenCode emits session.execution.failed with the error. For an active
// worker this tells its manager once, with the error:
// - an open tracked attempt becomes stalled at once (reason model-error), so
//   the manager can switch the model and retry, hand off or close, with no
//   reminder to the broken worker;
// - with no open tracked work, one WORKER FAILED notice names the error and
//   what to do.
// The worker_failures row is the exactly-once record across plugin instances
// on one mailbox. A later successful turn clears it, so a new failure is
// reported again.

const SCHEMA = `CREATE TABLE IF NOT EXISTS worker_failures (
  session_id TEXT PRIMARY KEY,
  failed_at INTEGER NOT NULL,
  error TEXT NOT NULL,
  notified_at INTEGER,
  mail_id TEXT
)`;

const NOTICE_SENDER = 'opencrew';
const CONTROL = /[\u0000-\u001f\u007f]+/g;

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* keep the original failure */ }
    throw error;
  }
}

function oneLine(value, max) {
  const flat = String(value ?? '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function waitText(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return ` The provider says to retry in about ${minutes} min.`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return ` The provider says to retry in about ${hours} h${rest ? ` ${rest} min` : ''}.`;
}

// One line a manager can act on, from the host's error object.
export function describeModelError(error) {
  if (error === undefined || error === null) return 'its last turn ended with an error.';
  if (typeof error !== 'object') return oneLine(error, 300) || 'its last turn ended with an error.';
  const message = oneLine(error.message ?? error.data?.message ?? error.name ?? 'unknown error', 240).replace(/[.\s]+$/, '');
  const status = Number.isInteger(error.status) ? ` (HTTP ${error.status})` : Number.isInteger(error.data?.statusCode) ? ` (HTTP ${error.data.statusCode})` : '';
  return `${message}${status}.${waitText(Number(error.retryAfterMs))}`;
}

export function createWorkerFailures({ db, insertMail, admitMail, reportStalled, log = () => {}, now = Date.now }) {
  db.exec(SCHEMA);

  function activeWorker(sessionID) {
    return db.prepare(`SELECT * FROM workers WHERE session_id=? AND status='active'`).get(sessionID) ?? null;
  }

  function noticeRow(worker, detail) {
    const id = `sl_${now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    // Open work that was already reported as stalled gets no second stall.
    const open = db.prepare(`SELECT COUNT(*) n FROM assignments WHERE worker_session=? AND manager_session=? AND status IN ('open','picked_up')`)
      .get(worker.session_id, worker.manager)?.n ?? 0;
    const text = [
      '[opencrew] WORKER FAILED',
      `Worker: ${worker.name} (${worker.session_id})`,
      '',
      `Its model call failed, so its turn stopped: ${detail}`,
      open
        ? 'Its open tracked work was already reported as stalled; it will not continue on its own. Retry or hand off that work once its model is switched.'
        : 'It has no open tracked assignment, so this hit its hire mission or a message. It will not continue on its own.',
      `- Switch its model: opencrew_set_model {"worker": "${worker.session_id}", "tier": "<light|standard|strong>"} (or "model"), then give the work again with opencrew_assign.`,
      `- Or retire it: opencrew_fire {"worker": "${worker.session_id}"}.`,
      '',
    ].join('\n');
    return {
      id, created_at: now(), from_session: NOTICE_SENDER, from_agent: 'opencrew', from_title: 'OpenCrew', from_dir: '',
      to_session: worker.manager, to_title: '', text, reply_to: null, kind: 'org_notice',
    };
  }

  // Returns what was done: 'stalled' (tracked work), 'notified', or null.
  async function failed(sessionID, error) {
    if (typeof sessionID !== 'string' || !sessionID) return null;
    const worker = activeWorker(sessionID);
    if (!worker) return null;
    const detail = describeModelError(error);
    // Claim the failure first: only one instance reports it.
    const claimed = transaction(db, () => {
      if (db.prepare(`SELECT 1 FROM worker_failures WHERE session_id=?`).get(sessionID)) return false;
      db.prepare(`INSERT INTO worker_failures (session_id, failed_at, error, notified_at, mail_id) VALUES (?,?,?,NULL,NULL)`)
        .run(sessionID, now(), detail);
      return true;
    });
    if (!claimed) return null;
    let stalled = 0;
    try { stalled = await reportStalled(sessionID, detail); }
    catch (e) { log(`worker failure: stall notice for ${sessionID} failed: ${e?.message ?? e}`); }
    if (stalled > 0) {
      db.prepare(`UPDATE worker_failures SET notified_at=? WHERE session_id=?`).run(now(), sessionID);
      log(`worker failure: ${sessionID} model error reported as a stall (${stalled} attempt(s)): ${detail}`);
      return 'stalled';
    }
    const row = noticeRow(worker, detail);
    transaction(db, () => {
      insertMail(row);
      db.prepare(`UPDATE worker_failures SET notified_at=?, mail_id=? WHERE session_id=?`).run(now(), row.id, sessionID);
    });
    try { await admitMail(row); } catch (e) { log(`worker failure notice ${row.id} admission deferred: ${e?.message ?? e}`); }
    log(`worker failure: told ${worker.manager} that ${sessionID} failed: ${detail}`);
    return 'notified';
  }

  // A turn that finished cleanly ends the failure; a new one is reported again.
  function succeeded(sessionID) {
    if (typeof sessionID !== 'string' || !sessionID) return;
    db.prepare(`DELETE FROM worker_failures WHERE session_id=?`).run(sessionID);
  }

  return { failed, succeeded };
}

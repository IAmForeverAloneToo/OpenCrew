// Accept at turn end (plugin option acceptOnTurnEnd, on by default).
//
// A submitted report used to cost its manager two model steps at least: one
// to call opencrew_assignment with an accept, and one more after the tool
// result to end the turn. Now ending the turn is the accept. A manager that
// wants changes still calls opencrew_assignment with changes_requested; one
// that is happy just ends its turn.
//
// The accept needs proof that the manager's model read the report, so it
// follows the host's own events for the manager session:
//   1. session.inbox.delivered: the report wake entered the conversation;
//   2. session.step.started then session.step.ended: a model step ran with it;
//   3. session.execution.succeeded: the turn ended normally.
// Then every report in that wake that is still submitted and unreviewed is
// accepted. A failed or interrupted turn accepts nothing; the review watch's
// one reminder still covers it, as it covers a host without these events.
//
// report_wakes maps the wake's inbox ID (the synthetic message ID) to the
// mail it carried, because one wake can carry several reports. It is
// additive and short-lived: rows go once their turn ended, or after two days.

export const REPORT_WAKE_TABLES = Object.freeze(['report_wakes']);
export const TURN_EVENTS = Object.freeze(['session.inbox.delivered', 'session.step.started', 'session.step.ended',
  'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted']);
const KEEP_MS = 2 * 24 * 60 * 60_000;

export function readAcceptOnTurnEnd(options) {
  return options?.acceptOnTurnEnd !== false;
}

export function createTurnEndAccept({ db, assignments, log = () => {}, now = Date.now }) {
  db.exec(`CREATE TABLE IF NOT EXISTS report_wakes (
    inbox_id TEXT NOT NULL,
    mail_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (inbox_id, mail_id)
  )`);

  // session -> { waiting, inStep, seen }: inbox IDs delivered but not yet
  // in a step, in the running step, and read by a finished step.
  const turns = new Map();

  // Before a report wake is handed to the host.
  function recordWake(inboxId, sessionId, mailIds) {
    const time = now();
    const insert = db.prepare('INSERT OR IGNORE INTO report_wakes (inbox_id, mail_id, session_id, created_at) VALUES (?,?,?,?)');
    for (const mailId of mailIds) insert.run(inboxId, mailId, sessionId, time);
    db.prepare('DELETE FROM report_wakes WHERE created_at < ?').run(time - KEEP_MS);
  }

  function mailOf(sessionId, inboxIds) {
    const rows = db.prepare('SELECT mail_id FROM report_wakes WHERE inbox_id=? AND session_id=?');
    return inboxIds.flatMap(id => rows.all(id, sessionId).map(row => row.mail_id));
  }

  function onEvent(event) {
    const data = event?.data ?? event?.properties ?? {};
    const sessionId = data.sessionID;
    if (typeof sessionId !== 'string' || !sessionId) return [];
    const type = event.type;
    if (type === 'session.inbox.delivered') {
      if (typeof data.inboxID !== 'string' || !mailOf(sessionId, [data.inboxID]).length) return [];
      if (!turns.has(sessionId)) turns.set(sessionId, { waiting: new Set(), inStep: new Set(), seen: new Set() });
      turns.get(sessionId).waiting.add(data.inboxID);
      return [];
    }
    const turn = turns.get(sessionId);
    if (!turn) return [];
    if (type === 'session.step.started') {
      for (const id of turn.waiting) turn.inStep.add(id);
      turn.waiting.clear();
    } else if (type === 'session.step.ended') {
      for (const id of turn.inStep) turn.seen.add(id);
      turn.inStep.clear();
    } else if (type === 'session.execution.succeeded') {
      turns.delete(sessionId);
      const read = [...turn.seen];
      if (!read.length) return [];
      const accepted = assignments.acceptAtTurnEnd(sessionId, assignments.attemptsOfMail(mailOf(sessionId, read)));
      const forget = db.prepare('DELETE FROM report_wakes WHERE inbox_id=? AND session_id=?');
      for (const id of read) forget.run(id, sessionId);
      if (accepted.length) log(`accepted ${accepted.length} report(s) at the end of ${sessionId}'s turn`);
      // Delivered but never read by a step: keep watching in the next turn.
      if (turn.waiting.size || turn.inStep.size) {
        turns.set(sessionId, { waiting: new Set([...turn.waiting, ...turn.inStep]), inStep: new Set(), seen: new Set() });
      }
      return accepted;
    } else if (type === 'session.execution.failed' || type === 'session.execution.interrupted') {
      turns.delete(sessionId);
    }
    return [];
  }

  return Object.freeze({ recordWake, onEvent });
}

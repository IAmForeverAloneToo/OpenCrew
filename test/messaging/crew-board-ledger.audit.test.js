import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import test from 'node:test';
import { createAssignmentTools } from '../../src/messaging/assignments.js';
import { makePanelHandlers } from '../../src/messaging/crew-panel.js';
import { TMP_ROOT } from '../helpers.js';

test('the work board does not launder referenced attempt or outbox metadata across ledger identities', async t => {
  const root = mkdtempSync(join(TMP_ROOT, 'crew-board-proof-'));
  const db = new DatabaseSync(join(root, 'board.db'));
  t.after(() => { db.close(); rmSync(root, { recursive: true, maxRetries: 10 }); });
  const self = 'ses_boardManager';
  const other = 'ses_otherManager';
  const ownWorker = 'ses_ownedWorker';
  const foreignWorker = 'ses_foreignWorker';
  const projectID = 'synthetic-board-project';
  const location = { directory: root, project: { id: projectID } };
  const info = async id => ({ id, projectID, location: { directory: root }, time: {} });
  db.exec(`CREATE TABLE workers (session_id TEXT PRIMARY KEY, name TEXT, manager TEXT, status TEXT, hired_at INTEGER, fired_at INTEGER);
    CREATE TABLE mail (id TEXT PRIMARY KEY, status TEXT, last_error TEXT, delivered_at INTEGER);`);
  for (const [manager, worker] of [[self, ownWorker], [other, foreignWorker]]) {
    db.prepare("INSERT INTO workers VALUES (?,?,?,'active',1,NULL)").run(worker, worker, manager);
  }
  const assignments = createAssignmentTools({
    db, getSessionInfo: info,
    insertMail: row => db.prepare("INSERT INTO mail (id,status) VALUES (?,'pending')").run(row.id),
    admitMail: async row => {
      db.prepare("UPDATE mail SET status='delivered',delivered_at=1 WHERE id=?").run(row.id);
      return { ok: true, status: 'admitted' };
    },
  });
  const assign = assignments.tools.find(x => x.name === 'opencrew_assign');
  await assign.execute({ worker: ownWorker, text: 'own synthetic task' }, { sessionID: self, id: 'call_own' });
  await assign.execute({ worker: foreignWorker, text: 'other synthetic task' }, { sessionID: other, id: 'call_other' });
  const find = db.prepare('SELECT id,current_attempt_id FROM assignments WHERE manager_session=?');
  const mine = find.get(self), theirs = find.get(other);
  const setAttempt = db.prepare('UPDATE assignments SET current_attempt_id=? WHERE id=?');
  const panel = makePanelHandlers({ context: { location }, db, getSessionInfo: info });
  const page = () => panel.crewWorkPage({ manager: self, view: 'active' });

  const good = await page();
  assert.equal(good.status, 'ok');
  assert.deepEqual(good.rows.map(r => [r.assignmentID, r.attemptID, r.admissionState]), [[mine.id, mine.current_attempt_id, 'admitted']]);
  // Text IDs do not encode insertion order; same-millisecond evidence should
  // use the later row when two exact, otherwise valid outboxes are present.
  db.prepare("UPDATE assignment_outbox SET id='out_zolder', created_at=1 WHERE assignment_id=?").run(mine.id);
  db.exec(`INSERT INTO assignment_outbox
      (id,assignment_id,attempt_id,kind,mail_id,recipient_session,status,created_at,updated_at)
    SELECT 'out_anewer',assignment_id,attempt_id,kind,'sl_synthetic_newer',recipient_session,'failed',created_at,updated_at
    FROM assignment_outbox WHERE id='out_zolder'`);
  assert.equal((await page()).rows[0].admissionState, 'failed');
  setAttempt.run(theirs.current_attempt_id, mine.id); // Deliberate corruption of the synthetic fixture only.
  const wrong = await page();
  assert.equal(wrong.status, 'ok');
  assert(!JSON.stringify(wrong).includes(theirs.current_attempt_id));
  assert(!JSON.stringify(wrong).includes(theirs.id));
  if (wrong.rows.length) {
    assert.equal(wrong.rows[0].attemptID, null);
    assert.equal(wrong.rows[0].admissionState, null);
    assert.equal(wrong.rows[0].workState, null);
  }

  setAttempt.run(mine.current_attempt_id, mine.id);
  db.prepare('UPDATE assignment_outbox SET recipient_session=? WHERE assignment_id=?').run(foreignWorker, mine.id);
  const wrongRecipient = await page();
  assert.equal(wrongRecipient.status, 'ok');
  assert.equal(wrongRecipient.rows[0].attemptID, mine.current_attempt_id);
  assert.equal(wrongRecipient.rows[0].admissionState, null);
  assert(!JSON.stringify(wrongRecipient).includes(foreignWorker));
});

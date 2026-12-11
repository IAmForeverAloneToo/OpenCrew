import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createAssignmentTools } from '../../src/messaging/assignments.js';
import { fireOwnedWorker } from '../../src/messaging/manager-controls.js';

const manager = 'ses_synthetic_manager';
const other = 'ses_synthetic_other';
const worker = 'ses_synthetic_worker';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE mail(id TEXT PRIMARY KEY,status TEXT,last_error TEXT,delivered_at INTEGER);
    CREATE TABLE workers(session_id TEXT PRIMARY KEY,name TEXT,manager TEXT,status TEXT,hired_at INTEGER,fired_at INTEGER);
  `);
  db.prepare('INSERT INTO workers VALUES (?,?,?,?,1,NULL)').run(worker, 'synthetic', manager, 'active');
  let deliveryCount = 0;
  const { tools } = createAssignmentTools({
    db,
    getSessionInfo: async id => ({ id, projectID: 'synthetic' }),
    insertMail: row => db.prepare("INSERT INTO mail VALUES (?,'pending',NULL,NULL)").run(row.id),
    admitMail: async row => {
      deliveryCount++;
      db.prepare("UPDATE mail SET status='delivered',delivered_at=1 WHERE id=?").run(row.id);
    },
  });
  let seq = 0;
  const invoke = (name, input, sessionID = manager) => tools.find(t => t.name === `session_link_${name}`).execute(input, {
    sessionID, messageID: 'msg_synthetic', id: `call_${++seq}`,
  });
  const latest = () => db.prepare('SELECT * FROM assignments ORDER BY rowid DESC LIMIT 1').get();
  return { db, invoke, latest, deliveries: () => deliveryCount };
}

test('assignment bodies are recoverable long after reports are recorded, but only for a participant without a wake', async t => {
  const f = fixture(t);
  const task = 'SYNTHETIC_STORED_TASK';
  const note = 'SYNTHETIC_BLOCKED_REASON\nSecond line with 🙂';
  await f.invoke('assign', { worker, text: task });
  const { id, current_attempt_id: attempt } = f.latest();
  await f.invoke('report', { attempt_id: attempt, state: 'blocked', text: note }, worker);
  f.db.exec('DELETE FROM mail'); // Synthetic inbox receipt is unavailable, not the report record.
  const n = f.deliveries();
  for (const actor of [manager, worker]) {
    const list = await f.invoke('assignments', {}, actor);
    assert(list.content.includes(id));
    assert(!list.content.includes(task) && !list.content.includes(note));
    const detail = await f.invoke('assignment', { assignment_id: id, include: 'reports', attempt_id: attempt }, actor);
    assert(detail.content.includes(note));
  }
  assert(!(await f.invoke('assignments', {}, other)).content.includes(id));
  await assert.rejects(async () => f.invoke('assignment', { assignment_id: id, include: 'reports' }, other), /not.*visible|not found/i);
  assert.equal(f.deliveries(), n);
});

test('the manager can close retired worker work; late reports neither rewrite history nor send mail', async t => {
  const f = fixture(t);
  await f.invoke('assign', { worker, text: 'Synthetic task' });
  const { id, current_attempt_id: attempt } = f.latest();
  await f.invoke('report', { attempt_id: attempt, state: 'picked_up' }, worker);
  fireOwnedWorker({ db: f.db, manager, input: { worker } });
  const close = { assignment_id: id, action: 'close', attempt_id: attempt, text: 'Synthetic reason for closure' };
  await assert.rejects(async () => f.invoke('assignment', close, worker), /manager/i);
  assert.equal(f.latest().status, 'picked_up');
  await f.invoke('assignment', close);
  await f.invoke('assignment', close);
  const n = f.deliveries();
  await f.invoke('report', { attempt_id: attempt, state: 'submitted', text: 'Synthetic late report' }, worker);
  assert.equal(f.latest().status, 'closed');
  assert.equal(f.deliveries(), n);
  assert.deepEqual(f.db.prepare('SELECT state,applied FROM assignment_reports ORDER BY rowid').all().map(r => [r.state, r.applied]), [['picked_up', 1], ['submitted', 0]]);
  const detail = await f.invoke('assignment', { assignment_id: id, include: 'reports' });
  assert(detail.content.includes('Synthetic late report'));
  assert.equal(f.db.prepare('SELECT count(*) n FROM assignment_closures').get().n, 1);
});

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { TMP_ROOT } from '../helpers.js';

test('initial mission is durable across an ambiguous native receipt and retries with the same ID', async t => {
  const directory = mkdtempSync(join(TMP_ROOT, 'crew-hire-audit-'));
  let db, dispose;
  t.after(async () => { db?.close(); await dispose?.(); rmSync(directory, { recursive: true, maxRetries: 10 }); });
  const previous = process.env.OPENCREW_DATA_DIR;
  process.env.OPENCREW_DATA_DIR = directory;
  let setup;
  try { ({ setup } = await import('../../src/messaging/server.js?hire_audit')); }
  finally {
    if (previous === undefined) delete process.env.OPENCREW_DATA_DIR;
    else process.env.OPENCREW_DATA_DIR = previous;
  }
  const tools = new Map(), admissions = new Map(), calls = [];
  const manager = 'ses_testManager', other = 'ses_testOther';
  const locate = { directory };
  const agent = 'general';
  const info = id => ({ id, projectID: 'test', location: locate, agent, time: {} });
  const sessions = new Map([[manager, info(manager)], [other, info(other)]]);
  let next = 0;
  dispose = await setup({
    location: locate,
    model: { async list() { return { location: locate, data: [] }; } },
    agent: { async get({ agentID }) { return { location: locate, data: { id: agentID, permissions: [{ action: '*', resource: '*', effect: 'allow' }] } }; } },
    session: {
      hook() {},
      async get({ sessionID }) { return sessions.get(sessionID); },
      async create(input) {
        const id = `ses_worker${++next}`;
        const worker = { ...info(id), ...input, id };
        sessions.set(id, worker);
        return worker;
      },
      async synthetic(input) {
        calls.push(input.id);
        admissions.set(input.id, input);
        if (calls.length === 1) throw new Error('synthetic receipt lost after admission');
        return { id: input.id };
      },
    },
    tool: { transform(edit) { edit({ add: def => tools.set(def.name, def) }); } },
  });
  db = new DatabaseSync(join(directory, 'mailbox.db'));
  let seq = 0;
  const invoke = (input, sessionID = manager) => tools.get('opencrew_hire').execute(input, {
    agent, sessionID, id: `call_${++seq}`, messageID: 'msg_fixture',
  });
  const mission = { name: 'fixture', mission: 'Synthetic assigned instruction' };
  assert.match((await invoke({ ...mission, parent: other })).content, /explicit configured delegation/i);
  assert.equal(next, 0);
  const first = await invoke(mission);
  assert.match(first.content, /Pending automatic delivery/i);
  const row = db.prepare("SELECT * FROM mail WHERE kind='hire_mission'").get();
  assert.equal(row.to_session, 'ses_worker1');
  assert.equal(row.attempts, 1);
  assert.equal(row.status, 'pending');
  assert.match((await invoke(mission)).content, /No new worker or mission/i);
  assert.equal(next, 1);
  db.prepare('UPDATE mail SET next_retry_at=0 WHERE id=?').run(row.id);
  const deadline = performance.now() + 6000;
  const status = () => db.prepare('SELECT status FROM mail WHERE id=?').get(row.id).status;
  while (status() !== 'delivered' && performance.now() < deadline) await delay(30);
  assert.equal(status(), 'delivered');
  assert.equal(calls.length, 2);
  assert.equal(calls[0], calls[1]);
  assert.equal(admissions.size, 1);
  assert.equal(admissions.get(calls[0]).delivery, 'queue');

  const independent = await invoke(mission, other);
  assert.match(independent.content, /Hired standalone worker/i);
  assert.equal(db.prepare("SELECT count(*) n FROM workers WHERE name='fixture'").get().n, 2);
});

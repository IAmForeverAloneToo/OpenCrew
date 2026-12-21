import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { TMP_ROOT } from '../helpers.js';

const manager = 'ses_fixtureManager', worker = 'ses_fixtureWorker', outsider = 'ses_fixtureOutsider';
let n = 0;

async function fixture(t) {
  const root = mkdtempSync(join(TMP_ROOT, 'crew-correlated-'));
  const prior = process.env.OPENCREW_DATA_DIR;
  process.env.OPENCREW_DATA_DIR = root;
  const { setup } = await import(`../../src/messaging/server.js?correlated=${++n}`);
  if (prior === undefined) delete process.env.OPENCREW_DATA_DIR;
  else process.env.OPENCREW_DATA_DIR = prior;
  const events = [], tools = new Map(), sessions = new Set([manager, worker, outsider]);
  let onDelivery, transcriptReads = 0;
  const session = {
    hook() {},
    async get({ sessionID }) { return sessions.has(sessionID) ? { id: sessionID, title: sessionID, projectID: 'synthetic', location: { directory: root }, time: {} } : null; },
    async context() { transcriptReads++; return [{ type: 'assistant', text: 'THIS IS UNRELATED' }]; },
    async synthetic(body) { events.push(body); await onDelivery?.(body); return { id: body.id }; },
  };
  const dispose = await setup({ session, location: { directory: root }, tool: { transform(edit) { edit({ add(def) { tools.set(def.name, def); } }); } } });
  const db = new DatabaseSync(join(root, 'mailbox.db'));
  t.after(async () => { db.close(); await dispose(); rmSync(root, { recursive: true, maxRetries: 10 }); });
  const call = (name, input, sessionID) => tools.get(`opencrew_${name}`).execute(input, { sessionID, agent: 'general', id: 'call_fixture', messageID: 'msg_fixture' });
  return { events, call, db, listen: fn => { onDelivery = fn; }, reads: () => transcriptReads };
}

test('ask accepts only the recipient’s exact reply and can read it later with no second wake', async t => {
  const h = await fixture(t);
  let receipt;
  h.listen(async event => {
    if (event.metadata.kind !== 'ask') return;
    receipt = event.metadata.mailId;
    await h.call('send', { to: manager, reply_to: receipt, text: 'wrong actor assertion' }, outsider);
    await h.call('send', { to: manager, reply_to: receipt, text: 'from the actual recipient' }, worker);
  });
  const result = await h.call('ask', { to: worker, text: 'short synthetic question', timeout_sec: 10 }, manager);
  assert.match(result.content, /from the actual recipient/);
  assert(!result.content.includes('wrong actor'));
  const sent = h.events.length;
  assert.match((await h.call('ask', { request_id: receipt }, manager)).content, /actual recipient/);
  assert.match((await h.call('ask', { request_id: receipt }, outsider)).content, /No ask receipt/);
  assert.match((await h.call('send', { to: manager, reply_to: receipt, text: 'trying to replace an answer' }, worker)).content, /not overwritten/);
  assert.equal(h.events.length, sent);
  assert.equal(h.reads(), 0);
});

test('converse sees clarification already committed during admission, not unrelated text', async t => {
  const h = await fixture(t);
  let cid;
  h.listen(async event => {
    cid = event.text.match(/Conversation (cnv_\w+)/)?.[1];
    assert(cid);
    await h.call('reply', { conversation_id: cid, text: 'Which fixture?' }, worker);
  });
  const reply = await h.call('converse', { to: worker, text: 'Use a fixture', timeout_sec: 10 }, manager);
  assert.match(reply.content, /Clarification question.*\[conversation cnv_/);
  assert.match(reply.content, /Which fixture/);
  assert.equal(h.reads(), 0);
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM turns WHERE conversation_id=?').get(cid).n, 2);
});

test('reply without an ID refuses ambiguous waiting conversations', async t => {
  const h = await fixture(t);
  for (const id of ['cnv_a', 'cnv_b']) h.db.prepare("INSERT INTO conversations(id,created_at,from_session,to_session,state,updated_at) VALUES (?,?,?,?, 'waiting',?)").run(id, 1, manager, worker, 1);
  assert.match((await h.call('final', { text: 'unbound result' }, worker)).content, /More than one conversation/);
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM turns').get().n, 0);
  await h.call('final', { conversation_id: 'cnv_b', text: 'bound result' }, worker);
  assert.match((await h.call('converse', { to: worker, conversation_id: 'cnv_b' }, manager)).content, /bound result/);
  assert.equal(h.events.length, 0);
});

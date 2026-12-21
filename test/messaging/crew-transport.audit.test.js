import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { TMP_ROOT } from '../helpers.js';

const manager = 'ses_testManager';
const peer = 'ses_testPeer';
const archived = 'ses_testArchived';
let seq = 0;

async function fixture(t) {
  const directory = mkdtempSync(join(TMP_ROOT, 'crew-transport-audit-'));
  const previous = process.env.OPENCREW_DATA_DIR;
  const map = new Map();
  const admitted = [];
  const info = id => ({ id, title: id, location: { directory }, projectID: 'test', time: id === archived ? { archived: 1 } : {} });
  let dispose, db;
  t.after(async () => { db?.close(); await dispose?.(); rmSync(directory, { recursive: true, maxRetries: 10 }); });
  let setup;
  try {
    process.env.OPENCREW_DATA_DIR = directory;
    ({ setup } = await import(`../../src/messaging/server.js?transport_audit=${++seq}`));
  } finally {
    if (previous === undefined) delete process.env.OPENCREW_DATA_DIR;
    else process.env.OPENCREW_DATA_DIR = previous;
  }
  dispose = await setup({
    location: { directory },
    session: {
      hook() {},
      async get({ sessionID }) { return info(sessionID); },
      async synthetic(msg) { admitted.push(msg); return { id: msg.id }; },
    },
    tool: { transform(edit) { edit({ add: d => map.set(d.name, d) }); } },
  });
  db = new DatabaseSync(join(directory, 'mailbox.db'));
  let call = 0;
  const invoke = (name, input, sessionID = manager) => map.get(`opencrew_${name}`).execute(input, {
    sessionID, agent: 'test', messageID: 'msg_test', id: `call_${++call}`,
  });
  return { invoke, db, admitted };
}

test('archived peers are not woken by message, ask, live conversation, broadcast or dispatch', async t => {
  const h = await fixture(t);
  await h.invoke('send', { to: peer, text: 'positive control' });
  assert.equal(h.admitted.length, 1);
  for (const name of ['send', 'ask', 'converse', 'broadcast', 'dispatch']) {
    const to = ['broadcast', 'dispatch'].includes(name) ? [archived] : archived;
    const result = await h.invoke(name, { to, text: 'read only test note' });
    assert.match(result.content, /archived|unavailable/i, name);
  }
  assert.equal(h.admitted.length, 1);
  assert.equal(h.db.prepare('SELECT count(*) n FROM mail WHERE to_session=?').get(archived).n, 0);
});

test('oversize messages are refused by the sender tool before any partial text reaches a peer', async t => {
  const h = await fixture(t);
  const result = await h.invoke('send', { to: peer, text: 'Z'.repeat(100_001) });
  assert.match(result.content, /too large|too long|at most|exceed/i);
  assert.equal(h.admitted.length, 0);
  assert.equal(h.db.prepare('SELECT count(*) n FROM mail').get().n, 0);
});

test('a closed conversation refuses new text rather than returning the old answer as if it were a new response', async t => {
  const h = await fixture(t);
  const id = 'cnv_testFinal';
  h.db.prepare("INSERT INTO conversations(id,created_at,from_session,to_session,state,updated_at) VALUES (?,?,?,?, 'final',?)").run(id, 1, manager, peer, 1);
  h.db.prepare('INSERT INTO turns(conversation_id,seq,sender_session,text,created_at) VALUES (?,1,?,?,1)').run(id, peer, 'Previously recorded answer');
  const result = await h.invoke('converse', { to: peer, conversation_id: id, text: 'new request' });
  assert.match(result.content, /closed|final|finished/i);
  assert.match(result.content, /not sent|start a new conversation/i);
  assert.match((await h.invoke('converse', { to: peer, conversation_id: id })).content, /Previously recorded answer/);
  assert.equal(h.admitted.length, 0);
  assert.equal(h.db.prepare('SELECT count(*) n FROM turns').get().n, 1);
});

test('broadcast rejects excessive fan-out before writing wait edges, conversations or mail', async t => {
  const h = await fixture(t);
  const to = Array.from({ length: 21 }, (_, i) => `ses_recipient${i}`);
  assert.match((await h.invoke('broadcast', { to, text: 'synthetic' })).content, /at most 20/i);
  for (const table of ['waits', 'conversations', 'mail']) assert.equal(h.db.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0);
  assert.equal(h.admitted.length, 0);
});

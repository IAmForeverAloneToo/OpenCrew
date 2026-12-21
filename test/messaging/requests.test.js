// Synthetic contract tests for async request dispatch, multipart answers and
// bounded collection. No live session, mailbox, plugin or evidence is used.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createRequestTools, REQUEST_LIMITS } from '../../src/messaging/requests.js';
import { TMP_ROOT } from '../helpers.js';

const MAIL_SCHEMA = `
  CREATE TABLE mail (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    from_session TEXT NOT NULL,
    from_agent TEXT,
    from_title TEXT,
    from_dir TEXT,
    to_session TEXT NOT NULL,
    to_title TEXT,
    text TEXT NOT NULL,
    reply_to TEXT,
    kind TEXT NOT NULL DEFAULT 'send',
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    lease_until INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    delivered_at INTEGER
  );
`;

function tempRoot(label) {
  const base = TMP_ROOT;
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `sl-requests-${label}-`));
}

function info(id, overrides = {}) {
  return {
    id,
    title: overrides.title ?? `title ${id}`,
    agent: overrides.agent ?? 'general',
    location: { directory: overrides.directory ?? 'C:/synthetic/crew' },
    time: overrides.time ?? { created: 1, updated: 2 },
    ...overrides,
  };
}

function makeCase(t, { sessions = [], admit, insert, withMail = true, label = 'case' } = {}) {
  const root = tempRoot(label);
  const db = new DatabaseSync(join(root, 'mailbox.db'));
  if (withMail) db.exec(MAIL_SCHEMA);
  const calls = { insert: [], admit: [], events: [] };
  const infos = new Map(sessions.map(session => [session.id, session]));

  const insertMail = row => {
    calls.insert.push(row);
    calls.events.push(['insert', row.id]);
    db.prepare(
      `INSERT INTO mail (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title, text, reply_to, kind, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
    ).run(row.id, row.created_at, row.from_session, row.from_agent ?? null, row.from_title ?? null,
      row.from_dir ?? null, row.to_session, row.to_title ?? null, row.text, row.reply_to ?? null, row.kind);
    if (insert) insert(row, db, calls);
  };
  const admitMail = async row => {
    calls.admit.push(row);
    calls.events.push(['admit', row.id]);
    if (admit) return admit(row, db, calls);
    db.prepare(`UPDATE mail SET status='delivered', delivered_at=? WHERE id=?`).run(Date.now(), row.id);
    return { ok: true, status: 'admitted' };
  };

  const { tools, sweepNotices } = createRequestTools({
    db,
    getSessionInfo: async sessionID => infos.get(sessionID) ? structuredClone(infos.get(sessionID)) : null,
    insertMail,
    admitMail,
  });

  let seq = 0;
  const run = async (name, input, options = {}) => {
    const definition = tools.find(tool => tool.name === name);
    assert.ok(definition, `${name} must be registered`);
    seq += 1;
    const call = options.call ?? {
      sessionID: options.sessionID ?? 'ses_manager',
      agent: options.agent ?? 'general',
      messageID: options.messageID ?? `msg_${seq}`,
      id: options.id ?? `call_${seq}`,
    };
    return definition.execute(input, call);
  };

  const c = {
    root, db, calls, tools, run, infos, sweepNotices,
    count: table => Number(db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n),
    items: () => db.prepare(`SELECT * FROM request_items ORDER BY position ASC`).all(),
    parts: () => db.prepare(`SELECT * FROM request_parts ORDER BY request_id, part ASC`).all(),
    dispatchRows: () => db.prepare(`SELECT * FROM request_dispatches ORDER BY created_at ASC`).all(),
    markMail: (mailID, status, lastError = null) => db.prepare(
      `UPDATE mail SET status=?, last_error=?, delivered_at=? WHERE id=?`,
    ).run(status, lastError, status === 'delivered' ? Date.now() : null, mailID),
    snapshot: () => ({
      dispatches: c.count('request_dispatches'),
      items: c.count('request_items'),
      parts: c.count('request_parts'),
      mail: withMail ? c.count('mail') : 0,
      inserts: calls.insert.length,
      admits: calls.admit.length,
    }),
  };
  t.after(async () => {
    try { db.close(); } catch {}
    for (let attempt = 0; attempt < 5; attempt++) {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 10 }); break; }
      catch (error) {
        if (attempt === 4) throw error;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
  });
  return c;
}

function standardSessions() {
  return [info('ses_manager'), info('ses_worker_a'), info('ses_worker_b'), info('ses_other')];
}

async function dispatch(c, to = ['ses_worker_a'], text = 'synthetic request', extra = {}) {
  return c.run('opencrew_dispatch', { to, text, ...extra });
}

function cursorOf(content) {
  return String(content).match(/Next cursor:\s*(\S+)/i)?.[1];
}

test('dispatch creates one distinct request and outbox row per exact recipient, committing inserts before admissions', async t => {
  const c = makeCase(t, { sessions: standardSessions(), label: 'dispatch-basic' });
  const result = await dispatch(c, ['ses_worker_a', 'ses_worker_b']);
  assert.match(String(result.content), /Dispatch dsp_/);
  assert.match(String(result.content), /2 recipient\(s\)/);
  assert.match(String(result.content), /opencrew_collect/);

  const items = c.items();
  assert.equal(items.length, 2);
  assert.notEqual(items[0].request_id, items[1].request_id);
  assert.deepEqual(items.map(item => item.to_session), ['ses_worker_a', 'ses_worker_b']);
  assert.deepEqual(items.map(item => item.position), [0, 1]);
  assert.equal(new Set(items.map(item => item.mail_id)).size, 2);
  assert.deepEqual(items.map(item => item.admission_state), ['admitted', 'admitted']);

  const mail = c.db.prepare(`SELECT * FROM mail ORDER BY to_session`).all();
  assert.equal(mail.length, 2);
  assert.deepEqual(mail.map(row => row.kind), ['send', 'send']);
  assert.deepEqual(mail.map(row => row.from_session), ['ses_manager', 'ses_manager']);
  for (const item of items) {
    const row = mail.find(entry => entry.id === item.mail_id);
    assert.ok(row, 'each request links its legacy mail row');
    assert.match(row.text, new RegExp(item.request_id));
    assert.match(row.text, /opencrew_answer/);
    assert.match(row.text, /"part": 1/);
  }
  assert.deepEqual(c.calls.events.map(event => event[0]), ['insert', 'insert', 'admit', 'admit']);
});

test('dispatch dedupes repeated recipients and rejects self, missing and archived recipients atomically', async t => {
  const sessions = standardSessions();
  sessions.push(info('ses_archived', { time: { created: 1, updated: 2, archived: 3 } }));
  const c = makeCase(t, { sessions, label: 'dispatch-recipients' });

  const deduped = await dispatch(c, ['ses_worker_a', 'ses_worker_a', 'ses_worker_b']);
  assert.equal(c.items().length, 2);
  assert.match(String(deduped.content), /2 recipient\(s\)/);

  const before = c.snapshot();
  for (const [to, pattern] of [
    [['ses_manager'], /yourself/i],
    [['ses_missing'], /not found or unavailable/i],
    [['ses_worker_a', 'ses_archived'], /not found or unavailable/i],
  ]) {
    const result = await dispatch(c, to);
    assert.match(String(result.content), pattern, `recipients ${to.join(',')}`);
  }
  assert.deepEqual(c.snapshot(), before);
});

test('dispatch rejects malformed input before any effect', async t => {
  const c = makeCase(t, { sessions: standardSessions(), label: 'dispatch-input' });
  const before = c.snapshot();
  const cases = [
    [{ to: [], text: 'x' }, /non-empty array/i],
    [{ to: 'ses_worker_a', text: 'x' }, /non-empty array/i],
    [{ to: ['ses_worker_a'], text: ' ' }, /non-empty string/i],
    [{ to: ['ses_worker_a'], text: 'x'.repeat(REQUEST_LIMITS.dispatchChars + 1) }, /at most/i],
    [{ to: Array.from({ length: REQUEST_LIMITS.recipients + 1 }, (_, i) => `ses_${i}`), text: 'x' }, /limited to/i],
    [{ to: ['ses_worker_a'], text: 'x', idempotency_key: 'k'.repeat(REQUEST_LIMITS.idempotencyKeyChars + 1) }, /at most/i],
    [{ to: ['ses_worker_a'], text: 'x', manager: 'ses_worker_a' }, /unsupported input field/i],
  ];
  for (const [input, pattern] of cases) {
    const result = await c.run('opencrew_dispatch', input);
    assert.match(String(result.content), pattern, JSON.stringify(input).slice(0, 80));
  }
  const identity = await c.run('opencrew_dispatch', { to: ['ses_worker_a'], text: 'x' }, { call: { agent: 'general' } });
  assert.match(String(identity.content), /no authenticated session identity/i);
  assert.deepEqual(c.snapshot(), before);
});

test('a failed outbox insert rolls back the dispatch, items and earlier mail rows', async t => {
  let inserts = 0;
  const c = makeCase(t, {
    sessions: standardSessions(),
    label: 'dispatch-rollback',
    insert: () => { inserts += 1; if (inserts === 2) throw new Error('SYNTHETIC insert failure'); },
  });
  const result = await dispatch(c, ['ses_worker_a', 'ses_worker_b']);
  assert.match(String(result.content), /SYNTHETIC insert failure/);
  assert.equal(c.count('request_dispatches'), 0);
  assert.equal(c.count('request_items'), 0);
  assert.equal(c.count('mail'), 0);
  assert.equal(c.calls.admit.length, 0);
});

test('an idempotency-key retry returns the prior dispatch and conflicting payload is rejected', async t => {
  const c = makeCase(t, { sessions: standardSessions(), label: 'dispatch-idem' });
  const first = await dispatch(c, ['ses_worker_a'], 'first body', { idempotency_key: 'key-1' });
  const before = c.snapshot();
  const second = await dispatch(c, ['ses_worker_a'], 'first body', { idempotency_key: 'key-1' });
  assert.match(String(second.content), /duplicate/i);
  assert.match(String(second.content), new RegExp(String(first.content).match(/dsp_[a-z0-9]+/)[0]));
  assert.deepEqual(c.snapshot(), before);

  const conflict = await dispatch(c, ['ses_worker_a'], 'different body', { idempotency_key: 'key-1' });
  assert.match(String(conflict.content), /different|conflict/i);
  assert.deepEqual(c.snapshot(), before);

  await c.run('opencrew_dispatch', { to: ['ses_worker_b'], text: 'first body', idempotency_key: 'key-1' }, { sessionID: 'ses_other' });
  assert.equal(c.count('request_dispatches'), 2, 'idempotency keys are scoped to the sending session');
});

test('same-call dedup is scoped by session, messageID and id, never a bare id', async t => {
  const c = makeCase(t, { sessions: standardSessions(), label: 'dispatch-callkey' });
  const fixed = { sessionID: 'ses_manager', agent: 'general', messageID: 'msg-fixed', id: 'call-fixed' };
  await c.run('opencrew_dispatch', { to: ['ses_worker_a'], text: 'body' }, { call: { ...fixed } });
  const duplicate = await c.run('opencrew_dispatch', { to: ['ses_worker_a'], text: 'body' }, { call: { ...fixed } });
  assert.match(String(duplicate.content), /duplicate/i);
  assert.equal(c.count('request_dispatches'), 1);

  await c.run('opencrew_dispatch', { to: ['ses_worker_a'], text: 'body' }, { call: { ...fixed, messageID: 'msg-other' } });
  assert.equal(c.count('request_dispatches'), 2, 'same id with another messageID is not the same call');
  await c.run('opencrew_dispatch', { to: ['ses_worker_a'], text: 'body' }, { call: { ...fixed, id: 'call-other' } });
  assert.equal(c.count('request_dispatches'), 3, 'same messageID with another id is not the same call');

  await c.run('opencrew_dispatch', { to: ['ses_worker_a'], text: 'body' }, { call: { sessionID: 'ses_manager', agent: 'general' } });
  await c.run('opencrew_dispatch', { to: ['ses_worker_a'], text: 'body' }, { call: { sessionID: 'ses_manager', agent: 'general' } });
  assert.equal(c.count('request_dispatches'), 5, 'no correlation fields means no same-call dedup');
});

test('pending admission stays pending and refreshes from legacy mail updates, including recovery after failure', async t => {
  const c = makeCase(t, {
    sessions: standardSessions(),
    label: 'admission-pending',
    admit: () => ({ ok: true, status: 'pending', error: 'scheduled transport retry' }),
  });
  const result = await dispatch(c, ['ses_worker_a']);
  assert.match(String(result.content), /admission pending/i);
  let item = c.items()[0];
  assert.equal(item.admission_state, 'pending');
  assert.equal(item.admission_error, 'scheduled transport retry');
  assert.equal(item.admitted_at, null);

  c.markMail(item.mail_id, 'delivered');
  item = c.items()[0];
  assert.equal(item.admission_state, 'admitted');
  assert.equal(item.admission_error, null);
  assert.ok(item.admitted_at > 0);

  c.markMail(item.mail_id, 'failed', 'permanent failure');
  item = c.items()[0];
  assert.equal(item.admission_state, 'failed');
  assert.equal(item.admission_error, 'permanent failure');

  c.markMail(item.mail_id, 'pending', 'retry again');
  item = c.items()[0];
  assert.equal(item.admission_state, 'pending');
  assert.equal(item.admission_error, 'retry again');

  c.markMail(item.mail_id, 'delivered');
  assert.equal(c.items()[0].admission_state, 'admitted');
});

test('failed and thrown admissions are recorded without losing the request, and a later admission refreshes them', async t => {
  const failed = makeCase(t, {
    sessions: standardSessions(),
    label: 'admission-failed',
    admit: () => ({ ok: false, status: 'failed', error: 'native refused' }),
  });
  await dispatch(failed, ['ses_worker_a']);
  assert.equal(failed.items()[0].admission_state, 'failed');
  assert.equal(failed.items()[0].admission_error, 'native refused');
  failed.markMail(failed.items()[0].mail_id, 'delivered');
  assert.equal(failed.items()[0].admission_state, 'admitted');

  const thrown = makeCase(t, {
    sessions: standardSessions(),
    label: 'admission-thrown',
    admit: () => { throw new Error('SYNTHETIC admission throw'); },
  });
  const result = await dispatch(thrown, ['ses_worker_a']);
  assert.match(String(result.content), /SYNTHETIC admission throw/);
  assert.equal(thrown.items()[0].admission_state, 'failed');
  assert.equal(thrown.items()[0].admission_error, 'SYNTHETIC admission throw');
  thrown.markMail(thrown.items()[0].mail_id, 'delivered');
  assert.equal(thrown.items()[0].admission_state, 'admitted');
});

test('the mail admission trigger is installed only when the legacy mail schema was injected', async t => {
  const withoutMail = makeCase(t, { sessions: standardSessions(), withMail: false, label: 'trigger-absent' });
  const trigger = () => withoutMail.db.prepare(
    `SELECT name FROM sqlite_master WHERE type='trigger' AND name='trg_request_items_admission'`,
  ).get();
  assert.equal(trigger(), undefined);
  assert.ok(withoutMail.db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='request_dispatches'`).get());
  withoutMail.db.exec(MAIL_SCHEMA);
  createRequestTools({
    db: withoutMail.db,
    getSessionInfo: async () => null,
    insertMail() {},
    admitMail: async () => ({ ok: true, status: 'admitted' }),
  });
  assert.ok(trigger(), 'the trigger is installed once the legacy schema exists');
});

test('only the recorded recipient can answer a request', async t => {
  const c = makeCase(t, { sessions: standardSessions(), label: 'answer-authority' });
  await dispatch(c, ['ses_worker_a']);
  const requestID = c.items()[0].request_id;
  const before = c.snapshot();

  for (const sessionID of ['ses_manager', 'ses_other']) {
    const result = await c.run('opencrew_answer', { request_id: requestID, text: 'not mine' }, { sessionID });
    assert.match(String(result.content), new RegExp(`request ${requestID} not found for this session`));
  }
  assert.deepEqual(c.snapshot(), before);

  const accepted = await c.run('opencrew_answer', { request_id: requestID, text: 'mine' }, { sessionID: 'ses_worker_a' });
  assert.match(String(accepted.content), /part 1\/1 accepted/);
  assert.equal(c.count('request_parts'), 1);
});

test('one answer defaults to part 1 of 1, identical retries are idempotent and different content conflicts', async t => {
  const c = makeCase(t, { sessions: standardSessions(), label: 'answer-single' });
  await dispatch(c, ['ses_worker_a']);
  const requestID = c.items()[0].request_id;

  const first = await c.run('opencrew_answer', { request_id: requestID, text: 'final answer' }, { sessionID: 'ses_worker_a' });
  assert.match(String(first.content), /response complete/);
  assert.equal(c.items()[0].answer_state, 'complete');
  assert.equal(Number(c.items()[0].answer_total), 1);

  const duplicate = await c.run('opencrew_answer', { request_id: requestID, text: 'final answer' }, { sessionID: 'ses_worker_a' });
  assert.match(String(duplicate.content), /already accepted/i);
  assert.equal(c.count('request_parts'), 1);

  const conflict = await c.run('opencrew_answer', { request_id: requestID, text: 'different answer' }, { sessionID: 'ses_worker_a' });
  assert.match(String(conflict.content), /different content|immutable/i);
  assert.equal(c.count('request_parts'), 1);
});

test('multipart answers keep an immutable total, store by index and reject contradictions', async t => {
  const c = makeCase(t, { sessions: standardSessions(), label: 'answer-multipart' });
  await dispatch(c, ['ses_worker_a']);
  const requestID = c.items()[0].request_id;

  const part2 = await c.run('opencrew_answer', { request_id: requestID, text: 'second', part: 2, total: 3 }, { sessionID: 'ses_worker_a' });
  assert.match(String(part2.content), /response partial/);
  assert.equal(c.items()[0].answer_state, 'partial');

  const part1 = await c.run('opencrew_answer', { request_id: requestID, text: 'first', part: 1, total: 3 }, { sessionID: 'ses_worker_a' });
  assert.match(String(part1.content), /parts 2\/3/);
  const duplicate = await c.run('opencrew_answer', { request_id: requestID, text: 'second', part: 2, total: 3 }, { sessionID: 'ses_worker_a' });
  assert.match(String(duplicate.content), /already accepted/i);

  const wrongTotal = await c.run('opencrew_answer', { request_id: requestID, text: 'second', part: 2, total: 4 }, { sessionID: 'ses_worker_a' });
  assert.match(String(wrongTotal.content), /total is immutable/i);
  const wrongPart = await c.run('opencrew_answer', { request_id: requestID, text: 'fourth', part: 4, total: 3 }, { sessionID: 'ses_worker_a' });
  assert.match(String(wrongPart.content), /outside 1\.\.3|total is immutable/i);

  const part3 = await c.run('opencrew_answer', { request_id: requestID, text: 'third', part: 3, total: 3 }, { sessionID: 'ses_worker_a' });
  assert.match(String(part3.content), /response complete/);
  const parts = c.parts();
  assert.deepEqual(parts.map(row => Number(row.part)), [1, 2, 3]);
  assert.deepEqual(parts.map(row => row.text), ['first', 'second', 'third']);
});

test('answer rejects malformed fields, unknown IDs and out-of-range parts before effects', async t => {
  const c = makeCase(t, { sessions: standardSessions(), label: 'answer-input' });
  await dispatch(c, ['ses_worker_a']);
  const requestID = c.items()[0].request_id;
  const before = c.snapshot();
  for (const [input, pattern] of [
    [{ request_id: 'req_missing', text: 'x' }, /not found/i],
    [{ request_id: requestID, text: ' ' }, /non-empty string/i],
    [{ request_id: requestID, text: 'x', part: 0 }, /part.*1 to/i],
    [{ request_id: requestID, text: 'x', part: 2, total: 1 }, /outside/i],
    [{ request_id: requestID, text: 'x', total: REQUEST_LIMITS.partsPerAnswer + 1 }, /1 to/i],
    [{ request_id: requestID, text: 'x', manager: 'ses_worker_a' }, /unsupported input field/i],
  ]) {
    const result = await c.run('opencrew_answer', input, { sessionID: 'ses_worker_a' });
    assert.match(String(result.content), pattern, JSON.stringify(input));
  }
  assert.deepEqual(c.snapshot(), before);
});

test('collect is sender-only, pure read, and never resends or admits', async t => {
  const c = makeCase(t, { sessions: standardSessions(), label: 'collect-authority' });
  await dispatch(c, ['ses_worker_a']);
  const dispatchID = c.dispatchRows()[0].dispatch_id;
  const requestID = c.items()[0].request_id;
  await c.run('opencrew_answer', { request_id: requestID, text: 'result' }, { sessionID: 'ses_worker_a' });
  const before = c.snapshot();

  for (const sessionID of ['ses_worker_a', 'ses_other']) {
    const result = await c.run('opencrew_collect', { dispatch_id: dispatchID }, { sessionID });
    assert.match(String(result.content), new RegExp(`dispatch ${dispatchID} not found for this session`));
  }
  const sender = await c.run('opencrew_collect', { dispatch_id: dispatchID });
  assert.match(String(sender.content), /response complete/);
  assert.match(String(sender.content), /result/);
  assert.deepEqual(c.snapshot(), before, 'collect must not insert mail, admit, or write any result row');
});

test('collect separates awaiting, partial, complete and admission states', async t => {
  let admitted = 0;
  const c = makeCase(t, {
    sessions: standardSessions(),
    label: 'collect-states',
    admit: row => {
      admitted += 1;
      if (admitted === 1) {
        c.db.prepare(`UPDATE mail SET status='failed', last_error='native refused' WHERE id=?`).run(row.id);
        return { ok: false, status: 'failed', error: 'native refused' };
      }
      c.db.prepare(`UPDATE mail SET status='delivered', delivered_at=? WHERE id=?`).run(Date.now(), row.id);
      return { ok: true, status: 'admitted' };
    },
  });
  await dispatch(c, ['ses_worker_a', 'ses_worker_b', 'ses_other']);
  const [first, second, third] = c.items();
  await c.run('opencrew_answer', { request_id: first.request_id, text: 'done' }, { sessionID: first.to_session });
  await c.run('opencrew_answer', { request_id: second.request_id, text: 'one of two', part: 1, total: 2 }, { sessionID: second.to_session });

  const result = await c.run('opencrew_collect', { dispatch_id: c.dispatchRows()[0].dispatch_id });
  const text = String(result.content);
  assert.match(text, /answers incomplete/);
  assert.match(text, /request .* \| to ses_worker_a \| admission failed \| response complete \| parts 1\/1 \| admission error: native refused/);
  assert.match(text, /request .* \| to ses_worker_b \| admission admitted \| response partial \| parts 1\/2/);
  assert.match(text, /request .* \| to ses_other \| admission admitted \| response awaiting \| parts 0\/\?/);
  assert.match(text, /part 1\/1[\s\S]*done/);
  assert.match(text, /part 1\/2[\s\S]*one of two/);
});

test('collect paginates answer parts with an opaque cursor, stable order and no duplicates', async t => {
  const c = makeCase(t, { sessions: standardSessions(), label: 'collect-pages' });
  await dispatch(c, ['ses_worker_a', 'ses_worker_b', 'ses_other']);
  for (const item of c.items()) {
    await c.run('opencrew_answer', { request_id: item.request_id, text: `${item.to_session}-1`, part: 1, total: 2 }, { sessionID: item.to_session });
    await c.run('opencrew_answer', { request_id: item.request_id, text: `${item.to_session}-2`, part: 2, total: 2 }, { sessionID: item.to_session });
  }
  const dispatchID = c.dispatchRows()[0].dispatch_id;
  const seen = [];
  let cursor;
  for (let guard = 0; guard < 10; guard++) {
    const result = await c.run('opencrew_collect', { dispatch_id: dispatchID, limit: 2, ...(cursor ? { cursor } : {}) });
    seen.push(String(result.content));
    cursor = cursorOf(result.content);
    if (!cursor) break;
  }
  assert.equal(cursor, undefined, 'pagination must terminate');
  const combined = seen.join('\n');
  for (const item of c.items()) {
    assert.equal(combined.split(`${item.request_id} part 1/2`).length - 1, 1, 'part 1 appears exactly once');
    assert.equal(combined.split(`${item.request_id} part 2/2`).length - 1, 1, 'part 2 appears exactly once');
    assert.ok(combined.indexOf(`${item.request_id} part 1/2`) < combined.indexOf(`${item.request_id} part 2/2`));
  }
  assert.match(seen[0], /answers complete/);
});

test('a late part before the cursor requires a fresh read rather than silently skipping it', async t => {
  const c = makeCase(t, { sessions: standardSessions(), label: 'collect-late-before-cursor' });
  await dispatch(c, ['ses_worker_a', 'ses_worker_b']);
  const [first, second] = c.items();
  const dispatch_id = c.dispatchRows()[0].dispatch_id;
  const answer = (item, input) => c.run('opencrew_answer', { request_id: item.request_id, ...input }, { sessionID: item.to_session });
  await answer(first, { text: 'FIRST_TWO', part: 2, total: 2 });
  await answer(second, { text: 'SECOND_ONE' });
  const initial = await c.run('opencrew_collect', { dispatch_id, limit: 1 });
  const cursor = cursorOf(initial.content);
  assert.match(cursor, /^[A-Za-z0-9_-]{28}$/);
  assert.match(initial.content, /FIRST_TWO/);
  await answer(first, { text: 'FIRST_ONE', part: 1, total: 2 });

  const stale = await c.run('opencrew_collect', { dispatch_id, limit: 1, cursor });
  assert.match(stale.content, /answers changed.*without a cursor/i);
  assert(!stale.content.includes('SECOND_ONE'), 'a stale cursor does not silently return a later page');
  const refreshed = await c.run('opencrew_collect', { dispatch_id });
  assert.match(refreshed.content, /FIRST_ONE[\s\S]*FIRST_TWO[\s\S]*SECOND_ONE/);
  const legacy = Buffer.from(JSON.stringify({ v: 1, d: dispatch_id, position: 0, part: 2 })).toString('base64url');
  assert.match((await c.run('opencrew_collect', { dispatch_id, cursor: legacy })).content, /earlier version.*without a cursor/i);
  const requestAdmits = c.calls.admit.filter(row => !row.id.startsWith('sl_done_'));
  assert.equal(requestAdmits.length, 2, 'collection never caused a resend');
  assert.equal(c.calls.admit.length - requestAdmits.length, 1, 'the settled dispatch woke its sender once');
});

test('the dispatcher is woken once, with the answers inline, when the last request is answered', async t => {
  const c = makeCase(t, { sessions: standardSessions(), label: 'dispatch-settled-notice' });
  await dispatch(c, ['ses_worker_a', 'ses_worker_b']);
  const [first, second] = c.items();
  const dispatch_id = c.dispatchRows()[0].dispatch_id;
  const answer = (item, input) => c.run('opencrew_answer', { request_id: item.request_id, ...input }, { sessionID: item.to_session });
  const notices = () => c.calls.admit.filter(row => row.id.startsWith('sl_done_'));

  await answer(first, { text: 'ANSWER_A' });
  await answer(second, { text: 'B_PART_TWO', part: 2, total: 2 });
  assert.equal(notices().length, 0, 'no wake while any request is still open');
  await answer(second, { text: 'B_PART_TWO', part: 2, total: 2 });
  assert.equal(notices().length, 0, 'an identical resend does not wake anyone');
  await answer(second, { text: 'B_PART_ONE', part: 1, total: 2 });

  assert.equal(notices().length, 1);
  const [notice] = notices();
  assert.equal(notice.to_session, 'ses_manager');
  assert.equal(notice.kind, 'send');
  assert.match(notice.text, new RegExp(`^\\[opencrew\\] Dispatch ${dispatch_id} is settled: 2/2`));
  assert.match(notice.text, /ANSWER_A[\s\S]*B_PART_ONE[\s\S]*B_PART_TWO/);
  const mail = c.db.prepare(`SELECT * FROM mail WHERE id=?`).get(notice.id);
  assert.equal(mail.status, 'delivered');
});

test('a settled dispatch with long answers points to collect, and a failed admission still settles it', async t => {
  const c = makeCase(t, {
    sessions: standardSessions(), label: 'dispatch-settled-long',
    admit: (row, db) => {
      const status = row.to_session === 'ses_worker_b' ? 'failed' : 'delivered';
      db.prepare(`UPDATE mail SET status=?, last_error=?, delivered_at=? WHERE id=?`)
        .run(status, status === 'failed' ? 'native refused' : null, Date.now(), row.id);
      return status === 'failed' ? { ok: false, status: 'failed', error: 'native refused' } : { ok: true, status: 'admitted' };
    },
  });
  await dispatch(c, ['ses_worker_a', 'ses_worker_b']);
  const [first, second] = c.items();
  assert.equal(second.admission_state, 'failed');
  const long = 'x'.repeat(9_000);
  await c.run('opencrew_answer', { request_id: first.request_id, text: long }, { sessionID: 'ses_worker_a' });
  const notices = c.calls.admit.filter(row => row.id.startsWith('sl_done_'));
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /1\/2 request\(s\) answered/);
  assert.match(notices[0].text, new RegExp(`${second.request_id} to ses_worker_b could not be admitted`));
  assert.match(notices[0].text, /too long to inline[\s\S]*opencrew_collect/);
  assert(!notices[0].text.includes(long));
});

test('collection sees one snapshot when another connection appends an answer mid-read', async t => {
  const c = makeCase(t, { sessions: standardSessions(), label: 'collect-snapshot' });
  c.db.exec('PRAGMA journal_mode=WAL');
  await dispatch(c);
  const dispatch_id = c.dispatchRows()[0].dispatch_id;
  const request_id = c.items()[0].request_id;
  const writer = new DatabaseSync(join(c.root, 'mailbox.db'));
  const { tools } = createRequestTools({ db: writer, getSessionInfo() {}, insertMail() {}, admitMail() {} });
  const answer = tools.find(tool => tool.name === 'opencrew_answer');
  const prepare = c.db.prepare.bind(c.db);
  let append;
  c.db.prepare = sql => {
    if (!append && sql.includes('SELECT COUNT(*) n FROM request_parts')) {
      append = answer.execute({ request_id, text: 'appended during read' }, { sessionID: 'ses_worker_a' });
    }
    return prepare(sql);
  };
  try {
    const result = await c.run('opencrew_collect', { dispatch_id });
    assert(append);
    assert.match((await append).content, /part 1\/1 accepted/);
    assert.match(result.content, /response awaiting \| parts 0\/\?/);
    assert(!result.content.includes('appended during read'));
    assert.match((await c.run('opencrew_collect', { dispatch_id })).content, /answers complete[\s\S]*appended during read/);
  } finally { c.db.prepare = prepare; writer.close(); }
});

test('collect bounds the page by characters and continues with a cursor instead of dropping parts', async t => {
  const c = makeCase(t, { sessions: standardSessions(), label: 'collect-budget' });
  await dispatch(c, ['ses_worker_a']);
  const requestID = c.items()[0].request_id;
  const size = 15_000;
  for (let part = 1; part <= 3; part++) {
    const text = String(part).repeat(size);
    await c.run('opencrew_answer', { request_id: requestID, text, part, total: 3 }, { sessionID: 'ses_worker_a' });
  }
  const dispatchID = c.dispatchRows()[0].dispatch_id;
  const first = await c.run('opencrew_collect', { dispatch_id: dispatchID, limit: 50 });
  assert.match(String(first.content), /part 1\/3/);
  assert.match(String(first.content), /part 2\/3/);
  assert.doesNotMatch(String(first.content), /part 3\/3/);
  const cursor = cursorOf(first.content);
  assert.ok(cursor, 'the char budget must expose a continuation cursor');
  const second = await c.run('opencrew_collect', { dispatch_id: dispatchID, limit: 50, cursor });
  assert.match(String(second.content), /part 3\/3/);
  assert.equal(cursorOf(second.content), undefined);
});

test('a late multipart part stays attached to its original request and moves it from partial to complete', async t => {
  const c = makeCase(t, { sessions: standardSessions(), label: 'collect-late' });
  await dispatch(c, ['ses_worker_a']);
  const item = c.items()[0];
  const dispatchID = c.dispatchRows()[0].dispatch_id;
  await c.run('opencrew_answer', { request_id: item.request_id, text: 'early', part: 1, total: 2 }, { sessionID: item.to_session });

  const partial = await c.run('opencrew_collect', { dispatch_id: dispatchID });
  assert.match(String(partial.content), /answers incomplete/);
  assert.match(String(partial.content), /response partial/);
  assert.match(String(partial.content), /parts 1\/2/);

  await c.run('opencrew_answer', { request_id: item.request_id, text: 'late', part: 2, total: 2 }, { sessionID: item.to_session });
  const complete = await c.run('opencrew_collect', { dispatch_id: dispatchID });
  const text = String(complete.content);
  assert.match(text, /answers complete/);
  assert.match(text, /response complete/);
  assert.match(text, /parts 2\/2/);
  assert.match(text, /early[\s\S]*late/);
  assert.match(text, new RegExp(item.request_id));
});

test('collect rejects a cursor from another dispatch and malformed limits or cursors', async t => {
  const c = makeCase(t, { sessions: standardSessions(), label: 'collect-cursor' });
  await dispatch(c, ['ses_worker_a'], 'first');
  const firstDispatch = c.dispatchRows()[0].dispatch_id;
  await dispatch(c, ['ses_worker_a'], 'second');
  const secondDispatch = c.dispatchRows()[1].dispatch_id;
  const item = c.items()[0];
  await c.run('opencrew_answer', { request_id: item.request_id, text: 'one', part: 1, total: 2 }, { sessionID: item.to_session });
  await c.run('opencrew_answer', { request_id: item.request_id, text: 'two', part: 2, total: 2 }, { sessionID: item.to_session });
  const page = await c.run('opencrew_collect', { dispatch_id: firstDispatch, limit: 1 });
  const cursor = cursorOf(page.content);
  assert.ok(cursor);

  const cross = await c.run('opencrew_collect', { dispatch_id: secondDispatch, cursor });
  assert.match(String(cross.content), /invalid cursor/i);
  for (const [input, pattern] of [
    [{ dispatch_id: firstDispatch, limit: 0 }, /limit/i],
    [{ dispatch_id: firstDispatch, limit: 51 }, /limit/i],
    [{ dispatch_id: firstDispatch, cursor: 'not-a-cursor' }, /invalid cursor/i],
    [{ dispatch_id: firstDispatch, actor: 'ses_manager' }, /unsupported input field/i],
  ]) {
    const result = await c.run('opencrew_collect', input);
    assert.match(String(result.content), pattern, JSON.stringify(input));
  }
});

test('terminal results survive legacy mail pruning and repeated collects do not resend', async t => {
  const c = makeCase(t, { sessions: standardSessions(), label: 'collect-prune' });
  await dispatch(c, ['ses_worker_a']);
  const requestID = c.items()[0].request_id;
  const dispatchID = c.dispatchRows()[0].dispatch_id;
  await c.run('opencrew_answer', { request_id: requestID, text: 'survives' }, { sessionID: 'ses_worker_a' });
  const before = c.snapshot();

  c.db.prepare(`DELETE FROM mail`).run();
  assert.equal(c.count('mail'), 0);
  const afterPrune = await c.run('opencrew_collect', { dispatch_id: dispatchID });
  assert.match(String(afterPrune.content), /answers complete/);
  assert.match(String(afterPrune.content), /admission admitted/);
  assert.match(String(afterPrune.content), /survives/);
  const again = await c.run('opencrew_collect', { dispatch_id: dispatchID });
  assert.match(String(again.content), /survives/);
  assert.equal(c.calls.insert.length, before.inserts);
  assert.equal(c.calls.admit.length, before.admits);
});

const noticeMail = c => c.db.prepare(`SELECT * FROM mail WHERE id LIKE 'sl_done_%' OR id LIKE 'sl_late_%' ORDER BY created_at, id`).all();

test('a request that fails admission after dispatch settles the dispatch once, on the next sweep', async t => {
  const c = makeCase(t, { sessions: standardSessions(), label: 'notice-late-failure' });
  await dispatch(c, ['ses_worker_a', 'ses_worker_b']);
  const [a, b] = c.items();
  await c.run('opencrew_answer', { request_id: a.request_id, text: 'answer from a' }, { sessionID: 'ses_worker_a' });
  assert.equal(noticeMail(c).length, 0, 'one request is still open, so nobody is woken yet');

  c.markMail(b.mail_id, 'failed', 'session gone');
  assert.equal(c.items()[1].admission_state, 'failed');
  const swept = await c.sweepNotices();
  assert.equal(swept.length, 1);
  const [notice] = noticeMail(c);
  assert.equal(notice.to_session, 'ses_manager');
  assert.match(notice.text, /settled: 1\/2/);
  assert.match(notice.text, /answer from a/);
  assert.deepEqual(await c.sweepNotices(), [], 'a second sweep sends nothing');
  assert.equal(noticeMail(c).length, 1);
});

test('the deadline notice is sent once with the answers so far, then the settled notice follows', async t => {
  const c = makeCase(t, { sessions: standardSessions(), label: 'notice-deadline' });
  await dispatch(c, ['ses_worker_a', 'ses_worker_b']);
  const [a, b] = c.items();
  await c.run('opencrew_answer', { request_id: a.request_id, text: 'early answer' }, { sessionID: 'ses_worker_a' });
  const created = Number(c.dispatchRows()[0].created_at);

  assert.deepEqual(await c.sweepNotices({ now: created + 1000, deadlineMs: 60_000 }), [], 'not yet due');
  assert.deepEqual(await c.sweepNotices({ now: created + 120_000, deadlineMs: 0 }), [], 'deadline off');
  const due = await c.sweepNotices({ now: created + 120_000, deadlineMs: 60_000 });
  assert.equal(due.length, 1);
  assert.match(due[0], /^deadline notice sl_late_/);
  let mail = noticeMail(c);
  assert.equal(mail.length, 1);
  assert.match(mail[0].text, /still waiting after 2 min: 1\/2/);
  assert.match(mail[0].text, /early answer/);
  assert.match(mail[0].text, /ses_worker_b/);
  assert.deepEqual(await c.sweepNotices({ now: created + 999_000, deadlineMs: 60_000 }), [], 'the deadline wakes the sender once');

  await c.run('opencrew_answer', { request_id: b.request_id, text: 'late answer' }, { sessionID: 'ses_worker_b' });
  mail = noticeMail(c);
  assert.equal(mail.length, 2);
  const done = mail.find(row => /^sl_done_/.test(row.id));
  assert.ok(done, 'the settled notice follows the deadline notice');
  assert.match(done.text, /late answer/);
  assert.deepEqual(await c.sweepNotices({ now: created + 999_000, deadlineMs: 60_000 }), []);
});

test('a dispatch whose requests all failed at dispatch time sends no notice: the dispatch reply already said so', async t => {
  const c = makeCase(t, {
    sessions: standardSessions(),
    label: 'notice-all-failed',
    admit: (row, db) => {
      db.prepare(`UPDATE mail SET status='failed', last_error='refused' WHERE id=?`).run(row.id);
      return { ok: false, status: 'failed', error: 'refused' };
    },
  });
  await dispatch(c, ['ses_worker_a']);
  assert.equal(c.items()[0].admission_state, 'failed');
  assert.deepEqual(await c.sweepNotices({ now: Date.now() + 10_000_000, deadlineMs: 1 }), []);
  assert.equal(noticeMail(c).length, 0);
});

test('dispatches made before the notices table existed are not woken when it is added', async t => {
  const c = makeCase(t, { sessions: standardSessions(), label: 'notice-backfill' });
  await dispatch(c, ['ses_worker_a']);
  const item = c.items()[0];
  c.db.exec('DROP TABLE request_notices');
  c.markMail(item.mail_id, 'failed', 'old failure');
  const { sweepNotices } = createRequestTools({
    db: c.db,
    getSessionInfo: async () => null,
    insertMail: () => assert.fail('no notice may be written for an old dispatch'),
    admitMail: async () => assert.fail('no notice may be admitted for an old dispatch'),
  });
  assert.deepEqual(await sweepNotices({ now: Date.now() + 10_000_000, deadlineMs: 1 }), []);
  assert.equal(c.count('request_notices'), 2, 'settled and deadline marks were backfilled');
});

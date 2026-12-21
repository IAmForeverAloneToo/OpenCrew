// Retention and loop-option contract tests. Synthetic rows only.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { pruneMailbox } from '../../src/messaging/store-utils.js';
import { TMP_ROOT } from '../helpers.js';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 5, 1);

function makeDb(t) {
  mkdirSync(TMP_ROOT, { recursive: true });
  const root = mkdtempSync(join(TMP_ROOT, 'sl-retention-'));
  const db = new DatabaseSync(join(root, 'mailbox.db'));
  db.exec(`
    CREATE TABLE mail (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, to_session TEXT NOT NULL, text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending');
    CREATE TABLE conversations (id TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE turns (conversation_id TEXT NOT NULL, seq INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY (conversation_id, seq));
    CREATE TABLE converse_mail (mail_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, last_seq INTEGER NOT NULL);
    CREATE TABLE assignment_outbox (mail_id TEXT PRIMARY KEY);
    CREATE TABLE request_items (request_id TEXT PRIMARY KEY, mail_id TEXT);
    CREATE TABLE crew_ask_replies (request_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
    CREATE TABLE crew_ask_timeouts (request_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
  `);
  t.after(() => {
    try { db.close(); } catch {}
    rmSync(root, { recursive: true, force: true, maxRetries: 10 });
  });
  return db;
}

const mail = (db, id, ageDays, status = 'delivered') =>
  db.prepare(`INSERT INTO mail (id, created_at, to_session, text, status) VALUES (?, ?, 'ses_x', 'synthetic', ?)`)
    .run(id, NOW - ageDays * DAY, status);
const ids = (db, table, column = 'id') => db.prepare(`SELECT ${column} AS id FROM ${table} ORDER BY 1`).all().map(row => row.id);

test('pruning removes old finished mail, conversations and ask replies and keeps everything still in use', t => {
  const db = makeDb(t);
  mail(db, 'old_delivered', 40);
  mail(db, 'old_failed', 40, 'failed');
  mail(db, 'old_pending', 40, 'pending');
  mail(db, 'new_delivered', 2);
  mail(db, 'old_assignment', 40);
  mail(db, 'old_request', 40);
  mail(db, 'old_live_conv', 40);
  mail(db, 'old_ended_conv', 40);
  db.prepare(`INSERT INTO assignment_outbox VALUES ('old_assignment')`).run();
  db.prepare(`INSERT INTO request_items VALUES ('req_1', 'old_request')`).run();

  db.prepare(`INSERT INTO conversations VALUES ('cnv_live', 'open', ?)`).run(NOW - 40 * DAY);
  db.prepare(`INSERT INTO conversations VALUES ('cnv_ended', 'final', ?)`).run(NOW - 40 * DAY);
  db.prepare(`INSERT INTO conversations VALUES ('cnv_recent', 'timeout', ?)`).run(NOW - 1 * DAY);
  for (const id of ['cnv_live', 'cnv_ended', 'cnv_recent']) db.prepare(`INSERT INTO turns VALUES (?, 1, 'x')`).run(id);
  db.prepare(`INSERT INTO converse_mail VALUES ('old_live_conv', 'cnv_live', 1)`).run();
  db.prepare(`INSERT INTO converse_mail VALUES ('old_ended_conv', 'cnv_ended', 1)`).run();

  db.prepare(`INSERT INTO crew_ask_replies VALUES ('ask_old', ?)`).run(NOW - 40 * DAY);
  db.prepare(`INSERT INTO crew_ask_replies VALUES ('ask_new', ?)`).run(NOW - 1 * DAY);
  db.prepare(`INSERT INTO crew_ask_timeouts VALUES ('ask_old', ?)`).run(NOW - 40 * DAY);

  const result = pruneMailbox(db, { now: NOW, retentionMs: 30 * DAY });
  assert.deepEqual(result, { mail: 3, conversations: 1, turns: 1, askReplies: 1 });
  assert.deepEqual(ids(db, 'mail'), ['new_delivered', 'old_assignment', 'old_live_conv', 'old_pending', 'old_request']);
  assert.deepEqual(ids(db, 'conversations'), ['cnv_live', 'cnv_recent']);
  assert.deepEqual(ids(db, 'turns', 'conversation_id'), ['cnv_live', 'cnv_recent']);
  assert.deepEqual(ids(db, 'converse_mail', 'mail_id'), ['old_live_conv'], 'marks of a kept conversation stay');
  assert.deepEqual(ids(db, 'crew_ask_replies', 'request_id'), ['ask_new']);
  assert.deepEqual(ids(db, 'crew_ask_timeouts', 'request_id'), []);

  assert.deepEqual(pruneMailbox(db, { now: NOW, retentionMs: 30 * DAY }), { mail: 0, conversations: 0, turns: 0, askReplies: 0 });
});

test('pruning is off for a zero or invalid window and works in bounded batches', t => {
  const db = makeDb(t);
  for (let i = 0; i < 5; i++) mail(db, `m${i}`, 40 + i);
  for (const retentionMs of [0, -1, undefined, 1.5, Number.NaN]) {
    assert.equal(pruneMailbox(db, { now: NOW, retentionMs }).mail, 0);
  }
  assert.equal(pruneMailbox(db, { now: NOW, retentionMs: 30 * DAY, batch: 2 }).mail, 2);
  assert.deepEqual(ids(db, 'mail'), ['m0', 'm1', 'm2'], 'the oldest go first');
});

test('pruning tolerates a mailbox without the optional tables', t => {
  mkdirSync(TMP_ROOT, { recursive: true });
  const root = mkdtempSync(join(TMP_ROOT, 'sl-retention-min-'));
  const db = new DatabaseSync(join(root, 'mailbox.db'));
  t.after(() => { try { db.close(); } catch {} rmSync(root, { recursive: true, force: true, maxRetries: 10 }); });
  db.exec(`CREATE TABLE mail (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, to_session TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL)`);
  mail(db, 'old', 40);
  assert.deepEqual(pruneMailbox(db, { now: NOW, retentionMs: 30 * DAY }), { mail: 1, conversations: 0, turns: 0, askReplies: 0 });
});

test('loop options: request deadline and retention have safe defaults, accept 0 to turn off, and ignore bad values', async () => {
  const { readLoopOptions } = await import('../../src/messaging/server.js?retention-options');
  const defaults = readLoopOptions({});
  assert.equal(defaults.requestDeadlineMs, 30 * 60_000);
  assert.equal(defaults.retentionMs, 30 * DAY);

  const off = readLoopOptions({ requestDeadlineMs: 0, retentionDays: 0 });
  assert.equal(off.requestDeadlineMs, 0);
  assert.equal(off.retentionMs, 0);

  const set = readLoopOptions({ requestDeadlineMs: 120_000, retentionDays: 7 });
  assert.equal(set.requestDeadlineMs, 120_000);
  assert.equal(set.retentionMs, 7 * DAY);

  const bad = readLoopOptions({ requestDeadlineMs: 5, retentionDays: '7' });
  assert.equal(bad.requestDeadlineMs, 30 * 60_000);
  assert.equal(bad.retentionMs, 30 * DAY);

  // The review reminder: one minute after the manager's turn by default; it
  // keeps the watch running even with the stall watch off.
  assert.equal(defaults.reviewAfterMs, 60_000);
  const reviewOnly = readLoopOptions({ stallAfterMs: 0 });
  assert.equal(reviewOnly.stallAfterMs, 0);
  assert(reviewOnly.watchEveryMs > 0);
  const neither = readLoopOptions({ stallAfterMs: 0, reviewAfterMs: 0 });
  assert.equal(neither.reviewAfterMs, 0);
  assert.equal(neither.watchEveryMs, 0);
  assert.equal(readLoopOptions({ reviewAfterMs: -1 }).reviewAfterMs, 60_000);
});

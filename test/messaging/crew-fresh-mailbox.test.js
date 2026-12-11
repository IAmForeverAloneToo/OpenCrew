// Fresh Windows installer mailbox bootstrap tests (checkpoint 14, data
// lane): scripts/session-crew-fresh-mailbox.mjs.
//
// Every database is synthetic: a unique directory under the approved
// Temp/opencode base, created and removed by this test only. No live
// mailbox is read, no plugin is installed, no installed path, config or
// credential is touched and no host or native session is launched. The tests
// prove the exact frozen schema-2 activation catalog with WAL, the single
// paused run-mode row, an empty ledger, and total refusal (nothing changed)
// on an existing catalog, an existing version stamp and a nested
// transaction.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { initializeFreshCrewMailbox } from '../../scripts/session-crew-fresh-mailbox.mjs';
import { assertActivationCatalog } from '../../src/messaging/activation-schema.js';
import { makeRunMode } from '../../src/messaging/run-mode.js';

const BASE = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : join(tmpdir(), 'opencode');
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const roots = [];
function newRoot() {
  mkdirSync(BASE, { recursive: true });
  const root = mkdtempSync(join(BASE, 'crew-fresh-mailbox-'));
  roots.push(root);
  return root;
}
after(() => {
  for (const root of roots) {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* a failed assertion may leave a handle open */ }
  }
});

function newDatabase(root, name = 'mailbox.db') {
  return new DatabaseSync(join(root, name));
}

function codeOf(error) {
  return error?.code ?? null;
}

test('initializes the exact frozen schema-2 activation catalog in WAL mode', () => {
  const root = newRoot();
  const db = newDatabase(root);
  try {
    const result = initializeFreshCrewMailbox(db);
    assert.deepEqual(result, { from: 0, to: 2, mode: 'paused', journalMode: 'wal' });
    assert.ok(Object.isFrozen(result));

    // The exact pinned schema-2 activation contract, verified independently
    // of the bootstrap's own internal check.
    assert.doesNotThrow(() => assertActivationCatalog(db, 2));
    assert.equal(db.prepare('PRAGMA main.user_version').get().user_version, 2);
    assert.equal(db.prepare('PRAGMA main.journal_mode').get().journal_mode, 'wal');
    const quick = db.prepare('PRAGMA main.quick_check').all();
    assert.equal(quick.length, 1);
    assert.equal(quick[0].quick_check, 'ok');

    // The catalog carries the run-mode owner's read surface without repair.
    const mode = makeRunMode(db).read();
    assert.equal(mode.mode, 'paused');
    assert.match(mode.epoch, UUID_V4);

    // Empty ledger: the bootstrap creates structure only, never rows.
    for (const table of [
      'mail', 'conversations', 'turns', 'workers', 'crew_ask_replies', 'waits',
      'assignments', 'assignment_attempts', 'assignment_reports', 'assignment_reviews',
      'assignment_closures', 'assignment_outbox', 'request_dispatches', 'request_items',
      'request_parts', 'crew_runs', 'crew_run_steps', 'crew_run_claims', 'sqlite_sequence',
    ]) {
      assert.equal(db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n, 0, `${table} must be empty`);
    }
  } finally {
    db.close();
  }

  // The committed catalog revalidates on a fresh independent handle.
  const reopened = newDatabase(root);
  try {
    assert.doesNotThrow(() => assertActivationCatalog(reopened, 2));
    const quick = reopened.prepare('PRAGMA main.quick_check').all();
    assert.equal(quick.length, 1);
    assert.equal(quick[0].quick_check, 'ok');
  } finally {
    reopened.close();
  }
});

test('holds exactly one paused run-mode policy row', () => {
  const root = newRoot();
  const db = newDatabase(root);
  try {
    initializeFreshCrewMailbox(db);
    const rows = db.prepare('SELECT id, mode, epoch, updated_at FROM crew_run_mode').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, 1);
    assert.equal(rows[0].mode, 'paused');
    assert.match(rows[0].epoch, UUID_V4);
    assert.ok(Number.isSafeInteger(rows[0].updated_at) && rows[0].updated_at >= 0);
  } finally {
    db.close();
  }
});

test('refuses an existing main catalog object and changes nothing', () => {
  const root = newRoot();
  const db = newDatabase(root);
  try {
    db.exec('CREATE TABLE unrelated_marker (x INTEGER)');
    const before = db.prepare('SELECT name, type FROM main.sqlite_master ORDER BY name').all();
    assert.throws(() => initializeFreshCrewMailbox(db), error =>
      codeOf(error) === 'FRESH_CATALOG_NOT_EMPTY');
    const after = db.prepare('SELECT name, type FROM main.sqlite_master ORDER BY name').all();
    assert.deepEqual(after, before);
    assert.equal(db.prepare('PRAGMA main.user_version').get().user_version, 0);
  } finally {
    db.close();
  }
});

test('refuses an existing version stamp and changes nothing', () => {
  const root = newRoot();
  const db = newDatabase(root);
  try {
    db.exec('PRAGMA main.user_version = 1');
    assert.throws(() => initializeFreshCrewMailbox(db), error =>
      codeOf(error) === 'FRESH_VERSION_PRESENT');
    assert.equal(db.prepare('PRAGMA main.user_version').get().user_version, 1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM main.sqlite_master').get().n, 0);
  } finally {
    db.close();
  }
});

test('refuses a nested transaction without changing it or the database', () => {
  const root = newRoot();
  const db = newDatabase(root);
  try {
    db.exec('BEGIN IMMEDIATE');
    assert.equal(db.isTransaction, true);
    assert.throws(() => initializeFreshCrewMailbox(db), error =>
      codeOf(error) === 'FRESH_NESTED_TRANSACTION');
    // The caller's transaction is still open and still empty.
    assert.equal(db.isTransaction, true);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM main.sqlite_master').get().n, 0);
    db.exec('ROLLBACK');
    assert.equal(db.isTransaction, false);
    // Nothing was written by the refusal: the same handle can still bootstrap.
    const result = initializeFreshCrewMailbox(db);
    assert.equal(result.to, 2);
    assert.doesNotThrow(() => assertActivationCatalog(db, 2));
  } finally {
    db.close();
  }
});

test('requires a SQLite database handle', () => {
  assert.throws(() => initializeFreshCrewMailbox(null), TypeError);
  assert.throws(() => initializeFreshCrewMailbox({ prepare: 1 }), TypeError);
});

test('TEMP objects and attached databases are refused before any catalog or WAL change', () => {
  const db = newDatabase(newRoot());
  try {
    const journal = () => db.prepare('PRAGMA main.journal_mode').get().journal_mode;
    const before = journal();
    for (const { setup, cleanup } of [
      {setup:'CREATE TEMP TABLE shadow(x)',cleanup:'DROP TABLE temp.shadow'},
      {setup:"ATTACH ':memory:' AS auxiliary",cleanup:'DETACH auxiliary'},
    ]) {
      db.exec(setup);
      assert.throws(()=>initializeFreshCrewMailbox(db),{code:'FRESH_UNSAFE_CONNECTION'});
      assert.equal(journal(),before);
      assert.equal(db.prepare('SELECT count(*) AS n FROM main.sqlite_schema').get().n,0);
      db.exec(cleanup);
    }
  } finally {db.close();}
});

test('an integrity-check refusal rolls back all catalog, version and policy writes', () => {
  const root = newRoot();
  const db = newDatabase(root);
  try {
    const faulty = {
      get isTransaction(){return db.isTransaction;},
      exec:sql=>db.exec(sql),
      prepare:sql=>sql==='PRAGMA main.quick_check(1)' ? {all:()=>[{quick_check:'synthetic diagnostic detail'}]} : db.prepare(sql),
    };
    assert.throws(()=>initializeFreshCrewMailbox(faulty),error=>error.code==='FRESH_VALIDATION_FAILED'&&!error.message.includes('synthetic diagnostic detail'));
    assert.equal(db.isTransaction,false);
    assert.equal(db.prepare('PRAGMA main.user_version').get().user_version,0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM main.sqlite_schema').get().n,0);
    // WAL is the documented file-level setup outside the transaction.
    assert.equal(db.prepare('PRAGMA main.journal_mode').get().journal_mode,'wal');
    assert.equal(initializeFreshCrewMailbox(db).to,2);
  } finally {db.close();}
});

test('a lost commit receipt requires readback, not automatic reinitialization', () => {
  const root = newRoot();
  const db = newDatabase(root);
  try {
    const receiptLost = {
      get isTransaction(){return db.isTransaction;},
      prepare:sql=>db.prepare(sql),
      exec(sql){
        db.exec(sql);
        if(sql==='COMMIT') throw new Error('Synthetic failure after SQLite committed.');
      },
    };
    assert.throws(()=>initializeFreshCrewMailbox(receiptLost),{code:'FRESH_OUTCOME_UNKNOWN'});
    assert.equal(db.isTransaction,false);
  } finally {db.close();}
  const reopened = newDatabase(root);
  try {
    assert.doesNotThrow(()=>assertActivationCatalog(reopened,2));
    assert.equal(makeRunMode(reopened).read().mode,'paused');
    assert.throws(()=>initializeFreshCrewMailbox(reopened),{code:'FRESH_CATALOG_NOT_EMPTY'});
  } finally {reopened.close();}
});

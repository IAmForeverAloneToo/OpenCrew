import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { adoptMailboxV1, LEGACY_V1_TABLES } from '../../scripts/session-crew-mailbox-adoption.mjs';
import { fingerprintMailbox } from '../../scripts/session-crew-mailbox-fingerprint.mjs';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`PRAGMA main.user_version = 1;
    CREATE TABLE sentinels (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT);
    INSERT INTO sentinels(text) VALUES ('preexisting');`);
  for (const name of LEGACY_V1_TABLES.filter(n => n !== 'sqlite_sequence')) db.exec(`CREATE TABLE main.${name}(id INTEGER PRIMARY KEY)`);
  return db;
}

test('a view, index, or virtual table cannot masquerade as a required v1 table', t => {
  for (const replacement of [
    'CREATE VIEW main.request_parts AS SELECT 1 AS id',
    'CREATE INDEX main.request_parts ON sentinels(text)',
    'CREATE VIRTUAL TABLE main.request_parts USING fts5(value)',
  ]) {
    const db = fixture(t);
    db.exec('DROP TABLE main.request_parts; ' + replacement);
    const catalog = () => db.prepare('SELECT type, name, sql FROM main.sqlite_schema ORDER BY name').all();
    const before = catalog();
    assert.throws(() => adoptMailboxV1(db), { code: 'ADOPTION_SCHEMA_PARTIAL' });
    assert.deepEqual(catalog(), before);
    assert.equal(db.prepare('PRAGMA main.user_version').get().user_version, 1);
    assert.equal(db.isTransaction, false);
  }
});

test('adoption refuses TEMP shadowing and attached databases without writing to either', t => {
  const db = fixture(t);
  const before = fingerprintMailbox(db);
  db.exec(`CREATE TEMP TABLE crew_run_mode(id INTEGER, mode TEXT);
    INSERT INTO temp.crew_run_mode VALUES (9,'keep');`);
  assert.throws(() => adoptMailboxV1(db), { code: 'ADOPTION_UNSAFE_CONNECTION' });
  assert.deepEqual(fingerprintMailbox(db), before);
  assert.equal(db.prepare('SELECT mode FROM temp.crew_run_mode').get().mode, 'keep');
  db.exec(`DROP TABLE temp.crew_run_mode; ATTACH ':memory:' AS other;
    CREATE TABLE other.sentinel(value TEXT); INSERT INTO other.sentinel VALUES ('preserve');`);
  assert.throws(() => adoptMailboxV1(db), { code: 'ADOPTION_UNSAFE_CONNECTION' });
  assert.deepEqual(fingerprintMailbox(db), before);
  assert.equal(db.prepare('SELECT value FROM other.sentinel').get().value, 'preserve');
  db.exec('DETACH other');
  assert.deepEqual(adoptMailboxV1(db), { from: 1, to: 2, mode: 'paused' });
});

test('a lost commit response never claims rollback or re-adopts a committed schema', t => {
  const db = fixture(t);
  const api = {
    get isTransaction() { return db.isTransaction; },
    prepare: sql => db.prepare(sql),
    exec(sql) {
      db.exec(sql);
      if (sql === 'COMMIT') throw new Error('synthetic lost commit response');
    },
  };
  assert.throws(() => adoptMailboxV1(api), { code: 'ADOPTION_OUTCOME_UNKNOWN' });
  assert.equal(db.isTransaction, false);
  assert.equal(db.prepare('PRAGMA main.user_version').get().user_version, 2);
  assert.equal(db.prepare('SELECT mode FROM main.crew_run_mode').get().mode, 'paused');
  const latest = fingerprintMailbox(db);
  assert.throws(() => adoptMailboxV1(db), { code: 'ADOPTION_SCHEMA_2' });
  assert.deepEqual(fingerprintMailbox(db), latest);
});

import assert from 'node:assert/strict';
import { backup, DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { assertMailboxPreserved, fingerprintMailbox } from '../../scripts/session-crew-mailbox-fingerprint.mjs';

test('offline comparison preserves every old schema object and exact typed rows, including 64-bit and raw TEXT', async t => {
  const root = mkdtempSync(join(process.env.LOCALAPPDATA, 'Temp', 'opencode', 'crew-mailbox-fingerprint-'));
  const db = new DatabaseSync(join(root, 'original.db'));
  let copy;
  t.after(() => { copy?.close(); db.close(); rmSync(root, { recursive: true }); });
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA user_version=1;
    CREATE TABLE extra(id INTEGER PRIMARY KEY AUTOINCREMENT, data, number);
    CREATE INDEX extra_number ON extra(number);
    CREATE TRIGGER no_rewrite BEFORE UPDATE ON extra WHEN NEW.id <> OLD.id BEGIN SELECT RAISE(ABORT, 'retain id'); END;
    CREATE VIEW data_view AS SELECT data FROM extra;
    INSERT INTO extra(id,data,number) VALUES (3, CAST(x'80004100' AS TEXT), 9007199254740993), (4,x'80004100',1.125);
    CREATE TABLE secondary(primary_label TEXT COLLATE NOCASE, data TEXT, PRIMARY KEY(primary_label COLLATE BINARY)) WITHOUT ROWID;
    INSERT INTO secondary VALUES ('a','lower'),('A','upper');
  `);
  const before = fingerprintMailbox(db);
  assert.deepEqual(before.tables.map(t => [t.name, t.rows]), [['extra', 2], ['secondary', 2], ['sqlite_sequence', 1]]);
  const file = join(root, 'copy.db');
  await backup(db, file);
  copy = new DatabaseSync(file);
  assert.deepEqual(fingerprintMailbox(copy), before);
  copy.exec('PRAGMA user_version=2; CREATE TABLE new_table(id INTEGER PRIMARY KEY);');
  assertMailboxPreserved(before, fingerprintMailbox(copy));

  for (const change of [
    `UPDATE extra SET data=CAST(x'81004100' AS TEXT) WHERE id=3`,
    `UPDATE extra SET data=x'80004100' WHERE id=3`,
    `UPDATE extra SET number=9007199254740992 WHERE id=3`,
    `UPDATE sqlite_sequence SET seq=164 WHERE name='extra'`,
    `UPDATE secondary SET data='changed' WHERE primary_label COLLATE BINARY='a'`,
    `DROP TRIGGER no_rewrite`,
    `DROP INDEX extra_number`,
    `DROP VIEW data_view`,
  ]) {
    // Each mutation branches from the untouched baseline; one earlier change
    // cannot accidentally satisfy this negative control for the next change.
    await backup(db, join(root, 'branch.db'));
    const branch = new DatabaseSync(join(root, 'branch.db'));
    try {
      assert.deepEqual(fingerprintMailbox(branch), before);
      branch.exec(change);
      assert.throws(() => assertMailboxPreserved(before, fingerprintMailbox(branch)), /Preexisting/);
    } finally { branch.close(); }
  }
  assert.deepEqual(fingerprintMailbox(db), before);
  db.exec(`CREATE TEMP TABLE extra(id TEXT); CREATE TEMP TABLE pragma_table_list(name TEXT);
    CREATE TEMP TABLE pragma_table_xinfo(name TEXT);`);
  assert.deepEqual(fingerprintMailbox(db), before, 'temporary names cannot shadow main catalog or row reads');
});

test('offline comparison cannot roll back a caller transaction or silently omit a virtual table', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE sentinel(val TEXT); BEGIN; INSERT INTO sentinel VALUES (\'keep\');');
    assert.throws(() => fingerprintMailbox(db), /within a transaction/);
    assert(db.isTransaction);
    assert.equal(db.prepare('SELECT val FROM sentinel').get().val, 'keep');
    db.exec('COMMIT; CREATE VIRTUAL TABLE nonordinary USING fts5(value);');
    assert.throws(() => fingerprintMailbox(db), /Virtual and shadow tables/);
    assert.equal(db.isTransaction, false);
  } finally { db.close(); }
});

test('the offline comparison ties schema and every table to one SQLite snapshot', async t => {
  const root = mkdtempSync(join(process.env.LOCALAPPDATA, 'Temp', 'opencode', 'crew-mailbox-snapshot-'));
  const file = join(root, 'mailbox.db');
  const reader = new DatabaseSync(file), writer = new DatabaseSync(file);
  t.after(() => { reader.close(); writer.close(); rmSync(root, { recursive: true }); });
  writer.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE alpha(id INTEGER PRIMARY KEY, word TEXT);
    CREATE TABLE beta(id INTEGER PRIMARY KEY, word TEXT);
    INSERT INTO alpha VALUES (1, 'original'); INSERT INTO beta VALUES (1, 'original');`);
  const before = fingerprintMailbox(reader);
  let interleaved = false;
  const observe = {
    exec: sql => reader.exec(sql),
    prepare(sql) {
      if (!interleaved && sql.includes('FROM main."beta"')) {
        interleaved = true;
        writer.exec(`BEGIN IMMEDIATE; UPDATE alpha SET word='edited'; UPDATE beta SET word='edited';
          CREATE INDEX beta_word ON beta(word); COMMIT;`);
      }
      return reader.prepare(sql);
    },
  };
  assert.deepEqual(fingerprintMailbox(observe), before);
  assert(interleaved, 'other connection must commit before the second table is read');
  const after = fingerprintMailbox(reader);
  assert.notEqual(after.sha256, before.sha256);
  assert(after.schema.some(o => o.name === 'beta_word'));
  for (const original of before.tables) assert.notEqual(after.tables.find(t => t.name === original.name)?.sha256, original.sha256);
});

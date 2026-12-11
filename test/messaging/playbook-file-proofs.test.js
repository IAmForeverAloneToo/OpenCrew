// Synthetic contract tests for the Session Crew playbook file-proof store and
// framing lane (checkpoint 8a). No live OpenCode database, plugin, host,
// session, mailbox, file, API, evidence, config or credential access. Every
// fixture is a unique temporary SQLite database under the approved local temp
// directory with synthetic identifiers and synthetic bytes only.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createPlaybookFileStore, frameFileProofs } from '../../src/messaging/playbooks/file-proofs.js';
import { quotedPeerBody } from '../../src/messaging/peer-text.js';

const WORKER = 'ses_pb_f_worker';
const OTHER_WORKER = 'ses_pb_f_other_worker';
const RUN_2_WORKER = 'ses_pb_f_gen2_worker';
const LABEL = 'final synthetic draft';
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const MAX_FILE_BYTES = 16 * 1024;
const BINARY_BYTES = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
const TEXT_BYTES = Buffer.from('SYNTHETIC file body\r\nsecond line, byte-exact.\nÜnïcödé ✓', 'utf8');

function newRunID() {
  return `pbgraph_${randomUUID()}`;
}

function newLedger(prefix) {
  return `${prefix}_${randomUUID()}`;
}

function baseInput(overrides = {}) {
  return {
    runID: newRunID(),
    stepID: 'draft',
    generation: 1,
    assignmentID: newLedger('asg'),
    attemptID: newLedger('att'),
    worker: WORKER,
    label: LABEL,
    contentBase64: TEXT_BYTES.toString('base64'),
    ...overrides,
  };
}

function tempRoot(label) {
  const base = join(process.env.LOCALAPPDATA ?? process.env.TEMP, 'Temp', 'opencode');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `sl-pb-files-${label}-`));
}

function openStore(root) {
  const db = new DatabaseSync(join(root, 'mailbox.db'));
  const store = createPlaybookFileStore({ db, initialize: true });
  return { db, store };
}

function keyOf(input) {
  return {
    runID: input.runID,
    stepID: input.stepID,
    generation: input.generation,
    assignmentID: input.assignmentID,
    attemptID: input.attemptID,
    worker: input.worker,
  };
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function cleanup(t, root) {
  t.after(() => rmSync(root, { recursive: true, force: true }));
}

// --- Store: exact immutable bytes -------------------------------------------

test('put stores exact immutable bytes and read returns the verified frozen entry', t => {
  const root = tempRoot('roundtrip');
  cleanup(t, root);
  const { db, store } = openStore(root);
  for (const [name, bytes] of [['binary', BINARY_BYTES], ['text', TEXT_BYTES]]) {
    const input = baseInput({ contentBase64: bytes.toString('base64') });
    db.exec('BEGIN IMMEDIATE');
    const putEntry = store.put(input);
    db.exec('COMMIT');
    const readEntry = store.read(keyOf(input));
    const expected = {
      runID: input.runID,
      stepID: input.stepID,
      generation: 1,
      assignmentID: input.assignmentID,
      attemptID: input.attemptID,
      worker: WORKER,
      label: LABEL,
      bytes: bytes.length,
      sha256: sha256(bytes),
      contentBase64: bytes.toString('base64'),
    };
    assert.deepEqual(putEntry, expected, `${name} put entry`);
    assert.deepEqual(readEntry, expected, `${name} read entry`);
    assert.equal(Object.isFrozen(readEntry), true);
    assert.equal(Buffer.from(readEntry.contentBase64, 'base64').equals(bytes), true, `${name} exact bytes`);
    const stored = db.prepare('SELECT typeof(content) AS storage, content FROM main.crew_playbook_files WHERE attempt_id=?').get(input.attemptID);
    assert.equal(stored.storage, 'blob', 'SQLite stores the binary bytes, not their transport encoding');
    assert.deepEqual(Buffer.from(stored.content), bytes);
  }
  db.close();
});

test('a zero-byte file is valid as the canonical empty base64 string', t => {
  const root = tempRoot('zerobyte');
  cleanup(t, root);
  const { db, store } = openStore(root);
  const input = baseInput({ contentBase64: '' });
  db.exec('BEGIN IMMEDIATE');
  const entry = store.put(input);
  db.exec('COMMIT');
  assert.equal(entry.bytes, 0);
  assert.equal(entry.sha256, EMPTY_SHA256);
  assert.equal(entry.contentBase64, '');
  assert.deepEqual(store.read(keyOf(input)), { ...keyOf(input), label: LABEL, bytes: 0, sha256: EMPTY_SHA256, contentBase64: '' });
  db.close();
});

test('an identical byte replay performs no write and returns the original entry', t => {
  const root = tempRoot('replay');
  cleanup(t, root);
  const { db, store } = openStore(root);
  const input = baseInput();
  db.exec('BEGIN IMMEDIATE');
  store.put(input);
  db.exec('COMMIT');
  const before = db.prepare('SELECT rowid, created_at FROM main.crew_playbook_files').get();
  db.exec('BEGIN IMMEDIATE');
  const replay = store.put({ ...input });
  db.exec('COMMIT');
  const after = db.prepare('SELECT rowid, created_at FROM main.crew_playbook_files').all();
  assert.equal(after.length, 1);
  assert.equal(after[0].rowid, before.rowid);
  assert.equal(after[0].created_at, before.created_at);
  assert.deepEqual(replay, store.read(keyOf(input)));
  db.close();
});

test('a differing byte body for the same exact key is a conflict and preserves the original', t => {
  const root = tempRoot('conflict-bytes');
  cleanup(t, root);
  const { db, store } = openStore(root);
  const input = baseInput();
  db.exec('BEGIN IMMEDIATE');
  store.put(input);
  db.exec('COMMIT');
  db.exec('BEGIN IMMEDIATE');
  assert.throws(
    () => store.put({ ...input, contentBase64: Buffer.from('different bytes').toString('base64') }),
    error => error.code === 'PLAYBOOK_FILE_CONFLICT',
  );
  db.exec('COMMIT');
  const reread = store.read(keyOf(input));
  assert.equal(reread.sha256, sha256(TEXT_BYTES));
  assert.equal(reread.contentBase64, TEXT_BYTES.toString('base64'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM main.crew_playbook_files').get().n, 1);
  db.close();
});

test('one immutable file per attempt: any differing key or label conflicts', t => {
  const root = tempRoot('conflict-key');
  cleanup(t, root);
  const { db, store } = openStore(root);
  const input = baseInput();
  db.exec('BEGIN IMMEDIATE');
  store.put(input);
  db.exec('COMMIT');
  const variants = [
    { ...input, worker: OTHER_WORKER },
    { ...input, runID: newRunID() },
    { ...input, stepID: 'other-step' },
    { ...input, generation: 2 },
    { ...input, assignmentID: newLedger('asg') },
    { ...input, label: 'another label' },
  ];
  for (const variant of variants) {
    db.exec('BEGIN IMMEDIATE');
    assert.throws(
      () => store.put(variant),
      error => error.code === 'PLAYBOOK_FILE_CONFLICT',
      JSON.stringify(keyOf(variant)),
    );
    db.exec('COMMIT');
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM main.crew_playbook_files').get().n, 1);
  assert.equal(store.read(keyOf(input)).label, LABEL);
  db.close();
});

test('read returns null on absence and on outer ownership mismatch', t => {
  const root = tempRoot('read-null');
  cleanup(t, root);
  const { db, store } = openStore(root);
  const input = baseInput();
  db.exec('BEGIN IMMEDIATE');
  store.put(input);
  db.exec('COMMIT');
  assert.notEqual(store.read(keyOf(input)), null);
  assert.equal(store.read(keyOf({ ...input, worker: OTHER_WORKER })), null);
  assert.equal(store.read(keyOf({ ...input, attemptID: newLedger('att') })), null);
  assert.equal(store.read(keyOf({ ...input, generation: 2 })), null);
  assert.equal(store.read(keyOf({ ...input, stepID: 'other-step' })), null);
  assert.equal(store.read(keyOf({ ...input, runID: newRunID() })), null);
  assert.equal(store.read(keyOf({ ...input, assignmentID: newLedger('asg') })), null);
  db.close();
});

test('put without the caller-owned write transaction is refused and writes nothing', t => {
  const root = tempRoot('no-txn');
  cleanup(t, root);
  const { db, store } = openStore(root);
  assert.throws(
    () => store.put(baseInput()),
    error => error.code === 'PLAYBOOK_FILE_NOT_IN_TRANSACTION',
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM main.crew_playbook_files').get().n, 0);
  db.close();
});

test('a caller transaction rollback leaves no file row and a retry commits', t => {
  const root = tempRoot('rollback');
  cleanup(t, root);
  const { db, store } = openStore(root);
  const input = baseInput();
  db.exec('BEGIN IMMEDIATE');
  store.put(input);
  db.exec('ROLLBACK');
  assert.equal(store.read(keyOf(input)), null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM main.crew_playbook_files').get().n, 0);
  db.exec('BEGIN IMMEDIATE');
  store.put(input);
  db.exec('COMMIT');
  assert.notEqual(store.read(keyOf(input)), null);
  db.close();
});

test('files above the exact 16 KiB bound are refused whole', t => {
  const root = tempRoot('oversize');
  cleanup(t, root);
  const { db, store } = openStore(root);
  const oversized = Buffer.alloc(MAX_FILE_BYTES + 1, 0x41);
  db.exec('BEGIN IMMEDIATE');
  assert.throws(
    () => store.put(baseInput({ contentBase64: oversized.toString('base64') })),
    error => error.code === 'PLAYBOOK_FILE_TOO_LARGE',
  );
  assert.throws(
    () => store.put(baseInput({ contentBase64: 'A'.repeat(21_852) })),
    error => error.code === 'PLAYBOOK_FILE_TOO_LARGE',
  );
  db.exec('ROLLBACK');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM main.crew_playbook_files').get().n, 0);
  // The exact bound itself is accepted.
  const maxInput = baseInput({ contentBase64: Buffer.alloc(MAX_FILE_BYTES, 0x42).toString('base64') });
  db.exec('BEGIN IMMEDIATE');
  assert.equal(store.put(maxInput).bytes, MAX_FILE_BYTES);
  db.exec('COMMIT');
  db.close();
});

test('non-canonical or malformed base64 is refused', t => {
  const root = tempRoot('base64');
  cleanup(t, root);
  const { db, store } = openStore(root);
  const malformed = [
    'AA',            // unpadded
    ' AA==',         // leading whitespace
    'AA== ',         // trailing whitespace
    'AA-=',          // URL-safe alphabet
    'A=A=',          // interior padding
    'AAAAB',         // trailing garbage, length not a multiple of 4
    'AAAA\n',        // embedded newline
    5,               // not a string
  ];
  for (const value of malformed) {
    db.exec('BEGIN IMMEDIATE');
    assert.throws(
      () => store.put(baseInput({ contentBase64: value })),
      error => error.code === 'PLAYBOOK_FILE_INVALID_INPUT',
      JSON.stringify(String(value)),
    );
    db.exec('ROLLBACK');
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM main.crew_playbook_files').get().n, 0);
  db.close();
});

test('malformed put input fields and shapes are refused', t => {
  const root = tempRoot('put-invalid');
  cleanup(t, root);
  const { db, store } = openStore(root);
  const invalidInputs = [
    () => store.put('nope'),
    () => store.put(null),
    () => store.put({ ...baseInput(), runID: 'not-a-run' }),
    () => store.put({ ...baseInput(), runID: `${newRunID()}\n` }),
    () => store.put({ ...baseInput(), stepID: 'Draft' }),
    () => store.put({ ...baseInput(), stepID: 'x'.repeat(40) }),
    () => store.put({ ...baseInput(), stepID: '__proto__' }),
    () => store.put({ ...baseInput(), generation: 0 }),
    () => store.put({ ...baseInput(), generation: 3 }),
    () => store.put({ ...baseInput(), generation: 1.5 }),
    () => store.put({ ...baseInput(), generation: '1' }),
    () => store.put({ ...baseInput(), assignmentID: 'att2_00000000-0000-0000-0000-000000000000' }),
    () => store.put({ ...baseInput(), attemptID: 'asg_00000000-0000-0000-0000-000000000000' }),
    () => store.put({ ...baseInput(), attemptID: newLedger('att').slice(0, -1) }),
    () => store.put({ ...baseInput(), worker: 'worker-without-prefix' }),
    () => store.put({ ...baseInput(), worker: 7 }),
    () => store.put({ ...baseInput(), label: '' }),
    () => store.put({ ...baseInput(), label: '   ' }),
    () => store.put({ ...baseInput(), label: 'a/b' }),
    () => store.put({ ...baseInput(), label: 'a\\b' }),
    () => store.put({ ...baseInput(), label: 'C:\\synthetic\\path.txt' }),
    () => store.put({ ...baseInput(), label: '.' }),
    () => store.put({ ...baseInput(), label: '..' }),
    () => store.put({ ...baseInput(), label: 'a'.repeat(121) }),
    () => store.put({ ...baseInput(), label: 'a'.repeat(4097) }),
    () => store.put({ ...baseInput(), label: 'two\nlines' }),
    () => store.put({ ...baseInput(), label: '\u2028' }),
    () => store.put({ ...baseInput(), label: '\uD800' }),
    () => store.put({ ...baseInput(), path: 'C:/synthetic/escape.txt' }),
    () => store.put({ ...baseInput(), actor: 'manager' }),
    () => { const { contentBase64, ...rest } = baseInput(); return store.put(rest); },
  ];
  for (const invoke of invalidInputs) {
    assert.throws(
      invoke,
      error => error.code === 'PLAYBOOK_FILE_INVALID_INPUT',
      String(invoke),
    );
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM main.crew_playbook_files').get().n, 0);
  db.close();
});

test('a put input with a physical #g2 replacement step id is accepted', t => {
  const root = tempRoot('gen2-step');
  cleanup(t, root);
  const { db, store } = openStore(root);
  const input = baseInput({ stepID: 'draft#g2', generation: 2, worker: RUN_2_WORKER });
  db.exec('BEGIN IMMEDIATE');
  const entry = store.put(input);
  db.exec('COMMIT');
  assert.equal(entry.stepID, 'draft#g2');
  assert.equal(entry.generation, 2);
  assert.deepEqual(store.read(keyOf(input)), entry);
  db.close();
});

// --- Store: tamper, immutability, schema ------------------------------------

test('a tampered stored row fails closed on read as stored drift', t => {
  const root = tempRoot('tamper');
  cleanup(t, root);
  const { db, store } = openStore(root);
  const input = baseInput();
  db.exec('BEGIN IMMEDIATE');
  store.put(input);
  db.exec('COMMIT');
  const other = Buffer.from('tampered bytes');
  const tampering = [
    () => db.prepare('UPDATE main.crew_playbook_files SET content=?').run(other),
    () => db.prepare('UPDATE main.crew_playbook_files SET sha256=?').run(sha256(Buffer.from('tampered bytes'))),
    () => db.prepare('UPDATE main.crew_playbook_files SET byte_length=?').run(14),
    () => db.prepare('UPDATE main.crew_playbook_files SET content=?').run('not a binary BLOB'),
  ];
  for (const tamper of tampering) {
    db.exec('DROP TRIGGER IF EXISTS main.crew_playbook_files_immutable_update');
    db.exec('DROP TRIGGER IF EXISTS main.crew_playbook_files_immutable_delete');
    tamper();
    assert.throws(
      () => store.read(keyOf(input)),
      error => error.code === 'PLAYBOOK_FILE_STORED_DRIFT',
    );
    // Restore the original row so the next variant starts from a clean copy.
    db.prepare(
      'UPDATE main.crew_playbook_files SET content=?, sha256=?, byte_length=?'
    ).run(TEXT_BYTES, sha256(TEXT_BYTES), TEXT_BYTES.length);
    assert.notEqual(store.read(keyOf(input)), null);
  }
  db.close();
});

test('immutability triggers block updates, deletes and replacement inserts', t => {
  const root = tempRoot('triggers');
  cleanup(t, root);
  const { db, store } = openStore(root);
  const input = baseInput();
  db.exec('BEGIN IMMEDIATE');
  store.put(input);
  db.exec('COMMIT');
  assert.throws(
    () => db.prepare("UPDATE main.crew_playbook_files SET label='x'").run(),
    /crew playbook files are immutable/,
  );
  assert.throws(
    () => db.prepare('DELETE FROM main.crew_playbook_files').run(),
    /crew playbook files are append-only/,
  );
  db.exec('PRAGMA recursive_triggers=OFF');
  assert.throws(() => db.exec(`INSERT OR REPLACE INTO main.crew_playbook_files
    SELECT run_id,step_id,generation,assignment_id,attempt_id,worker,'Changed',content,byte_length,sha256,created_at
    FROM main.crew_playbook_files`), /crew playbook files are immutable/);
  assert.equal(store.read(keyOf(input)).label, LABEL);
  db.close();
});

test('uninitialized storage fails closed and never self-initializes', t => {
  const root = tempRoot('uninitialized');
  cleanup(t, root);
  const db = new DatabaseSync(join(root, 'mailbox.db'));
  assert.throws(
    () => createPlaybookFileStore({ db }),
    error => error.code === 'PLAYBOOK_FILE_NOT_INITIALIZED',
  );
  assert.throws(
    () => createPlaybookFileStore({ db, initialize: false }),
    error => error.code === 'PLAYBOOK_FILE_NOT_INITIALIZED',
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM main.sqlite_master WHERE name='crew_playbook_files'").get().n, 0);
  db.close();
});

test('a malformed existing schema is an explicit error, never a repair', t => {
  const root = tempRoot('schema-malformed');
  cleanup(t, root);
  const db = new DatabaseSync(join(root, 'mailbox.db'));
  db.exec('CREATE TABLE main.crew_playbook_files (x TEXT)');
  assert.throws(
    () => createPlaybookFileStore({ db, initialize: true }),
    error => error.code === 'PLAYBOOK_FILE_SCHEMA_INVALID',
  );
  // The malformed table is unchanged: no repair was attempted.
  const columns = db.prepare('PRAGMA main.table_info(crew_playbook_files)').all();
  assert.deepEqual(columns.map(column => column.name), ['x']);
  db.close();
});

test('a correct table with missing immutability triggers is not repaired', t => {
  const root = tempRoot('schema-triggers');
  cleanup(t, root);
  const first = openStore(root);
  const input = baseInput();
  first.db.exec('BEGIN IMMEDIATE');
  first.store.put(input);
  first.db.exec('COMMIT');
  first.db.close();

  const db2 = new DatabaseSync(join(root, 'mailbox.db'));
  db2.exec('DROP TRIGGER main.crew_playbook_files_immutable_delete');
  assert.throws(
    () => createPlaybookFileStore({ db: db2, initialize: true }),
    error => error.code === 'PLAYBOOK_FILE_SCHEMA_INVALID',
  );
  assert.equal(
    db2.prepare("SELECT COUNT(*) AS n FROM main.sqlite_master WHERE type='trigger' AND tbl_name='crew_playbook_files'").get().n,
    2,
  );
  db2.close();
});

test('initialization inside an open transaction is refused without changes', t => {
  const root = tempRoot('init-txn');
  cleanup(t, root);
  const db = new DatabaseSync(join(root, 'mailbox.db'));
  db.exec('BEGIN IMMEDIATE');
  assert.throws(
    () => createPlaybookFileStore({ db, initialize: true }),
    error => error.code === 'PLAYBOOK_FILE_TRANSACTION_OPEN',
  );
  db.exec('ROLLBACK');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM main.sqlite_master WHERE name='crew_playbook_files'").get().n, 0);
  db.close();
});

test('a pre-existing trigger of the owned name blocks initialization atomically', t => {
  const root = tempRoot('init-collision');
  cleanup(t, root);
  const db = new DatabaseSync(join(root, 'mailbox.db'));
  db.exec('CREATE TABLE main.dummy (x TEXT)');
  db.exec(`
    CREATE TRIGGER main.crew_playbook_files_immutable_update
    BEFORE UPDATE ON main.dummy
    BEGIN
      SELECT RAISE(ABORT, 'collision');
    END
  `);
  assert.throws(() => createPlaybookFileStore({ db, initialize: true }));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM main.sqlite_master WHERE name='crew_playbook_files'").get().n, 0);
  db.close();
});

test('a closed and reopened database reads back the same verified bytes', t => {
  const root = tempRoot('reopen');
  cleanup(t, root);
  const first = openStore(root);
  const input = baseInput({ contentBase64: BINARY_BYTES.toString('base64') });
  first.db.exec('BEGIN IMMEDIATE');
  const written = first.store.put(input);
  first.db.exec('COMMIT');
  first.db.close();

  const db2 = new DatabaseSync(join(root, 'mailbox.db'));
  const store2 = createPlaybookFileStore({ db: db2 });
  const reread = store2.read(keyOf(input));
  assert.deepEqual(reread, written);
  assert.equal(Buffer.from(reread.contentBase64, 'base64').equals(BINARY_BYTES), true);
  db2.close();
});

test('factory input is strictly validated', t => {
  const root = tempRoot('factory');
  cleanup(t, root);
  assert.throws(() => createPlaybookFileStore(), /plain object/);
  assert.throws(() => createPlaybookFileStore({}), /requires a SQLite database handle/);
  assert.throws(() => createPlaybookFileStore({ db: {} }), /requires a SQLite database handle/);
  const db = new DatabaseSync(join(root, 'mailbox.db'));
  assert.throws(() => createPlaybookFileStore({ db, initialize: 'yes' }), /initialize must be a boolean/);
  assert.throws(
    () => createPlaybookFileStore({ db, initialize: true, extra: 1 }),
    error => error.code === 'PLAYBOOK_FILE_INVALID_INPUT',
  );
  db.close();
});

// --- Framing ------------------------------------------------------------------

test('frameFileProofs is a deterministic single-line JSON object with exact anchors', t => {
  const root = tempRoot('frame-deterministic');
  cleanup(t, root);
  const { db, store } = openStore(root);
  const input = baseInput({ label: 'exact-label' });
  db.exec('BEGIN IMMEDIATE');
  store.put(input);
  db.exec('COMMIT');
  const entry = store.read(keyOf(input));
  const frameA = frameFileProofs([entry]);
  const frameB = frameFileProofs([{ ...entry }]);
  assert.equal(frameA, frameB);
  assert.equal(frameA.includes('\n'), false);
  assert.equal(quotedPeerBody(frameA), frameA);

  const parsed = JSON.parse(frameA);
  assert.deepEqual(parsed, {
    format: 'session-crew-file-proofs',
    version: 1,
    files: [{
      runID: input.runID,
      stepID: input.stepID,
      generation: 1,
      assignmentID: input.assignmentID,
      attemptID: input.attemptID,
      worker: WORKER,
      label: 'exact-label',
      bytes: TEXT_BYTES.length,
      sha256: sha256(TEXT_BYTES),
      contentBase64: TEXT_BYTES.toString('base64'),
    }],
  });
  const expected = JSON.stringify({
    format: 'session-crew-file-proofs',
    version: 1,
    files: [entry],
  });
  assert.equal(frameA, expected);
  assert.equal(frameFileProofs([]), '{"format":"session-crew-file-proofs","version":1,"files":[]}');
  db.close();
});

test('a full 16 KiB single file frames within the 32 KiB aggregate', t => {
  const root = tempRoot('frame-max');
  cleanup(t, root);
  const { db, store } = openStore(root);
  const bytes = Buffer.alloc(MAX_FILE_BYTES, 0x43);
  const input = baseInput({ contentBase64: bytes.toString('base64') });
  db.exec('BEGIN IMMEDIATE');
  store.put(input);
  db.exec('COMMIT');
  const frame = frameFileProofs([store.read(keyOf(input))]);
  assert.ok(Buffer.byteLength(frame, 'utf8') <= 32 * 1024);
  assert.equal(JSON.parse(frame).files[0].bytes, MAX_FILE_BYTES);
  db.close();
});

test('an aggregate over 32 KiB UTF-8 is refused whole, never truncated', t => {
  const root = tempRoot('frame-overflow');
  cleanup(t, root);
  const { db, store } = openStore(root);
  const bytes = Buffer.alloc(12_400, 0x44);
  const inputs = [
    baseInput({ contentBase64: bytes.toString('base64') }),
    baseInput({ contentBase64: bytes.toString('base64') }),
  ];
  const entries = [];
  for (const input of inputs) {
    db.exec('BEGIN IMMEDIATE');
    store.put(input);
    db.exec('COMMIT');
    entries.push(store.read(keyOf(input)));
  }
  assert.throws(
    () => frameFileProofs(entries),
    error => error.code === 'PLAYBOOK_FILE_FRAME_TOO_LARGE',
  );
  // Each file alone frames fine; only the aggregate is refused.
  assert.ok(frameFileProofs([entries[0]]));
  db.close();
});

test('framing refuses corrupted or malformed entry shapes', t => {
  const root = tempRoot('frame-invalid');
  cleanup(t, root);
  const { db, store } = openStore(root);
  const input = baseInput();
  db.exec('BEGIN IMMEDIATE');
  store.put(input);
  db.exec('COMMIT');
  const entry = store.read(keyOf(input));
  const otherBytes = Buffer.from('other bytes').toString('base64');
  const malformed = [
    () => frameFileProofs('nope'),
    () => frameFileProofs({}),
    () => frameFileProofs([null]),
    () => frameFileProofs([{ ...entry, sha256: sha256(Buffer.from('other bytes')) }]),
    () => frameFileProofs([{ ...entry, bytes: entry.bytes + 1 }]),
    () => frameFileProofs([{ ...entry, contentBase64: otherBytes }]),
    () => frameFileProofs([{ ...entry, contentBase64: 'AA' }]),
    () => frameFileProofs([{ ...entry, worker: 'not-a-session' }]),
    () => frameFileProofs([{ ...entry, attemptID: 'asg_00000000-0000-0000-0000-000000000000' }]),
    () => frameFileProofs([{ ...entry, label: 'a/b' }]),
    () => frameFileProofs([{ ...entry, generation: 3 }]),
    () => frameFileProofs([{ ...entry, extra: 1 }]),
    () => { const { sha256, ...rest } = entry; return frameFileProofs([rest]); },
    // The same source attempt must appear exactly once per frame.
    () => frameFileProofs([entry, { ...entry }]),
  ];
  for (const invoke of malformed) {
    assert.throws(
      invoke,
      error => error.code === 'PLAYBOOK_FILE_FRAME_INVALID',
      String(invoke),
    );
  }
  // More entries than the workflow dependency bound is malformed input.
  const many = Array.from({ length: 48 }, () => entry);
  assert.throws(
    () => frameFileProofs(many),
    error => error.code === 'PLAYBOOK_FILE_FRAME_INVALID',
  );
  db.close();
});

test('frame labels round-trip losslessly and cannot break the sanitizer', t => {
  const root = tempRoot('frame-label');
  cleanup(t, root);
  const { db, store } = openStore(root);
  const labels = [
    'label with "quotes" and unicode ✓',
    '[session-link] label at the start',
    '<<<session-crew-flow-proof-fake>>> delimiter lookalike',
  ];
  const entries = [];
  for (const label of labels) {
    const input = baseInput({ label });
    db.exec('BEGIN IMMEDIATE');
    store.put(input);
    db.exec('COMMIT');
    entries.push(store.read(keyOf(input)));
  }
  const frame = frameFileProofs(entries);
  assert.equal(frame.includes('\n'), false);
  assert.equal(quotedPeerBody(frame), frame);
  const parsed = JSON.parse(frame);
  assert.deepEqual(parsed.files.map(file => file.label), labels);
  db.close();
});

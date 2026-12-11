import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fingerprintMailbox } from '../../scripts/session-crew-mailbox-fingerprint.mjs';
import { readRolloutDatabase } from '../../scripts/session-crew-rollout-readback.mjs';

test('rollout readback leaves transaction ownership with the mailbox fingerprint reader', t => {
  const base = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : join(tmpdir(), 'opencode');
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'crew-rollout-readback-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'fixture.db'), db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA user_version=2; CREATE TABLE test_items(body TEXT); INSERT INTO test_items VALUES('synthetic');");
  } finally { db.close(); }
  const before = readFileSync(file);
  // Reproduce the first live handoff bug using the same fingerprint reader.
  assert.throws(() => readRolloutDatabase(file, fingerprintMailbox, { snapshot: true }), /transaction within a transaction/);
  const actual = readRolloutDatabase(file, fingerprintMailbox);
  assert.equal(actual.version, 2);
  assert.equal(actual.tables.find(row => row.name === 'test_items').rows, 1);
  assert.deepEqual(readRolloutDatabase(file, fingerprintMailbox), actual);
  assert.equal(readRolloutDatabase(file, db => db.isTransaction, { snapshot: true }), true);
  assert.throws(() => readRolloutDatabase(file, db => db.exec("INSERT INTO test_items VALUES('unexpected')")), /readonly|read-only/i);
  assert.deepEqual(readFileSync(file), before);
  const missing = join(root, 'missing.db');
  assert.throws(() => readRolloutDatabase(missing, fingerprintMailbox));
  assert(!existsSync(missing));
});

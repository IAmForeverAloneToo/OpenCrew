// Offline qualification evidence; not shipped with the plugin. This reads
// a full logical snapshot, not raw SQLite page layout or WAL sidecar hashes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const identifier = value => `"${value.replaceAll('"', '""')}"`;
const hashJson = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function hashField(hash, type, value) {
  let bytes;
  switch (type) {
    case 'null': assert.equal(value, null); bytes = Buffer.alloc(0); break;
    case 'integer': assert.equal(typeof value, 'bigint'); bytes = Buffer.from(String(value)); break;
    case 'real': assert.equal(typeof value, 'number'); bytes = Buffer.alloc(8); bytes.writeDoubleBE(value); break;
    case 'text':
    case 'blob': assert(value instanceof Uint8Array); bytes = value; break;
    default: throw new Error('Unexpected SQLite storage type in offline snapshot.');
  }
  hash.update(`${type}:${bytes.byteLength}:`);
  hash.update(bytes);
}

function fingerprintTable(db, table) {
  const columns = db.prepare(`PRAGMA main.table_xinfo(${identifier(table.name)})`).all().sort((a, b) => a.cid - b.cid)
    .map(c => ({ name: c.name, pk: c.pk, hidden: c.hidden }));
  assert(columns.length > 0 && columns.every(c => c.hidden === 0 || c.hidden === 2 || c.hidden === 3), 'Unsupported SQLite table shape.');
  const columnNames = new Set(columns.map(c => c.name.toLowerCase()));
  const rowid = table.wr === 0 ? ['rowid', '_rowid_', 'oid'].find(name => !columnNames.has(name)) : null;
  assert(table.wr === 1 || rowid, 'Cannot verify an ordinary table without a readable rowid.');
  const fields = [...(rowid ? [rowid] : []), ...columns.map(c => identifier(c.name))];
  const order = rowid ?? columns.filter(c => c.pk > 0).sort((a, b) => a.pk - b.pk)
    .map(c => `${identifier(c.name)} COLLATE BINARY`).join(',');
  assert(order, 'Cannot establish an exact row order.');
  // Preserve stored TEXT bytes, even embedded NUL or non-UTF-8, without
  // accidentally equating TEXT with a BLOB or rounding 64-bit integers.
  const projection = fields.map(c => `typeof(${c}), CASE typeof(${c}) WHEN 'text' THEN CAST(${c} AS BLOB) ELSE ${c} END`).join(',');
  const stmt = db.prepare(`SELECT ${projection} FROM main.${identifier(table.name)} ORDER BY ${order}`);
  stmt.setReadBigInts(true);
  stmt.setReturnArrays(true);
  const hash = createHash('sha256');
  hash.update(JSON.stringify({ rowid: Boolean(rowid), columns }));
  let rows = 0;
  for (const row of stmt.iterate()) {
    hash.update('row:');
    for (let i = 0; i < row.length; i += 2) hashField(hash, row[i], row[i + 1]);
    rows++;
  }
  return { name: table.name, rows, sha256: hash.digest('hex') };
}

// Own our read snapshot; failed BEGIN must not undo the caller's transaction.
// Only counts and hashes escape. Integrity check failures do not print SQL
// definitions, table contents or database-supplied error details.
export function fingerprintMailbox(db) {
  db.exec('BEGIN DEFERRED');
  try {
    const version = db.prepare('PRAGMA main.user_version').get().user_version;
    const integrity = db.prepare('PRAGMA main.integrity_check').all();
    assert(integrity.length === 1 && integrity[0].integrity_check === 'ok', 'The offline mailbox failed SQLite integrity_check.');
    const objects = db.prepare('SELECT type, name, tbl_name, sql FROM main.sqlite_schema ORDER BY name COLLATE BINARY, type').all();
    const layouts = db.prepare('PRAGMA main.table_list').all().filter(t => t.schema === 'main' && t.name !== 'sqlite_schema')
      .sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
    for (const layout of layouts) assert(layout.type === 'table' || layout.type === 'view', 'Virtual and shadow tables are not covered by this verifier.');
    const tables = layouts.filter(l => l.type === 'table').map(l => fingerprintTable(db, l));
    const schema = objects.map(o => ({ name: o.name, type: o.type, table: o.tbl_name, sha256: hashJson(o) }));
    db.exec('COMMIT');
    return { version, schema, tables, sha256: hashJson({ version, schema, tables }) };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* retain the proof failure */ }
    throw error;
  }
}

export function assertMailboxPreserved(before, after) {
  const afterObjects = new Map(after.schema.map(o => [`${o.type}:${o.name}`, o]));
  const afterTables = new Map(after.tables.map(t => [t.name, t]));
  for (const object of before.schema) {
    const actual = afterObjects.get(`${object.type}:${object.name}`);
    assert(actual?.sha256 === object.sha256, `Preexisting SQLite ${object.type} definition changed or is missing: ${object.name}`);
  }
  for (const table of before.tables) {
    const actual = afterTables.get(table.name);
    assert(actual?.rows === table.rows && actual?.sha256 === table.sha256, `Preexisting rows changed or are missing: ${table.name}`);
  }
}

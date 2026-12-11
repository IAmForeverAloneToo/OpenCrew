import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

// Only synchronous readers are supported. Own a snapshot only when requested:
// fingerprintMailbox already starts and ends its own read transaction.
export function readRolloutDatabase(file, read, { snapshot = false } = {}) {
  const uri = pathToFileURL(file);
  uri.searchParams.set('mode', 'ro');
  const db = new DatabaseSync(uri, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000;');
    if (snapshot) db.exec('BEGIN DEFERRED');
    return read(db);
  } finally {
    db.close();
  }
}

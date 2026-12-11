// Read the identity of one native Windows OpenCode 2.2.5 session. This does
// not start OpenCode, use its service credentials, or read session content.
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const idPattern = /^ses_[A-Za-z0-9_-]{1,127}$/;
const key = path => resolve(path).toLowerCase();
const text = value => typeof value === 'string' && value.trim() && !/[\x00-\x1f\x7f]/.test(value);

function plain(path, { directory = false, optional = false } = {}) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: !optional });
  if (!stat && optional) return null;
  if (!stat || stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) ||
      key(realpathSync(path)) !== key(path)) throw new Error('The native OpenCode identity store must use its plain canonical path.');
  return stat;
}

export function readProductionNativeSession(sessionID, { home = homedir(), env = process.env, platform = process.platform } = {}) {
  if (typeof sessionID !== 'string' || !idPattern.test(sessionID)) throw new TypeError('Provide one exact OpenCode session ID.');
  if (platform !== 'win32' || typeof home !== 'string' || !isAbsolute(home) || !env.USERPROFILE || key(env.USERPROFILE) !== key(home)) {
    throw new Error('Reading native identity requires the standard local Windows OpenCode profile.');
  }
  const data = join(home, '.local', 'share'), dir = join(data, 'opencode'), file = join(dir, 'opencode.db');
  for (const [name, expected] of [['XDG_DATA_HOME', data], ['OPENCODE_DB', file]]) {
    const value = env[name];
    if (value !== undefined && (typeof value !== 'string' || !isAbsolute(value) || key(value) !== key(expected))) {
      throw new Error(`A noncanonical OpenCode identity store is configured (${name}).`);
    }
  }
  for (const p of [home, join(home, '.local'), data, dir]) plain(p, { directory: true });
  const before = plain(file);
  for (const suffix of ['-wal', '-shm', '-journal']) plain(file + suffix, { optional: true });
  const uri = pathToFileURL(file);
  uri.searchParams.set('mode', 'ro');
  let db;
  try {
    db = new DatabaseSync(uri, { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=2000;');
    const actualTable = db.prepare("SELECT type FROM main.sqlite_schema WHERE name='session_v2'").get();
    if (actualTable?.type !== 'table') throw new Error('unsupported store');
    const row = db.prepare('SELECT id,project_id,directory,time_archived FROM main.session_v2 WHERE id = ? LIMIT 2').all(sessionID);
    const after = plain(file);
    if (after.dev !== before.dev || after.ino !== before.ino) throw new Error('store was replaced');
    if (row.length === 0) return null;
    const info = row[0];
    if (row.length !== 1 || info.id !== sessionID || !text(info.project_id) || !text(info.directory) || !isAbsolute(info.directory) ||
        (info.time_archived !== null && (!Number.isSafeInteger(info.time_archived) || info.time_archived < 0))) return null;
    return Object.freeze({ id: info.id, projectID: info.project_id,
      location: Object.freeze({ directory: info.directory }),
      time: Object.freeze(info.time_archived === null ? {} : { archived: info.time_archived }) });
  } catch { throw new Error('The current native OpenCode session identity could not be verified.'); }
  finally { db?.close(); }
}

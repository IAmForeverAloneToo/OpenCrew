// Exact stage-mailbox guard moved out of server.js so the operator CLI and the
// development plugin use the same path check. This is a startup guard against
// accidental live use, not an OS sandbox or a promise about later path swaps.
import { lstatSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { LEGACY_LOG_NAMES, LOG_NAMES } from './legacy-names.js';

export function runStageMailboxAllowed(directory) {
  // Schema 2 has no approved live upgrade. Reject the default mailbox even
  // if someone bypasses the installer and points a config at these dev bytes.
  const base = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : join(tmpdir(), 'opencode');
  if (!isAbsolute(directory)) return false;
  const suffix = relative(base, directory);
  if (!suffix || isAbsolute(suffix) || suffix === '..' || suffix.startsWith(`..${sep}`)) return false;
  try {
    let current = base;
    const baseNode = lstatSync(base, { throwIfNoEntry: false });
    if (!baseNode?.isDirectory() || baseNode.isSymbolicLink()) return false;
    for (const part of suffix.split(sep)) {
      current = join(current, part);
      const node = lstatSync(current, { throwIfNoEntry: false });
      if (!node) return true; // Remaining path components do not exist.
      if (!node.isDirectory() || node.isSymbolicLink()) return false;
    }
    for (const name of ['mailbox.db', 'mailbox.db-wal', 'mailbox.db-shm', 'mailbox.db-journal', ...LOG_NAMES, ...LEGACY_LOG_NAMES]) {
      const file = lstatSync(join(current, name), { throwIfNoEntry: false });
      if (file && (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// Supervision is a separate development lane, never the installed mailbox or
// another test's mailbox. Check the database connection, not a claimed path.
export function isSupervisorStageMailbox(db) {
  const file = db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
  if (typeof file !== 'string' || !isAbsolute(file) || basename(file) !== 'mailbox.db') return false;
  return isSupervisorStageDirectory(dirname(file));
}

export function isSupervisorStageDirectory(dir) {
  return typeof dir === 'string' && /^crew-supervisor-[A-Za-z0-9-]+$/.test(basename(dir)) && runStageMailboxAllowed(dir);
}

export function isPlaybookStageDirectory(dir) {
  const home = homedir();
  // A stage in the real user's temp tree is not a private OpenCode profile.
  // Require the owned redirected native test home as well as the mailbox fence.
  return process.platform === 'win32' && process.env.OPENCODE_SIMULATE === '1' &&
    basename(home) === 'home' && /^sc-activation-qualification-[A-Za-z0-9]+$/.test(basename(dirname(home))) &&
    typeof process.env.LOCALAPPDATA === 'string' &&
    resolve(process.env.LOCALAPPDATA).toLowerCase() === resolve(home, 'AppData', 'Local').toLowerCase() &&
    typeof dir === 'string' && /^crew-playbook-[A-Za-z0-9-]+$/.test(basename(dir)) && runStageMailboxAllowed(dir);
}

import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { GRANT_NAME, MAX_GRANT_BYTES } from './grant.js';

const key = path => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
const stat = file => lstatSync(file, { bigint: true });
const plain = node => node.isFile() && !node.isSymbolicLink() && node.nlink === 1n;
const matches = (left, right) => plain(right) && left.dev === right.dev && left.ino === right.ino &&
  left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;

// The caller supplies the already verified mailbox location. A missing or
// unsafe grant is absence of authority. Bound file size even if it grows
// during the read; never follow another input path or a second file name.
export function readLocalSupervisionGrant(directory) {
  if (typeof directory !== 'string' || !isAbsolute(directory)) return null;
  let fd;
  try {
    const file = join(directory, GRANT_NAME), before = stat(file);
    if (!plain(before) || before.size < 1n || before.size > BigInt(MAX_GRANT_BYTES) || key(realpathSync(file)) !== key(file)) return null;
    fd = openSync(file, 'r');
    if (!matches(before, fstatSync(fd, { bigint: true }))) return null;
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (n === 0) return null;
      offset += n;
    }
    if (!matches(before, fstatSync(fd, { bigint: true })) || !matches(before, stat(file))) return null;
    return bytes;
  } catch { return null; }
  finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* Do not mask a refused read. */ } } }
}

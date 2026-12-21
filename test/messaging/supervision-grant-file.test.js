import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GRANT_NAME, MAX_GRANT_BYTES } from '../../src/messaging/supervision/grant.js';
import { readLocalSupervisionGrant } from '../../src/messaging/supervision/grant-file.js';

test('local file reader is read-only, bounded, exact, and refuses a linked or missing grant', t => {
  const parent = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : join(tmpdir(), 'opencode');
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, 'crew-grant-file-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  const file = join(dir, GRANT_NAME), alias = join(dir, 'unexpected-alias');
  assert.equal(readLocalSupervisionGrant(dir), null);
  const bytes = Buffer.from('exact bytes; signature parsing belongs to the grant authority');
  writeFileSync(file, bytes);
  assert.deepEqual(readLocalSupervisionGrant(dir), bytes);
  linkSync(file, alias);
  assert.equal(readLocalSupervisionGrant(dir), null);
  unlinkSync(alias);
  assert.deepEqual(readLocalSupervisionGrant(dir), bytes);
  writeFileSync(file, Buffer.alloc(MAX_GRANT_BYTES + 1));
  assert.equal(readLocalSupervisionGrant(dir), null);
  writeFileSync(file, Buffer.alloc(MAX_GRANT_BYTES));
  assert.equal(readLocalSupervisionGrant(dir).length, MAX_GRANT_BYTES);
  assert.equal(readLocalSupervisionGrant('.'), null);
});

test('grant replaced during the descriptor read supplies no authority', t => {
  const parent = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : join(tmpdir(), 'opencode');
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, 'crew-grant-file-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  const file = join(dir, GRANT_NAME);
  writeFileSync(file, 'initial grant bytes');
  const source = new URL('../../src/messaging/supervision/grant-file.js', import.meta.url).href;
  const program = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const [dir, file] = process.argv.slice(1), actual = fs.readSync;
    const expected = fs.lstatSync(file, { bigint: true });
    let hit = false;
    fs.readSync = (fd, ...args) => {
      const n = actual(fd, ...args);
      const current = fs.fstatSync(fd, { bigint: true });
      if (!hit && current.dev === expected.dev && current.ino === expected.ino) {
        fs.renameSync(file, file + '.original');
        fs.writeFileSync(file, 'replacement content', { flag: 'wx' });
        hit = true;
      }
      return n;
    };
    syncBuiltinESMExports();
    const { readLocalSupervisionGrant } = await import(${JSON.stringify(source)});
    const result = readLocalSupervisionGrant(dir);
    process.exit(!hit ? 2 : result ? 3 : 0);
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', program, dir, file],
    { encoding: 'utf8', timeout: 10_000, windowsHide: true });
  assert.equal(child.status, 0, child.stderr);
});

test('a directory alias cannot supply an otherwise readable grant', t => {
  const parent = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : join(tmpdir(), 'opencode');
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, 'crew-grant-file-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  const target = join(dir, 'original'), alias = join(dir, 'alias');
  mkdirSync(target);
  const bytes = Buffer.from('file is plain; the parent is not');
  writeFileSync(join(target, GRANT_NAME), bytes);
  symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(readLocalSupervisionGrant(target), bytes);
  assert.equal(readLocalSupervisionGrant(alias), null);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createMigrationTestService } from '../../scripts/opencrew-migration-service.mjs';
import { buildV031ReleaseFixture } from './fixtures/crew-v031-package.mjs';
import { TMP_ROOT } from '../helpers.js';

test('private service validates the real package and refuses unsafe fixture files before spawn', { skip: process.platform !== 'win32' }, async t => {
  const root = fs.mkdtempSync(path.join(TMP_ROOT, 'crew-migration-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const packageDirectory = path.join(root, 'package-v1');
  const mailboxDirectory = path.join(root, 'AppData', 'Local', 'Temp', 'opencode', 'legacy-mail');
  const expectedDigest = '78d1fe6b47981ed07659cc748fab229dd86cbc9f5ec3b162b63444ff4e31bc66';
  fs.mkdirSync(mailboxDirectory, { recursive: true });
  await buildV031ReleaseFixture(root, packageDirectory);
  const service = await createMigrationTestService(root);
  t.after(() => service.stop());
  const start = () => service.start({ packageDirectory, mailboxDirectory, expectedDigest });
  const innocent = path.join(root, 'source-v031', 'test-witness');
  fs.mkdirSync(innocent);
  const link = path.join(root, '.config');
  fs.symlinkSync(innocent, link, 'junction');
  await assert.rejects(start(), /plain directory|link/); // the valid manifest must reach this gate
  assert.deepEqual(fs.readdirSync(innocent), []);
  fs.unlinkSync(link);

  const sentinel = path.join(innocent, 'content');
  fs.writeFileSync(sentinel, 'synthetic keep');
  const unsafeDb = path.join(mailboxDirectory, 'mailbox.db');
  fs.linkSync(sentinel, unsafeDb);
  await assert.rejects(start(), /Unsafe synthetic profile file/);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'synthetic keep');
  fs.unlinkSync(unsafeDb);

  const extra = path.join(packageDirectory, 'unlisted.mjs');
  fs.writeFileSync(extra, 'not qualified');
  await assert.rejects(start(), /Unlisted package file/);
  assert.deepEqual(await service.stop(), { stopped: false, pid: null });
  assert(!fs.existsSync(path.join(root, '.local', 'state', 'opencode', 'service.json')));
});

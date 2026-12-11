import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The 0.4 mailbox-adoption qualification must exercise the exact 0.3.1
// release the live baseline reports (commit d47186e, manifest sha256 below),
// not the newer 0.3.2 release used by the install tests. The manifest
// expectation is immutable: never rewrite it to accept a rebuilt or
// schema-2 development package as the 0.3.1 baseline.
const release = 'd47186efeaf4e5451a8b92afb013f61c856e4cd3';
const expected = '78d1fe6b47981ed07659cc748fab229dd86cbc9f5ec3b162b63444ff4e31bc66';
const cwd = fileURLToPath(new URL('../../..', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd, windowsHide: true });

export async function buildV031ReleaseFixture(root, destination) {
  const isolated = join(root, 'source-v031');
  const files = git('ls-tree', '-r', '--name-only', release, '--', 'src/messaging').toString('utf8').split(/\r?\n/)
    .filter(name => /^src\/messaging\/[a-z0-9-]+\.(?:js|cjs)$/.test(name));
  for (const rel of ['LICENSE', 'skills/session-link-manager/SKILL.md', 'docs/session-crew-package.md', 'scripts/build-session-crew.mjs', ...files]) {
    const file = join(isolated, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, git('show', `${release}:${rel}`), { flag: 'wx' });
  }
  const { buildSessionCrew } = await import(pathToFileURL(join(isolated, 'scripts/build-session-crew.mjs')).href);
  const built = buildSessionCrew(destination);
  const bytes = readFileSync(join(destination, 'session-crew-manifest.json'));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), expected);
  assert.equal(built.manifest.mailboxSchemaVersion, 1);
  assert.equal(built.manifest.version, '0.3.1');
  return built;
}

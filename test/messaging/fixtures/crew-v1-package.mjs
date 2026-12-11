import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The supported v1 installer still gets real-package coverage. Never rewrite
// a schema-2 development manifest to sneak it into those install tests.
const release = '1f9ad698b4cd93085a8bcf956c381945b2703891';
const expected = 'da63295380a9bca97b72f9a4f8c9ca5a93a0f1bba99413ab1f5c0c46b7451020';
const cwd = fileURLToPath(new URL('../../..', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd, windowsHide: true });

export async function buildV1ReleaseFixture(root, destination) {
  const isolated = join(root, 'source-v1');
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
  return built;
}

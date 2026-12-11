import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { buildSessionCrew } from '../../scripts/build-session-crew.mjs';
import { applyRelease, preflightRelease, rollbackRelease } from '../../scripts/session-crew-install.mjs';
import { buildV1ReleaseFixture } from './fixtures/crew-v1-package.mjs';

async function fixture(t, { development = false } = {}) {
  const root = mkdtempSync(join(process.env.LOCALAPPDATA, 'Temp', 'opencode', 'crew-real-package-'));
  t.after(() => rmSync(root, { recursive: true }));
  const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
  const put = (file, value) => writeFileSync(file, JSON.stringify(value));
  const liveDir = join(root, 'live');
  const packageDir = join(root, 'package');
  const proofPath = join(root, 'proof.json');
  const baselinePath = join(root, 'baseline.json');
  const skillPath = join(root, 'external-skill', 'SKILL.md');
  mkdirSync(liveDir);
  mkdirSync(join(root, 'external-skill'));
  writeFileSync(skillPath, 'synthetic old standalone skill');
  const old = join(liveDir, 'index.js');
  writeFileSync(old, 'synthetic old entry');
  put(baselinePath, { schemaVersion: 0, mailboxSchemaVersion: 0, files: [{ path: 'index.js', sha: hash(old) }] });
  const { manifest } = development ? buildSessionCrew(packageDir) : await buildV1ReleaseFixture(root, packageDir);
  const manifestSha256 = hash(join(packageDir, 'session-crew-manifest.json'));
  const checks = [...readFileSync(new URL('../../scripts/verify-session-crew-release.mjs', import.meta.url), 'utf8').matchAll(/^\s*check\('([^']+)'/gm)].map(x => x[1]);
  // A synthetic receipt exercises local hash/shape guards, not native execution.
  put(proofPath, { installed: false, complete: true, hostVersion: '2.2.5', pid: 1234,
    packageVersion: manifest.version, manifestSha256, cleanupErrors: [], checks, rendererRouteChecked: true, modelSelectionChecked: true });
  const options = { liveDir, packageDir, proofPath, baselinePath, backupRoot: join(root, 'backups'), hostPid: 1234,
    skillPath, skillBaseline: hash(skillPath) };
  return { hash, liveDir, old, manifest, manifestSha256, skillPath, options };
}

test('upgrade and rollback consume the real qualified v1 manifest format', async t => {
  const { hash, liveDir, old, manifest, manifestSha256, skillPath, options } = await fixture(t);
  const untracked = join(liveDir, 'LICENSE');
  writeFileSync(untracked, 'untracked installation bytes');
  assert.throws(() => preflightRelease(options), /baseline|untracked|unexpected/i);
  assert.equal(readFileSync(untracked, 'utf8'), 'untracked installation bytes');
  rmSync(untracked);
  const preflight = preflightRelease(options);
  assert.equal(preflight.manifestSha256, manifestSha256);
  assert.equal(readFileSync(old, 'utf8'), 'synthetic old entry');
  const { backupDir } = applyRelease(options);
  for (const file of manifest.files) assert.equal(hash(join(liveDir, file.path)), file.sha256);
  assert.equal(hash(join(liveDir, 'session-crew-manifest.json')), manifestSha256);
  const installedSkill = readFileSync(skillPath);
  writeFileSync(skillPath, 'external skill edited after upgrade');
  assert.throws(() => rollbackRelease({ backupDir }), /skill.*(changed|drift)|drift.*skill/i);
  assert.equal(readFileSync(skillPath, 'utf8'), 'external skill edited after upgrade');
  assert.equal(hash(join(liveDir, 'session-crew-manifest.json')), manifestSha256);
  writeFileSync(skillPath, installedSkill);
  rollbackRelease({ backupDir });
  assert.equal(readFileSync(old, 'utf8'), 'synthetic old entry');
  assert.equal(readFileSync(skillPath, 'utf8'), 'synthetic old standalone skill');
  for (const f of manifest.files) if (f.path !== 'index.js') assert(!existsSync(join(liveDir, f.path)), f.path);
});

test('rollback checks the entire backup before restoring any file', async t => {
  const { hash, liveDir, old, manifest, manifestSha256, options } = await fixture(t);
  const { backupDir } = applyRelease(options);
  writeFileSync(join(backupDir, 'skill', 'SKILL.md'), 'changed backup skill');
  assert.throws(() => rollbackRelease({ backupDir }), /backup file failed hash verification before restore/i);
  assert.equal(hash(old), manifest.files.find(f => f.path === 'index.js').sha256);
  assert.equal(hash(join(liveDir, 'session-crew-manifest.json')), manifestSha256);
});

test('an interrupted upgrade restores even if some tracked files never swapped', async t => {
  const { liveDir, old, skillPath, manifest, options } = await fixture(t);
  const { backupDir, receiptPath } = applyRelease(options);
  // Simulate a known partial swap, using only files in this synthetic fixture.
  rmSync(receiptPath);
  writeFileSync(old, 'synthetic old entry');
  writeFileSync(skillPath, 'synthetic old standalone skill');
  rmSync(join(liveDir, 'session-crew-manifest.json'));
  const result = rollbackRelease({ backupDir });
  assert.equal(result.receipt.status, 'restored_interrupted');
  assert.equal(readFileSync(old, 'utf8'), 'synthetic old entry');
  assert.equal(readFileSync(skillPath, 'utf8'), 'synthetic old standalone skill');
  for (const f of manifest.files) if (f.path !== 'index.js') assert(!existsSync(join(liveDir, f.path)), f.path);
});

test('the qualified v1 installer refuses a real schema-2 development package without writing', async t => {
  const { manifest, old, options, skillPath } = await fixture(t, { development: true });
  assert.equal(manifest.mailboxSchemaVersion, 2);
  assert.throws(() => applyRelease(options), /unsupported schema transition/);
  assert.equal(readFileSync(old, 'utf8'), 'synthetic old entry');
  assert.equal(readFileSync(skillPath, 'utf8'), 'synthetic old standalone skill');
  assert(!existsSync(options.backupRoot));
});

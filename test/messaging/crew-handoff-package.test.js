// Checkpoint 1 packaging lane tests: the 0.5.1 handoff release is an exact,
// reproducible derivation of the verified installed 0.5.0 baseline artifact.
// All fixtures are local copies under the approved temp root; the retained
// qualified baseline artifact is only ever read. Git bytes are compared as
// Buffers captured via execFileSync, never through a shell operator.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { buildHandoffRelease, inspectHandoffPackage } from '../../scripts/build-session-crew-handoff-release.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const BASELINE_DIRECTORY = join(process.env.LOCALAPPDATA, 'OpenCode', 'SessionCrew', 'qualified', '0.5.0-67fc1422', 'package');
const BASELINE_MANIFEST_SHA256 = '07de07646a25477d21b9787d2c9d4e529099ee08b74e896b5f33c85ba9ca202b';
const ASSIGNMENTS_COMMIT = 'ebfd51bc72e4da5d75386b8b57aef8358719d153';
const ASSIGNMENTS_SOURCE_PATH = 'src/messaging/assignments.js';
const MANIFEST_NAME = 'session-crew-manifest.json';
const CHANGED_FILES = ['dist/assignments.js', 'package.json', 'dist/release-profile.js'];
const SCRIPT_PATH = fileURLToPath(new URL('../../scripts/build-session-crew-handoff-release.mjs', import.meta.url));
const CLI_SCRIPT = 'scripts/build-session-crew-handoff-release.mjs';

function fixture(t) {
  const temp = join(process.env.LOCALAPPDATA || tmpdir(), ...(process.env.LOCALAPPDATA ? ['Temp', 'opencode'] : ['opencode']));
  mkdirSync(temp, { recursive: true });
  const dir = mkdtempSync(join(temp, 'session-crew-handoff-'));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
}

function listFiles(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name).slice(directory.length + 1).replaceAll('\\', '/'))
    .sort();
}

function committedAssignmentBytes() {
  return execFileSync('git', ['show', `${ASSIGNMENTS_COMMIT}:${ASSIGNMENTS_SOURCE_PATH}`], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
}

test('the retained baseline is the exact qualified 0.5.0 artifact', () => {
  const baseline = inspectHandoffPackage(BASELINE_DIRECTORY);
  assert.equal(baseline.version, '0.5.0');
  assert.equal(baseline.profile, 'supervision-release');
  assert.equal(baseline.schemaVersion, 2);
  assert.equal(baseline.mailboxSchemaVersion, 2);
  assert.equal(baseline.fileCount, 34);
  assert.equal(baseline.manifestSha256, BASELINE_MANIFEST_SHA256);
  // A wrong expected digest is refused even though the package itself is intact.
  assert.throws(() => inspectHandoffPackage(BASELINE_DIRECTORY, '0'.repeat(64)), /does not match the expected/);
});

test('the handoff package differs from the baseline in exactly the four derived files', t => {
  const home = fixture(t);
  const output = join(home, 'handoff');
  const built = buildHandoffRelease({ baselineDirectory: BASELINE_DIRECTORY, outputDirectory: output });
  assert.equal(built.directory, resolve(output));

  // Exact inventory: same files as the baseline, no extras, nothing missing.
  const baselineList = listFiles(BASELINE_DIRECTORY);
  assert.deepEqual(listFiles(built.directory), baselineList);

  // Every non-derived file is byte-identical to the baseline, including the
  // exact current renderer and skill.
  for (const name of baselineList) {
    if (name === MANIFEST_NAME || CHANGED_FILES.includes(name)) continue;
    assert.deepEqual(readFileSync(join(built.directory, name)), readFileSync(join(BASELINE_DIRECTORY, name)), `${name} must be byte-identical to the baseline`);
  }
  assert.deepEqual(readFileSync(join(built.directory, 'gui-experimental.cjs')), readFileSync(join(BASELINE_DIRECTORY, 'gui-experimental.cjs')));
  assert.deepEqual(readFileSync(join(built.directory, 'skills/session-link-manager/SKILL.md')), readFileSync(join(BASELINE_DIRECTORY, 'skills/session-link-manager/SKILL.md')));

  // The assignments module is exactly the committed handoff source bytes.
  assert.deepEqual(readFileSync(join(built.directory, 'dist/assignments.js')), committedAssignmentBytes());

  // package.json: version-only exact replacement, nothing else moves.
  const baselinePackageJson = readFileSync(join(BASELINE_DIRECTORY, 'package.json'), 'utf8');
  assert.deepEqual(readFileSync(join(built.directory, 'package.json')),
    Buffer.from(baselinePackageJson.replace('"version": "0.5.0"', '"version": "0.5.1"')));
  const packageMeta = JSON.parse(readFileSync(join(built.directory, 'package.json'), 'utf8'));
  assert.equal(packageMeta.version, '0.5.1');
  const baselinePackageMeta = JSON.parse(baselinePackageJson);
  assert.deepEqual({ ...packageMeta, version: undefined }, { ...baselinePackageMeta, version: undefined });

  // dist/release-profile.js: version-constant-only exact replacement; the
  // cutover constant stays untouched.
  const baselineProfile = readFileSync(join(BASELINE_DIRECTORY, 'dist/release-profile.js'), 'utf8');
  assert.deepEqual(readFileSync(join(built.directory, 'dist/release-profile.js')),
    Buffer.from(baselineProfile.replace("export const SUPERVISION_RELEASE_VERSION = '0.5.0';", "export const SUPERVISION_RELEASE_VERSION = '0.5.1';")));
  const profileText = readFileSync(join(built.directory, 'dist/release-profile.js'), 'utf8');
  assert.equal(profileText.split('0.5.1').length - 1, 1, 'only the release version constant changes');
  assert.ok(profileText.includes("export const SUPERVISION_CUTOVER_VERSION = '0.5.0-rc.1';"));

  // The manifest is the deterministic baseline update and authenticates every file.
  const baselineManifest = JSON.parse(readFileSync(join(BASELINE_DIRECTORY, MANIFEST_NAME), 'utf8'));
  const manifest = JSON.parse(readFileSync(join(built.directory, MANIFEST_NAME), 'utf8'));
  assert.equal(manifest.version, '0.5.1');
  assert.equal(manifest.profile, 'supervision-release');
  assert.equal(manifest.schemaVersion, 2);
  assert.equal(manifest.mailboxSchemaVersion, 2);
  assert.deepEqual(manifest.files.map(entry => entry.path), baselineManifest.files.map(entry => entry.path));
  const changedSet = new Set([...CHANGED_FILES, MANIFEST_NAME]);
  for (let i = 0; i < manifest.files.length; i += 1) {
    const entry = manifest.files[i];
    const bytes = readFileSync(join(built.directory, entry.path));
    assert.equal(bytes.length, entry.bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256);
    if (!changedSet.has(entry.path)) assert.deepEqual(entry, baselineManifest.files[i]);
  }
  const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
  assert.equal(built.manifestSha256, sha256(readFileSync(join(built.directory, MANIFEST_NAME))));

  const metadata = inspectHandoffPackage(built.directory, built.manifestSha256);
  assert.equal(metadata.version, '0.5.1');
  assert.equal(metadata.fileCount, 34);
});

test('a clean rebuild reproduces the exact same package bytes and manifest hash', t => {
  const home = fixture(t);
  const first = buildHandoffRelease({ baselineDirectory: BASELINE_DIRECTORY, outputDirectory: join(home, 'first') });
  const second = buildHandoffRelease({ baselineDirectory: BASELINE_DIRECTORY, outputDirectory: join(home, 'second') });
  assert.equal(first.manifestSha256, second.manifestSha256);
  assert.equal(first.manifestSha256.length, 64);
  for (const name of listFiles(first.directory)) {
    assert.deepEqual(readFileSync(join(first.directory, name)), readFileSync(join(second.directory, name)), `${name} must reproduce byte for byte`);
  }
});

test('the build refuses a tampered baseline and never creates the output', t => {
  const home = fixture(t);
  const tampered = join(home, 'tampered-baseline');
  cpSync(BASELINE_DIRECTORY, tampered, { recursive: true });
  appendFileSync(join(tampered, 'dist/assignments.js'), ' ');
  const refused = join(home, 'refused');
  assert.throws(() => buildHandoffRelease({ baselineDirectory: tampered, outputDirectory: refused }), /does not match the release manifest/);
  assert(!existsSync(refused));
});

test('the build never overwrites an existing output directory or file', t => {
  const home = fixture(t);
  const existing = join(home, 'existing');
  mkdirSync(existing);
  writeFileSync(join(existing, 'keep'), 'unchanged');
  assert.throws(() => buildHandoffRelease({ baselineDirectory: BASELINE_DIRECTORY, outputDirectory: existing }), { code: 'EEXIST' });
  assert.deepEqual(readdirSync(existing), ['keep']);
  assert.equal(readFileSync(join(existing, 'keep'), 'utf8'), 'unchanged');
});

test('an aliased output parent is refused before creating any files at its target', t => {
  const home = fixture(t);
  const target = join(home, 'target'), alias = join(home, 'alias');
  mkdirSync(target);
  symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => buildHandoffRelease({ baselineDirectory: BASELINE_DIRECTORY, outputDirectory: join(alias, 'out') }), /output parent/i);
  assert.deepEqual(readdirSync(target), []);
});

test('the build rejects missing or malformed arguments without side effects', t => {
  const home = fixture(t);
  for (const bad of [undefined, {}, { baselineDirectory: BASELINE_DIRECTORY }, { baselineDirectory: '', outputDirectory: join(home, 'out') },
    { baselineDirectory: BASELINE_DIRECTORY, outputDirectory: '  ' }]) {
    assert.throws(() => buildHandoffRelease(bad), TypeError);
  }
  assert.throws(() => inspectHandoffPackage(''), TypeError);
  assert.throws(() => inspectHandoffPackage(BASELINE_DIRECTORY, 'not-a-digest'), TypeError);
  assert(!existsSync(join(home, 'out')));
});

test('inspectHandoffPackage rejects tampered files, extras and wrong digests, read-only', t => {
  const home = fixture(t);
  const built = buildHandoffRelease({ baselineDirectory: BASELINE_DIRECTORY, outputDirectory: join(home, 'built') });
  const copy = join(home, 'copy');
  cpSync(built.directory, copy, { recursive: true });
  const original = readFileSync(join(copy, 'dist/crew-board.js'));

  // A tampered packaged file no longer matches its manifest entry.
  appendFileSync(join(copy, 'dist/crew-board.js'), ' ');
  assert.throws(() => inspectHandoffPackage(copy, built.manifestSha256), /does not match the release manifest/);
  writeFileSync(join(copy, 'dist/crew-board.js'), original);

  // An extra file breaks the exact inventory.
  writeFileSync(join(copy, 'extra.txt'), 'x');
  assert.throws(() => inspectHandoffPackage(copy, built.manifestSha256), /unexpected extra file/);
  rmSync(join(copy, 'extra.txt'));

  // A wrong expected digest is refused.
  assert.throws(() => inspectHandoffPackage(copy, 'f'.repeat(64)), /does not match the expected/);

  // A junction inside the package is rejected whatever the walk classifies
  // it as (link, extra directory or extra file); it never verifies.
  const junctionTarget = join(home, 'junction-target');
  mkdirSync(junctionTarget);
  symlinkSync(junctionTarget, join(copy, 'linked-directory'), 'junction');
  try {
    assert.throws(() => inspectHandoffPackage(copy, built.manifestSha256), /link|inventory|unexpected extra/);
  } finally {
    rmSync(join(copy, 'linked-directory'), { force: true });
  }
  assert.doesNotThrow(() => inspectHandoffPackage(copy, built.manifestSha256));

  // Inspection is read-only: after all checks the bytes are untouched.
  const before = listFiles(copy).map(name => createHash('sha256').update(readFileSync(join(copy, name))).digest('hex'));
  const metadata = inspectHandoffPackage(copy, built.manifestSha256);
  assert.equal(metadata.manifestSha256, built.manifestSha256);
  const after = listFiles(copy).map(name => createHash('sha256').update(readFileSync(join(copy, name))).digest('hex'));
  assert.deepEqual(after, before);
});

test('the CLI prints exactly one JSON object with the next package hash', t => {
  const home = fixture(t);
  const output = join(home, 'cli-output');
  const stdout = execFileSync(process.execPath, [SCRIPT_PATH, BASELINE_DIRECTORY, output], { maxBuffer: 16 * 1024 * 1024 });
  const text = stdout.toString('utf8');
  assert.ok(text.endsWith('\n'), 'the CLI must end with one newline');
  assert.equal(text.indexOf('\n'), text.length - 1, 'the CLI must print exactly one line');
  const parsed = JSON.parse(text);
  assert.deepEqual(Object.keys(parsed).sort(), ['directory', 'manifestSha256']);
  assert.equal(parsed.directory, resolve(output));
  const api = buildHandoffRelease({ baselineDirectory: BASELINE_DIRECTORY, outputDirectory: join(home, 'api-output') });
  assert.equal(parsed.manifestSha256, api.manifestSha256);
});

test('the CLI usage error stays on stderr and creates nothing', t => {
  const home = fixture(t);
  const result = spawnSync(process.execPath, [SCRIPT_PATH, BASELINE_DIRECTORY], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Usage: node scripts\/build-session-crew-handoff-release\.mjs/);
  assert(!existsSync(join(home, 'anything')));
  assert.equal(spawnSync(process.execPath, [CLI_SCRIPT, BASELINE_DIRECTORY, join(home, 'rel')], { cwd: root }).status, 0, 'the documented CLI invocation from the repository root works');
});

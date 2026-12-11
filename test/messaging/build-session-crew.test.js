import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { assertRunReleaseBoundary, buildSessionCrew } from '../../scripts/build-session-crew.mjs';

function fixture(t) {
  const temp = join(process.env.LOCALAPPDATA || tmpdir(), ...(process.env.LOCALAPPDATA ? ['Temp', 'opencode'] : ['opencode']));
  mkdirSync(temp, { recursive: true });
  const dir = mkdtempSync(join(temp, 'session-crew-build-'));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
}

test('0.3.x release boundary rejects either half of the run workflow in a hotfix', () => {
  const legacy = new Map([['dist/assignments.js', Buffer.from('export const assignments = {}')]]);
  const separateModule = new Map([...legacy, ['dist/crew-runs.js', Buffer.from('export const runs = {}')]]);
  const runPolicyOnly = new Map([...legacy, ['dist/run-mode.js', Buffer.from('export const mode = {}')]]);
  const adapterOnly = new Map([['dist/assignments.js', Buffer.from('export const runAdapter = {}')]]);
  assert.doesNotThrow(() => assertRunReleaseBoundary('0.3.2', legacy));
  for (const contents of [separateModule, runPolicyOnly, adapterOnly]) {
    assert.throws(() => assertRunReleaseBoundary('0.3.2', contents), /0\.3\.x package cannot ship run code/);
    assert.doesNotThrow(() => assertRunReleaseBoundary('0.4.0-dev', contents));
  }
});

test('core build is relocatable and manifest authenticates every generated file', async t => {
  const home = fixture(t);
  const a = buildSessionCrew(join(home, 'copy-A'), { coreOnly: true });
  const b = buildSessionCrew(join(home, 'copy-B'), { coreOnly: true });
  assert.deepEqual(a.manifest, b.manifest);
  const list = readdirSync(a.directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name).slice(a.directory.length + 1).replaceAll('\\', '/')).sort();
  assert.deepEqual(list, [...a.manifest.files.map(f => f.path), 'session-crew-manifest.json'].sort());
  for (const entry of a.manifest.files) {
    const bytes = readFileSync(join(a.directory, entry.path));
    assert.equal(bytes.length, entry.bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256);
  }
  const plugin = await import(pathToFileURL(join(a.directory, 'index.js')).href);
  assert.equal(plugin.default.id, 'opencode-session-link');
  assert.equal(typeof plugin.default.setup, 'function');
  assert.equal(a.manifest.profile, 'core-qualification');
  assert(!list.some(name => name.endsWith('.db') || name.endsWith('.patch')));
});

test('building never overwrites an existing directory or file', t => {
  const home = fixture(t);
  const sentinel = join(home, 'sentinel');
  writeFileSync(sentinel, 'unchanged');
  assert.throws(() => buildSessionCrew(home, { coreOnly: true }), { code: 'EEXIST' });
  assert.throws(() => buildSessionCrew(sentinel, { coreOnly: true }), { code: 'EEXIST' });
  assert.deepEqual(readdirSync(home), ['sentinel']);
  assert.equal(readFileSync(sentinel, 'utf8'), 'unchanged');
});

test('older profiles cannot include production grant code or the offline signer', t => {
  const home = fixture(t);
  for (const [name, options] of Object.entries({
    core: { coreOnly: true }, development: {}, activation: { activation: true },
    privateCutover: { supervisionCutover: true }, stage: { supervisionStage: true },
  })) {
    const { manifest } = buildSessionCrew(join(home, name), options);
    assert(!manifest.files.some(f => /(?:\/supervision\/(?:authority|author-plan|grant|grant-file|production-permit|production-host)\.js$|sign-grant)/.test(f.path)),
      `${name} must not ship the production opt-in code`);
  }
});

test('a new core helper cannot enter a package without a package-boundary review', async t => {
  const home = fixture(t), clone = join(home, 'source'), scripts = join(clone, 'scripts');
  mkdirSync(scripts, { recursive: true });
  for (const file of ['package.json', 'LICENSE', 'docs/session-crew-package.md', 'scripts/build-session-crew.mjs', 'src/messaging']) {
    cpSync(new URL(`../../${file}`, import.meta.url), join(clone, file), { recursive: true });
  }
  const { buildSessionCrew: build } = await import(pathToFileURL(join(scripts, 'build-session-crew.mjs')).href);
  build(join(home, 'control'), { coreOnly: true });
  writeFileSync(join(clone, 'src', 'messaging', 'new-private-helper.js'), 'export const synthetic = true;\n');
  const out = join(home, 'must-not-create');
  assert.throws(() => build(out, { coreOnly: true }), /Review the package allowlist/);
  assert(!existsSync(out));
});

test('the source-only playbook library is not shipped by any existing profile', t => {
  const home = fixture(t);
  const playbooks = new URL('../../src/messaging/playbooks/', import.meta.url);
  // Ensure this remains a positive integration check once the modules land,
  // not an assertion that succeeds only because nothing exists to include.
  for (const module of ['definitions.js', 'library.js']) assert(existsSync(new URL(module, playbooks)), module);
  for (const [name, options] of Object.entries({
    core: { coreOnly: true }, development: {}, activation: { activation: true },
    oldCandidate: { supervisionCutover: true }, stage: { supervisionStage: true }, production: { supervisionRelease: true },
  })) {
    const { manifest } = buildSessionCrew(join(home, name), options);
    assert(!manifest.files.some(file => /(?:^|\/)playbooks(?:\/|$)/.test(file.path)), `${name} must not ship playbooks`);
  }
});

test('release either contains both self-contained client assets or refuses incomplete sources', async t => {
  const home = fixture(t);
  const target = join(home, 'release');
  const gui = new URL('../../src/messaging/gui-experimental.cjs', import.meta.url);
  const skill = new URL('../../skills/session-link-manager/SKILL.md', import.meta.url);
  if (!existsSync(gui) || !existsSync(skill)) {
    assert.throws(() => buildSessionCrew(target), /Release sources are incomplete/);
    assert(!existsSync(target));
    return;
  }
  const release = buildSessionCrew(target);
  const meta = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'));
  assert.equal(release.manifest.profile, 'release');
  assert.equal(meta.exports['./gui-experimental'], './gui-experimental.cjs');
  assert.deepEqual(readFileSync(join(target, 'gui-experimental.cjs')), readFileSync(gui));
  assert.deepEqual(readFileSync(join(target, 'skills/session-link-manager/SKILL.md')), readFileSync(skill));
  assert.equal(meta.dependencies, undefined);

  const prior = process.env.SESSION_LINK_DATA_DIR;
  process.env.SESSION_LINK_DATA_DIR = join(home, 'mailbox');
  let loaded;
  try { loaded = await import(pathToFileURL(join(target, 'index.js')).href); }
  finally { if (prior === undefined) delete process.env.SESSION_LINK_DATA_DIR; else process.env.SESSION_LINK_DATA_DIR = prior; }
  const names = new Set();
  const dispose = await loaded.setup({
    location: { directory: home }, session: { hook() {} },
    tool: { transform(edit) { edit({ add(tool) { assert(!names.has(tool.name)); names.add(tool.name); } }); } },
  });
  try {
    const text = readFileSync(skill, 'utf8');
    assert.match(text, /^---\r?\nname: session-link-manager\r?\n/);
    const documented = [...text.matchAll(/`(session_link_[a-z_]+)`/g)].map(match => match[1]).filter(name => name !== 'session_link_');
    assert(new Set(documented).size >= 14);
    assert.equal(names.size, 22);
    assert(names.has('session_link_assignments'));
    assert(names.has('session_link_run_start') && names.has('session_link_run') && names.has('session_link_runs'));
    for (const name of documented) assert(names.has(name), `Portable skill refers to unregistered ${name}`);
  } finally { await dispose(); }
});

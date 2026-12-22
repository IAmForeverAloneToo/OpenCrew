import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { buildOpenCrew } from '../../scripts/build-opencrew.mjs';

function fixture(t) {
  const temp = join(process.env.LOCALAPPDATA || tmpdir(), ...(process.env.LOCALAPPDATA ? ['Temp', 'opencode'] : ['opencode']));
  mkdirSync(temp, { recursive: true });
  const dir = mkdtempSync(join(temp, 'opencrew-build-'));
  t.after(() => rmSync(dir, { recursive: true, maxRetries: 10 }));
  return dir;
}

test('core build is relocatable and manifest authenticates every generated file', async t => {
  const home = fixture(t);
  const a = buildOpenCrew(join(home, 'copy-A'), { coreOnly: true });
  const b = buildOpenCrew(join(home, 'copy-B'), { coreOnly: true });
  assert.deepEqual(a.manifest, b.manifest);
  const list = readdirSync(a.directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name).slice(a.directory.length + 1).replaceAll('\\', '/')).sort();
  assert.deepEqual(list, [...a.manifest.files.map(f => f.path), 'opencrew-manifest.json'].sort());
  for (const entry of a.manifest.files) {
    const bytes = readFileSync(join(a.directory, entry.path));
    assert.equal(bytes.length, entry.bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256);
  }
  const plugin = await import(pathToFileURL(join(a.directory, 'index.js')).href);
  assert.equal(plugin.default.id, 'opencrew');
  assert.equal(typeof plugin.default.setup, 'function');
  assert.equal(a.manifest.profile, 'core-qualification');
  assert(!list.some(name => name.endsWith('.db') || name.endsWith('.patch')));
});

test('building never overwrites an existing directory or file', t => {
  const home = fixture(t);
  const sentinel = join(home, 'sentinel');
  writeFileSync(sentinel, 'unchanged');
  assert.throws(() => buildOpenCrew(home, { coreOnly: true }), { code: 'EEXIST' });
  assert.throws(() => buildOpenCrew(sentinel, { coreOnly: true }), { code: 'EEXIST' });
  assert.deepEqual(readdirSync(home), ['sentinel']);
  assert.equal(readFileSync(sentinel, 'utf8'), 'unchanged');
});

test('no profile ships production grant code or the offline signer', t => {
  const home = fixture(t);
  for (const [name, options] of Object.entries({
    core: { coreOnly: true }, release: {}, stage: { supervisionStage: true },
  })) {
    const { manifest } = buildOpenCrew(join(home, name), options);
    assert(!manifest.files.some(f => /(?:\/supervision\/(?:authority|author-plan|grant|grant-file|production-permit|production-host)\.js$|sign-grant)/.test(f.path)),
      `${name} must not ship the production opt-in code`);
  }
});

test('a new core helper cannot enter a package without a package-boundary review', async t => {
  const home = fixture(t), clone = join(home, 'source'), scripts = join(clone, 'scripts');
  mkdirSync(scripts, { recursive: true });
  for (const file of ['package.json', 'LICENSE', 'docs/plugin-readme.md', 'scripts/build-opencrew.mjs', 'src/messaging']) {
    cpSync(new URL(`../../${file}`, import.meta.url), join(clone, file), { recursive: true });
  }
  const { buildOpenCrew: build } = await import(pathToFileURL(join(scripts, 'build-opencrew.mjs')).href);
  build(join(home, 'control'), { coreOnly: true });
  writeFileSync(join(clone, 'src', 'messaging', 'new-private-helper.js'), 'export const synthetic = true;\n');
  const out = join(home, 'must-not-create');
  assert.throws(() => build(out, { coreOnly: true }), /Review the package allowlist/);
  assert(!existsSync(out));
});

test('every profile ships the organization module and no stage-only folders', t => {
  const home = fixture(t);
  for (const [name, options] of Object.entries({
    core: { coreOnly: true }, release: {}, stage: { supervisionStage: true },
  })) {
    const { manifest } = buildOpenCrew(join(home, name), options);
    assert(manifest.files.some(file => file.path === 'dist/organization.js'), `${name} must ship the organization module`);
    assert(!manifest.files.some(file => /(?:^|\/)(?:playbooks|organization)\//.test(file.path)), `${name} must not ship stage-only folders`);
  }
});

test('the retired 0.4 and 0.5 build lanes are gone', t => {
  const home = fixture(t);
  const { manifest } = buildOpenCrew(join(home, 'release'));
  assert.equal(manifest.profile, 'release');
  assert(!manifest.files.some(file => /activation|supervision-release|production-permit/.test(file.path)));
  // Old flags are not silently accepted as a different profile.
  for (const flag of ['activation', 'supervisionCutover', 'supervisionRelease']) {
    assert.equal(buildOpenCrew(join(home, flag), { [flag]: true }).manifest.profile, 'release');
  }
});

test('release either contains both self-contained client assets or refuses incomplete sources', async t => {
  const home = fixture(t);
  const target = join(home, 'release');
  const gui = new URL('../../src/messaging/gui-experimental.cjs', import.meta.url);
  const skill = new URL('../../skills/opencrew-manager/SKILL.md', import.meta.url);
  if (!existsSync(gui) || !existsSync(skill)) {
    assert.throws(() => buildOpenCrew(target), /Release sources are incomplete/);
    assert(!existsSync(target));
    return;
  }
  const release = buildOpenCrew(target);
  const meta = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'));
  assert.equal(release.manifest.profile, 'release');
  assert.equal(meta.exports['./gui-experimental'], './gui-experimental.cjs');
  assert.deepEqual(readFileSync(join(target, 'gui-experimental.cjs')), readFileSync(gui));
  assert.match(readFileSync(join(target, 'FONTS-LICENSE.md'), 'utf8'), /SIL OPEN FONT LICENSE Version 1\.1/, 'the embedded fonts\' license ships with the panel');
  assert.deepEqual(readFileSync(join(target, 'skills/opencrew-manager/SKILL.md')), readFileSync(skill));
  assert.deepEqual(readFileSync(join(target, 'skills/opencrew-messaging/SKILL.md')),
    readFileSync(new URL('../../skills/opencrew-messaging/SKILL.md', import.meta.url)));
  // Every reference file that SKILL.md links ships beside it.
  const skillText = readFileSync(skill, 'utf8');
  const linked = [...skillText.matchAll(/\]\((references\/[a-z-]+\.md)\)/g)].map(match => match[1]);
  assert(linked.length >= 2, 'SKILL.md links its reference files');
  for (const name of linked) {
    assert.deepEqual(readFileSync(join(target, 'skills/opencrew-manager', name)), readFileSync(new URL(name, skill)), name);
    assert(release.manifest.files.some(file => file.path === `skills/opencrew-manager/${name}`), `${name} is in the manifest`);
  }
  assert.equal(meta.dependencies, undefined);

  const prior = process.env.OPENCREW_DATA_DIR;
  process.env.OPENCREW_DATA_DIR = join(home, 'mailbox');
  let loaded;
  try { loaded = await import(pathToFileURL(join(target, 'index.js')).href); }
  finally { if (prior === undefined) delete process.env.OPENCREW_DATA_DIR; else process.env.OPENCREW_DATA_DIR = prior; }
  const names = new Set();
  const dispose = await loaded.setup({
    location: { directory: home }, session: { hook() {} },
    tool: { transform(edit) { edit({ add(tool) { assert(!names.has(tool.name)); names.add(tool.name); } }); } },
  });
  try {
    const text = readFileSync(skill, 'utf8');
    assert.match(text, /^---\r?\nname: opencrew-manager\r?\n/);
    // Tools named in SKILL.md or its reference files must all be registered.
    const allText = [text, ...readdirSync(new URL('references/', skill)).map(name => readFileSync(new URL(`references/${name}`, skill), 'utf8'))].join('\n');
    const documented = [...allText.matchAll(/`(opencrew_[a-z_]+)`/g)].map(match => match[1]).filter(name => name !== 'opencrew_');
    assert(new Set(documented).size >= 14);
    assert.equal(names.size, 27);
    for (const name of ["opencrew_goal", "opencrew_queue", "opencrew_budget", "opencrew_notes"]) assert(names.has(name), name);
    assert(names.has('opencrew_assignments'));
    assert(names.has('opencrew_run_start') && names.has('opencrew_run') && names.has('opencrew_runs'));
    for (const name of documented) assert(names.has(name), `Portable skill refers to unregistered ${name}`);
  } finally { await dispose(); }
});

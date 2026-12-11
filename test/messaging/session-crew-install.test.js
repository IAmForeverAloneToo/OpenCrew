// Synthetic release-operations tests. Every tree lives under Temp/opencode;
// no live plugin, config, mailbox database or native host is touched.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { applyRelease, preflightRelease, REQUIRED_PROOF_CHECKS, rollbackRelease } from '../../scripts/session-crew-install.mjs';
import { buildV1ReleaseFixture } from './fixtures/crew-v1-package.mjs';

const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const shaText = text => createHash('sha256').update(text).digest('hex');
const json = value => `${JSON.stringify(value, null, 2)}\n`;

function tempRoot(label) {
  const base = path.join(process.env.LOCALAPPDATA ?? process.env.TEMP, 'Temp', 'opencode');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, `sl-crew-install-${label}-`));
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function filesUnder(root) {
  const map = new Map();
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else map.set(rel, sha(full));
    }
  };
  walk(root, '');
  return map;
}

function makeCase(t, overrides = {}) {
  const root = tempRoot(overrides.label ?? 'case');
  const packageDir = path.join(root, 'package');
  const liveDir = path.join(root, 'live');
  const backupRoot = path.join(root, 'backups');
  const proofPath = path.join(root, 'proof.json');
  const baselinePath = path.join(root, 'baseline.json');
  const skillPath = path.join(root, 'skills', 'session-link-manager', 'SKILL.md');
  const configPath = path.join(root, 'config', 'opencode.jsonc');
  const dbPath = path.join(root, 'db', 'mailbox.db');

  const packageFiles = overrides.packageFiles ?? {
    'index.js': 'export { default } from "./dist/index.js";\n',
    'package.json': json({ name: 'opencode-session-link', version: overrides.version ?? '0.3.0', type: 'module' }),
    'dist/index.js': '// new index\n',
    'dist/requests.js': '// new requests\n',
    'dist/new.js': '// new module\n',
  };
  const manifest = {
    displayName: 'Session Crew', pluginID: 'opencode-session-link',
    version: overrides.version ?? '0.3.0', profile: 'release',
    schemaVersion: overrides.schemaVersion ?? 1,
    mailboxSchemaVersion: overrides.mailboxSchemaVersion ?? 1,
    ...(overrides.schemaAdditive === undefined ? {} : { schemaAdditive: overrides.schemaAdditive }),
    files: [],
  };
  for (const [rel, content] of Object.entries(packageFiles)) {
    writeFile(path.join(packageDir, rel), content);
    manifest.files.push({ path: rel, sha256: shaText(content), bytes: Buffer.byteLength(content) });
  }
  if (overrides.withSkill !== false) {
    const skill = overrides.skillContent ?? '# Session Crew skill v2\n';
    writeFile(path.join(packageDir, 'skills/session-link-manager/SKILL.md'), skill);
    manifest.files.push({ path: 'skills/session-link-manager/SKILL.md', sha256: shaText(skill), bytes: Buffer.byteLength(skill) });
  }
  writeFile(path.join(packageDir, 'session-crew-manifest.json'), json(manifest));

  const baselineFiles = overrides.baselineFiles ?? {
    'index.js': 'export { default } from "./dist/index.js";\n// old\n',
    'package.json': json({ name: 'opencode-session-link', version: '0.2.1', type: 'module' }),
    'dist/index.js': '// old index\n',
    'dist/requests.js': '// old requests\n',
    'dist/index.js.bak-pre-audit-20261118': '// preserved legacy backup one\n',
    'dist/index.js.bak-pre-round2-20261118': '// preserved legacy backup two\n',
  };
  const baseline = [];
  for (const [rel, content] of Object.entries(baselineFiles)) {
    writeFile(path.join(liveDir, rel), content);
    baseline.push({ path: rel, sha: shaText(content) });
  }
  const oldManifest = json({ displayName: 'Session Crew', pluginID: 'opencode-session-link', version: '0.2.1', profile: 'release', files: [] });
  writeFile(path.join(liveDir, 'session-crew-manifest.json'), oldManifest);
  writeFile(configPath, '// unrelated config sentinel\n{ "plugin": ["file:///kept"] }\n');
  writeFile(dbPath, 'synthetic-db-sentinel-bytes');
  fs.writeFileSync(baselinePath, overrides.baselineRaw ?? json(baseline));

  if (overrides.skillBaseline === 'create') {
    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.rmSync(skillPath, { force: true });
  } else if (overrides.skillBaseline !== 'none') {
    writeFile(skillPath, overrides.skillBaselineContent ?? '# Session Crew skill v1\n');
  }

  const proof = {
    installed: false, complete: true,
    manifestSha256: sha(path.join(packageDir, 'session-crew-manifest.json')),
    packageVersion: manifest.version, hostVersion: '2.2.5', pid: 4242,
    checks: [...REQUIRED_PROOF_CHECKS],
    cleanupErrors: [], ...overrides.proof,
  };
  writeFile(proofPath, json(proof));

  const c = {
    root, packageDir, liveDir, backupRoot, proofPath, baselinePath, skillPath, configPath, dbPath,
    oldManifestSha: shaText(oldManifest), manifest, baseline, proof,
    sentinels: { config: sha(configPath), db: sha(dbPath) },
    options: () => ({
      packageDir, liveDir, baselinePath, proofPath, backupRoot,
      hostPid: 4242, hostVersion: '2.2.5',
      skillPath: overrides.skillBaseline === 'none' ? undefined : skillPath,
      skillBaseline: overrides.skillBaseline === 'create' ? 'absent'
        : overrides.skillBaseline === 'none' ? undefined
          : shaText(overrides.skillBaselineContent ?? '# Session Crew skill v1\n'),
    }),
    liveHashes: () => filesUnder(liveDir),
    baselineHashes: () => new Map(baseline.map(entry => [entry.path, entry.sha])),
    assertSentinels: () => {
      assert.equal(sha(configPath), c.sentinels.config, 'config sentinel changed');
      assert.equal(sha(dbPath), c.sentinels.db, 'database sentinel changed');
    },
    rewriteProof: patch => { Object.assign(proof, patch); fs.writeFileSync(proofPath, json(proof)); },
    rewriteManifest: mutate => { mutate(manifest); fs.writeFileSync(path.join(packageDir, 'session-crew-manifest.json'), json(manifest)); },
  };
  t.after(() => {
    for (let attempt = 0; attempt < 5; attempt++) {
      try { fs.rmSync(root, { recursive: true, force: true }); break; }
      catch (error) { if (attempt === 4) throw error; }
    }
  });
  return c;
}

test('preflight is read-only and reports exact managed files, extras and proof binding', t => {
  const c = makeCase(t, { label: 'preflight' });
  const before = c.liveHashes();
  const result = preflightRelease(c.options());
  assert.equal(result.ok, true);
  assert.equal(result.packageVersion, '0.3.0');
  assert.deepEqual(result.preservedExtras.sort(), [
    'dist/index.js.bak-pre-audit-20261118',
    'dist/index.js.bak-pre-round2-20261118',
  ]);
  assert.ok(result.added.includes('dist/new.js'));
  assert.ok(result.replaced.includes('dist/requests.js'));
  assert.equal(result.host.checks, 24);
  assert.deepEqual([...c.liveHashes()], [...before]);
  assert.equal(fs.existsSync(c.backupRoot), false, 'preflight must not create the backup root');
  c.assertSentinels();
});

test('apply installs exact package bytes, preserves legacy and unmanaged extras, and records a durable receipt', t => {
  const c = makeCase(t, { label: 'apply' });
  const before = c.liveHashes();
  const result = applyRelease(c.options());
  assert.equal(result.receipt.status, 'applied');
  assert.equal(result.receipt.databaseWrites, false);
  assert.ok(result.receipt.applied.includes('dist/requests.js'));
  assert.ok(!result.receipt.applied.some(rel => rel.includes('.bak-')), 'extras are never claimed as package entries');
  assert.deepEqual(result.receipt.preservedExtras.sort(), [
    'dist/index.js.bak-pre-audit-20261118',
    'dist/index.js.bak-pre-round2-20261118',
  ]);
  for (const entry of c.manifest.files) {
    assert.equal(sha(path.join(c.liveDir, entry.path)), entry.sha256, entry.path);
  }
  for (const rel of ['dist/index.js.bak-pre-audit-20261118', 'dist/index.js.bak-pre-round2-20261118']) {
    assert.equal(c.liveHashes().get(rel), before.get(rel), `${rel} must be byte-identical`);
  }
  assert.ok(fs.existsSync(path.join(result.backupDir, 'backup-manifest.json')));
  assert.ok(fs.existsSync(path.join(result.backupDir, 'install-receipt.json')));
  c.assertSentinels();
});

test('proof binding refuses wrong manifest hash, version, host, pid, completeness, checks or cleanup', t => {
  const cases = [
    [{ manifestSha256: '0'.repeat(64) }, /manifest SHA-256/i],
    [{ packageVersion: '9.9.9' }, /package version/i],
    [{ hostVersion: '2.2.4' }, /host version/i],
    [{ pid: 1111 }, /host PID/i],
    [{ installed: true }, /staged/i],
    [{ complete: false }, /complete=true/i],
    [{ checks: REQUIRED_PROOF_CHECKS.slice(0, 23) }, /exactly 24/i],
    [{ checks: [...REQUIRED_PROOF_CHECKS.slice(0, 23), REQUIRED_PROOF_CHECKS[0]] }, /unique/i],
    [{ checks: [...REQUIRED_PROOF_CHECKS.slice(0, 23), 'fake check'] }, /do not match the required release labels/i],
    [{ cleanupErrors: ['x'] }, /cleanupErrors/i],
  ];
  for (const [patch, pattern] of cases) {
    const c = makeCase(t, { label: 'proof' });
    c.rewriteProof(patch);
    assert.throws(() => preflightRelease(c.options()), pattern);
    assert.equal(fs.existsSync(c.backupRoot), false);
    c.assertSentinels();
  }
});

test('package and baseline integrity failures refuse before any write', t => {
  {
    const c = makeCase(t, { label: 'pkg-hash' });
    fs.writeFileSync(path.join(c.packageDir, 'dist/requests.js'), 'tampered');
    assert.throws(() => preflightRelease(c.options()), /package file hash mismatch/i);
    assert.equal(fs.existsSync(c.backupRoot), false);
  }
  {
    const c = makeCase(t, { label: 'pkg-extra' });
    writeFile(path.join(c.packageDir, 'dist/unlisted.js'), 'unlisted');
    assert.throws(() => preflightRelease(c.options()), /unmanifested file/i);
  }
  {
    const c = makeCase(t, { label: 'pkg-traversal' });
    c.rewriteManifest(manifest => { manifest.files[0].path = '../escape.js'; });
    assert.throws(() => preflightRelease(c.options()), /must not contain|relative/i);
  }
  {
    const c = makeCase(t, { label: 'baseline-drift' });
    fs.writeFileSync(path.join(c.liveDir, 'dist/requests.js'), 'drifted');
    assert.throws(() => preflightRelease(c.options()), /drifted/i);
    assert.equal(fs.existsSync(c.backupRoot), false);
  }
  {
    const c = makeCase(t, { label: 'baseline-bom' });
    fs.writeFileSync(c.baselinePath, '\uFEFF' + json(c.baseline));
    assert.equal(preflightRelease(c.options()).ok, true);
  }
});

test('schema gates are limited to supported additive mailbox transitions and never write a database', t => {
  {
    const c = makeCase(t, { label: 'schema-additive', schemaVersion: 1, mailboxSchemaVersion: 1 });
    const result = preflightRelease(c.options());
    assert.equal(result.schema.supportedAdditive, true);
    assert.equal(result.schema.databaseWrites, false);
    assert.match(result.schema.warning, /never opens or rewrites/i);
  }
  {
    const c = makeCase(t, { label: 'schema-unsupported', schemaVersion: 2, mailboxSchemaVersion: 2 });
    assert.throws(() => preflightRelease(c.options()), /unsupported schema transition/i);
  }
  {
    const c = makeCase(t, { label: 'schema-downgrade' });
    fs.writeFileSync(c.baselinePath, json({ schemaVersion: 2, mailboxSchemaVersion: 2, files: c.baseline }));
    assert.throws(() => preflightRelease(c.options()), /unsupported schema transition/i);
  }
});

test('a live swap failure restores the baseline and preserves extras', t => {
  const c = makeCase(t, { label: 'apply-fail' });
  const before = c.liveHashes();
  let failed = false;
  const options = { ...c.options(), hooks: { beforeRename: () => { if (!failed) { failed = true; throw new Error('SYNTHETIC swap failure'); } } } };
  assert.throws(() => applyRelease(options), /SYNTHETIC swap failure/);
  assert.deepEqual(c.liveHashes(), before);
  const receipts = fs.readdirSync(c.backupRoot).flatMap(id => fs.readdirSync(path.join(c.backupRoot, id))
    .filter(name => name === 'install-receipt.json')
    .map(name => JSON.parse(fs.readFileSync(path.join(c.backupRoot, id, name), 'utf8'))));
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].status, 'rolled_back');
  c.assertSentinels();
});

test('rollback restores exact baseline bytes, removes added files, and preserves extras', t => {
  const c = makeCase(t, { label: 'rollback' });
  const baseline = c.baselineHashes();
  const extras = new Map([...c.liveHashes()].filter(([rel]) => rel.includes('.bak-')));
  const applied = applyRelease(c.options());
  assert.equal(applied.receipt.status, 'applied');
  const result = rollbackRelease({ backupDir: applied.backupDir });
  assert.equal(result.receipt.status, 'restored');
  assert.equal(result.receipt.databaseWrites, false);
  for (const [rel, hash] of baseline) assert.equal(sha(path.join(c.liveDir, rel)), hash, rel);
  assert.equal(sha(path.join(c.liveDir, 'session-crew-manifest.json')), c.oldManifestSha, 'old manifest restored');
  assert.equal(fs.existsSync(path.join(c.liveDir, 'dist/new.js')), false);
  for (const [rel, hash] of extras) assert.equal(c.liveHashes().get(rel), hash, rel);
  c.assertSentinels();
});

test('rollback refuses drift and writes no rollback receipt', t => {
  const c = makeCase(t, { label: 'rollback-drift' });
  const applied = applyRelease(c.options());
  fs.appendFileSync(path.join(c.liveDir, 'dist/requests.js'), '// user edit');
  const before = c.liveHashes();
  assert.throws(() => rollbackRelease({ backupDir: applied.backupDir }), /drifted/i);
  assert.deepEqual(c.liveHashes(), before);
  assert.equal(fs.existsSync(path.join(applied.backupDir, 'rollback-receipt.json')), false);
});

test('a restore failure is recorded as incomplete and keeps the backup', t => {
  const c = makeCase(t, { label: 'rollback-fail' });
  const applied = applyRelease(c.options());
  let failed = false;
  assert.throws(() => rollbackRelease({
    backupDir: applied.backupDir,
    hooks: { beforeRestore: () => { if (!failed) { failed = true; throw new Error('SYNTHETIC restore failure'); } } },
  }), /SYNTHETIC restore failure/);
  const receipt = JSON.parse(fs.readFileSync(path.join(applied.backupDir, 'rollback-receipt.json'), 'utf8'));
  assert.equal(receipt.status, 'restore_incomplete');
  assert.ok(fs.existsSync(path.join(applied.backupDir, 'backup-manifest.json')));
});

test('skill update requires the exact tracked baseline and rollback restores it', t => {
  const c = makeCase(t, { label: 'skill-update' });
  const oldSkill = fs.readFileSync(c.skillPath, 'utf8');
  const preflight = preflightRelease(c.options());
  assert.equal(preflight.skill.action, 'update');
  const applied = applyRelease(c.options());
  assert.equal(fs.readFileSync(c.skillPath, 'utf8'), '# Session Crew skill v2\n');
  rollbackRelease({ backupDir: applied.backupDir });
  assert.equal(fs.readFileSync(c.skillPath, 'utf8'), oldSkill);
  c.assertSentinels();
});

test('skill creation is opt-in only when the tracked baseline says absent, and rollback removes it', t => {
  const c = makeCase(t, { label: 'skill-create', skillBaseline: 'create' });
  assert.equal(preflightRelease(c.options()).skill.action, 'create');
  const applied = applyRelease(c.options());
  assert.ok(fs.existsSync(c.skillPath));
  rollbackRelease({ backupDir: applied.backupDir });
  assert.equal(fs.existsSync(c.skillPath), false);
});

test('skill drift or an untracked existing skill refuses before writes', t => {
  {
    const c = makeCase(t, { label: 'skill-drift' });
    fs.writeFileSync(c.skillPath, '# local edit\n');
    assert.throws(() => preflightRelease(c.options()), /skill hash does not match/i);
  }
  {
    const c = makeCase(t, { label: 'skill-untracked', skillBaseline: 'create' });
    writeFile(c.skillPath, '# user created\n');
    assert.throws(() => preflightRelease(c.options()), /baseline says absent/i);
  }
});

test('rollback refuses a backup whose schema is newer than the installed receipt', t => {
  const c = makeCase(t, { label: 'rollback-schema' });
  const applied = applyRelease(c.options());
  const backupFile = path.join(applied.backupDir, 'backup-manifest.json');
  const backup = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
  backup.schemaVersion = 9;
  fs.writeFileSync(backupFile, json(backup));
  assert.throws(() => rollbackRelease({ backupDir: applied.backupDir }), /supported additive pairs/i);
});

test('config and database sentinels survive apply and rollback', t => {
  const c = makeCase(t, { label: 'sentinels' });
  const applied = applyRelease(c.options());
  c.assertSentinels();
  rollbackRelease({ backupDir: applied.backupDir });
  c.assertSentinels();
});

test('a backup-stage failure leaves the live tree untouched', t => {
  const c = makeCase(t, { label: 'backup-fail' });
  const before = c.liveHashes();
  assert.throws(() => applyRelease({ ...c.options(), hooks: { beforeBackup: () => { throw new Error('SYNTHETIC backup failure'); } } }), /SYNTHETIC backup failure/);
  assert.deepEqual(c.liveHashes(), before);
  assert.equal(fs.existsSync(c.backupRoot), false);
});

test('an untracked live file, including a future package target, is refused before any write', t => {
  const c = makeCase(t, { label: 'untracked' });
  writeFile(path.join(c.liveDir, 'dist/new.js'), 'untracked future target');
  assert.throws(() => preflightRelease(c.options()), /untracked file/i);
  assert.equal(fs.existsSync(c.backupRoot), false);
});

test('package byte sizes are bound as strictly as hashes', t => {
  const c = makeCase(t, { label: 'bytes' });
  c.rewriteManifest(manifest => { manifest.files[0].bytes += 1; });
  assert.throws(() => preflightRelease(c.options()), /byte-size mismatch/i);
});

test('rolling back a drifted external skill is refused before any restore', t => {
  const c = makeCase(t, { label: 'rollback-skill-drift' });
  const applied = applyRelease(c.options());
  fs.writeFileSync(c.skillPath, '# edited after install\n');
  assert.throws(() => rollbackRelease({ backupDir: applied.backupDir }), /drifted/i);
  assert.equal(fs.readFileSync(c.skillPath, 'utf8'), '# edited after install\n');
  assert.equal(fs.existsSync(path.join(applied.backupDir, 'rollback-receipt.json')), false);
});

test('an interrupted run is recoverable from the append-only intent receipt', t => {
  const c = makeCase(t, { label: 'intent' });
  const applied = applyRelease(c.options());
  fs.unlinkSync(path.join(applied.backupDir, 'install-receipt.json'));
  assert.ok(fs.existsSync(path.join(applied.backupDir, 'install-intent.json')));
  const result = rollbackRelease({ backupDir: applied.backupDir });
  assert.equal(result.receipt.status, 'restored_interrupted');
  assert.equal(result.receipt.databaseRestore, false);
  for (const [rel, hash] of c.baselineHashes()) assert.equal(sha(path.join(c.liveDir, rel)), hash, rel);
  assert.equal(sha(path.join(c.liveDir, 'session-crew-manifest.json')), c.oldManifestSha);
});

test('overlapping package, live, backup and skill paths are refused', t => {
  {
    const c = makeCase(t, { label: 'overlap-backup' });
    assert.throws(() => preflightRelease({ ...c.options(), backupRoot: path.join(c.liveDir, 'backups') }), /must not overlap|separate from/i);
  }
  {
    const c = makeCase(t, { label: 'overlap-skill' });
    const insideSkill = path.join(c.liveDir, 'skills', 'session-link-manager', 'SKILL.md');
    writeFile(insideSkill, '# inside live skill\n');
    assert.throws(() => preflightRelease({ ...c.options(), skillPath: insideSkill, skillBaseline: shaText('# inside live skill\n') }), /skill path must not overlap/i);
  }
});

test('a nested junction in the live or package tree is refused', t => {
  if (process.platform !== 'win32') return;
  {
    const c = makeCase(t, { label: 'junction-live' });
    const target = path.join(c.root, 'outside');
    fs.mkdirSync(target);
    try { fs.symlinkSync(target, path.join(c.liveDir, 'linked-dir'), 'junction'); }
    catch { return; }
    assert.throws(() => preflightRelease(c.options()), /symbolic link or reparse point/i);
  }
  {
    const c = makeCase(t, { label: 'junction-package' });
    const target = path.join(c.root, 'outside');
    fs.mkdirSync(target);
    try { fs.symlinkSync(target, path.join(c.packageDir, 'linked-dir'), 'junction'); }
    catch { return; }
    assert.throws(() => preflightRelease(c.options()), /symbolic link or reparse point/i);
  }
});

test('a real built v1 package requires the renderer gate and verifies sha256 and byte sizes', async t => {
  const root = tempRoot('built');
  const built = await buildV1ReleaseFixture(root, path.join(root, 'built'));
  const manifestPath = path.join(built.directory, 'session-crew-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.ok(manifest.files.every(entry => /^[a-f0-9]{64}$/.test(entry.sha256) && Number.isInteger(entry.bytes)));
  const liveDir = path.join(root, 'live');
  fs.cpSync(built.directory, liveDir, { recursive: true });
  const baseline = manifest.files.map(entry => ({ path: entry.path, sha: entry.sha256 }));
  const extras = { 'dist/index.js.bak-pre-audit-20261118': 'legacy one', 'dist/index.js.bak-pre-round2-20261118': 'legacy two' };
  for (const [rel, content] of Object.entries(extras)) {
    writeFile(path.join(liveDir, rel), content);
    baseline.push({ path: rel, sha: shaText(content) });
  }
  // Present a genuine older byte in one managed file while keeping the real package shape.
  const requestsRel = 'dist/requests.js';
  const requestsPath = path.join(liveDir, requestsRel);
  fs.writeFileSync(requestsPath, '// older requests\n');
  baseline.find(entry => entry.path === requestsRel).sha = shaText('// older requests\n');
  const baselinePath = path.join(root, 'baseline.json');
  fs.writeFileSync(baselinePath, '\uFEFF' + json({ schemaVersion: 0, mailboxSchemaVersion: 0, files: baseline }));
  const proofPath = path.join(root, 'proof.json');
  const proof = {
    installed: false, complete: true, manifestSha256: sha(manifestPath), packageVersion: manifest.version,
    hostVersion: '2.2.5', pid: 5151, checks: [...REQUIRED_PROOF_CHECKS], cleanupErrors: [],
  };
  fs.writeFileSync(proofPath, json(proof));
  const skillBaseline = manifest.files.find(entry => entry.path === 'skills/session-link-manager/SKILL.md').sha256;
  const externalSkill = path.join(root, 'external-skills', 'session-link-manager', 'SKILL.md');
  writeFile(externalSkill, '# older external skill\n');
  const options = { packageDir: built.directory, liveDir, baselinePath, proofPath, backupRoot: path.join(root, 'backups'), hostPid: 5151, hostVersion: '2.2.5', skillPath: externalSkill, skillBaseline: shaText('# older external skill\n') };
  assert.throws(() => preflightRelease(options), /scoped renderer routing/i);
  fs.writeFileSync(proofPath, json({ ...proof, rendererRouteChecked: true }));
  assert.throws(() => preflightRelease(options), /inherited model selections/i);
  fs.writeFileSync(proofPath, json({ ...proof, rendererRouteChecked: true, modelSelectionChecked: true }));
  const preflight = preflightRelease(options);
  assert.equal(preflight.ok, true);
  assert.ok(preflight.replaced.includes(requestsRel));
  const applied = applyRelease(options);
  assert.equal(applied.receipt.status, 'applied');
  assert.equal(sha(requestsPath), manifest.files.find(entry => entry.path === requestsRel).sha256);
  for (const [rel, content] of Object.entries(extras)) assert.equal(fs.readFileSync(path.join(liveDir, rel), 'utf8'), content);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
});

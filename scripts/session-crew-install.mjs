// Independent Session Crew release operations helper.
//
// This module only reads a release package, an explicit installed baseline and
// a staged native proof, then copies files between explicit directories. It
// never opens the mailbox database, never edits OpenCode config, never restarts
// the desktop host and never calls a native API. Live use is a separate gate.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PLUGIN_ID = 'opencode-session-link';
const HOST_VERSION = '2.2.5';
const MANIFEST_NAME = 'session-crew-manifest.json';
const SKILL_REL = 'skills/session-link-manager/SKILL.md';
const PROOF_CHECKS = 24;
const SHA_RE = /^[a-f0-9]{64}$/i;

// Exact positive labels from scripts/verify-session-crew-release.mjs. A proof
// receipt is a local integrity cross-check, not a signed attestation.
export const REQUIRED_PROOF_CHECKS = Object.freeze([
  'source package hires a root session in the manager project with selected effort',
  'hire records a single native inbox mission beside the worker ledger',
  'hiring for another manager requires trusted delegation',
  'the supported mailbox schema version is recorded',
  'assignment has durable ID, attempt and admitted outbox but no worker completion claim',
  'retry of the same logical dispatch writes neither a new attempt nor a new assignment mail',
  'an unrelated session cannot claim the assignment',
  'assigned worker can acknowledge the exact attempt',
  'submission is separate from manager review',
  'manager can review the exact current submission',
  'async fan-out allocates stable distinct request IDs and returns both without waiting for answers',
  'wrong recipient cannot submit a result for another session',
  'partial multipart reply remains visibly incomplete',
  'a newly arrived part behind the cursor makes the old page explicitly stale',
  'collect returns all exact parts in declared order, without resending',
  'real desktop advertises the packaged Session Crew GUI bundle',
  'read-only panel RPC reports the actual latest assignment without its text',
  'read-only panel RPC does not resolve another location’s manager',
  'assignment discovery is scoped to its participants',
  'stored assignment report is recoverable without inbox mail and not exposed to peers',
  'only the manager closes the exact attempt, preserving existing native inbox admission',
  'late worker report after closure is retained without reopening the assignment',
  'discovery continues past a hidden child to the visible root on the same request',
  'same desktop host ran the whole qualification',
]);
const SWAP_LAST = new Set(['dist/index.js', 'package.json']);

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const shaFile = file => sha256(fs.readFileSync(file));
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const now = () => new Date().toISOString();

function readJSON(file) {
  let text = fs.readFileSync(file, 'utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return JSON.parse(text);
}

function fail(message, recommendation = 'stop') {
  const error = new Error(message);
  error.recommendation = recommendation;
  throw error;
}

function safeRelative(value, label = 'path') {
  if (typeof value !== 'string' || !value.trim()) fail(`${label} must be a non-empty relative path.`);
  const normalized = value.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.includes('\0')) {
    fail(`${label} must be relative: ${value}`);
  }
  const parts = normalized.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) fail(`${label} must not contain empty, . or .. segments: ${value}`);
  return parts.join('/');
}

function inside(root, relative) {
  const base = path.resolve(root);
  const target = path.resolve(base, ...safeRelative(relative).split('/'));
  if (target !== base && !target.startsWith(base + path.sep)) fail(`path escapes its root: ${relative}`);
  return target;
}

function assertDirectory(root, label) {
  const stat = fs.lstatSync(root);
  if (stat.isSymbolicLink()) fail(`${label} is a symbolic link or reparse point; stop and inspect the platform state.`);
  if (!stat.isDirectory()) fail(`${label} is not a directory: ${root}`);
  return path.resolve(root);
}

function inventoryTree(root, label) {
  const map = new Map();
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) fail(`symbolic link or reparse point in ${label}: ${rel}`);
      if (stat.isDirectory()) walk(full, rel);
      else if (stat.isFile()) {
        const key = rel.toLowerCase();
        if (map.has(key)) fail(`${label} contains a case-folded duplicate path: ${rel}`);
        map.set(key, { path: rel, sha: shaFile(full) });
      } else fail(`unsupported file type in ${label}: ${rel}`);
    }
  };
  walk(root, '');
  return map;
}

function listFiles(root) {
  return [...inventoryTree(root, 'package').values()].map(entry => entry.path).sort();
}

function pathOverlaps(a, b) {
  const left = path.resolve(a).toLowerCase();
  const right = path.resolve(b).toLowerCase();
  return left === right || left.startsWith(right + path.sep) || right.startsWith(left + path.sep);
}

function assertNoSymlinkComponents(target, label) {
  let current = path.dirname(path.resolve(target));
  while (true) {
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) {
      fail(`${label} has a symbolic link or reparse point in its path: ${current}`);
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function entryMap(entries, label, { hashField = 'sha', requireBytes = false } = {}) {
  const map = new Map();
  for (const entry of entries) {
    const rel = safeRelative(entry?.path, `${label} path`);
    const key = rel.toLowerCase();
    if (map.has(key)) fail(`${label} contains a duplicate case-folded path: ${rel}`);
    const sha = String(entry?.[hashField] ?? '').toLowerCase();
    if (!SHA_RE.test(sha)) fail(`${label} has an invalid ${hashField} for ${rel}.`);
    let bytes;
    if (requireBytes) {
      bytes = entry?.bytes;
      if (!Number.isInteger(bytes) || bytes < 0) fail(`${label} has an invalid byte size for ${rel}.`);
    }
    map.set(key, { path: rel, sha, ...(requireBytes ? { bytes } : {}) });
  }
  return map;
}

function readBaseline(file) {
  const raw = readJSON(file);
  const files = Array.isArray(raw) ? raw : raw?.files;
  if (!Array.isArray(files) || !files.length) fail('baseline must contain a non-empty files array.');
  const schemaVersion = Array.isArray(raw) ? 0 : numberField(raw.schemaVersion, 0, 'baseline schemaVersion');
  const mailboxSchemaVersion = Array.isArray(raw) ? 0 : numberField(raw.mailboxSchemaVersion, 0, 'baseline mailboxSchemaVersion');
  return { file: path.resolve(file), files, byPath: entryMap(files, 'baseline'), schemaVersion, mailboxSchemaVersion };
}

function numberField(value, fallback, label) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) fail(`${label} must be a non-negative integer.`);
  return value;
}

function readPackage(packageDir) {
  const root = assertDirectory(packageDir, 'package');
  const manifestPath = path.join(root, MANIFEST_NAME);
  if (!fs.existsSync(manifestPath)) fail(`package is missing ${MANIFEST_NAME}.`);
  const manifestBytes = fs.readFileSync(manifestPath);
  const manifest = readJSON(manifestPath);
  if (manifest.profile !== 'release') fail(`package profile must be release, got ${manifest.profile ?? 'missing'}.`);
  if (manifest.pluginID !== PLUGIN_ID) fail(`package pluginID must be ${PLUGIN_ID}.`);
  if (typeof manifest.version !== 'string' || !manifest.version.trim()) fail('package version is missing.');
  if (!Array.isArray(manifest.files) || !manifest.files.length) fail('package files list is missing.');
  const byPath = entryMap(manifest.files, 'package manifest', { hashField: 'sha256', requireBytes: true });
  for (const entry of byPath.values()) {
    const file = inside(root, entry.path);
    if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) fail(`package file is missing: ${entry.path}`);
    if (fs.lstatSync(file).isSymbolicLink()) fail(`package file is a symbolic link: ${entry.path}`);
    if (shaFile(file) !== entry.sha) fail(`package file hash mismatch: ${entry.path}`);
    if (fs.statSync(file).size !== entry.bytes) fail(`package file byte-size mismatch: ${entry.path}`);
  }
  const onDisk = listFiles(root).filter(rel => rel !== MANIFEST_NAME);
  const diskKeys = new Set(onDisk.map(rel => rel.toLowerCase()));
  for (const key of byPath.keys()) if (!diskKeys.has(key)) fail(`package manifest lists a missing file: ${key}`);
  for (const rel of onDisk) if (!byPath.has(rel.toLowerCase())) fail(`package contains an unmanifested file: ${rel}`);
  return {
    dir: root,
    manifestPath,
    manifestSha256: sha256(manifestBytes),
    manifest,
    byPath,
    schemaVersion: numberField(manifest.schemaVersion, 0, 'package schemaVersion'),
    mailboxSchemaVersion: numberField(manifest.mailboxSchemaVersion, 0, 'package mailboxSchemaVersion'),
  };
}

function readProof(file, pkg, expectedHostPid, expectedHostVersion = HOST_VERSION) {
  const proofPath = path.resolve(file);
  const proof = readJSON(proofPath);
  if (proof.installed !== false) fail('proof must be a staged (installed=false) receipt.');
  if (proof.complete !== true) fail('proof must declare complete=true.');
  if (String(proof.manifestSha256 ?? '').toLowerCase() !== pkg.manifestSha256) fail('proof manifest SHA-256 does not match the exact package manifest.');
  if (proof.packageVersion !== pkg.manifest.version) fail('proof package version does not match the package manifest.');
  if (pkg.manifest.version !== '0.3.0' && proof.rendererRouteChecked !== true) {
    fail('proof must verify scoped renderer routing through the native panel RPC.');
  }
  if (!['0.3.0', '0.3.1'].includes(pkg.manifest.version) && proof.modelSelectionChecked !== true) {
    fail('proof must verify pinned and inherited model selections through the native panel RPC.');
  }
  if (proof.hostVersion !== expectedHostVersion) fail(`proof host version must be ${expectedHostVersion}.`);
  if (!Number.isInteger(proof.pid) || proof.pid <= 0) fail('proof host PID must be a positive integer.');
  if (!Number.isInteger(expectedHostPid) || expectedHostPid <= 0) fail('an explicit current host PID is required.');
  if (proof.pid !== expectedHostPid) fail('proof host PID does not match the current host.');
  if (!Array.isArray(proof.cleanupErrors) || proof.cleanupErrors.length !== 0) fail('proof cleanupErrors must be empty.');
  if (!Array.isArray(proof.checks) || proof.checks.length !== PROOF_CHECKS) fail(`proof must contain exactly ${PROOF_CHECKS} completed checks.`);
  if (proof.checks.some(item => typeof item !== 'string' || !item.trim())) fail('proof checks must be non-empty strings.');
  if (new Set(proof.checks).size !== proof.checks.length) fail('proof checks must be unique.');
  const missing = REQUIRED_PROOF_CHECKS.filter(label => !proof.checks.includes(label));
  const extra = proof.checks.filter(label => !REQUIRED_PROOF_CHECKS.includes(label));
  if (missing.length || extra.length) {
    fail(`proof checks do not match the required release labels; missing: ${missing.join(' | ') || 'none'}; unexpected: ${extra.join(' | ') || 'none'}.`);
  }
  return { file: proofPath, sha256: shaFile(proofPath), proof };
}

function readSkill(skillRel, skillPath, skillBaseline, pkg) {
  if (!skillPath) return { action: 'none', path: null };
  if (!pkg.byPath.has(SKILL_REL.toLowerCase())) fail('a skill path was supplied but the package does not contain the standalone skill.');
  if (!pkg.byPath.get(SKILL_REL.toLowerCase()).path) fail('package skill entry is invalid.');
  const target = path.resolve(skillPath);
  const exists = fs.existsSync(target);
  if (exists && fs.lstatSync(target).isSymbolicLink()) fail('skill target is a symbolic link or reparse point; refuse.');
  if (!exists && skillBaseline !== 'absent') fail('skill is missing but the tracked baseline is not "absent"; refuse to create an untracked skill.');
  if (exists) {
    if (skillBaseline === 'absent') fail('skill exists but the tracked baseline says absent; refuse to overwrite an untracked skill.');
    if (!SHA_RE.test(String(skillBaseline ?? ''))) fail('skillBaseline must be an exact SHA-256 or "absent".');
    if (shaFile(target) !== String(skillBaseline).toLowerCase()) fail('skill hash does not match the tracked baseline; refuse to update drifted skill.');
  }
  const packageSha = pkg.byPath.get(SKILL_REL.toLowerCase()).sha;
  return {
    action: !exists ? 'create' : (shaFile(target) === packageSha ? 'keep' : 'update'),
    path: target,
    baselineSha: exists ? String(skillBaseline).toLowerCase() : null,
    packageSha,
    packageSource: inside(pkg.dir, pkg.byPath.get(SKILL_REL.toLowerCase()).path),
  };
}

export function preflightRelease(options) {
  const pkg = readPackage(options.packageDir);
  const liveDir = assertDirectory(options.liveDir, 'live');
  const backupRoot = path.resolve(options.backupRoot);
  if (backupRoot === liveDir || backupRoot.startsWith(liveDir + path.sep) || liveDir.startsWith(backupRoot + path.sep)) {
    fail('backup root must be separate from the live plugin directory.');
  }
  if (fs.existsSync(backupRoot)) assertDirectory(backupRoot, 'backup root');
  const baseline = readBaseline(options.baselinePath);
  const supportedTransition = pkg.schemaVersion === 1 && pkg.mailboxSchemaVersion === 1 &&
    [[0, 0], [1, 1]].some(([schema, mailbox]) => baseline.schemaVersion === schema && baseline.mailboxSchemaVersion === mailbox);
  if (!supportedTransition) {
    fail(`unsupported schema transition ${baseline.schemaVersion}/${baseline.mailboxSchemaVersion} -> ${pkg.schemaVersion}/${pkg.mailboxSchemaVersion}; this helper is limited to additive mailbox 0->1 and 1->1.`);
  }
  const proof = readProof(options.proofPath, pkg, Number(options.hostPid), options.hostVersion ?? HOST_VERSION);
  const skill = readSkill(SKILL_REL, options.skillPath, options.skillBaseline, pkg);
  if (skill.path) {
    if (pathOverlaps(skill.path, pkg.dir) || pathOverlaps(skill.path, liveDir) || pathOverlaps(skill.path, backupRoot)) {
      fail('skill path must not overlap the package, live plugin or backup tree.');
    }
    assertNoSymlinkComponents(skill.path, 'skill');
  }
  if (pathOverlaps(pkg.dir, liveDir) || pathOverlaps(pkg.dir, backupRoot)) {
    fail('package, live plugin and backup paths must not overlap.');
  }

  const inventory = inventoryTree(liveDir, 'live plugin');
  const allowedLive = new Set([...baseline.byPath.values()].map(entry => entry.path.toLowerCase()));
  allowedLive.add(MANIFEST_NAME.toLowerCase());
  const untracked = [...inventory.values()].filter(entry => !allowedLive.has(entry.path.toLowerCase()));
  if (untracked.length) {
    fail(`live plugin contains untracked file(s) not present in the tracked baseline: ${untracked.map(entry => entry.path).join(', ')}. Refuse to overwrite without a complete backup boundary.`);
  }
  for (const entry of baseline.byPath.values()) {
    const live = inside(liveDir, entry.path);
    if (!fs.existsSync(live) || !fs.lstatSync(live).isFile()) fail(`tracked baseline file is missing: ${entry.path}`);
    if (shaFile(live) !== entry.sha) fail(`tracked baseline file drifted: ${entry.path}`);
  }
  const liveManifest = path.join(liveDir, MANIFEST_NAME);
  const liveManifestSha = fs.existsSync(liveManifest) ? shaFile(liveManifest) : null;
  if (liveManifestSha && fs.lstatSync(liveManifest).isSymbolicLink()) fail('live package manifest is a symbolic link or reparse point.');

  const packagePaths = [...pkg.byPath.values()].map(entry => entry.path);
  const packageKeys = new Set(packagePaths.map(rel => rel.toLowerCase()));
  const extras = [...baseline.byPath.values()].filter(entry => !packageKeys.has(entry.path.toLowerCase()));
  const replaced = packagePaths.filter(rel => {
    const prior = baseline.byPath.get(rel.toLowerCase());
    return prior && prior.sha !== pkg.byPath.get(rel.toLowerCase()).sha;
  });
  const added = packagePaths.filter(rel => !baseline.byPath.has(rel.toLowerCase()));
  const unchanged = packagePaths.filter(rel => baseline.byPath.get(rel.toLowerCase())?.sha === pkg.byPath.get(rel.toLowerCase()).sha);

  return {
    ok: true,
    pluginID: PLUGIN_ID,
    packageVersion: pkg.manifest.version,
    fromVersion: baseline.file ? 'baseline' : 'unknown',
    manifestSha256: pkg.manifestSha256,
    proofSha256: proof.sha256,
    packageFiles: packagePaths,
    baselineFiles: [...baseline.byPath.values()].map(entry => entry.path),
    preservedExtras: extras.map(entry => entry.path),
    replaced,
    added,
    unchanged,
    skill,
    schema: {
      from: baseline.schemaVersion,
      to: pkg.schemaVersion,
      fromMailbox: baseline.mailboxSchemaVersion,
      toMailbox: pkg.mailboxSchemaVersion,
      supportedAdditive: true,
      databaseWrites: false,
      warning: 'Supported code-only mailbox transition. The helper never opens or rewrites the mailbox database.',
    },
    host: {
      version: proof.proof.hostVersion, pid: proof.proof.pid, checks: proof.proof.checks.length,
      binding: 'local-integrity-cross-check', independentlyObserved: false,
      operatorPrecondition: 'Before apply, independently confirm a fresh Host PID/version and host quiescence; native confirmation remains a separate gate.',
    },
    // Internal values used by apply; not written to stdout by the CLI.
    _internal: { pkg, liveDir, baseline, backupRoot, skill, proof, inventory, liveManifestSha },
  };
}

function publicPreflight(result) {
  const { _internal, ...rest } = result;
  return rest;
}

function copyVerified(source, destination, expectedSha) {
  if (fs.lstatSync(source).isSymbolicLink()) fail(`refusing to copy a symbolic link or reparse point: ${source}`);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  if (shaFile(destination) !== expectedSha) fail(`copied file failed hash verification: ${destination}`);
}

function swapVerified(source, destination, expectedSha, hooks, label) {
  if (fs.lstatSync(source).isSymbolicLink()) fail(`refusing to copy a symbolic link or reparse point: ${source}`);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  if (fs.existsSync(destination)) {
    if (fs.lstatSync(destination).isSymbolicLink()) fail(`refusing to replace a symbolic link or reparse point: ${label}`);
    if (shaFile(destination) === expectedSha) return false;
  }
  const pending = `${destination}.session-crew-install-pending-${randomUUID().slice(0, 8)}`;
  fs.copyFileSync(source, pending, fs.constants.COPYFILE_EXCL);
  try {
    if (shaFile(pending) !== expectedSha) fail(`staged file failed hash verification: ${label}`);
    hooks?.beforeRename?.({ path: label });
    fs.renameSync(pending, destination);
  } catch (error) {
    try { fs.unlinkSync(pending); } catch {}
    throw error;
  }
  if (shaFile(destination) !== expectedSha) fail(`installed file failed hash verification: ${label}`);
  return true;
}

function writeBackup(plan, baselineSource) {
  const { pkg, liveDir, backupRoot, baseline, skill } = plan;
  fs.mkdirSync(backupRoot, { recursive: true });
  const id = `${PLUGIN_ID}-${pkg.manifest.version}-${now().replace(/[-:]/g, '').replace(/\..+$/, '')}-${randomUUID().slice(0, 8)}`;
  const dir = path.join(backupRoot, id);
  fs.mkdirSync(path.join(dir, 'plugin'), { recursive: true });
  for (const entry of baseline.byPath.values()) {
    const source = inside(liveDir, entry.path);
    copyVerified(source, path.join(dir, 'plugin', ...entry.path.split('/')), entry.sha);
  }
  const liveManifest = path.join(liveDir, MANIFEST_NAME);
  let manifestBackup = null;
  if (fs.existsSync(liveManifest)) {
    if (fs.lstatSync(liveManifest).isSymbolicLink()) fail('live package manifest is a symbolic link or reparse point; refuse.');
    manifestBackup = path.join(dir, MANIFEST_NAME);
    fs.copyFileSync(liveManifest, manifestBackup, fs.constants.COPYFILE_EXCL);
    if (shaFile(manifestBackup) !== shaFile(liveManifest)) fail('backup manifest failed hash verification.');
  }
  let skillBackup = null;
  if (skill.action === 'update') {
    skillBackup = path.join(dir, 'skill', 'SKILL.md');
    copyVerified(skill.path, skillBackup, skill.baselineSha);
  }
  const backup = {
    v: 1,
    id,
    createdAt: now(),
    pluginID: PLUGIN_ID,
    packageVersion: pkg.manifest.version,
    fromVersion: 'tracked-baseline',
    packageManifestSha256: pkg.manifestSha256,
    baselineSource,
    liveDir,
    schemaVersion: baseline.schemaVersion,
    mailboxSchemaVersion: baseline.mailboxSchemaVersion,
    files: [...baseline.byPath.values()].map(entry => ({ path: entry.path, sha: entry.sha })),
    manifest: manifestBackup ? { path: MANIFEST_NAME, sha: shaFile(manifestBackup) } : { path: MANIFEST_NAME, sha: null },
    skill: skill.path ? { path: skill.path, baselineSha: skill.baselineSha, action: skill.action, backup: Boolean(skillBackup) } : null,
  };
  // Verify every backup copy, including the manifest, before any live write.
  for (const entry of backup.files) {
    const copy = path.join(dir, 'plugin', ...entry.path.split('/'));
    if (!fs.existsSync(copy) || shaFile(copy) !== entry.sha) fail(`backup copy failed verification: ${entry.path}`);
  }
  if (backup.manifest.sha && shaFile(path.join(dir, MANIFEST_NAME)) !== backup.manifest.sha) {
    fail('backup package manifest failed verification.');
  }
  if (backup.skill?.baselineSha && skillBackup && shaFile(skillBackup) !== backup.skill.baselineSha) {
    fail('backup skill failed verification.');
  }
  fs.writeFileSync(path.join(dir, 'backup-manifest.json'), json(backup), { flag: 'wx' });
  return { dir, backup, skillBackup };
}

function recheckBaseline(plan) {
  const current = inventoryTree(plan.liveDir, 'live plugin');
  const expected = plan.inventory;
  if (current.size !== expected.size) fail('live plugin inventory changed during install; refuse before the first swap.');
  for (const [key, entry] of expected) {
    const now = current.get(key);
    if (!now || now.sha !== entry.sha) fail(`live plugin changed during install: ${entry.path}`);
  }
  for (const entry of plan.baseline.byPath.values()) {
    const live = inside(plan.liveDir, entry.path);
    if (!fs.existsSync(live) || shaFile(live) !== entry.sha) fail(`live baseline changed during install: ${entry.path}`);
  }
  const liveManifest = path.join(plan.liveDir, MANIFEST_NAME);
  const currentManifest = fs.existsSync(liveManifest) ? shaFile(liveManifest) : null;
  if (currentManifest !== plan.liveManifestSha) fail('live package manifest changed during install.');
}

function installTargets(plan) {
  const paths = [...plan.pkg.byPath.values()].map(entry => entry.path);
  const normal = paths.filter(rel => !SWAP_LAST.has(rel));
  const last = paths.filter(rel => SWAP_LAST.has(rel));
  return [...normal, ...last, MANIFEST_NAME];
}

export function applyRelease(options) {
  const preflight = preflightRelease(options);
  const plan = preflight._internal;
  const hooks = options.hooks ?? {};
  if (hooks.beforeBackup) hooks.beforeBackup();
  const backup = writeBackup(plan, plan.baseline.file);
  const applied = [];
  const added = [];
  const unchanged = [];
  const expectedInstalled = new Map();
  for (const entry of plan.pkg.byPath.values()) expectedInstalled.set(entry.path.toLowerCase(), entry.sha);
  expectedInstalled.set(MANIFEST_NAME.toLowerCase(), plan.pkg.manifestSha256);
  const intendedAdditions = [
    ...[...plan.pkg.byPath.values()].map(entry => entry.path).filter(rel => !plan.baseline.byPath.has(rel.toLowerCase())),
    ...(plan.liveManifestSha ? [] : [MANIFEST_NAME]),
  ];
  let mutated = false;
  try {
    recheckBaseline(plan);
    fs.writeFileSync(path.join(backup.dir, 'install-intent.json'), json({
      v: 1, status: 'intent', crashAtomic: false, id: backup.backup.id, createdAt: now(), pluginID: PLUGIN_ID,
      packageVersion: plan.pkg.manifest.version, manifestSha256: plan.pkg.manifestSha256,
      proofSha256: plan.proof.sha256, liveDir: plan.liveDir, backupDir: backup.dir,
      schemaVersion: plan.pkg.schemaVersion, mailboxSchemaVersion: plan.pkg.mailboxSchemaVersion,
      expectedInstalled: [...expectedInstalled].map(([key, sha]) => {
        const real = [...plan.pkg.byPath.values()].find(entry => entry.path.toLowerCase() === key)?.path
          ?? (key === MANIFEST_NAME.toLowerCase() ? MANIFEST_NAME : SKILL_REL);
        return { path: real, sha };
      }),
      intendedAdditions, skill: plan.skill.path ? {
        path: plan.skill.path, action: plan.skill.action,
        baselineSha: plan.skill.baselineSha, packageSha: plan.skill.packageSha,
      } : null,
    }), { flag: 'wx' });
    let index = 0;
    for (const rel of installTargets(plan)) {
      index += 1;
      const isManifest = rel === MANIFEST_NAME;
      const source = isManifest ? plan.pkg.manifestPath : inside(plan.pkg.dir, plan.pkg.byPath.get(rel.toLowerCase()).path);
      const expected = isManifest ? plan.pkg.manifestSha256 : plan.pkg.byPath.get(rel.toLowerCase()).sha;
      const destination = inside(plan.liveDir, rel);
      const existed = fs.existsSync(destination);
      if (!existed) added.push(rel);
      if (!existed || shaFile(destination) !== expected) mutated = true;
      const changed = swapVerified(source, destination, expected, hooks, rel);
      if (changed) applied.push(rel);
      else unchanged.push(rel);
    }
    if (plan.skill.action === 'create' || plan.skill.action === 'update') {
      mutated = true;
      const changed = swapVerified(plan.skill.packageSource, plan.skill.path, plan.skill.packageSha, hooks, SKILL_REL);
      if (changed) { applied.push(SKILL_REL); }
    }
    for (const rel of [...plan.pkg.byPath.values()].map(entry => entry.path)) {
      if (shaFile(inside(plan.liveDir, rel)) !== plan.pkg.byPath.get(rel.toLowerCase()).sha) fail(`post-install hash mismatch: ${rel}`);
    }
    if (shaFile(path.join(plan.liveDir, MANIFEST_NAME)) !== plan.pkg.manifestSha256) fail('post-install manifest hash mismatch.');
    if (plan.skill.action !== 'none' && shaFile(plan.skill.path) !== plan.skill.packageSha) fail('post-install skill hash mismatch.');

    const installed = [
      ...plan.pkg.byPath.values().map(entry => ({ path: entry.path, sha: entry.sha })),
      { path: MANIFEST_NAME, sha: plan.pkg.manifestSha256 },
    ];
    const externalSkill = plan.skill.path ? {
      path: plan.skill.path, action: plan.skill.action,
      baselineSha: plan.skill.baselineSha, packageSha: plan.skill.packageSha,
    } : null;
    const receipt = {
      v: 1,
      status: 'applied',
      id: backup.backup.id,
      createdAt: now(),
      pluginID: PLUGIN_ID,
      packageVersion: plan.pkg.manifest.version,
      manifestSha256: plan.pkg.manifestSha256,
      proofSha256: plan.proof.sha256,
      host: { version: plan.proof.proof.hostVersion, pid: plan.proof.proof.pid, checks: plan.proof.proof.checks.length },
      schemaVersion: plan.pkg.schemaVersion,
      mailboxSchemaVersion: plan.pkg.mailboxSchemaVersion,
      packageDir: plan.pkg.dir,
      liveDir: plan.liveDir,
      baselineSource: plan.baseline.file,
      backupDir: backup.dir,
      applied,
      added,
      unchanged,
      preservedExtras: preflight.preservedExtras,
      installed,
      externalSkill,
      databaseWrites: false,
      crashAtomic: false,
      warning: plan.pkg.mailboxSchemaVersion > plan.baseline.mailboxSchemaVersion
        ? 'Mailbox schema is additive only and is never restored or rewritten by this helper. Rollback restores code only.'
        : null,
    };
    fs.writeFileSync(path.join(backup.dir, 'install-receipt.json'), json(receipt), { flag: 'wx' });
    return { receipt, receiptPath: path.join(backup.dir, 'install-receipt.json'), backupDir: backup.dir };
  } catch (error) {
    let status = 'failed';
    if (mutated) {
      try {
        restoreFromBackup(backup, plan.liveDir, plan.pkg.manifestSha256, hooks, added, expectedInstalled);
        status = 'rolled_back';
      } catch {
        status = 'rollback_incomplete';
      }
    }
    try {
      fs.writeFileSync(path.join(backup.dir, 'install-receipt.json'), json({
        v: 1, status, id: backup.backup.id, createdAt: now(), pluginID: PLUGIN_ID,
        error: String(error?.message ?? error), liveDir: plan.liveDir, backupDir: backup.dir,
        applied, added, preservedExtras: preflight.preservedExtras, databaseWrites: false,
      }), { flag: 'wx' });
    } catch {}
    throw error;
  }
}

function verifyRestoreSource(dir, backup) {
  const check = (relative, expected) => {
    const file = inside(dir, relative);
    assertNoSymlinkComponents(file, 'backup file');
    if (!SHA_RE.test(String(expected)) || !fs.existsSync(file) || !fs.lstatSync(file).isFile() || shaFile(file) !== expected) {
      fail(`backup file failed hash verification before restore: ${relative}.`);
    }
  };
  for (const entry of backup.files) check('plugin/' + safeRelative(entry.path), entry.sha);
  if (backup.manifest.sha) check(MANIFEST_NAME, backup.manifest.sha);
  if (backup.skill?.action === 'update') check('skill/SKILL.md', backup.skill.baselineSha);
}

function restoreFromBackup(backup, liveDir, installedManifestSha, hooks = {}, added = [], expectedInstalled = new Map()) {
  verifyRestoreSource(backup.dir, backup.backup);
  for (const entry of backup.backup.files) {
    const destination = inside(liveDir, entry.path);
    if (fs.existsSync(destination)) {
      const current = shaFile(destination);
      const allowed = [entry.sha, expectedInstalled.get(entry.path.toLowerCase())].filter(Boolean);
      if (!allowed.includes(current)) fail(`concurrent replacement preserved during rollback: ${entry.path}`);
    }
  }
  const manifestDestination = path.join(liveDir, MANIFEST_NAME);
  if (fs.existsSync(manifestDestination)) {
    const current = shaFile(manifestDestination);
    const allowed = [backup.backup.manifest.sha, installedManifestSha].filter(Boolean);
    if (!allowed.includes(current)) fail('concurrent package manifest replacement preserved during rollback.');
  }
  for (const entry of backup.backup.files) {
    const source = path.join(backup.dir, 'plugin', ...entry.path.split('/'));
    const destination = inside(liveDir, entry.path);
    swapVerified(source, destination, entry.sha, hooks, entry.path);
  }
  if (backup.backup.manifest.sha) {
    swapVerified(path.join(backup.dir, MANIFEST_NAME), manifestDestination, backup.backup.manifest.sha, hooks, MANIFEST_NAME);
  } else if (fs.existsSync(manifestDestination) && shaFile(manifestDestination) === installedManifestSha) {
    fs.unlinkSync(manifestDestination);
  }
  if (backup.backup.skill?.action === 'update') {
    const current = fs.existsSync(backup.backup.skill.path) ? shaFile(backup.backup.skill.path) : null;
    if (current !== null && ![backup.backup.skill.baselineSha, backup.backup.skill.packageSha].filter(Boolean).includes(current)) {
      fail('concurrent skill replacement preserved during rollback.');
    }
    swapVerified(backup.skillBackup, backup.backup.skill.path, backup.backup.skill.baselineSha, hooks, SKILL_REL);
  } else if (backup.backup.skill?.action === 'create') {
    if (fs.existsSync(backup.backup.skill.path)) {
      if (shaFile(backup.backup.skill.path) !== backup.backup.skill.packageSha) fail('concurrent skill replacement preserved during rollback.');
      fs.unlinkSync(backup.backup.skill.path);
    }
  }
  const baselineKeys = new Set(backup.backup.files.map(entry => entry.path.toLowerCase()));
  for (const rel of added) {
    if (rel === MANIFEST_NAME || baselineKeys.has(rel.toLowerCase())) continue;
    const target = inside(liveDir, rel);
    if (!fs.existsSync(target)) continue;
    const expected = expectedInstalled.get(rel.toLowerCase());
    if (!expected) fail(`no expected hash for transaction-added file: ${rel}`);
    if (shaFile(target) !== expected) fail(`concurrent replacement preserved for transaction-added file: ${rel}`);
    fs.unlinkSync(target);
  }
  for (const entry of backup.backup.files) {
    if (shaFile(inside(liveDir, entry.path)) !== entry.sha) fail(`restored file failed hash verification: ${entry.path}`);
  }
  if (backup.backup.manifest.sha && shaFile(manifestDestination) !== backup.backup.manifest.sha) fail('restored manifest failed hash verification.');
}

export function rollbackRelease({ backupDir, hooks = {} }) {
  const dir = assertDirectory(backupDir, 'backup');
  const backupPath = path.join(dir, 'backup-manifest.json');
  const receiptPath = path.join(dir, 'install-receipt.json');
  const intentPath = path.join(dir, 'install-intent.json');
  if (fs.existsSync(path.join(dir, 'rollback-receipt.json'))) fail('This backup already has a rollback receipt; inspect it before another restore.');
  if (!fs.existsSync(backupPath)) fail('backup directory is missing its manifest.');
  const backup = readJSON(backupPath);
  const receipt = fs.existsSync(receiptPath) ? readJSON(receiptPath) : null;
  const intent = !receipt && fs.existsSync(intentPath) ? readJSON(intentPath) : null;
  if (!receipt && !intent) fail('backup directory has neither an applied install receipt nor an interrupted intent receipt.');
  if (receipt && receipt.status !== 'applied') fail(`install receipt status is ${receipt.status}; rollback is only allowed for an applied install.`);
  const source = receipt ?? intent;
  const installedSchema = receipt ? receipt.schemaVersion : intent.schemaVersion;
  const installedMailboxSchema = receipt ? receipt.mailboxSchemaVersion : intent.mailboxSchemaVersion;
  if (installedSchema !== 1 || installedMailboxSchema !== 1) fail('unsupported installed schema; this helper is limited to mailbox 1.');
  if (![[0, 0], [1, 1]].some(([schema, mailbox]) => backup.schemaVersion === schema && backup.mailboxSchemaVersion === mailbox)) {
    fail('backup target schema is outside the supported additive pairs 0/0 or 1/1.');
  }
  if (backup.schemaVersion > installedSchema || backup.mailboxSchemaVersion > installedMailboxSchema) {
    fail('rollback target has a newer schema than the installed package; refuse a non-additive rollback.');
  }
  if (backup.packageManifestSha256 !== source.manifestSha256) fail('backup manifest and install state disagree.');
  if (backup.id !== source.id) fail('backup manifest and install state IDs disagree.');
  if (path.resolve(backup.liveDir) !== path.resolve(source.liveDir)) fail('backup manifest and install state live paths disagree.');
  const liveDir = path.resolve(source.liveDir);
  assertDirectory(liveDir, 'live');
  verifyRestoreSource(dir, backup);

  const installed = receipt?.installed ?? intent.expectedInstalled;
  if (!Array.isArray(installed) || !installed.length) fail('install state has no expected installed files.');
  const paths = entryMap(installed, 'expected installed files');
  const installedMap = new Map([...paths].map(([key, entry]) => [key, entry.sha]));
  const external = receipt?.externalSkill ?? (intent?.skill ? {
    path: intent.skill.path, action: intent.skill.action,
    baselineSha: intent.skill.baselineSha, packageSha: intent.skill.packageSha,
  } : null);
  const expectedManifest = installedMap.get(MANIFEST_NAME.toLowerCase()) ?? null;
  if ((external?.path ?? null) !== (backup.skill?.path ?? null) ||
      (external?.baselineSha ?? null) !== (backup.skill?.baselineSha ?? null) ||
      (external?.action ?? null) !== (backup.skill?.action ?? null)) fail('backup and install state disagree on the standalone skill.');
  const drift = [];
  for (const entry of backup.files) {
    const expected = installedMap.get(entry.path.toLowerCase()) ?? entry.sha;
    const live = inside(liveDir, entry.path);
    const actual = fs.existsSync(live) ? shaFile(live) : null;
    if (actual !== expected && (receipt || actual !== entry.sha)) drift.push(entry.path);
  }
  const baselineKeys = new Set(backup.files.map(entry => entry.path.toLowerCase()));
  for (const [key, sha] of installedMap) {
    if (key === MANIFEST_NAME.toLowerCase() || baselineKeys.has(key)) continue;
    const target = inside(liveDir, paths.get(key).path);
    if (fs.existsSync(target) ? shaFile(target) !== sha : receipt) drift.push(key);
  }
  const manifestDestination = path.join(liveDir, MANIFEST_NAME);
  const currentManifest = fs.existsSync(manifestDestination) ? shaFile(manifestDestination) : null;
  if (currentManifest !== expectedManifest && (receipt || currentManifest !== backup.manifest.sha)) drift.push(MANIFEST_NAME);
  if (external) {
    const target = path.resolve(external.path);
    if (pathOverlaps(target, liveDir) || pathOverlaps(target, dir)) fail('external skill path overlaps the live plugin or backup tree.');
    assertNoSymlinkComponents(target, 'external skill');
    if (fs.existsSync(target)) {
      if (fs.lstatSync(target).isSymbolicLink()) drift.push(external.path);
      else {
        const current = shaFile(target);
        const allowed = receipt ? [external.packageSha] : [external.packageSha, external.baselineSha].filter(Boolean);
        if (!allowed.includes(current)) drift.push(external.path);
      }
    } else if (receipt || external.action !== 'create') drift.push(external.path);
  }
  if (drift.length) fail(`live files drifted since install; refusing rollback before any restore: ${[...new Set(drift)].join(', ')}`);

  const restored = [];
  let mutated = false;
  try {
    for (const entry of backup.files) {
      const destination = inside(liveDir, entry.path);
      if (hooks.beforeRestore) hooks.beforeRestore({ path: entry.path });
      if (shaFile(destination) !== entry.sha) {
        swapVerified(path.join(dir, 'plugin', ...entry.path.split('/')), destination, entry.sha, hooks, entry.path);
        restored.push(entry.path);
        mutated = true;
      }
    }
    for (const [key, sha] of installedMap) {
      if (key === MANIFEST_NAME.toLowerCase() || baselineKeys.has(key)) continue;
      const target = inside(liveDir, paths.get(key).path);
      if (!fs.existsSync(target)) continue;
      if (shaFile(target) !== sha) fail(`concurrent replacement preserved for added file: ${key}`);
      fs.unlinkSync(target);
      restored.push(`deleted:${key}`);
      mutated = true;
    }
    if (backup.manifest.sha) {
      swapVerified(path.join(dir, MANIFEST_NAME), manifestDestination, backup.manifest.sha, hooks, MANIFEST_NAME);
    } else if (fs.existsSync(manifestDestination)) {
      fs.unlinkSync(manifestDestination);
      restored.push(`deleted:${MANIFEST_NAME}`);
      mutated = true;
    }
    if (external?.action === 'update') {
      swapVerified(path.join(dir, 'skill', 'SKILL.md'), external.path, external.baselineSha, hooks, SKILL_REL);
    } else if (external?.action === 'create' && fs.existsSync(external.path)) {
      fs.unlinkSync(external.path);
      restored.push(`deleted:${SKILL_REL}`);
      mutated = true;
    }
    for (const entry of backup.files) if (shaFile(inside(liveDir, entry.path)) !== entry.sha) fail(`rollback verification failed: ${entry.path}`);
    if (backup.manifest.sha && shaFile(manifestDestination) !== backup.manifest.sha) fail('rollback manifest verification failed.');
    if (external?.action === 'update' && shaFile(external.path) !== external.baselineSha) fail('rollback skill verification failed.');
    if (external?.action === 'create' && fs.existsSync(external.path)) fail('rollback did not remove the created skill.');
    const rollback = {
      v: 1, status: receipt ? 'restored' : 'restored_interrupted', id: backup.id, createdAt: now(), backupDir: dir,
      restored, databaseWrites: false, databaseRestore: false,
      crashAtomic: false,
      warning: backup.mailboxSchemaVersion < installedMailboxSchema
        ? 'Code-only rollback: the mailbox schema marker is not restored. Older code may run legacy housekeeping against the newer mailbox. Stop and review before starting it.'
        : null,
    };
    fs.writeFileSync(path.join(dir, 'rollback-receipt.json'), json(rollback), { flag: 'wx' });
    return { receipt: rollback, receiptPath: path.join(dir, 'rollback-receipt.json') };
  } catch (error) {
    fs.writeFileSync(path.join(dir, 'rollback-receipt.json'), json({
      v: 1, status: 'restore_incomplete', id: backup.id, createdAt: now(), backupDir: dir,
      restored, error: String(error?.message ?? error), databaseWrites: false, databaseRestore: false,
    }), { flag: 'wx' });
    throw error;
  }
}

// ---- CLI ----
function usage() {
  return [
    'Usage:',
    '  node scripts/session-crew-install.mjs preflight --package <dir> --live <dir> --baseline <file> --proof <file> --backup-root <dir> --host-pid <pid> [--host-version 2.2.5] [--skill <file> --skill-baseline <sha|absent>]',
    '  node scripts/session-crew-install.mjs apply     (same arguments)',
    '  node scripts/session-crew-install.mjs rollback  --backup <dir>',
    '',
    'The proof is a local integrity cross-check, not a signed attestation. Before apply,',
    'independently confirm a fresh host PID/version and host quiescence; native confirmation',
    'remains a separate gate. The helper never opens the mailbox database or edits config.',
  ].join('\n');
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { command };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith('--')) fail(`unexpected argument: ${arg}`, 'usage');
    const key = arg.slice(2);
    const value = rest[++i];
    if (value === undefined || value.startsWith('--')) fail(`missing value for --${key}`, 'usage');
    options[key] = value;
  }
  return options;
}

function cliOptions(options) {
  return {
    packageDir: options.package,
    liveDir: options.live,
    baselinePath: options.baseline,
    proofPath: options.proof,
    backupRoot: options['backup-root'],
    hostPid: Number(options['host-pid']),
    hostVersion: options['host-version'] ?? HOST_VERSION,
    skillPath: options.skill,
    skillBaseline: options['skill-baseline'],
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!['preflight', 'apply', 'rollback'].includes(options.command)) {
    console.error(usage());
    process.exitCode = 2;
    return;
  }
  try {
    if (options.command === 'rollback') {
      if (!options.backup) fail('--backup is required.', 'usage');
      const result = rollbackRelease({ backupDir: options.backup });
      console.log(JSON.stringify({ ok: true, ...result }, null, 2));
      return;
    }
    const input = cliOptions(options);
    for (const key of ['packageDir', 'liveDir', 'baselinePath', 'proofPath', 'backupRoot']) {
      if (!input[key]) fail(`--${key === 'packageDir' ? 'package' : key === 'liveDir' ? 'live' : key === 'baselinePath' ? 'baseline' : key === 'proofPath' ? 'proof' : 'backup-root'} is required.`, 'usage');
    }
    if (options.command === 'preflight') {
      console.log(JSON.stringify(publicPreflight(preflightRelease(input)), null, 2));
      return;
    }
    const result = applyRelease(input);
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: String(error?.message ?? error), recommendation: error?.recommendation ?? 'stop' }, null, 2));
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}

// Checkpoint 1 packaging lane: build the 0.5.1 Session Crew handoff release
// as an exact derivation of the verified installed 0.5.0 baseline artifact
// (qualified 0.5.0-67fc1422, manifest SHA-256 07de0764...ca202b).
//
// The derivation is closed and deterministic:
//   - dist/assignments.js is replaced with the exact git-committed bytes of
//     src/messaging/assignments.js at the handoff commit, read as a Buffer
//     via execFileSync (never through a shell or a redirection operator);
//   - package.json and dist/release-profile.js receive version-only exact
//     single-occurrence replacements (the runtime imports the version
//     constant from dist/release-profile.js; manifest schema and profile
//     stay supervision-release / schema 2 / mailbox schema 2);
//   - session-crew-manifest.json is updated deterministically from the
//     baseline manifest (version plus the recomputed entries for the three
//     changed files) in the same canonical two-space JSON form;
//   - every other file, including the exact current renderer
//     (gui-experimental.cjs) and skill (skills/session-link-manager/SKILL.md),
//     is copied byte for byte from the baseline artifact.
//
// The output goes only into a new caller-designated isolated directory that
// must not exist yet; nothing is deployed, installed, committed or run, and
// there are no network or credential reads. Verifying a package is read-only.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  MANIFEST_NAME,
  SUPERVISION_RELEASE_MAILBOX_SCHEMA_VERSION,
  SUPERVISION_RELEASE_MANIFEST_SCHEMA_VERSION,
  SUPERVISION_RELEASE_PROFILE,
  readReleaseProfile,
  verifyManifestFiles,
} from '../src/messaging/release-profile.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const HANDOFF_VERSION = '0.5.1';
const BASELINE_VERSION = '0.5.0';
const BASELINE_MANIFEST_SHA256 = '07de07646a25477d21b9787d2c9d4e529099ee08b74e896b5f33c85ba9ca202b';
const ASSIGNMENTS_COMMIT = 'ebfd51bc72e4da5d75386b8b57aef8358719d153';
const ASSIGNMENTS_SOURCE_PATH = 'src/messaging/assignments.js';
const RELEASE_PROFILE_CONSTANT = `export const SUPERVISION_RELEASE_VERSION = '${BASELINE_VERSION}';`;

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const pathKey = file => process.platform === 'win32' ? resolve(file).toLowerCase() : resolve(file);

function requireString(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`Provide a ${name}.`);
}

/**
 * The exact package file inventory: every entry must be a plain file expected
 * by the manifest (plus the manifest itself) and every directory must be one
 * the manifest paths imply. No symlinks, junctions, extra files or leftover
 * directories survive this check.
 */
function assertExactInventory(packageDirectory, manifestPaths) {
  const allowedFiles = new Set([...manifestPaths, MANIFEST_NAME].map(path => path.toLowerCase()));
  const allowedDirs = new Set(['']);
  for (const manifestPath of manifestPaths) {
    const parts = manifestPath.split('/');
    parts.pop();
    for (let i = 0; i < parts.length; i += 1) allowedDirs.add(parts.slice(0, i + 1).join('/').toLowerCase());
  }
  for (const entry of readdirSync(packageDirectory, { recursive: true, withFileTypes: true })) {
    const relative = join(entry.parentPath, entry.name).slice(packageDirectory.length + 1).replaceAll('\\', '/');
    if (entry.isSymbolicLink()) {
      throw new Error(`The package entry ${relative} is a link; only plain unaliased files are allowed.`);
    }
    if (entry.isDirectory()) {
      if (!allowedDirs.has(relative.toLowerCase())) {
        throw new Error(`The package directory ${relative} is not part of the release inventory.`);
      }
    } else if (entry.isFile()) {
      if (!allowedFiles.has(relative.toLowerCase())) {
        throw new Error(`The package contains the unexpected extra file ${relative}.`);
      }
    } else {
      throw new Error(`The package entry ${relative} is not a plain file.`);
    }
  }
}

/**
 * Read-only inspection of a Session Crew release package: the directory must
 * be plain and unaliased, the manifest must parse as a supervision-release
 * family manifest, every listed file must exist as a plain unaliased regular
 * file hashing to its recorded sha256 and byte length, and the tree must hold
 * exactly the manifest inventory plus the manifest itself. When an expected
 * manifest sha256 is supplied it must match. Never writes, never repairs,
 * never touches the network.
 */
export function inspectHandoffPackage(directory, expectedManifestSha256) {
  requireString(directory, 'package directory');
  if (expectedManifestSha256 !== undefined &&
      (typeof expectedManifestSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(expectedManifestSha256))) {
    throw new TypeError('The expected manifest sha256 must be 64 lowercase hex characters.');
  }
  const packageDirectory = resolve(directory);
  const node = lstatSync(packageDirectory, { throwIfNoEntry: false });
  if (!node || !node.isDirectory() || node.isSymbolicLink()) {
    throw new Error(`The package directory ${packageDirectory} is not a plain directory.`);
  }
  if (pathKey(realpathSync(packageDirectory)) !== pathKey(packageDirectory)) {
    throw new Error(`The package directory ${packageDirectory} is aliased; only plain unaliased directories are allowed.`);
  }
  const profile = readReleaseProfile(join(packageDirectory, 'dist'));
  if (!profile) throw new Error(`The package ${packageDirectory} carries no ${MANIFEST_NAME}.`);
  if (profile.profile !== SUPERVISION_RELEASE_PROFILE) {
    throw new Error(`The package ${packageDirectory} declares profile ${JSON.stringify(profile.profile)}; this lane only handles ${SUPERVISION_RELEASE_PROFILE} packages.`);
  }
  if (profile.schemaVersion !== SUPERVISION_RELEASE_MANIFEST_SCHEMA_VERSION ||
      profile.mailboxSchemaVersion !== SUPERVISION_RELEASE_MAILBOX_SCHEMA_VERSION) {
    throw new Error(`The package ${packageDirectory} does not carry manifest schema ${SUPERVISION_RELEASE_MANIFEST_SCHEMA_VERSION} and mailbox schema ${SUPERVISION_RELEASE_MAILBOX_SCHEMA_VERSION}.`);
  }
  if (expectedManifestSha256 !== undefined && profile.manifestSha256 !== expectedManifestSha256) {
    throw new Error(`The package manifest digest ${profile.manifestSha256} does not match the expected ${expectedManifestSha256}.`);
  }
  assertExactInventory(packageDirectory, profile.files.map(entry => entry.path));
  verifyManifestFiles(profile);
  return Object.freeze({
    packageDirectory,
    manifestPath: profile.manifestPath,
    displayName: profile.displayName,
    pluginID: profile.pluginID,
    version: profile.version,
    schemaVersion: profile.schemaVersion,
    mailboxSchemaVersion: profile.mailboxSchemaVersion,
    profile: profile.profile,
    fileCount: profile.files.length,
    files: Object.freeze([...profile.files]),
    manifestSha256: profile.manifestSha256,
  });
}

function replaceExactOnce(bytes, from, to, name) {
  const text = bytes.toString('utf8');
  const first = text.indexOf(from);
  if (first < 0 || text.indexOf(from, first + 1) >= 0) {
    throw new Error(`The baseline ${name} must contain exactly one occurrence of ${JSON.stringify(from)}.`);
  }
  return Buffer.from(text.slice(0, first) + to + text.slice(first + from.length));
}

/**
 * Build the 0.5.1 handoff release into a new isolated output directory from
 * the verified installed 0.5.0 baseline artifact. Returns
 * { directory, manifestSha256 } for the next qualification checkpoint; this
 * completes the package, it does not deploy it.
 */
export function buildHandoffRelease({ baselineDirectory, outputDirectory } = {}) {
  requireString(baselineDirectory, 'baseline directory');
  requireString(outputDirectory, 'new output directory');
  const baseline = inspectHandoffPackage(baselineDirectory, BASELINE_MANIFEST_SHA256);
  if (baseline.version !== BASELINE_VERSION) {
    throw new Error(`The baseline artifact declares version ${baseline.version}; the handoff release derives exactly from ${BASELINE_VERSION}.`);
  }
  // The committed handoff source, as exact bytes: execFileSync returns a
  // Buffer, never a shell string, so no operator or encoding can alter it.
  let assignmentBytes;
  try {
    assignmentBytes = execFileSync('git', ['show', `${ASSIGNMENTS_COMMIT}:${ASSIGNMENTS_SOURCE_PATH}`],
      { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    throw new Error(`The committed handoff source ${ASSIGNMENTS_COMMIT}:${ASSIGNMENTS_SOURCE_PATH} could not be read from this repository.`, { cause: error });
  }
  if (!assignmentBytes.length) throw new Error('The committed handoff source is empty; refusing an empty package file.');
  const baselineBytes = new Map(baseline.files.map(entry => [entry.path, readFileSync(join(baseline.packageDirectory, entry.path))]));
  const changed = new Map([
    ['dist/assignments.js', assignmentBytes],
    ['package.json', replaceExactOnce(baselineBytes.get('package.json'), `"version": "${BASELINE_VERSION}"`, `"version": "${HANDOFF_VERSION}"`, 'package.json')],
    ['dist/release-profile.js', replaceExactOnce(baselineBytes.get('dist/release-profile.js'), RELEASE_PROFILE_CONSTANT, RELEASE_PROFILE_CONSTANT.replace(BASELINE_VERSION, HANDOFF_VERSION), 'dist/release-profile.js')],
  ]);
  const baselineManifestBytes = readFileSync(join(baseline.packageDirectory, MANIFEST_NAME));
  const manifest = JSON.parse(baselineManifestBytes.toString('utf8'));
  if (!Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`).equals(baselineManifestBytes)) {
    throw new Error('The baseline manifest is not in canonical two-space JSON form; refusing a non-deterministic manifest update.');
  }
  manifest.version = HANDOFF_VERSION;
  for (const entry of manifest.files) {
    const replacement = changed.get(entry.path);
    if (replacement !== undefined) {
      entry.sha256 = sha256(replacement);
      entry.bytes = replacement.length;
    }
  }
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const directory = resolve(outputDirectory);
  const parent = dirname(directory);
  const parentNode = lstatSync(parent, { throwIfNoEntry: false });
  if (!parentNode?.isDirectory() || parentNode.isSymbolicLink() || pathKey(realpathSync(parent)) !== pathKey(parent)) {
    throw new Error('The output parent must be an existing plain unaliased directory. No output was created.');
  }
  mkdirSync(directory);
  for (const entry of manifest.files) {
    const target = join(directory, entry.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, changed.get(entry.path) ?? baselineBytes.get(entry.path), { flag: 'wx' });
  }
  // The completion marker is written last, exactly like the release builder.
  writeFileSync(join(directory, MANIFEST_NAME), manifestBytes, { flag: 'wx' });
  const verified = inspectHandoffPackage(directory, sha256(manifestBytes));
  if (verified.version !== HANDOFF_VERSION) {
    throw new Error(`The built package declares version ${verified.version}; expected ${HANDOFF_VERSION}.`);
  }
  return { directory, manifestSha256: verified.manifestSha256 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [baselineDirectory, outputDirectory, ...extra] = process.argv.slice(2);
  if (!baselineDirectory || !outputDirectory || extra.length) {
    console.error('Usage: node scripts/build-session-crew-handoff-release.mjs <baselineDirectory> <new-output-directory>');
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(buildHandoffRelease({ baselineDirectory, outputDirectory }))); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}

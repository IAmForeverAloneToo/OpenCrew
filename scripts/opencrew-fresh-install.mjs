// Checkpoint 14 installer lane: fresh-install engine for the exact archived
// qualified keyless 0.5.0 supervision-release artifact
// (0.5.0-67fc1422, manifest SHA-256 07de0764...ca202b, 34 files).
//
// Frozen installer API (.slim/deepwork/windows-distribution.md):
//   createFreshCrewInstaller({ home, packageDirectory, assertOffline,
//                              initializeMailbox, onBoundary? })
//     -> Object.freeze({ preflight(), apply({ approval}) })   (metadata only)
//
//   preflight() is non-writing and absence-bound: it only ever reads. It
//   allows exactly one canonical plain existing target home with nothing at
//   .config/opencode/{opencode.json,opencode.jsonc,plugins/opencrew}
//   and .local/share/opencode/opencrew, no plugin names or known older
//   backups, no legacy mailbox/permit/partial footprint, and no links or
//   junctions in the canonical component chain. Any existing path is a
//   refusal; nothing is overwritten, deleted, created or claimed.
//
//   apply({ approval }) re-runs the same checks fresh, binds the approval
//   digest to home/destinations + release manifest digest + expected absence,
//   takes an exclusive installer lock outside the plugin discovery tree,
//   stages a fresh mailbox (through the separately owned trusted
//   initializeMailbox bootstrap), publishes both bound production protocol
//   permits (original-style v1 activation.json pinning the 0.4 baseline
//   manifest, canonical v2 supervision-release.json binding this exact
//   release manifest and the whole activation permit bytes, the same bigint
//   mailbox dev/ino identity, operatorPublicKey:null), stages and
//   independently re-verifies the package copy, then publishes mailbox,
//   package, and finally the explicit file URI config (opencode.json), each
//   by Windows directory renames and an exclusive config link, after an
//   absence recheck and synchronous offline writer fence. No existing path is ever
//   overwritten or deleted, no OS setup, no service calls, no downloads, no
//   prompts, no process probing and no credentials parsing happen here.
//
// On an interrupted publication this engine refuses further automatic
// installation and reports the exact operational disposition (installer
// lock, staging directories, and which destinations exist). It never
// recovers by deleting unknown artifacts or overwriting an existing
// mailbox; a partial runnable install never exists without its mailbox
// and permits, because the mailbox is always published first.
//
// onBoundary(boundaryName, record) is an optional injected observer called
// with the exact frozen boundary names, in order:
//   intent, lock-acquired, mailbox-staged, package-staged,
//   mailbox-published (red before the rename, green after),
//   package-published (red/green), config-published (red/green),
//   install-verified.
// A throw from onBoundary propagates and interrupts the publication on
// purpose; the on-disk state then carries the disposition.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { MANIFEST_NAME } from '../src/messaging/release-profile.js';
import { readActivationPermit } from '../src/messaging/activation-permit.js';
import { assertActivationCatalog } from '../src/messaging/activation-schema.js';
import { makeRunMode } from '../src/messaging/run-mode.js';
import { canonicalProductionSupervisionPermit, readProductionSupervisionPermit } from '../src/messaging/supervision/production-permit.js';
import { SUPERVISION_BASELINE_MANIFEST_SHA256, SUPERVISION_RELEASE_NAME } from '../src/messaging/supervision-release-guard.js';
import { inspectHandoffPackage } from './build-opencrew-handoff-release.mjs';

// The exact pinned release artifact this lane installs.
export const FRESH_RELEASE_VERSION = '0.5.0';
export const FRESH_RELEASE_FILE_COUNT = 34;
export const FRESH_RELEASE_MANIFEST_SHA256 = '07de07646a25477d21b9787d2c9d4e529099ee08b74e896b5f33c85ba9ca202b';
// The canonical fresh-profile file names and installer state markers.
const CONFIG_NAME = 'opencode.json';
const CONFIG_NAME_ALT = 'opencode.jsonc';
const PLUGIN_ID = 'opencrew';
const LOCK_NAME = '.opencrew-fresh-install.lock';
const STAGE_PREFIX = '.opencrew-fresh-install-staging-';
const FOOTPRINT_NAME = /^\.opencrew-fresh-install(?:\.lock|-staging-)/;
// Also refuses a pre-rename session-link mailbox (see legacy-names.js).
const MAILBOX_NAME = /^(?:opencrew|session-link)/i;
const SHA256_HEX = /^[0-9a-f]{64}$/;

// The exact onBoundary names, in emission order. Publications emit red
// before the mutation and green after it; the others emit green only.
const BOUNDARY_NAMES = Object.freeze([
  'intent', 'lock-acquired', 'mailbox-staged', 'package-staged',
  'mailbox-published', 'package-published', 'config-published', 'install-verified',
]);

const OPTION_KEYS = Object.freeze(['home', 'packageDirectory', 'assertOffline', 'initializeMailbox', 'onBoundary']);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const key = value => (process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value));
const nowIso = () => new Date().toISOString();

function refuse(message) {
  throw new Error(`OpenCrew fresh install refused: ${message}`);
}

function requireString(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`createFreshCrewInstaller requires a ${name}.`);
}

// ---------- read-only target-state inspection (shared by preflight/apply) ----------

function classify(node) {
  if (node.isSymbolicLink()) return 'a link, junction or reparse point';
  if (node.isDirectory()) return 'a directory';
  if (node.isFile()) return 'a file';
  return 'an unsupported filesystem entry';
}

function existsAny(path) {
  return Boolean(fs.lstatSync(path, { throwIfNoEntry: false }));
}

function refuseExisting(path, label) {
  const node = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!node) return;
  refuse(`the ${label} ${path} already exists (${classify(node)}); this installer only installs into a blank profile and never overwrites, replaces or deletes an existing path.`);
}

// Walk one canonical component chain below the home. Every existing
// component must be a plain directory; the walk stops at the first
// missing component (deeper ones are then unreachable).
function plainChain(homePath, segments, label) {
  let current = homePath;
  for (const segment of segments) {
    current = join(current, segment);
    const node = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!node) return { path: current, exists: false };
    if (node.isSymbolicLink() || !node.isDirectory()) {
      refuse(`the canonical ${label} component ${current} exists but is ${classify(node)}; only plain directories are allowed in the profile chain.`);
    }
  }
  return { path: current, exists: true };
}

function plainHome(homePath) {
  const node=fs.lstatSync(homePath,{bigint:true,throwIfNoEntry:false});
  if (!node?.isDirectory() || node.isSymbolicLink() || node.ino===0n || key(fs.realpathSync(homePath))!==key(homePath)) {
    refuse('the target home must be an existing, canonical, plain directory with a stable identity.');
  }
  return {dev:String(node.dev),ino:String(node.ino)};
}

function prepareParent(homePath, segments) {
  let current=homePath;
  for (const part of segments) {
    current=join(current,part);
    if (!existsAny(current)) fs.mkdirSync(current);
    plainHome(current);
  }
}

// The exact partial/legacy footprint disposition, used both for refusal
// messages and for the operational report after an interruption.
function footprintDisposition(homePath, paths) {
  const parts = [];
  if (existsAny(join(homePath, LOCK_NAME))) parts.push(`the exclusive installer lock ${LOCK_NAME} is present`);
  let stages = [];
  try {
    stages = fs.readdirSync(homePath).filter(name => name.startsWith(STAGE_PREFIX)).sort();
  } catch { /* reported through the home checks */ }
  for (const stage of stages) parts.push(`the staging directory ${stage} is present`);
  for (const [label, path] of [['mailbox', paths.mailboxDestination], ['plugin package', paths.pluginDestination], ['config', paths.configPath]]) {
    if (existsAny(path)) parts.push(`the ${label} destination ${path} exists`);
  }
  if (existsAny(paths.configPathAlt)) parts.push(`the alternate config destination ${paths.configPathAlt} exists`);
  return parts.length ? parts.join('; ') : 'no fresh-install footprint was found';
}

/**
 * The one shared non-writing state check: canonical plain existing home,
 * blank profile (fresh nothing at the four canonical destinations), no
 * plugin names, no known older backups, no legacy mailbox/permit/partial
 * footprint, no partial fresh-install markers, and the pinned release
 * package verified by manifest digest, exact inventory and every file
 * hash. Returns the bound plan state or throws with nothing written.
 */
function inspectTargetState(home, packageDirectory) {
  requireString(home, 'target home');
  requireString(packageDirectory, 'package directory');
  if (!isAbsolute(home)) refuse('the target home must be an absolute path.');
  const homePath = resolve(home);
  const homeNode = fs.lstatSync(homePath, { throwIfNoEntry: false });
  if (!homeNode) refuse(`the target home ${homePath} does not exist; this installer only installs into an existing plain home.`);
  if (homeNode.isSymbolicLink() || !homeNode.isDirectory()) {
    refuse(`the target home ${homePath} is ${classify(homeNode)}; only a canonical plain existing directory is allowed.`);
  }
  if (key(fs.realpathSync(homePath)) !== key(homePath)) {
    refuse(`the target home ${homePath} is aliased; only a canonical unaliased path is allowed.`);
  }
  const homeIdentity=plainHome(homePath);

  const configChain = plainChain(homePath, ['.config', 'opencode'], 'config');
  const configRoot = join(homePath, '.config', 'opencode');
  const pluginsRoot = join(configRoot, 'plugins');
  const pluginDestination = join(pluginsRoot, PLUGIN_ID);
  const configPath = join(configRoot, CONFIG_NAME);
  const configPathAlt = join(configRoot, CONFIG_NAME_ALT);
  const dataChain = plainChain(homePath, ['.local', 'share', 'opencode'], 'data');
  const dataRoot = join(homePath, '.local', 'share', 'opencode');
  const mailboxDestination = join(dataRoot, 'opencrew');

  // Partial fresh-install footprint first: an earlier attempt's lock,
  // staging directories or published destinations refuse further automatic
  // installation with the exact operational disposition.
  const markers = fs.readdirSync(homePath).filter(name => FOOTPRINT_NAME.test(name)).sort();
  if (markers.length || existsAny(join(homePath, LOCK_NAME))) {
    refuse(`a previous fresh-install attempt left state in the target home (${markers.join(', ') || LOCK_NAME}); refusing further automatic installation with no deletion or overwrite. Operational disposition: ${footprintDisposition(homePath, { mailboxDestination, pluginDestination, configPath, configPathAlt })}. Reconcile these paths manually before re-running preflight.`);
  }

  // Blank profile: no existing config in either accepted spelling.
  refuseExisting(configPath, `target config ${CONFIG_NAME}`);
  refuseExisting(configPathAlt, `target alternate config ${CONFIG_NAME_ALT}`);

  // Conservative blank-plugin check: the plugins directory may exist only
  // as a plain, completely empty directory. Any plugin name, known older
  // backup or leftover work area is a refusal.
  if (configChain.exists) {
    const pluginsNode = fs.lstatSync(pluginsRoot, { throwIfNoEntry: false });
    if (pluginsNode) {
      if (pluginsNode.isSymbolicLink() || !pluginsNode.isDirectory()) {
        refuse(`the plugins directory ${pluginsRoot} exists but is ${classify(pluginsNode)}; only a plain directory is allowed.`);
      }
      const entries = fs.readdirSync(pluginsRoot);
      if (entries.length) {
        refuse(`the plugins directory ${pluginsRoot} is not empty (${entries.sort().join(', ')}); a blank profile with no older plugin install is required.`);
      }
    }
    for (const name of fs.readdirSync(configRoot)) {
      if (name !== 'plugins') {
        refuse(`the target config directory ${configRoot} already contains ${JSON.stringify(name)}; a blank profile is required and nothing existing is touched.`);
      }
    }
  }
  refuseExisting(pluginDestination, 'target plugin directory');

  // Legacy mailbox/permit footprint: any opencrew or session-link entry in the data
  // root (including backups) is a conservative refusal.
  if (dataChain.exists) {
    const legacy = fs.readdirSync(dataRoot).filter(name => MAILBOX_NAME.test(name));
    if (legacy.length) {
      refuse(`the target data directory ${dataRoot} already contains ${legacy.sort().map(name => JSON.stringify(name)).join(', ')}; a blank profile with no legacy mailbox or permit footprint is required.`);
    }
  }
  refuseExisting(mailboxDestination, 'target mailbox directory');

  // The pinned release package, verified independently and in full.
  const pkg = inspectHandoffPackage(packageDirectory, FRESH_RELEASE_MANIFEST_SHA256);
  if (pkg.version !== FRESH_RELEASE_VERSION) {
    refuse(`the package declares version ${pkg.version}; this lane installs exactly the archived qualified ${FRESH_RELEASE_VERSION} artifact.`);
  }
  if (pkg.fileCount !== FRESH_RELEASE_FILE_COUNT) {
    refuse(`the package lists ${pkg.fileCount} files; the pinned ${FRESH_RELEASE_VERSION} artifact carries exactly ${FRESH_RELEASE_FILE_COUNT}.`);
  }
  const packagePath = resolve(packageDirectory);
  const homeKey = key(homePath), packageKey = key(packagePath);
  if (homeKey === packageKey || homeKey.startsWith(packageKey + sep) || packageKey.startsWith(homeKey + sep)) {
    refuse('the release package must live outside the target home; staging and publication happen inside the home only.');
  }

  // The approval digest binds home, all destinations, the exact release
  // manifest digest and the expected absence set. It is only valid while
  // the verified state holds exactly, and never implies permanent approval.
  const binding = {
    v: 1,
    home: homePath,
    homeIdentity,
    destinations: { mailbox: mailboxDestination, plugin: pluginDestination, config: configPath },
    configName: CONFIG_NAME,
    manifestSha256: FRESH_RELEASE_MANIFEST_SHA256,
    absent: [configPath, configPathAlt, pluginDestination, mailboxDestination].sort(),
  };
  return {
    homePath, configRoot, pluginsRoot, pluginDestination, configPath, configPathAlt,
    dataRoot, mailboxDestination, packagePath, pkg, binding,
    approval: sha256(Buffer.from(JSON.stringify(binding), 'utf8')),
  };
}

/**
 * Frozen installer factory. See the module header for the exact contract.
 */
export function createFreshCrewInstaller(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createFreshCrewInstaller requires an options object.');
  }
  for (const name of Object.keys(options)) {
    if (!OPTION_KEYS.includes(name)) {
      throw new TypeError(`createFreshCrewInstaller accepts only ${OPTION_KEYS.join(', ')}; got ${name}.`);
    }
  }
  const { home, packageDirectory, assertOffline, initializeMailbox, onBoundary } = options;
  requireString(home, 'target home');
  requireString(packageDirectory, 'package directory');
  if (typeof assertOffline !== 'function') throw new TypeError('createFreshCrewInstaller requires an assertOffline(home) writer fence function.');
  if (typeof initializeMailbox !== 'function') throw new TypeError('createFreshCrewInstaller requires the trusted initializeMailbox(db) bootstrap function.');
  if (onBoundary !== undefined && typeof onBoundary !== 'function') throw new TypeError('createFreshCrewInstaller onBoundary must be a function.');

  // The injected synchronous offline writer fence, invoked before every
  // publication (and once at the start of apply). No process probing or
  // credentials parsing ever happens in this core.
  const requireOffline = () => {
    const fence = assertOffline(home);
    if (fence !== undefined && fence !== true) {
      throw new Error('OpenCrew fresh install refused: the offline writer fence reported the profile is not proven offline. Nothing was published.');
    }
  };

  function boundary(planId, name, status, evidence) {
    const record = Object.freeze({
      type: 'boundary', boundary: name, status, planId,
      evidence: Object.freeze({ ...evidence }),
      at: nowIso(),
    });
    if (onBoundary) onBoundary(name, record);
  }

  async function preflight() {
    const state = inspectTargetState(home, packageDirectory);
    return Object.freeze({
      installer: 'opencrew-fresh-install',
      targetHome: state.homePath,
      packageDirectory: state.packagePath,
      packageVersion: state.pkg.version,
      packageFileCount: state.pkg.fileCount,
      manifestSha256: FRESH_RELEASE_MANIFEST_SHA256,
      keyless: true,
      operatorPublicKey: null,
      installedRunMode: 'paused',
      destinations: Object.freeze({
        mailbox: state.mailboxDestination,
        plugin: state.pluginDestination,
        config: state.configPath,
      }),
      configName: CONFIG_NAME,
      requiredAbsent: Object.freeze([...state.binding.absent]),
      boundaries: BOUNDARY_NAMES,
      approval: state.approval,
    });
  }

  function validateStagedMailbox(db) {
    const pragma = (name) => db.prepare(`PRAGMA ${name}`).get();
    const quickCheck = pragma('main.quick_check(1)');
    if (quickCheck?.quick_check !== 'ok') {
      refuse('the staged mailbox failed integrity check; nothing was published.');
    }
    if (pragma('journal_mode')?.journal_mode !== 'wal') {
      refuse('the staged mailbox is not in WAL mode; nothing was published.');
    }
    if (pragma('main.user_version')?.user_version !== 2) {
      refuse('the staged mailbox does not record mailbox schema version 2; nothing was published.');
    }
    try {
      assertActivationCatalog(db,2);
      if (makeRunMode(db).read().mode !== 'paused') throw new Error('not paused');
    } catch {
      refuse('the staged mailbox lacks the exact activation catalog and one paused run-mode policy; nothing was published.');
    }
    const tables=db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name<>'crew_run_mode'").all();
    for (const {name} of tables) {
      const table=`"${name.replaceAll('"','""')}"`;
      if (db.prepare(`SELECT 1 FROM main.${table} LIMIT 1`).get()) refuse('the staged mailbox is not empty; nothing was published.');
    }
  }

  async function apply(input) {
    if (process.platform !== 'win32') refuse('publication is supported on Windows only.');
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw new TypeError('apply requires an { approval } object.');
    }
    const keys = Object.keys(input);
    if (keys.some(name => name !== 'approval') || typeof input.approval !== 'string' || !SHA256_HEX.test(input.approval)) {
      throw new TypeError('apply requires a fresh 64-character lowercase-hex preflight approval digest.');
    }
    // A fresh, complete re-check of the whole state before any work, and
    // the approval must bind to exactly this state.
    const state = inspectTargetState(home, packageDirectory);
    if (state.approval !== input.approval) {
      refuse('the approval does not bind to the currently verified target state; run a fresh preflight. Nothing was written.');
    }
    const planId = randomUUID();
    boundary(planId, 'intent', 'green', { home: state.homePath, manifestSha256: FRESH_RELEASE_MANIFEST_SHA256 });
    requireOffline();
    function assertSameHome() {
      const actual=plainHome(state.homePath);
      if (actual.dev!==state.binding.homeIdentity.dev || actual.ino!==state.binding.homeIdentity.ino) refuse('the target home changed after approval.');
    }
    assertSameHome();

    // Exclusive installer lock, outside the plugin discovery tree. A left
    // over lock is an interrupted prior attempt: refuse with the exact
    // disposition and never delete or overwrite anything.
    const lockPath = join(state.homePath, LOCK_NAME);
    if (existsAny(lockPath)) {
      refuse(`a previous fresh-install attempt holds the installer lock; refusing further automatic installation. Operational disposition: ${footprintDisposition(state.homePath, state)}. Nothing was deleted or overwritten.`);
    }
    fs.writeFileSync(lockPath, `${JSON.stringify({ v: 1, planId, createdAt: nowIso(), targetHome: state.homePath })}\n`, { flag: 'wx', flush: true });
    boundary(planId, 'lock-acquired', 'green', { lock: LOCK_NAME });

    const stageRoot = join(state.homePath, `${STAGE_PREFIX}${planId}`);
    if (existsAny(stageRoot)) {
      refuse(`the staging path ${stageRoot} already exists; refusing with no deletion. Operational disposition: ${footprintDisposition(state.homePath, state)}.`);
    }
    fs.mkdirSync(stageRoot);
    let completed = false;
    let stagingRemaining = false;
    let lockReleased = true;
    let mailboxIdentity = null;
    try {
      // ---- stage the fresh mailbox in its own directory ----
      const stagedMailbox = join(stageRoot, 'mailbox');
      fs.mkdirSync(stagedMailbox);
      const stagedDbPath = join(stagedMailbox, 'mailbox.db');
      fs.closeSync(fs.openSync(stagedDbPath, 'wx')); // exclusive creation of the owned file
      let db;
      try {
        db = new DatabaseSync(stagedDbPath);
        initializeMailbox(db);
        validateStagedMailbox(db);
      } finally {
        try { db?.close(); } catch { /* the refusal below reports the state */ }
      }
      const dbStat = fs.lstatSync(stagedDbPath, { bigint: true });
      if (!dbStat.isFile() || dbStat.isSymbolicLink() || dbStat.nlink !== 1n) {
        refuse('the staged mailbox database is not a plain single-link regular file; nothing was published.');
      }
      if (dbStat.ino <= 0n) {
        refuse('the staged mailbox has no stable file identity; nothing was published.');
      }
      const identity = Object.freeze({ dev: String(dbStat.dev), ino: String(dbStat.ino) });
      mailboxIdentity = identity;

      // Both bound production protocol permits, staged next to the mailbox
      // and validated with the production readers before anything is
      // published. The original-style v1 activation permit pins the exact
      // 0.4 baseline manifest; the canonical v2 supervision-release permit
      // binds this exact release manifest, the whole activation permit
      // bytes, the same bigint mailbox identity and operatorPublicKey null.
      const activationPermitBytes = Buffer.from(JSON.stringify({
        version: 1, planId, packageSha256: SUPERVISION_BASELINE_MANIFEST_SHA256, mailboxIdentity,
      }), 'utf8');
      fs.writeFileSync(join(stagedMailbox, 'activation.json'), activationPermitBytes, { flag: 'wx', flush: true });
      const productionPermitBytes = canonicalProductionSupervisionPermit({
        version: 2, planId, baselineManifestSha256: SUPERVISION_BASELINE_MANIFEST_SHA256,
        packageSha256: FRESH_RELEASE_MANIFEST_SHA256, mailboxIdentity,
        activationPermitSha256: sha256(activationPermitBytes), operatorPublicKey: null,
      });
      fs.writeFileSync(join(stagedMailbox, SUPERVISION_RELEASE_NAME), productionPermitBytes, { flag: 'wx', flush: true });
      readActivationPermit({ directory: stagedMailbox, packageSha256: SUPERVISION_BASELINE_MANIFEST_SHA256 });
      readProductionSupervisionPermit({ directory: stagedMailbox, packageSha256: FRESH_RELEASE_MANIFEST_SHA256 });
      boundary(planId, 'mailbox-staged', 'green', { mailboxIdentity });

      // ---- stage the package copy and verify it independently ----
      const stagedPackage = join(stageRoot, 'package');
      for (const entry of state.pkg.files) {
        const target = join(stagedPackage, ...entry.path.split('/'));
        fs.mkdirSync(dirname(target), { recursive: true });
        fs.copyFileSync(join(state.pkg.packageDirectory, entry.path), target, fs.constants.COPYFILE_EXCL);
      }
      fs.copyFileSync(state.pkg.manifestPath, join(stagedPackage, MANIFEST_NAME), fs.constants.COPYFILE_EXCL);
      const stagedPkg = inspectHandoffPackage(stagedPackage, FRESH_RELEASE_MANIFEST_SHA256);
      if (stagedPkg.fileCount !== FRESH_RELEASE_FILE_COUNT || stagedPkg.version !== FRESH_RELEASE_VERSION) {
        refuse('the staged package copy did not verify against the pinned release; nothing was published.');
      }
      boundary(planId, 'package-staged', 'green', { manifestSha256: FRESH_RELEASE_MANIFEST_SHA256, files: stagedPkg.fileCount });

      // ---- stage the explicit file URI config (published last) ----
      const configBytes = Buffer.from(`${JSON.stringify({ plugin: [pathToFileURL(state.pluginDestination).href] })}\n`, 'utf8');
      const stagedConfig = join(stageRoot, CONFIG_NAME);
      fs.writeFileSync(stagedConfig, configBytes, { flag: 'wx', flush: true });

      // ---- publication: mailbox, then package, then config ----
      boundary(planId, 'mailbox-published', 'red', {});
      requireOffline();assertSameHome();
      prepareParent(state.homePath,['.local','share','opencode']);
      refuseExisting(state.mailboxDestination, 'mailbox destination');
      fs.renameSync(stagedMailbox, state.mailboxDestination);
      boundary(planId, 'mailbox-published', 'green', { directory: state.mailboxDestination });
      // The published mailbox keeps its staged identity and both permits.
      readActivationPermit({ directory: state.mailboxDestination, packageSha256: SUPERVISION_BASELINE_MANIFEST_SHA256 });
      readProductionSupervisionPermit({ directory: state.mailboxDestination, packageSha256: FRESH_RELEASE_MANIFEST_SHA256 });
      const publishedDb = fs.lstatSync(join(state.mailboxDestination, 'mailbox.db'), { bigint: true });
      if (String(publishedDb.dev) !== mailboxIdentity.dev || String(publishedDb.ino) !== mailboxIdentity.ino) {
        refuse('the published mailbox did not keep its permit-bound file identity; the install is incomplete and no partial state was claimed successful.');
      }

      boundary(planId, 'package-published', 'red', {});
      requireOffline();assertSameHome();
      prepareParent(state.homePath,['.config','opencode','plugins']);
      refuseExisting(state.configPath,'config destination');
      refuseExisting(state.configPathAlt,'alternate config destination');
      refuseExisting(state.pluginDestination, 'plugin destination');
      fs.renameSync(stagedPackage, state.pluginDestination);
      boundary(planId, 'package-published', 'green', { directory: state.pluginDestination });
      inspectHandoffPackage(state.pluginDestination, FRESH_RELEASE_MANIFEST_SHA256);

      boundary(planId, 'config-published', 'red', {});
      requireOffline();assertSameHome();
      prepareParent(state.homePath,['.config','opencode']);
      refuseExisting(state.configPath, 'config destination');
      refuseExisting(state.configPathAlt, 'alternate config destination');
      // Windows file rename can replace a destination. A hard-link insert
      // publishes the flushed bytes only when the destination is absent.
      fs.linkSync(stagedConfig, state.configPath);
      fs.unlinkSync(stagedConfig);
      boundary(planId, 'config-published', 'green', { file: state.configPath });
      if (!fs.readFileSync(state.configPath).equals(configBytes)) {
        refuse('the published config bytes differ from the staged verified bytes; the install is incomplete and no partial state was claimed successful.');
      }
      boundary(planId, 'install-verified', 'green', { manifestSha256: FRESH_RELEASE_MANIFEST_SHA256, mailboxIdentity });
      completed = true;
    } finally {
      // Only the artifacts created by this very attempt are ever removed,
      // and only after a fully verified install: the staging root is empty
      // by construction and the lock is this attempt's own mutex. On any
      // failure both stay on disk as the operational disposition.
      if (completed) {
        try { fs.rmdirSync(stageRoot); } catch { /* reported below */ }
        stagingRemaining = fs.existsSync(stageRoot);
        try { fs.unlinkSync(lockPath); } catch { lockReleased = false; }
      }
    }
    return Object.freeze({
      applied: true,
      planId,
      targetHome: state.homePath,
      packageVersion: FRESH_RELEASE_VERSION,
      manifestSha256: FRESH_RELEASE_MANIFEST_SHA256,
      keyless: true,
      operatorPublicKey: null,
      installedRunMode: 'paused',
      published: Object.freeze({
        mailbox: state.mailboxDestination,
        plugin: state.pluginDestination,
        config: state.configPath,
      }),
      mailboxIdentity: Object.freeze({ dev: mailboxIdentity.dev, ino: mailboxIdentity.ino }),
      stagingCleanupComplete: !stagingRemaining,
      lockReleased,
    });
  }

  return Object.freeze({ preflight: Object.freeze(preflight), apply: Object.freeze(apply) });
}

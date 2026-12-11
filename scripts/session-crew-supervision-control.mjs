#!/usr/bin/env node
// Local operator command for Session Crew supervision control on Windows.
//
// On a 0.5.0 supervision-release installation it reports and changes the
// store-wide run mode, prepares an unsigned supervisor grant draft from
// trusted native scope, and exclusively publishes one separately signed
// grant. On the old 0.4.0 activation installation the exact existing
// operator (scripts/session-crew-live-run-mode.mjs) is delegated to
// unchanged for status/pause/resume.
//
// Not a plugin, RPC method, agent tool or installer path. No role, key,
// provider, database or home can be chosen on the command line: the
// standard local Windows profile and the canonical default OpenCode paths
// are the only ones accepted. The operator private key is never read,
// written, held or transported here; publication only copies already
// separately signed bytes after full reverification.
//
// The completed production plan/journal verification in this lane follows
// the exact shapes committed by the cutover engine owner (work root
// .config/opencode/.session-crew-supervision-production, sealed
// intent.json, journal.jsonl boundary records, shared
// .config/opencode/.session-crew-activation/installer.lock). This command
// reuses the engine's committed wire shapes read-only and never invokes
// any engine write or recovery path.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { assertActivationCatalog } from '../src/messaging/activation-schema.js';
import { ACTIVATION_PERMIT_NAME, readActivationPermit } from '../src/messaging/activation-permit.js';
import { readReleaseProfile, readSupervisionReleaseProfile, verifyManifestFiles } from '../src/messaging/release-profile.js';
import { makeRunMode } from '../src/messaging/run-mode.js';
import { isArchived } from '../src/messaging/peer-text.js';
import { SUPERVISION_BASELINE_MANIFEST_SHA256, SUPERVISION_RELEASE_NAME } from '../src/messaging/supervision-release-guard.js';
import { readProductionSupervisionPermit } from '../src/messaging/supervision/production-permit.js';
import { readSupervisionAuthorPlan } from '../src/messaging/supervision/author-plan.js';
import { draftSupervisionGrant } from '../src/messaging/supervision/authority.js';
import { GRANT_NAME, MAX_GRANT_BYTES, parseSignedGrant } from '../src/messaging/supervision/grant.js';
import { createAssignmentTools } from '../src/messaging/assignments.js';
import { runLiveModeOperator } from './session-crew-live-run-mode.mjs';
import { HANDOFF_MANIFEST_SHA256, PRODUCTION_MANIFEST } from './session-crew-production-proof.mjs';

const usage = [
  'Usage:',
  '  node scripts/session-crew-supervision-control.mjs status|pause|resume',
  '  node scripts/session-crew-supervision-control.mjs draft --manager <session-id> --run <run-id> --ttl-minutes <1..1440> --out <absolute new unsigned draft file>',
  '  node scripts/session-crew-supervision-control.mjs publish --grant <absolute signed grant file>',
  'No role, key, provider, database or home can be chosen on the command line.',
].join('\n');

const MODE_COMMANDS = Object.freeze(['status', 'pause', 'resume']);
// The five forward boundaries of a completed production cutover, exactly
// as the engine owner committed them; a green conservative-return boundary
// for the same plan means the profile was rolled back, not completed.
const FORWARD_BOUNDARIES = Object.freeze(['intent', 'code-staged', 'baseline-retired', 'code-installed', 'marker-published']);
const RETURN_BOUNDARIES = Object.freeze(['baseline-returned', 'grant-archived', 'marker-retracted', 'plan-retracted']);
const PRODUCTION_BOUNDARIES = Object.freeze([...FORWARD_BOUNDARIES, ...RETURN_BOUNDARIES]);
const WORK_ROOT_NAME = '.session-crew-supervision-production';
const INTENT_NAME = 'intent.json';
const JOURNAL_NAME = 'journal.jsonl';
const INTENT_MAX_BYTES = 16_384;
const JOURNAL_MAX_BYTES = 262_144;
const INTENT_KEYS = Object.freeze([
  'activationPermitSha256', 'baselineManifestSha256', 'createdAt', 'mailboxIdentity', 'mailboxPath',
  'operatorPublicKey', 'original', 'packageDirectory', 'packageSha256', 'planId', 'pluginDirectory',
  'qualificationSha256', 'type', 'version',
]);
const BOUNDARY_RECORD_KEYS = Object.freeze(['at', 'boundary', 'evidence', 'planId', 'status', 'type']);
const INTENT_TYPE = 'production-supervision-cutover-intent';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX64 = /^[a-f0-9]{64}$/;
const SESSION_ID = /^ses_[A-Za-z0-9_-]{1,127}$/;
const RUN_ID = /^run_[a-z0-9-]{1,96}$/;
const DECIMAL_ID = /^(?:0|[1-9]\d{0,19})$/;
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/;

const key = value => resolve(value).toLowerCase();
const sameFile = (a, b) => Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
const identity = stat => ({ dev: String(stat.dev), ino: String(stat.ino) });
const pathKey = value => process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value);

function plain(file, { directory = false, optional = false } = {}) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: !optional });
  if (!stat && optional) return null;
  if (!stat || stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) ||
      key(realpathSync(file)) !== key(file)) throw new Error('The Session Crew paths contain an unexpected file, hard link or directory alias.');
  return stat;
}

function sameStableFile(before, after) {
  return after.isFile() && !after.isSymbolicLink() && after.nlink === 1n &&
    before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
    before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

// A bounded, stable, single-link plain input read: the same read lease the
// offline signer uses. The file must be the real path, must not change
// across the read, and is never followed through any link or alias.
function readBoundedPlainInput(file, bound, label) {
  if (typeof file !== 'string' || file.trim() !== file || file.length === 0 || CONTROLS.test(file) || !isAbsolute(file)) {
    throw new Error(`Provide an absolute plain path to the ${label}.`);
  }
  const at = resolve(file);
  if (pathKey(realpathSync(at)) !== pathKey(at)) throw new Error(`The ${label} path must be the real path, not a link or name alias.`);
  const before = lstatSync(at, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n) throw new Error(`The ${label} must be a plain single-link file.`);
  if (before.size < 1n || before.size > BigInt(bound)) throw new Error(`The ${label} is empty or exceeds the ${bound}-byte bound.`);
  const bytes = Buffer.alloc(Number(before.size));
  let fd;
  try {
    fd = openSync(at, 'r');
    if (!sameStableFile(before, fstatSync(fd, { bigint: true }))) throw new Error(`The ${label} changed before reading; nothing was accepted.`);
    for (let offset = 0; offset < bytes.length;) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read === 0) throw new Error(`The ${label} was truncated while reading.`);
      offset += read;
    }
    if (!sameStableFile(before, fstatSync(fd, { bigint: true })) || !sameStableFile(before, lstatSync(at, { bigint: true }))) {
      throw new Error(`The ${label} changed while reading; nothing was accepted.`);
    }
    return bytes;
  } finally { if (fd !== undefined) closeSync(fd); }
}

// An exclusive new-file write: never overwrites, flushes, and only reports
// success when the exact bytes read back from the same stable file.
function writeExclusiveNewFile(file, bytes, label) {
  const at = resolve(file);
  if (typeof file !== 'string' || !isAbsolute(at) || CONTROLS.test(file)) {
    throw new Error(`The ${label} output must be an absolute path.`);
  }
  const parent = dirname(at);
  if (pathKey(realpathSync(parent)) !== pathKey(parent)) throw new Error(`The ${label} output parent must be the real directory, not a link or name alias.`);
  if (existsSync(at)) throw new Error(`Refusing to overwrite an existing ${label} file.`);
  let fd;
  try {
    fd = openSync(at, 'wx');
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    if (error?.code === 'EEXIST') throw new Error(`Refusing to overwrite an existing ${label} file.`);
    throw error;
  }
  closeSync(fd);
  try {
    if (!readBoundedPlainInput(at, Math.max(bytes.length, 1) * 2, `${label} output`).equals(bytes)) {
      throw new Error(`The written ${label} file does not match the prepared bytes.`);
    }
  } catch (error) {
    if (!existsSync(at)) throw error;
    try { unlinkSync(at); } catch { /* keep the original failure */ }
    throw error;
  }
  return at;
}

function getPaths(home, env, platform) {
  if (platform !== 'win32' || !isAbsolute(home) || !env.USERPROFILE || key(home) !== key(env.USERPROFILE)) {
    throw new Error('This command requires the standard local Windows OpenCode profile.');
  }
  for (const option of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'OPENCODE_CONFIG_DIR', 'SESSION_LINK_DATA_DIR']) {
    if (env[option]) throw new Error(`A non-default OpenCode path is configured (${option}); no supervision control action is permitted.`);
  }
  const config = join(home, '.config', 'opencode');
  const dir = join(home, '.local', 'share', 'opencode', 'session-link');
  const work = join(config, '.session-crew-activation');
  return {
    home, pkg: join(config, 'plugins', 'opencode-session-link'), dir,
    db: join(dir, 'mailbox.db'), work, lock: join(work, 'installer.lock'),
    productionWork: join(config, WORK_ROOT_NAME),
    activation: join(dir, ACTIVATION_PERMIT_NAME),
    permit: join(dir, SUPERVISION_RELEASE_NAME),
    grant: join(dir, GRANT_NAME),
  };
}

// ------------------------------------------------------------------ parsing

function parseFlags(args, names, label) {
  const out = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    if (!(flag in names) || Object.prototype.hasOwnProperty.call(out, names[flag])) throw new Error(usage);
    const value = args[i + 1];
    if (value === undefined || value.startsWith('-')) throw new Error(usage);
    out[names[flag]] = value;
  }
  if (Object.keys(out).length !== Object.keys(names).length) {
    throw new Error(`${label} requires exactly the options ${Object.keys(names).join(', ')}.`);
  }
  return out;
}

const NATIVE_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/;

function parseArguments(argv) {
  if (!Array.isArray(argv) || argv.length === 0 || argv.some(a => typeof a !== 'string')) throw new Error(usage);
  const [command] = argv;
  if (MODE_COMMANDS.includes(command)) {
    if (argv.length !== 1) throw new Error(usage);
    return { command };
  }
  if (command === 'draft') {
    const options = parseFlags(argv.slice(1), { '--manager': 'manager', '--run': 'run', '--ttl-minutes': 'ttl', '--out': 'out' }, 'draft');
    if (!SESSION_ID.test(options.manager)) throw new Error('draft requires an exact manager session ID (ses_...).');
    if (!RUN_ID.test(options.run)) throw new Error('draft requires an exact run ID (run_...).');
    if (!/^\d+$/.test(options.ttl) || !Number.isSafeInteger(Number(options.ttl)) || Number(options.ttl) < 1 || Number(options.ttl) > 1440) {
      throw new Error('draft requires --ttl-minutes as an integer from 1 to 1440.');
    }
    if (!NATIVE_ABSOLUTE.test(options.out)) throw new Error('draft requires an absolute path for the new unsigned draft file.');
    return { command, options: { ...options, ttlMinutes: Number(options.ttl) } };
  }
  if (command === 'publish') {
    const options = parseFlags(argv.slice(1), { '--grant': 'grant' }, 'publish');
    if (!NATIVE_ABSOLUTE.test(options.grant)) throw new Error('publish requires an absolute path to the signed grant file.');
    return { command, options };
  }
  throw new Error(usage);
}

// -------------------------------------------- completed production plan read

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value, keys, label) {
  if (!isPlainObject(value)) throw new Error(`The sealed production ${label} is not a JSON object.`);
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((k, i) => k !== expected[i])) {
    throw new Error(`The sealed production ${label} has unexpected or missing fields; no action is permitted.`);
  }
  return true;
}

function decimalIdentity(value, label) {
  if (typeof value !== 'string' || !DECIMAL_ID.test(value)) {
    throw new Error(`The sealed production ${label} is not a canonical decimal identity.`);
  }
  return value;
}

// Read-only parse of the production work root, pinned to the exact shapes
// the cutover engine owner committed for the production plan and journal.
// The engine's own status() is not constructed here: this lane cannot
// honestly source the qualification receipt digest its constructor wants,
// and the independent read is the coordinated verification seam.
function readProductionPlan(paths, permit) {
  if (!plain(paths.productionWork, { directory: true, optional: true })) {
    throw new Error('The completed production cutover work root is missing; this is not a completed supervision release profile.');
  }
  const intentPath = join(paths.productionWork, INTENT_NAME);
  const journalPath = join(paths.productionWork, JOURNAL_NAME);
  let intentStat = null;
  try { intentStat = plain(intentPath); } catch { throw new Error('The sealed production cutover plan is missing; this is not a completed supervision release profile.'); }
  if (intentStat.size < 1n || intentStat.size > BigInt(INTENT_MAX_BYTES)) {
    throw new Error('The sealed production cutover plan is missing or larger than expected.');
  }
  let intent;
  try { intent = JSON.parse(readBoundedPlainInput(intentPath, INTENT_MAX_BYTES, 'sealed production plan').toString('utf8')); }
  catch { throw new Error('The sealed production cutover plan is unreadable.'); }
  exactKeys(intent, INTENT_KEYS, 'cutover plan');
  if (intent.type !== INTENT_TYPE || intent.version !== 1) throw new Error('The sealed production cutover plan has an unknown type or version.');
  if (typeof intent.planId !== 'string' || !UUID_V4.test(intent.planId) || intent.planId !== permit.planId) {
    throw new Error('The sealed production cutover plan does not match the published supervision permit.');
  }
  if (!Number.isSafeInteger(intent.createdAt) || intent.createdAt < 0) throw new Error('The sealed production cutover plan has an invalid creation time.');
  if (typeof intent.pluginDirectory !== 'string' || pathKey(intent.pluginDirectory) !== pathKey(paths.pkg) ||
      typeof intent.mailboxPath !== 'string' || pathKey(intent.mailboxPath) !== pathKey(paths.db)) {
    throw new Error('The sealed production cutover plan does not bind this installation\'s canonical plugin and mailbox paths.');
  }
  if (typeof intent.packageDirectory !== 'string' || !isAbsolute(intent.packageDirectory) || intent.packageDirectory.length > 2048 || CONTROLS.test(intent.packageDirectory)) {
    throw new Error('The sealed production cutover plan has an invalid package directory.');
  }
  if (intent.packageSha256 !== permit.packageSha256 || intent.baselineManifestSha256 !== permit.baselineManifestSha256 ||
      intent.activationPermitSha256 !== permit.activationPermitSha256 || intent.operatorPublicKey !== permit.operatorPublicKey) {
    throw new Error('The sealed production cutover plan does not match the published supervision permit.');
  }
  if (typeof intent.qualificationSha256 !== 'string' || !HEX64.test(intent.qualificationSha256)) {
    throw new Error('The sealed production cutover plan has an invalid qualification digest.');
  }
  const mailboxIdentity = intent.mailboxIdentity;
  if (!isPlainObject(mailboxIdentity) || Object.keys(mailboxIdentity).sort().join(',') !== 'dev,ino' ||
      decimalIdentity(mailboxIdentity.dev, 'plan mailbox dev') !== permit.mailboxIdentity.dev ||
      decimalIdentity(mailboxIdentity.ino, 'plan mailbox ino') !== permit.mailboxIdentity.ino) {
    throw new Error('The sealed production cutover plan does not bind the permit\'s exact mailbox.');
  }
  const original = intent.original;
  // `original.digest` is the engine's independent whole-mailbox-bytes digest
  // recorded at seal time; the mailbox itself is already exact-bound through
  // the permit identity checks above. Only its shape is pinned here.
  if (!isPlainObject(original) || Object.keys(original).sort().join(',') !== 'digest,fingerprint' ||
      typeof original.digest !== 'string' || !HEX64.test(original.digest) ||
      !isPlainObject(original.fingerprint) || typeof original.fingerprint.sha256 !== 'string' || !HEX64.test(original.fingerprint.sha256)) {
    throw new Error('The sealed production cutover plan has an invalid original mailbox record.');
  }

  let journalStat;
  try { journalStat = plain(journalPath); } catch { throw new Error('The production cutover journal is missing; this is not a completed supervision release profile.'); }
  if (journalStat.size < 1n || journalStat.size > BigInt(JOURNAL_MAX_BYTES)) {
    throw new Error('The production cutover journal is empty or larger than expected.');
  }
  const text = readBoundedPlainInput(journalPath, JOURNAL_MAX_BYTES, 'production cutover journal').toString('utf8');
  const lines = text.split('\n');
  if (lines[lines.length - 1] !== '' || lines.length < 2 || lines.length > 1024) {
    throw new Error('The production cutover journal is not a bounded newline-terminated record list.');
  }
  const states = new Map();
  for (const line of lines.slice(0, -1)) {
    let record;
    try { record = JSON.parse(line); } catch { throw new Error('The production cutover journal holds an unreadable record.'); }
    exactKeys(record, BOUNDARY_RECORD_KEYS, 'journal record');
    if (record.type !== 'boundary' || !PRODUCTION_BOUNDARIES.includes(record.boundary) ||
        !['red', 'green'].includes(record.status) || typeof record.planId !== 'string' || !UUID_V4.test(record.planId) ||
        !Number.isSafeInteger(record.at) || record.at <= 0) {
      throw new Error('The production cutover journal holds a record outside the committed shape.');
    }
    if (record.planId === intent.planId) states.set(record.boundary, record.status);
  }
  for (const boundary of FORWARD_BOUNDARIES) {
    if (states.get(boundary) !== 'green') {
      throw new Error('The production cutover is incomplete for the sealed plan; use the installer recovery procedure.');
    }
  }
  for (const boundary of RETURN_BOUNDARIES) {
    if (states.get(boundary) === 'green') {
      throw new Error('The sealed production cutover plan was returned to the 0.4 baseline; this is not a completed 0.5 profile.');
    }
  }
  return Object.freeze({ planId: intent.planId, createdAt: intent.createdAt, qualificationSha256: intent.qualificationSha256 });
}

// Full read-only verification of the qualified 0.5 installation binding.
function verifyProductionBinding(paths) {
  for (const dir of [paths.home, paths.pkg, paths.dir, paths.work]) plain(dir, { directory: true });
  const discovered = readReleaseProfile(join(paths.pkg, 'dist'));
  const handoff = discovered?.manifestSha256 === HANDOFF_MANIFEST_SHA256;
  const profile = handoff ? discovered : readSupervisionReleaseProfile(join(paths.pkg, 'dist'));
  if (!profile) throw new Error('This command requires the exact qualified Session Crew supervision release 0.5.0 installation.');
  if (!handoff && profile.manifestSha256 !== PRODUCTION_MANIFEST) {
    throw new Error(`The installed supervision release manifest hashes to ${profile.manifestSha256}, not the qualified release ${PRODUCTION_MANIFEST}.`);
  }
  verifyManifestFiles(profile);
  const permit = readProductionSupervisionPermit({ directory: paths.dir, packageSha256: profile.manifestSha256 });
  if (handoff && permit.operatorPublicKey !== null) throw new Error('The handoff-only update supports the exact keyless profile only.');
  const mailbox = identity(plain(paths.db));
  if (!sameFile(mailbox, permit.mailboxIdentity)) throw new Error('The live mailbox does not match the production supervision permit.');
  plain(paths.activation);
  const original = readActivationPermit({ directory: paths.dir, packageSha256: SUPERVISION_BASELINE_MANIFEST_SHA256 });
  if (!sameFile(mailbox, original.mailboxIdentity)) throw new Error('The live mailbox does not match the original activation permit.');
  const activationBytes = readBoundedPlainInput(paths.activation, INTENT_MAX_BYTES, 'original activation permit');
  if (createHash('sha256').update(activationBytes).digest('hex') !== permit.activationPermitSha256) {
    throw new Error('The original activation permit bytes do not match the production permit pin.');
  }
  for (const suffix of ['-wal', '-shm', '-journal']) plain(paths.db + suffix, { optional: true });
  // The handoff switch publishes its current manifest last, changing only
  // packageSha256. Verify every other field against the intact original 0.5
  // plan. Runtime and transaction fences still use the actual current permit.
  const plan = readProductionPlan(paths, handoff ? { ...permit, packageSha256: PRODUCTION_MANIFEST } : permit);
  return Object.freeze({ permit, profile, plan, mailbox });
}

function equalProductionPermit(a, b) {
  return a.planId === b.planId && a.packageSha256 === b.packageSha256 && a.activationPermitSha256 === b.activationPermitSha256 &&
    a.operatorPublicKey === b.operatorPublicKey && sameFile(a.mailboxIdentity, b.mailboxIdentity);
}

// ------------------------------------------------------------- transactions

function openExisting(paths, write) {
  // An ordinary writable SQLite open may create a file if it disappears
  // after the stat. SQLite URI mode=rw (not rwc) prevents that even on this race.
  const uri = pathToFileURL(paths.db);
  uri.searchParams.set('mode', write ? 'rw' : 'ro');
  const db = new DatabaseSync(uri, { readOnly: !write, enableForeignKeyConstraints: false });
  try { db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000;'); }
  catch (error) { db.close(); throw error; }
  return db;
}

function readPolicy(db) {
  assertActivationCatalog(db, 2);
  if (db.prepare('PRAGMA main.journal_mode').get().journal_mode !== 'wal') throw new Error('The supervised mailbox must already use WAL.');
  return makeRunMode(db).read();
}

function inTransaction(paths, binding, write, action) {
  const db = openExisting(paths, write);
  let begun = false;
  try {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN DEFERRED');
    begun = true;
    const permitNow = readProductionSupervisionPermit({ directory: paths.dir, packageSha256: binding.permit.packageSha256 });
    if (!equalProductionPermit(permitNow, binding.permit) ||
        !sameFile(identity(plain(paths.db)), binding.permit.mailboxIdentity)) {
      throw new Error('The production permit or mailbox changed while opening it; no action is permitted.');
    }
    const result = action(db, readPolicy(db));
    db.exec('COMMIT');
    begun = false;
    return result;
  } finally {
    if (begun) { try { db.exec('ROLLBACK'); } catch { /* closing also rolls back */ } }
    db.close();
  }
}

async function withInstallLock(paths, action) {
  plain(paths.work, { directory: true });
  let fd;
  try { fd = openSync(paths.lock, 'wx'); }
  catch (error) {
    if (error?.code === 'EEXIST') throw new Error('An activation, installer or run-mode lock exists; this command never steals it.');
    throw error;
  }
  let owned;
  try {
    owned = identity(fstatSync(fd, { bigint: true }));
    writeFileSync(fd, `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`);
    fsyncSync(fd);
    return await action();
  } finally {
    closeSync(fd);
    if (!owned || !sameFile(identity(plain(paths.lock)), owned)) {
      throw new Error('Could not confirm lock ownership at cleanup. Inspect the current mode before retrying.');
    }
    unlinkSync(paths.lock);
  }
}

// ------------------------------------------------------------------ receipts

const receipt = (action, extra, changed) => Object.freeze({
  action, profile: 'supervision-0.5.0', changed,
  scope: 'all Session Crew runs in this mailbox', ...extra,
});

// ------------------------------------------------------------------ commands

async function modeCommand(command, paths, binding, confirm) {
  const observed = inTransaction(paths, binding, false, (_db, policy) => policy);
  const modeReceipt = (action, fields, changed) => receipt(action, { profile: `supervision-${binding.profile.version}`, ...fields }, changed);
  if (command === 'status') {
    return modeReceipt('status', {
      mode: observed.mode, epoch: observed.epoch, updatedAt: observed.updatedAt,
      planId: binding.plan.planId, supervisionConfigured: binding.permit.operatorPublicKey !== null,
      grant: lstatSync(paths.grant, { throwIfNoEntry: false }) ? 'present' : 'absent',
    }, false);
  }
  const desired = command === 'pause' ? 'paused' : 'active';
  if (observed.mode === desired) return modeReceipt(command, { mode: observed.mode, epoch: observed.epoch, updatedAt: observed.updatedAt }, false);
  if (await confirm(command, observed) !== true) throw new Error('Cancelled; no run mode change was made.');

  return withInstallLock(paths, () => {
    verifyProductionBinding(paths);
    return inTransaction(paths, binding, true, (db, current) => {
      if (current.epoch !== observed.epoch || current.mode !== observed.mode || current.updatedAt !== observed.updatedAt) {
        throw new Error('Run mode changed after confirmation; review status before retrying.');
      }
      const epoch = randomUUID();
      const result = db.prepare('UPDATE main.crew_run_mode SET mode=?, epoch=?, updated_at=? WHERE id=1 AND epoch=?')
        .run(desired, epoch, Date.now(), current.epoch);
      if (result.changes !== 1) throw new Error('The exact mode row was not updated.');
      const saved = makeRunMode(db).read();
      if (saved.mode !== desired || saved.epoch !== epoch) throw new Error('Mode readback did not match; the transaction was not committed.');
      return modeReceipt(command, { mode: saved.mode, epoch: saved.epoch, updatedAt: saved.updatedAt }, true);
    });
  });
}

// The read-only mailbox view of the exact run adapter the qualified runtime
// itself uses: the same DB-backed lookup, never a re-implementation.
function runAdapterFor(db, getSessionInfo) {
  return createAssignmentTools({
    db,
    getSessionInfo,
    insertMail() { throw new Error('The supervision control command never writes mailbox mail.'); },
    admitMail() { throw new Error('The supervision control command never writes mailbox mail.'); },
    initialize: false,
  }).runAdapter;
}

async function nativeManager(getSessionInfo, manager) {
  const info = await getSessionInfo(manager);
  if (!info || typeof info !== 'object' || info.id !== manager) {
    throw new Error('The exact native manager session could not be verified; no supervision action was taken.');
  }
  return info;
}

async function draftCommand(paths, binding, options, getSessionInfo) {
  const info = await nativeManager(getSessionInfo, options.manager);
  const db = openExisting(paths, false);
  let draft;
  try {
    draft = draftSupervisionGrant({
      db,
      assignmentAdapter: runAdapterFor(db, getSessionInfo),
      runMode: makeRunMode(db),
      release: { packageSha256: binding.permit.packageSha256, mailboxIdentity: binding.permit.mailboxIdentity },
      nativeManager: info,
      runID: options.run,
      now: Date.now(),
      durationMs: options.ttlMinutes * 60_000,
    });
  } finally { db.close(); }
  if (!draft) {
    throw new Error('No unsigned grant was prepared: the run mode must be active and the exact run, its admitted author plan and the native manager scope must all qualify.');
  }
  writeExclusiveNewFile(options.out, draft.bytes, 'unsigned draft');
  const payload = JSON.parse(draft.bytes.toString('utf8'));
  return receipt('draft', {
    out: resolve(options.out), manager: options.manager, runID: options.run,
    grantID: payload.grantID, epoch: payload.epoch, expiresAt: payload.expiresAt,
    authorDigest: payload.authorDigest, slots: draft.slots,
    scope: 'one fixed review round for this exact run',
  }, true);
}

function verifyGrantScope(db, adapter, payload) {
  const policy = makeRunMode(db).read();
  if (policy.mode !== 'active' || policy.epoch !== payload.epoch) {
    throw new Error('The signed grant epoch is not the current active epoch (pause/resume rotates it); it was not published.');
  }
  const plan = readSupervisionAuthorPlan({ db, assignmentAdapter: adapter, manager: payload.manager, runID: payload.runID, forEnrollment: true });
  if (!plan || plan.authorDigest !== payload.authorDigest) {
    throw new Error('The signed grant does not match the current admitted author plan for that run; it was not published.');
  }
  return plan;
}

async function publishCommand(paths, binding, options, getSessionInfo, confirm) {
  const bytes = readBoundedPlainInput(options.grant, MAX_GRANT_BYTES, 'signed grant');
  const payload = parseSignedGrant(bytes, { publicKey: binding.permit.operatorPublicKey, now: Date.now() });
  if (payload.packageSha256 !== binding.permit.packageSha256) {
    throw new Error('The signed grant pins a different production package; it was not published.');
  }
  if (payload.mailboxIdentity.dev !== binding.permit.mailboxIdentity.dev || payload.mailboxIdentity.ino !== binding.permit.mailboxIdentity.ino) {
    throw new Error('The signed grant names a different mailbox; it was not published.');
  }
  const manager = await nativeManager(getSessionInfo, payload.manager);
  if (isArchived(manager) || manager.projectID !== payload.projectID ||
      pathKey(manager.location?.directory ?? manager.directory) !== pathKey(payload.directory)) {
    throw new Error('The signed grant does not match the manager\'s current native project and location; it was not published.');
  }
  let observed;
  {
    const db = openExisting(paths, false);
    try {
      db.exec('BEGIN DEFERRED');
      observed = verifyGrantScope(db, runAdapterFor(db, getSessionInfo), payload);
      db.exec('COMMIT');
    } finally {
      if (db.isTransaction) { try { db.exec('ROLLBACK'); } catch { /* read-only */ } }
      db.close();
    }
  }
  const prompt = Object.freeze({
    grantID: payload.grantID, runID: payload.runID, manager: payload.manager,
    mode: 'active', epoch: payload.epoch, expiresAt: payload.expiresAt, slots: observed.slots,
  });
  if (await confirm('publish', prompt) !== true) throw new Error('Cancelled; the grant was not published.');

  return withInstallLock(paths, async () => {
    if (lstatSync(paths.grant, { throwIfNoEntry: false })) {
      throw new Error('A supervision grant is already present; publication is exclusive and never overwrites. Replacement requires the separate bounded archival procedure.');
    }
    const fresh = verifyProductionBinding(paths);
    if (!equalProductionPermit(fresh.permit, binding.permit)) {
      throw new Error('The production binding changed after confirmation; review status before retrying.');
    }
    const bytesNow = readBoundedPlainInput(options.grant, MAX_GRANT_BYTES, 'signed grant');
    if (!bytesNow.equals(bytes)) throw new Error('The signed grant file changed after confirmation; review it before retrying.');
    const payloadNow = parseSignedGrant(bytesNow, { publicKey: fresh.permit.operatorPublicKey, now: Date.now() });
    if (payloadNow.grantID !== payload.grantID || payloadNow.epoch !== payload.epoch || payloadNow.authorDigest !== payload.authorDigest ||
        payloadNow.packageSha256 !== fresh.permit.packageSha256 || payloadNow.runID !== payload.runID || payloadNow.manager !== payload.manager) {
      throw new Error('The signed grant changed after confirmation; review it before retrying.');
    }
    const managerNow = await nativeManager(getSessionInfo, payloadNow.manager);
    if (isArchived(managerNow) || managerNow.projectID !== payloadNow.projectID ||
        pathKey(managerNow.location?.directory ?? managerNow.directory) !== pathKey(payloadNow.directory)) {
      throw new Error('The manager\'s native project or location changed after confirmation; the grant was not published.');
    }
    const db = openExisting(paths, true);
    try {
      db.exec('BEGIN IMMEDIATE');
      const permitNow = readProductionSupervisionPermit({ directory: paths.dir, packageSha256: fresh.permit.packageSha256 });
      if (!equalProductionPermit(permitNow, fresh.permit) || !sameFile(identity(plain(paths.db)), fresh.permit.mailboxIdentity)) {
        throw new Error('The production permit or mailbox changed while opening it; the grant was not published.');
      }
      verifyGrantScope(db, runAdapterFor(db, getSessionInfo), payloadNow);
      writeExclusiveNewFile(paths.grant, bytesNow, 'signed grant');
      db.exec('COMMIT');
    } finally {
      if (db.isTransaction) { try { db.exec('ROLLBACK'); } catch { /* closing also rolls back */ } }
      db.close();
    }
    return receipt('publish', {
      grantID: payloadNow.grantID, runID: payloadNow.runID, manager: payloadNow.manager,
      epoch: payloadNow.epoch, expiresAt: payloadNow.expiresAt, published: GRANT_NAME,
      scope: 'one fixed review round for this exact run',
    }, true);
  });
}

// --------------------------------------------------------------------- main

const defaultGetSessionInfo = async id => {
  const { readProductionNativeSession } = await import('./session-crew-production-native-session.mjs');
  return readProductionNativeSession(id);
};

export async function runSupervisionControl(argv, dependencies = {}) {
  if (argv.length === 1 && argv[0] === '--help') return usage;
  const allowed = new Set(['resolveHome', 'env', 'platform', 'confirm', 'getSessionInfo']);
  for (const name of Object.keys(dependencies)) {
    if (!allowed.has(name)) throw new TypeError(`runSupervisionControl accepts only ${[...allowed].join(', ')}; got ${name}.`);
  }
  const { resolveHome = homedir, env = process.env, platform = process.platform,
    confirm = confirmFromConsole, getSessionInfo = defaultGetSessionInfo } = dependencies;
  const { command, options } = parseArguments(argv);
  const home = resolveHome();
  if (typeof home !== 'string' || !isAbsolute(home)) throw new Error('This command requires the standard local Windows OpenCode profile.');
  const paths = getPaths(home, env, platform);

  const manifest = readReleaseProfile(join(paths.pkg, 'dist'));
  if (!manifest) throw new Error('No Session Crew release manifest is installed; this command supports the activated 0.4.0 and supervision release 0.5.0 installations only.');
  if (manifest.profile === 'activation-release') {
    if (options) throw new Error('Grant preparation and publication require the qualified supervision release 0.5.0; this installation is the activated 0.4.0.');
    // The old 0.4 mode controls are honoured unchanged through the existing
    // operator, including its own binding verification, lock and receipts.
    return runLiveModeOperator([command], { resolveHome: () => home, env, platform, confirm });
  }
  if (manifest.profile !== 'supervision-release') {
    throw new Error(`The installed Session Crew release profile "${manifest.profile}" is not supported by this command.`);
  }

  const binding = verifyProductionBinding(paths);
  if ((command === 'draft' || command === 'publish') && binding.permit.operatorPublicKey === null) {
    throw new Error('Automatic reviews are off: this installation has no operator public key. Manual runs are available.');
  }
  if (command === 'draft') return draftCommand(paths, binding, options, getSessionInfo);
  if (command === 'publish') return publishCommand(paths, binding, options, getSessionInfo, confirm);
  return modeCommand(command, paths, binding, confirm);
}

async function confirmFromConsole(action, observed) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error('Changes require an interactive local terminal; do not pipe a confirmation or use an agent tool.');
  const answer = action.toUpperCase();
  const effect = action === 'resume' ? 'allow future explicit run work; it will not send or wake anything'
    : action === 'pause' ? 'block new run work; already committed work can continue'
      : 'publish this signed grant as the exclusive supervision authority for one exact run; while it is active the supervisor may dispatch that run\'s fixed review round and wake its author workers';
  const detail = action === 'publish'
    ? ` for run ${observed.runID} (manager ${observed.manager}, epoch ${observed.epoch}, expires ${new Date(observed.expiresAt).toISOString()})`
    : ` (epoch ${observed.epoch})`;
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  const interruption = new AbortController();
  terminal.on('close', () => interruption.abort());
  terminal.on('SIGINT', () => interruption.abort());
  try {
    return await terminal.question(`Runs are ${action === 'publish' ? 'active' : observed.mode}. This will ${effect}${detail}. Type ${answer}: `,
      { signal: AbortSignal.any([interruption.signal, AbortSignal.timeout(120_000)]) }) === answer;
  } catch (error) {
    if (error?.name === 'AbortError') return false;
    throw error;
  } finally { terminal.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const result = await runSupervisionControl(process.argv.slice(2));
    process.stdout.write((typeof result === 'string' ? result : JSON.stringify(result)) + '\n');
  } catch (error) {
    const locked = error?.errcode === 5 || error?.code === 'SQLITE_BUSY';
    process.stderr.write(`Session Crew supervision control: ${locked ? 'The mailbox is busy. Read status before retrying.' : error.message}\n`);
    process.exitCode = 1;
  }
}

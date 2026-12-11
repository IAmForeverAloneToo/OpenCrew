#!/usr/bin/env node
// Local operator command for the installed Windows 0.4 activation release.
// Not a plugin, RPC method, agent tool or installer/migration path.
import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { assertActivationCatalog } from '../src/messaging/activation-schema.js';
import { readActivationPermit } from '../src/messaging/activation-permit.js';
import { readActivationProfile } from '../src/messaging/release-profile.js';
import { makeRunMode } from '../src/messaging/run-mode.js';
import { createActivationInstaller } from './opencrew-activation-engine.mjs';
import { defaultDataDir } from '../src/messaging/legacy-names.js';

const usage = 'Usage: node scripts/opencrew-live-run-mode.mjs status|pause|resume';
const boundaries = ['intent', 'baseline-retired', 'code-installed', 'mailbox-committed', 'permit-published'];
const key = value => resolve(value).toLowerCase();
const sameFile = (a, b) => Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
const identity = stat => ({ dev: String(stat.dev), ino: String(stat.ino) });

function plain(file, { directory = false, optional = false } = {}) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: !optional });
  if (!stat && optional) return null;
  if (!stat || stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) ||
      key(realpathSync(file)) !== key(file)) throw new Error('The activation paths contain an unexpected file, hard link or directory alias.');
  return stat;
}

function getPaths(home, env, platform) {
  if (platform !== 'win32' || !isAbsolute(home) || !env.USERPROFILE || key(home) !== key(env.USERPROFILE)) {
    throw new Error('This command requires the standard local Windows OpenCode profile.');
  }
  for (const option of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'OPENCODE_CONFIG_DIR', 'OPENCREW_DATA_DIR', 'SESSION_LINK_DATA_DIR']) {
    if (env[option]) throw new Error(`A non-default OpenCode path is configured (${option}); no run mode change is permitted.`);
  }
  const config = join(home, '.config', 'opencode');
  const pkg = join(config, 'plugins', 'opencrew');
  const dir = defaultDataDir(home);
  const work = join(config, '.opencrew-activation');
  return { home, pkg, dir, db: join(dir, 'mailbox.db'), work, lock: join(work, 'installer.lock') };
}

function readBinding(paths) {
  for (const dir of [paths.home, paths.pkg, paths.dir, paths.work]) plain(dir, { directory: true });
  const profile = readActivationProfile(join(paths.pkg, 'dist'));
  if (!profile) throw new Error('This command supports an already activated OpenCrew 0.4.0 installation only.');
  plain(join(paths.dir, 'activation.json'));
  const permit = readActivationPermit({ directory: paths.dir, packageSha256: profile.manifestSha256 });
  const file = identity(plain(paths.db));
  if (!sameFile(file, permit.mailboxIdentity)) throw new Error('The live mailbox does not match the activation permit.');
  for (const suffix of ['-wal', '-shm', '-journal']) plain(paths.db + suffix, { optional: true });
  return permit;
}

function equalBinding(a, b) {
  return a.planId === b.planId && a.packageSha256 === b.packageSha256 && sameFile(a.mailboxIdentity, b.mailboxIdentity);
}

function verifyCutover(paths, binding, ownsLock) {
  if (!ownsLock && lstatSync(paths.lock, { throwIfNoEntry: false })) throw new Error('An activation or run-mode lock exists; retry after its owner finishes.');
  const intentPath = join(paths.work, 'intent.json');
  if (plain(intentPath).size > 16_384n) throw new Error('The sealed activation plan is larger than expected.');
  let intent;
  try { intent = JSON.parse(readFileSync(intentPath, 'utf8')); }
  catch { throw new Error('The sealed activation plan is unreadable.'); }
  if (!equalBinding(intent ?? {}, binding)) throw new Error('The permit does not match the sealed activation plan.');
  // Reuse the qualified installer's read-only verification of the sealed plan,
  // exact installed package inventory and boundary journal. Never invoke its
  // write/recovery methods or supply a callable offline bypass.
  const installer = createActivationInstaller({ home: paths.home, packageDirectory: paths.pkg,
    expectedManifestSha256: binding.packageSha256,
    assertOffline() { throw new Error('The run-mode operator cannot install or recover OpenCrew.'); } });
  const status = installer.status();
  if (status.intent?.planId !== binding.planId || status.permit !== 'published' || status.plugin !== 'activation-0.4.0' ||
      status.mailbox.schemaVersion !== 2 || !sameFile(status.mailbox.identity, binding.mailboxIdentity) ||
      !boundaries.every(name => status.boundaries[name] === 'green')) {
    throw new Error('The activation is incomplete or does not match the installed mailbox. Use the installer recovery procedure.');
  }
  if (ownsLock ? status.lock?.pid !== process.pid : status.lock !== null) {
    throw new Error('The activation or run-mode lock changed; no mode change is permitted.');
  }
}

function withInstallLock(paths, action) {
  plain(paths.work, { directory: true });
  let fd;
  try { fd = openSync(paths.lock, 'wx'); }
  catch (error) {
    if (error?.code === 'EEXIST') throw new Error('An activation or run-mode lock exists; this command never steals it.');
    throw error;
  }
  let owned;
  try {
    owned = identity(fstatSync(fd, { bigint: true }));
    writeFileSync(fd, `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`);
    fsyncSync(fd);
    return action();
  } finally {
    closeSync(fd);
    if (!owned || !sameFile(identity(plain(paths.lock)), owned)) {
      throw new Error('Could not confirm lock ownership at cleanup. Inspect the current mode before retrying.');
    }
    unlinkSync(paths.lock);
  }
}

function readPolicy(db) {
  assertActivationCatalog(db, 2);
  if (db.prepare('PRAGMA main.journal_mode').get().journal_mode !== 'wal') throw new Error('The activated mailbox must already use WAL.');
  return makeRunMode(db).read();
}

function openExisting(paths, write) {
  // An ordinary writable SQLite open may create a file if it disappears after
  // the stat. SQLite URI mode=rw (not rwc) prevents that even on this race.
  const uri = pathToFileURL(paths.db);
  uri.searchParams.set('mode', write ? 'rw' : 'ro');
  const db = new DatabaseSync(uri, { readOnly: !write, enableForeignKeyConstraints: false });
  try { db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000;'); }
  catch (error) { db.close(); throw error; }
  return db;
}

function inTransaction(paths, binding, write, action) {
  if (!equalBinding(readBinding(paths), binding)) throw new Error('The activation changed; no mode change is permitted.');
  const db = openExisting(paths, write);
  try {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN DEFERRED');
    if (!equalBinding(readBinding(paths), binding)) throw new Error('The mailbox or permit changed while opening it.');
    const result = action(db, readPolicy(db));
    db.exec('COMMIT');
    return result;
  } finally {
    // Closing also rolls back this connection's uncommitted transaction.
    db.close();
  }
}

function receipt(action, policy, changed) {
  return Object.freeze({ action, ...policy, changed, scope: 'all OpenCrew runs in this mailbox' });
}

export async function runLiveModeOperator(argv, { resolveHome = homedir, env = process.env,
  platform = process.platform, confirm = confirmFromConsole } = {}) {
  if (argv.length === 1 && argv[0] === '--help') return usage;
  if (argv.length !== 1 || !['status', 'pause', 'resume'].includes(argv[0])) throw new Error(usage);
  const action = argv[0], paths = getPaths(resolveHome(), env, platform);
  const binding = readBinding(paths);
  verifyCutover(paths, binding, false);
  const observed = inTransaction(paths, binding, false, (_db, policy) => policy);
  if (action === 'status') return receipt(action, observed, false);
  const desired = action === 'pause' ? 'paused' : 'active';
  if (observed.mode === desired) return receipt(action, observed, false);
  if (await confirm(action, observed) !== true) throw new Error('Cancelled; no run mode change was made.');

  return withInstallLock(paths, () => {
    if (!equalBinding(readBinding(paths), binding)) throw new Error('Activation changed after confirmation; review status before retrying.');
    verifyCutover(paths, binding, true);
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
      return receipt(action, saved, true);
    });
  });
}

async function confirmFromConsole(action, observed) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error('Changes require an interactive local terminal; do not pipe a confirmation or use an agent tool.');
  const answer = action.toUpperCase();
  const effect = action === 'resume' ? 'allow future explicit run work; it will not send or wake anything' : 'block new run work; already committed work can continue';
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  const interruption = new AbortController();
  terminal.on('close', () => interruption.abort());
  terminal.on('SIGINT', () => interruption.abort());
  try {
    return await terminal.question(`Runs are ${observed.mode}. This will ${effect} across this mailbox. Type ${answer}: `,
      { signal: AbortSignal.any([interruption.signal, AbortSignal.timeout(120_000)]) }) === answer;
  } catch (error) {
    if (error?.name === 'AbortError') return false;
    throw error;
  } finally { terminal.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const result = await runLiveModeOperator(process.argv.slice(2));
    process.stdout.write((typeof result === 'string' ? result : JSON.stringify(result)) + '\n');
  } catch (error) {
    const locked = error?.errcode === 5 || error?.code === 'SQLITE_BUSY';
    process.stderr.write(`OpenCrew run mode: ${locked ? 'The mailbox is busy. Read status before retrying.' : error.message}\n`);
    process.exitCode = 1;
  }
}

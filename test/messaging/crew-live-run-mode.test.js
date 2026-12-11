import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { join, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test, before, after } from 'node:test';
import { buildSessionCrew } from '../../scripts/build-session-crew.mjs';
import { createActivationInstaller } from '../../scripts/session-crew-activation-engine.mjs';
import { runLiveModeOperator } from '../../scripts/session-crew-live-run-mode.mjs';
import { fingerprintMailbox } from '../../scripts/session-crew-mailbox-fingerprint.mjs';
import { readActivationProfile } from '../../src/messaging/release-profile.js';
import { makeRunMode } from '../../src/messaging/run-mode.js';
import { buildV031ReleaseFixture } from './fixtures/crew-v031-package.mjs';

const onWindows = process.platform === 'win32';
const stamp = fileURLToPath(new URL('../../scripts/session-crew-live-run-mode.mjs', import.meta.url));
const markers = ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'OPENCODE_CONFIG_DIR', 'SESSION_LINK_DATA_DIR'];
let root, v1, v2, seed;

before(async () => {
  if (!onWindows) return;
  root = fs.mkdtempSync(join(process.env.LOCALAPPDATA, 'Temp', 'opencode', 'sc-mode-tests-'));
  v1 = join(root, 'baseline-package'); v2 = join(root, 'activation-package');
  await buildV031ReleaseFixture(root, v1);
  buildSessionCrew(v2, { activation: true });
  const data = join(root, 'seed');
  seed = join(data, 'mailbox.db');
  const prior = process.env.SESSION_LINK_DATA_DIR;
  process.env.SESSION_LINK_DATA_DIR = data;
  try {
    const plugin = (await import(pathToFileURL(join(v1, 'index.js')).href)).default;
    const stop = await plugin.setup({ location: { directory: root }, session: { hook() {} }, tool: { transform() {} } });
    await stop();
  } finally {
    if (prior === undefined) delete process.env.SESSION_LINK_DATA_DIR; else process.env.SESSION_LINK_DATA_DIR = prior;
  }
  useDb(seed, db => {
    db.exec("INSERT INTO workers(session_id,name,manager,hired_at,status) VALUES('ses_test_worker','test-worker','ses_test_manager',1,'active')");
    assert.equal(db.prepare('PRAGMA main.wal_checkpoint(TRUNCATE)').get().busy, 0);
  }, true);
});
after(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); });

function useDb(file, work, writable = false) {
  const db = new DatabaseSync(file, { readOnly: !writable });
  try { return work(db); } finally { db.close(); }
}

async function fixture() {
  const home = fs.mkdtempSync(join(root, 'owner-'));
  const config = join(home, '.config', 'opencode');
  const pkg = join(config, 'plugins', 'opencode-session-link');
  const work = join(config, '.session-crew-activation');
  const mailbox = join(home, '.local', 'share', 'opencode', 'session-link', 'mailbox.db');
  fs.mkdirSync(dirname(mailbox), { recursive: true });
  fs.mkdirSync(dirname(pkg), { recursive: true });
  fs.copyFileSync(seed, mailbox);
  fs.cpSync(v1, pkg, { recursive: true });
  const expectedManifestSha256 = readActivationProfile(join(v2, 'dist')).manifestSha256;
  const installer = createActivationInstaller({ home, packageDirectory: v2, expectedManifestSha256, assertOffline: () => true });
  await installer.apply({ approval: installer.preflight().approval });
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const name of markers) delete env[name];
  const run = (action, confirm) => runLiveModeOperator([action], { resolveHome: () => home, env, confirm });
  const snap = () => useDb(mailbox, fingerprintMailbox);
  return { home, pkg, work, mailbox, permit: join(dirname(mailbox), 'activation.json'), env, run, snap };
}

const check = (name, run) => test(name, { skip: !onWindows }, run);
const approved = async () => true;
const withoutPolicy = fp => ({ version: fp.version, schema: fp.schema, tables: fp.tables.filter(t => t.name !== 'crew_run_mode') });

check('status and same-mode requests are read only; only confirmed transitions rotate the epoch', async () => {
  const f = await fixture(), initial = f.snap();
  const paused = await f.run('status', () => assert.fail('Status may not ask for confirmation.'));
  assert.equal(paused.mode, 'paused');
  assert.equal((await f.run('pause', () => assert.fail('No switch needed.'))).epoch, paused.epoch);
  await assert.rejects(f.run('resume', async () => false), /Cancelled/);
  assert.deepEqual(f.snap(), initial);
  const active = await f.run('resume', async (action, observed) => {
    assert.equal(action, 'resume'); assert.equal(observed.epoch, paused.epoch); return true;
  });
  assert.equal(active.mode, 'active'); assert(active.changed); assert.notEqual(active.epoch, paused.epoch);
  const next = await f.run('pause', approved);
  assert.equal(next.mode, 'paused'); assert.notEqual(next.epoch, active.epoch);
  assert.equal((await f.run('status')).epoch, next.epoch);
  assert.deepEqual(withoutPolicy(f.snap()), withoutPolicy(initial));
  assert(!fs.existsSync(join(f.work, 'installer.lock')));
});

check('a stale confirmation is not reusable after a pause/resume cycle', async () => {
  const f = await fixture();
  let alreadyPaused;
  await assert.rejects(f.run('resume', async () => {
    await f.run('resume', approved);
    alreadyPaused = await f.run('pause', approved);
    return true;
  }), /changed after confirmation/);
  assert.equal((await f.run('status')).epoch, alreadyPaused.epoch);
  assert(!fs.existsSync(join(f.work, 'installer.lock')));
});

check('the runtime checks the new policy on an already open connection; stale operations are fenced', async () => {
  const f = await fixture();
  const db = new DatabaseSync(f.mailbox);
  try {
    const runtime = makeRunMode(db);
    assert.throws(runtime.begin, { code: 'RUN_MODE_PAUSED' });
    const active = await f.run('resume', approved);
    assert.equal(runtime.begin(), active.epoch);
    await f.run('pause', approved);
    assert.throws(() => runtime.requireEpoch(active.epoch), { code: 'RUN_MODE_PAUSED' });
    await f.run('resume', approved);
    assert.throws(() => runtime.requireEpoch(active.epoch), { code: 'RUN_MODE_CHANGED' });
  } finally { db.close(); }
});

check('an activation lock acquired during confirmation is not stolen', async () => {
  const f = await fixture(), original = f.snap();
  const lock = join(f.work, 'installer.lock');
  await assert.rejects(f.run('resume', async () => {
    fs.writeFileSync(lock, 'unknown existing lock\n', { flag: 'wx' }); return true;
  }), /never steals/);
  assert.equal(fs.readFileSync(lock, 'utf8'), 'unknown existing lock\n');
  assert.deepEqual(f.snap(), original);
});

check('replacing the mailbox with an identical byte copy during confirmation is refused', async () => {
  const f = await fixture(), initial = f.snap();
  useDb(f.mailbox, db => assert.equal(db.prepare('PRAGMA main.wal_checkpoint(TRUNCATE)').get().busy, 0), true);
  await assert.rejects(f.run('resume', async () => {
    fs.renameSync(f.mailbox, f.mailbox + '.original');
    fs.copyFileSync(f.mailbox + '.original', f.mailbox);
    return true;
  }), /does not match the activation permit/);
  assert.deepEqual(f.snap(), initial);
  assert(!fs.existsSync(join(f.work, 'installer.lock')));
});

check('a removed mailbox is never recreated, and a changed permit cannot authorize writes', async () => {
  const f = await fixture(), initial = f.snap(), permit = fs.readFileSync(f.permit, 'utf8');
  await assert.rejects(f.run('resume', async () => {
    const changed = JSON.parse(permit); changed.packageSha256 = '0'.repeat(64); fs.writeFileSync(f.permit, JSON.stringify(changed)); return true;
  }), /pins package/);
  assert.deepEqual(f.snap(), initial);
  fs.writeFileSync(f.permit, permit);
  await assert.rejects(f.run('resume', async () => {
    fs.renameSync(f.mailbox, f.mailbox + '.original'); return true;
  }), /ENOENT/);
  assert(!fs.existsSync(f.mailbox));
});

check('unknown triggers on core tables are rejected instead of executing side effects', async () => {
  const f = await fixture();
  useDb(f.mailbox, db => db.exec('CREATE TRIGGER unrelated_change AFTER UPDATE ON crew_run_mode BEGIN DELETE FROM workers; END;'), true);
  const initial = f.snap();
  await assert.rejects(f.run('resume', () => assert.fail('Corrupt mailbox reached the prompt.')), /unrecognized trigger/);
  assert.deepEqual(f.snap(), initial);
});

check('an interrupted permit publication is rejected even when the permit file and package exist', async () => {
  const f = await fixture(), initial = f.snap();
  const journal = join(f.work, 'journal.jsonl');
  const entries = fs.readFileSync(journal, 'utf8').trimEnd().split('\n');
  const last = JSON.parse(entries.at(-1));
  assert.equal(last.boundary, 'permit-published'); assert.equal(last.status, 'green');
  // The installer can re-verify a boundary more than once at finalization.
  const incomplete = entries.filter(line => {
    const entry = JSON.parse(line);
    return entry.boundary !== 'permit-published' || entry.status !== 'green';
  });
  fs.writeFileSync(journal, incomplete.join('\n') + '\n');
  await assert.rejects(f.run('resume', approved), /activation is incomplete/);
  assert.deepEqual(f.snap(), initial);
});

check('a replacement mailbox plus a rewritten permit does not match the sealed plan', async () => {
  const f = await fixture(), initial = f.snap();
  useDb(f.mailbox, db => assert.equal(db.prepare('PRAGMA main.wal_checkpoint(TRUNCATE)').get().busy, 0), true);
  await assert.rejects(f.run('resume', async () => {
    fs.renameSync(f.mailbox, f.mailbox + '.original');
    fs.copyFileSync(f.mailbox + '.original', f.mailbox);
    const newFile = fs.lstatSync(f.mailbox, { bigint: true });
    const permit = JSON.parse(fs.readFileSync(f.permit, 'utf8'));
    permit.mailboxIdentity = { dev: String(newFile.dev), ino: String(newFile.ino) };
    fs.writeFileSync(f.permit, JSON.stringify(permit));
    return true;
  }), /activation changed/i);
  await assert.rejects(f.run('resume', approved), /permit does not match the sealed activation plan/);
  assert.deepEqual(f.snap(), initial);
});

check('the real CLI shows status but refuses a piped confirmation and all alternate paths', async () => {
  const f = await fixture(), initial = f.snap();
  const cli = (args, opts = {}) => spawnSync(process.execPath, [stamp, ...args], { env: f.env, encoding: 'utf8', timeout: 15_000, ...opts });
  const status = cli(['status']); assert.equal(status.status, 0, status.stderr); assert.equal(JSON.parse(status.stdout).mode, 'paused');
  const denied = cli(['resume'], { input: 'RESUME\n' });
  assert.equal(denied.status, 1); assert.match(denied.stderr, /interactive local terminal/);
  const path = cli(['resume', '--mailbox', f.mailbox]);
  assert.equal(path.status, 1); assert.match(path.stderr, /Usage:/);
  const overrides = cli(['status'], { env: { ...f.env, SESSION_LINK_DATA_DIR: dirname(f.mailbox) } });
  assert.equal(overrides.status, 1); assert.match(overrides.stderr, /non-default/);
  assert.deepEqual(f.snap(), initial);
});

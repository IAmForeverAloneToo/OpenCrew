// Owned native Windows fixture for same-file code switching. Load legacy and
// the exact qualified 0.4 artifacts before testing newer code; never a live
// profile, agent prompt, or install helper.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { createActivationNativeHarness } from './session-crew-activation-native.mjs';
import { fingerprintMailbox } from './session-crew-mailbox-fingerprint.mjs';
import { buildV031ReleaseFixture } from '../test/messaging/fixtures/crew-v031-package.mjs';

export const V040_MANIFEST = '4c79161f6aa452c7b8b8209e2c0686b4c60c42fa5ad953a3990c28c5618a8495';
const V040_RECOVERY_TREE = 'b4e4684e8b3a420620c8846ecd0739fa89dc643579604581ff57c784326056b4';
const MARKER = 'session-crew-manifest.json';
const sha = value => createHash('sha256').update(value).digest('hex');
const hash = file => sha(fs.readFileSync(file));
const packagePath = item => /^(?:[\w.-]+\/)*[\w.-]+$/.test(item) && !item.split('/').includes('..');

function verifyRecoverySource(archive) {
  const nodes = [];
  function walk(folder, prefix = '') {
    const stat = fs.lstatSync(folder);
    assert(stat.isDirectory() && !stat.isSymbolicLink());
    assert.equal(fs.realpathSync(folder).toLowerCase(), path.resolve(folder).toLowerCase());
    for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
      assert(!item.isSymbolicLink());
      const rel = prefix + item.name, full = path.join(folder, item.name);
      if (item.isDirectory()) walk(full, rel + '/');
      else {
        assert(item.isFile());
        const st = fs.lstatSync(full);
        assert(st.isFile() && st.nlink === 1);
        nodes.push([rel, st.size, hash(full)]);
      }
    }
  }
  walk(archive);
  nodes.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  assert.equal(nodes.length, 193);
  assert.equal(sha(JSON.stringify(nodes)), V040_RECOVERY_TREE, 'The externally pinned 0.4 recovery source changed.');
}

export function withFixtureDb(file, run, writable = false) {
  const db = new DatabaseSync(file, { readOnly: !writable });
  try { db.exec('PRAGMA busy_timeout=5000'); return run(db); } finally { db.close(); }
}

export function fixtureFileIdentity(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n);
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

export function settleFixtureMailbox(host) {
  host.assertOffline();
  const after = withFixtureDb(host.mailbox, db => {
    const before = fingerprintMailbox(db);
    assert.equal(db.prepare('PRAGMA main.wal_checkpoint(TRUNCATE)').get().busy, 0);
    const readback = fingerprintMailbox(db);
    assert.deepEqual(readback, before);
    return readback;
  }, true);
  for (const suffix of ['-wal', '-shm', '-journal']) assert(!fs.existsSync(host.mailbox + suffix));
  return after;
}

export async function createCutoverFixture(root) {
  const host = createActivationNativeHarness(root);
  const bundle = path.join(process.env.LOCALAPPDATA, 'OpenCode', 'SessionCrew', 'qualified', '0.4.0-4c79161f6aa4');
  const qualifiedSource = path.join(bundle, 'recovery-source-74fd606d');
  verifyRecoverySource(qualifiedSource);
  const { readActivationProof } = await import(pathToFileURL(path.join(qualifiedSource, 'scripts', 'session-crew-activation-proof.mjs')));
  const { createActivationInstaller } = await import(pathToFileURL(path.join(qualifiedSource, 'scripts', 'session-crew-activation-engine.mjs')));
  const proof = readActivationProof(path.join(bundle, 'activation-qualification.json'));
  assert.equal(proof.hostSha256, host.hostSha256);
  assert.equal(proof.manifestSha256, V040_MANIFEST);
  const baseline = path.join(bundle, 'package');
  const file = path.join(baseline, MARKER);
  assert.equal(hash(file), V040_MANIFEST);
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.mkdirSync(host.release);
  fs.copyFileSync(file, path.join(host.release, MARKER), fs.constants.COPYFILE_EXCL);
  for (const row of manifest.files) {
    assert(packagePath(row.path));
    const from = path.join(baseline, row.path), to = path.join(host.release, row.path);
    assert.equal(hash(from), row.sha256);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  }
  const pids = [], sessionIDs = new Set();
  const inbox = () => withFixtureDb(host.database, db => db.prepare('SELECT id,session_id,delivery FROM session_inbox ORDER BY id').all());
  const actor = async name => {
    const info = await host.createSession(`Activation fixture code cutover ${name}`);
    assert(!sessionIDs.has(info.id)); sessionIDs.add(info.id); return info.id;
  };
  async function start(target = 'installed', stageManifest = manifest) {
    const pid = await host.start(target);
    assert(!pids.includes(pid)); pids.push(pid);
    await host.pluginState('active', stageManifest.files.find(f => f.path === 'gui-experimental.cjs').sha256);
    return pid;
  }
  try {
    pids.push(await host.qualifyHome());
    const legacy = await buildV031ReleaseFixture(root, host.plugin);
    assert(!fs.existsSync(host.mailbox));
    await start('legacy', legacy.manifest);
    const manager = await actor('manager'), workers = [await actor('worker A'), await actor('worker B'), await actor('worker C')];
    await host.stop(); host.assertOffline();
    settleFixtureMailbox(host);
    const install = createActivationInstaller({ home: host.home, packageDirectory: host.release, expectedManifestSha256: V040_MANIFEST, assertOffline: host.assertOffline });
    await install.apply({ approval: install.preflight().approval });
    const identity = fixtureFileIdentity(host.mailbox);
    const permitFile = path.join(path.dirname(host.mailbox), 'activation.json');
    const permitHash = hash(permitFile);

    const tools = async (pkg, fn) => {
      assert([host.release, host.plugin].includes(pkg));
      // This harness deliberately swaps exact release trees at the same path.
      // Node caches ESM by URL; key the fixture's direct tool imports by bytes
      // so an upgraded service cannot accidentally be driven by the old tools.
      const load = file => {
        const modulePath = path.join(pkg, 'dist', file);
        const url = pathToFileURL(modulePath);
        url.searchParams.set('fixtureSha256', hash(modulePath));
        return import(url.href);
      };
      const [{ createAssignmentTools }, { makeRunMode }, { makeCrewRuns }, { makeSyntheticDelivery }] = await Promise.all([
        load('assignments.js'), load('run-mode.js'), load('crew-runs.js'), load('delivery.js'),
      ]);
      const db = new DatabaseSync(host.mailbox);
      try {
        db.exec('PRAGMA busy_timeout=5000');
        const runMode = makeRunMode(db);
        const a = createAssignmentTools({ db, getSessionInfo: host.sessionInfo, runMode, initialize: false,
          insertMail(row) {
            assert(sessionIDs.has(row.to_session));
            // The real fixture host shares this mailbox. Reserve within the
            // outbox transaction so its poller never admits test mail twice.
            db.prepare(`INSERT INTO mail (id,created_at,from_session,from_agent,from_title,from_dir,to_session,to_title,text,reply_to,kind,status,attempts,lease_until)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,'delivering',1,?)`).run(row.id, row.created_at, row.from_session, row.from_agent,
              row.from_title, row.from_dir, row.to_session, row.to_title, row.text, row.reply_to ?? null, row.kind, Date.now() + 300_000);
          },
          async admitMail(row) {
            await host.deliver(makeSyntheticDelivery(row, row.text)); // queue, no resume
            assert.equal(db.prepare("UPDATE mail SET status='delivered',delivered_at=?,lease_until=0 WHERE id=? AND status='delivering' AND attempts=1").run(Date.now(), row.id).changes, 1);
            return { ok: true, status: 'admitted' };
          },
        });
        const runs = makeCrewRuns({ db, assignmentAdapter: a.runAdapter, runMode, initialize: false });
        const invoke = (name, input, id = manager) => {
          assert(sessionIDs.has(id));
          const tool = [...a.tools, ...runs.tools].find(spec => spec.name === `session_link_${name}`);
          return tool.execute(input, { id: `call_${randomUUID()}`, sessionID: id, agent: 'general', messageID: 'msg_same_file_fixture' });
        };
        return await fn({ db, invoke, runMode, assignmentAdapter: a.runAdapter });
      } finally { db.close(); }
    };
    return { host, pids, start, manager, workers, manifest, identity, permitHash, permitFile, inbox, tools,
      sourceTreeSha256: V040_RECOVERY_TREE };
  } catch (error) { await host.stop(); throw error; }
}

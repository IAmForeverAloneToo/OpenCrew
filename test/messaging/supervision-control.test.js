// Targeted unit tests for the supervision control operator
// (scripts/session-crew-supervision-control.mjs): the trusted internal
// control seam and the explicit CLI surface.
//
// All fixtures are synthetic and uniquely owned: private homes under the
// approved Temp/opencode base, a freshly built supervision-release package,
// a v0.3.1 seed mailbox adopted by the real activation installer, and a
// synthetic completed production work root shaped exactly as the cutover
// engine owner committed. No live profile, native store, credential, key
// or user data is read. The operator signing key is a memory-only
// test key.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign as signBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test, { after, before } from 'node:test';
import { createActivationInstaller } from '../../scripts/session-crew-activation-engine.mjs';
import { fingerprintMailbox } from '../../scripts/session-crew-mailbox-fingerprint.mjs';
import { runSupervisionControl } from '../../scripts/session-crew-supervision-control.mjs';
import { PRODUCTION_MANIFEST as QUALIFIED_RELEASE } from '../../scripts/session-crew-production-proof.mjs';
import { runLiveModeOperator } from '../../scripts/session-crew-live-run-mode.mjs';
import { readActivationProfile } from '../../src/messaging/release-profile.js';
import { makeRunMode } from '../../src/messaging/run-mode.js';
import { makeCrewRuns } from '../../src/messaging/crew-runs.js';
import { createAssignmentTools } from '../../src/messaging/assignments.js';
import { canonicalGrantPayload } from '../../src/messaging/supervision/grant.js';
import { readSupervisionAuthorPlan } from '../../src/messaging/supervision/author-plan.js';
import { SUPERVISION_BASELINE_MANIFEST_SHA256, SUPERVISION_RELEASE_NAME } from '../../src/messaging/supervision-release-guard.js';
import { canonicalProductionSupervisionPermit } from '../../src/messaging/supervision/production-permit.js';
import { buildV031ReleaseFixture } from './fixtures/crew-v031-package.mjs';

const onWindows = process.platform === 'win32';
const REPO = fileURLToPath(new URL('../..', import.meta.url));
const V040_COMMIT = '74fd606d8d176dda4249b23e8c5090611345b949';
const V050_COMMIT = '446b4c9365acf2cf8c6a62ebf3297c42e8c26f4d';
const STAMP = fileURLToPath(new URL('../../scripts/session-crew-supervision-control.mjs', import.meta.url));
const TEMP_BASE = join(process.env.LOCALAPPDATA || tmpdir(), ...(process.env.LOCALAPPDATA ? ['Temp', 'opencode'] : ['opencode']));
const MARKERS = ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'OPENCODE_CONFIG_DIR', 'SESSION_LINK_DATA_DIR'];
const sha256 = value => createHash('sha256').update(value).digest('hex');
const MANAGER = 'ses_ctrl_manager';
const WORKERS = ['ses_ctrl_author_one', 'ses_ctrl_author_two', 'ses_ctrl_author_three'];
const PROJECT = 'synthetic-control-project';
const BRIEF = 'A fixed synthetic collaboration text for the supervision control test.';

const operatorKey = generateKeyPairSync('ed25519');
const OPERATOR_SPKI = operatorKey.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
const otherKey = generateKeyPairSync('ed25519');

// File-level shared resources, all under one uniquely owned base.
let base = null, releasePackage = null, activationPackage = null, seed = null;
let caseCounter = 0;

before(async () => {
  if (!onWindows) return;
  base = mkdtempSync(join(TEMP_BASE, 'sc-supervision-control-'));
  // Both permits pin historical release bytes, not the current development
  // renderer. Rebuild the exact historical fixture instead of updating a
  // production permit whenever a board prototype changes.
  const rebuild = async (label, commit, readme, options) => {
    const isolated = join(base, `source-${label}`);
    const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: REPO, windowsHide: true });
    const files = git('ls-tree', '-r', '--name-only', commit, '--', 'src/messaging').toString('utf8').split(/\r?\n/)
      .filter(name => /^src\/messaging\/(?:supervision\/)?[a-z0-9-]+\.(?:js|cjs)$/.test(name));
    for (const rel of ['LICENSE', 'skills/session-link-manager/SKILL.md', readme, 'scripts/build-session-crew.mjs', ...files]) {
      const file = join(isolated, rel);
      fs.mkdirSync(dirname(file), { recursive: true });
      fs.writeFileSync(file, git('show', `${commit}:${rel}`), { flag: 'wx' });
    }
    const { buildSessionCrew } = await import(pathToFileURL(join(isolated, 'scripts', 'build-session-crew.mjs')).href);
    return buildSessionCrew(join(base, `package-${label}`), options);
  };
  releasePackage = await rebuild('v050', V050_COMMIT, 'docs/session-crew-supervision-release-package.md', { supervisionRelease: true });
  assert.equal(sha256(fs.readFileSync(join(releasePackage.directory, 'session-crew-manifest.json'))), QUALIFIED_RELEASE,
    'the frozen 0.5 source must rebuild the exact qualified supervision release');
  activationPackage = await rebuild('v040', V040_COMMIT, 'docs/session-crew-activation-installer.md', { activation: true });
  assert.equal(readActivationProfile(join(activationPackage.directory, 'dist')).manifestSha256, SUPERVISION_BASELINE_MANIFEST_SHA256,
    'the rebuilt 0.4 package must hash to the frozen baseline manifest');
  const v031 = join(base, 'v031-package');
  await buildV031ReleaseFixture(base, v031);
  const data = join(base, 'seed');
  seed = join(data, 'mailbox.db');
  const prior = process.env.SESSION_LINK_DATA_DIR;
  process.env.SESSION_LINK_DATA_DIR = data;
  try {
    const plugin = (await import(pathToFileURL(join(v031, 'index.js')).href)).default;
    const stop = await plugin.setup({ location: { directory: base }, session: { hook() {} }, tool: { transform() {} } });
    await stop();
  } finally {
    if (prior === undefined) delete process.env.SESSION_LINK_DATA_DIR; else process.env.SESSION_LINK_DATA_DIR = prior;
  }
  assert(fs.existsSync(seed), 'the v0.3.1 seed mailbox was not created under the fixture base');
});

after(() => { if (base) rmSync(base, { recursive: true, force: true }); });

const check = (name, run) => test(name, { skip: !onWindows }, run);

function useDb(file, work, writable = false) {
  const db = new DatabaseSync(file, { readOnly: !writable });
  try { return work(db); } finally { db.close(); }
}

// A synthetic post-cutover 0.5 profile: a genuinely adopted schema-2
// mailbox (v0.3.1 seed + the real activation installer), the exact
// qualified 0.5 package installed, the canonical v2 permit, and a
// completed production work root shaped exactly as the engine owner
// committed.
async function caseFixture({ mode = 'active', prepareRun = true, boundaries = null, publicKey = OPERATOR_SPKI } = {}) {
  const tag = `case-${++caseCounter}`;
  const root = join(base, `root-${tag}`);
  const home = join(root, 'home');
  const project = join(root, 'project');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  const config = join(home, '.config', 'opencode');
  const pkg = join(config, 'plugins', 'opencode-session-link');
  const dir = join(home, '.local', 'share', 'opencode', 'session-link');
  fs.mkdirSync(pkg, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(seed, join(dir, 'mailbox.db'));
  fs.cpSync(join(base, 'v031-package'), pkg, { recursive: true });
  const installer = createActivationInstaller({ home, packageDirectory: activationPackage.directory,
    expectedManifestSha256: SUPERVISION_BASELINE_MANIFEST_SHA256, assertOffline: () => true });
  await installer.apply({ approval: installer.preflight().approval });

  // Completed production cutover: swap in the qualified 0.5 package.
  rmSync(pkg, { recursive: true, force: true });
  fs.cpSync(releasePackage.directory, pkg, { recursive: true });

  // One prepared run with three admitted author attempts.
  const mailbox = join(dir, 'mailbox.db');
  const sessionInfo = async id => ({ id, projectID: PROJECT, location: { directory: project }, time: {} });
  let runID = null, runAdapter = null;
  if (prepareRun) {
    const db = new DatabaseSync(mailbox);
    try {
      db.exec('PRAGMA journal_mode=WAL;');
      makeRunMode(db).set('active');
      for (const w of WORKERS) {
        db.prepare("INSERT INTO workers(session_id,name,manager,hired_at,status) VALUES(?,?,?,1,'active')").run(w, w, MANAGER);
      }
      const tools = createAssignmentTools({ db, getSessionInfo: sessionInfo,
        insertMail: row => db.prepare(`INSERT INTO mail (id, created_at, from_session, from_agent, from_title, from_dir, to_session, to_title, text, reply_to, kind, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`)
          .run(row.id, row.created_at, row.from_session, row.from_agent, row.from_title, row.from_dir, row.to_session, row.to_title, row.text, row.reply_to ?? null, row.kind ?? 'send'),
        admitMail: async row => {
          db.prepare("UPDATE mail SET status='delivered',delivered_at=? WHERE id=?").run(Date.now(), row.id);
          return { ok: true, status: 'admitted' };
        } });
      runAdapter = tools.runAdapter;
      const engine = makeCrewRuns({ db, assignmentAdapter: tools.runAdapter, runMode: makeRunMode(db) });
      const invoke = (name, input, id = MANAGER) => {
        const tool = [...engine.tools, ...tools.tools].find(candidate => candidate.name === `session_link_${name}`);
        return tool.execute(input, { sessionID: id, agent: 'test', messageID: 'msg_ctrl', id: `call_${++caseCounter}` });
      };
      await invoke('run_start', { idempotency_key: `control-${tag}`, brief: BRIEF,
        workers: WORKERS.map(w => ({ worker: w, output: `Output ${w}` })) });
      runID = engine.readRuns({ manager: MANAGER }).runs[0].runID;
      await invoke('run', { run_id: runID, action: 'advance' });
      db.prepare('PRAGMA main.wal_checkpoint(TRUNCATE)').get();
      if (mode === 'paused') makeRunMode(db).set('paused');
    } finally {
      db.close();
    }
  }

  // Canonical v2 production permit binding this exact mailbox.
  const stat = fs.lstatSync(mailbox, { bigint: true });
  const mailboxIdentity = { dev: String(stat.dev), ino: String(stat.ino) };
  const planId = randomUUID();
  const activationBytes = fs.readFileSync(join(dir, 'activation.json'));
  fs.writeFileSync(join(dir, SUPERVISION_RELEASE_NAME), canonicalProductionSupervisionPermit({
    version: 2, planId, baselineManifestSha256: SUPERVISION_BASELINE_MANIFEST_SHA256,
    packageSha256: QUALIFIED_RELEASE, mailboxIdentity, activationPermitSha256: sha256(activationBytes),
    operatorPublicKey: publicKey,
  }));

  // Completed production work root (engine owner's committed shapes).
  const workRoot = join(config, '.session-crew-supervision-production');
  fs.mkdirSync(workRoot, { recursive: true });
  const fingerprint = useDb(mailbox, fingerprintMailbox);
  const intent = {
    type: 'production-supervision-cutover-intent', version: 1, planId, createdAt: Date.now(),
    pluginDirectory: pkg, packageDirectory: join(root, 'candidate'), packageSha256: QUALIFIED_RELEASE,
    baselineManifestSha256: SUPERVISION_BASELINE_MANIFEST_SHA256, mailboxPath: mailbox,
    mailboxIdentity, original: { digest: sha256(fs.readFileSync(mailbox)), fingerprint },
    activationPermitSha256: sha256(activationBytes), operatorPublicKey: publicKey,
    qualificationSha256: 'a'.repeat(64),
  };
  fs.writeFileSync(join(workRoot, 'intent.json'), JSON.stringify(intent));
  const completed = ['intent', 'code-staged', 'baseline-retired', 'code-installed', 'marker-published'];
  const journal = [];
  for (const boundary of (boundaries ?? completed)) {
    journal.push({ type: 'boundary', boundary, status: 'red', planId, at: Date.now(), evidence: { synthetic: true } });
    journal.push({ type: 'boundary', boundary, status: 'green', planId, at: Date.now(), evidence: { synthetic: true } });
  }
  fs.writeFileSync(join(workRoot, 'journal.jsonl'), journal.map(record => JSON.stringify(record)).join('\n') + '\n');

  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const marker of MARKERS) delete env[marker];
  const control = (argv, overrides = {}) => runSupervisionControl(argv, {
    resolveHome: () => home, env, platform: 'win32', getSessionInfo: sessionInfo, ...overrides,
  });
  const adapterFor = db => createAssignmentTools({ db, getSessionInfo: sessionInfo,
    insertMail() { throw new Error('the read-only test adapter never writes mail'); },
    admitMail() { throw new Error('the read-only test adapter never writes mail'); },
    initialize: false }).runAdapter;
  return { root, home, project, config, pkg, dir, mailbox, workRoot,
    lock: join(config, '.session-crew-activation', 'installer.lock'),
    planId, runID, adapterFor, sessionInfo, env, control,
    snap: () => useDb(mailbox, fingerprintMailbox) };
}

const envelopeFor = (payload, key = operatorKey) => {
  const canonical = canonicalGrantPayload(payload);
  return Buffer.from(JSON.stringify({ payload: JSON.parse(canonical.toString('utf8')),
    signature: signBytes(null, canonical, key.privateKey).toString('base64url') }), 'utf8');
};

const draftPayloadOf = file => JSON.parse(fs.readFileSync(file, 'utf8'));

const grantFor = async (f, { minutes = 60, issuedAgoMs = 1000, key = operatorKey } = {}) => {
  const out = join(f.root, `draft-${++caseCounter}.json`);
  await f.control(['draft', '--manager', MANAGER, '--run', f.runID, '--ttl-minutes', String(minutes), '--out', out]);
  const payload = draftPayloadOf(out);
  payload.issuedAt = Date.now() - issuedAgoMs;
  payload.expiresAt = payload.issuedAt + minutes * 60_000;
  const grantFile = join(f.root, `signed-${++caseCounter}.json`);
  fs.writeFileSync(grantFile, envelopeFor(payload, key));
  return { payload, grantFile };
};

check('usage and the exact CLI argument surface are enforced before any state is read', async () => {
  const home = join(base, 'usage-home');
  const control = (argv, overrides = {}) => runSupervisionControl(argv, {
    resolveHome: () => home, env: { USERPROFILE: home }, platform: 'win32', ...overrides,
  });
  assert.match(await control(['--help']), /^Usage:/);
  for (const argv of [[], ['bogus'], ['status', 'extra'], ['draft'], ['draft', '--manager', MANAGER],
    ['draft', '--manager', MANAGER, '--run', 'run_x', '--ttl-minutes', '30'],
    ['draft', '--manager', 'not-a-session', '--run', 'run_x', '--ttl-minutes', '30', '--out', join(base, 'd.json')],
    ['draft', '--manager', MANAGER, '--run', 'RUN_x', '--ttl-minutes', '30', '--out', join(base, 'd.json')],
    ['draft', '--manager', MANAGER, '--run', 'run_x', '--ttl-minutes', '0', '--out', join(base, 'd.json')],
    ['draft', '--manager', MANAGER, '--run', 'run_x', '--ttl-minutes', '1441', '--out', join(base, 'd.json')],
    ['draft', '--manager', MANAGER, '--run', 'run_x', '--ttl-minutes', 'abc', '--out', join(base, 'd.json')],
    ['draft', '--manager', MANAGER, '--run', 'run_x', '--ttl-minutes', '30', '--out', 'relative.json'],
    ['draft', '--manager', MANAGER, '--manager', MANAGER, '--run', 'run_x', '--ttl-minutes', '30', '--out', join(base, 'd.json')],
    ['publish'], ['publish', '--grant', 'relative.json'], ['publish', '--grant', join(base, 'g.json'), '--extra', 'x']]) {
    await assert.rejects(control(argv), error => {
      assert.match(error.message, /Usage:|draft requires|publish requires/, `argv=${JSON.stringify(argv)}`);
      return true;
    });
  }
  await assert.rejects(control(['status'], { platform: 'linux' }), /standard local Windows OpenCode profile/);
  await assert.rejects(control(['status'], { env: { USERPROFILE: home, SESSION_LINK_DATA_DIR: base } }), /non-default/);
  await assert.rejects(control(['status'], { env: { USERPROFILE: home, XDG_CONFIG_HOME: base } }), /non-default/);
  await assert.rejects(control(['status'], { env: { USERPROFILE: join(base, 'elsewhere') } }), /standard local Windows OpenCode profile/);
  await assert.rejects(control(['status'], { bogusDependency: 1 }), /runSupervisionControl accepts only/);
});

check('the old 0.4 operator is delegated unchanged and grant work is refused there', async () => {
  const root = join(base, `root-legacy-${++caseCounter}`);
  const home = join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const config = join(home, '.config', 'opencode');
  const pkg = join(config, 'plugins', 'opencode-session-link');
  const dir = join(home, '.local', 'share', 'opencode', 'session-link');
  fs.mkdirSync(pkg, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(seed, join(dir, 'mailbox.db'));
  fs.cpSync(join(base, 'v031-package'), pkg, { recursive: true });
  const installer = createActivationInstaller({ home, packageDirectory: activationPackage.directory,
    expectedManifestSha256: SUPERVISION_BASELINE_MANIFEST_SHA256, assertOffline: () => true });
  await installer.apply({ approval: installer.preflight().approval });
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const marker of MARKERS) delete env[marker];
  const deps = { resolveHome: () => home, env, platform: 'win32' };

  const status = await runSupervisionControl(['status'], deps);
  const direct = await runLiveModeOperator(['status'], deps);
  assert.equal(status.action, 'status');
  assert.equal(status.mode, 'paused');
  assert.equal(status.changed, false);
  assert.equal(status.scope, 'all Session Crew runs in this mailbox');
  assert.deepEqual({ ...status }, { ...direct });
  const confirmCalls = [];
  const resumed = await runSupervisionControl(['resume'], { ...deps, confirm: async (action, observed) => {
    confirmCalls.push([action, observed.epoch]); return true;
  } });
  assert.deepEqual(confirmCalls, [['resume', status.epoch]]);
  assert.equal(resumed.mode, 'active');
  assert.notEqual(resumed.epoch, status.epoch);
  const pausedAgain = await runSupervisionControl(['pause'], { ...deps, confirm: async () => true });
  assert.equal(pausedAgain.mode, 'paused');
  assert.notEqual(pausedAgain.epoch, resumed.epoch);
  await assert.rejects(runSupervisionControl(['draft', '--manager', MANAGER, '--run', 'run_x', '--ttl-minutes', '30', '--out', join(root, 'd.json')], deps),
    /require the qualified supervision release 0.5.0/);
  await assert.rejects(runSupervisionControl(['publish', '--grant', join(root, 'g.json')], deps),
    /require the qualified supervision release 0.5.0/);
});

check('0.5 status is read-only, metadata-only and does not confirm anything', async () => {
  const f = await caseFixture({ mode: 'paused' });
  const before = f.snap();
  const status = await f.control(['status'], { confirm: async () => assert.fail('Status may not ask for confirmation.') });
  assert.equal(status.action, 'status');
  assert.equal(status.profile, 'supervision-0.5.0');
  assert.equal(status.mode, 'paused');
  assert.equal(status.grant, 'absent');
  assert.equal(status.planId, f.planId);
  assert.equal(status.changed, false);
  assert.match(status.epoch, /^[0-9a-f-]{36}$/);
  assert(!JSON.stringify(status).includes(BRIEF), 'status must not carry report bodies');
  assert.deepEqual(f.snap(), before);
});

check('pause and resume change the epoch only after one typed confirmation', async () => {
  const f = await caseFixture({ mode: 'paused' });
  const before = f.snap();
  const initial = await f.control(['status']);
  const noop = await f.control(['pause'], { confirm: async () => assert.fail('No switch needed.') });
  assert.equal(noop.changed, false);
  assert.equal(noop.epoch, initial.epoch);
  await assert.rejects(f.control(['resume'], { confirm: async () => false }), /Cancelled/);
  assert.deepEqual(f.snap(), before);
  const observed = [];
  const active = await f.control(['resume'], { confirm: async (action, seen) => {
    assert.equal(action, 'resume');
    observed.push(seen.epoch);
    return true;
  } });
  assert.deepEqual(observed, [initial.epoch]);
  assert.equal(active.mode, 'active');
  assert.equal(active.changed, true);
  assert.notEqual(active.epoch, initial.epoch);
  const paused = await f.control(['pause'], { confirm: async () => true });
  assert.equal(paused.mode, 'paused');
  assert.notEqual(paused.epoch, active.epoch);
  const after = await f.control(['status']);
  assert.equal(after.epoch, paused.epoch);
  assert(!fs.existsSync(f.lock));
});

check('manual-only status and mode controls work but grant commands cannot start', async () => {
  const f = await caseFixture({ mode: 'paused', publicKey: null });
  assert.equal((await f.control(['status'])).supervisionConfigured, false);
  assert.equal((await f.control(['resume'], { confirm: () => true })).mode, 'active');
  const out = join(f.root, 'must-not-draft.json'), before = f.snap();
  const canNeverGrant = { getSessionInfo: () => assert.fail('manual-only must not look up a grant actor'),
    confirm: () => assert.fail('manual-only must not request grant confirmation') };
  await assert.rejects(f.control(['draft', '--manager', MANAGER, '--run', f.runID, '--ttl-minutes', '5', '--out', out], canNeverGrant), /Automatic reviews are off/);
  await assert.rejects(f.control(['publish', '--grant', out], canNeverGrant), /Automatic reviews are off/);
  assert(!fs.existsSync(out));
  assert.deepEqual(f.snap(), before);
  assert.equal((await f.control(['pause'], { confirm: () => true })).mode, 'paused');
});

check('a stale confirmation and a foreign lock are refused without changes', async () => {
  const f = await caseFixture({ mode: 'paused' });
  let alreadyPaused;
  await assert.rejects(f.control(['resume'], { confirm: async () => {
    await f.control(['resume'], { confirm: async () => true });
    alreadyPaused = await f.control(['pause'], { confirm: async () => true });
    return true;
  } }), /changed after confirmation/);
  const status = await f.control(['status']);
  assert.equal(status.epoch, alreadyPaused.epoch);

  fs.writeFileSync(f.lock, 'unknown existing lock\n', { flag: 'wx' });
  await assert.rejects(f.control(['resume'], { confirm: async () => true }), /never steals/);
  assert.equal(fs.readFileSync(f.lock, 'utf8'), 'unknown existing lock\n');
});

check('draft prepares a canonical unsigned grant from trusted native scope only', async () => {
  const f = await caseFixture({ mode: 'active' });
  const before = f.snap();
  const out = join(f.root, 'draft.json');
  const status = await f.control(['status']);
  const draft = await f.control(['draft', '--manager', MANAGER, '--run', f.runID, '--ttl-minutes', '90', '--out', out],
    { confirm: async () => assert.fail('Draft never asks for approval.') });
  const payload = draftPayloadOf(out);
  assert.equal(payload.version, 1);
  assert.equal(payload.purpose, 'session-crew/fixed-review-v1');
  assert.equal(payload.manager, MANAGER);
  assert.equal(payload.runID, f.runID);
  assert.equal(payload.epoch, status.epoch);
  assert.equal(payload.packageSha256, QUALIFIED_RELEASE);
  assert.equal(payload.projectID, PROJECT);
  assert.equal(payload.directory, f.project);
  assert.equal(payload.expiresAt - payload.issuedAt, 90 * 60_000);
  assert.deepEqual(Object.keys(payload).sort(), ['authorDigest', 'directory', 'epoch', 'expiresAt', 'grantID', 'issuedAt',
    'mailboxIdentity', 'manager', 'packageSha256', 'projectID', 'purpose', 'runID', 'version']);
  const digest = useDb(f.mailbox, db => readSupervisionAuthorPlan({ db, assignmentAdapter: f.adapterFor(db), manager: MANAGER, runID: f.runID, forEnrollment: true }));
  assert.equal(payload.authorDigest, digest.authorDigest);
  assert.deepEqual(draft.slots.map(s => s.worker), WORKERS);
  assert(!JSON.stringify(draft).includes(BRIEF), 'the draft receipt must not carry report bodies');
  assert.deepEqual(f.snap(), before, 'draft is read-only on the mailbox');
  assert.equal(Buffer.compare(fs.readFileSync(out), canonicalGrantPayload(payload)), 0, 'draft bytes are canonical');
  await assert.rejects(f.control(['draft', '--manager', MANAGER, '--run', f.runID, '--ttl-minutes', '30', '--out', out]),
    /Refusing to overwrite/);
});

check('draft refuses paused mode, wrong scope and unknown runs', async () => {
  const f = await caseFixture({ mode: 'active' });
  await assert.rejects(f.control(['draft', '--manager', 'ses_not_the_manager', '--run', f.runID, '--ttl-minutes', '30', '--out', join(f.root, 'd1.json')]),
    /No unsigned grant was prepared/);
  await assert.rejects(f.control(['draft', '--manager', MANAGER, '--run', 'run_unknown', '--ttl-minutes', '30', '--out', join(f.root, 'd2.json')]),
    /No unsigned grant was prepared/);
  await assert.rejects(f.control(['draft', '--manager', MANAGER, '--run', f.runID, '--ttl-minutes', '30', '--out', join(f.root, 'd3.json')],
    { getSessionInfo: async () => null }), /native manager session could not be verified/);
  await assert.rejects(f.control(['draft', '--manager', MANAGER, '--run', f.runID, '--ttl-minutes', '30', '--out', join(f.root, 'd4.json')],
    { getSessionInfo: async id => ({ id, projectID: PROJECT, location: { directory: f.project }, time: { archived: 1 } }) }),
    /No unsigned grant was prepared/);
  const paused = await caseFixture({ mode: 'paused' });
  await assert.rejects(paused.control(['draft', '--manager', MANAGER, '--run', paused.runID, '--ttl-minutes', '30', '--out', join(paused.root, 'd.json')]),
    /No unsigned grant was prepared/);
});

check('publish exclusively publishes one separately signed exact grant', async () => {
  const f = await caseFixture({ mode: 'active' });
  const { payload, grantFile } = await grantFor(f);
  const status = await f.control(['status']);
  const before = f.snap();
  const confirmCalls = [];
  const published = await f.control(['publish', '--grant', grantFile], { confirm: async (action, observed) => {
    confirmCalls.push([action, observed.runID, observed.grantID]);
    return true;
  } });
  assert.deepEqual(confirmCalls, [['publish', f.runID, payload.grantID]]);
  assert.equal(published.action, 'publish');
  assert.equal(published.profile, 'supervision-0.5.0');
  assert.equal(published.grantID, payload.grantID);
  assert.equal(published.epoch, status.epoch);
  assert.equal(published.changed, true);
  assert(Buffer.compare(fs.readFileSync(join(f.dir, 'supervision-grant.json')), fs.readFileSync(grantFile)) === 0);
  assert.deepEqual(f.snap(), before, 'publication writes only the grant file');
  assert.equal((await f.control(['status'])).grant, 'present');

  // Exclusive: a second valid grant is never an overwrite.
  const second = await grantFor(f, { minutes: 10 });
  await assert.rejects(f.control(['publish', '--grant', second.grantFile], { confirm: async () => true }), /already present/);
  assert(Buffer.compare(fs.readFileSync(join(f.dir, 'supervision-grant.json')), fs.readFileSync(grantFile)) === 0);
});

check('publish refuses wrong keys, expired grants, changed scope and stale epochs', async () => {
  const f = await caseFixture({ mode: 'active' });
  const active = await f.control(['status']);
  const wrongKey = await grantFor(f, { key: otherKey });
  await assert.rejects(f.control(['publish', '--grant', wrongKey.grantFile], { confirm: async () => true }), /Signature verification failed/);
  assert(!fs.existsSync(join(f.dir, 'supervision-grant.json')));

  const { payload, grantFile } = await grantFor(f);
  const expired = { ...payload, issuedAt: Date.now() - 7_200_000, expiresAt: Date.now() - 3_600_000 };
  fs.writeFileSync(grantFile, envelopeFor(expired));
  await assert.rejects(f.control(['publish', '--grant', grantFile], { confirm: async () => true }), /not active/);
  fs.writeFileSync(grantFile, envelopeFor(payload));

  await assert.rejects(f.control(['publish', '--grant', grantFile], { confirm: async () => false }), /Cancelled/);
  await assert.rejects(f.control(['publish', '--grant', grantFile],
    { getSessionInfo: async id => ({ id, projectID: 'another-project', location: { directory: f.project }, time: {} }) }),
    /current native project and location/);
  await assert.rejects(f.control(['publish', '--grant', grantFile],
    { getSessionInfo: async id => ({ id, projectID: PROJECT, location: { directory: join(f.root, 'elsewhere') }, time: {} }) }),
    /current native project and location/);

  // A pause between draft and publish rotates the epoch and refuses the grant.
  await f.control(['pause'], { confirm: async () => true });
  await assert.rejects(f.control(['publish', '--grant', grantFile], { confirm: async () => true }), /not the current active epoch/);
  await f.control(['resume'], { confirm: async () => true });
  await assert.rejects(f.control(['publish', '--grant', grantFile], { confirm: async () => true }), /not the current active epoch/);
  assert(!fs.existsSync(join(f.dir, 'supervision-grant.json')));
  assert.notEqual(active.epoch, (await f.control(['status'])).epoch);
});

check('publish re-verifies the author plan, grant bytes and binding after confirmation', async () => {
  // Closing one author attempt invalidates the pinned author digest.
  const f = await caseFixture({ mode: 'active' });
  const { payload, grantFile } = await grantFor(f);
  useDb(f.mailbox, db => {
    const step = db.prepare("SELECT assignment_id FROM crew_run_steps WHERE run_id=? AND phase='author' ORDER BY slot").get(f.runID);
    const attempt = db.prepare('SELECT id FROM assignment_attempts WHERE assignment_id=? ORDER BY revision DESC').get(step.assignment_id);
    db.prepare('UPDATE assignment_attempts SET state=? WHERE id=?').run('closed', attempt.id);
  }, true);
  await assert.rejects(f.control(['publish', '--grant', grantFile], { confirm: async () => true }), /does not match the current admitted author plan/);
  assert(!fs.existsSync(join(f.dir, 'supervision-grant.json')));

  // A grant file swapped during confirmation is never published.
  const f2 = await caseFixture({ mode: 'active' });
  const second = await grantFor(f2);
  await assert.rejects(f2.control(['publish', '--grant', second.grantFile], { confirm: async () => {
    fs.writeFileSync(second.grantFile, envelopeFor({ ...second.payload, grantID: randomUUID() }));
    return true;
  } }), /changed after confirmation/);
  assert(!fs.existsSync(join(f2.dir, 'supervision-grant.json')));

  // A permit rewritten during confirmation cannot authorize publication.
  const f3 = await caseFixture({ mode: 'active' });
  const third = await grantFor(f3);
  await assert.rejects(f3.control(['publish', '--grant', third.grantFile], { confirm: async () => {
    const permit = JSON.parse(fs.readFileSync(join(f3.dir, SUPERVISION_RELEASE_NAME), 'utf8'));
    fs.writeFileSync(join(f3.dir, SUPERVISION_RELEASE_NAME), JSON.stringify({ ...permit, planId: randomUUID() }));
    return true;
  } }), error => /permit|cutover plan|canonical/.test(error.message));
  assert(!fs.existsSync(join(f3.dir, 'supervision-grant.json')));
});

check('an incomplete or tampered production plan refuses every command', async () => {
  const incomplete = await caseFixture({ mode: 'active', boundaries: ['intent', 'code-staged', 'baseline-retired'] });
  await assert.rejects(incomplete.control(['status']), /cutover is incomplete/);
  await assert.rejects(incomplete.control(['pause'], { confirm: async () => true }), /cutover is incomplete/);
  await assert.rejects(incomplete.control(['draft', '--manager', MANAGER, '--run', incomplete.runID, '--ttl-minutes', '30', '--out', join(incomplete.root, 'd.json')]),
    /cutover is incomplete/);

  const f = await caseFixture({ mode: 'active' });
  const intentPath = join(f.workRoot, 'intent.json');
  const intent = JSON.parse(fs.readFileSync(intentPath, 'utf8'));
  intent.operatorPublicKey = otherKey.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  fs.writeFileSync(intentPath, JSON.stringify(intent));
  await assert.rejects(f.control(['status']), /does not match the published supervision permit/);

  const f2 = await caseFixture({ mode: 'active' });
  const journalPath = join(f2.workRoot, 'journal.jsonl');
  const records = fs.readFileSync(journalPath, 'utf8').trimEnd().split('\n');
  fs.writeFileSync(journalPath, records.filter(line => JSON.parse(line).boundary !== 'marker-published').join('\n') + '\n');
  await assert.rejects(f2.control(['status']), /cutover is incomplete/);

  const f3 = await caseFixture({ mode: 'active' });
  fs.rmSync(f3.workRoot, { recursive: true, force: true });
  await assert.rejects(f3.control(['status']), /work root is missing/);
});

check('the real CLI is bounded and refuses piped confirmations and alternate paths', async () => {
  const f = await caseFixture({ mode: 'paused' });
  const cli = (args, opts = {}) => spawnSync(process.execPath, [STAMP, ...args], { env: f.env, encoding: 'utf8', timeout: 120_000, ...opts });
  const help = cli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage:/);
  const status = cli(['status']);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).profile, 'supervision-0.5.0');
  const denied = cli(['resume'], { input: 'RESUME\n' });
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /interactive local terminal/);
  const path = cli(['status'], { env: { ...f.env, SESSION_LINK_DATA_DIR: f.dir } });
  assert.equal(path.status, 1);
  assert.match(path.stderr, /non-default/);
  const usage = cli(['publish', '--grant', 'relative.json']);
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /Usage:|publish requires/);
  const missing = cli(['bogus']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Usage:/);
});

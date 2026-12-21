import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createAssignmentTools } from '../../src/messaging/assignments.js';
import { makeCrewRuns } from '../../src/messaging/crew-runs.js';
import { makeRunMode } from '../../src/messaging/run-mode.js';
import { createProductionRunSupervisor, createStageRunSupervisor } from '../../src/messaging/supervision/run-supervisor.js';
import { readSupervisionAuthorPlan } from '../../src/messaging/supervision/author-plan.js';
import { createSupervisionGrantAuthority, draftSupervisionGrant } from '../../src/messaging/supervision/authority.js';
import { canonicalGrantPayload, GRANT_NAME } from '../../src/messaging/supervision/grant.js';
import { attachProductionSupervision } from '../../src/messaging/supervision/production-host.js';
import { inspectSupervisorCatalog, SUPERVISOR_CATALOG_DDL } from '../../src/messaging/supervision/production-catalog.js';

const manager = 'ses_supervised_manager';
const workers = ['ses_supervised_author1', 'ses_supervised_author2', 'ses_supervised_author3'];
const novel = 'Synthetic task text that must not enter supervision notices.';
const base = () => process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : join(tmpdir(), 'opencode');

async function fixture(t) {
  mkdirSync(base(), { recursive: true });
  const dir = mkdtempSync(join(base(), 'crew-supervisor-'));
  const file = join(dir, 'mailbox.db');
  const open = new Set();
  const admissions = [];
  let seq = 0;
  let offset = 0;
  const clock = () => Date.now() + offset;
  const advanceTime = n => { offset += n; };
  let nativeBarrier;
  let overrideAdmission;
  const create = () => {
    const db = new DatabaseSync(file);
    open.add(db);
    db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL');
    return db;
  };
  const close = d => { if (open.delete(d)) d.close(); };
  t.after(() => { for (const db of open) close(db); rmSync(dir, { recursive: true, maxRetries: 10 }); });
  const db = create();
  db.exec(`CREATE TABLE mail(id TEXT PRIMARY KEY,status TEXT,last_error TEXT,delivered_at INTEGER);
    CREATE TABLE workers(session_id TEXT PRIMARY KEY,name TEXT,manager TEXT,status TEXT,hired_at INTEGER,fired_at INTEGER);`);
  for (const w of workers) db.prepare("INSERT INTO workers VALUES(?,?,?,'active',1,NULL)").run(w, w, manager);
  const instance = (handle, opts = {}) => {
    const mode = makeRunMode(handle, { initialize: true });
    const a = createAssignmentTools({ db: handle, runMode: mode,
      async getSessionInfo(id) {
        const override = nativeBarrier ? await nativeBarrier(id) : undefined;
        if (override) return override;
        return { id, projectID: 'synthetic-supervisor-project', time: {} };
      },
      insertMail: r => handle.prepare("INSERT INTO mail(id,status) VALUES(?,'pending')").run(r.id),
      async admitMail(r) {
        if (overrideAdmission) return overrideAdmission(handle, r);
        admissions.push(r.id);
        handle.prepare("UPDATE mail SET status='delivered',delivered_at=? WHERE id=?").run(Date.now(), r.id);
        return { ok: true, status: 'admitted' };
      },
    });
    const engine = makeCrewRuns({ db: handle, assignmentAdapter: a.runAdapter, runMode: mode, supervision: true, ...opts });
    const invoke = (name, input, id = manager) => {
      const tool = [...engine.tools, ...a.tools].find(t => t.name === `opencrew_${name}`);
      return tool.execute(input, { sessionID: id, agent: 'test', messageID: 'msg_stage', id: `call_${++seq}` });
    };
    return { db: handle, mode, adapter: a.runAdapter, engine, invoke };
  };
  const main = instance(db);
  main.mode.set('active');
  await main.invoke('run_start', { idempotency_key: 'supervisor-plan', brief: novel, workers: workers.map(w => ({ worker: w, output: `Output ${w}` })) });
  const runID = main.engine.readRuns({ manager }).runs[0].runID;
  const binding = { manager, runID };
  const supervisor = (i = main, extra = {}) => createStageRunSupervisor({ db: i.db, engine: i.engine,
    assignmentAdapter: i.adapter, runMode: i.mode, binding, clock, stallMs: 1000, ...extra });
  const attempts = phase => db.prepare('SELECT attempt_id AS id,worker,slot FROM crew_run_steps WHERE run_id=? AND phase=? ORDER BY slot').all(runID, phase);
  const reports = async (phase, { count = 3, blocked = false, body = novel } = {}) => {
    for (const a of attempts(phase).slice(0, count)) {
      await main.invoke('report', { attempt_id: a.id, state: 'picked_up' }, a.worker);
      await main.invoke('report', { attempt_id: a.id, state: blocked ? 'blocked' : 'submitted', text: body + a.slot }, a.worker);
    }
  };
  const start = () => main.invoke('run', { run_id: runID, action: 'advance' });
  return { file, db, main, supervisor, start, reports, admissions, attempts, runID, binding, create, close,
    advanceTime, instance, setBarrier: fn => { nativeBarrier = fn; }, setAdmission: fn => { overrideAdmission = fn; } };
}

test('opts in to one exact run, never starts authors, and keeps paused ticks silent', async t => {
  const f = await fixture(t);
  assert.throws(() => f.supervisor(f.main, { binding: { ...f.binding, manager: 'ses_outsider' } }), /No run matches/);
  assert.throws(() => f.supervisor(f.main, { binding: { ...f.binding, actor: manager } }), /exact operator-bound/);
  const s = f.supervisor();
  assert.equal((await s.tick()).code, 'manual-author-dispatch-required');
  assert.equal(f.admissions.length, 0);
  await f.start(); await f.reports('author');
  const initial = f.admissions.slice();
  f.main.mode.set('paused');
  assert.equal((await s.tick()).state, 'paused');
  assert.deepEqual(f.admissions, initial);
  assert.deepEqual(s.notices(), []);
  assert.equal(f.db.prepare('SELECT count(*) n FROM crew_supervision_claims').get().n, 0);
});

test('operator plan pins only already admitted exact author attempts through ordinary report progression', async t => {
  const f = await fixture(t);
  let lookups = 0;
  const assignmentAdapter = { lookup(input) { assert.equal(input.includeSubmission, false); lookups++; return f.main.adapter.lookup(input); } };
  const input = { db: f.db, assignmentAdapter, ...f.binding, forEnrollment: true };
  assert.equal(readSupervisionAuthorPlan(input), null, 'prepared authors are not admitted');
  await f.start();
  const enrolled = readSupervisionAuthorPlan(input);
  assert.equal(lookups, 3);
  assert.match(enrolled.authorDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(enrolled.slots.map(s => [s.slot, s.attemptID, s.worker]), f.attempts('author').map(a => [a.slot,a.id,a.worker]));
  assert(!JSON.stringify(enrolled).includes(novel));
  await f.reports('author');
  assert.deepEqual(readSupervisionAuthorPlan(input), enrolled, 'a report is progress, not new work');
  assert.equal(readSupervisionAuthorPlan({ ...input, manager: 'ses_unrelated' }), null);
  const s = f.supervisor();
  await s.tick();
  assert.equal(readSupervisionAuthorPlan(input), null, 'a fresh enrollment cannot change an ongoing review round');
  assert.deepEqual(readSupervisionAuthorPlan({ ...input, forEnrollment: false }), enrolled, 'existing grant survives the review round');
});

test('an author replacement changes the signed plan pin and the helper does not own its caller transaction', async t => {
  const f = await fixture(t); await f.start();
  const input = { db: f.db, assignmentAdapter: f.main.adapter, ...f.binding };
  const original = readSupervisionAuthorPlan(input);
  const alt = 'ses_replacement';
  const old = f.attempts('author')[0];
  f.db.prepare("INSERT INTO workers VALUES(?,?,?,'active',1,NULL)").run(alt, alt, manager);
  await f.main.invoke('assignment', { assignment_id: original.slots[0].assignmentID, attempt_id: old.id, action: 'close' });
  assert.equal(readSupervisionAuthorPlan(input), null, 'closed author invalidates the original pin');
  await f.main.invoke('run', { run_id: f.runID, action: 'replace', slot: 1, worker: alt, attempt_id: old.id });
  await f.start();
  f.db.exec('BEGIN IMMEDIATE');
  try {
    const replacement = readSupervisionAuthorPlan(input);
    assert(f.db.isTransaction);
    assert.notEqual(replacement.authorDigest, original.authorDigest);
    assert.equal(replacement.slots[0].worker, alt);
    assert.equal(replacement.slots[0].generation, original.slots[0].generation + 1);
    assert.deepEqual(replacement.slots.slice(1), original.slots.slice(1));
    f.db.prepare("UPDATE workers SET status='fired' WHERE session_id=?").run(alt);
    assert.equal(readSupervisionAuthorPlan(input), null);
    assert(f.db.isTransaction);
  } finally { f.db.exec('ROLLBACK'); }
  assert.equal(f.db.prepare('SELECT status FROM workers WHERE session_id=?').get(alt).status, 'active');
});

test('only the exact signed operator grant can authorize the current run and epoch; reads never create work', async t => {
  const f = await fixture(t);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const other = generateKeyPairSync('ed25519');
  const now = Date.now(), directory = join(base(), 'synthetic-granted-location');
  const nativeManager = { id: manager, location: { directory }, projectID: 'synthetic-supervisor-project', time: {} };
  const release = { packageSha256: 'a'.repeat(64), mailboxIdentity: { dev: '0', ino: '9007199254740999' }, publicKey };
  const shared = { db: f.db, assignmentAdapter: f.main.adapter, runMode: f.main.mode, release };
  const draftOptions = { ...shared, nativeManager, runID: f.runID, now, durationMs: 4000 };
  assert.equal(draftSupervisionGrant(draftOptions), null);
  await f.start();
  const draft = draftSupervisionGrant(draftOptions);
  const payload = JSON.parse(draft.bytes);
  const envelope = (p, key = privateKey) => {
    const bytes = canonicalGrantPayload(p);
    return Buffer.from(JSON.stringify({ payload: JSON.parse(bytes), signature: sign(null, bytes, key).toString('base64url') }));
  };
  let file, clock = now + 250;
  const scope = { ...shared, location: { directory, project: { id: nativeManager.projectID } },
    readGrantBytes() { return file; }, clock: () => clock };
  const { readCurrent } = createSupervisionGrantAuthority(scope);
  assert.equal(readCurrent(), null, 'no grant, no authority');
  file = Buffer.from(JSON.stringify(payload)); assert.equal(readCurrent(), null, 'an unsigned draft does not confer authority');
  file = envelope(payload, other.privateKey); assert.equal(readCurrent(), null, 'untrusted signer');
  for (const bad of [
    { packageSha256: 'b'.repeat(64) }, { mailboxIdentity: { dev: '0', ino: '9007199254741000' } },
    { projectID: 'another-project' }, { directory: join(directory, 'other') }, { manager: 'ses_not_owner' },
    { runID: 'run_nonexistent' }, { authorDigest: 'c'.repeat(64) }, { epoch: randomUUID() },
  ]) {
    file = envelope({ ...payload, ...bad });
    assert.equal(readCurrent(), null, `signed but mis-scoped grant ${Object.keys(bad)[0]}`);
  }
  file = envelope(payload);
  const original = readCurrent({ nativeManager }); assert(original);
  for (const location of [{ directory }, { directory, project: {} }, { directory, project: { id: '' } }]) {
    assert.throws(() => createSupervisionGrantAuthority({ ...scope, location }), /verified project/i);
  }
  assert.equal(createSupervisionGrantAuthority({ ...scope, location: { directory, project: { id: 'wrong-project' } } }).readCurrent({ nativeManager }), null);
  assert.equal(original.payload.authorDigest, payload.authorDigest);
  assert.equal(readCurrent({ nativeManager: null }), null);
  assert.equal(readCurrent({ nativeManager: { ...nativeManager, location: { directory: join(directory, 'other') } } }), null);
  assert.equal(readCurrent({ nativeManager: { ...nativeManager, time: { archived: now } } }), null);
  if (process.platform === 'win32' && /^[A-Za-z]:/.test(directory)) {
    file = envelope({ ...payload, directory: directory.slice(2).replaceAll('\\', '/') });
    assert.equal(readCurrent(), null, 'a Windows drive-root-relative location is not an exact native location');
    file = envelope(payload);
  }
  clock = payload.expiresAt;
  assert.equal(readCurrent(), null, 'elapsed time is not authority');
  clock = now + 500;
  const signed = file; file = undefined; assert.equal(readCurrent(), null, 'missing grant halts authority');
  file = signed;
  assert.equal(readCurrent()?.seal, original.seal);
  f.main.mode.set('paused');
  assert.equal(readCurrent(), null);
  f.main.mode.set('active');
  assert.equal(readCurrent(), null, 'resuming is not permission to replay an old grant');
  assert(!f.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='crew_supervision_claims'").get());
  assert.equal(f.admissions.length, 3);
});

test('replacing a valid signed grant during a native lookup cannot authorize the old in-flight action', async t => {
  const f = await fixture(t); await f.start(); await f.reports('author');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const now = Date.now(), directory = join(base(), 'synthetic-granted-location'), projectID = 'synthetic-supervisor-project';
  const nativeManager = { id: manager, location: { directory }, projectID, time: {} };
  const release = { packageSha256: 'f'.repeat(64), mailboxIdentity: { dev: '1', ino: '29' }, publicKey };
  const common = { db: f.db, assignmentAdapter: f.main.adapter, runMode: f.main.mode, release };
  function signDraft() {
    const { bytes } = draftSupervisionGrant({ ...common, nativeManager, runID: f.runID, now, durationMs: 10_000 });
    return Buffer.from(JSON.stringify({ payload: JSON.parse(bytes), signature: sign(null, bytes, privateKey).toString('base64url') }));
  }
  let bytes = signDraft(); const second = signDraft();
  assert.notDeepEqual(bytes, second, 'the replacement is independently signed but has a distinct ID');
  const { readCurrent } = createSupervisionGrantAuthority({ ...common, location: { directory, project: { id: projectID } }, readGrantBytes: () => bytes, clock: () => now });
  const { seal } = readCurrent({ nativeManager });
  const before = f.admissions.slice();
  let seen = 0;
  const supervisor = f.supervisor(f.main, {
    authorize: () => readCurrent()?.seal === seal,
    authorizeManager: native => readCurrent({ nativeManager: native })?.seal === seal,
  });
  f.setBarrier(async id => {
    if (++seen === 5) bytes = second;
    return id === manager ? nativeManager : undefined;
  });
  assert.equal((await supervisor.tick()).state, 'attention');
  assert(seen >= 5);
  assert.notEqual(readCurrent()?.seal, seal, 'the other valid grant did not inherit the in-flight claim');
  assert.deepEqual(f.admissions, before);
  assert.equal(f.db.prepare('SELECT count(*) n FROM assignment_attempts').get().n, 3);
});

test('an already enrolled blocked author produces a passive notice but cannot schedule a review', async t => {
  const f = await fixture(t); await f.start();
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const now = Date.now(), directory = join(base(), 'synthetic-granted-location'), projectID = 'synthetic-supervisor-project';
  const nativeManager = { id: manager, location: { directory }, projectID };
  const release = { packageSha256: 'd'.repeat(64), mailboxIdentity: { dev: '1', ino: '30' }, publicKey };
  const common = { db: f.db, assignmentAdapter: f.main.adapter, runMode: f.main.mode, release };
  const input = { ...common, nativeManager, runID: f.runID, now, durationMs: 10_000 };
  const draft = draftSupervisionGrant(input);
  const signed = Buffer.from(JSON.stringify({ payload: JSON.parse(draft.bytes), signature: sign(null, draft.bytes, privateKey).toString('base64url') }));
  const authority = createSupervisionGrantAuthority({ ...common, location: { directory, project: { id: projectID } }, readGrantBytes: () => signed, clock: () => now });
  const { seal } = authority.readCurrent({ nativeManager });
  const s = f.supervisor(f.main, { authorize: () => authority.readCurrent({ nativeManager })?.seal === seal });
  await f.reports('author', { count: 1, blocked: true });
  assert.equal(draftSupervisionGrant(input), null, 'do not start a new grant while an author is blocked');
  const afterReport = f.admissions.slice();
  const blocked = await s.tick();
  assert.equal(blocked.state, 'attention');
  assert(blocked.rows.some(r => r.code === 'worker-blocked'));
  assert.equal((await s.tick()).noticeCreated, false);
  assert.equal(s.notices().length, 1);
  assert.deepEqual(f.admissions, afterReport);
  assert.equal(f.attempts('review').length, 0);
});

test('a verified production grant can advance its first claim on an empty supervisor catalog', async t => {
  const f = await fixture(t); await f.start();
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const now = Date.now(), directory = join(base(), 'synthetic-production-project'), projectID = 'synthetic-supervisor-project';
  const nativeManager = { id: manager, location: { directory }, projectID };
  const release = { packageSha256: 'e'.repeat(64), mailboxIdentity: { dev: '1', ino: '31' }, publicKey };
  const common = { db: f.db, assignmentAdapter: f.main.adapter, runMode: f.main.mode, release };
  const draft = draftSupervisionGrant({ ...common, nativeManager, runID: f.runID, now, durationMs: 30_000 });
  const signed = Buffer.from(JSON.stringify({ payload: JSON.parse(draft.bytes), signature: sign(null, draft.bytes, privateKey).toString('base64url') }));
  const authority = createSupervisionGrantAuthority({ ...common, location: { directory, project: { id: projectID } }, readGrantBytes: () => signed, clock: () => now });
  const { seal: grantSeal } = authority.readCurrent({ nativeManager });
  const s = createProductionRunSupervisor({ ...common, binding: f.binding, engine: f.main.engine, authority, grantSeal,
    isVerifiedMailbox: handle => handle === f.db, getSessionInfo: async () => nativeManager });
  f.setBarrier(async id => id === manager ? nativeManager : undefined);
  const catalog = () => f.db.prepare("SELECT name FROM main.sqlite_schema WHERE name IN ('crew_supervision_claims','crew_supervision_notices') ORDER BY name").all().map(row => row.name);
  assert.deepEqual(catalog(), []);
  assert.equal((await s.tick()).state, 'waiting');
  assert.deepEqual(catalog(), [], 'valid grant without eligible work must not create a catalog');
  await f.reports('author');
  const admissions = f.admissions.length;
  assert.equal((await s.tick()).state, 'waiting');
  assert.deepEqual(catalog(), ['crew_supervision_claims', 'crew_supervision_notices']);
  assert.equal(f.admissions.length, admissions + 3);
  assert.equal(f.attempts('review').length, 3);
});

test('catalog inspection refuses case aliases, changed constraints and explicit indexes', t => {
  const dir = mkdtempSync(join(base(), 'crew-supervisor-catalog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  const alternatives = [
    ddl => ddl.replaceAll('crew_supervision_claims', 'CREW_SUPERVISION_CLAIMS').replaceAll('crew_supervision_notices', 'CREW_SUPERVISION_NOTICES'),
    ddl => ddl.replace(" CHECK(status IN ('claimed','returned','uncertain'))", ''),
    ddl => ddl + ' CREATE UNIQUE INDEX bad_claim_uniqueness ON crew_supervision_claims(manager_session);',
  ];
  for (const [index, mutate] of alternatives.entries()) {
    const db = new DatabaseSync(join(dir, `fixture-${index}.db`));
    try {
      assert.equal(inspectSupervisorCatalog(db).present, false);
      const changed = mutate(SUPERVISOR_CATALOG_DDL);
      assert.notEqual(changed, SUPERVISOR_CATALOG_DDL);
      db.exec(changed);
      assert.throws(() => inspectSupervisorCatalog(db), /Invalid supervisor catalog/);
    } finally { db.close(); }
  }
});

test('disposal during the initial native manager lookup never attaches the supervisor', async t => {
  const f = await fixture(t); await f.start(); await f.reports('author');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const now = Date.now(), directory = join(base(), 'synthetic-production-project'), projectID = 'synthetic-supervisor-project';
  const nativeManager = { id: manager, location: { directory }, projectID };
  const release = { packageSha256: 'e'.repeat(64), mailboxIdentity: { dev: '1', ino: '32' }, publicKey };
  const common = { db: f.db, assignmentAdapter: f.main.adapter, runMode: f.main.mode, release };
  const draft = draftSupervisionGrant({ ...common, nativeManager, runID: f.runID, now, durationMs: 30_000 });
  const signed = Buffer.from(JSON.stringify({ payload: JSON.parse(draft.bytes), signature: sign(null, draft.bytes, privateKey).toString('base64url') }));
  const grantDirectory = join(f.file, '..');
  writeFileSync(join(grantDirectory, GRANT_NAME), signed, { flag: 'wx' });
  const entered = Promise.withResolvers(), held = Promise.withResolvers();
  let lookups = 0;
  const owner = await attachProductionSupervision({ ...common, directory: grantDirectory,
    context: { location: { directory, project: { id: projectID } } }, engine: f.main.engine,
    isVerifiedMailbox: handle => handle === f.db,
    async getSessionInfo() { lookups++; entered.resolve(); await held.promise; return nativeManager; },
  });
  try {
    await Promise.race([entered.promise, delay(800, null, { ref: false }).then(() => assert.fail('native manager lookup was never entered'))]);
    const disposed = owner.dispose();
    held.resolve();
    await disposed;
    assert.equal(lookups, 1, 'no first tick may start after disposal begins');
    assert.equal(inspectSupervisorCatalog(f.db).present, false);
    assert.equal(f.attempts('review').length, 0);
  } finally { held.resolve(); await owner.dispose(); }
});

test('all three exact submissions trigger cross-review; a reopened supervisor reconciles the six proofs without approval or new delivery', async t => {
  const f = await fixture(t); const s = f.supervisor();
  await f.start(); await f.reports('author');
  const originalAuthors = f.attempts('author');
  const first = await s.tick();
  assert.equal(first.state, 'waiting', JSON.stringify(first));
  const reviews = f.attempts('review'); assert.equal(reviews.length, 3);
  assert.deepEqual(f.attempts('author'), originalAuthors);
  for (const [i, x] of reviews.entries()) {
    const pin = f.db.prepare("SELECT source_attempt_id FROM crew_run_steps WHERE run_id=? AND phase='review' AND slot=?").get(f.runID, x.slot);
    assert.equal(pin.source_attempt_id, originalAuthors[(i + 1) % 3].id);
  }
  const waitingAdmissions = f.admissions.slice();
  assert.equal((await s.tick()).state, 'waiting');
  assert.deepEqual(f.admissions, waitingAdmissions);
  await f.reports('review');
  const delivered = f.admissions.slice();
  const reconnected = f.instance(f.create());
  const second = f.supervisor(reconnected);
  assert.equal((await second.tick()).state, 'ready_for_decision');
  assert.equal(f.main.engine.readRun({ manager, runID: f.runID }).status, 'ready_for_decision');
  assert.deepEqual(f.admissions, delivered); assert.equal(delivered.length, 12); assert.equal(new Set(delivered).size, 12);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM assignment_reviews').get().n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM crew_supervision_claims').get().n, 2);
  assert.equal((await s.tick()).noticeCreated, false);
  assert.deepEqual(s.notices().map(n => n.code), ['human-decision-required']);
});

test('no progress produces one passive notice across ticks and connections; a worker block is a distinct condition', async t => {
  const f = await fixture(t); await f.start();
  const s = f.supervisor();
  assert.equal((await s.tick()).state, 'waiting');
  f.advanceTime(1001);
  assert.deepEqual([(await s.tick()).state, s.notices().length], ['stalled', 1]);
  const second = f.supervisor(f.instance(f.create()));
  assert.equal((await second.tick()).noticeCreated, false);
  await f.reports('author', { count: 1, blocked: true });
  const report = await second.tick();
  assert.equal(report.state, 'attention');
  assert(report.rows.some(x => x.code === 'worker-blocked'));
  assert.equal((await second.tick()).noticeCreated, false);
  assert.equal(s.notices().length, 2);
  assert.equal(f.attempts('review').length, 0);
  assert(!JSON.stringify(s.notices()).includes(novel));
});

test('two supervisors cannot both advance the same phase', async t => {
  const f = await fixture(t); await f.start(); await f.reports('author');
  let entered, unblock;
  const firstLookup = new Promise(resolve => { entered = resolve; });
  const hold = new Promise(resolve => { unblock = resolve; });
  f.setBarrier(async () => { entered(); await hold; });
  const a = f.supervisor(), b = f.supervisor(f.instance(f.create()));
  const work = a.tick();
  try {
    await Promise.race([firstLookup, delay(3000).then(() => assert.fail('Supervisor never reached the host wait.'))]);
    const whileRunning = await b.tick();
    assert.equal(whileRunning.code, 'automatic-action-in-progress-or-unconfirmed');
    assert.deepEqual(b.notices(), []);
  } finally { f.setBarrier(null); unblock(); await work; }
  assert.equal(f.attempts('review').length, 3);
  const outgoing = f.admissions.slice();
  await b.tick(); assert.deepEqual(f.admissions, outgoing);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM crew_supervision_claims').get().n, 1);
});

test('pause/resume during a native lookup fences a stale auto-advance at commit', async t => {
  const f = await fixture(t); await f.start(); await f.reports('author');
  const initial = f.admissions.slice();
  let lookupCalls = 0;
  // First four reads validate the review team. The next lookup is inside the
  // individual assignment adapter, after the durable review claim.
  f.setBarrier(async () => {
    if (++lookupCalls === 5) {
      const peer = f.create();
      try { makeRunMode(peer).set('paused'); makeRunMode(peer).set('active'); } finally { f.close(peer); }
    }
  });
  const s = f.supervisor();
  assert.equal((await s.tick()).state, 'attention');
  f.setBarrier(null);
  assert(lookupCalls >= 5);
  assert.deepEqual(f.admissions, initial);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM assignment_attempts").get().n, 3);
  assert.equal((await s.tick()).state, 'attention');
  assert.deepEqual(f.admissions, initial);
});

test('an original proof invalidated across a host await prevents a guarded outbox commit', async t => {
  const f = await fixture(t); await f.start(); await f.reports('author');
  let reads = 0;
  const firstAuthor = f.attempts('author')[0];
  const initial = f.admissions.slice();
  f.setBarrier(async () => {
    if (++reads === 5) {
      const peer = f.create();
      try { peer.prepare("UPDATE assignment_reports SET applied=0 WHERE attempt_id=? AND state='submitted'").run(firstAuthor.id); }
      finally { f.close(peer); }
    }
  });
  assert.equal((await f.supervisor().tick()).state, 'attention');
  assert(reads >= 5);
  assert.deepEqual(f.admissions, initial);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM assignment_attempts").get().n, 3);
});

test('a partial dispatch cannot be continued automatically, even if another timer sees it after restart', async t => {
  const f = await fixture(t); await f.start(); await f.reports('author');
  let seen = 0;
  f.setAdmission(async (d, m) => {
    if (++seen === 2) {
      d.prepare("UPDATE mail SET status='failed' WHERE id=?").run(m.id);
      // An unrelated operator pauses the whole run while this attempt remains
      // admitted or failed according to its exact already committed outbox.
      const other = f.create(); try { makeRunMode(other).set('paused'); } finally { f.close(other); }
      return { ok: false, status: 'failed' };
    }
    d.prepare("UPDATE mail SET status='delivered',delivered_at=? WHERE id=?").run(Date.now(), m.id);
    return { ok: true, status: 'admitted' };
  });
  assert.equal((await f.supervisor().tick()).state, 'attention');
  assert.equal(seen, 2);
  f.main.mode.set('active'); f.setAdmission(null);
  const admissions = f.admissions.slice();
  assert.equal((await f.supervisor(f.instance(f.create())).tick()).state, 'attention');
  assert.deepEqual(f.admissions, admissions);
  assert.equal(f.attempts('review').length, 2);
});

test('a failed or pending first review admission never authorizes later slots', async t => {
  for (const outcome of ['failed', 'pending']) {
    const f = await fixture(t); await f.start(); await f.reports('author');
    let seen = 0;
    f.setAdmission(async (d, m) => {
      seen++;
      d.prepare('UPDATE mail SET status=? WHERE id=?').run(outcome, m.id);
      return { ok: false, status: outcome };
    });
    const s = f.supervisor();
    assert.equal((await s.tick()).state, 'attention');
    assert.equal(seen, 1);
    assert.equal(f.attempts('review').length, 1);
    assert.equal((await f.supervisor(f.instance(f.create())).tick()).state, 'attention');
    assert.equal(seen, 1);
    assert.equal(s.notices().length, 1);
  }
});

test('stopping the timer while the host check is pending fences new work without cancelling any worker', async t => {
  const f = await fixture(t); await f.start(); await f.reports('author');
  const initial = f.admissions.slice();
  let reached, release;
  const boundary = new Promise(resolve => { reached = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  f.setBarrier(async () => { reached(); await hold; });
  const pending = f.supervisor().start({ intervalMs: 100 });
  try {
    await Promise.race([boundary, delay(3000).then(() => assert.fail('Supervisor never reached the host wait.'))]);
    const stopped = pending.stop();
    f.setBarrier(null); release();
    assert.equal((await stopped).state, 'stopped');
    assert.deepEqual(f.admissions, initial);
    assert.equal(f.attempts('review').length, 0);
  } finally { f.setBarrier(null); release(); await pending.stop(); }
});

test('a supervisor that returns after its claim deadline cannot commit work', async t => {
  const f = await fixture(t); await f.start(); await f.reports('author');
  const initial = f.admissions.slice();
  let reads = 0;
  f.setBarrier(async () => {
    if (++reads === 5) {
      // Give the run engine's lower-level slot lease a positive control.
      // Expiring both leases would mask removal of the supervisor's fence.
      const peer = f.create();
      try {
        const held = peer.prepare("UPDATE crew_run_claims SET lease_until=? WHERE run_id=? AND phase='review' AND slot=1 AND state='claimed'")
          .run(Date.now() + 240_000, f.runID);
        assert.equal(held.changes, 1);
      } finally { f.close(peer); }
      f.advanceTime(120_001);
    }
  });
  const s = f.supervisor();
  const first = await s.tick();
  assert.equal(first.state, 'attention');
  assert(reads >= 5);
  assert.deepEqual(f.admissions, initial);
  assert.equal(f.db.prepare('SELECT count(*) n FROM assignment_attempts').get().n, 3);
  assert.equal((await s.tick()).noticeCreated, false);
});

test('revoking the operator permit during the native submit lookup prevents the outbox write', async t => {
  const f = await fixture(t); await f.start(); await f.reports('author');
  const initial = f.admissions.slice();
  let permitted = true, reads = 0;
  const s = f.supervisor(f.main, { authorize: () => permitted });
  f.setBarrier(async () => { if (++reads === 5) permitted = false; });
  assert.equal((await s.tick()).state, 'attention');
  assert(reads >= 5);
  assert.deepEqual(f.admissions, initial);
  assert.equal(f.db.prepare('SELECT count(*) n FROM assignment_attempts').get().n, 3);
  assert.equal((await s.tick()).state, 'stopped');
});

test('a changed manager location during assignment validation cannot dispatch', async t => {
  const f = await fixture(t); await f.start(); await f.reports('author');
  const initial = f.admissions.slice();
  let reads = 0, moved = false;
  const s = f.supervisor(f.main, { authorizeManager: info => info.location?.directory !== 'different fixture location' });
  f.setBarrier(async id => {
    // Moving during the worker lookup makes the original manager snapshot
    // stale, without changing project identity or the other guards.
    if (++reads === 6) moved = true;
    if (moved && id === manager) return { id, projectID: 'synthetic-supervisor-project', location: { directory: 'different fixture location' }, time: {} };
  });
  assert.equal((await s.tick()).state, 'attention');
  assert(reads >= 6);
  assert.deepEqual(f.admissions, initial);
  assert.equal(f.db.prepare('SELECT count(*) n FROM assignment_attempts').get().n, 3);
});

test('attention for an expired native dispatch claim never acts on a missing receipt', async t => {
  const f = await fixture(t); await f.start();
  // Close over the exact unchanged run steps, but make one lookup unavailable
  // as if the process had died after taking a run-engine claim and before a
  // durable assignment receipt. Do not create a detached duplicate attempt.
  const step = f.db.prepare("SELECT * FROM crew_run_steps WHERE run_id=? AND phase='author' AND slot=1").get(f.runID);
  f.db.prepare("UPDATE crew_run_steps SET assignment_id=NULL,attempt_id=NULL WHERE id=?").run(step.id);
  f.db.prepare("UPDATE crew_run_claims SET state='claimed',lease_until=? WHERE claim_key=?").run(Date.now() + 10_000, step.claim_key);
  const adapter = { lookup: request => request.key === step.claim_key ? null : f.main.adapter.lookup(request) };
  const s = f.supervisor(f.main, { assignmentAdapter: adapter });
  assert.equal((await s.tick()).rows.find(x => x.slot === 1).code, 'awaiting-receipt');
  f.advanceTime(10_001);
  const result = await s.tick();
  assert.equal(result.state, 'attention');
  assert.equal(result.rows.find(x => x.slot === 1).code, 'dispatch-outcome-uncertain');
  assert.equal(f.attempts('review').length, 0);
  assert.equal((await s.tick()).noticeCreated, false);
});

test('loss of a supervisor after the durable milestone claim does not call it again', async t => {
  const f = await fixture(t); await f.start(); await f.reports('author');
  const moduleURL = new URL('../../src/messaging/supervision/run-supervisor.js', import.meta.url).href;
  const assignURL = new URL('../../src/messaging/assignments.js', import.meta.url).href;
  const modeURL = new URL('../../src/messaging/run-mode.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import {DatabaseSync} from 'node:sqlite';
    import {createAssignmentTools} from ${JSON.stringify(assignURL)};
    import {makeRunMode} from ${JSON.stringify(modeURL)};
    import {createStageRunSupervisor} from ${JSON.stringify(moduleURL)};
    const [file,manager,runID]=process.argv.slice(1);
    const db=new DatabaseSync(file);const runMode=makeRunMode(db);
    const a=createAssignmentTools({db,runMode,initialize:false,getSessionInfo:async()=>null,insertMail:()=>{},admitMail:()=>{}});
    await createStageRunSupervisor({db,assignmentAdapter:a.runAdapter,runMode,binding:{manager,runID},engine:{advanceSupervised:()=>process.exit(42)}}).tick();
    process.exit(17);
  `, f.file, manager, f.runID], { windowsHide: true, stdio: 'ignore' });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const [exit] = await Promise.race([once(child, 'exit'), delay(8000).then(() => assert.fail('No crash boundary.'))]);
  assert.equal(exit, 42);
  f.advanceTime(120_001);
  const reopen = f.supervisor(f.instance(f.create()));
  const result = await reopen.tick();
  assert.equal(result.code, 'automatic-action-already-attempted');
  assert.equal(reopen.notices().length, 1);
  assert.equal(f.attempts('review').length, 0);
  assert.equal((await reopen.tick()).noticeCreated, false);
});

test('outside the dedicated file the private engine bridge fails before any DDL', () => {
  const db = new DatabaseSync(':memory:');
  try {
    assert.throws(() => makeCrewRuns({ db, runMode: {}, assignmentAdapter: {}, supervision: true }), /isolated stage/);
    assert.deepEqual(db.prepare('SELECT name FROM sqlite_schema').all(), []);
  } finally { db.close(); }
});

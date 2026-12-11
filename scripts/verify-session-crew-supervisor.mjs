// Isolated native qualification: the real bundled service receives inbox
// entries for private sessions, while the stage-only supervisor and adapters
// run in this test process. No Desktop window, model calls or live mailbox.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createActivationNativeHarness } from './session-crew-activation-native.mjs';
import { adoptMailboxV1 } from './session-crew-mailbox-adoption.mjs';
import { buildV031ReleaseFixture } from '../test/messaging/fixtures/crew-v031-package.mjs';
import { createAssignmentTools } from '../src/messaging/assignments.js';
import { makeCrewRuns } from '../src/messaging/crew-runs.js';
import { makeRunMode } from '../src/messaging/run-mode.js';
import { makeSyntheticDelivery } from '../src/messaging/delivery.js';
import { createStageRunSupervisor } from '../src/messaging/supervision/run-supervisor.js';

assert.equal(process.argv.length, 2, 'This fixture takes no paths to existing mailboxes.');
const base = path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode');
const root = fs.mkdtempSync(path.join(base, 'sc-activation-qualification-'));
const stage = fs.mkdtempSync(path.join(base, 'crew-supervisor-'));
const file = path.join(stage, 'mailbox.db');
const host = createActivationNativeHarness(root);
const ids = new Set(), sends = new Map(), pids = [], checks = [];
const sha = text => createHash('sha256').update(text).digest('hex');
const paths = ['../src/messaging/supervision/run-supervisor.js', '../src/messaging/crew-runs.js', '../src/messaging/assignments.js', '../src/messaging/stage-mailbox.js'];
const digestSources = () => Object.fromEntries(paths.map(relative => [relative, sha(fs.readFileSync(new URL(relative, import.meta.url)))]));
const proof = { complete: false, synthetic: true, modelCalls: 0, stage, pids, checks, hostSha256: host.hostSha256, sourceSha256: digestSources() };
const entries = () => {
  const db = new DatabaseSync(host.database, { readOnly: true });
  try { return db.prepare('SELECT id,session_id FROM session_inbox ORDER BY id').all(); } finally { db.close(); }
};
const check = label => { checks.push(label); console.log('PASS', label); };
const countAttempts = db => db.prepare("SELECT count(*) n FROM assignment_attempts WHERE idempotency_source='run'").get().n;
const phaseAttempts = (db, runID, phase) => db.prepare('SELECT attempt_id,worker FROM crew_run_steps WHERE run_id=? AND phase=? ORDER BY slot').all(runID, phase);
let db, manager, runID, loop;

function open() {
  db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL;');
  const runMode = makeRunMode(db);
  const assignments = createAssignmentTools({ db, runMode, getSessionInfo: host.sessionInfo, initialize: false,
    insertMail(row) {
      // Admission is done exclusively by this fixture. The native host does
      // not have a mailbox connection to this separate stage file.
      db.prepare(`INSERT INTO mail (id,created_at,from_session,from_agent,from_title,from_dir,to_session,to_title,text,reply_to,kind,status)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending')`).run(row.id, row.created_at, row.from_session, row.from_agent, row.from_title,
        row.from_dir, row.to_session, row.to_title, row.text, row.reply_to ?? null, row.kind);
    },
    async admitMail(row) {
      const msg = makeSyntheticDelivery(row, row.text);
      assert(ids.has(msg.sessionID) && !sends.has(msg.id));
      assert.equal(db.prepare("UPDATE mail SET status='delivering',attempts=attempts+1 WHERE id=? AND status='pending'").run(row.id).changes, 1);
      await host.deliver(msg); // exact native API, queue and resume:false
      sends.set(msg.id, msg.sessionID);
      assert.equal(db.prepare("UPDATE mail SET status='delivered',delivered_at=? WHERE id=? AND attempts=1").run(Date.now(), row.id).changes, 1);
      return { ok: true, status: 'admitted' };
    },
  });
  const engine = makeCrewRuns({ db, assignmentAdapter: assignments.runAdapter, runMode, initialize: false, supervision: true });
  const tool = (name, input, sessionID = manager) => {
    assert(ids.has(sessionID));
    const def = [...engine.tools, ...assignments.tools].find(t => t.name === `session_link_${name}`);
    return def.execute(input, { sessionID, agent: 'general', id: `call_${randomUUID()}`, messageID: 'msg_private_supervisor_fixture' });
  };
  const supervisor = () => createStageRunSupervisor({ db, engine, runMode, assignmentAdapter: assignments.runAdapter, binding: { manager, runID } });
  return { runMode, tool, supervisor };
}

async function report(tools, phase) {
  const attempts = phaseAttempts(db, runID, phase);
  assert.equal(attempts.length, 3);
  for (const [i, r] of attempts.entries()) {
    for (const state of ['picked_up', 'submitted']) await tools.tool('report', { attempt_id: r.attempt_id, state,
      ...(state === 'submitted' ? { text: `Exact synthetic ${phase} text ${i + 1}` } : {}) }, r.worker);
  }
}

try {
  pids.push(await host.qualifyHome());
  const legacy = await buildV031ReleaseFixture(root, host.plugin);
  const gui = legacy.manifest.files.find(e => e.path === 'gui-experimental.cjs').sha256;
  pids.push(await host.start('legacy')); await host.pluginState('active', gui);
  const source = new DatabaseSync(host.mailbox, { readOnly: true });
  try { await backup(source, file); } finally { source.close(); }
  db = new DatabaseSync(file);
  try { adoptMailboxV1(db); } finally { db.close(); db = null; }
  for (const name of ['manager', 'worker 1', 'worker 2', 'worker 3']) ids.add((await host.createSession(`Activation fixture supervisor ${name}`)).id);
  [manager] = ids;
  const workers = [...ids].slice(1);
  let ctx = open(); ctx.runMode.set('active');
  for (const worker of workers) db.prepare("INSERT INTO workers(session_id,name,manager,hired_at,status) VALUES(?,?,?,?,'active')").run(worker, worker, manager, Date.now());
  await ctx.tool('run_start', { brief: 'Fictional formatting review.', workers: workers.map((worker,i) => ({ worker, output: `Option ${i+1}` })), idempotency_key: 'native-stage-supervisor' });
  runID = db.prepare('SELECT id FROM crew_runs').get().id;
  assert.equal((await ctx.supervisor().tick()).code, 'manual-author-dispatch-required');
  await ctx.tool('run', { run_id: runID, action: 'advance' });
  await report(ctx, 'author');
  const authors = phaseAttempts(db, runID, 'author'), beforeRestart = entries();
  assert.equal(beforeRestart.length, 6); assert.equal(countAttempts(db), 3);
  db.close(); db = null;
  assert.equal(await host.stop(), pids.at(-1)); host.assertOffline();
  pids.push(await host.start('legacy')); await host.pluginState('active', gui);
  assert.deepEqual(entries(), beforeRestart); check('real bundled service restart retained author deliveries');

  ctx = open();
  const supervisor = ctx.supervisor();
  loop = supervisor.start({ intervalMs: 100 });
  const deadline = Date.now() + 12_000;
  while (countAttempts(db) < 6 && Date.now() < deadline) await delay(100);
  assert.equal(countAttempts(db), 6);
  const settled = Date.now() + 5_000;
  while (db.prepare("SELECT count(*) n FROM crew_supervision_claims WHERE status='returned'").get().n !== 1 && Date.now() < settled) await delay(100);
  assert.equal(db.prepare("SELECT count(*) n FROM crew_supervision_claims WHERE status='returned'").get().n, 1);
  assert.deepEqual(phaseAttempts(db, runID, 'author'), authors);
  check('timer advanced only the confirmed review round');
  await report(ctx, 'review');
  const ready = await Promise.race([loop.done, delay(8000, null, { ref: false })]);
  assert.equal(ready?.state, 'ready_for_decision');
  loop = null;
  assert.equal(db.prepare('SELECT count(*) n FROM assignment_reviews').get().n, 0);
  const mails = db.prepare('SELECT id,to_session,attempts,status FROM mail').all();
  const seen = entries(); assert.equal(mails.length, 12); assert.equal(seen.length, mails.length); assert.equal(sends.size, mails.length);
  const expected = new Map(mails.map(m => { assert(m.attempts === 1 && m.status === 'delivered'); return ['msg_session_link_' + sha(m.id), m.to_session]; }));
  assert(seen.every(m => expected.get(m.id) === m.session_id && sends.get(m.id) === m.session_id));
  assert.deepEqual(supervisor.notices().map(n => n.code), ['human-decision-required']);
  assert.equal((await supervisor.tick()).noticeCreated, false);
  assert.equal(new Set(pids).size, pids.length);
  const native = new DatabaseSync(host.database, { readOnly: true });
  try { assert.equal(native.prepare("SELECT count(*) n FROM session_message WHERE type='assistant'").get().n, 0); }
  finally { native.close(); }
  proof.admissions = seen.length;
  assert.deepEqual(digestSources(), proof.sourceSha256);
  check('six exact submissions, one passive decision notice, twelve single native admissions');
  assert.equal(await host.stop(), pids.at(-1)); host.assertOffline();
  proof.complete = true;
} finally {
  try { await loop?.stop(); } finally { try { db?.close(); } finally { await host.stop(); host.assertOffline(); } }
  fs.writeFileSync(path.join(root, 'supervisor-qualification.json'), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx', flush: true });
  console.log(JSON.stringify({ root, stage, complete: proof.complete, checks: checks.length }));
}

// Keep-warm: an idle manager that waits on tracked work gets a transient
// keep-alive request every four minutes, for at most keepWarmMs after its
// turn ended. Driven with a fake clock and a fake host.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createKeepWarm, DEFAULT_KEEP_WARM_MS, KEEP_WARM_EVERY_MS, KEEP_WARM_PROMPT, readKeepWarmMs } from '../../src/messaging/keep-warm.js';
import { sessionState } from '../../src/messaging/manager-controls.js';

const MIN = 60_000;

function setup({ options = {}, sessions = {} } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE assignments (id TEXT PRIMARY KEY, manager_session TEXT, status TEXT)`);
  const clock = { now: 1_000_000_000 };
  const calls = [];
  const info = new Map(Object.entries(sessions));
  const session = { async generate(input) { calls.push({ ...input, at: clock.now }); return { text: 'OK' }; } };
  const warm = createKeepWarm({ db, session, sessionState, options, now: () => clock.now,
    getSessionInfo: async id => info.get(id) ?? null });
  const assign = (id, manager, status = 'open') => db.prepare(`INSERT INTO assignments VALUES (?,?,?)`).run(id, manager, status);
  const flush = () => new Promise(resolve => setImmediate(resolve));
  return { db, clock, calls, info, warm, assign, flush };
}

test('options: default one hour, 0 or false is off, bad values fall back', () => {
  assert.equal(readKeepWarmMs({}), DEFAULT_KEEP_WARM_MS);
  assert.equal(readKeepWarmMs({ keepWarmMs: 0 }), 0);
  assert.equal(readKeepWarmMs({ keepWarmMs: false }), 0);
  assert.equal(readKeepWarmMs({ keepWarmMs: 1800_000 }), 1800_000);
  assert.equal(readKeepWarmMs({ keepWarmMs: 5 }), DEFAULT_KEEP_WARM_MS);
  const off = setup({ options: { keepWarmMs: 0 } });
  assert.equal(off.warm, null);
});

test('an idle manager with work out is kept warm every four minutes, and only then', async () => {
  const t = setup();
  t.info.set('ses_m', { time: { busy: t.clock.now - 10_000, idle: t.clock.now } });
  t.assign('asg_1', 'ses_m');
  assert.deepEqual(await t.warm.tick(), [], 'not before four minutes');
  t.clock.now += KEEP_WARM_EVERY_MS;
  assert.deepEqual(await t.warm.tick(), ['ses_m']);
  await t.flush();
  assert.deepEqual(t.calls.map(c => [c.sessionID, c.prompt]), [['ses_m', KEEP_WARM_PROMPT]]);
  t.clock.now += MIN;
  assert.deepEqual(await t.warm.tick(), [], 'one per interval');
  t.clock.now += 3 * MIN;
  assert.deepEqual(await t.warm.tick(), ['ses_m']);
  assert.equal(t.db.prepare(`SELECT sent FROM keep_warm WHERE session_id='ses_m'`).get().sent, 2,
    'OpenCode leaves keep-alives out of the session cost, so they are counted here');
});

test('no keep-alive for a running session, one with no work out, or after keepWarmMs', async () => {
  const t = setup({ options: { keepWarmMs: 10 * MIN } });
  t.info.set('ses_run', { time: { busy: t.clock.now + 60 * MIN, idle: t.clock.now } });
  t.info.set('ses_done', { time: { idle: t.clock.now } });
  t.info.set('ses_wait', { time: { idle: t.clock.now } });
  t.assign('asg_1', 'ses_run');
  t.assign('asg_2', 'ses_done', 'submitted');
  t.assign('asg_3', 'ses_wait', 'picked_up');
  t.clock.now += 5 * MIN;
  assert.deepEqual(await t.warm.tick(), ['ses_wait']);
  t.clock.now += 6 * MIN;
  assert.deepEqual(await t.warm.tick(), [], 'past keepWarmMs since the turn ended');
});

test('two plugin instances on one mailbox send one keep-alive per interval', async () => {
  const t = setup();
  t.info.set('ses_m', { time: { idle: t.clock.now } });
  t.assign('asg_1', 'ses_m');
  const second = createKeepWarm({ db: t.db, session: { generate: async input => t.calls.push(input) }, sessionState,
    options: {}, now: () => t.clock.now, getSessionInfo: async id => t.info.get(id) });
  t.clock.now += KEEP_WARM_EVERY_MS;
  const started = [...await t.warm.tick(), ...await second.tick()];
  assert.deepEqual(started, ['ses_m']);
});

test('a failed keep-alive is logged and tried again at the next interval', async () => {
  const lines = [];
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE assignments (id TEXT PRIMARY KEY, manager_session TEXT, status TEXT)`);
  db.prepare(`INSERT INTO assignments VALUES ('asg_1','ses_m','open')`).run();
  let now = 1_000_000_000;
  const idle = now;
  const warm = createKeepWarm({ db, sessionState, options: {}, now: () => now, log: line => lines.push(line),
    session: { generate: async () => { throw new Error('provider down'); } },
    getSessionInfo: async () => ({ time: { idle } }) });
  now += KEEP_WARM_EVERY_MS;
  assert.deepEqual(await warm.tick(), ['ses_m']);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(lines.join('\n'), /keep-warm of ses_m failed: provider down/);
  now += KEEP_WARM_EVERY_MS;
  assert.deepEqual(await warm.tick(), ['ses_m']);
});

test('a session\'s own keep-warm time wins, and turns keep-warm on for it while the option is off', async () => {
  const own = new Map([['ses_short', 10 * MIN], ['ses_off', 0]]);
  const keepWarmFor = (id, fallback) => (own.has(id) ? own.get(id) : fallback);
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE assignments (id TEXT PRIMARY KEY, manager_session TEXT, status TEXT)`);
  const clock = { now: 1_000_000_000 };
  const calls = [];
  const session = { async generate(input) { calls.push(input.sessionID ?? input.path?.id ?? input); return { text: 'OK' }; } };
  const idle = { time: { busy: clock.now - 10_000, idle: clock.now } };
  const warm = createKeepWarm({ db, session, sessionState, options: { keepWarmMs: 0 }, keepWarmFor, now: () => clock.now, getSessionInfo: async () => idle });
  assert.notEqual(warm, null, 'started for the sessions that turned it on');
  for (const [i, id] of ['ses_short', 'ses_off', 'ses_plain'].entries()) db.prepare(`INSERT INTO assignments VALUES (?,?,?)`).run(`asg_${i}`, id, 'open');
  clock.now += 5 * MIN;
  assert.deepEqual(await warm.tick(), ['ses_short'], 'only the session with its own time; the option is off for the rest');
  clock.now += 6 * MIN;
  assert.deepEqual(await warm.tick(), [], 'and only for its own ten minutes');
  assert.equal(createKeepWarm({ db, session, sessionState, options: { keepWarmMs: 0 }, now: () => clock.now, getSessionInfo: async () => idle }), null);
});

// Per-session crew settings (crew-settings.js): what the panel may store, how
// a session's own value wins over opencode.json, and how a sub-crew follows
// the nearest session up its chain that set one.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { CREW_SETTING_KEYS, CrewSettingError, createCrewSettings, readCrewSetting } from '../../src/messaging/crew-settings.js';

const DEFAULTS = { stallAfterMs: 600_000, reviewAfterMs: 60_000, keepWarmMs: 3_600_000, reuseIdleWorkers: true, keepGoing: true, finalCheck: true };

function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE workers (session_id TEXT PRIMARY KEY, manager TEXT, status TEXT)`);
  const settings = createCrewSettings({ db, defaults: DEFAULTS, now: () => 1_000 });
  const hire = (worker, manager, status = 'active') => db.prepare(`INSERT INTO workers VALUES (?,?,?)`).run(worker, manager, status);
  return { db, settings, hire };
}

test('only the known settings, with values in range, can be stored', () => {
  assert.deepEqual(CREW_SETTING_KEYS, ['stallAfterMs', 'reviewAfterMs', 'keepWarmMs', 'reuseIdleWorkers', 'keepGoing', 'finalCheck']);
  assert.equal(readCrewSetting('stallAfterMs', 0), 0, '0 is off');
  assert.equal(readCrewSetting('stallAfterMs', 300_000), 300_000);
  assert.equal(readCrewSetting('reviewAfterMs', 30_000), 30_000);
  assert.equal(readCrewSetting('reuseIdleWorkers', false), false);
  for (const [key, value] of [['stallAfterMs', 5_000], ['stallAfterMs', 86_400_001], ['keepWarmMs', 1.5], ['reviewAfterMs', '60000'],
    ['reuseIdleWorkers', 'no'], ['panelActions', true], ['stallAfterMs', -1]]) {
    assert.throws(() => readCrewSetting(key, value), CrewSettingError, `${key}=${value}`);
  }
});

test('a session\'s own value wins over opencode.json; reset goes back to it', () => {
  const { settings } = setup();
  assert.deepEqual(settings.own('ses_m1'), {});
  assert.deepEqual(settings.effective('ses_m1'), DEFAULTS);
  assert.deepEqual(settings.write('ses_m1', { set: { stallAfterMs: 120_000, reuseIdleWorkers: false } }), { stallAfterMs: 120_000, reuseIdleWorkers: false });
  assert.deepEqual(settings.effective('ses_m1'), { ...DEFAULTS, stallAfterMs: 120_000, reuseIdleWorkers: false });
  assert.deepEqual(settings.effective('ses_m2'), DEFAULTS, 'another session is not touched');
  assert.equal(settings.value('ses_m2', 'stallAfterMs', 42), 42, 'the caller\'s fallback when nothing is set');
  assert.deepEqual(settings.write('ses_m1', { reset: ['stallAfterMs'], set: { keepWarmMs: 0 } }), { reuseIdleWorkers: false, keepWarmMs: 0 });
  assert.equal(settings.value('ses_m1', 'keepWarmMs'), 0, 'off is a value, not a missing one');
});

test('keep going and the final check also have a value for all sessions; a session\'s own still wins', () => {
  const { settings } = setup();
  settings.write('ses_m1', { set: { keepGoing: false }, all: true });
  assert.deepEqual(settings.own('ses_m1'), {}, 'not stored as this session\'s own');
  assert.equal(settings.value('ses_m2', 'keepGoing'), false);
  assert.equal(settings.defaults.keepGoing, false);
  assert.equal(settings.defaults.stallAfterMs, DEFAULTS.stallAfterMs);
  settings.write('ses_m1', { set: { keepGoing: true } });
  assert.equal(settings.value('ses_m1', 'keepGoing'), true);
  assert.equal(settings.value('ses_m2', 'keepGoing'), false);
  assert.throws(() => settings.write('ses_m1', { set: { stallAfterMs: 120_000 }, all: true }), CrewSettingError);
  settings.write('ses_m1', { reset: ['keepGoing'], all: true });
  assert.equal(settings.value('ses_m2', 'keepGoing'), true);
});

test('a bad value or name changes nothing', () => {
  const { settings } = setup();
  settings.write('ses_m1', { set: { stallAfterMs: 120_000 } });
  assert.throws(() => settings.write('ses_m1', { set: { reviewAfterMs: 300_000, stallAfterMs: 1 } }), CrewSettingError);
  assert.throws(() => settings.write('ses_m1', { reset: ['nope'] }), CrewSettingError);
  assert.deepEqual(settings.own('ses_m1'), { stallAfterMs: 120_000 });
});

test('a sub-crew follows its lead, and the lead its own manager, unless it set its own', () => {
  const { settings, hire, db } = setup();
  hire('ses_lead', 'ses_top');
  hire('ses_sub', 'ses_lead');
  settings.write('ses_top', { set: { reviewAfterMs: 120_000 } });
  assert.equal(settings.value('ses_sub', 'reviewAfterMs'), 120_000, 'two levels up');
  settings.write('ses_lead', { set: { reviewAfterMs: 30_000 } });
  assert.equal(settings.value('ses_sub', 'reviewAfterMs'), 30_000, 'the nearest one wins');
  assert.equal(settings.value('ses_top', 'reviewAfterMs'), 120_000, 'not downwards');
  db.prepare(`UPDATE workers SET status='fired' WHERE session_id='ses_lead'`).run();
  settings.write('ses_lead', { reset: ['reviewAfterMs'] });
  assert.equal(settings.value('ses_sub', 'reviewAfterMs'), DEFAULTS.reviewAfterMs, 'a fired lead no longer links its crew upwards');
});

test('a loop in the chain and an unreadable stored value fall back safely', () => {
  const { settings, hire, db } = setup();
  hire('ses_a', 'ses_b');
  hire('ses_b', 'ses_a');
  assert.equal(settings.value('ses_a', 'stallAfterMs'), DEFAULTS.stallAfterMs);
  db.prepare(`INSERT INTO crew_settings VALUES ('ses_x','stallAfterMs','not json',1)`).run();
  db.prepare(`INSERT INTO crew_settings VALUES ('ses_x','keepWarmMs','5',1)`).run();
  assert.deepEqual(settings.own('ses_x'), {});
  assert.equal(settings.value('ses_x', 'stallAfterMs'), DEFAULTS.stallAfterMs);
});

test('the shortest stall or review time any session set keeps the watch running often enough', () => {
  const { settings } = setup();
  assert.equal(settings.shortestWatch(), Infinity);
  settings.write('ses_m1', { set: { stallAfterMs: 0, keepWarmMs: 60_000 } });
  assert.equal(settings.shortestWatch(), Infinity, 'off and keep-warm do not count');
  settings.write('ses_m2', { set: { reviewAfterMs: 30_000 } });
  settings.write('ses_m3', { set: { stallAfterMs: 120_000 } });
  assert.equal(settings.shortestWatch(), 30_000);
});

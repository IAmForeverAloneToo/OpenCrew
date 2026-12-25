// End-to-end tests for the checklist that keeps a session going until the
// user's whole job is done (checklist.js): the rounds, the separate final
// check, and everything that ends it early.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CHECKLIST_TOOL as TOOL, capOutput, parseVerdicts, splitItems } from '../../src/messaging/checklist.js';
import { createHost, diligentWorker } from './e2e-host.js';

const MAIN = 'ses_main';
const OTHER = 'ses_other';
const done = (item, result = `answer ${item}`) => ({ item, status: 'done', result, evidence: `notes.md:${item}` });
const openIn = text => [...String(text).matchAll(/^(\d+)\. \[open\]/gm)].map(m => Number(m[1]));

// Plays the final check: says what verdict(n, round) returns for every item.
function checker({ verdict = () => 'confirmed | seen', extra = () => '', asked = [] } = {}) {
  let round = 0;
  return async (ctx, messages) => {
    round += 1;
    asked.push(messages[0].text);
    const numbers = [...messages[0].text.matchAll(/^(\d+)\. /gm)].map(m => Number(m[1]));
    ctx.say(['I looked at the files.', ...numbers.map(n => `${n} | ${verdict(n, round)}`), extra(round)].join('\n'));
  };
}
// Plays a session that closes the first open item of each round, then finishes.
function steady({ seen = [], replies = [] } = {}) {
  return async (ctx, messages) => {
    for (const message of messages) {
      seen.push(message);
      const open = openIn(message.text);
      if (open.length) await ctx.call(TOOL, { action: 'update', updates: [done(open[0])] });
      else if (/"finish"/.test(message.text)) replies.push(await ctx.call(TOOL, { action: 'finish' }));
    }
  };
}

async function setup(t, { brain = steady(), check = checker(), options = {}, ...rest } = {}) {
  const host = await createHost(t, { label: 'e2e-checklist', stallAfterMs: 0, options: { reviewAfterMs: 0, keepWarmMs: 0, keepGoingSettleMs: 15, ...options }, ...rest });
  host.addSession(MAIN, { title: 'Main', brain });
  host.addSession(OTHER, { title: 'Other' });
  host.brainFor = title => (/^Final check/.test(title) ? check : diligentWorker());
  await host.start();
  return host;
}
const call = (host, input, sessionID = MAIN) => host.call(TOOL, input, { sessionID });
const list = host => host.row('SELECT * FROM checklists ORDER BY created_at DESC, rowid DESC LIMIT 1');
const items = host => host.rows('SELECT * FROM checklist_items ORDER BY n');
const rounds = (host, id = MAIN) => host.inbox(id, 'checklist');
const quiet = () => delay(350);

test('one request is enough: the session is sent back to its open items until all are closed, checked and done', async t => {
  const seen = [], replies = [], asked = [];
  const host = await setup(t, { brain: steady({ seen, replies }), check: checker({ asked }) });
  await host.prompt(MAIN, 'Answer the three questions in ask.md.');
  assert.match(host.instructions.get(`${MAIN}\nopencrew-checklist`), /several parts/);
  assert.match(await call(host, { action: 'start', title: 'Three questions', items: ['Q1', 'Q2', 'Q3', 'Q3'] }), /0 of 3 closed/);
  await host.until(() => list(host).status === 'done', { what: 'the job to finish' });
  assert.deepEqual(seen.map(m => openIn(m.text)), [[1, 2, 3], [2, 3], [3], []]);
  assert.match(seen[0].text, /automatic, not the user/);
  assert.match(replies[0], /The check is done\. The job is complete/);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /Answer the three questions in ask\.md\./, 'the check reads the user\'s own words');
  const check = [...host.sessions.values()].find(s => s.info.title === 'Final check: Three questions');
  assert(check.info.permissions.some(rule => rule.action === 'edit' && rule.effect === 'deny'));
  assert.deepEqual(Object.keys(await host.toolsFor(check.info.id)), [], 'the check session gets no OpenCrew tools');
  await quiet();
  assert.equal(rounds(host).length, 4, 'nothing after the end');
  assert.deepEqual(host.toolErrors, []);
});

test('it waits while a worker works, and for mail on its way', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const host = await setup(t);
  host.brainFor = title => (/^Final check/.test(title) ? checker() : async (ctx, messages) => { await gate; await diligentWorker()(ctx, messages); });
  await call(host, { action: 'start', items: ['Q1'] });
  host.session(MAIN).disabled = true;
  await host.call('opencrew_hire', { name: 'scout', mission: 'You scout.' }, { sessionID: MAIN });
  await host.call('opencrew_assign', { worker: 'scout', text: 'Find it.' }, { sessionID: MAIN });
  const before = rounds(host).length;
  await quiet();
  assert.equal(rounds(host).length, before);
  release();
  host.session(MAIN).disabled = false;
  await host.until(() => list(host).status === 'done', { what: 'the job to finish after the report' });
});

test('background work the host still runs holds a round back', async t => {
  const host = await setup(t);
  host.session(MAIN).info.time.idle = Date.now() + 1;
  for (const hook of host.sessionHooks) if (hook.name === 'experimental.idle') await hook.callback({ sessionID: MAIN, background: [{ kind: 'shell', command: 'sleep 99' }] });
  await call(host, { action: 'start', items: ['Q1'] });
  await quiet();
  assert.equal(rounds(host).length, 0);
  host.emitHostEvent({ type: 'session.execution.started', data: { sessionID: MAIN } });
  await host.until(() => rounds(host).length > 0, { what: 'a round once the background work is over' });
});

test('the Stop button pauses it for good; the user can have it continued', async t => {
  const host = await setup(t, { brain: null });
  await host.prompt(MAIN, 'Do A and B.');
  await call(host, { action: 'start', items: ['A', 'B'] });
  host.emitHostEvent({ type: 'session.execution.interrupted', data: { sessionID: MAIN, reason: 'user' } });
  await host.until(() => list(host).status === 'paused', { what: 'the pause' });
  const before = rounds(host).length;
  await quiet();
  assert.equal(rounds(host).length, before);
  assert.match(host.instructions.get(`${MAIN}\nopencrew-checklist`), /paused \(you pressed Stop\)/);
  assert.match(await call(host, { action: 'update', updates: [done(1)] }), /paused/);
  await host.prompt(MAIN, 'ok, carry on');
  assert.match(await call(host, { action: 'resume' }), /Checklist \(active\)/);
  assert.match(host.instructions.get(`${MAIN}\nopencrew-checklist`), /several parts/);
  await host.until(() => rounds(host).length > before, { what: 'a round after resume' });
});

test('an interruption that was not the user does not pause it', async t => {
  const host = await setup(t, { brain: null });
  await call(host, { action: 'start', items: ['A'] });
  host.emitHostEvent({ type: 'session.execution.interrupted', data: { sessionID: MAIN, reason: 'shutdown' } });
  await delay(40);
  assert.equal(list(host).status, 'active');
});

test('only the user\'s own words pause the job or drop an item', async t => {
  const host = await setup(t, { brain: null });
  await host.prompt(MAIN, 'Do A, B and C.');
  await call(host, { action: 'start', items: ['A', 'B', 'C'] });
  assert.match(await call(host, { action: 'pause', user_said: 'stop for today' }), /^Error: only the user/);
  assert.match(await call(host, { action: 'pause' }), /^Error: only the user/);
  assert.match(await call(host, { action: 'update', updates: [{ item: 2, status: 'dropped', user_said: 'skip B' }] }), /only the user can drop/);
  await host.prompt(MAIN, 'Skip B, please. The rest matters.');
  assert.match(await call(host, { action: 'update', updates: [{ item: 2, status: 'dropped', user_said: 'skip b please' }] }), /0 of 2 closed/);
  await host.prompt(MAIN, 'Stop for today!');
  assert.match(await call(host, { action: 'pause', user_said: 'stop for today' }), /Paused/);
});

test('an item closes only with its proof', async t => {
  const host = await setup(t, { brain: null });
  await call(host, { action: 'start', items: ['A', 'B', 'C'] });
  const said = await call(host, { action: 'update', updates: [
    { item: 1, status: 'done', result: 'yes' }, { item: 2, status: 'cannot', result: 'no logs', evidence: 'ls logs' }, { item: 3, status: 'user' }, { item: 9, status: 'done' },
  ] });
  for (const problem of [/item 1: "done" needs/, /item 2: "cannot" needs/, /item 3: "user" needs/, /item 9: not on the list/]) assert.match(said, problem);
  assert(items(host).every(item => item.status === 'open'));
  assert.match(await call(host, { action: 'finish' }), /Not finished: 3 item/);
});

test('the check reopens what is wrong and adds what the list missed; confirmed items are not checked again', async t => {
  const asked = [];
  const host = await setup(t, { brain: null, check: checker({
    asked, verdict: (n, round) => (n === 2 && round === 1 ? 'open | the total in out.csv is 41, not 42' : 'confirmed | ok'), extra: round => (round === 1 ? 'NEW | The user asked for a summary too' : 'NEW | none'),
  }) });
  await call(host, { action: 'start', items: ['A', 'B'] });
  await call(host, { action: 'update', updates: [done(1), done(2)] });
  const first = await call(host, { action: 'finish' });
  assert.match(first, /2\. \[open\] B\n\s+The check says: the total in out\.csv is 41/);
  assert.match(first, /3\. \[open\] The user asked for a summary too/);
  await call(host, { action: 'update', updates: [done(2, '41'), done(3)] });
  assert.match(await call(host, { action: 'finish' }), /The job is complete/);
  assert.equal(asked.length, 2);
  assert.doesNotMatch(asked[1], /^1\. A/m);
  assert.match(asked[1], /2\. B[\s\S]*the last check said: the total in out\.csv is 41/);
  assert.doesNotMatch(asked[1], /NEW/, 'a later check looks only at what was worked on again');
  assert.equal(checkSessions(host).length, 1, 'soon after, the same check session goes on');
  host.mailbox.prepare("UPDATE checklists SET status='active'").run();
  checkSessions(host)[0].info.time.idle -= 10 * 60_000;
  await call(host, { action: 'update', updates: [done(1, 'other')] });
  assert.match(await call(host, { action: 'finish' }), /The job is complete/);
  assert.equal(checkSessions(host).length, 2, 'later, when it would have to read everything again, a new one starts');
});

test('a check that keeps disagreeing ends after three rounds, and the user hears both views', async t => {
  const host = await setup(t, { brain: null, check: checker({ verdict: () => 'open | I read it differently' }) });
  await call(host, { action: 'start', items: ['A'] });
  for (let i = 0; i < 2; i += 1) {
    await call(host, { action: 'update', updates: [done(1, `try ${i}`)] });
    assert.match(await call(host, { action: 'finish' }), /found more to do/);
  }
  await call(host, { action: 'update', updates: [done(1, 'try 3')] });
  assert.match(await call(host, { action: 'finish' }), /still disagrees[\s\S]*I read it differently/);
  assert.equal(list(host).status, 'done');
});

test('a check that cannot run is said, not hidden, and does not block the job', async t => {
  const host = await setup(t, { brain: null, check: async () => { throw { modelError: { message: 'Overloaded' } }; } });
  await call(host, { action: 'start', items: ['A'] });
  await call(host, { action: 'update', updates: [done(1)] });
  assert.match(await call(host, { action: 'finish' }), /could not run .*Call finish once more/);
  assert.match(await call(host, { action: 'finish' }), /could not run .*say so in the answer/);
  assert.equal(list(host).status, 'done');
});

const checkSessions = host => [...host.sessions.values()].filter(s => /^Final check/.test(s.info.title));

test('a long list is checked in parts at the same time, and one of them looks for what is missing', async t => {
  const asked = [];
  let running = 0, most = 0;
  const play = checker({ asked, verdict: n => (n === 40 ? 'open | wrong' : 'confirmed | ok') });
  const host = await setup(t, { brain: null, check: async (ctx, messages) => {
    most = Math.max(most, running += 1);
    await delay(60);
    await play(ctx, messages);
    running -= 1;
  } });
  await host.prompt(MAIN, 'Answer the 65 questions in ask.md.');
  await call(host, { action: 'start', items: Array.from({ length: 65 }, (_, i) => `Q${i + 1}`) });
  await call(host, { action: 'update', updates: Array.from({ length: 65 }, (_, i) => done(i + 1)) });
  const said = await call(host, { action: 'finish' });
  assert.match(said, /^40\. \[open\] Q40/m);
  assert.doesNotMatch(said, /^41\. /m);
  assert.deepEqual(checkSessions(host).map(s => s.info.title), [1, 2, 3].map(n => `Final check ${n}/3: Q1`));
  assert.equal(most, 3);
  assert.equal(asked.filter(text => /NEW \|/.test(text)).length, 1);
  assert(asked.every(text => /Answer the 65 questions/.test(text)));
  assert(items(host).every(item => item.check_state === (item.n === 40 ? 'open' : 'confirmed')));
  for (const s of checkSessions(host)) assert.deepEqual(Object.keys(await host.toolsFor(s.info.id)), []);
});

test('items that cite the same source are checked together', () => {
  const list = Array.from({ length: 60 }, (_, i) => ({ n: i + 1, evidence: i % 2 ? `logs/b.log:${i}` : `grep -c x "logs/a.log" printed ${i}` }));
  const parts = splitItems(list, 3);
  assert.deepEqual(parts.map(part => part.length), [30, 30]);
  assert(parts[0].every(i => i.n % 2) && parts[1].every(i => i.n % 2 === 0));
  assert.deepEqual(splitItems(list, 1), [list]);
  assert.deepEqual(splitItems(list.slice(0, 30), 3).length, 1);
});

test('the check does not think longer than looking things up needs', async t => {
  const variants = ['low', 'medium', 'xhigh'].map(id => ({ id }));
  const run = async (model, options, models) => {
    const host = await setup(t, { brain: null, options });
    host.models = models ?? [{ providerID: 'p', id: 'm', variants }];
    host.session(MAIN).info.model = model;
    await call(host, { action: 'start', items: ['A'] });
    await call(host, { action: 'update', updates: [done(1)] });
    assert.match(await call(host, { action: 'finish' }), /The job is complete/);
    return checkSessions(host)[0].info.model;
  };
  assert.deepEqual(await run({ providerID: 'p', id: 'm', variant: 'xhigh' }), { providerID: 'p', id: 'm', variant: 'medium' });
  assert.deepEqual(await run({ providerID: 'p', id: 'm', variant: 'low' }), { providerID: 'p', id: 'm', variant: 'low' });
  assert.deepEqual(await run({ providerID: 'p', id: 'm' }), { providerID: 'p', id: 'm' });
  assert.deepEqual(await run({ providerID: 'p', id: 'm', variant: 'xhigh' }, {}, [{ providerID: 'p', id: 'm', variants: [{ id: 'xhigh' }] }]), { providerID: 'p', id: 'm', variant: 'xhigh' });
  assert.deepEqual(await run({ providerID: 'p', id: 'm' }, { finalCheckModel: 'p/n#xhigh' }), { providerID: 'p', id: 'n', variant: 'xhigh' });
});

const threeDone = async (host) => {
  await call(host, { action: 'start', items: ['A', 'B', 'C'] });
  await call(host, { action: 'update', updates: [done(1), done(2), done(3)] });
};

test('a check that still works is never cut short', async t => {
  let ended = 0;
  const host = await setup(t, { brain: null, options: { finalCheckStallMs: 1_000 }, check: async (ctx) => {
    // Three times as long as a session may show no sign of life.
    for (let i = 0; i < 10; i += 1) { await delay(300); ctx.say(`Step ${i}`); }
    ended += 1;
    ctx.say('1 | confirmed | ok\n2 | confirmed | ok\n3 | confirmed | ok');
  } });
  await threeDone(host);
  assert.match(await call(host, { action: 'finish' }), /The job is complete/);
  assert.equal(ended, 1);
  assert.equal(host.syntheticCalls.filter(c => c.metadata?.kind === 'final_check').length, 1, 'nothing hurries it');
  assert.deepEqual(items(host).map(i => i.check_state), ['confirmed', 'confirmed', 'confirmed']);
});

test('a check that stops halfway goes on until it has reported every item', async t => {
  let turn = 0;
  const host = await setup(t, { brain: null, check: async (ctx) => { turn += 1; ctx.say(`${turn}. confirmed - seen`); } });
  await threeDone(host);
  assert.match(await call(host, { action: 'finish' }), /The job is complete/);
  assert.equal(turn, 3);
  assert.equal(checkSessions(host).length, 1);
  assert.deepEqual(items(host).map(i => i.check_state), ['confirmed', 'confirmed', 'confirmed']);
});

test('what a hung check had settled counts, and the rest is checked in a new session', async t => {
  const asked = [];
  const host = await setup(t, { brain: null, options: { finalCheckStallMs: 1_000 }, check: async (ctx, messages) => {
    asked.push(messages[0].text);
    if (asked.length === 1) { ctx.say('1 | confirmed | seen in a.log\nNow I open 3. open questions, then the rest.'); await delay(3_000); return; }
    ctx.say('2 | open | wrong\n3 | confirmed | ok\nNEW | A summary is missing');
  } });
  await threeDone(host);
  const said = await call(host, { action: 'finish' });
  assert.match(said, /2\. \[open\] B[\s\S]*4\. \[open\] A summary is missing/);
  assert.equal(checkSessions(host).length, 2);
  assert.doesNotMatch(asked[1], /^1\. A\n   status/m);
  assert.match(asked[1], /listed only so that you know what is covered:\n1\. A\n/);
  assert.match(asked[1], /NEW \|/, 'the comparison with the user\'s words was not done yet');
  assert.deepEqual(items(host).map(i => i.check_state), ['confirmed', 'open', 'confirmed', '']);
});

test('items no check gets to are named in the answer', async t => {
  let runs = 0;
  const host = await setup(t, { brain: null, check: async (ctx) => {
    runs += 1;
    if (runs === 1) ctx.say('1 | confirmed | ok');
    throw { modelError: { message: 'Overloaded' } };
  } });
  await threeDone(host);
  assert.match(await call(host, { action: 'finish' }), /The check is done[\s\S]*did not get to these[^\n]*: 2, 3\./);
  assert.equal(runs, 2);
  assert.equal(list(host).status, 'done');
});

test('a check session reads the start and end of a very long output', async t => {
  const text = `first ${'x'.repeat(50_000)} last`;
  const array = { content: [{ type: 'text', text }, { type: 'image' }] }, plain = { content: text }, short = { content: 'short' };
  for (const result of [array, plain, short]) capOutput(result);
  assert(array.content[0].text.length < 12_500);
  assert.match(array.content[0].text, /^first [\s\S]*38011 characters left out[\s\S]* last$/);
  assert.equal(plain.content, array.content[0].text);
  assert.equal(short.content, 'short');
});

test('questions only the user can settle come last, after the check, and then it waits', async t => {
  const host = await setup(t, { brain: null });
  await call(host, { action: 'start', items: ['A', 'Which account pays?'] });
  await call(host, { action: 'update', updates: [done(1), { item: 2, status: 'user', needed: 'Marketing or Sales?' }] });
  const said = await call(host, { action: 'finish' });
  assert.match(said, /The check is done/);
  assert.match(said, /2\. Which account pays\?: Marketing or Sales\?/);
  const before = rounds(host).length;
  await quiet();
  assert.equal(rounds(host).length, before);
  assert.equal(list(host).status, 'active');
  await call(host, { action: 'update', updates: [done(2, 'Sales')] });
  await host.until(() => rounds(host).length > before, { what: 'the nudge to finish' });
});

test('rounds in which nothing moves pause the job and tell the user', async t => {
  const seen = [];
  const host = await setup(t, { brain: async (_ctx, messages) => { seen.push(...messages); } });
  await call(host, { action: 'start', items: ['A'] });
  await host.until(() => list(host).status === 'paused', { what: 'the pause' });
  assert.match(list(host).reason, /rounds in a row changed nothing/);
  await host.until(() => /CHECKLIST PAUSED/.test(seen.at(-1)?.text), { what: 'the last message' });
  const count = seen.length;
  assert(count <= 5, `${count} messages`);
  await quiet();
  assert.equal(seen.length, count);
});

test('busywork that closes nothing also ends, and so does the round limit', async t => {
  let n = 0;
  const host = await setup(t, { brain: async ctx => { n += 1; await ctx.call(TOOL, { action: 'update', updates: [{ item: 1, result: `note ${n}` }] }); } });
  await call(host, { action: 'start', items: ['A'] });
  await host.until(() => list(host).status === 'paused', { what: 'the pause' });
  assert.match(list(host).reason, /closed no item/);

  const limited = await setup(t, { brain: async ctx => { await ctx.call(TOOL, { action: 'update', items: [`more ${ctx.turn}`], updates: [done(ctx.turn)] }); }, options: { keepGoingMaxRounds: 4 } });
  await call(limited, { action: 'start', items: ['A'] });
  await limited.until(() => list(limited).status === 'paused', { what: 'the pause at the limit' });
  assert.match(list(limited).reason, /limit of 4 rounds/);
});

test('a failing model is retried later, not at once, and not forever', async t => {
  const host = await setup(t, { brain: async () => { throw { modelError: { message: 'Overloaded' } }; } });
  await call(host, { action: 'start', items: ['A'] });
  await host.until(() => list(host).failures === 1, { what: 'the failure' });
  assert(list(host).next_at > Date.now() + 30_000);
  const before = rounds(host).length;
  await quiet();
  assert.equal(rounds(host).length, before);
  for (let i = 0; i < 6; i += 1) host.emitHostEvent({ type: 'session.execution.failed', data: { sessionID: MAIN, error: { message: 'Overloaded' } } });
  await host.until(() => list(host).status === 'paused', { what: 'the pause' });
  assert.match(list(host).reason, /model failed 7 times in a row \(Overloaded\)/);
});

test('it goes on after OpenCode restarts, and two windows send one message', async t => {
  const host = await setup(t, { brain: null });
  await call(host, { action: 'start', items: ['A'] });
  await host.stopAll();
  host.mailbox.prepare('UPDATE checklists SET rounds=0, next_at=0').run();
  host.session(MAIN).inbox.length = 0;
  await host.start();
  await host.start();
  await host.until(() => rounds(host).length > 0, { what: 'a round after the restart' });
  assert.equal(rounds(host).length, list(host).rounds);
});

// Plays OpenCode being closed or crashing during a turn: the session keeps its
// busy time and never gets an idle time.
function killDuringTurn(host, id) {
  const { time } = host.session(id).info;
  time.busy = Date.now();
  delete time.idle;
}

test('a turn cut off by a crash is picked up after the restart, once no process vouches for it', async t => {
  const host = await setup(t, { brain: null, options: { keepGoingDeadMs: 400 } });
  await call(host, { action: 'start', items: ['A', 'B'] });
  await host.stopAll();
  host.session(MAIN).inbox.length = 0;
  killDuringTurn(host, MAIN);
  await host.start();
  await delay(150);
  assert.equal(rounds(host).length, 0, 'OpenCode first gets the chance to pick it up itself');
  await host.until(() => rounds(host).length > 0, { what: 'a round after the crash' });
  assert.match(rounds(host)[0].text, /closed during your last turn/);
  assert.deepEqual(openIn(rounds(host)[0].text), [1, 2]);
});

test('a session that works in another OpenCode window is left alone', async t => {
  const host = await setup(t, { brain: null, options: { keepGoingDeadMs: 200 } });
  await call(host, { action: 'start', items: ['A'] });
  killDuringTurn(host, MAIN);
  host.emitHostEvent({ type: 'session.execution.started', data: { sessionID: MAIN } });
  await delay(50);
  host.session(MAIN).inbox.length = 0;
  // A second window, in another folder, which never saw the turn start.
  await host.start({ directory: `${host.projectDir}-other` });
  await delay(700);
  assert.equal(rounds(host).length, 0);
  await host.stop(host.instances[0]);
  await host.until(() => rounds(host).length > 0, { what: 'a round once the first window is gone' });
});

test('a worker cut off by a crash does not hold the job up', async t => {
  const host = await setup(t, { brain: null, options: { keepGoingDeadMs: 300 } });
  host.brainFor = () => null;
  await call(host, { action: 'start', items: ['A'] });
  await host.call('opencrew_hire', { name: 'scout', mission: 'You scout.' }, { sessionID: MAIN });
  await host.call('opencrew_assign', { worker: 'scout', text: 'Find it.' }, { sessionID: MAIN });
  await host.stopAll();
  host.session(MAIN).inbox.length = 0;
  killDuringTurn(host, 'ses_worker1');
  await host.start();
  await host.until(() => rounds(host).length > 0, { what: 'a round that names the worker' });
  assert.match(rounds(host)[0].text, /tell them to go on: .*scout/i);
});

test('workers and subagents have no checklist', async t => {
  const host = await setup(t, { brain: null });
  const hired = await host.call('opencrew_hire', { name: 'scout', mission: 'You scout.' }, { sessionID: MAIN });
  const worker = /\((ses_worker\d+),/.exec(hired)[1];
  assert(!(TOOL in await host.toolsFor(worker)));
  assert.match(await call(host, { action: 'start', items: ['A'] }, worker), /^Error: workers report/);
  host.session(OTHER).info.parentID = MAIN;
  assert.match(await call(host, { action: 'start', items: ['A'] }, OTHER), /^Error: a subagent/);
  await host.prompt(worker, 'hello');
  await host.prompt(OTHER, 'hello');
  assert(!host.instructions.has(`${worker}\nopencrew-checklist`) && !host.instructions.has(`${OTHER}\nopencrew-checklist`));
});

test('the switch in the settings turns it off for one session or all, and back on', async t => {
  const host = await setup(t, { brain: null, panel: true });
  const set = change => host.panelCall('crewSettings', { manager: MAIN, ...change });
  await host.prompt(MAIN, 'Do A.');
  await call(host, { action: 'start', items: ['A'] });
  await host.until(() => rounds(host).length > 0, { what: 'a first round' });
  assert.equal((await set({ set: { keepGoing: false } })).effective.keepGoing, false);
  const before = rounds(host).length;
  await quiet();
  assert.equal(rounds(host).length, before, 'no rounds while off');
  assert(!(TOOL in await host.toolsFor(MAIN)), 'the tool is not offered');
  assert(TOOL in await host.toolsFor(OTHER), 'another session keeps it');
  assert.equal((await host.panelCall('crewOverview', { manager: MAIN })).checklist.status, 'off');
  await host.prompt(MAIN, 'And now?');
  assert(!host.instructions.has(`${MAIN}\nopencrew-checklist`));
  assert.match(await call(host, { action: 'start', items: ['B'] }), /^Error: .*is off/);

  const all = await set({ set: { keepGoing: false }, all: true });
  assert.deepEqual([all.defaults.keepGoing, all.own.keepGoing], [false, false]);
  assert(!(TOOL in await host.toolsFor(OTHER)));
  await set({ set: { keepGoing: true } });
  await host.until(() => rounds(host).length > before, { what: 'rounds again once on' });
  assert.equal((await set({ set: { stallAfterMs: 120_000 }, all: true })).status, 'error');
});

test('the final check can be turned off alone', async t => {
  const host = await setup(t, { brain: null, options: { finalCheck: false } });
  await call(host, { action: 'start', items: ['A'] });
  await call(host, { action: 'update', updates: [done(1)] });
  assert.match(await call(host, { action: 'finish' }), /^The job is complete/);
  assert(![...host.sessions.keys()].some(id => id.startsWith('ses_worker')));
});

test('the panel shows the checklist and can stop, continue and remove it', async t => {
  const host = await setup(t, { brain: null, panel: true });
  const act = action => host.panelCall('crewAct', { manager: MAIN, action, requestID: `req_${action}_1` });
  assert.equal((await host.panelCall('crewOverview', { manager: MAIN })).checklist, undefined);
  await call(host, { action: 'start', title: 'Two things', items: ['A', 'B'] });
  await call(host, { action: 'update', updates: [done(1)] });
  const { checklist } = await host.panelCall('crewOverview', { manager: MAIN });
  assert.deepEqual([checklist.title, checklist.status, checklist.counts.closed, checklist.counts.total], ['Two things', 'active', 1, 2]);
  assert.equal(checklist.items[0].result, 'answer 1');
  assert.equal((await act('checklist_pause')).status, 'ok');
  assert.deepEqual([list(host).status, list(host).reason], ['paused', 'you stopped it in the panel']);
  assert.equal((await act('checklist_resume')).status, 'ok');
  assert.equal(list(host).status, 'active');
  assert.equal((await act('checklist_drop')).status, 'ok');
  assert.equal((await host.panelCall('crewOverview', { manager: MAIN })).checklist, undefined);
  assert.equal((await act('checklist_pause')).status, 'error');
});

test('verdict lines are read in the shapes a model writes them', () => {
  const { verdicts, added } = parseVerdicts('Notes first.\n**1** | confirmed | a:1\n| 2 | open | wrong total |\n3. confirmed - fine\n#4: open: no file\n9 | open | not asked\nNEW | also the summary\nNEW | none', [1, 2, 3, 4]);
  assert.deepEqual([...verdicts].map(([n, v]) => [n, v.state, v.note]), [[1, 'confirmed', 'a:1'], [2, 'open', 'wrong total'], [3, 'confirmed', 'fine'], [4, 'open', 'no file']]);
  assert.deepEqual(added, ['also the summary']);
});

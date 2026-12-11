// The benchmark's own parts: scenarios, answer checks and the metrics read
// back from an OpenCode database. No model is called.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { workspace } from '../helpers.js';
import { grade } from '../../bench/lib/grade.mjs';
import { collectRun, countKeepAlives, runActivity, summarizeSession, totals } from '../../bench/lib/metrics.mjs';
import { MODES, SCENARIOS } from '../../bench/lib/scenarios.mjs';
import { formatComparison, formatResult, loadResult, parseArgs } from '../../bench/run.mjs';

function files(dir, prefix = '') {
  return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? files(dir, join(prefix, entry.name)) : [[join(prefix, entry.name), readFileSync(join(dir, prefix, entry.name), 'utf8')]]);
}

test('every scenario builds the same files every time and has a prompt for every mode', t => {
  for (const job of Object.values(SCENARIOS)) {
    const a = workspace(t, `bench-${job.name}`).dir;
    const b = workspace(t, `bench-${job.name}`).dir;
    assert.deepEqual(job.build(a), job.build(b));
    assert.deepEqual(files(a), files(b), `${job.name} is not deterministic`);
    const brief = files(a).find(([name]) => /^(INCIDENT|REVIEW)\.md$/.test(name));
    assert(brief?.[1].length > 100, `${job.name} has no brief`);
    for (const mode of MODES) assert(job.prompts[mode]?.length > 50, `${job.name} has no ${mode} prompt`);
  }
});

test('payrecon: each mismatch is exactly the duplicate posts plus the rounding delta', t => {
  const dir = workspace(t, 'bench-payrecon').dir;
  const facts = SCENARIOS.payrecon.build(dir);
  const ledger = readFileSync(join(dir, 'logs/ledger.log'), 'utf8');
  const api = readFileSync(join(dir, 'logs/payments-api.log'), 'utf8');
  const amounts = new Map([...api.matchAll(/order=(\S+) amount=([\d.]+)/g)].map(m => [m[1], Math.round(Number(m[2]) * 100)]));
  for (const [date, diff] of Object.entries(facts.diffs)) {
    const day = date.slice(-2);
    const dupes = [...ledger.matchAll(new RegExp(`2026-12-${day}T\\S+ INFO ledger post order=(\\S+) key=\\S+_r2`, 'g'))];
    assert(dupes.length > 0, `no duplicates on ${date}`);
    const dupCents = dupes.reduce((sum, m) => sum + amounts.get(m[1]), 0);
    assert.equal((dupCents / 100).toFixed(2), facts.duplicates[date]);
    assert(ledger.includes(`date=${date} ledger_total_vs_settlement diff_eur=${diff} fee_rounding_delta_eur=${facts.rounding[date]}`));
    assert.equal(((dupCents + Math.round(Number(facts.rounding[date]) * 100)) / 100).toFixed(2), diff);
  }
  assert(!ledger.includes('2026-12-07T23:00:50Z ERROR'), 'the mismatch starts on the 8th');
});

test('fleet: the planted counts match the logs and the causes start on the 14th', t => {
  const dir = workspace(t, 'bench-fleet').dir;
  const facts = SCENARIOS.fleet.build(dir);
  const checkout = readFileSync(join(dir, 'logs/checkout.log'), 'utf8');
  const payments = readFileSync(join(dir, 'logs/payments.log'), 'utf8');
  for (const [date, count] of Object.entries(facts.timeouts)) {
    assert.equal(checkout.split('\n').filter(line => line.startsWith(date) && line.includes('reason=inventory_timeout')).length, count);
    assert.equal(payments.split('\n').filter(line => line.startsWith(date) && line.includes('fraud_velocity_v2')).length, facts.fraudDeclines[date]);
  }
  assert.equal(facts.timeouts['2026-12-13'], 0);
  assert(facts.timeouts['2026-12-14'] > 5 && facts.fraudDeclines['2026-12-14'] > 5);
  const lines = files(dir).filter(([name]) => name.startsWith('logs')).reduce((sum, [, text]) => sum + text.split('\n').length, 0);
  assert(lines > 4000, `fleet should be large, has ${lines} lines`);
});

test('review: each planted bug is in its file once, and the job is large', t => {
  const dir = workspace(t, 'bench-review').dir;
  const facts = SCENARIOS.review.build(dir);
  const planted = ['isSessionExpired', 'prorateCents', 'orderPage', 'reserveStock', 'searchProducts', 'dedupeNotifications', 'revenueByDay', 'canDeleteTeam'];
  const all = files(dir).filter(([name]) => name.startsWith('services'));
  assert.equal(all.length, facts.files);
  planted.forEach((name, i) => {
    const holders = all.filter(([, text]) => text.includes(`function ${name}(`));
    assert.deepEqual(holders.map(([file]) => file.replace(/\\/g, '/')), [facts.bugs[i]], name);
  });
  assert(facts.lines > 8000, `review should be large, has ${facts.lines} lines`);
  // No helper is defined twice in one file.
  for (const [file, text] of all) {
    const names = [...text.matchAll(/export (?:async )?function (\w+)/g)].map(m => m[1]);
    assert.equal(new Set(names).size, names.length, file);
  }
  const checks = SCENARIOS.review.checks(facts);
  const answer = `services/auth/session.js isSessionExpired compares milliseconds with seconds.
billing/proration.js prorateCents assumes 30 days in a month.
orders/pagination.js orderPage is off by one: page * size skips the first page.
inventory reserve.js reserveStock does not await the UPDATE, so the lock is released first.
search/query.js searchProducts builds SQL by concatenation: SQL injection, use a placeholder.
notifications dedupeNotifications puts objects in a Set, compared by reference, so nothing is deduped.
reports daily.js revenueByDay uses local time instead of UTC.
users permissions.js canDeleteTeam uses = (assignment) instead of ===, so every user is admin.`;
  assert.equal(grade(checks, answer).passed, 8);
  assert.equal(grade(checks, 'The code looks fine.').passed, 0);
});

test('the answer checks pass a complete answer and fail an empty one', t => {
  const dir = workspace(t, 'bench-grade').dir;
  const facts = SCENARIOS.payrecon.build(dir);
  const checks = SCENARIOS.payrecon.checks(facts);
  const good = `Gateway retries add _r2 to the idempotency key, so the ledger posts twice: ${facts.duplicates['2026-12-08']} EUR on 12-08.
    Fees switched to ROUND_HALF_EVEN. Ruled out: the TLS certificate expiry and the slow queries.`;
  for (const wording of ['Slow `orders` queries: daily', 'Slower nightly orders query (1.5 s)']) {
    assert(checks.find(check => check.id === 'slow-queries-ruled-out').patterns[0].test(wording), wording);
  }
  assert.equal(grade(checks, good).passed, checks.length);
  const empty = grade(checks, '');
  assert.equal(empty.passed, 0);
  assert.deepEqual(empty.causes, { passed: 0, total: 2 });
  const fleet = SCENARIOS.fleet.checks(SCENARIOS.fleet.build(workspace(t, 'bench-grade-fleet').dir));
  const count = fleet.find(check => check.id === 'timeout-count');
  assert(!count.patterns[0].test('the 18:00 deploy'), 'a time of day is not a count');
});

const assistant = (created, tokens, content = [], cost = 0.01) => ({
  type: 'assistant',
  data: { time: { created, completed: created + 500 }, cost, tokens: { input: tokens.input ?? 2, output: tokens.output ?? 10, cache: { read: tokens.read ?? 0, write: tokens.write ?? 0 } }, content },
});

test('a session summary counts wakes, steps, rewritten cache and tool errors', () => {
  const summary = summarizeSession({ id: 's1', title: 'Manager', model: '{"id":"m","providerID":"p"}', cost: 0.5, time_created: 1 }, [
    { type: 'user', data: { text: 'go' } },
    assistant(1000, { write: 10_000 }, [{ type: 'tool', name: 'opencrew_hire', state: { status: 'completed', content: [{ type: 'text', text: 'Hired.' }] } }]),
    // A changed tool list: nothing read from the cache, everything written again.
    assistant(2000, { read: 0, write: 12_000 }, [{ type: 'tool', name: 'opencrew_assign', state: { status: 'completed', content: [{ type: 'text', text: 'Error: goal X was not found.' }] } }]),
    { type: 'synthetic', data: { text: '[opencrew] TRACKED REPORT' } },
    assistant(3000, { read: 12_000, write: 1_000 }, [{ type: 'text', text: 'Done: the answer.' }]),
  ]);
  assert.equal(summary.model, 'p/m');
  assert.equal(summary.wakes, 2);
  assert.equal(summary.steps, 3);
  assert.equal(summary.contextMax, 13_002);
  assert.equal(summary.cacheWrite, 23_000);
  assert.equal(summary.cacheRewrite, 10_002 + 2);
  assert.equal(summary.cacheMisses, 1);
  assert.deepEqual(summary.tools, { opencrew_hire: 1, opencrew_assign: 1 });
  assert.equal(summary.errors.length, 1);
  assert.match(summary.errors[0], /^opencrew_assign: Error: goal X/);
  assert.equal(summary.finalText, 'Done: the answer.');
  assert.equal(summary.cost, 0.5);
});

test('a run is read back from the OpenCode database by folder, prompted session first', t => {
  const dir = workspace(t, 'bench-db').dir;
  const file = join(dir, 'opencode.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, agent TEXT, model TEXT, parent_id TEXT, directory TEXT, cost REAL,
      time_created INTEGER, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT);`);
  const addSession = db.prepare(`INSERT INTO session_v2 VALUES (?,?,?,?,NULL,?,?,?,?,?,?)`);
  addSession.run('ses_b', 'worker: reader', 'general', '{"id":"small","providerID":"p"}', '/run', 0.01, 20, 40, 30, 35);
  addSession.run('ses_a', 'Investigate', 'build', '{"id":"big","providerID":"p"}', '/run', 0.2, 10, 50, 45, 50);
  addSession.run('ses_c', 'Elsewhere', 'build', null, '/other', 9, 5, 5, null, null);
  const addMessage = db.prepare(`INSERT INTO session_message VALUES (?,?,?,?,?)`);
  const rows = [
    ['ses_a', 'user', { text: 'go' }], ['ses_a', 'assistant', assistant(100, { write: 5000 }).data],
    ['ses_a', 'assistant', assistant(900, { read: 5000, write: 200 }, [{ type: 'text', text: 'Final.' }]).data],
    ['ses_b', 'synthetic', { text: 'mail' }], ['ses_b', 'assistant', assistant(300, { write: 4000 }).data],
  ];
  rows.forEach(([session, type, data], i) => addMessage.run(`m${i}`, session, type, i, JSON.stringify(data)));
  db.close();

  const sessions = collectRun(file, '/run');
  assert.deepEqual(sessions.map(s => s.id), ['ses_a', 'ses_b']);
  const sum = totals(sessions);
  assert.equal(sum.sessions, 2);
  assert.equal(sum.wakes, 2);
  assert.equal(sum.steps, 3);
  assert.equal(sum.leadCost, 0.2);
  assert(Math.abs(sum.leadShare - 0.2 / 0.21) < 1e-9);
  assert.equal(sum.wallSeconds, (1400 - 100) / 1000);
  assert.deepEqual(runActivity(file, '/run'), { updated: 50, sessions: 2, busy: 0 });

  const result = { scenario: 'payrecon', mode: 'crew', opencrew: 'abc', opencode: '2.2.5', sessions, totals: sum,
    grade: grade([{ id: 'x', kind: 'cause', patterns: [/Final/] }], sessions[0].finalText) };
  const text = formatResult(result, { timeline: true });
  assert.match(text, /Total \$0\.210 in 1 s; 2 sessions, 3 steps, 2 wakes/);
  assert.match(text, /Answer 1\/1/);
  assert.match(text, /Timeline/);
  assert.match(formatComparison([result, result]), /payrecon\/crew/);
});

test('arguments accept --key value, --key=value and bare flags', () => {
  assert.deepEqual(parseArgs(['run', 'fleet', '--mode', 'solo', '--runs=2', '--timeline']),
    { positional: ['run', 'fleet'], flags: { mode: 'solo', runs: '2', timeline: true } });
});

test('a saved result is graded again with the current checks when it is loaded', t => {
  const dir = workspace(t, 'bench-load').dir;
  const facts = SCENARIOS.payrecon.build(dir);
  const file = join(dir, 'result.json');
  const answer = 'Retries add _r2 to the idempotency key; ROUND_HALF_EVEN fees. Not the TLS outage, not the slow `orders` queries.';
  writeFileSync(file, JSON.stringify({ scenario: 'payrecon', facts, answer, grade: { passed: 0, total: 0 } }));
  const result = loadResult(file);
  assert.equal(result.grade.total, 5);
  assert.equal(result.grade.passed, 4);
  assert.deepEqual(result.grade.checks.filter(check => !check.pass).map(check => check.id), ['diff-reconciled']);
});

test('keep-alive requests are counted from the mailbox, since OpenCode leaves them out of the cost', t => {
  const file = join(workspace(t, 'bench-keep-alives').dir, 'mailbox.db');
  assert.equal(countKeepAlives(file, ['ses_a']), 0, 'no mailbox');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE other (x)`);
  db.close();
  assert.equal(countKeepAlives(file, ['ses_a']), 0, 'no table');
  const again = new DatabaseSync(file);
  again.exec(`CREATE TABLE keep_warm (session_id TEXT PRIMARY KEY, warmed_at INTEGER, sent INTEGER)`);
  again.exec(`INSERT INTO keep_warm VALUES ('ses_a', 1, 3), ('ses_b', 1, 2), ('ses_other', 1, 9)`);
  again.close();
  assert.equal(countKeepAlives(file, ['ses_a', 'ses_b']), 5);
});

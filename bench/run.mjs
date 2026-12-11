#!/usr/bin/env node
// OpenCrew benchmark: runs one job in real OpenCode and reports what it cost,
// how long it took, how the work moved between sessions, and whether the
// answer found what the job planted.
//
//   node bench/run.mjs list
//   node bench/run.mjs run <scenario> [--mode crew] [--runs 1] [--model provider/model]
//   node bench/run.mjs report <result.json> [--timeline]
//   node bench/run.mjs compare <result.json> <result.json> ...
//   node bench/run.mjs build <scenario> <new-folder>
//
// The run uses your normal OpenCode setup and provider keys, and spends real
// money on paid models. See docs/benchmark.md.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectRun, countKeepAlives, defaultDatabase, runActivity, totals } from './lib/metrics.mjs';
import { grade } from './lib/grade.mjs';
import { MODES, SCENARIOS, scenario as findScenario } from './lib/scenarios.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    const [key, inline] = arg.slice(2).split('=', 2);
    if (inline !== undefined) flags[key] = inline;
    else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[key] = argv[++i];
    else flags[key] = true;
  }
  return { positional, flags };
}

const money = value => `$${value.toFixed(3)}`;
const thousands = value => (value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value));
const pct = value => `${Math.round(value * 100)}%`;

function table(rows) {
  const widths = rows[0].map((_, col) => Math.max(...rows.map(row => String(row[col]).length)));
  return rows.map(row => row.map((cell, col) => String(cell).padEnd(widths[col])).join('  ').trimEnd()).join('\n');
}

// The commit the run measured, marked "+changes" when tracked files differ from it.
function gitCommit() {
  const result = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) return null;
  const changed = spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root, encoding: 'utf8' });
  return result.stdout.trim() + (changed.status === 0 && changed.stdout.trim() ? '+changes' : '');
}

function opencodeVersion(binary) {
  const result = spawnSync(binary, ['--version'], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim().replace(/^opencode\s+v?/i, '') : null;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// After the prompted turn ends, workers keep going and wake the manager again.
// The run is over once no session in the folder is busy and nothing changed
// for quietSeconds.
async function waitForQuiet(database, directory, { quietSeconds, timeoutMinutes, log }) {
  const deadline = Date.now() + timeoutMinutes * 60_000;
  let last = null;
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    const activity = runActivity(database, directory);
    const key = `${activity.updated}:${activity.sessions}:${activity.busy}`;
    if (key !== last || activity.busy > 0) { last = key; quietSince = Date.now(); }
    if (Date.now() - quietSince >= quietSeconds * 1000) return { timedOut: false, activity };
    await sleep(2000);
  }
  log('Timed out waiting for the run to go quiet; reporting what is there.');
  return { timedOut: true, activity: runActivity(database, directory) };
}

function runOpencode(binary, args, directory) {
  return new Promise(resolve => {
    const child = spawn(binary, args, { cwd: directory, env: { ...process.env, PWD: directory }, stdio: ['ignore', 'pipe', 'pipe'] });
    let errorText = '';
    child.stdout.resume();
    child.stderr.on('data', chunk => { errorText = (errorText + chunk).slice(-4000); });
    child.on('error', error => resolve({ code: null, error: error.message }));
    child.on('close', code => resolve({ code, error: code === 0 ? null : errorText.trim() || null }));
  });
}

export async function runOnce(name, flags, log = console.log) {
  const job = findScenario(name);
  const mode = flags.mode ?? 'crew';
  if (!MODES.includes(mode)) throw new Error(`Unknown mode "${mode}". Known: ${MODES.join(', ')}.`);
  const prompt = job.prompts[mode];
  if (!prompt) throw new Error(`Scenario ${name} has no ${mode} prompt.`);
  const binary = flags.opencode ?? 'opencode';
  const database = flags.db ?? defaultDatabase();
  const parent = flags.workdir ?? path.join(os.tmpdir(), 'opencrew-bench');
  mkdirSync(parent, { recursive: true });
  const directory = realpathSync(mkdtempSync(path.join(parent, `${name}-${mode}-`)));
  const facts = job.build(directory);
  const args = ['run', '--format', 'json', '--auto', '--agent', flags.agent ?? 'build'];
  if (flags.model) args.push('-m', flags.model);
  args.push(prompt);
  log(`Running ${name} (${mode}) in ${directory}`);
  const startedAt = new Date().toISOString();
  const opencode = await runOpencode(binary, args, directory);
  if (opencode.error) log(`opencode exited with ${opencode.code}: ${opencode.error.split('\n').at(-1)}`);
  if (!existsSync(database)) throw new Error(`OpenCode database not found at ${database}; pass --db.`);
  const wait = await waitForQuiet(database, directory, {
    quietSeconds: Number(flags['quiet-seconds'] ?? 60),
    timeoutMinutes: Number(flags['timeout-minutes'] ?? 20),
    log,
  });
  const sessions = collectRun(database, directory);
  const answer = sessions[0]?.finalText ?? '';
  return {
    benchmark: 1,
    scenario: name,
    mode,
    model: flags.model ?? null,
    prompt,
    directory,
    startedAt,
    opencrew: gitCommit(),
    opencode: opencodeVersion(binary),
    exitCode: opencode.code,
    timedOut: wait.timedOut,
    totals: { ...totals(sessions), keepAlives: countKeepAlives(path.join(path.dirname(database), 'opencrew', 'mailbox.db'), sessions.map(s => s.id)) },
    grade: grade(job.checks(facts), answer),
    facts,
    sessions,
    answer,
  };
}

export function formatResult(result, { timeline = false } = {}) {
  const lines = [];
  const t = result.totals;
  lines.push(`${result.scenario} / ${result.mode}  opencrew ${result.opencrew ?? '?'}  opencode ${result.opencode ?? '?'}${result.timedOut ? '  (timed out)' : ''}`);
  lines.push(table([
    ['session', 'model', 'cost', 'steps', 'wakes', 'cache write', 'rewritten', 'output', 'errors'],
    ...result.sessions.map(s => [s.title.slice(0, 34), s.model ?? '', money(s.cost), s.steps, s.wakes,
      thousands(s.cacheWrite), thousands(s.cacheRewrite), thousands(s.output), s.errors.length]),
  ]));
  lines.push(`Total ${money(t.cost)} in ${Math.round(t.wallSeconds)} s; ${t.sessions} sessions, ${t.steps} steps, ${t.wakes} wakes; ` +
    `prompted session ${money(t.leadCost)} (${pct(t.leadShare)}), ${t.leadSteps} steps; cache rewritten ${thousands(t.cacheRewrite)} tokens; ${t.toolErrors} tool errors.` +
    (t.keepAlives ? ` ${t.keepAlives} keep-alive requests (not in the cost; each a cache read of the context).` : ''));
  const g = result.grade;
  lines.push(`Answer ${g.passed}/${g.total}: causes ${g.causes.passed}/${g.causes.total}, red herrings ${g.herrings.passed}/${g.herrings.total}, details ${g.details.passed}/${g.details.total}` +
    (g.checks.some(c => !c.pass) ? `  (missed: ${g.checks.filter(c => !c.pass).map(c => c.id).join(', ')})` : ''));
  for (const s of result.sessions) for (const error of s.errors) lines.push(`  error in ${s.title.slice(0, 30)}: ${error.split('\n')[0]}`);
  if (timeline) {
    const t0 = Math.min(...result.sessions.map(s => s.first).filter(Boolean));
    const steps = result.sessions.flatMap(s => s.timeline.map(step => ({ ...step, who: s.title.slice(0, 24) })))
      .filter(step => step.start).sort((a, b) => a.start - b.start);
    lines.push('', 'Timeline (seconds from the first step):');
    for (const step of steps) {
      lines.push(`${((step.start - t0) / 1000).toFixed(1).padStart(7)}  ${step.who.padEnd(24)}  ${(step.tools.join(',') || 'text').slice(0, 60).padEnd(60)}  ` +
        `ctx ${thousands(step.context)}  out ${step.output}  ${money(step.cost)}  ${((step.end - step.start) / 1000).toFixed(1)} s`);
    }
  }
  return lines.join('\n');
}

export function formatComparison(results) {
  return table([
    ['run', 'opencrew', 'cost', 'time', 'steps', 'wakes', 'prompted', 'rewritten', 'errors', 'answer'],
    ...results.map(r => [`${r.scenario}/${r.mode}`, r.opencrew ?? '?', money(r.totals.cost), `${Math.round(r.totals.wallSeconds)} s`,
      r.totals.steps, r.totals.wakes, `${money(r.totals.leadCost)} ${pct(r.totals.leadShare)}`, thousands(r.totals.cacheRewrite),
      r.totals.toolErrors, `${r.grade.passed}/${r.grade.total}`]),
  ]);
}

// Reads a saved result and grades its answer again with the current checks,
// so an improved check applies to old results too.
export function loadResult(file) {
  const result = JSON.parse(readFileSync(file, 'utf8'));
  const job = SCENARIOS[result.scenario];
  if (job && result.facts && typeof result.answer === 'string') result.grade = grade(job.checks(result.facts), result.answer);
  return result;
}

function resultPath(flags, result) {
  const dir = path.resolve(flags.out ?? path.join(root, 'bench', 'results'));
  mkdirSync(dir, { recursive: true });
  const stamp = result.startedAt.replace(/[:.]/g, '-');
  return path.join(dir, `${result.scenario}-${result.mode}-${stamp}.json`);
}

async function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const [command, ...rest] = positional;
  if (command === 'list') {
    for (const job of Object.values(SCENARIOS)) console.log(`${job.name.padEnd(10)} ${job.description}`);
    console.log(`Modes: ${MODES.join(', ')}`);
    return;
  }
  if (command === 'build') {
    const [name, target] = rest;
    if (!name || !target) throw new Error('Usage: build <scenario> <new-folder>');
    if (existsSync(target)) throw new Error(`${target} already exists.`);
    console.log(JSON.stringify(findScenario(name).build(path.resolve(target)), null, 2));
    return;
  }
  if (command === 'report') {
    for (const file of rest) console.log(formatResult(loadResult(file), { timeline: Boolean(flags.timeline) }), '\n');
    return;
  }
  if (command === 'compare') {
    console.log(formatComparison(rest.map(loadResult)));
    return;
  }
  if (command === 'run') {
    const [name] = rest;
    if (!name) throw new Error('Usage: run <scenario> [--mode crew|crew-free|solo|native] [--runs N] [--model provider/model]');
    const results = [];
    for (let i = 0; i < Number(flags.runs ?? 1); i++) {
      const result = await runOnce(name, flags);
      const file = resultPath(flags, result);
      writeFileSync(file, JSON.stringify(result, null, 1) + '\n');
      console.log(formatResult(result, { timeline: Boolean(flags.timeline) }));
      console.log(`Saved ${file}\n`);
      results.push(result);
    }
    if (results.length > 1) console.log(formatComparison(results));
    return;
  }
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 14).map(line => line.replace(/^\/\/ ?/, '')).join('\n'));
  if (command) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}

// A manual test helper for the paired OpenCode 2.2.5 Windows desktop service.
// This module deliberately cannot load production configuration or call a
// source system. Only explicitly created synthetic manager/worker sessions.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { defaultDataDir } from '../src/messaging/legacy-names.js';

const home = process.env.USERPROFILE;
// These Windows locations are only used on the paired Windows host; elsewhere
// the pure helpers in this module stay importable for tests.
const base = path.join(process.env.LOCALAPPDATA ?? '', 'Temp', 'opencode');
const cli = path.join(process.env.APPDATA ?? '', 'ai.opencode.desktop', 'cli', '2.2.5-x64', 'opencode-cli.exe');
// Set OPENCREW_MANAGER_MODEL to providerID/modelID#variant for your OpenCode setup.
const [managerProvider, managerRest = ''] = (process.env.OPENCREW_MANAGER_MODEL ?? process.env.SESSION_CREW_MANAGER_MODEL ?? 'example-provider/example-model#low').split('/');
const [managerID, managerVariant] = managerRest.split('#');
const managerModel = { providerID: managerProvider, id: managerID, variant: managerVariant };

export function projectDesktopDiagnostic(route, data) {
  const endpoint = route.split('?')[0];
  const pathIs = noun => endpoint === `/api/${noun}` || endpoint.startsWith(`/api/${noun}/`);
  const model = item => item ? { id: item.id, providerID: item.providerID, variant: item.variant } : null;
  const agent = item => item ? { id: item.id, model: model(item.model) } : null;
  if (pathIs('model')) return Array.isArray(data) ? data.map(model) : model(data);
  if (pathIs('agent')) return Array.isArray(data) ? data.map(agent) : agent(data);
  return data;
}

export function desktop(method, route, input) {
  const args = ['api', method, route];
  if (input !== undefined) args.push('--data', JSON.stringify(input));
  const sensitive = /^\/api\/(model|agent)(?:[/?]|$)/.test(route);
  try {
    const raw = execFileSync(cli, args, { encoding: 'utf8', timeout: 20_000, maxBuffer: 8e6 }).trim();
    const result = raw ? JSON.parse(raw) : null;
    return projectDesktopDiagnostic(route, result?.data ?? result);
  } catch (error) {
    if (sensitive) throw new Error('OpenCode model/agent metadata read failed (raw output withheld).');
    throw error;
  }
}

export async function until(check, label, timeout = 45_000) {
  const deadline = performance.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(350);
  } while (performance.now() < deadline);
  throw new Error(`Timed out: ${label}`);
}

// A fixture's globally loaded Magic Context can run ctx_reduce within the
// same turn. Preserve it in the receipt, but don't confuse this single known
// context-only action with the tested tool. Unknown, failed or multiple
// commanded calls remain failures, including in an idempotency test.
export function qualifyFixtureToolCall(calls, tool, input) {
  const expected = [];
  const ambient = [];
  for (const call of calls) {
    if (call.name === tool) {
      assert.deepEqual(call.state?.input, input);
      assert(['completed', 'error'].includes(call.state?.status));
      expected.push(call);
    } else {
      assert(call.name === 'ctx_reduce' && call.state?.status === 'completed', `Unexpected fixture tool call: ${call.name}`);
      ambient.push({ name: call.name, callID: call.id, status: call.state.status });
    }
  }
  assert.equal(expected.length, 1, `Expected exactly one fixture tool call: ${tool}`);
  return { actual: expected[0], ambient };
}

// These are different host events. A slow tool/provider step or trailing model
// request must not share a single deadline with promotion of the queued prompt.
// Each budget is granted once, and only for observed progress on this prompt.
export async function waitForFixtureTurn({ readRows, text, tool, wait = until, onProgress = () => {} }) {
  function inspect() {
    const rows = readRows(); // OpenCode returns newest first.
    const index = rows.findIndex(r => r.type === 'user' && r.text === text);
    if (index < 0) return null;
    const after = rows.slice(0, index).reverse();
    const firstIdle = after.findIndex(r => r.type === 'idle');
    return {
      prompt: rows[index].id,
      idle: firstIdle >= 0,
      newer: firstIdle >= 0 ? after.slice(0, firstIdle) : after,
    };
  }
  const promoted = await wait(inspect, `${tool}: exact prompt promotion`, 90_000);
  onProgress('prompt_promoted', promoted.prompt);
  if (promoted.idle) return promoted;
  const correlated = () => {
    const current = inspect();
    return current?.prompt === promoted.prompt ? current : null;
  };
  const ran = await wait(() => {
    const current = correlated();
    if (!current || current.idle) return current;
    return current.newer.some(row => (row.content ?? []).some(call =>
      call.type === 'tool' && call.name === tool && ['completed', 'error'].includes(call.state?.status))) ? current : null;
  }, `${tool}: terminal tool call after promotion`, 150_000);
  if (ran.idle) return ran;
  onProgress('terminal_call_observed', promoted.prompt);
  return wait(() => {
    const current = correlated();
    return current?.idle ? current : null;
  }, `${tool}: first idle after the correlated call`, 90_000);
}

const dirKey = dir => path.resolve(dir).toLowerCase();
const locationQuery = dir => '?' + new URLSearchParams({ 'location[directory]': dir });

export function nativeFixture(gateArg, packageDir, { installed = false, reuseRoot } = {}) {
  const gate = path.resolve(gateArg);
  assert.equal(dirKey(path.dirname(gate)), dirKey(base));
  assert.match(path.basename(gate), /^sl-manager-[a-f0-9]{10}$/);
  const root = reuseRoot ? path.resolve(reuseRoot) : fs.mkdtempSync(path.join(gate, 'native-'));
  assert.equal(dirKey(path.dirname(root)), dirKey(gate));
  assert.match(path.basename(root), /^native-[\w-]+$/);
  const dirs = ['A', 'B'].map(name => path.join(root, name));
  for (const d of dirs) fs.mkdirSync(d, { recursive: true });
  const marker = randomUUID().slice(0, 8);
  const stageID = `opencrew-qual-${marker}`;
  const prefix = installed ? 'opencrew_' : 'ocrew_qual_';
  const dataDir = installed ? defaultDataDir(home) : path.join(root, 'fixture-mail');
  const configs = [];
  const ids = new Set();
  const receipts = { root, installed, marker, sessions: [], toolCalls: [] };
  const packagePath = path.join(root, 'plugin-' + marker);
  const sessionInfo = id => desktop('get', `/api/session/${id}`);
  const messages = id => desktop('get', `/api/session/${id}/message?limit=120`);
  const assertOwn = id => assert(ids.has(id), 'Refusing to use a non-fixture session');

  // The parent deadline can kill Node before finally. Save append-only
  // ownership/check snapshots as the fixture progresses; an interrupted
  // progress journal is evidence for cleanup, never a passing receipt.
  function checkpoint(phase) {
    if (!receipts.manifestSha256) return;
    fs.appendFileSync(path.join(root, `native-${marker}.progress.jsonl`), JSON.stringify({
      version: 1,
      phase,
      at: new Date().toISOString(),
      ...receipts,
      ownedConfigs: configs.map(({ file, directory }) => ({ file, directory })),
    }) + '\n', 'utf8');
  }

  async function setup() {
    const host = desktop('get', '/api/info');
    assert.equal(host.version, '2.2.5');
    receipts.pid = host.pid;
    receipts.hostVersion = host.version;
    const manifestBytes = fs.readFileSync(path.join(packageDir, 'opencrew-manifest.json'));
    const manifest = JSON.parse(manifestBytes.toString('utf8'));
    receipts.packageVersion = manifest.version;
    receipts.mailboxSchemaVersion = manifest.mailboxSchemaVersion;
    assert(!installed || manifest.mailboxSchemaVersion === 1, 'Experimental run builds are stage-only; do not qualify them against the installed mailbox.');
    receipts.manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex');
    if (!installed) assert(dirKey(path.dirname(packageDir)) === dirKey(gate), 'Native tests need a staged package directly under the gate directory');
    checkpoint('setup');
    for (const f of manifest.files) {
      assert(/^(?:[a-zA-Z][\w-]*\/)*[\w.-]+$/.test(f.path) && !f.path.split('/').includes('..'));
      const bytes = fs.readFileSync(path.join(packageDir, f.path));
      assert.equal(createHash('sha256').update(bytes).digest('hex'), f.sha256, f.path);
      if (installed) continue;
      const dest = path.join(packagePath, f.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      let output = bytes;
      if (/\.(?:c?js)$/.test(f.path)) {
        output = bytes.toString('utf8');
        if (f.path === 'dist/index.js') {
          assert.match(output, /^const DATA_DIR = .*;$/m);
          output = output.replace(/^const DATA_DIR = .*;$/m, `const DATA_DIR = ${JSON.stringify(dataDir)};`);
        }
        // Rename the quoted plugin and panel ids, not the data folder names.
        if (f.path !== 'dist/legacy-names.js') output = output.replace(/(?<![\w./-])opencrew(?=(?:\.crew-panel)?["'\s])/g, stageID);
        output = output.replaceAll('opencrew_', prefix).replaceAll('__opencrew', '__opencrewNativeFixture');
      }
      fs.writeFileSync(dest, output, { flag: 'wx' });
    }
    if (installed) return;
    const cfg = JSON.stringify({ plugin: [pathToFileURL(packagePath).href] });
    for (const directory of dirs) {
      const file = path.join(directory, 'opencode.jsonc');
      fs.writeFileSync(file, cfg, { flag: 'wx' });
      configs.push({ directory, file, cfg });
      checkpoint('fixture_config_created');
    }
    await until(() => dirs.every(dir => desktop('get', '/api/plugin' + locationQuery(dir)).some(p => p.id === stageID && p.state?.status === 'active')), 'loading isolated staged plugin');
  }

  async function track(id) {
    assert.match(id, /^ses_[\w-]+$/);
    const observed = sessionInfo(id);
    assert(dirs.some(d => dirKey(observed.location.directory) === dirKey(d)));
    if (!ids.has(id)) receipts.sessions.push(id);
    ids.add(id);
    checkpoint('fixture_session_tracked');
    return observed;
  }

  async function create(where, label, parentID) {
    assert([0, 1].includes(where));
    if (parentID) assertOwn(parentID);
    const s = desktop('post', '/api/session', {
      title: `Synthetic OpenCrew ${marker} ${label}`, agent: 'general', model: managerModel,
      location: { directory: dirs[where] }, ...(parentID ? { parentID } : {}),
    });
    return track(s.id);
  }

  async function idle(id) {
    assertOwn(id);
    return until(() => {
      const info = sessionInfo(id);
      return Number(info.time?.busy ?? 0) <= Number(info.time?.idle ?? 0) && info;
    }, 'synthetic session idle', 90_000);
  }

  function prompt(id, text) {
    assertOwn(id);
    return desktop('post', `/api/session/${id}/prompt`, { text, delivery: 'queue', resume: true });
  }

  async function invoke(id, name, input) {
    assertOwn(id);
    const tool = prefix + name;
    await idle(id);
    const token = 'DONE_' + randomUUID().slice(0, 8);
    const exact = Object.keys(input).length ? 'Do not fill omitted fields, even if you know their defaults.' : 'This is specifically a test of omitted defaults. The actual tool input must be the empty object {}, no fields at all.';
    const text = `Synthetic qualification. Call ${tool} exactly once with this JSON: ${JSON.stringify(input)}. ${exact} Then reply ${token}, even if the tool reports an error. Do not change any argument, retry, or call a different tool.`;
    prompt(id, text);
    const turn = await waitForFixtureTurn({
      readRows: () => messages(id), text, tool,
      onProgress(phase, messageID) {
        receipts.pendingCommand = { sessionID: id, messageID, name: tool, phase };
        checkpoint(phase);
      },
    });
    const calls = turn.newer.flatMap(r => r.content ?? []).filter(c => c.type === 'tool');
    const { actual: first, ambient } = qualifyFixtureToolCall(calls, tool, input);
    receipts.toolCalls.push({ sessionID: id, messageID: turn.prompt, callID: first.id, count: 1, name: tool, ambient });
    delete receipts.pendingCommand;
    checkpoint('command_correlated');
    return (first.state.content ?? []).map(p => p.text ?? '').join('\n') || first.state.error;
  }

  async function reloadStaged() {
    assert(!installed && configs.length === dirs.length, 'Only the isolated stage has owned location configs');
    const present = directory => desktop('get', '/api/plugin' + locationQuery(directory))
      .some(p => p.id === stageID && p.state?.status === 'active');
    // The real Desktop host stays running. Only our feature instance is
    // disposed and re-created; its fixture mailbox remains in place.
    for (const { file, cfg } of configs) assert.equal(fs.readFileSync(file, 'utf8'), cfg);
    try {
      for (const { file } of configs) fs.unlinkSync(file);
      await until(() => dirs.every(directory => !present(directory)), 'isolated run plugin unload', 40_000);
    } finally {
      for (const { file, cfg } of configs) if (!fs.existsSync(file)) fs.writeFileSync(file, cfg, { flag: 'wx' });
    }
    await until(() => dirs.every(present), 'isolated run plugin reload', 40_000);
    assert.equal(desktop('get', '/api/info').pid, receipts.pid, 'plugin reload must not restart Desktop host');
  }

  async function cleanup() {
    // Archiving only these known synthetic IDs keeps all native transcripts.
    const errors = [];
    // A hire can have committed before the fixture asserts its tool receipt.
    // On staged tests only, recover that worker from the isolated mailbox and
    // corroborate its exact ID, name and fixture directory before archiving.
    const file = path.join(dataDir, 'mailbox.db');
    if (!installed && ids.size && fs.existsSync(file)) {
      let db;
      try {
        db = new DatabaseSync(file, { readOnly: true });
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workers'").get()) {
          const hired = db.prepare('SELECT session_id,name FROM workers WHERE manager=?');
          for (const owner of [...ids]) for (const worker of hired.all(owner)) {
            if (ids.has(worker.session_id)) continue;
            const native = sessionInfo(worker.session_id);
            assert.equal(native.id, worker.session_id);
            assert.equal(native.title, `worker: ${worker.name}`);
            assert(dirs.some(directory => dirKey(native.location.directory) === dirKey(directory)));
            await track(worker.session_id);
          }
        }
      } catch (error) { errors.push(`fixture worker discovery: ${String(error)}`); }
      finally { db?.close(); }
    }
    for (const id of ids) {
      try {
        await idle(id);
        desktop('patch', `/api/session/${id}`, { archived: true });
        assert(sessionInfo(id).time?.archived);
      } catch (e) { errors.push(String(e)); }
    }
    for (const { file, cfg } of configs) {
      try { assert.equal(fs.readFileSync(file, 'utf8'), cfg); fs.unlinkSync(file); }
      catch (e) { errors.push(String(e)); }
    }
    for (const { directory } of configs) {
      try { await until(() => !desktop('get', '/api/plugin' + locationQuery(directory)).some(p => p.id === stageID && p.state?.status === 'active'), 'staged plugin unload', 30_000); }
      catch (e) { errors.push(String(e)); }
    }
    receipts.cleanupErrors = errors;
    fs.writeFileSync(path.join(root, `native-${marker}.json`), JSON.stringify(receipts, null, 2));
    checkpoint('cleanup_finished');
    assert.deepEqual(errors, [], 'Fixture cleanup was not fully verified');
  }

  return { setup, create, track, idle, prompt, invoke, reloadStaged, cleanup, checkpoint, receipts, dataDir, dirs, prefix, stageID, marker,
    session: id => { assertOwn(id); return sessionInfo(id); }, messages: id => { assertOwn(id); return messages(id); } };
}

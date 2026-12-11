// Deliberate qualification of the bundled Windows CLI, not an Electron launch.
// Pinned upstream isolation recipe: desktop/script/bench-startup.ts:97-138.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [gateArg, packageArg, expectedDigest, ...extra] = process.argv.slice(2);
const desktopWindow = extra.length === 1 && extra[0] === '--desktop-window';
assert(process.platform === 'win32' && (!extra.length || desktopWindow) && gateArg && packageArg && /^[a-f0-9]{64}$/.test(expectedDigest),
  'Usage: node scripts/verify-session-crew-isolated-service.mjs <gate> <package> <manifest SHA-256> [--desktop-window]');
const base = path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode');
const gate = path.resolve(gateArg), stage = path.resolve(packageArg);
assert.equal(path.dirname(gate), base);
assert.match(path.basename(gate), /^sl-manager-[a-f0-9]{10}$/);
assert.equal(path.dirname(stage), gate);
const sha = value => createHash('sha256').update(value).digest('hex');
const fileDigest = file => sha(fs.readFileSync(file));
const markerFile = path.join(stage, 'session-crew-manifest.json');
assert.equal(fileDigest(markerFile), expectedDigest);
const manifest = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
assert.equal(manifest.mailboxSchemaVersion, 2);
assert.equal(manifest.pluginID, 'opencode-session-link');
for (const entry of manifest.files) {
  assert(/^(?:[a-zA-Z][\w-]*\/)*[\w.-]+$/.test(entry.path) && !entry.path.split('/').includes('..'));
  const file = path.join(stage, entry.path);
  assert.equal(fs.statSync(file).size, entry.bytes);
  assert.equal(fileDigest(file), entry.sha256);
}
const guiDigest = manifest.files.find(e => e.path === 'gui-experimental.cjs')?.sha256;
assert(guiDigest, 'A GUI-bearing stage package is required');
const cli = path.join(process.env.LOCALAPPDATA, 'Programs', 'ai.opencode.desktop', 'resources', 'opencode-cli.exe');
const control = fileURLToPath(new URL('./session-crew-run-mode.mjs', import.meta.url));
const liveHome = process.env.USERPROFILE;
const liveConfig = path.join(liveHome, '.config', 'opencode', 'opencode.jsonc');
const liveRegistration = path.join(liveHome, '.local', 'state', 'opencode', 'service.json');
const liveBaseline = [liveConfig, liveRegistration].map(fileDigest); // hashes only, never print the contents
const root = fs.mkdtempSync(path.join(gate, 'isolated-service-proof-'));
const config = path.join(root, '.config', 'opencode'), local = path.join(root, 'AppData', 'Local');
const appData = path.join(root, 'AppData', 'Roaming'), temp = path.join(local, 'Temp');
const fixture = path.join(temp, 'opencode', 'fixture-mail'), location = path.join(root, 'synthetic-project');
const nativeDb = path.join(root, '.local', 'share', 'opencode', 'opencode.db');
const registration = path.join(root, '.local', 'state', 'opencode', 'service.json');
for (const dir of [config, appData, fixture, location, path.dirname(nativeDb), path.dirname(registration)])
  fs.mkdirSync(dir, { recursive: true });

async function reservePort() {
  const reservation = createServer();
  reservation.listen({ host: '127.0.0.1', port: 0, exclusive: true });
  await once(reservation, 'listening');
  const candidate = reservation.address().port;
  reservation.close();
  await once(reservation, 'close');
  return candidate;
}
const port = await reservePort();
const origin = `http://127.0.0.1:${port}`;
const locationQuery = `?${new URLSearchParams({ 'location[directory]': location })}`;
const serviceConfig = path.join(config, 'service.json');
const privateConfig = JSON.stringify({ hostname: '127.0.0.1', port });
fs.writeFileSync(path.join(config, 'opencode.jsonc'), JSON.stringify({ plugin: [pathToFileURL(stage).href] }), { flag: 'wx' });
fs.writeFileSync(serviceConfig, privateConfig, { flag: 'wx' });
const env = Object.fromEntries([
  'SystemRoot', 'WINDIR', 'PATH', 'PATHEXT', 'COMSPEC', 'PROCESSOR_ARCHITECTURE', 'SYSTEMDRIVE', 'OS',
  'NUMBER_OF_PROCESSORS', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData',
].filter(key => process.env[key]).map(key => [key, process.env[key]]));
Object.assign(env, {
  USERPROFILE: root, HOME: root, APPDATA: appData, LOCALAPPDATA: local, TEMP: temp, TMP: temp,
  XDG_DATA_HOME: path.join(root, '.local', 'share'), XDG_CONFIG_HOME: path.join(root, '.config'),
  XDG_CACHE_HOME: path.join(root, '.cache'), XDG_STATE_HOME: path.join(root, '.local', 'state'),
  OPENCODE_DB: nativeDb, OPENCODE_CONFIG_DIR: config, SESSION_LINK_DATA_DIR: fixture,
  OPENCODE_CONFIG_PROJECT_DISABLE: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
  OPENCODE_DISABLE_EMBEDDED_WEB_UI: 'true', OPENCODE_SIMULATE: '1',
  HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost',
});

let child, credential;
const launched = new Set();
const proof = { root, manifestSha256: expectedDigest, complete: false, desktopWindowRequested: desktopWindow, phases: [] };
const proofFile = path.join(root, 'isolated-service-proof.json');

async function stopChild() {
  const owned = child;
  child = undefined;
  credential = undefined;
  if (owned && owned.exitCode === null && owned.signalCode === null && owned.pid) {
    const exit = once(owned, 'close').then(() => true);
    owned.kill('SIGTERM');
    assert(await Promise.race([exit, delay(5000, false, { ref: false })]), 'Test-owned service did not stop.');
  }
  if (fs.existsSync(registration)) {
    const record = JSON.parse(fs.readFileSync(registration, 'utf8'));
    assert(launched.has(record.pid) && record.url === origin, 'Unexpected fixture registration; not removed.');
    fs.unlinkSync(registration);
  }
  // Remove the disposable service password from the config we created, not
  // any user config, transcript, or database. No originals were copied in.
  fs.writeFileSync(serviceConfig, privateConfig);
}

async function fixtureRequest(method, route, input, anonymous = false) {
  assert(child && credential && launched.has(child.pid));
  assert(route.startsWith('/api/'));
  const response = await fetch(origin + route, {
    method,
    headers: anonymous ? undefined : { authorization: credential, 'content-type': 'application/json' },
    body: input === undefined ? undefined : JSON.stringify(input),
    redirect: 'error', signal: AbortSignal.timeout(2000),
  });
  if (anonymous) return response.status;
  if (!response.ok) throw new Error(`Fixture API returned HTTP ${response.status}.`);
  const result = await response.json();
  return result.data ?? result;
}
const get = (route, anonymous = false) => fixtureRequest('GET', route, undefined, anonymous);

async function startChild() {
  assert(!child && !fs.existsSync(registration));
  child = spawn(cli, ['serve', '--service', '--hostname', '127.0.0.1', '--port', String(port)], {
    env, cwd: root, windowsHide: true, stdio: 'ignore',
  });
  let launchFailed = false;
  child.on('error', () => { launchFailed = true; });
  if (child.pid) launched.add(child.pid);
  const deadline = Date.now() + 35_000;
  while (Date.now() < deadline) {
    if (launchFailed || child.exitCode !== null) throw new Error('Isolated bundled service did not launch.');
    let observed;
    if (fs.existsSync(registration)) {
      try { observed = JSON.parse(fs.readFileSync(registration, 'utf8')); } catch { /* wait for publication */ }
    }
    if (observed) {
      assert(observed.pid === child.pid && observed.url === origin && typeof observed.password === 'string' && observed.password.length > 20,
        'Isolated endpoint failed PID, loopback origin, or temporary auth verification.');
      credential = 'Basic ' + Buffer.from(`opencode:${observed.password}`).toString('base64');
      let info;
      try { info = await get('/api/info'); } catch { /* known endpoint still starting */ }
      if (info) {
        assert.equal(info.pid, child.pid);
        assert.equal(info.version, '2.2.5');
        assert.equal(await get('/api/info', true), 401);
        return child.pid;
      }
    }
    await delay(200);
  }
  throw new Error('Timed out awaiting authenticated isolated service health.');
}

async function waitPlugin() {
  const deadline = Date.now() + 35_000;
  // The first read triggers location loading on each cold start. A successful
  // /api/info does not imply that this location's plugin is active yet.
  while (Date.now() < deadline) {
    const list = await get('/api/plugin' + locationQuery);
    if (list.some(p => p.id === manifest.pluginID && p.state?.status === 'active')) {
      const bundle = await get(`/api/plugin/gui?${new URLSearchParams({ id: manifest.pluginID, 'location[directory]': location })}`);
      assert.equal(sha(bundle.code), guiDigest, 'Actual served bundle must be byte-exact.');
      return;
    }
    await delay(250);
  }
  throw new Error('Timed out awaiting active isolated plugin with its exact published GUI.');
}

function mode(action) {
  return JSON.parse(execFileSync(process.execPath, [control, action, '--stage-mailbox', fixture], {
    encoding: 'utf8', timeout: 10_000, windowsHide: true,
  }));
}

try {
  const firstPID = await startChild();
  await waitPlugin();
  assert(fs.existsSync(nativeDb), 'OpenCode native SQLite store must be inside the test profile.');
  const initial = mode('status');
  assert.equal(initial.mode, 'paused');
  assert.equal(mode('resume').mode, 'active');
  const desktop = desktopWindow ? await import('./session-crew-isolated-window.mjs') : null;
  const seeded = desktop && await desktop.prepareRunWindowFixture({
    request: fixtureRequest, stage, fixture, location, root, mode,
  });
  const paused = mode('pause');
  assert.equal(paused.mode, 'paused');
  assert.notEqual(paused.epoch, initial.epoch);
  proof.phases.push({ firstPID, isolatedPort: port, packageBytesIntact: true, defaultPaused: true });
  const inspectWindow = async cycle => {
    const debugPort = await reservePort();
    assert.notEqual(debugPort, port);
    const result = await desktop.inspectIsolatedRunWindow({
      root, executable: path.join(path.dirname(path.dirname(cli)), 'OpenCode.exe'),
      env, debugPort, seeded, cycle,
    });
    assert.equal((await get('/api/info')).pid, child.pid, 'Desktop must use the same private, test-owned service.');
    return result;
  };
  if (desktop) proof.phases.push(await inspectWindow('before-restart'));
  await stopChild();

  const secondPID = await startChild();
  assert.notEqual(secondPID, firstPID);
  await waitPlugin();
  assert.deepEqual(mode('status'), paused, 'The saved pause, not a fresh default, must survive restarting the service.');
  proof.phases.push({ secondPID, persistedPause: true, servedGuiByteExact: true });
  if (desktop) {
    const result = await inspectWindow('after-restart');
    assert.notEqual(result.desktopPID, proof.phases[1].desktopPID);
    assert.deepEqual(mode('status'), paused);
    proof.phases.push(result);
  }
  proof.complete = true;
} finally {
  await stopChild();
  assert.deepEqual([liveConfig, liveRegistration].map(fileDigest), liveBaseline, 'Live config and service registration changed.');
  proof.liveConfigAndRegistrationUnchanged = true;
  proof.cleanupVerified = true;
  fs.writeFileSync(proofFile, JSON.stringify(proof, null, 2), { flag: 'wx' });
  console.log(JSON.stringify(proof));
}

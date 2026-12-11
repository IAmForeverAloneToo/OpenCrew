// Qualification harness for a private bundled Windows service. This is not
// an installer, and can neither discover nor connect to the user's service.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { ACTIVATION_HOST_VERSION } from './session-crew-activation-proof.mjs';

const key = value => path.resolve(value).toLowerCase();
const sha = body => createHash('sha256').update(body).digest('hex');
const ID = 'opencode-session-link';
const HOME_PROBE_ID = 'session-crew-activation-home-check';
const queryDirectory = 'location[directory]';

function directory(dir) {
  const st = fs.lstatSync(dir);
  assert(st.isDirectory() && !st.isSymbolicLink() && key(fs.realpathSync(dir)) === key(dir), 'Unsafe fixture directory.');
}

function existsPlainFile(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return false;
  assert(st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && key(fs.realpathSync(file)) === key(file), 'Unsafe fixture file.');
  return true;
}

function portOwners(port) {
  const netstat = path.join(process.env.SystemRoot, 'System32', 'netstat.exe');
  const raw = execFileSync(netstat, ['-ano', '-p', 'TCP'], { encoding: 'utf8', timeout: 7000, windowsHide: true, maxBuffer: 8e6 });
  return raw.split(/\r?\n/).map(line => line.trim().split(/\s+/)).filter(parts =>
    /^TCP$/i.test(parts[0]) && parts[1] === `127.0.0.1:${port}` && /^LISTEN/i.test(parts[3])).map(parts => Number(parts[4]));
}

async function allocatePort() {
  const server = createServer().listen({ host: '127.0.0.1', port: 0, exclusive: true });
  await once(server, 'listening');
  const port = server.address().port;
  const closed = once(server, 'close');
  server.close();
  await closed;
  return port;
}

export function createActivationNativeHarness(root) {
  assert.equal(process.platform, 'win32');
  assert(path.isAbsolute(root));
  root = path.resolve(root);
  const base = path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode');
  assert.equal(key(path.dirname(root)), key(base));
  assert.match(path.basename(root), /^sc-activation-qualification-[a-zA-Z0-9]+$/);
  directory(root);
  const home = path.join(root, 'home');
  const config = path.join(home, '.config', 'opencode');
  const data = path.join(home, '.local', 'share', 'opencode');
  const state = path.join(home, '.local', 'state', 'opencode');
  const profile = path.join(home, 'AppData');
  const local = path.join(profile, 'Local'), roaming = path.join(profile, 'Roaming'), temp = path.join(local, 'Temp');
  const location = path.join(root, 'project');
  const otherStageLocation = path.join(root, 'supervision-other-location');
  const plugin = path.join(config, 'plugins', ID), release = path.join(root, 'activation-package');
  const stagePackage = path.join(root, 'supervision-stage-package');
  const stageDirectory = path.join(temp, 'opencode', 'crew-supervisor-fixture');
  const playbookPackage = path.join(root, 'playbook-stage-package');
  const playbookDirectory = path.join(temp, 'opencode', 'crew-playbook-fixture');
  const homeProbe = path.join(root, 'home-probe');
  const mailbox = path.join(data, 'session-link', 'mailbox.db');
  const database = path.join(data, 'opencode.db');
  const lease = path.join(state, 'service.json'), serviceConfig = path.join(config, 'service.json');
  const appConfig = path.join(config, 'opencode.jsonc');
  for (const dir of [home, path.dirname(config), config, path.dirname(plugin), path.join(home, '.local'), path.dirname(data), data,
    path.dirname(state), state, profile, local, roaming, temp, location, homeProbe]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(homeProbe, 'index.js'), `import { homedir } from 'node:os';
import { resolve } from 'node:path';
export default { id: ${JSON.stringify(HOME_PROBE_ID)}, async setup() {
  if (resolve(homedir()).toLowerCase() !== ${JSON.stringify(key(home))}) throw new Error('Isolated native home did not match.');
}};
`, { flag: 'wx' });

  const childEnv = Object.fromEntries(['SystemRoot', 'WINDIR', 'PATH', 'PATHEXT', 'COMSPEC', 'PROCESSOR_ARCHITECTURE', 'SYSTEMDRIVE', 'OS',
    'NUMBER_OF_PROCESSORS', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData'].filter(k => process.env[k]).map(k => [k, process.env[k]]));
  Object.assign(childEnv, {
    HOME: home, USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: local, TEMP: temp, TMP: temp,
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'), XDG_CACHE_HOME: path.join(home, '.cache'), OPENCODE_DB: database,
    OPENCODE_CONFIG_DIR: config, OPENCODE_CONFIG_PROJECT_DISABLE: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_EMBEDDED_WEB_UI: 'true', OPENCODE_SIMULATE: '1',
    HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost',
    // Deliberately absent: SESSION_LINK_DATA_DIR. Exercise the real default.
  });
  const executable = path.join(process.env.LOCALAPPDATA, 'Programs', 'ai.opencode.desktop', 'resources', 'opencode-cli.exe');
  assert(existsPlainFile(executable), 'The bundled Windows service was not found.');
  const hostSha256 = sha(fs.readFileSync(executable));
  function verifyBundledBinary() {
    assert(existsPlainFile(executable) && sha(fs.readFileSync(executable)) === hostSha256,
      'The bundled executable changed during qualification.');
  }
  let child, token, port, origin, declaration, stageDeclaration, playbookPort, stageProcess = false, ready = false, homeVerified = false;
  const sessions = new Set();

  async function requestBound(method, route, input, anonymous = false) {
    assert(child?.exitCode === null && child.signalCode === null);
    assert(route.startsWith('/api/'));
    const url = new URL(route, origin);
    assert.equal(url.origin, origin);
    const owners = portOwners(port);
    assert(owners.length && owners.every(pid => pid === child.pid), 'Private listener identity could not be verified.');
    const response = await fetch(url, { method, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: anonymous ? undefined : { authorization: token, 'content-type': 'application/json' },
      body: input === undefined ? undefined : JSON.stringify(input) });
    if (anonymous) return response.status;
    if (!response.ok) throw new Error(`Private OpenCode API returned HTTP ${response.status}.`);
    if (response.status === 204) return null;
    const result = await response.json();
    return result.data ?? result;
  }

  async function start(target) {
    assert(!child && ['home-probe', 'legacy', 'installed', 'unpermitted-package', 'supervision', 'playbooks', 'fresh-installed'].includes(target) && !existsPlainFile(lease));
    if (target !== 'home-probe') assert(homeVerified, 'Verify the native isolated home before loading any Session Crew package.');
    verifyBundledBinary();
    const selected = target === 'home-probe' ? homeProbe : target === 'unpermitted-package' ? release : target === 'supervision' ? stagePackage : target === 'playbooks' ? playbookPackage : plugin;
    for (const dir of [home, config, data, state, local, roaming, temp, location, selected]) directory(dir);
    for (const file of [database, database + '-wal', database + '-shm', appConfig, serviceConfig]) existsPlainFile(file);
    port = await allocatePort();
    origin = `http://127.0.0.1:${port}`;
    declaration = JSON.stringify({ hostname: '127.0.0.1', port });
    stageProcess = target === 'supervision';
    playbookPort = undefined;
    if (stageProcess) {
      fs.mkdirSync(stageDirectory, { recursive: true });
      directory(stageDirectory);
      fs.mkdirSync(otherStageLocation, { recursive: true });
      directory(otherStageLocation);
    }
    let fixtureConfig = {};
    const useInstalledConfig = target === 'fresh-installed';
    if (target === 'playbooks') {
      fs.mkdirSync(playbookDirectory, { recursive: true });
      directory(playbookDirectory);
    }
    if (target === 'playbooks' || useInstalledConfig) {
      playbookPort = await allocatePort();
      assert.notEqual(playbookPort, port);
      const instances = path.join(state, 'opencode-drive', 'instances');
      fs.mkdirSync(instances, { recursive: true });
      const endpoint = `ws://127.0.0.1:${playbookPort}`;
      fs.writeFileSync(path.join(instances, 'playbooks.json'), JSON.stringify({ endpoints: { ui: endpoint, backend: endpoint } }));
      fixtureConfig = {
        providers: { 'crew-synthetic': { package: '@opencode/ai/providers/openai/chat',
          settings: { apiKey: 'synthetic-not-a-credential' }, models: { 'crew-fixture-model': {} } } },
      };
    }
    if (useInstalledConfig) {
      const freshConfig = path.join(config, 'opencode.json');
      assert(existsPlainFile(freshConfig) && !existsPlainFile(appConfig), 'The fresh installer must publish its own one-file registration.');
      const installed = JSON.parse(fs.readFileSync(freshConfig, 'utf8'));
      assert(Array.isArray(installed.plugin) && installed.plugin.length === 1 && installed.plugin[0] === pathToFileURL(plugin).href,
        'The private registration does not point at the freshly installed plugin.');
      stageDeclaration = undefined;
    } else {
      stageDeclaration = JSON.stringify({ plugin: [pathToFileURL(selected).href], ...fixtureConfig });
      fs.writeFileSync(appConfig, stageDeclaration);
    }
    fs.writeFileSync(serviceConfig, declaration);
    // v1 has no activation fence. Its mailbox is always explicitly scoped;
    // the v2 test exercises a real default mailbox only after the home check.
    const env = stageProcess ? { ...childEnv, SESSION_LINK_DATA_DIR: stageDirectory } : target === 'playbooks'
      ? { ...childEnv, SESSION_LINK_DATA_DIR: playbookDirectory, OPENCODE_DRIVE: 'playbooks',
        DRIVE_REGISTRY_DIR: path.join(state, 'opencode-drive', 'instances') }
      : useInstalledConfig ? { ...childEnv, OPENCODE_DRIVE: 'playbooks',
        DRIVE_REGISTRY_DIR: path.join(state, 'opencode-drive', 'instances'), OPENCODE_CONFIG_CONTENT: JSON.stringify(fixtureConfig) }
      : target === 'legacy' ? { ...childEnv, SESSION_LINK_DATA_DIR: path.dirname(mailbox) } : childEnv;
    const output = target === 'playbooks' || useInstalledConfig ? fs.openSync(path.join(root, 'playbook-service.log'), 'a') : undefined;
    try {
      child = spawn(executable, ['serve', '--service', '--hostname', '127.0.0.1', '--port', String(port)],
        { cwd: root, env, windowsHide: true, stdio: output === undefined ? 'ignore' : ['ignore', output, output] });
    } finally { if (output !== undefined) fs.closeSync(output); }
    let failed = false;
    child.on('error', () => { failed = true; });
    const deadline = Date.now() + 45_000;
    try {
      while (Date.now() < deadline) {
        if (failed || child.exitCode !== null) throw new Error('Private bundled service failed to start.');
        const owners = portOwners(port);
        assert(owners.every(pid => pid === child.pid), 'The private port has a different owner.');
        if (owners.length && existsPlainFile(lease)) {
          let record;
          try { record = JSON.parse(fs.readFileSync(lease, 'utf8')); } catch { /* allow publication */ }
          if (record) {
            assert(record.pid === child.pid && record.url === origin && typeof record.password === 'string' && record.password.length > 20,
              'Private registration did not match the owned service.');
            token = 'Basic ' + Buffer.from(`opencode:${record.password}`).toString('base64');
            let anonymous, info;
            try {
              anonymous = await requestBound('GET', '/api/info', undefined, true);
              if (anonymous === 401) info = await requestBound('GET', '/api/info');
            } catch { /* allow startup */ }
          if (info) {
              assert.equal(info.pid, child.pid);
              assert.equal(info.version, ACTIVATION_HOST_VERSION);
              ready = true;
              return child.pid;
            }
          }
        }
        await delay(250);
      }
      throw new Error('Private bundled service did not pass the authenticated health check.');
    } catch (error) { await stop(); throw error; }
  }

  async function stop() {
    ready = false;
    token = undefined;
    if (!child) return null;
    const owned = child;
    if (owned.pid && owned.exitCode === null && owned.signalCode === null) {
      const exit = once(owned, 'close').then(() => true);
      owned.kill('SIGTERM');
      assert(await Promise.race([exit, delay(6000, false, { ref: false })]), 'The owned private service did not stop.');
    }
    child = undefined;
    if (existsPlainFile(lease)) {
      let record;
      try { record = JSON.parse(fs.readFileSync(lease, 'utf8')); } catch { throw new Error('Malformed private registration retained.'); }
      assert(record.pid === owned.pid && record.url === origin, 'An unknown private registration was not removed.');
      fs.unlinkSync(lease);
    }
    assert(existsPlainFile(serviceConfig));
    fs.writeFileSync(serviceConfig, declaration);
    return owned.pid;
  }

  function assertOffline() {
    assert(!child && !existsPlainFile(lease), 'The private OpenCode service is still running or not reconciled.');
  }

  function retireHomeProbeConfig() {
    assertOffline();
    assert(homeVerified && stageDeclaration === JSON.stringify({ plugin: [pathToFileURL(homeProbe).href] }));
    for (const [file, bytes] of [[appConfig, stageDeclaration], [serviceConfig, declaration]]) {
      assert(existsPlainFile(file) && fs.readFileSync(file, 'utf8') === bytes, 'Not the exact owned home-probe file.');
    }
    fs.unlinkSync(appConfig);
    fs.unlinkSync(serviceConfig);
  }

  async function qualifyHome() {
    assert(!fs.existsSync(plugin) && !existsPlainFile(mailbox), 'The native home probe must run before staging Session Crew in the default discovery directory.');
    const pid = await start('home-probe');
    try {
      const end = Date.now() + 35_000;
      const query = new URLSearchParams({ [queryDirectory]: location });
      while (Date.now() < end) {
        const list = await requestBound('GET', `/api/plugin?${query}`);
        assert(!list.some(entry => entry.id === ID) && !existsPlainFile(mailbox),
          'Session Crew was discovered during the probe-only native launch.');
        const state = list.find(entry => entry.id === HOME_PROBE_ID)?.state?.status;
        if (state === 'active') { homeVerified = true; return pid; }
        if (state === 'failed') throw new Error('Native home isolation probe failed; no Session Crew package was loaded.');
        await delay(250);
      }
      throw new Error('Native home isolation probe did not load; no Session Crew package was loaded.');
    } finally { await stop(); assertOffline(); }
  }

  async function pluginState(expected, guiDigest) {
    assert(ready && ['active', 'failed'].includes(expected));
    const deadline = Date.now() + 35_000;
    const query = new URLSearchParams({ [queryDirectory]: location });
    while (Date.now() < deadline) {
      const list = await requestBound('GET', `/api/plugin?${query}`);
      const current = list.find(entry => entry.id === ID);
      if (current?.state?.status === expected) {
        if (expected === 'active') {
          if (guiDigest !== undefined) {
            query.set('id', ID);
            const bundle = await requestBound('GET', `/api/plugin/gui?${query}`);
            assert.equal(sha(bundle.code), guiDigest, 'The served GUI bundle differs from the qualified package.');
          }
          assert(existsPlainFile(database));
        }
        return;
      }
      if (current?.state?.status === 'failed') throw new Error('The required isolated plugin failed to load.');
      await delay(250);
    }
    throw new Error(`The isolated plugin did not reach the expected state: ${expected}.`);
  }

  async function setStageLoaded(enable) {
    assert(ready && stageProcess && typeof enable === 'boolean' && fs.readFileSync(appConfig, 'utf8') === stageDeclaration);
    stageDeclaration = JSON.stringify({ plugin: [pathToFileURL(enable ? stagePackage : homeProbe).href] });
    fs.writeFileSync(appConfig, stageDeclaration);
    const query = new URLSearchParams({ [queryDirectory]: location });
    const deadline = Date.now() + 35_000;
    while (Date.now() < deadline) {
      const plugins = await requestBound('GET', `/api/plugin?${query}`);
      const current = plugins.find(e => e.id === ID);
      if (enable && current?.state?.status === 'active') return;
      if (!enable && !current && plugins.some(item => item.id === HOME_PROBE_ID && item.state?.status === 'active')) return;
      if (enable && current?.state?.status === 'failed') throw new Error('Private supervision plugin failed to reload');
      await delay(250);
    }
    throw new Error('Private supervision plugin load state did not settle.');
  }

  async function createSession(title) {
    assert(ready && typeof title === 'string' && title.startsWith('Activation fixture '));
    const value = await requestBound('POST', '/api/session', { title, location: { directory: location },
      ...(playbookPort ? { model: { providerID: 'crew-synthetic', id: 'crew-fixture-model' } } : {}) });
    assert(/^ses_[a-zA-Z0-9_-]+$/.test(value.id) && value.title === title && key(value.location.directory) === key(location));
    sessions.add(value.id);
    return value;
  }
  const sessionInfo = id => {
    assert(ready && sessions.has(id));
    return requestBound('GET', `/api/session/${id}`);
  };
  function playbookPrompt(id, text) {
    assert(ready && playbookPort && sessions.has(id) && typeof text === 'string');
    return requestBound('POST', `/api/session/${id}/prompt`, { text, delivery: 'queue', resume: true });
  }
  function playbookMessages(id) {
    assert(ready && playbookPort && sessions.has(id));
    return requestBound('GET', `/api/session/${id}/message?limit=120`);
  }
  function playbookPromote(id, inboxID) {
    assert(ready && playbookPort && sessions.has(id) && /^msg_session_link_[a-f0-9]{64}$/.test(inboxID));
    return requestBound('PATCH', `/api/session/${id}/inbox/${inboxID}`, { delivery: 'steer' });
  }
  function playbookEndpoint() {
    assert(ready && playbookPort);
    const owners = portOwners(playbookPort);
    assert(owners.length === 1 && owners[0] === child.pid, 'Private controller listener identity did not match.');
    return `ws://127.0.0.1:${playbookPort}`;
  }
  const deliver = ({ sessionID, id, text, description, metadata }) => {
    assert(ready && sessions.has(sessionID) && /^msg_session_link_[a-f0-9]{64}$/.test(id));
    return requestBound('POST', `/api/session/${sessionID}/synthetic`, { id, text, description, metadata, delivery: 'queue', resume: false });
  };
  const panel = async (method, manager) => {
    assert(ready && ['crewState', 'crewWorkPage', 'crewRunPage'].includes(method) && sessions.has(manager));
    const query = new URLSearchParams({ [queryDirectory]: location });
    const result = await requestBound('POST', `/api/rpc/opencode-session-link.crew-panel/${method}?${query}`, { input: { manager } });
    return result.output ?? result;
  };
  const crossLocationRunPanel = async manager => {
    assert(ready && stageProcess && sessions.has(manager));
    const query = new URLSearchParams({ [queryDirectory]: otherStageLocation });
    const result = await requestBound('POST', `/api/rpc/opencode-session-link.crew-panel/crewRunPage?${query}`, { input: { manager } });
    return result.output ?? result;
  };
  const guiBundle = async () => {
    assert(ready && stageProcess);
    const query = new URLSearchParams({ [queryDirectory]: location, id: ID });
    const response = await requestBound('GET', `/api/plugin/gui?${query}`);
    return response.code;
  };
  const stageWindowScope = async () => {
    assert(ready && stageProcess && child && homeVerified);
    const info = await requestBound('GET', '/api/info');
    assert.equal(info.pid, child.pid);
    assert.equal(info.version, ACTIVATION_HOST_VERSION);
    const debugPort = await allocatePort();
    assert.notEqual(debugPort, port);
    const desktop = path.join(path.dirname(path.dirname(executable)), 'OpenCode.exe');
    assert(existsPlainFile(desktop));
    return { root: home, executable: desktop, env: { ...childEnv, SESSION_LINK_DATA_DIR: stageDirectory }, debugPort, servicePID: child.pid };
  };
  return Object.freeze({ home, plugin, release, mailbox, database, location, stagePackage, stageDirectory, playbookPackage, playbookDirectory, hostSha256, verifyBundledBinary,
    qualifyHome, start, stop, assertOffline, retireHomeProbeConfig, pluginState, setStageLoaded, createSession, sessionInfo, deliver, panel, crossLocationRunPanel, guiBundle, stageWindowScope,
    playbookPrompt, playbookMessages, playbookEndpoint, playbookPromote });
}

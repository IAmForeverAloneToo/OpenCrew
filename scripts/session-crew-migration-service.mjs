// Deepwork Phase 2 cutover rehearsal: the private Windows service lane.
//
// Exported surface: async createMigrationTestService(root) ->
//   { location,
//     start({packageDirectory, mailboxDirectory, expectedDigest}),
//     stop(), request(method, route, input), verifyPlugin(expectedGuiDigest) }.
//
// Importing this module has no effect. createMigrationTestService() only
// validates an existing, plain `crew-migration-fixture-*` direct child of the
// approved Temp/opencode base; no directory is created, no file is written and
// no process exists until start() is called with one of the exact staged
// package children (package-v1, package-v2, package-recovery) and its pinned
// manifest digest. The 0.3.1 release bytes may only open the legacy mailbox
// and the 0.4 release bytes (including the identical recovery copy) may only
// open the candidate mailbox, so this module can never reinstall old code on
// a migrated mailbox or point new code at the legacy one.
//
// The spawned child is the bundled OpenCode CLI in managed --service mode on
// a private reserved loopback port, with a scrubbed, fixture-scoped
// environment (fake HOME/USERPROFILE/AppData/XDG, explicit DB and config, a
// sink proxy for anything off-loopback, no model credentials) and the scoped
// synthetic project as its working directory. Real listener ownership is
// verified through netstat before the fixture registration is trusted, and
// unauthenticated access must be rejected before any private endpoint is
// used. The live config and registration files are hashed only, as an
// unchanged-baseline tripwire. They are not parsed and their contents never
// enter output. No shared or
// already-running service is contacted; only this module's own spawned child
// is ever stopped, and only synthetic /api/ route replies from it are
// caller-visible.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createMigrationFixture } from './session-crew-migration-fixture.mjs';

const PINNED_PACKAGES = {
  'package-v1': {
    digest: '78d1fe6b47981ed07659cc748fab229dd86cbc9f5ec3b162b63444ff4e31bc66',
    mailboxSchemaVersion: 1,
    mailbox: 'legacy-mail',
  },
  'package-v2': {
    digest: '987d5b25a143b50d7b76ca0edb7ca04282f9e06594b84e6b1d29a0b0759680e7',
    mailboxSchemaVersion: 2,
    mailbox: 'candidate-mail',
  },
  // Same-schema recovery reuses a separately verified byte-identical copy of
  // the 0.4 release, so it stays pinned to the same manifest digest and may
  // only reopen the current schema-2 candidate mailbox.
  'package-recovery': {
    digest: '987d5b25a143b50d7b76ca0edb7ca04282f9e06594b84e6b1d29a0b0759680e7',
    mailboxSchemaVersion: 2,
    mailbox: 'candidate-mail',
  },
};
const MAILBOXES = new Set(['legacy-mail', 'candidate-mail']);
const PLUGIN_ID = 'opencode-session-link';
const MARKER = 'session-crew-manifest.json';
const GUI_ENTRY = 'gui-experimental.cjs';
const HOST_VERSION = '2.2.5';
// Exactly the pinned upstream isolation recipe from
// scripts/verify-session-crew-isolated-service.mjs; no other original
// environment variable is inherited by the spawned child.
const INHERITED_ENV_KEYS = [
  'SystemRoot', 'WINDIR', 'PATH', 'PATHEXT', 'COMSPEC', 'PROCESSOR_ARCHITECTURE', 'SYSTEMDRIVE', 'OS',
  'NUMBER_OF_PROCESSORS', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData',
];

const sha = value => createHash('sha256').update(value).digest('hex');
const fileDigest = file => sha(fs.readFileSync(file));
const key = value => path.resolve(value).toLowerCase();

function assertPlainDirectory(directory, label) {
  const stat = fs.lstatSync(directory); // A missing target is rejected here.
  assert(stat.isDirectory() && !stat.isSymbolicLink(), `The ${label} must be an existing plain directory.`);
  assert.equal(key(fs.realpathSync(directory)), key(directory), `The ${label} must not be reached through a link.`);
}

// Every component between top and target must be a plain directory, so a
// junction or symlink anywhere on the path is rejected, not just the leaf.
function assertPlainChain(top, target, label) {
  const absolute = path.resolve(target), chainRoot = path.resolve(top);
  const relative = path.relative(chainRoot, absolute);
  assert(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative),
    `The ${label} must stay inside the ${path.basename(chainRoot)} directory.`);
  assertPlainDirectory(chainRoot, `chain root for the ${label}`);
  let current = chainRoot;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    assertPlainDirectory(current, label);
  }
}

function materializePlainChain(root, target) {
  assertPlainDirectory(root, 'fixture root');
  const relative = path.relative(root, target);
  assert(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  let next = root;
  for (const part of relative.split(path.sep)) {
    next = path.join(next, part);
    if (!fs.lstatSync(next, { throwIfNoEntry: false })) fs.mkdirSync(next);
    assertPlainDirectory(next, 'synthetic profile directory');
  }
}

function optionalSingleLink(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && key(fs.realpathSync(file)) === key(file),
    'Unsafe synthetic profile file; refusing to open or replace it.');
  return true;
}

function verifyDatabaseFiles(file) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) optionalSingleLink(file + suffix);
}

// The whole package must match its pinned manifest: the marker digest, every
// listed entry byte-for-byte with no path escape, and no unlisted file or
// stowaway directory anywhere under the package root.
function verifyPinnedPackage(stage, expectedDigest, pinned) {
  const markerFile = path.join(stage, MARKER);
  const markerStat = fs.lstatSync(markerFile);
  assert(markerStat.isFile() && !markerStat.isSymbolicLink() && markerStat.nlink === 1,
    'The package marker must be a plain single-link file.');
  assert.equal(key(fs.realpathSync(markerFile)), key(markerFile), 'The package marker must not be reached through a link.');
  assert.equal(expectedDigest, pinned.digest, 'Only the pinned 0.3.1 and 0.4.0-dev release bytes are accepted.');
  assert.equal(fileDigest(markerFile), expectedDigest, 'The staged package marker digest does not match the pinned digest.');
  const manifest = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  assert(manifest && typeof manifest === 'object' && Array.isArray(manifest.files) && manifest.files.length,
    'The package manifest is malformed.');
  assert.equal(manifest.pluginID, PLUGIN_ID);
  assert.equal(manifest.mailboxSchemaVersion, pinned.mailboxSchemaVersion);
  const listed = new Set();
  for (const entry of manifest.files) {
    assert(entry && typeof entry.path === 'string' && typeof entry.bytes === 'number' &&
      typeof entry.sha256 === 'string' && /^[a-f0-9]{64}$/.test(entry.sha256), 'A manifest entry is malformed.');
    assert(/^(?:[a-zA-Z][\w-]*\/)*[\w.-]+$/.test(entry.path) && !entry.path.split('/').includes('..'),
      `A manifest entry escapes the package: ${entry.path}`);
    assert(!listed.has(entry.path), `Duplicate manifest entry: ${entry.path}`);
    listed.add(entry.path);
    const file = path.join(stage, entry.path);
    const stat = fs.lstatSync(file);
    assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1, `A package entry is not a plain file: ${entry.path}`);
    assert.equal(key(fs.realpathSync(file)), key(file), `A package entry is reached through a link: ${entry.path}`);
    assert.equal(stat.size, entry.bytes);
    assert.equal(fileDigest(file), entry.sha256, `Package entry bytes do not match the manifest: ${entry.path}`);
  }
  const guiDigest = manifest.files.find(entry => entry.path === GUI_ENTRY)?.sha256;
  assert(guiDigest, 'A GUI-bearing package is required.');
  const files = [], directories = [];
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    for (const entry of fs.readdirSync(path.join(stage, rel), { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const stat = fs.lstatSync(path.join(stage, childRel));
      assert(!stat.isSymbolicLink(), `A package object is a link: ${childRel}`);
      if (stat.isDirectory()) {
        assert.equal(key(fs.realpathSync(path.join(stage, childRel))), key(path.join(stage, childRel)),
          `A package directory is reached through a link: ${childRel}`);
        directories.push(childRel);
        stack.push(childRel);
      } else {
        assert(stat.isFile() && stat.nlink === 1, `Unexpected package object: ${childRel}`);
        files.push(childRel);
      }
    }
  }
  const allowed = new Set([...listed, MARKER]);
  for (const file of files) assert(allowed.has(file), `Unlisted package file: ${file}`);
  for (const directory of directories) assert(files.some(file => file.startsWith(`${directory}/`)),
    `Unlisted package directory: ${directory}`);
  return { manifest, guiDigest };
}

// Actual listener ownership on Windows: the exact assigned 127.0.0.1 port
// must be held in LISTENING state by the process this module spawned.
function listenerOwners(port) {
  const text = execFileSync(path.join(process.env.SystemRoot, 'System32', 'netstat.exe'), ['-ano', '-p', 'TCP'], {
    encoding: 'utf8', timeout: 15_000, maxBuffer: 16e6, windowsHide: true,
  });
  const owners = [];
  for (const line of String(text).split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length >= 5 && /^TCP$/i.test(cols[0]) && cols[1] === `127.0.0.1:${port}` && /^LISTEN/i.test(cols[3]))
      owners.push(Number(cols[4]));
  }
  return owners;
}

export async function createMigrationTestService(rootArgument) {
  assert(process.platform === 'win32', 'The migration test service is the pinned Windows service lane.');
  assert(typeof rootArgument === 'string' && rootArgument.trim() && path.isAbsolute(rootArgument),
    'Provide the absolute path of the synthetic migration fixture root.');
  const approvedBase = path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode');
  const root = path.resolve(rootArgument);
  assert(key(path.dirname(root)) === key(approvedBase),
    'The fixture root must be a direct child of the approved Temp/opencode base.');
  assert.match(path.basename(root), /^crew-migration-fixture-[\w-]+$/,
    'The fixture root must be an exact crew-migration-fixture-* directory.');
  assertPlainChain(process.env.LOCALAPPDATA, root, 'fixture root');

  const mailboxBase = path.join(root, 'AppData', 'Local', 'Temp', 'opencode');
  const config = path.join(root, '.config', 'opencode');
  const local = path.join(root, 'AppData', 'Local');
  const appData = path.join(root, 'AppData', 'Roaming');
  const temp = path.join(local, 'Temp');
  const location = path.join(root, 'synthetic-project');
  const nativeDb = path.join(root, '.local', 'share', 'opencode', 'opencode.db');
  const registration = path.join(root, '.local', 'state', 'opencode', 'service.json');
  const serviceConfig = path.join(config, 'service.json');
  const configProject = path.join(config, 'opencode.jsonc');
  const cli = path.join(process.env.LOCALAPPDATA, 'Programs', 'ai.opencode.desktop', 'resources', 'opencode-cli.exe');
  // Hashes only, never contents; used solely as an unchanged-baseline tripwire.
  const liveConfig = path.join(process.env.USERPROFILE, '.config', 'opencode', 'opencode.jsonc');
  const liveRegistration = path.join(process.env.USERPROFILE, '.local', 'state', 'opencode', 'service.json');

  let child, credential, origin, port, privateConfig, packageGuiDigest;
  let prepared = false, healthy = false, starting = false, liveBaseline;
  const launched = new Set(), sessions = new Set();
  const running = () => Boolean(child && child.exitCode === null && child.signalCode === null && credential && launched.has(child.pid));

  async function reservePort() {
    const reservation = createServer();
    reservation.listen({ host: '127.0.0.1', port: 0, exclusive: true });
    await once(reservation, 'listening');
    const candidate = reservation.address().port;
    reservation.close();
    await once(reservation, 'close');
    return candidate;
  }

  async function ownRequest(method, route, input) {
    assert(running(), 'The migration test service is not running.');
    assert(typeof method === 'string' && /^[A-Z]+$/.test(method), 'Provide an uppercase HTTP method.');
    assert(typeof route === 'string' && route.startsWith('/api/'), 'Only synthetic service routes are caller-visible.');
    const endpoint = new URL(route, origin);
    assert(endpoint.origin === origin && endpoint.pathname.startsWith('/api/'));
    const name = endpoint.pathname;
    const rpc = /^\/api\/rpc\/opencode-session-link\.crew-panel\/(crewState|crewWorkPage|crewRunPage)$/.test(name);
    const synthetic = /^\/api\/session\/(ses_[a-zA-Z0-9_-]+)(\/synthetic)?$/.exec(name);
    if ((method === 'GET' && ['/api/plugin', '/api/plugin/gui'].includes(name)) || (method === 'POST' && rpc)) {
      assert.deepEqual(endpoint.searchParams.getAll('location[directory]').map(key), [key(location)], 'Only the synthetic project can be selected.');
      assert([...endpoint.searchParams.keys()].every(k => k === 'location[directory]' || (name === '/api/plugin/gui' && k === 'id')));
      if (name === '/api/plugin/gui') assert.deepEqual(endpoint.searchParams.getAll('id'), [PLUGIN_ID]);
      if (rpc) assert(sessions.has(input?.input?.manager), 'Unrecognized fixture manager.');
    } else {
      assert(!endpoint.search);
      if (method === 'GET' && name === '/api/info') { /* private health */ }
      else if (method === 'POST' && name === '/api/session') {
        assert(input && Object.keys(input).every(k => k === 'title' || k === 'location') &&
          Object.keys(input.location ?? {}).length === 1 && typeof input.location?.directory === 'string' &&
          key(input.location.directory) === key(location) && typeof input.title === 'string');
      } else if (method === 'GET' && synthetic && !synthetic[2]) assert(sessions.has(synthetic[1]));
      else if (method === 'POST' && synthetic?.[2]) {
        assert(sessions.has(synthetic[1]) && input?.delivery === 'queue' && input.resume === false &&
          /^msg_session_link_[a-f0-9]{64}$/.test(input.id), 'Only fixture queue admission without a model wake is allowed.');
      } else throw new Error('The requested API is outside the migration fixture.');
    }
    const owners = listenerOwners(port);
    assert(owners.length > 0 && owners.every(owner => owner === child.pid), 'The private listener no longer belongs to the owned process.');
    const response = await fetch(endpoint, {
      method,
      headers: { authorization: credential, 'content-type': 'application/json' },
      body: input === undefined ? undefined : JSON.stringify(input),
      redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Fixture API returned HTTP ${response.status}.`);
    const result = await response.json();
    const data = result.data ?? result;
    if (method === 'POST' && name === '/api/session') {
      assert(/^ses_[a-zA-Z0-9_-]+$/.test(data.id) && key(data.location.directory) === key(location));
      sessions.add(data.id);
    }
    return data;
  }

  async function awaitHealthy(hasLaunchFailure) {
    assert(child?.pid, 'The isolated bundled migration service did not launch.');
    const deadline = Date.now() + 45_000;
    let stage = 'listener ownership', listenerVerified = false, registrationVerified = false, anonymousVerified = false;
    while (Date.now() < deadline) {
      if (hasLaunchFailure() || child.exitCode !== null) throw new Error('The isolated bundled migration service did not launch.');
      if (!listenerVerified) {
        const owners = listenerOwners(port);
        if (owners.length) {
          assert(owners.every(owner => owner === child.pid), 'The private loopback port is owned by another process.');
          listenerVerified = true;
          stage = 'fixture registration';
        }
      } else if (!registrationVerified) {
        if (optionalSingleLink(registration)) {
          let observed;
          try { observed = JSON.parse(fs.readFileSync(registration, 'utf8')); } catch { /* wait for publication */ }
          if (observed) {
            assert(observed.pid === child.pid && observed.url === origin &&
              typeof observed.password === 'string' && observed.password.length > 20,
              'The isolated endpoint failed PID, loopback origin, or temporary auth verification.');
            // The service's temporary registration is private; never copy
            // the password to verifier outputs, errors or another file.
            credential = 'Basic ' + Buffer.from(`opencode:${observed.password}`).toString('base64');
            registrationVerified = true;
            stage = 'unauthenticated rejection';
          }
        }
      } else if (!anonymousVerified) {
        try {
          const response = await fetch(origin + '/api/info', { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(2000) });
          anonymousVerified = response.status === 401;
          if (!anonymousVerified) stage = `unauthenticated rejection (observed HTTP ${response.status})`;
        } catch { /* the listener may still be warming up */ }
      } else {
        let info;
        try { info = await ownRequest('GET', '/api/info'); } catch { /* known endpoint still starting */ }
        if (info) {
          assert.equal(info.pid, child.pid, 'The service identity must be the spawned child.');
          assert.equal(info.version, HOST_VERSION, 'The isolated service must be the pinned host version.');
          return;
        }
        stage = 'authenticated health';
      }
      await delay(200);
    }
    throw new Error(`Timed out awaiting the isolated migration service health; last reached: ${stage}.`);
  }

  async function startOwned({ packageDirectory, mailboxDirectory, expectedDigest } = {}) {
    assert(!child, 'Stop the running migration test service before starting another package.');
    assert(typeof packageDirectory === 'string' && path.isAbsolute(packageDirectory) &&
      typeof mailboxDirectory === 'string' && path.isAbsolute(mailboxDirectory) &&
      typeof expectedDigest === 'string' && /^[a-f0-9]{64}$/.test(expectedDigest),
      'start requires absolute packageDirectory and mailboxDirectory paths and a 64-hex expectedDigest.');
    const stage = path.resolve(packageDirectory), mailbox = path.resolve(mailboxDirectory);
    const pinned = Object.hasOwn(PINNED_PACKAGES, path.basename(stage)) && PINNED_PACKAGES[path.basename(stage)];
    assert(pinned, `Unknown package directory; only ${Object.keys(PINNED_PACKAGES).join(', ')} are accepted.`);
    assert(key(path.dirname(stage)) === key(root), 'The package must be a direct child of the fixture root.');
    assertPlainChain(root, stage, 'package directory');
    assert(MAILBOXES.has(path.basename(mailbox)), 'Unknown mailbox directory; only legacy-mail and candidate-mail are accepted.');
    assert(key(path.dirname(mailbox)) === key(mailboxBase),
      'The mailbox must be a direct child of the fixture Temp/opencode stage base.');
    assertPlainChain(root, mailbox, 'mailbox directory');
    assert.equal(path.basename(mailbox), pinned.mailbox,
      `The ${path.basename(stage)} release bytes may only open the ${pinned.mailbox} mailbox.`);
    verifyDatabaseFiles(path.join(mailbox, 'mailbox.db'));
    for (const name of ['session-link.log', 'session-link.log.1']) optionalSingleLink(path.join(mailbox, name));
    const { manifest, guiDigest } = verifyPinnedPackage(stage, expectedDigest, pinned);
    packageGuiDigest = guiDigest;

    // Do not accept a mailbox path as authorization. Re-open the durable
    // selector here and recheck the exact identity/schema/paused epoch right
    // before spawn. Only a fresh, empty v1 fixture may bootstrap its own DB.
    const fixture = createMigrationFixture(root);
    const expectedTarget = pinned.mailboxSchemaVersion === 1 ? 'legacy' : 'current';
    const allowEmptyLegacy = !prepared;
    const authorized = () => {
      const selected = fixture.select(expectedTarget, { forStart: true, allowEmptyLegacy });
      assert(key(selected.directory) === key(mailbox) && selected.schemaVersion === pinned.mailboxSchemaVersion,
        'The launch must use the mailbox selected by the cutover authority.');
      return selected;
    };
    const selection = authorized();

    for (const dir of [config, appData, temp, mailboxBase, location, path.dirname(nativeDb), path.dirname(registration)])
      materializePlainChain(root, dir);
    assert(!optionalSingleLink(registration), 'The fixture profile must not have an existing service registration.');
    if (!prepared) {
      assert(!optionalSingleLink(configProject) && !optionalSingleLink(serviceConfig) && !optionalSingleLink(nativeDb),
        'The new fixture profile must not have existing config or native data.');
    }
    optionalSingleLink(configProject);
    optionalSingleLink(serviceConfig);
    verifyDatabaseFiles(nativeDb);

    port = await reservePort();
    origin = `http://127.0.0.1:${port}`;
    privateConfig = JSON.stringify({ hostname: '127.0.0.1', port });
    fs.writeFileSync(configProject, JSON.stringify({ plugin: [pathToFileURL(stage).href] }), { flag: prepared ? 'w' : 'wx' });
    fs.writeFileSync(serviceConfig, privateConfig, { flag: prepared ? 'w' : 'wx' });
    prepared = true;
    if (!liveBaseline) {
      liveBaseline = [liveConfig, liveRegistration].map(file => fs.existsSync(file) ? fileDigest(file) : null);
    }

    assert(fs.existsSync(cli), 'The pinned bundled OpenCode CLI was not found at its installed location.');
    const env = Object.fromEntries(INHERITED_ENV_KEYS.filter(name => process.env[name]).map(name => [name, process.env[name]]));
    Object.assign(env, {
      USERPROFILE: root, HOME: root, APPDATA: appData, LOCALAPPDATA: local, TEMP: temp, TMP: temp,
      XDG_DATA_HOME: path.join(root, '.local', 'share'), XDG_CONFIG_HOME: path.join(root, '.config'),
      XDG_CACHE_HOME: path.join(root, '.cache'), XDG_STATE_HOME: path.join(root, '.local', 'state'),
      OPENCODE_DB: nativeDb, OPENCODE_CONFIG_DIR: config, SESSION_LINK_DATA_DIR: mailbox,
      OPENCODE_CONFIG_PROJECT_DISABLE: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_EMBEDDED_WEB_UI: 'true', OPENCODE_SIMULATE: '1',
      HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost',
    });

    assert.deepEqual(authorized(), selection, 'The allowed mailbox file or policy changed before launch.');
    child = spawn(cli, ['serve', '--service', '--hostname', '127.0.0.1', '--port', String(port)],
      { env, cwd: root, windowsHide: true, stdio: 'ignore' });
    let launchFailed = false;
    child.on('error', () => { launchFailed = true; });
    if (child.pid) launched.add(child.pid);
    try {
      await awaitHealthy(() => launchFailed);
    } catch (error) {
      // Never leave a spawned child or its private lease behind a failed start.
      try { await stop(); } catch (cleanup) { throw new Error(`${error.message} Additionally, cleanup failed: ${cleanup.message}`); }
      throw error;
    }
    healthy = true;
    return { pid: child.pid, port, packageVersion: manifest.version, mailboxSchemaVersion: manifest.mailboxSchemaVersion };
  }

  async function start(options) {
    assert(!starting, 'A fixture launch is already in progress.');
    starting = true;
    try { return await startOwned(options); } finally { starting = false; }
  }

  async function verifyPlugin(expectedGuiDigest) {
    assert(running(), 'The migration test service is not running.');
    assert(typeof expectedGuiDigest === 'string' && /^[a-f0-9]{64}$/.test(expectedGuiDigest),
      'Provide the expected GUI bundle digest.');
    assert.equal(expectedGuiDigest, packageGuiDigest, 'The expected GUI digest must match the pinned package manifest.');
    const deadline = Date.now() + 35_000;
    // The first read triggers location loading on each cold start. A healthy
    // /api/info does not imply that this location's plugin is active yet.
    while (Date.now() < deadline) {
      const list = await ownRequest('GET', '/api/plugin' + `?${new URLSearchParams({ 'location[directory]': location })}`);
      if (list.some(plugin => plugin.id === PLUGIN_ID && plugin.state?.status === 'active')) {
        const query = new URLSearchParams({ id: PLUGIN_ID, 'location[directory]': location });
        const bundle = await ownRequest('GET', `/api/plugin/gui?${query}`);
        assert.equal(sha(bundle.code), expectedGuiDigest, 'The actual served bundle must be byte-exact.');
        assert(fs.existsSync(nativeDb), 'The OpenCode native SQLite store must be inside the migration fixture profile.');
        return true;
      }
      await delay(250);
    }
    throw new Error('Timed out awaiting the active migration plugin with its exact published GUI.');
  }

  async function stop() {
    const owned = child;
    healthy = false;
    credential = undefined;
    // Only the exact process this module spawned is ever signalled, and its
    // exit is verified before the caller performs any disk write.
    if (owned && owned.exitCode === null && owned.signalCode === null && owned.pid) {
      const exit = once(owned, 'close').then(() => true);
      owned.kill('SIGTERM');
      assert(await Promise.race([exit, delay(5000, false, { ref: false })]),
        'The test-owned migration service did not stop.');
    }
    child = undefined;
    if (prepared && optionalSingleLink(registration)) {
      assertPlainChain(root, path.dirname(registration), 'private registration directory');
      const record = JSON.parse(fs.readFileSync(registration, 'utf8'));
      assert(launched.has(record.pid) && record.url === origin, 'Unexpected fixture registration; not removed.');
      fs.unlinkSync(registration);
    }
    // Rewrite the config this module created inside the fixture to drop the
    // disposable service password. No user config was ever read or copied in.
    if (prepared && privateConfig && optionalSingleLink(serviceConfig)) {
      assertPlainChain(root, path.dirname(serviceConfig), 'private service config directory');
      fs.writeFileSync(serviceConfig, privateConfig);
    }
    if (liveBaseline) {
      assert.deepEqual([liveConfig, liveRegistration].map(file => fs.existsSync(file) ? fileDigest(file) : null), liveBaseline,
        'Live config and service registration changed.');
    }
    return { stopped: Boolean(owned), pid: owned?.pid ?? null };
  }

  return { location, start, stop, request(method, route, input) {
    assert(healthy, 'The private service has not finished qualification.');
    return ownRequest(method, route, input);
  }, verifyPlugin };
}

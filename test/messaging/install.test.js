// Tests for scripts/install.mjs: the one-command local install, the upgrade
// from opencode-session-link, uninstall and the run-mode command. Every test
// uses a fake home under the per-user temp folder; the real profile is never
// touched. The installed package is then loaded the way OpenCode loads it
// and driven through a full hire -> assign -> report loop.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { TMP_ROOT, removeDir } from '../helpers.js';
import { ASSIGNMENT, createHost, diligentWorker, recordingManager } from './e2e-host.js';
import fs from 'node:fs';
import { readReleaseProfile, verifyManifestFiles } from '../../src/messaging/release-profile.js';
import { busyRetry, editConfig, install, installPaths, mailboxPlan, parseJsonc, plainValue, runs, status, uninstall } from '../../scripts/install.mjs';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const MANAGER = 'ses_manager';
const ENV = {}; // no XDG_CONFIG_HOME, no OPENCREW_DATA_DIR

// Hosts started on a fake home, closed before the home is removed. The test
// runner runs after-hooks in the order they were added, so the home's hook
// (added first) would otherwise delete a mailbox the plugin still has open,
// which Windows refuses with EPERM.
const homeHosts = new Map();

function fakeHome(t, label = 'install') {
  mkdirSync(TMP_ROOT, { recursive: true });
  const home = mkdtempSync(join(TMP_ROOT, `${label}-`));
  homeHosts.set(home, []);
  t.after(async () => {
    for (const host of homeHosts.get(home).reverse()) {
      await host.stopAll();
      host.closeDb();
    }
    homeHosts.delete(home);
    removeDir(home);
  });
  return home;
}

const run = (home, options = {}) => install({ home, env: ENV, running: [], ...options });
const read = file => readFileSync(file, 'utf8');
const pluginEntries = (paths, file) => (plainValue(read(file)).plugins ?? []);

async function startInstalled(t, home, label) {
  const paths = installPaths({ home, env: ENV });
  const plan = mailboxPlan(paths);
  const host = await createHost(t, {
    label,
    plugin: { home, moduleUrl: pathToFileURL(join(paths.pluginDir, 'dist', 'index.js')).href, dataDir: plan.dir },
  });
  host.addSession(MANAGER, { title: 'Manager', brain: recordingManager() });
  host.brainFor = () => diligentWorker();
  homeHosts.get(home)?.push(host);
  await host.start();
  return host;
}

async function hireAndAssign(host, name) {
  const hired = await host.call('opencrew_hire', { name, mission: `You are ${name}.` }, { sessionID: MANAGER });
  assert.match(hired, /ses_worker\d+/, hired);
  const assigned = await host.call('opencrew_assign', { worker: name, text: `Task for ${name}.` }, { sessionID: MANAGER });
  const assignmentId = /Assignment (asg_\S+)/.exec(assigned)?.[1];
  assert(assignmentId, assigned);
  await host.until(() => host.row('SELECT status FROM assignments WHERE id=?', assignmentId)?.status === 'submitted', { what: 'submission' });
  await host.settle();
  return assignmentId;
}

// ---------- config editing ----------

test('editConfig adds an entry and keeps comments, trailing commas and other plugins', t => {
  const paths = installPaths({ home: fakeHome(t), env: ENV });
  const url = pathToFileURL(paths.pluginDir).href;
  const text = '// my config\n{\n  /* keep */ "plugins": ["other-plugin", ],\n  "model": "x/y", // trailing\n}\n';
  const { text: next, changes } = editConfig(text, paths);
  assert.match(next, /\/\/ my config/);
  assert.match(next, /\/\* keep \*\//);
  assert.match(next, /\/\/ trailing/);
  assert.deepEqual(plainValue(next).plugins, ['other-plugin', url]);
  assert.equal(plainValue(next).model, 'x/y');
  assert.deepEqual(changes, ['added the OpenCrew plugin entry']);
  // Running it again changes nothing.
  assert.equal(editConfig(next, paths).text, next);
  assert.deepEqual(editConfig(next, paths).changes, []);
});

test('editConfig creates the plugins list when there is none, and handles an empty list', t => {
  const paths = installPaths({ home: fakeHome(t), env: ENV });
  const url = pathToFileURL(paths.pluginDir).href;
  assert.deepEqual(plainValue(editConfig('{}', paths).text), { plugins: [url] });
  assert.deepEqual(plainValue(editConfig('{ "a": 1 }', paths).text), { plugins: [url], a: 1 });
  assert.deepEqual(plainValue(editConfig('{ "plugins": [] }', paths).text), { plugins: [url] });
  // Other plugins under the old "plugin" key are left where they are.
  assert.deepEqual(plainValue(editConfig('{ "plugin": ["other"] }', paths).text), { plugins: [url], plugin: ['other'] });
  assert.throws(() => editConfig('{ "plugins": "x" }', paths), /"plugins" setting .* not a list/);
  assert.throws(() => editConfig('{ "plugin": "x" }', paths), /"plugin" setting .* not a list/);
  assert.throws(() => editConfig('{ "plugins": [', paths), /not valid JSON/);
});

test('editConfig moves a session-link entry to OpenCrew, keeps its options, renames tools and drops duplicates', t => {
  const paths = installPaths({ home: fakeHome(t), env: ENV });
  const url = pathToFileURL(paths.pluginDir).href;
  const legacy = pathToFileURL(paths.legacyPluginDir).href;
  const text = `{
  "plugin": [
    "a",
    [${JSON.stringify(legacy)}, { "hireDelegations": [{ "caller": "c", "manager": "m", "projectID": "p" }] }], // old
    ${JSON.stringify(`${url}/`)},
    "b"
  ],
  "agent": { "build": { "tools": { "session_link_send": true, "session_link_hire": false } } },
  "instructions": ["Load the session-link-manager skill."]
}`;
  const { text: next, changes } = editConfig(text, paths);
  const value = plainValue(next);
  // OpenCode 2 reads "plugins", with options in the object form.
  assert.deepEqual(value.plugins, [{ package: url, options: { hireDelegations: [{ caller: 'c', manager: 'm', projectID: 'p' }] } }]);
  assert.deepEqual(value.plugin, ['a', 'b']);
  assert.deepEqual(value.agent.build.tools, { opencrew_send: true, opencrew_hire: false });
  assert.deepEqual(value.instructions, ['Load the opencrew-manager skill.']);
  assert.equal(changes.length, 3);
  assert.match(changes[0], /from "plugin" to "plugins".*options kept/);
  assert.equal(editConfig(next, paths).text, next);
});

test('editConfig moves an OpenCrew [spec, options] entry from "plugin" to "plugins" with its options', t => {
  const paths = installPaths({ home: fakeHome(t), env: ENV });
  const url = pathToFileURL(paths.pluginDir).href;
  const text = `{\n  "plugin": [[${JSON.stringify(url)}, { "stallAfterMs": 120000 /* two minutes */ }]],\n  "model": "x/y"\n}\n`;
  const { text: next, changes } = editConfig(text, paths);
  assert.deepEqual(plainValue(next), { plugins: [{ package: url, options: { stallAfterMs: 120000 } }], plugin: [], model: 'x/y' });
  assert.match(next, /\/\* two minutes \*\//);
  assert.deepEqual(changes, ['moved the OpenCrew plugin entry from "plugin" to "plugins" (options kept)']);
  // A plain string entry moves as a string.
  assert.deepEqual(plainValue(editConfig(`{ "plugin": [${JSON.stringify(url)}] }`, paths).text), { plugins: [url], plugin: [] });
});

test('editConfig keeps an existing "plugins" object entry, updates its path and drops copies under "plugin"', t => {
  const paths = installPaths({ home: fakeHome(t), env: ENV });
  const url = pathToFileURL(paths.pluginDir).href;
  const legacy = pathToFileURL(paths.legacyPluginDir).href;
  const text = `{
  "plugins": ["x", { "package": ${JSON.stringify(legacy)}, "options": { "panelActions": false } }, ${JSON.stringify(url)}],
  "plugin": [[${JSON.stringify(url)}, { "stallAfterMs": 1 }], "y"]
}`;
  const { text: next, changes } = editConfig(text, paths);
  const value = plainValue(next);
  assert.deepEqual(value.plugins, ['x', { package: url, options: { panelActions: false } }]);
  assert.deepEqual(value.plugin, ['y']);
  assert.deepEqual(changes, [
    'pointed the opencode-session-link plugin entry at OpenCrew (options kept)',
    'removed 1 duplicate OpenCrew plugin entry',
    'removed 1 older OpenCrew entry from the "plugin" list',
  ]);
  assert.equal(editConfig(next, paths).text, next);
});

test('editConfig with remove takes out every OpenCrew entry and nothing else', t => {
  const paths = installPaths({ home: fakeHome(t), env: ENV });
  const url = pathToFileURL(paths.pluginDir).href;
  const legacy = pathToFileURL(paths.legacyPluginDir).href;
  const only = editConfig(`{ "plugin": [${JSON.stringify(url)}] }`, paths, { remove: true }).text;
  assert.deepEqual(plainValue(only).plugin, []);
  for (const key of ['plugin', 'plugins']) {
    for (const order of [['x', url, 'y', legacy], [url, legacy, 'x'], ['x', url, legacy], [url, 'x', legacy, 'y']]) {
      const text = `{ "${key}": [${order.map(e => JSON.stringify(e)).join(', ')}] }`;
      assert.deepEqual(plainValue(editConfig(text, paths, { remove: true }).text)[key], order.filter(e => e !== url && e !== legacy), order.join());
    }
  }
  const both = `{ "plugins": ["x", { "package": ${JSON.stringify(url)} }], "plugin": [[${JSON.stringify(legacy)}, {}], "y"] }`;
  const removed = editConfig(both, paths, { remove: true });
  assert.deepEqual(plainValue(removed.text), { plugins: ['x'], plugin: ['y'] });
  assert.deepEqual(removed.changes, ['removed 2 OpenCrew plugin entries']);
});

test('parseJsonc rejects broken input with a readable message', () => {
  assert.throws(() => parseJsonc('{ "a": 1 } x'), /trailing content/);
  assert.throws(() => parseJsonc('[1]'), /must be a JSON object/);
  assert.throws(() => parseJsonc('{ "a": /* x }'), /unterminated comment/);
});

// ---------- install ----------

test('a fresh install builds the plugin, copies the skill, writes the config and runs the real loop', async t => {
  const home = fakeHome(t, 'install-fresh');
  const paths = installPaths({ home, env: ENV });
  const dry = run(home, { dryRun: true });
  assert.equal(dry.mailbox.state, 'new');
  assert(!existsSync(paths.configRoot), 'a dry run writes nothing');

  const report = run(home);
  assert.equal(report.upgrade, null);
  assert.equal(report.version, JSON.parse(read(join(REPO, 'package.json'))).version);
  assert(existsSync(join(paths.pluginDir, 'opencrew-manifest.json')));
  assert.equal(JSON.parse(read(join(paths.pluginDir, 'opencrew-manifest.json'))).profile, 'release');
  for (const name of ['SKILL.md', 'references/organization.md', 'references/review-runs.md']) {
    assert.equal(read(join(paths.skillDir, name)), read(join(REPO, 'skills', 'opencrew-manager', name)), name);
  }
  assert.equal(read(join(paths.configRoot, 'skills', 'opencrew-messaging', 'SKILL.md')), read(join(REPO, 'skills', 'opencrew-messaging', 'SKILL.md')));
  assert.equal(report.skills.length, 2);
  for (const name of ['opencrew-explorer.md', 'opencrew-fixer.md', 'opencrew-reviewer.md']) {
    assert.equal(read(join(paths.agentsDir, name)), read(join(REPO, 'agents', name)), name);
  }
  assert.deepEqual(dry.agents.map(a => a.action), ['install', 'install', 'install']);
  assert.deepEqual(status({ home, env: ENV }).agents, ['opencrew-explorer', 'opencrew-fixer', 'opencrew-reviewer']);
  const config = join(paths.configRoot, 'opencode.json');
  assert.deepEqual(pluginEntries(paths, config), [pathToFileURL(paths.pluginDir).href]);
  assert.equal(plainValue(read(config)).$schema, 'https://opencode.ai/config.json');
  assert.deepEqual(readdirSync(paths.configRoot).filter(n => n.startsWith('.opencrew-install-')), [], 'no staging folder is left');

  const host = await startInstalled(t, home, 'install-fresh-run');
  const asg = await hireAndAssign(host, 'parser');
  assert.match(host.inbox(MANAGER, 'assignment_report')[0].text, /State: submitted/);
  assert.equal(ASSIGNMENT.exec(host.inbox(MANAGER, 'assignment_report')[0].text)[1], asg);
  // The installed package opened the default mailbox under the home, at schema 2.
  assert.equal(host.dataDir, join(home, '.local', 'share', 'opencode', 'opencrew'));
  assert.equal(host.row('PRAGMA user_version').user_version, 2);
  assert.equal(status({ home, env: ENV }).installed, true);
});

test('reinstall with OpenCode still running takes a whole, consistent copy of the mailbox', async t => {
  const home = fakeHome(t, 'install-live');
  run(home);
  const host = await startInstalled(t, home, 'install-live-run');
  await hireAndAssign(host, 'busy');
  // The plugin still has the mailbox open, with recent writes in its WAL.
  const report = run(home, { running: ['opencode'], force: true });
  const record = JSON.parse(read(join(report.backupDir, 'install-record.json')));
  assert.equal(record.mailboxCopy.how, 'snapshot');
  assert.deepEqual(readdirSync(join(report.backupDir, 'mailbox')), ['mailbox.db'], 'one self-contained file');
  const copy = new DatabaseSync(join(report.backupDir, 'mailbox', 'mailbox.db'), { readOnly: true });
  try {
    assert.equal(copy.prepare("SELECT name FROM workers WHERE status='active'").get().name, 'busy');
    assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    copy.close();
  }
});

test('reinstalling upgrades in place, keeps the mailbox and backs up the previous install', async t => {
  const home = fakeHome(t, 'install-again');
  const paths = installPaths({ home, env: ENV });
  run(home);
  const host = await startInstalled(t, home, 'install-again-run');
  await hireAndAssign(host, 'first');
  await host.stopAll();
  host.closeDb();
  const config = join(paths.configRoot, 'opencode.json');
  const configBefore = read(config);

  const report = run(home);
  assert.equal(report.upgrade, 'opencrew');
  assert.equal(report.mailbox.state, 'existing');
  assert.deepEqual(report.configChanges, []);
  assert.equal(read(config), configBefore);
  assert(existsSync(join(report.backupDir, 'plugins', 'opencrew', 'opencrew-manifest.json')));
  assert(existsSync(join(report.backupDir, 'mailbox', 'mailbox.db')));
  const record = JSON.parse(read(join(report.backupDir, 'install-record.json')));
  assert.equal(record.mailboxCopy.from, paths.dataDir);

  const again = await startInstalled(t, home, 'install-again-run2');
  assert.match(await again.call('opencrew_workers', {}, { sessionID: MANAGER }), /first/);
});

test('an opencode-session-link install is upgraded: old plugin and skill backed up, entry moved, mailbox reused', async t => {
  const home = fakeHome(t, 'install-legacy');
  const paths = installPaths({ home, env: ENV });
  // The old install: plugin folder, skill and a jsonc config with options.
  mkdirSync(paths.legacyPluginDir, { recursive: true });
  writeFileSync(join(paths.legacyPluginDir, 'index.js'), 'export default {};\n');
  mkdirSync(paths.legacySkillDir, { recursive: true });
  writeFileSync(join(paths.legacySkillDir, 'SKILL.md'), 'old skill\n');
  const jsonc = join(paths.configRoot, 'opencode.jsonc');
  writeFileSync(jsonc, `// mine\n{\n  "plugin": [[${JSON.stringify(pathToFileURL(paths.legacyPluginDir).href)}, { "pollIntervalMs": 1000 }]],\n  "permission": { "session_link_broadcast": "deny" },\n}\n`);
  // Its mailbox lives in the old session-link folder: make a real one.
  mkdirSync(paths.legacyDataDir, { recursive: true });
  const first = await createHost(t, { label: 'install-legacy-seed', plugin: null });
  first.addSession(MANAGER, { title: 'Manager', brain: recordingManager() });
  first.brainFor = () => diligentWorker();
  await first.start();
  await hireAndAssign(first, 'veteran');
  await first.stopAll();
  first.closeDb();
  for (const name of ['mailbox.db', 'mailbox.db-wal', 'mailbox.db-shm']) {
    if (existsSync(join(first.dataDir, name))) writeFileSync(join(paths.legacyDataDir, name), readFileSync(join(first.dataDir, name)));
  }

  const report = run(home);
  assert.equal(report.upgrade, 'opencode-session-link');
  assert.equal(report.config, jsonc);
  assert.deepEqual(report.mailbox, { dir: paths.legacyDataDir, state: 'existing', legacy: true });
  assert(!existsSync(paths.legacyPluginDir));
  assert(!existsSync(paths.legacySkillDir));
  assert(existsSync(join(report.backupDir, 'plugins', 'opencode-session-link', 'index.js')));
  assert.equal(read(join(report.backupDir, 'skills', 'session-link-manager', 'SKILL.md')), 'old skill\n');
  assert(existsSync(join(report.backupDir, 'opencode.jsonc')));
  const text = read(jsonc);
  assert.match(text, /^\/\/ mine/);
  const value = plainValue(text);
  assert.deepEqual(value.plugins, [{ package: pathToFileURL(paths.pluginDir).href, options: { pollIntervalMs: 1000 } }]);
  assert.deepEqual(value.plugin, []);
  assert.deepEqual(value.permission, { opencrew_broadcast: 'deny' });
  assert(!existsSync(join(paths.configRoot, 'opencode.json')), 'no second config is created');

  // The new plugin opens the old mailbox in place and sees the old worker.
  const host = await startInstalled(t, home, 'install-legacy-run');
  assert.equal(host.dataDir, paths.legacyDataDir);
  assert.match(await host.call('opencrew_workers', {}, { sessionID: MANAGER }), /veteran/);
  assert(!existsSync(join(paths.dataDir, 'mailbox.db')), 'no second mailbox was started');
});

test('install refuses while OpenCode is running and when two mailboxes exist, changing nothing', t => {
  const home = fakeHome(t, 'install-refuse');
  const paths = installPaths({ home, env: ENV });
  assert.throws(() => run(home, { running: ['OpenCode.exe'] }), /Close OpenCode first \(running: OpenCode\.exe\)/);
  assert(!existsSync(paths.configRoot));
  for (const dir of [paths.dataDir, paths.legacyDataDir]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'mailbox.db'), '');
  }
  assert.throws(() => run(home), /mailbox in both/);
  assert(!existsSync(paths.configRoot));
  // --force skips only the running check.
  assert.throws(() => run(home, { running: ['opencode'], force: true }), /mailbox in both/);
});

// Windows: a file the virus scanner or an Explorer window holds open makes a
// rename fail with EPERM for a moment.
function busyError(target) {
  return Object.assign(new Error(`EPERM: operation not permitted, rename '${target}'`), { code: 'EPERM' });
}

test('a folder that is busy for a moment does not stop the install', t => {
  const home = fakeHome(t, 'install-busy');
  const paths = installPaths({ home, env: ENV });
  const renameSync = fs.renameSync;
  let refused = 0;
  fs.renameSync = (from, to) => {
    if (String(from).includes('.opencrew-install-') && refused < 2) { refused++; throw busyError(from); }
    return renameSync(from, to);
  };
  t.after(() => { fs.renameSync = renameSync; });
  const report = run(home);
  fs.renameSync = renameSync;
  assert.equal(refused, 2);
  assert(existsSync(join(paths.pluginDir, 'opencrew-manifest.json')));
  assert.equal(report.version, JSON.parse(read(join(REPO, 'package.json'))).version);
});

test('an install that stops part way puts the previous install back and leaves no stray files', t => {
  const home = fakeHome(t, 'install-rollback');
  const paths = installPaths({ home, env: ENV });
  mkdirSync(paths.configRoot, { recursive: true });
  writeFileSync(join(paths.configRoot, 'opencode.json'), '{ "plugins": ["keep-me"] }\n');
  run(home);
  // The person's setup before the failed upgrade.
  const config = join(paths.configRoot, 'opencode.json');
  const before = {
    config: read(config),
    manifest: read(join(paths.pluginDir, 'opencrew-manifest.json')),
    skill: read(join(paths.skillDir, 'SKILL.md')),
  };
  writeFileSync(join(paths.pluginDir, 'marker.txt'), 'the old install\n');
  // The second skill folder cannot be written: it stays busy for good.
  const cpSync = fs.cpSync;
  const attempts = busyRetry.attempts;
  busyRetry.attempts = 2;
  fs.cpSync = (from, to, options) => {
    if (String(to).endsWith('opencrew-messaging')) throw busyError(to);
    return cpSync(from, to, options);
  };
  t.after(() => { fs.cpSync = cpSync; busyRetry.attempts = attempts; });
  assert.throws(() => run(home, { force: true }), error => {
    assert.match(error.message, /Install stopped part way: EPERM/);
    assert.match(error.message, /A file was in use/);
    assert.match(error.message, /previous setup was put back/);
    return true;
  });
  fs.cpSync = cpSync;
  busyRetry.attempts = attempts;
  assert.equal(read(join(paths.pluginDir, 'marker.txt')), 'the old install\n', 'the old plugin folder is back');
  assert.equal(read(join(paths.pluginDir, 'opencrew-manifest.json')), before.manifest);
  assert.equal(read(join(paths.skillDir, 'SKILL.md')), before.skill);
  assert(existsSync(join(paths.configRoot, 'skills', 'opencrew-messaging', 'SKILL.md')), 'the old messaging skill is back');
  assert.equal(read(config), before.config);
  assert.deepEqual(readdirSync(paths.configRoot).filter(n => n.startsWith('.opencrew-install-') || n.endsWith('.tmp')), []);
  const records = readdirSync(paths.backupsRoot).map(dir => join(paths.backupsRoot, dir, 'install-record.json')).filter(existsSync)
    .map(file => JSON.parse(read(file)));
  assert.equal(records.filter(r => r.failed?.rolledBack === true).length, 1);
  // The same install works once the folder is free again.
  run(home, { force: true });
  assert(!existsSync(join(paths.pluginDir, 'marker.txt')));
});

test('an install reached through a junction or symlinked profile folder passes the release check', async t => {
  const home = fakeHome(t, 'install-alias');
  run(home);
  // The same home under another path, as with a junction, a redirected
  // profile or a Windows short name. Node resolves links when it imports a
  // module, but OpenCode's runtime may load the plugin by the path as given.
  const alias = `${home}-alias`;
  try { symlinkSync(home, alias, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch { t.skip('links are unavailable here'); return; }
  t.after(() => { try { removeDir(alias); } catch {} });
  const dist = join(installPaths({ home: alias, env: ENV }).pluginDir, 'dist');
  const profile = readReleaseProfile(dist);
  assert.equal(profile.profile, 'release');
  assert.equal(verifyManifestFiles(profile), true);
  // A link inside the package is still refused.
  const real = installPaths({ home, env: ENV }).pluginDir;
  const moved = join(home, 'elsewhere.js');
  writeFileSync(moved, read(join(real, 'dist', 'delivery.js')));
  removeDir(join(real, 'dist', 'delivery.js'));
  // File links need extra rights on Windows.
  try { symlinkSync(moved, join(real, 'dist', 'delivery.js'), 'file'); } catch { return; }
  assert.throws(() => verifyManifestFiles(readReleaseProfile(dist)), /delivery\.js is not a plain regular file/);
});

test('an installed package whose files were changed refuses to start and opens no mailbox', async t => {
  const home = fakeHome(t, 'install-tamper');
  const paths = installPaths({ home, env: ENV });
  run(home);
  appendFileSync(join(paths.pluginDir, 'dist', 'assignments.js'), '\n// edited\n');
  const host = await createHost(t, {
    label: 'install-tamper-run',
    plugin: { home, moduleUrl: pathToFileURL(join(paths.pluginDir, 'dist', 'index.js')).href, dataDir: paths.dataDir },
  });
  await assert.rejects(host.start(), /incomplete or was changed[\s\S]*No mailbox was opened/);
  assert(!existsSync(join(paths.dataDir, 'mailbox.db')));
});

test('uninstall removes the entry, plugin and skill but keeps the mailbox and other plugins', async t => {
  const home = fakeHome(t, 'install-remove');
  const paths = installPaths({ home, env: ENV });
  mkdirSync(paths.configRoot, { recursive: true });
  writeFileSync(join(paths.configRoot, 'opencode.json'), '{ "plugins": ["keep-me"] }\n');
  run(home);
  const host = await startInstalled(t, home, 'install-remove-run');
  await host.stopAll();
  host.closeDb();

  const report = uninstall({ home, env: ENV, running: [] });
  assert.deepEqual(pluginEntries(paths, join(paths.configRoot, 'opencode.json')), ['keep-me']);
  assert(!existsSync(paths.pluginDir));
  assert(!existsSync(paths.skillDir));
  assert(!existsSync(join(paths.configRoot, 'skills', 'opencrew-messaging')));
  assert(existsSync(join(report.backupDir, 'skills', 'opencrew-messaging', 'SKILL.md')));
  assert(existsSync(join(report.backupDir, 'plugins', 'opencrew', 'opencrew-manifest.json')));
  assert(existsSync(join(paths.dataDir, 'mailbox.db')));
  assert.equal(status({ home, env: ENV }).installed, false);
});

test('role agents: an edited copy and an unrelated same-name file are kept, an unchanged one is updated and removed on uninstall', t => {
  const home = fakeHome(t, 'install-agents');
  const paths = installPaths({ home, env: ENV });
  mkdirSync(paths.agentsDir, { recursive: true });
  const mine = join(paths.agentsDir, 'opencrew-reviewer.md');
  writeFileSync(mine, '---\ndescription: my own reviewer\n---\nMine.\n');
  const first = run(home);
  assert.deepEqual(first.agents.map(a => [a.name, a.action]),
    [['opencrew-explorer.md', 'install'], ['opencrew-fixer.md', 'install'], ['opencrew-reviewer.md', 'kept']]);
  assert.match(read(mine), /Mine\./, 'a file OpenCrew did not install is never replaced');

  // The person sets a model on the explorer. A reinstall keeps it.
  const explorer = join(paths.agentsDir, 'opencrew-explorer.md');
  writeFileSync(explorer, read(explorer).replace('mode: subagent', 'mode: subagent\nmodel: opencode/big-pickle'));
  // The fixer is unchanged but the installed plugin shipped an older copy of it.
  const fixer = join(paths.agentsDir, 'opencrew-fixer.md');
  const older = read(fixer).replace('You are the fixer', 'You were the fixer');
  writeFileSync(fixer, older);
  writeFileSync(join(paths.pluginDir, 'agents', 'opencrew-fixer.md'), older);
  const second = run(home, { force: true });
  assert.deepEqual(second.agents.map(a => a.action), ['kept', 'update', 'kept']);
  assert.match(read(explorer), /model: opencode\/big-pickle/);
  assert.equal(read(fixer), read(join(REPO, 'agents', 'opencrew-fixer.md')));
  assert.equal(read(join(second.backupDir, 'agents', 'opencrew-fixer.md')), older, 'the replaced copy is backed up');

  const removed = uninstall({ home, env: ENV, running: [] });
  assert(!existsSync(fixer), 'an unchanged role agent is removed');
  assert(existsSync(join(removed.backupDir, 'agents', 'opencrew-fixer.md')));
  assert(existsSync(explorer) && existsSync(mine), 'edited and unrelated agents stay');
});

test('role agents: an edited copy from before they were hidden gets only its mode line changed', t => {
  const home = fakeHome(t, 'install-agents-hide');
  const paths = installPaths({ home, env: ENV });
  mkdirSync(paths.agentsDir, { recursive: true });
  for (const name of ['opencrew-explorer.md', 'opencrew-fixer.md', 'opencrew-reviewer.md']) {
    assert.match(read(join(REPO, 'agents', name)), /^mode: subagent$/m, `${name} stays out of the Build/Plan picker`);
  }
  const shipped = name => read(join(REPO, 'agents', name));
  run(home);
  // The installed plugin is a version that shipped the role agents as mode all.
  for (const name of ['opencrew-explorer.md', 'opencrew-fixer.md', 'opencrew-reviewer.md']) {
    writeFileSync(join(paths.pluginDir, 'agents', name), shipped(name).replace('mode: subagent', 'mode: all'));
  }
  // The person edited two of them: their own model line.
  const explorer = join(paths.agentsDir, 'opencrew-explorer.md');
  const edited = shipped('opencrew-explorer.md').replace('mode: subagent', 'mode: all\nmodel: acme/small');
  writeFileSync(explorer, edited);
  // The same edit saved with Windows line endings.
  const reviewer = join(paths.agentsDir, 'opencrew-reviewer.md');
  writeFileSync(reviewer, shipped('opencrew-reviewer.md').replace(/\r\n/g, '\n').replace('mode: subagent', 'mode: all\nmodel: acme/big').replace(/\n/g, '\r\n'));
  // A same-name file OpenCrew did not write keeps its mode.
  const fixer = join(paths.agentsDir, 'opencrew-fixer.md');
  writeFileSync(fixer, '---\ndescription: my own fixer\nmode: all\n---\nMine.\n');

  assert.deepEqual(run(home, { dryRun: true }).agents.map(a => a.action), ['hide', 'kept', 'hide']);
  const report = run(home, { force: true });
  assert.deepEqual(report.agents.map(a => a.action), ['hide', 'kept', 'hide']);
  assert.equal(read(explorer), edited.replace('mode: all', 'mode: subagent'), 'only the mode line changes');
  assert.match(read(reviewer), /\r\nmode: subagent\r\nmodel: acme\/big\r\n/);
  assert(!/(^|[^\r])\n/.test(read(reviewer)), 'line endings are kept');
  assert.equal(read(fixer), '---\ndescription: my own fixer\nmode: all\n---\nMine.\n');
  assert.equal(read(join(report.backupDir, 'agents', 'opencrew-explorer.md')), edited, 'the old copy is backed up');

  // Later the person lists the explorer in the picker on purpose. Reinstalls keep that.
  writeFileSync(explorer, read(explorer).replace('mode: subagent', 'mode: all'));
  const again = run(home, { force: true });
  assert.deepEqual(again.agents.map(a => a.action), ['kept', 'kept', 'kept']);
  assert.match(read(explorer), /^mode: all$/m);
});

test('runs status, resume and pause change only the run mode of the installed mailbox', async t => {
  const home = fakeHome(t, 'install-runs');
  run(home);
  await assert.rejects(runs('status', { home, env: ENV }), /No mailbox yet/);
  const host = await startInstalled(t, home, 'install-runs-run');
  await host.stopAll();
  host.closeDb();
  assert.equal((await runs('status', { home, env: ENV })).mode, 'paused');
  assert.deepEqual(await runs('resume', { home, env: ENV }), { mailbox: host.dataDir, mode: 'active', changed: true });
  assert.equal((await runs('resume', { home, env: ENV })).changed, false);
  assert.equal((await runs('pause', { home, env: ENV })).mode, 'paused');
  await assert.rejects(runs('stop', { home, env: ENV }), /runs status\|pause\|resume/);
});

test('the command line installs into the given home and reports status as JSON', t => {
  const home = fakeHome(t, 'install-cli');
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: '', OPENCREW_DATA_DIR: '', SESSION_LINK_DATA_DIR: '' };
  for (const key of ['XDG_CONFIG_HOME', 'OPENCREW_DATA_DIR', 'SESSION_LINK_DATA_DIR']) delete env[key];
  const script = join(REPO, 'scripts', 'install.mjs');
  const out = execFileSync(process.execPath, [script, 'install', '--force', '--json'], { env, encoding: 'utf8' });
  assert.equal(JSON.parse(out).pluginDir, join(home, '.config', 'opencode', 'plugins', 'opencrew'));
  const state = JSON.parse(execFileSync(process.execPath, [script, 'status'], { env, encoding: 'utf8' }));
  assert.equal(state.installed, true);
  assert.equal(state.profile, 'release');
  let failed = null;
  try { execFileSync(process.execPath, [script, 'nonsense'], { env, encoding: 'utf8', stdio: 'pipe' }); } catch (error) { failed = error; }
  assert.equal(failed?.status, 1);
  assert.match(String(failed.stderr), /Usage/);
});

test('the npm package alone installs through its opencrew command', t => {
  // Copy exactly what npm publishes: package.json, README, LICENSE and the "files" list.
  const meta = JSON.parse(read(join(REPO, 'package.json')));
  assert.equal(meta.private, undefined, 'the package can be published');
  assert.equal(meta.bin.opencrew, 'bin/opencrew.mjs');
  const root = fakeHome(t, 'install-package');
  const pkg = join(root, 'node_modules', 'opencrew');
  for (const file of ['package.json', 'README.md', 'LICENSE', ...meta.files]) {
    cpSync(join(REPO, file), join(pkg, file), { recursive: true });
  }
  assert(!existsSync(join(pkg, 'test')), 'tests are not published');
  const home = join(root, 'home');
  mkdirSync(home);
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of ['XDG_CONFIG_HOME', 'OPENCREW_DATA_DIR', 'SESSION_LINK_DATA_DIR']) delete env[key];
  const cli = join(pkg, 'bin', 'opencrew.mjs');
  assert.equal(execFileSync(process.execPath, [cli, '--version'], { env, encoding: 'utf8' }).trim(), meta.version);
  const report = JSON.parse(execFileSync(process.execPath, [cli, 'install', '--force', '--json'], { env, encoding: 'utf8' }));
  assert.equal(report.version, meta.version);
  const state = JSON.parse(execFileSync(process.execPath, [cli, 'status'], { env, encoding: 'utf8' }));
  assert.equal(state.installed, true);
  assert.equal(state.profile, 'release');
  assert(existsSync(join(home, '.config', 'opencode', 'skills', 'opencrew-manager', 'SKILL.md')));
  let failed = null;
  try { execFileSync(process.execPath, [cli, 'nonsense'], { env, encoding: 'utf8', stdio: 'pipe' }); } catch (error) { failed = error; }
  assert.equal(failed?.status, 1);
  assert.match(String(failed.stderr), /Usage: opencrew /);
});

#!/usr/bin/env node
// Install, upgrade or remove OpenCrew in the local OpenCode profile.
//
//   node scripts/install.mjs [install] [--dry-run] [--force]
//   node scripts/install.mjs status
//   node scripts/install.mjs uninstall [--force]
//   node scripts/install.mjs runs status|pause|resume
//
// The npm package runs the same commands as `npx opencrew <command>`
// (bin/opencrew.mjs).
//
// install builds the plugin from this checkout (or the npm package), puts it in
// <config>/plugins/opencrew, copies the opencrew-manager and opencrew-messaging
// skills and the role agents (<config>/agents/opencrew-*.md, never over a copy
// you edited), and adds or
// updates the plugin entry in opencode.json or opencode.jsonc. An install made
// under the earlier opencode-session-link name is upgraded in place: its
// plugin entry keeps its options, session_link_* tool names in the config are
// renamed, and its mailbox is reused where it is. Everything that is replaced
// is moved to <config>/opencrew-backups/<time>/ first, including a copy of the
// mailbox. Nothing is deleted. The mailbox is only opened read-only, to take
// that copy.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ROLE_AGENTS, SKILLS, buildOpenCrew } from './build-opencrew.mjs';
import { DATA_DIR_NAME, LEGACY_DATA_DIR_NAME, LEGACY_PLUGIN_ID, readEnv } from '../src/messaging/legacy-names.js';

const PLUGIN_ID = 'opencrew';
const SKILL_NAME = 'opencrew-manager';
const LEGACY_SKILL_NAME = 'session-link-manager';
const CONFIG_NAMES = ['opencode.jsonc', 'opencode.json'];
const MAILBOX_FILES = ['mailbox.db', 'mailbox.db-wal', 'mailbox.db-shm'];
const MIN_NODE = [24, 20];

export class InstallError extends Error {}

const skillEntries = paths => SKILLS.map((name, i) => [paths.skillDirs[i], `skills/${name}`]);
const fail = message => { throw new InstallError(message); };

// ---------- paths ----------

export function installPaths({ home = os.homedir(), env = process.env } = {}) {
  const configRoot = env.XDG_CONFIG_HOME ? path.join(env.XDG_CONFIG_HOME, 'opencode') : path.join(home, '.config', 'opencode');
  const dataParent = path.join(home, '.local', 'share', 'opencode');
  const customData = readEnv('OPENCREW_DATA_DIR', env);
  return {
    home,
    configRoot,
    pluginsRoot: path.join(configRoot, 'plugins'),
    pluginDir: path.join(configRoot, 'plugins', PLUGIN_ID),
    legacyPluginDir: path.join(configRoot, 'plugins', LEGACY_PLUGIN_ID),
    skillDir: path.join(configRoot, 'skills', SKILL_NAME),
    // Every skill folder OpenCrew installs (opencrew-manager first).
    skillDirs: SKILLS.map(name => path.join(configRoot, 'skills', name)),
    agentsDir: path.join(configRoot, 'agents'),
    legacySkillDir: path.join(configRoot, 'skills', LEGACY_SKILL_NAME),
    backupsRoot: path.join(configRoot, 'opencrew-backups'),
    dataParent,
    customDataDir: customData ? path.resolve(customData) : null,
    dataDir: path.join(dataParent, DATA_DIR_NAME),
    legacyDataDir: path.join(dataParent, LEGACY_DATA_DIR_NAME),
  };
}

const exists = file => fs.existsSync(file);
const hasMailbox = dir => exists(path.join(dir, 'mailbox.db'));

// The mailbox the plugin will open, by the same rule the plugin uses.
export function mailboxPlan(paths) {
  if (paths.customDataDir) return { dir: paths.customDataDir, state: hasMailbox(paths.customDataDir) ? 'existing' : 'new', custom: true };
  const current = hasMailbox(paths.dataDir), legacy = hasMailbox(paths.legacyDataDir);
  if (current && legacy) {
    fail(`There is a mailbox in both ${paths.dataDir} and ${paths.legacyDataDir}. OpenCrew would refuse to start. ` +
      'Keep the one you use and move the other out of that folder, then run install again.');
  }
  if (current) return { dir: paths.dataDir, state: 'existing' };
  if (legacy) return { dir: paths.legacyDataDir, state: 'existing', legacy: true };
  return { dir: paths.dataDir, state: 'new' };
}

// ---------- JSONC ----------

// A small JSONC parser that keeps the source span of every value, so the
// config can be edited in place without losing comments or formatting.
export function parseJsonc(text) {
  let i = 0;
  const err = message => fail(`opencode config is not valid JSON or JSONC (${message} at offset ${i}).`);
  const ws = () => {
    for (;;) {
      const c = text[i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '﻿') { i++; continue; }
      if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
      if (c === '/' && text[i + 1] === '*') {
        const end = text.indexOf('*/', i + 2);
        if (end < 0) err('unterminated comment');
        i = end + 2; continue;
      }
      return;
    }
  };
  const str = () => {
    const start = i++;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    if (i >= text.length) err('unterminated string');
    i++;
    return { type: 'string', start, end: i, value: JSON.parse(text.slice(start, i)) };
  };
  const value = () => {
    ws();
    const start = i, c = text[i];
    if (c === '{') {
      i++;
      const members = [];
      for (;;) {
        ws();
        if (text[i] === '}') { i++; break; }
        if (text[i] !== '"') err('expected a property name');
        const key = str();
        ws();
        if (text[i++] !== ':') err('expected ":"');
        const val = value();
        members.push({ key: key.value, keyStart: key.start, node: val });
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; break; }
        err('expected "," or "}"');
      }
      return { type: 'object', start, end: i, members };
    }
    if (c === '[') {
      i++;
      const items = [];
      for (;;) {
        ws();
        if (text[i] === ']') { i++; break; }
        items.push(value());
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; break; }
        err('expected "," or "]"');
      }
      return { type: 'array', start, end: i, items };
    }
    if (c === '"') return str();
    const m = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i));
    if (!m) err('unexpected character');
    i += m[0].length;
    return { type: 'literal', start, end: i, value: JSON.parse(m[0]) };
  };
  const root = value();
  ws();
  if (i !== text.length) err('unexpected trailing content');
  if (root.type !== 'object') fail('opencode config must be a JSON object.');
  return root;
}

export function plainValue(text) {
  const convert = node => node.type === 'object' ? Object.fromEntries(node.members.map(m => [m.key, convert(m.node)]))
    : node.type === 'array' ? node.items.map(convert) : node.value;
  return convert(parseJsonc(text));
}

function pathKey(file) {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// Which plugin an entry string names: 'opencrew', 'legacy' or null.
function classifySpec(spec, paths) {
  if (typeof spec !== 'string') return null;
  if (spec === PLUGIN_ID || spec.startsWith(`${PLUGIN_ID}@`)) return 'opencrew';
  if (spec === LEGACY_PLUGIN_ID || spec.startsWith(`${LEGACY_PLUGIN_ID}@`)) return 'legacy';
  let file = null;
  try { file = spec.startsWith('file:') ? fileURLToPath(spec) : path.isAbsolute(spec) ? spec : null; } catch { file = null; }
  if (!file) return null;
  const key = pathKey(file).replace(/[\\/](?:index\.js)?$/, '');
  if (key === pathKey(paths.pluginDir)) return 'opencrew';
  if (key === pathKey(paths.legacyPluginDir)) return 'legacy';
  const base = path.basename(key);
  if (base === LEGACY_PLUGIN_ID) return 'legacy';
  if (base === PLUGIN_ID && path.basename(path.dirname(key)) === 'plugins') return 'opencrew';
  return null;
}

// An entry is a string, a legacy [spec, options] pair, or the OpenCode 2
// object form { "package": spec, "options": {...} }.
function entrySpecNode(item) {
  if (item.type === 'string') return item;
  if (item.type === 'array' && item.items[0]?.type === 'string') return item.items[0];
  if (item.type === 'object') {
    const spec = item.members.find(m => m.key === 'package')?.node;
    if (spec?.type === 'string') return spec;
  }
  return null;
}

function entryOptionsNode(item) {
  if (item.type === 'array') return item.items[1] ?? null;
  if (item.type === 'object') return item.members.find(m => m.key === 'options')?.node ?? null;
  return null;
}

// The spec an entry of the plain config value names.
function plainEntrySpec(entry) {
  return typeof entry === 'string' ? entry : Array.isArray(entry) ? entry[0] : entry?.package;
}

// OpenCode 2 reads "plugins"; older configs (and older OpenCrew installers)
// used "plugin". Both are looked at, "plugins" first.
function plainPluginEntries(value) {
  return [...(Array.isArray(value.plugins) ? value.plugins : []), ...(Array.isArray(value.plugin) ? value.plugin : [])];
}

// Splices that take the given items (and one separator each) out of a list.
// The ranges never overlap, and comments next to kept items stay.
function removeItems(list, remove) {
  const items = list.items;
  if (items.every((_, index) => remove.has(index))) return [{ start: list.start, end: list.end, text: '[]' }];
  const splices = [];
  const last = items.length - 1;
  let tailFrom = null;
  if (remove.has(last)) {
    // Removed items at the end go with the separator after the last kept item.
    let kept = last;
    while (remove.has(kept)) kept--;
    tailFrom = kept + 1;
    splices.push({ start: items[kept].end, end: items[last].end, text: '' });
  }
  for (const index of remove) {
    if (tailFrom !== null && index >= tailFrom) continue;
    splices.push({ start: items[index].start, end: items[index + 1].start, text: '' });
  }
  return splices;
}

function applySplices(text, splices) {
  for (const s of [...splices].sort((a, b) => b.start - a.start)) text = text.slice(0, s.start) + s.text + text.slice(s.end);
  return text;
}

function detectIndent(text) {
  return /\n([ \t]+)"/.exec(text)?.[1] ?? '  ';
}

/**
 * Point the config's "plugins" list at the installed OpenCrew package. Keeps
 * the first existing OpenCrew or opencode-session-link entry (with its
 * options), preferring one already under "plugins", and removes any other
 * copies, so only one OpenCrew loads. An entry under the old "plugin" key
 * moves to "plugins" in the OpenCode 2 object form, options kept. With
 * `remove`, every such entry under either key is taken out instead. Also
 * renames session_link_* tool names and the old skill name anywhere in the
 * file. Returns the new text and a list of what changed.
 */
export function editConfig(text, paths, { remove = false } = {}) {
  const url = pathToFileURL(paths.pluginDir).href;
  const changes = [];
  const root = parseJsonc(text);
  const listOf = key => {
    const member = root.members.find(m => m.key === key);
    if (member && member.node.type !== 'array') fail(`The "${key}" setting in the opencode config is not a list.`);
    return member?.node ?? null;
  };
  const oursIn = list => (list?.items ?? []).map((item, index) => ({ item, index, spec: entrySpecNode(item) }))
    .filter(e => e.spec && classifySpec(e.spec.value, paths));
  const plural = n => `entr${n === 1 ? 'y' : 'ies'}`;
  const current = listOf('plugins');
  const legacy = listOf('plugin');
  const oursNew = oursIn(current);
  const oursOld = oursIn(legacy);
  const splices = [];
  const addToPlugins = entry => {
    if (current?.items.length) splices.push({ start: current.items.at(-1).end, end: current.items.at(-1).end, text: `, ${entry}` });
    else if (current) splices.push({ start: current.start, end: current.end, text: `[${entry}]` });
    else {
      const indent = detectIndent(text);
      const member = `"plugins": [${entry}]`;
      if (root.members.length) splices.push({ start: root.members[0].keyStart, end: root.members[0].keyStart, text: `${member},\n${indent}` });
      else splices.push({ start: root.start, end: root.end, text: `{\n${indent}${member}\n}` });
    }
  };
  if (remove) {
    const count = oursNew.length + oursOld.length;
    if (oursNew.length) splices.push(...removeItems(current, new Set(oursNew.map(e => e.index))));
    if (oursOld.length) splices.push(...removeItems(legacy, new Set(oursOld.map(e => e.index))));
    if (count) changes.push(`removed ${count} OpenCrew plugin ${plural(count)}`);
  } else {
    if (oursNew.length) {
      const keep = oursNew[0];
      if (keep.spec.value !== url) {
        splices.push({ start: keep.spec.start, end: keep.spec.end, text: JSON.stringify(url) });
        changes.push(classifySpec(keep.spec.value, paths) === 'legacy'
          ? 'pointed the opencode-session-link plugin entry at OpenCrew (options kept)'
          : 'updated the OpenCrew plugin entry path');
      }
      const extra = oursNew.slice(1);
      if (extra.length) {
        splices.push(...removeItems(current, new Set(extra.map(e => e.index))));
        changes.push(`removed ${extra.length} duplicate OpenCrew plugin ${plural(extra.length)}`);
      }
      if (oursOld.length) changes.push(`removed ${oursOld.length} older OpenCrew ${plural(oursOld.length)} from the "plugin" list`);
    } else if (oursOld.length) {
      const keep = oursOld[0];
      const options = entryOptionsNode(keep.item);
      addToPlugins(options
        ? `{ "package": ${JSON.stringify(url)}, "options": ${text.slice(options.start, options.end)} }`
        : JSON.stringify(url));
      changes.push(classifySpec(keep.spec.value, paths) === 'legacy'
        ? 'moved the opencode-session-link plugin entry from "plugin" to "plugins" and pointed it at OpenCrew (options kept)'
        : 'moved the OpenCrew plugin entry from "plugin" to "plugins" (options kept)');
      if (oursOld.length > 1) changes.push(`removed ${oursOld.length - 1} duplicate OpenCrew plugin ${plural(oursOld.length - 1)}`);
    } else {
      addToPlugins(JSON.stringify(url));
      changes.push('added the OpenCrew plugin entry');
    }
    if (oursOld.length) splices.push(...removeItems(legacy, new Set(oursOld.map(e => e.index))));
  }
  let next = applySplices(text, splices);
  if (!remove) {
    const renamed = next.replace(/\bsession_link_(?=[a-z])/g, 'opencrew_').replaceAll(LEGACY_SKILL_NAME, SKILL_NAME);
    if (renamed !== next) changes.push('renamed session_link_* tool names and the old skill name');
    next = renamed;
  }
  // The result must still parse and hold exactly the intended entries.
  const check = parseJsonc(next);
  const left = key => (check.members.find(m => m.key === key)?.node?.items ?? []).map(entrySpecNode).filter(s => s && classifySpec(s.value, paths));
  const leftNew = left('plugins');
  const leftOld = left('plugin');
  const ok = remove ? leftNew.length === 0 && leftOld.length === 0
    : leftNew.length === 1 && leftNew[0].value === url && leftOld.length === 0;
  if (!ok) fail('Internal error: the edited config did not come out as expected. Nothing was written.');
  return { text: next, changes };
}

// ---------- environment checks ----------

export function nodeVersionOk(version = process.versions.node) {
  const [major, minor] = version.split('.').map(Number);
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
}

// Best effort: OpenCode Desktop, the TUI or the server hold the mailbox and
// load the plugin once at startup, so they should be closed first.
export function openCodeProcesses() {
  try {
    if (process.platform === 'win32') {
      const out = spawnSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true }).stdout ?? '';
      return [...new Set(out.split(/\r?\n/).map(line => /^"([^"]+)"/.exec(line)?.[1]).filter(name => name && /^opencode/i.test(name)))];
    }
    const out = spawnSync('ps', ['-A', '-o', 'comm='], { encoding: 'utf8' }).stdout ?? '';
    return [...new Set(out.split('\n').map(s => path.basename(s.trim())).filter(name => /^opencode/i.test(name)))];
  } catch {
    return [];
  }
}

// ---------- file moves ----------

function stamp(now = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

function makeBackupDir(paths) {
  fs.mkdirSync(paths.backupsRoot, { recursive: true });
  let dir = path.join(paths.backupsRoot, stamp());
  if (exists(dir)) dir = `${dir}-${randomBytes(2).toString('hex')}`;
  fs.mkdirSync(dir);
  return dir;
}

// Windows refuses to rename or delete a file that another process holds
// open for a moment: the virus scanner reading the files the build just
// wrote, the search indexer, an Explorer window on the folder. That passes
// within seconds, so moves are retried for a while before the install gives
// up. Tests may lower the attempts.
const BUSY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
export const busyRetry = { attempts: process.platform === 'win32' ? 20 : 3, delayMs: 50 };

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function retryBusy(work) {
  for (let attempt = 1; ; attempt++) {
    try {
      return work();
    } catch (error) {
      if (attempt >= busyRetry.attempts || !BUSY_CODES.has(error?.code)) throw error;
      sleepSync(Math.min(1000, busyRetry.delayMs * attempt));
    }
  }
}

const rename = (from, to) => retryBusy(() => fs.renameSync(from, to));
const removeTree = target => fs.rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

function moveInto(source, backupDir, label) {
  const target = path.join(backupDir, label);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  rename(source, target);
  return target;
}

// Role agents are copied to <config>/agents. An existing file is replaced only
// while it still matches what the installed plugin shipped, so a copy the user
// edited (a model line, a prompt) is kept. A file of the same name that
// OpenCrew did not install is kept too.
const SHIPPED_AGENTS = fileURLToPath(new URL('../agents/', import.meta.url));

function planAgents(paths) {
  return ROLE_AGENTS.map(name => {
    const target = path.join(paths.agentsDir, name);
    if (!exists(target)) return { name, target, action: 'install' };
    const current = fs.readFileSync(target);
    if (current.equals(fs.readFileSync(path.join(SHIPPED_AGENTS, name)))) return { name, target, action: 'current' };
    const shipped = path.join(paths.pluginDir, 'agents', name);
    if (!exists(shipped)) return { name, target, action: 'kept' };
    const installed = fs.readFileSync(shipped);
    if (installed.equals(current)) return { name, target, action: 'update' };
    // Upgrading from a version that listed the role agents in the picker.
    const hide = /^mode:[ \t]*all[ \t]*\r?$/m.test(installed.toString('utf8'))
      && hiddenRoleAgent(current.toString('utf8'), fs.readFileSync(path.join(SHIPPED_AGENTS, name), 'utf8')) !== null;
    return { name, target, action: hide ? 'hide' : 'kept' };
  });
}

// Role agents used to ship as `mode: all`, which lists them in the Build/Plan
// agent picker. They now ship as `mode: subagent`. On the upgrade from such a
// version, an edited copy keeps its edits and gets only that one line
// changed, and only while it is still OpenCrew's (same description line);
// otherwise null. Later installs leave a mode the person chose alone.
function hiddenRoleAgent(text, shippedText) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  const description = /^description:.*$/m.exec(shippedText)?.[0];
  if (!front || !description || !front[1].split(/\r?\n/).includes(description)) return null;
  const changed = front[1].replace(/^mode:[ \t]*all[ \t]*(\r?)$/m, 'mode: subagent$1');
  const start = text.indexOf('\n') + 1;
  return changed === front[1] ? null : text.slice(0, start) + changed + text.slice(start + front[1].length);
}

// The mailbox copy in the backup. SQLite writes it as one consistent file,
// even while OpenCode is still writing the mailbox (install --force). Copying
// mailbox.db and its WAL one after the other could catch them mid-write. A
// plain file copy is the fallback if SQLite cannot read it.
function backupMailbox(dir, copyDir) {
  const snapshot = path.join(copyDir, 'mailbox.db');
  try {
    const db = new DatabaseSync(path.join(dir, 'mailbox.db'), { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      db.prepare('VACUUM INTO ?').run(snapshot);
    } finally {
      db.close();
    }
    return 'snapshot';
  } catch {
    fs.rmSync(snapshot, { force: true });
    for (const name of MAILBOX_FILES) if (exists(path.join(dir, name))) fs.copyFileSync(path.join(dir, name), path.join(copyDir, name));
    return 'files';
  }
}

function writeAtomic(file, text) {
  const temp = `${file}.opencrew-${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temp, text, { flag: 'wx' });
  try {
    rename(temp, file);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* keep the original error */ }
    throw error;
  }
}

function findConfig(paths) {
  const found = CONFIG_NAMES.map(name => path.join(paths.configRoot, name)).filter(exists);
  if (found.length <= 1) return found[0] ?? null;
  // Both exist: use the one that already loads OpenCrew, else opencode.json.
  for (const file of found) {
    try {
      const value = plainValue(fs.readFileSync(file, 'utf8'));
      if (plainPluginEntries(value).some(e => classifySpec(plainEntrySpec(e), paths))) return file;
    } catch { /* fall through */ }
  }
  return path.join(paths.configRoot, 'opencode.json');
}

// ---------- commands ----------

/**
 * Plan (and unless dryRun, perform) an install or upgrade. Returns a report.
 * `running` lists OpenCode processes; install refuses while any is open
 * unless `force` is set.
 */
export function install({ home, env = process.env, dryRun = false, force = false, running = openCodeProcesses(), log = () => {} } = {}) {
  if (!nodeVersionOk()) fail(`OpenCrew needs Node.js ${MIN_NODE.join('.')} or newer; this is ${process.versions.node}.`);
  const paths = installPaths({ home, env });
  if (running.length && !force) {
    fail(`Close OpenCode first (running: ${running.join(', ')}). It loads plugins only at startup and keeps the mailbox open. Use --force to install anyway.`);
  }
  const mailbox = mailboxPlan(paths);
  const configFile = findConfig(paths) ?? path.join(paths.configRoot, 'opencode.json');
  const configText = exists(configFile) ? fs.readFileSync(configFile, 'utf8') : null;
  const config = editConfig(configText ?? '{\n  "$schema": "https://opencode.ai/config.json"\n}\n', paths);
  const report = {
    dryRun,
    pluginDir: paths.pluginDir,
    upgrade: exists(paths.pluginDir) ? 'opencrew' : exists(paths.legacyPluginDir) ? LEGACY_PLUGIN_ID : null,
    skill: path.join(paths.skillDir, 'SKILL.md'),
    skills: paths.skillDirs.map(dir => path.join(dir, 'SKILL.md')),
    config: configFile,
    configChanges: configText === null ? ['created the config with the OpenCrew plugin entry'] : config.changes,
    mailbox,
    agents: planAgents(paths).map(({ name, target, action }) => ({ name, target, action })),
    backupDir: null,
    moved: [],
    version: null,
  };
  if (dryRun) return report;

  fs.mkdirSync(paths.pluginsRoot, { recursive: true });
  const staging = path.join(paths.configRoot, `.opencrew-install-${randomBytes(4).toString('hex')}`);
  let built;
  try {
    built = buildOpenCrew(staging);
  } catch (error) {
    try { removeTree(staging); } catch { /* keep the build error */ }
    throw error;
  }
  report.version = built.manifest.version;
  let backupDir;
  try {
    backupDir = makeBackupDir(paths);
  } catch (error) {
    try { removeTree(staging); } catch { /* keep the original error */ }
    throw error;
  }
  report.backupDir = backupDir;
  const record = { at: new Date().toISOString(), version: built.manifest.version, moved: [], mailboxCopy: null, config: null };
  const saveRecord = () => fs.writeFileSync(path.join(backupDir, 'install-record.json'), `${JSON.stringify(record, null, 2)}\n`);
  // Each change pushes the step that takes it back. If the install stops part
  // way, they run newest first, so the previous install is left as it was
  // instead of a config that points at a plugin folder that is not there.
  const undo = [];
  try {
    if (mailbox.state === 'existing') {
      const copyDir = path.join(backupDir, 'mailbox');
      fs.mkdirSync(copyDir);
      record.mailboxCopy = { from: mailbox.dir, to: copyDir, how: backupMailbox(mailbox.dir, copyDir) };
    }
    for (const [dir, label] of [[paths.pluginDir, 'plugins/opencrew'], [paths.legacyPluginDir, `plugins/${LEGACY_PLUGIN_ID}`],
      ...skillEntries(paths), [paths.legacySkillDir, `skills/${LEGACY_SKILL_NAME}`]]) {
      if (!exists(dir)) continue;
      const to = moveInto(dir, backupDir, label);
      undo.push(() => rename(to, dir));
      record.moved.push({ from: dir, to });
      saveRecord();
    }
    rename(staging, paths.pluginDir);
    undo.push(() => removeTree(paths.pluginDir));
    // Copy each whole skill folder: SKILL.md links reference files beside it.
    fs.mkdirSync(path.dirname(paths.skillDir), { recursive: true });
    SKILLS.forEach((name, i) => {
      undo.push(() => removeTree(paths.skillDirs[i]));
      fs.cpSync(path.join(paths.pluginDir, 'skills', name), paths.skillDirs[i], { recursive: true });
    });
    for (const agent of report.agents) {
      if (agent.action === 'current' || agent.action === 'kept') continue;
      if (agent.action === 'hide') {
        const text = fs.readFileSync(agent.target, 'utf8');
        const hidden = hiddenRoleAgent(text, fs.readFileSync(path.join(paths.pluginDir, 'agents', agent.name), 'utf8'));
        fs.mkdirSync(path.join(backupDir, 'agents'), { recursive: true });
        fs.copyFileSync(agent.target, path.join(backupDir, 'agents', agent.name));
        record.moved.push({ from: agent.target, to: path.join(backupDir, 'agents', agent.name) });
        saveRecord();
        if (hidden !== null) {
          writeAtomic(agent.target, hidden);
          undo.push(() => writeAtomic(agent.target, text));
        }
        continue;
      }
      if (agent.action === 'update') {
        const to = moveInto(agent.target, backupDir, `agents/${agent.name}`);
        undo.push(() => rename(to, agent.target));
        record.moved.push({ from: agent.target, to });
        saveRecord();
      }
      fs.mkdirSync(paths.agentsDir, { recursive: true });
      undo.push(() => fs.rmSync(agent.target, { force: true }));
      fs.copyFileSync(path.join(paths.pluginDir, 'agents', agent.name), agent.target);
    }
    if (configText !== null) {
      fs.copyFileSync(configFile, path.join(backupDir, path.basename(configFile)));
      record.config = { file: configFile, backup: path.join(backupDir, path.basename(configFile)) };
    } else {
      record.config = { file: configFile, backup: null };
    }
    if (config.text !== configText) {
      writeAtomic(configFile, config.text);
      undo.push(() => configText === null ? fs.rmSync(configFile, { force: true }) : writeAtomic(configFile, configText));
    }
    saveRecord();
  } catch (error) {
    try { removeTree(staging); } catch { /* keep the original error */ }
    const stuck = [];
    for (const step of undo.reverse()) {
      try { step(); } catch (undoError) { stuck.push(undoError.message); }
    }
    record.failed = { error: error.message, rolledBack: stuck.length === 0, undoErrors: stuck };
    try { saveRecord(); } catch { /* the message below still says where things are */ }
    const busy = BUSY_CODES.has(error?.code)
      ? ' A file was in use: close OpenCode and any window or editor open on that folder, then run install again.' : '';
    throw new InstallError(stuck.length
      ? `Install stopped part way: ${error.message}.${busy} Some changes could not be taken back (${stuck.join('; ')}). Everything that was replaced is in ${backupDir} (see install-record.json).`
      : `Install stopped part way: ${error.message}.${busy} Your previous setup was put back as it was; copies are in ${backupDir}.`);
  }
  report.moved = record.moved;
  log(report);
  return report;
}

export function uninstall({ home, env = process.env, force = false, running = openCodeProcesses() } = {}) {
  const paths = installPaths({ home, env });
  if (running.length && !force) fail(`Close OpenCode first (running: ${running.join(', ')}). Use --force to continue anyway.`);
  const backupDir = makeBackupDir(paths);
  const moved = [];
  // Role agents go only while unchanged from what the plugin shipped.
  for (const name of ROLE_AGENTS) {
    const target = path.join(paths.agentsDir, name), shipped = path.join(paths.pluginDir, 'agents', name);
    if (exists(target) && exists(shipped) && fs.readFileSync(target).equals(fs.readFileSync(shipped))) {
      moved.push({ from: target, to: moveInto(target, backupDir, `agents/${name}`) });
    }
  }
  for (const [dir, label] of [[paths.pluginDir, 'plugins/opencrew'], ...skillEntries(paths)]) {
    if (exists(dir)) moved.push({ from: dir, to: moveInto(dir, backupDir, label) });
  }
  const configFile = findConfig(paths);
  let configChanges = [];
  if (configFile) {
    const text = fs.readFileSync(configFile, 'utf8');
    const edited = editConfig(text, paths, { remove: true });
    if (edited.text !== text) {
      fs.copyFileSync(configFile, path.join(backupDir, path.basename(configFile)));
      writeAtomic(configFile, edited.text);
    }
    configChanges = edited.changes;
  }
  fs.writeFileSync(path.join(backupDir, 'uninstall-record.json'), `${JSON.stringify({ at: new Date().toISOString(), moved, config: configFile }, null, 2)}\n`);
  return { backupDir, moved, config: configFile, configChanges, mailboxKept: mailboxPlan(paths).dir };
}

export function status({ home, env = process.env } = {}) {
  const paths = installPaths({ home, env });
  let version = null, profile = null;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(paths.pluginDir, 'opencrew-manifest.json'), 'utf8'));
    ({ version, profile } = manifest);
  } catch { /* not installed */ }
  const configFile = findConfig(paths);
  let entry = null;
  if (configFile) {
    try {
      const value = plainValue(fs.readFileSync(configFile, 'utf8'));
      entry = plainPluginEntries(value).find(e => classifySpec(plainEntrySpec(e), paths)) ?? null;
    } catch (error) { entry = `unreadable: ${error.message}`; }
  }
  let mailbox;
  try { mailbox = mailboxPlan(paths); } catch (error) { mailbox = { error: error.message }; }
  return {
    installed: version !== null, version, profile, pluginDir: paths.pluginDir, config: configFile, configEntry: entry,
    legacyPluginPresent: exists(paths.legacyPluginDir), skillInstalled: paths.skillDirs.every(dir => exists(path.join(dir, 'SKILL.md'))),
    agents: ROLE_AGENTS.filter(name => exists(path.join(paths.agentsDir, name))).map(name => name.replace(/\.md$/, '')), mailbox,
  };
}

export async function runs(action, { home, env = process.env } = {}) {
  if (!['status', 'pause', 'resume'].includes(action)) fail('Use: runs status|pause|resume');
  const plan = mailboxPlan(installPaths({ home, env }));
  if (plan.state !== 'existing') fail(`No mailbox yet at ${plan.dir}. Start OpenCode once with OpenCrew installed, then try again.`);
  const { DatabaseSync } = await import('node:sqlite');
  const { makeRunMode } = await import('../src/messaging/run-mode.js');
  const db = new DatabaseSync(path.join(plan.dir, 'mailbox.db'), { readOnly: action === 'status' });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const mode = makeRunMode(db);
    const before = mode.read();
    if (action === 'status') return { mailbox: plan.dir, mode: before.mode };
    const target = action === 'pause' ? 'paused' : 'active';
    if (before.mode === target) return { mailbox: plan.dir, mode: target, changed: false };
    const after = mode.set(target, { expectedEpoch: before.epoch });
    return { mailbox: plan.dir, mode: after.mode, changed: true };
  } catch (error) {
    if (error?.code === 'RUN_MODE_NOT_INITIALIZED') fail('The mailbox has no run settings yet. Start OpenCode once with OpenCrew installed, then try again.');
    throw error;
  } finally {
    db.close();
  }
}

// ---------- CLI ----------

function printInstall(report) {
  const lines = [];
  lines.push(report.dryRun ? 'Dry run: nothing was changed.' : `Installed OpenCrew ${report.version}.`);
  if (report.upgrade) lines.push(`  Upgrade from: ${report.upgrade}`);
  lines.push(`  Plugin: ${report.pluginDir}`);
  lines.push(`  Skills: ${(report.skills ?? [report.skill]).join(', ')}`);
  const agentWord = { install: 'added', update: 'updated', current: 'up to date', kept: 'kept your edited copy', hide: 'kept your edits, hidden from the agent picker' };
  lines.push(`  Agents: ${report.agents.map(a => `${a.name.replace(/\.md$/, '')} (${agentWord[a.action]})`).join(', ')}`);
  lines.push(`  Config: ${report.config}${report.configChanges.length ? ` (${report.configChanges.join('; ')})` : ' (already up to date)'}`);
  lines.push(`  Mailbox: ${report.mailbox.dir} (${report.mailbox.state === 'new' ? 'created on first start' : 'existing, kept in place'})`);
  if (report.backupDir) lines.push(`  Backups: ${report.backupDir}`);
  if (!report.dryRun) lines.push('', 'Start OpenCode, open a session and ask it to call opencrew_list. Open the OpenCrew panel from the side panel menu.');
  return lines.join('\n');
}

export function packageVersion() {
  return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
}

export async function main(argv, { name = 'node scripts/install.mjs' } = {}) {
  const args = argv.filter(a => !a.startsWith('--'));
  const flags = new Set(argv.filter(a => a.startsWith('--')));
  if (flags.has('--version') && !args.length) { console.log(packageVersion()); return; }
  for (const flag of flags) if (!['--dry-run', '--force', '--json'].includes(flag)) fail(`Unknown option ${flag}.`);
  const command = args[0] ?? 'install';
  const json = flags.has('--json');
  const out = value => console.log(json || typeof value !== 'string' ? JSON.stringify(value, null, 2) : value);
  if (command === 'install' && args.length <= 1) {
    const report = install({ dryRun: flags.has('--dry-run'), force: flags.has('--force') });
    out(json ? report : printInstall(report));
  } else if (command === 'uninstall' && args.length === 1) {
    const report = uninstall({ force: flags.has('--force') });
    out(json ? report : `Removed OpenCrew. The plugin, the skills and any role agents you had not changed were moved to ${report.backupDir}. The mailbox was kept at ${report.mailboxKept}.`);
  } else if (command === 'status' && args.length === 1) {
    out(status());
  } else if (command === 'runs' && args.length === 2) {
    out(await runs(args[1]));
  } else {
    fail(`Usage: ${name} [install [--dry-run] [--force] | status | uninstall [--force] | runs status|pause|resume] [--json] | --version`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof InstallError ? error.message : error?.stack ?? String(error));
    process.exitCode = 1;
  });
}

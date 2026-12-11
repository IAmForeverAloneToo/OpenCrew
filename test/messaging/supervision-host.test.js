import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { buildSessionCrew } from '../../scripts/build-session-crew.mjs';
import { readCrewPanelViaRenderer } from '../../scripts/session-crew-native-gui-route.mjs';
import { readStageOptIn, STAGE_OPT_IN_FILE } from '../../src/messaging/supervision/host.js';

function stage(t) {
  const base = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : join(tmpdir(), 'opencode');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(join(base, 'crew-supervisor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('opt-in is exact to the session, directory, project and physical mailbox, and cannot use an alias', t => {
  const dir = stage(t), dbFile = join(dir, 'mailbox.db');
  const marker = join(dir, STAGE_OPT_IN_FILE);
  const scope = { directory: dir, project: { id: 'synthetic' } };
  assert.equal(readStageOptIn(dir, scope), null);
  fs.writeFileSync(dbFile, 'stage identity sentinel');
  const id = fs.lstatSync(dbFile, { bigint: true });
  const correct = { version: 1, manager: 'ses_operator_bound', runID: 'run_exact', directory: dir, projectID: 'synthetic',
    mailboxIdentity: { dev: String(id.dev), ino: String(id.ino) } };
  const write = value => fs.writeFileSync(marker, JSON.stringify(value));
  write(correct);
  const accepted = readStageOptIn(dir, scope);
  assert(accepted && accepted.manager === correct.manager && accepted.runID === correct.runID);
  assert.equal(readStageOptIn(dir, { ...scope, directory: join(dir, 'other') }), null);
  assert.equal(readStageOptIn(dir, { ...scope, project: { id: 'other' } }), null);
  write({ ...correct, actor: 'forged' }); assert.equal(readStageOptIn(dir, scope), null);
  write({ ...correct, mailboxIdentity: { dev: id.dev.toString(), ino: String(id.ino + 1n) } });
  assert.equal(readStageOptIn(dir, scope), null);
  write(correct); fs.linkSync(marker, join(dir, 'linked-permit.json'));
  assert.equal(readStageOptIn(dir, scope), null);
  fs.unlinkSync(join(dir, 'linked-permit.json'));
  fs.renameSync(dbFile, dbFile + '.original'); fs.writeFileSync(dbFile, 'stage identity sentinel');
  assert.equal(readStageOptIn(dir, scope), null);
});

test('the wrapped stage package is not installed by ordinary builds and refuses an inappropriate DB before setup', async t => {
  const dir = stage(t), built = buildSessionCrew(join(dir, 'wrapped'), { supervisionStage: true });
  const release = buildSessionCrew(join(dir, 'regular'), { activation: true });
  assert.equal(built.manifest.profile, 'supervision-stage');
  assert(built.manifest.files.some(f => f.path === 'dist/supervision/host.js'));
  assert(!release.manifest.files.some(f => f.path.startsWith('dist/supervision/')));
  assert.throws(() => buildSessionCrew(join(dir, 'not-allowed'), { supervisionStage: true, activation: true }), /incompatible/);
  const before = process.env.SESSION_LINK_DATA_DIR;
  process.env.SESSION_LINK_DATA_DIR = join(dir, 'inappropriate-mailbox');
  try {
    const plugin = (await import(pathToFileURL(join(built.directory, 'index.js')).href)).default;
    await assert.rejects(plugin.setup({}), /No mailbox was opened/);
    assert(!fs.existsSync(process.env.SESSION_LINK_DATA_DIR));
  } finally {
    if (before === undefined) delete process.env.SESSION_LINK_DATA_DIR; else process.env.SESSION_LINK_DATA_DIR = before;
  }
});

test('the hosted renderer test waits for true asynchronous replies and shows only the selected run view', async t => {
  const dir = stage(t);
  const { directory } = buildSessionCrew(join(dir, 'gui'), { supervisionStage: true });
  const code = fs.readFileSync(join(directory, 'gui-experimental.cjs'), 'utf8');
  const manager = 'ses_operator_bound';
  const text = 'Supervisor history: Ready for your decision. No approval was recorded.';
  const dom = await readCrewPanelViaRenderer({ code, pluginID: 'opencode-session-link', session: { id: manager, location: { directory: dir } },
    view: 'runs', expectedMethod: 'crewRunPage', targetInput: { manager, limit: 10 }, async request(input, options, method) {
      assert.equal(input.manager, manager);
      assert.equal(options.location.directory, dir);
      if (method === 'crewRunPage') { await delay(100); return { status: 'ok', runs: [], notes: [text] }; }
      // The earlier view arrives late. It cannot replace the selected view's notes.
      await delay(150); return { status: 'ok', rows: [], notes: ['STALE ATTENTION'] };
    } });
  await delay(100);
  const find = root => root.attrs['data-crew-notes'] === 'present' ? root : root.children.map(find).find(Boolean);
  assert.equal(find(dom)?.textContent, text);
});

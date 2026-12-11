import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createPlaybookLibrary } from '../../src/messaging/playbooks/library.js';
import { normalizeTeam, normalizeWorkflow } from '../../src/messaging/playbooks/definitions.js';
import { TMP_ROOT } from '../helpers.js';

const manager = { sessionID: 'ses_playbook_owner' };
const stranger = { sessionID: 'ses_other_playbook_manager' };
const team = () => ({ label: 'Design team', roles: [
  { id: 'author', agent: 'general', model: { providerID: 'fixture-provider', id: 'writing-model', effort: 'high' } },
  { id: 'reviewer', agent: 'general' },
] });
const task = (id, role, dependsOn, kind = 'work') => ({ id, role, dependsOn, kind,
  instructions: `Write a fictional ${id}.\nKeep this line intact.`, output: { kind: 'text', label: `${id} output` } });
const workflow = () => ({ label: 'Independent design review', acceptance: 'human', steps: [
  task('review', 'reviewer', ['outline', 'proposal'], 'review'), task('outline', 'author', []),
  task('deliver', 'author', ['review']), task('proposal', 'author', []),
] });
const save = (lib, kind, id, definition, expectedRevision = 0, call = manager) =>
  lib.save({ kind, id, definition, expectedRevision }, call);

test('synthetic definition proxies and multiline labels are rejected without evaluating traps', () => {
  let traps = 0;
  const guard = new Proxy(team(), { getPrototypeOf() { traps++; return Object.prototype; } });
  const roles = new Proxy(team().roles, { get(target, key) { traps++; return Reflect.get(target, key); } });
  assert.throws(() => normalizeTeam(guard), /plain/);
  assert.throws(() => normalizeTeam({ ...team(), roles }), /plain/);
  assert.equal(traps, 0);
  assert.throws(() => normalizeTeam({ ...team(), label: 'Design team\n' }), /single line/);
  const empty = workflow();
  empty.steps[0].instructions = '';
  assert.throws(() => normalizeWorkflow(empty), /empty/);
});

function harness(t) {
  const base = TMP_ROOT;
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'crew-playbook-independent-'));
  const file = join(dir, 'private-playbooks.db');
  const scopes = new Map([[manager.sessionID, 'project-one'], [stranger.sessionID, 'project-one']]);
  let db;
  const open = (initialize, resolveScope = call => scopes.has(call.sessionID)
    ? { manager: call.sessionID, projectID: scopes.get(call.sessionID) } : null) => {
    db?.close();
    db = new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout = 3000; PRAGMA journal_mode=WAL;');
    return createPlaybookLibrary({ db, initialize, resolveScope });
  };
  t.after(() => { db?.close(); rmSync(dir, { recursive: true, force: true }); });
  return { open, file, scopes, db: () => db };
}

test('an exact-looking but inert update trigger is not eligible for use', t => {
  const h = harness(t);
  h.open(true);
  h.db().exec(`DROP TRIGGER main.crew_playbook_revisions_immutable_update;
    CREATE TRIGGER main.crew_playbook_revisions_immutable_update
    BEFORE UPDATE ON crew_playbook_revisions WHEN 0
    BEGIN SELECT RAISE(ABORT, 'crew playbook revisions are immutable'); END;`);
  assert.throws(() => h.open(false), { code: 'PLAYBOOK_SCHEMA_INVALID' });
  const sql = h.db().prepare("SELECT sql FROM main.sqlite_schema WHERE name='crew_playbook_revisions_immutable_update'").get().sql;
  assert.match(sql, /WHEN 0/);
});

test('a same-name TEMP table cannot substitute another definition or receive a saved revision', async t => {
  const h = harness(t), lib = h.open(true);
  const original = await save(lib, 'team', 'authors', team());
  const db = h.db();
  db.exec('CREATE TEMP TABLE crew_playbook_revisions AS SELECT * FROM main.crew_playbook_revisions WHERE 0;');
  assert.equal((await lib.read({ kind: 'team', id: 'authors' }, manager))?.digest, original.digest);
  await save(lib, 'team', 'editors', team());
  assert.equal(db.prepare('SELECT count(*) n FROM main.crew_playbook_revisions').get().n, 2);
  assert.equal(db.prepare('SELECT count(*) n FROM temp.crew_playbook_revisions').get().n, 0);
});

test('the same pinned scoped plan is reproducible after later edits and a real SQLite reopen', async t => {
  const h = harness(t), lib = h.open(true);
  const originalTeam = await save(lib, 'team', 'designers', team());
  const originalWorkflow = await save(lib, 'workflow', 'critique', workflow());
  const request = { team: { id: 'designers', revision: 1 }, workflow: { id: 'critique', revision: 1 } };
  const first = await lib.plan(request, manager);
  assert.deepEqual(first.stepOrder, ['outline', 'proposal', 'review', 'deliver']);
  assert.deepEqual(first.team, { id: 'designers', revision: 1, digest: originalTeam.digest });
  assert.deepEqual(first.workflow, { id: 'critique', revision: 1, digest: originalWorkflow.digest });
  const reducedTeam = { ...team(), roles: [team().roles[0]] };
  const latest = await save(lib, 'team', 'designers', reducedTeam, 1);
  assert.notEqual(latest.digest, originalTeam.digest);
  await assert.rejects(save(lib, 'team', 'designers', reducedTeam, 1));
  const repeat = await save(lib, 'team', 'designers', reducedTeam, 2);
  assert.equal(repeat.revision, 2);
  assert.equal(repeat.digest, latest.digest);

  const restarted = h.open(false);
  assert.deepEqual(await restarted.plan(request, manager), first);
  await assert.rejects(restarted.plan({ ...request, team: { id: 'designers', revision: 2 } }, manager));
  assert.equal(await restarted.plan({ ...request, workflow: { id: 'critique', revision: 2 } }, manager), null);
  assert.equal(await restarted.plan(request, stranger), null);
  h.scopes.set(manager.sessionID, 'project-two');
  assert.equal(await restarted.plan(request, manager), null);
  assert.equal(await restarted.read({ kind: 'team', id: 'designers', revision: 1 }, manager), null);
  assert.deepEqual((await restarted.list({ kind: 'workflow' }, manager)).items, []);
  h.scopes.set(manager.sessionID, 'project-one');
  const old = await restarted.read({ kind: 'workflow', id: 'critique', revision: 1 }, manager);
  assert.deepEqual(old.definition.steps.map(s => s.instructions), workflow().steps.map(s => s.instructions));
  assert.ok(Object.isFrozen(old.definition.steps));
  assert.equal(h.db().prepare("SELECT count(*) n FROM sqlite_schema WHERE type='table' AND name IN ('mail','workers','assignments','crew_runs')").get().n, 0);
  assert.equal(h.db().prepare('PRAGMA user_version').get().user_version, 0);
});

test('a pending scope lookup cannot turn an already-validated team save into a different write', async t => {
  const h = harness(t), started = Promise.withResolvers(), release = Promise.withResolvers();
  const lib = h.open(true, async call => {
    const { sessionID } = call;
    started.resolve();
    await release.promise;
    return { manager: sessionID, projectID: 'project-one' };
  });
  const input = { kind: 'team', id: 'original', expectedRevision: 0, definition: team() };
  const operation = lib.save(input, manager);
  await Promise.race([started.promise, operation.then(() => assert.fail('Save finished without resolving the trusted scope.'))]);
  input.id = 'swapped';
  input.expectedRevision = 99;
  input.definition.label = 'Swapped after request start';
  input.definition.roles[0].model.effort = 'low';
  release.resolve();
  assert.equal((await operation).id, 'original');
  assert.deepEqual((await lib.read({ kind: 'team', id: 'original' }, manager)).definition, team());
  assert.equal(await lib.read({ kind: 'team', id: 'swapped' }, manager), null);
});

test('two contenders for the same revision produce one winner; listing exposes only metadata', async t => {
  const h = harness(t), lib = h.open(true);
  const connection = new DatabaseSync(h.file);
  let results;
  try {
    const peer = createPlaybookLibrary({ db: connection, resolveScope: ({ sessionID }) => ({ manager: sessionID, projectID: 'project-one' }) });
    results = await Promise.allSettled([
      save(lib, 'team', 'alpha', { ...team(), label: 'First contender' }),
      save(peer, 'team', 'alpha', { ...team(), label: 'Second contender' }),
    ]);
  } finally {
    connection.close();
  }
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'PLAYBOOK_REVISION_CONFLICT');
  const stored = await lib.read({ kind: 'team', id: 'alpha' }, manager);
  assert.equal(stored.revision, 1);
  assert.ok(['First contender', 'Second contender'].includes(stored.definition.label));
  await save(lib, 'team', 'omega', team());
  await save(lib, 'team', 'aardvark', team(), 0, stranger);
  const page = await lib.list({ kind: 'team', limit: 1 }, manager);
  assert.deepEqual(page.items.map(r => r.id), ['alpha']);
  assert.equal(page.nextAfter, 'alpha');
  assert(!Object.hasOwn(page.items[0], 'definition'));
  assert(!JSON.stringify(page).includes('writing-model'));
  const second = await lib.list({ kind: 'team', limit: 1, after: page.nextAfter }, manager);
  assert.deepEqual(second.items.map(r => r.id), ['omega']);
  assert.equal(second.nextAfter, null);
  await assert.rejects(lib.read({ kind: 'team', id: 'alpha', manager: manager.sessionID }, stranger));
});

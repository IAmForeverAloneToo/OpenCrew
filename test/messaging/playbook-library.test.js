// Synthetic contract tests for the scoped Session Crew playbook library.
// No live mailbox, plugin, host, credential or user data is used. Every
// fixture is a unique SQLite file under the approved local temp directory.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createPlaybookLibrary } from '../../src/messaging/playbooks/library.js';

const BASE = join(process.env.LOCALAPPDATA ?? process.env.TEMP, 'Temp', 'opencode');
const TABLE = 'crew_playbook_revisions';
const TRIGGER_UPDATE = 'crew_playbook_revisions_immutable_update';
const MANAGER = 'ses_playbook_manager';
const STRANGER = 'ses_playbook_stranger';
const managerCall = Object.freeze({ sessionID: MANAGER });
const strangerCall = Object.freeze({ sessionID: STRANGER });

const team = (label = 'Design team') => ({
  label,
  roles: [
    { id: 'author', agent: 'general', model: { providerID: 'fixture-provider', id: 'writing-model', effort: 'high' } },
    { id: 'reviewer', agent: 'general' },
  ],
});
const step = (id, role, dependsOn, kind = 'work') => ({
  id, role, dependsOn, kind,
  instructions: `Write a fictional ${id}.\nKeep this line intact.`,
  output: { kind: 'text', label: `${id} output` },
});
const workflow = (label = 'Independent design review') => ({
  label,
  acceptance: 'human',
  steps: [
    step('review', 'reviewer', ['outline', 'proposal'], 'review'),
    step('outline', 'author', []),
    step('deliver', 'author', ['review']),
    step('proposal', 'author', []),
  ],
});

const code = expected => error => error?.code === expected;
const sha256 = value => createHash('sha256').update(value, 'utf8').digest('hex');

function tempDir(label) {
  mkdirSync(BASE, { recursive: true });
  return mkdtempSync(join(BASE, `crew-playbook-library-${label}-`));
}

function openDatabase(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL;');
  return db;
}

function cleanupDirectory(t, dir, getDb) {
  t.after(async () => {
    try { getDb()?.close(); } catch { /* already closed */ }
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try { rmSync(dir, { recursive: true, force: true }); return; }
      catch { await new Promise(resolve => setTimeout(resolve, 50)); }
    }
  });
}

function resolverFor(scopes, state) {
  return async call => {
    state.calls += 1;
    if (state.override) return state.override(call);
    const projectID = scopes.get(call.sessionID);
    return projectID ? { manager: call.sessionID, projectID } : null;
  };
}

function harness(t, label, { resolveScope } = {}) {
  const dir = tempDir(label);
  const file = join(dir, 'playbooks.db');
  const scopes = new Map([[MANAGER, 'project-one'], [STRANGER, 'project-one']]);
  const state = { calls: 0, override: null, db: null, lib: null };
  const trusted = resolveScope ?? resolverFor(scopes, state);
  const open = initialize => {
    try { state.db?.close(); } catch { /* replaced */ }
    state.db = openDatabase(file);
    state.lib = createPlaybookLibrary({ db: state.db, resolveScope: trusted, initialize });
    return state.lib;
  };
  open(true);
  cleanupDirectory(t, dir, () => state.db);

  const save = (kind, id, definition, expectedRevision = 0, call = managerCall) =>
    state.lib.save({ kind, id, definition, expectedRevision }, call);
  const read = (kind, id, revision, call = managerCall) =>
    state.lib.read({ kind, id, ...(revision === undefined ? {} : { revision }) }, call);
  const list = (kind, options = {}, call = managerCall) =>
    state.lib.list({ kind, ...options }, call);
  const plan = (teamRef, workflowRef, call = managerCall) =>
    state.lib.plan({ team: teamRef, workflow: workflowRef }, call);
  const receipt = (kind, id) => state.db.prepare(
    `SELECT * FROM ${TABLE} WHERE kind=? AND id=? ORDER BY revision DESC LIMIT 1`
  ).get(kind, id) ?? null;
  const rowCount = () => Number(state.db.prepare(`SELECT COUNT(*) n FROM ${TABLE}`).get().n);

  return {
    dir, file, scopes, state, open, save, read, list, plan, receipt, rowCount, resolveScope: trusted,
    get db() { return state.db; },
    get lib() { return state.lib; },
  };
}

function rawDatabase(t, label) {
  const dir = tempDir(label);
  const file = join(dir, 'playbooks.db');
  const state = { db: openDatabase(file) };
  cleanupDirectory(t, dir, () => state.db);
  return {
    dir,
    file,
    scopes: new Map([[MANAGER, 'project-one']]),
    state,
    get db() { return state.db; },
    resolveScope: async call => ({ manager: call.sessionID, projectID: 'project-one' }),
  };
}

function dropTriggers(db) {
  const triggers = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name=? ORDER BY name`
  ).all(TABLE);
  for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name.replaceAll('"', '""')}"`);
  return triggers.map(trigger => trigger.name);
}

test('schema initialization is explicit and never repairs empty, partial or extra-column storage', t => {
  const empty = rawDatabase(t, 'empty');
  assert.throws(
    () => createPlaybookLibrary({ db: empty.db, initialize: false, resolveScope: empty.resolveScope }),
    code('PLAYBOOK_NOT_INITIALIZED'),
  );
  assert.equal(empty.db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(TABLE), undefined,
    'initialize=false must not create the table');
  assert.equal(empty.db.prepare('PRAGMA user_version').get().user_version, 0);

  const lib = createPlaybookLibrary({ db: empty.db, initialize: true, resolveScope: empty.resolveScope });
  assert.deepEqual(Object.keys(lib).sort(), ['list', 'plan', 'planForRun', 'read', 'save']);
  assert.ok(Object.isFrozen(lib));
  assert.equal(empty.db.prepare("SELECT type FROM sqlite_master WHERE name=?").get(TABLE).type, 'table');
  assert.equal(empty.db.prepare(
    "SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND tbl_name=?"
  ).get(TABLE).n, 2);
  assert.equal(empty.db.prepare(
    "SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name IN ('mail','workers','assignments','crew_runs')"
  ).get().n, 0);
  assert.equal(empty.db.prepare('PRAGMA user_version').get().user_version, 0);
  assert.doesNotThrow(() => createPlaybookLibrary({ db: empty.db, initialize: false, resolveScope: empty.resolveScope }));

  dropTriggers(empty.db);
  assert.throws(
    () => createPlaybookLibrary({ db: empty.db, initialize: false, resolveScope: empty.resolveScope }),
    code('PLAYBOOK_SCHEMA_INVALID'),
  );
  assert.throws(
    () => createPlaybookLibrary({ db: empty.db, initialize: true, resolveScope: empty.resolveScope }),
    code('PLAYBOOK_SCHEMA_INVALID'),
  );
  assert.equal(empty.db.prepare(
    "SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND tbl_name=?"
  ).get(TABLE).n, 0, 'explicit initialize did not silently recreate a missing trigger');

  const partial = rawDatabase(t, 'partial');
  partial.db.exec(`CREATE TABLE ${TABLE} (id TEXT)`);
  assert.throws(
    () => createPlaybookLibrary({ db: partial.db, initialize: true, resolveScope: partial.resolveScope }),
    code('PLAYBOOK_SCHEMA_INVALID'),
  );
  assert.deepEqual(partial.db.prepare(`PRAGMA table_info(${TABLE})`).all().map(row => row.name), ['id'],
    'a partial table was not widened or replaced');

  const extra = rawDatabase(t, 'extra');
  createPlaybookLibrary({ db: extra.db, initialize: true, resolveScope: extra.resolveScope });
  extra.db.exec(`ALTER TABLE ${TABLE} ADD COLUMN extra TEXT`);
  assert.throws(
    () => createPlaybookLibrary({ db: extra.db, initialize: false, resolveScope: extra.resolveScope }),
    code('PLAYBOOK_SCHEMA_INVALID'),
  );
  assert.equal(extra.db.prepare(`PRAGMA table_info(${TABLE})`).all().length, 9, 'no repair of an extra column');
});

test('exact DDL rejects an inert trigger and a TEMP shadow cannot receive revisions', async t => {
  const exact = rawDatabase(t, 'exact-ddl');
  const exactLib = createPlaybookLibrary({ db: exact.db, initialize: true, resolveScope: exact.resolveScope });
  await exactLib.save({ kind: 'team', id: 'x', expectedRevision: 0, definition: team() }, managerCall);
  exact.db.exec(`DROP TRIGGER "${TRIGGER_UPDATE}"`);
  exact.db.exec(`CREATE TRIGGER main.${TRIGGER_UPDATE}
    BEFORE UPDATE ON main.${TABLE}
    WHEN 0
    BEGIN SELECT RAISE(ABORT, 'crew playbook revisions are immutable'); END`);
  assert.throws(
    () => createPlaybookLibrary({ db: exact.db, initialize: false, resolveScope: exact.resolveScope }),
    code('PLAYBOOK_SCHEMA_INVALID'),
  );
  assert.throws(
    () => createPlaybookLibrary({ db: exact.db, initialize: true, resolveScope: exact.resolveScope }),
    code('PLAYBOOK_SCHEMA_INVALID'),
  );
  assert.match(
    exact.db.prepare(`SELECT sql FROM main.sqlite_master WHERE type='trigger' AND name=?`).get(TRIGGER_UPDATE).sql,
    /WHEN 0/,
    'the inert trigger was not repaired or replaced',
  );

  const shadow = rawDatabase(t, 'temp-shadow');
  shadow.db.exec(`CREATE TEMP TABLE ${TABLE} (id TEXT)`);
  shadow.db.exec(`INSERT INTO temp.${TABLE} (id) VALUES ('temp-sentinel')`);
  assert.throws(
    () => createPlaybookLibrary({ db: shadow.db, initialize: false, resolveScope: shadow.resolveScope }),
    code('PLAYBOOK_NOT_INITIALIZED'),
    'a TEMP table alone does not count as initialized main storage',
  );
  const shadowLib = createPlaybookLibrary({ db: shadow.db, initialize: true, resolveScope: shadow.resolveScope });
  await shadowLib.save(
    { kind: 'team', id: 'main-only', expectedRevision: 0, definition: team('Main table team') },
    managerCall,
  );
  assert.equal((await shadowLib.read({ kind: 'team', id: 'main-only' }, managerCall)).definition.label, 'Main table team');
  assert.equal(shadow.db.prepare(`SELECT COUNT(*) n FROM temp.${TABLE}`).get().n, 1,
    'the TEMP shadow was not written or cleared');
  assert.equal(shadow.db.prepare(`SELECT COUNT(*) n FROM main.${TABLE}`).get().n, 1);
});

test('save creates immutable revisions, no-ops only at exact latest, and stale bytes still conflict', async t => {
  const h = harness(t, 'save');
  const first = await h.save('team', 'designers', team());
  assert.deepEqual(Object.keys(first).sort(), ['digest', 'id', 'kind', 'revision']);
  assert.equal(first.kind, 'team');
  assert.equal(first.id, 'designers');
  assert.equal(first.revision, 1);
  assert.match(first.digest, /^[0-9a-f]{64}$/);
  assert.ok(Object.isFrozen(first));
  assert.equal(h.rowCount(), 1);

  const noOp = await h.save('team', 'designers', team(), 1);
  assert.deepEqual(noOp, first);
  assert.equal(h.rowCount(), 1, 'unchanged bytes at exact latest add no revision');

  await assert.rejects(h.save('team', 'designers', team(), 0), code('PLAYBOOK_REVISION_CONFLICT'));
  assert.equal(h.rowCount(), 1, 'a stale zero revision conflicts even with identical bytes');

  const changed = { ...team(), label: 'Design team revised' };
  const second = await h.save('team', 'designers', changed, 1);
  assert.equal(second.revision, 2);
  assert.notEqual(second.digest, first.digest);
  assert.equal(h.rowCount(), 2);
  assert.deepEqual(
    await h.read('team', 'designers', 1),
    { ...first, definition: team() },
  );
  assert.deepEqual((await h.read('team', 'designers')).definition, changed);

  await assert.rejects(h.save('team', 'designers', changed, 1), code('PLAYBOOK_REVISION_CONFLICT'));
  assert.equal(h.rowCount(), 2, 'stale conflict writes nothing');
  assert.deepEqual(await h.save('team', 'designers', changed, 2), second);
  assert.equal(h.rowCount(), 2, 'exact latest unchanged remains a no-op');

  const third = await h.save('team', 'designers', { ...changed, label: 'Design team third' }, 2);
  assert.equal(third.revision, 3);
  assert.equal(h.rowCount(), 3);
  assert.deepEqual(await h.read('team', 'designers', 2), { ...second, definition: changed });

  assert.throws(
    () => h.db.prepare(`UPDATE ${TABLE} SET digest=? WHERE revision=1`).run('0'.repeat(64)),
    /immutable/,
  );
  assert.throws(() => h.db.prepare(`DELETE FROM ${TABLE} WHERE revision=1`).run(), /immutable/);
  assert.equal(h.rowCount(), 3);
  assert.equal((await h.read('team', 'designers', 1)).digest, first.digest);

  assert.equal(await h.read('team', 'designers', 99), null);
  assert.equal(await h.read('team', 'missing'), null);
});

test('the request and host session are snapshotted before an awaited scope lookup', async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const h = harness(t, 'snapshot', {
    resolveScope: async call => {
      const sessionID = call.sessionID;
      started.resolve();
      await release.promise;
      return { manager: sessionID, projectID: 'project-one' };
    },
  });

  const input = { kind: 'team', id: 'original', expectedRevision: 0, definition: team() };
  const call = { sessionID: MANAGER };
  const operation = h.lib.save(input, call);
  operation.catch(() => {});
  await started.promise;
  input.id = 'swapped';
  input.expectedRevision = 99;
  input.definition.label = 'Swapped after request start';
  input.definition.roles[0].model.effort = 'low';
  call.sessionID = STRANGER;
  release.resolve();

  assert.equal((await operation).id, 'original');
  assert.deepEqual((await h.read('team', 'original')).definition, team());
  assert.equal(await h.read('team', 'swapped'), null);
  assert.equal(h.db.prepare(`SELECT COUNT(*) n FROM ${TABLE}`).get().n, 1);

  const mismatch = harness(t, 'scope-mismatch', {
    resolveScope: async () => ({ manager: STRANGER, projectID: 'project-one' }),
  });
  await assert.rejects(
    mismatch.lib.save({ kind: 'team', id: 'x', expectedRevision: 0, definition: team() }, managerCall),
    code('PLAYBOOK_SCOPE_UNVERIFIED'),
  );
  assert.equal(mismatch.rowCount(), 0);

  const extraScope = harness(t, 'scope-extra', {
    resolveScope: async () => ({ manager: MANAGER, projectID: 'project-one', owner: MANAGER }),
  });
  await assert.rejects(
    extraScope.lib.save({ kind: 'team', id: 'x', expectedRevision: 0, definition: team() }, managerCall),
    code('PLAYBOOK_SCOPE_UNVERIFIED'),
  );
  assert.equal(extraScope.rowCount(), 0);

  const invalid = harness(t, 'invalid-before-resolver');
  const before = invalid.state.calls;
  await assert.rejects(
    invalid.lib.save({ kind: 'team', id: 'x', expectedRevision: 0, definition: team(), extra: true }, managerCall),
    code('PLAYBOOK_INVALID_INPUT'),
  );
  const getterInput = { kind: 'team', id: 'x', expectedRevision: 0 };
  Object.defineProperty(getterInput, 'definition', {
    enumerable: true,
    get() { throw new Error('the definition getter must never run'); },
  });
  await assert.rejects(invalid.lib.save(getterInput, managerCall), /accessor/);
  await assert.rejects(
    invalid.lib.save({ kind: 'team', id: 'x', expectedRevision: 0, definition: team() }, {}),
    /host call/,
  );
  await assert.rejects(
    invalid.lib.plan({ team: { id: 'a', revision: 1, extra: 1 }, workflow: { id: 'b', revision: 1 } }, managerCall),
    code('PLAYBOOK_INVALID_INPUT'),
  );
  assert.equal(invalid.state.calls, before, 'invalid or unauthenticated calls never reach the resolver');
});

test('proxy requests and nested values are rejected before traps or resolver work', async t => {
  function trackingProxy(target) {
    const traps = { get: 0, ownKeys: 0, getOwnPropertyDescriptor: 0, getPrototypeOf: 0, has: 0 };
    const proxy = new Proxy(target, {
      get(inner, key, receiver) {
        if (key !== 'then') traps.get += 1;
        return Reflect.get(inner, key, receiver);
      },
      ownKeys(inner) { traps.ownKeys += 1; return Reflect.ownKeys(inner); },
      getOwnPropertyDescriptor(inner, key) {
        traps.getOwnPropertyDescriptor += 1;
        return Reflect.getOwnPropertyDescriptor(inner, key);
      },
      getPrototypeOf(inner) { traps.getPrototypeOf += 1; return Reflect.getPrototypeOf(inner); },
      has(inner, key) { traps.has += 1; return Reflect.has(inner, key); },
    });
    return { proxy, total: () => Object.values(traps).reduce((sum, value) => sum + value, 0) };
  }

  const h = harness(t, 'proxy');
  const before = h.state.calls;

  const input = trackingProxy({ kind: 'team', id: 'proxy', expectedRevision: 0, definition: team() });
  await assert.rejects(h.lib.save(input.proxy, managerCall), /Proxy/);
  assert.equal(input.total(), 0, 'the outer request proxy was rejected without reflection traps');

  const nested = trackingProxy({ id: 'author', agent: 'general' });
  await assert.rejects(
    h.lib.save({
      kind: 'team',
      id: 'proxy-nested',
      expectedRevision: 0,
      definition: { label: 'Proxy team', roles: [nested.proxy] },
    }, managerCall),
    /plain object|Proxy/,
  );
  assert.equal(nested.total(), 0, 'a nested definition proxy was rejected before reflection');

  const ref = trackingProxy({ id: 'designers', revision: 1 });
  await assert.rejects(
    h.lib.plan({ team: ref.proxy, workflow: { id: 'critique', revision: 1 } }, managerCall),
    /Proxy/,
  );
  assert.equal(ref.total(), 0, 'a nested plan reference proxy was rejected before reflection');

  const call = trackingProxy({ sessionID: MANAGER });
  await assert.rejects(h.lib.read({ kind: 'team', id: 'missing' }, call.proxy), /host call/);
  assert.equal(call.total(), 0, 'a proxy host call was rejected before its get trap');

  assert.equal(h.state.calls, before, 'no rejected proxy request reached the resolver');
  assert.equal(h.rowCount(), 0);

  const scope = trackingProxy({ manager: MANAGER, projectID: 'project-one' });
  const scoped = harness(t, 'proxy-scope', { resolveScope: () => scope.proxy });
  await assert.rejects(
    scoped.lib.read({ kind: 'team', id: 'missing' }, managerCall),
    code('PLAYBOOK_SCOPE_UNVERIFIED'),
  );
  assert.equal(scope.total(), 0, 'a direct proxy resolver result was rejected without reflection traps');

  const options = trackingProxy({ db: h.db, resolveScope: h.resolveScope, initialize: false });
  assert.throws(() => createPlaybookLibrary(options.proxy), TypeError);
  assert.equal(options.total(), 0, 'proxy options were rejected before reflection traps');
});

test('manager and project scopes isolate bodies and list metadata', async t => {
  const h = harness(t, 'scope');
  const managerReceipt = await h.save('team', 'shared', team('Manager team'));
  const strangerReceipt = await h.save('team', 'shared', team('Stranger team'), 0, strangerCall);
  assert.notEqual(managerReceipt.digest, strangerReceipt.digest);
  await h.save('team', 'manager-only', team('Manager only'));

  assert.equal((await h.read('team', 'shared')).definition.label, 'Manager team');
  assert.equal((await h.read('team', 'shared', undefined, strangerCall)).definition.label, 'Stranger team');
  assert.equal(await h.read('team', 'manager-only', undefined, strangerCall), null);

  const managerList = await h.list('team');
  assert.deepEqual(managerList.items.map(item => item.id), ['manager-only', 'shared']);
  assert.equal(managerList.items.find(item => item.id === 'shared').digest, managerReceipt.digest);
  const strangerList = await h.list('team', {}, strangerCall);
  assert.deepEqual(strangerList.items.map(item => item.id), ['shared']);
  assert.equal(strangerList.items[0].digest, strangerReceipt.digest);

  h.scopes.set(MANAGER, 'project-two');
  assert.equal(await h.read('team', 'shared'), null);
  assert.deepEqual((await h.list('team')).items, []);
  assert.equal(await h.plan({ id: 'shared', revision: 1 }, { id: 'workflow', revision: 1 }), null);
  assert.equal((await h.read('team', 'shared', undefined, strangerCall)).definition.label, 'Stranger team');

  await h.save('team', 'shared', team('Project two team'));
  assert.equal((await h.read('team', 'shared')).definition.label, 'Project two team');
  h.scopes.set(MANAGER, 'project-one');
  assert.equal((await h.read('team', 'shared')).definition.label, 'Manager team');

  await assert.rejects(
    h.lib.read({ kind: 'team', id: 'shared', manager: MANAGER }, managerCall),
    code('PLAYBOOK_INVALID_INPUT'),
  );
});

test('plan pins exact revisions, uses one snapshot, and returns null for missing or foreign refs', async t => {
  const h = harness(t, 'plan');
  const teamReceipt = await h.save('team', 'designers', team());
  const workflowReceipt = await h.save('workflow', 'critique', workflow());
  const request = { team: { id: 'designers', revision: 1 }, workflow: { id: 'critique', revision: 1 } };

  const first = await h.lib.plan(request, managerCall);
  assert.deepEqual(first.stepOrder, ['outline', 'proposal', 'review', 'deliver']);
  assert.deepEqual(first.team, { id: 'designers', revision: 1, digest: teamReceipt.digest });
  assert.deepEqual(first.workflow, { id: 'critique', revision: 1, digest: workflowReceipt.digest });
  assert.ok(Object.isFrozen(first));
  assert.ok(Object.isFrozen(first.team));
  assert.ok(Object.isFrozen(first.stepOrder));
  const callsBeforePlan = h.state.calls;
  const repeated = await h.lib.plan(request, managerCall);
  assert.deepEqual(repeated, first);
  assert.equal(h.state.calls, callsBeforePlan + 1, 'plan resolves the trusted scope exactly once');

  const reduced = { ...team(), roles: [team().roles[0]] };
  await h.save('team', 'designers', reduced, 1);
  await assert.rejects(
    h.lib.plan({ ...request, team: { id: 'designers', revision: 2 } }, managerCall),
    /unbound team role/,
  );
  assert.deepEqual(await h.lib.plan(request, managerCall), first, 'old pinned revisions remain reproducible');

  assert.equal(await h.lib.plan({ ...request, team: { id: 'designers', revision: 99 } }, managerCall), null);
  assert.equal(await h.lib.plan({ ...request, workflow: { id: 'critique', revision: 99 } }, managerCall), null);
  assert.equal(await h.lib.plan(request, strangerCall), null);

  const before = h.db.prepare('SELECT total_changes() n').get().n;
  await h.lib.plan(request, managerCall);
  assert.equal(h.db.prepare('SELECT total_changes() n').get().n, before, 'plan is read-only');
  assert.equal(h.db.prepare(
    "SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name IN ('assignments','crew_runs')"
  ).get().n, 0);
});

test('stored digest or canonical drift fails closed on read and plan without repair', async t => {
  const h = harness(t, 'tamper');
  const teamReceipt = await h.save('team', 'designers', team());
  const workflowReceipt = await h.save('workflow', 'critique', workflow());
  dropTriggers(h.db);

  h.db.prepare(`UPDATE ${TABLE} SET digest=? WHERE kind='team' AND id='designers' AND revision=1`)
    .run('f'.repeat(64));
  await assert.rejects(h.read('team', 'designers', 1), code('PLAYBOOK_STORED_DRIFT'));
  await assert.rejects(
    h.lib.plan({
      team: { id: 'designers', revision: 1 },
      workflow: { id: 'critique', revision: 1 },
    }, managerCall),
    code('PLAYBOOK_STORED_DRIFT'),
  );
  assert.equal(
    h.db.prepare(`SELECT digest FROM ${TABLE} WHERE kind='team' AND id='designers' AND revision=1`).get().digest,
    'f'.repeat(64),
    'the rejected read did not repair the stored digest',
  );

  const pretty = JSON.stringify(JSON.parse(JSON.stringify(team())), null, 2);
  h.db.prepare(`UPDATE ${TABLE} SET definition_json=?, digest=? WHERE kind='team' AND id='designers' AND revision=1`)
    .run(pretty, sha256(pretty));
  await assert.rejects(h.read('team', 'designers', 1), code('PLAYBOOK_STORED_DRIFT'));
  assert.equal(
    h.db.prepare(`SELECT definition_json FROM ${TABLE} WHERE kind='team' AND id='designers' AND revision=1`).get().definition_json,
    pretty,
    'the rejected read did not rewrite canonical bytes',
  );

  assert.equal(
    await h.lib.plan({
      team: { id: 'designers', revision: 1 },
      workflow: { id: 'critique', revision: 99 },
    }, managerCall),
    null,
    'a missing workflow returns null before validating the other present revision',
  );

  h.db.prepare(`UPDATE ${TABLE} SET definition_json=(SELECT definition_json FROM ${TABLE}
    WHERE kind='team' AND id='designers' AND revision=1) WHERE kind='workflow' AND id='critique' AND revision=1`)
    .run();
  await assert.rejects(
    h.lib.plan({
      team: { id: 'designers', revision: 1 },
      workflow: { id: 'critique', revision: 1 },
    }, managerCall),
    code('PLAYBOOK_STORED_DRIFT'),
  );
  assert.equal(teamReceipt.revision, 1);
  assert.equal(workflowReceipt.revision, 1);
});

test('a failed append rolls back only its own transaction and preserves a caller transaction', async t => {
  const h = harness(t, 'rollback');
  const first = await h.save('team', 'designers', team());
  h.db.exec(`CREATE TRIGGER test_block_second_insert
    BEFORE INSERT ON ${TABLE}
    WHEN NEW.revision = 2
    BEGIN SELECT RAISE(ABORT, 'synthetic insert failure'); END`);
  await assert.rejects(
    h.save('team', 'designers', { ...team(), label: 'Blocked revision' }, 1),
    /synthetic insert failure/,
  );
  assert.equal(h.rowCount(), 1);
  assert.equal((await h.read('team', 'designers')).digest, first.digest);
  h.db.exec('DROP TRIGGER test_block_second_insert');
  assert.equal((await h.save('team', 'designers', { ...team(), label: 'Allowed revision' }, 1)).revision, 2);

  h.db.exec('CREATE TABLE sentinel (value TEXT)');
  h.db.exec('BEGIN IMMEDIATE');
  try {
    h.db.prepare(`INSERT INTO sentinel (value) VALUES ('still here')`).run();
    await assert.rejects(
      h.save('team', 'designers', { ...team(), label: 'Nested write' }, 2),
      code('PLAYBOOK_TRANSACTION_OPEN'),
    );
    assert.equal(h.db.isTransaction, true, 'the caller transaction is still open');
    assert.equal(h.db.prepare('SELECT COUNT(*) n FROM sentinel').get().n, 1);
    assert.equal(h.rowCount(), 2);
    assert.equal((await h.read('team', 'designers')).definition.label, 'Allowed revision');
    h.db.exec('COMMIT');
  } finally {
    try { if (h.db.isTransaction) h.db.exec('ROLLBACK'); } catch { /* cleanup */ }
  }
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM sentinel').get().n, 1);
  assert.equal((await h.save('team', 'designers', { ...team(), label: 'After caller commit' }, 2)).revision, 3);
});

test('list paginates latest metadata in binary order and never exposes bodies', async t => {
  const h = harness(t, 'list');
  await h.save('team', 'alpha', team('Alpha one'));
  await h.save('team', 'alpha', team('Alpha two'), 1);
  await h.save('team', 'omega', team('Omega'));
  await h.save('team', 'aardvark', team('Stranger'), 0, strangerCall);
  await h.save('workflow', 'design', workflow());

  const first = await h.list('team', { limit: 1 });
  assert.deepEqual(first.items.map(item => item.id), ['alpha']);
  assert.equal(first.items[0].revision, 2);
  assert.equal(first.nextAfter, 'alpha');
  assert.equal(Object.hasOwn(first.items[0], 'definition'), false);
  assert.equal(Object.hasOwn(first.items[0], 'created_at'), false);
  assert.doesNotMatch(JSON.stringify(first), /Alpha two|fixture-provider|writing-model|general/);

  const second = await h.list('team', { limit: 1, after: first.nextAfter });
  assert.deepEqual(second.items.map(item => item.id), ['omega']);
  assert.equal(second.nextAfter, null);
  assert.equal(await h.list('team', { after: 'omega' }).then(page => page.nextAfter), null);

  const strangerPage = await h.list('team', {}, strangerCall);
  assert.deepEqual(strangerPage.items.map(item => item.id), ['aardvark']);
  assert.equal((await h.list('workflow')).items.map(item => item.id).join(','), 'design');
  assert.deepEqual((await h.list('team', { after: 'zzz' })).items, []);

  await assert.rejects(h.list('team', { limit: 0 }), code('PLAYBOOK_INVALID_INPUT'));
  await assert.rejects(h.list('team', { limit: 51 }), code('PLAYBOOK_INVALID_INPUT'));
  await assert.rejects(h.list('team', { after: 'Alpha' }), code('PLAYBOOK_INVALID_INPUT'));
  await assert.rejects(h.list('team', { after: '' }), code('PLAYBOOK_INVALID_INPUT'));
  await assert.rejects(h.list('team', { extra: true }), code('PLAYBOOK_INVALID_INPUT'));
});

test('reserved slugs and oversized stored bodies fail closed without repair', async t => {
  const h = harness(t, 'bounds');
  for (const id of ['constructor', 'prototype', '__proto__']) {
    await assert.rejects(h.save('team', id, team()), code('PLAYBOOK_INVALID_INPUT'));
  }
  await assert.rejects(
    h.lib.plan({
      team: { id: 'constructor', revision: 1 },
      workflow: { id: 'critique', revision: 1 },
    }, managerCall),
    code('PLAYBOOK_INVALID_INPUT'),
  );
  await assert.rejects(h.list('team', { after: 'prototype' }), code('PLAYBOOK_INVALID_INPUT'));

  const receipt = await h.save('team', 'bounded', team());
  dropTriggers(h.db);
  const huge = `{"label":"${'x'.repeat(70 * 1024)}"}`;
  h.db.prepare(`UPDATE ${TABLE} SET definition_json=?, digest=? WHERE kind='team' AND id='bounded' AND revision=1`)
    .run(huge, sha256(huge));
  await assert.rejects(h.read('team', 'bounded', 1), code('PLAYBOOK_STORED_DRIFT'));
  assert.equal(
    h.db.prepare(`SELECT length(definition_json) n FROM ${TABLE} WHERE kind='team' AND id='bounded' AND revision=1`).get().n,
    huge.length,
    'the oversized stored body was not repaired or truncated',
  );
  assert.equal(receipt.revision, 1);
});

test('reopen preserves exact revisions and initialized storage without changing core schema', async t => {
  const h = harness(t, 'reopen');
  const first = await h.save('team', 'designers', team());
  const second = await h.save('team', 'designers', { ...team(), label: 'Reopened team' }, 1);
  const workflowReceipt = await h.save('workflow', 'critique', workflow());
  const request = { team: { id: 'designers', revision: 1 }, workflow: { id: 'critique', revision: 1 } };
  const originalPlan = await h.lib.plan(request, managerCall);

  h.open(false);
  assert.deepEqual(await h.read('team', 'designers', 1), { ...first, definition: team() });
  assert.deepEqual(await h.read('team', 'designers', 2), { ...second, definition: { ...team(), label: 'Reopened team' } });
  assert.deepEqual(await h.lib.plan(request, managerCall), originalPlan);
  assert.equal((await h.list('workflow')).items[0].digest, workflowReceipt.digest);
  assert.equal(h.db.prepare(
    "SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND tbl_name=?"
  ).get(TABLE).n, 2);
  assert.equal(h.db.prepare(
    "SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name IN ('mail','workers','assignments','crew_runs')"
  ).get().n, 0);
  assert.equal(h.db.prepare('PRAGMA user_version').get().user_version, 0);
});

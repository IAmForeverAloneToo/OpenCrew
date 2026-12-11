// Independent phase-10 behavioral contracts for the organization goal store.
//
// Owner lane: test/messaging/organization-goals.test.js only. The API and
// authority rules are frozen in .slim/deepwork/crew-organization.md
// (checkpoint 10). These tests were written against that frozen contract in
// a parallel lane to the core implementation in
// src/messaging/organization/goals.js. Differences between an implementation
// and these contracts are reported, never repaired here.
//
// Interpretations of underspecified corners are marked INTERPRETATION in the
// test bodies so a reviewer can challenge them independently.
//
// No live OpenCode database, plugin, host, session or mailbox is read. All
// state lives in a unique temporary SQLite database under the approved
// Temp/opencode directory. The native fixture tables (workers, assignments,
// crew_playbook_runs, crew_playbook_graph_runs) mirror the exact DDL of the
// production stores that own them; the goal store only reads them.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createOrganizationGoals } from '../../src/messaging/organization/goals.js';

const PROJECT_A = resolve('synthetic-org-goals-a');
const PROJECT_B = resolve('synthetic-org-goals-b');
const PROJECT_MOVED = resolve('synthetic-org-goals-moved');
const SCOPE_A = Object.freeze({ projectID: 'project-a', directory: PROJECT_A });
const SCOPE_B = Object.freeze({ projectID: 'project-b', directory: PROJECT_B });

const OWNER = 'ses_org_owner';
const MANAGER2 = 'ses_org_manager2'; // second manager, same native location
const OWNER_B = 'ses_org_owner_b'; // manager native to project B
const WORKER = 'ses_org_worker'; // active, directly owned by OWNER
const WORKER_B = 'ses_org_worker_b'; // second active worker owned by OWNER
const FOREIGN_WORKER = 'ses_org_foreign'; // active, owned by MANAGER2
const RETIRED_WORKER = 'ses_org_retired'; // owned by OWNER, retired in ledger
const ARCHIVED = 'ses_org_archived'; // same project+location, archived native record
const MOVED = 'ses_org_moved'; // same project, different native directory
const CROSS = 'ses_org_cross'; // native to project B

const BRIEF = 'Synthetic goal brief.\nKeep this line byte-exact. ';

function prefixed(prefix) {
  return new RegExp(`^${prefix}_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`);
}
const GOAL_ID = prefixed('goal');
const GRANT_ID = prefixed('grant');
const ASG_ID = prefixed('asg');
const PBRUN_ID = prefixed('pbrun');
const PBGRAPH_ID = prefixed('pbgraph');

const asgId = () => `asg_${randomUUID()}`;
const runId = () => `pbrun_${randomUUID()}`;
const graphId = () => `pbgraph_${randomUUID()}`;
const goalId = () => `goal_${randomUUID()}`;

function tempRoot() {
  const base = join(process.env.LOCALAPPDATA ?? process.env.TEMP, 'Temp', 'opencode');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'sl-org-goals-'));
}

function info(id, directory, overrides = {}) {
  const now = Date.now();
  return {
    id,
    title: overrides.title ?? id,
    agent: overrides.agent ?? 'general',
    projectID: overrides.projectID ?? (directory === PROJECT_B ? 'project-b' : 'project-a'),
    directory,
    location: { directory },
    time: {
      created: now - 60_000,
      updated: now - 1_000,
      idle: now - 1_000,
      ...(overrides.time ?? {}),
    },
  };
}

function defaultStates() {
  return new Map([
    [OWNER, info(OWNER, PROJECT_A, { title: 'org owner', agent: 'build' })],
    [MANAGER2, info(MANAGER2, PROJECT_A, { title: 'second manager same location', agent: 'build' })],
    [OWNER_B, info(OWNER_B, PROJECT_B, { title: 'org owner b', agent: 'build' })],
    [WORKER, info(WORKER, PROJECT_A, { title: 'worker: org-worker' })],
    [WORKER_B, info(WORKER_B, PROJECT_A, { title: 'worker: org-worker-b' })],
    [FOREIGN_WORKER, info(FOREIGN_WORKER, PROJECT_A, { title: 'worker: foreign' })],
    [RETIRED_WORKER, info(RETIRED_WORKER, PROJECT_A, { title: 'worker: retired' })],
    [ARCHIVED, info(ARCHIVED, PROJECT_A, { title: 'archived actor', time: { archived: Date.now() } })],
    [MOVED, info(MOVED, PROJECT_MOVED, { title: 'moved actor' })],
    [CROSS, info(CROSS, PROJECT_B, { title: 'cross-project actor' })],
  ]);
}

function createNativeSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE workers (
      session_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      title TEXT,
      role TEXT,
      manager TEXT NOT NULL,
      hired_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      last_task_at INTEGER,
      fired_at INTEGER
    );
    CREATE TABLE assignments (
      id TEXT PRIMARY KEY,
      manager_session TEXT NOT NULL,
      worker_session TEXT NOT NULL,
      worker_name TEXT NOT NULL,
      text TEXT NOT NULL,
      status TEXT NOT NULL,
      current_attempt_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE crew_playbook_runs (
      id TEXT NOT NULL,
      manager_session TEXT NOT NULL,
      project_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      team_id TEXT NOT NULL,
      team_revision INTEGER NOT NULL,
      team_digest TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      workflow_revision INTEGER NOT NULL,
      workflow_digest TEXT NOT NULL,
      worker TEXT NOT NULL,
      role_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      instructions TEXT NOT NULL,
      brief TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (id),
      UNIQUE (manager_session, project_id, idempotency_key)
    );
    CREATE TABLE crew_playbook_graph_runs (
      id TEXT NOT NULL,
      manager_session TEXT NOT NULL,
      project_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      team_id TEXT NOT NULL,
      team_revision INTEGER NOT NULL,
      team_digest TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      workflow_revision INTEGER NOT NULL,
      workflow_digest TEXT NOT NULL,
      plan_json TEXT NOT NULL,
      brief TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (id),
      UNIQUE (manager_session, project_id, idempotency_key)
    );
  `);
}

// Harness: a unique temporary SQLite database plus a trusted allowSession
// that mirrors the native playbook scope rules (exists, not archived, exact
// project AND exact location; no project-only or directory-only fallback).
function harness(t, { scope = SCOPE_A, initialize = true } = {}) {
  const root = tempRoot();
  const dbPath = join(root, 'organization-goals.db');
  let db = new DatabaseSync(dbPath);
  createNativeSchema(db);
  const states = defaultStates();
  let allowCalls = 0;
  let flipArchiveAfterAllow = null; // one-shot mid-flight archive of an actor

  const allowSession = async sessionID => {
    allowCalls += 1;
    const record = states.get(sessionID);
    const ok = !!record
      && record.id === sessionID
      && record.projectID === scope.projectID
      && record.directory === scope.directory
      && (record.time?.archived ?? null) === null;
    if (ok && flipArchiveAfterAllow === sessionID) {
      // Archive the actor AFTER answering this call true, so the next native
      // read (the post-await scope recheck) observes the archive.
      states.set(sessionID, { ...record, time: { ...record.time, archived: Date.now() } });
      flipArchiveAfterAllow = null;
    }
    return ok;
  };

  const makeStore = (connection, init = initialize) => createOrganizationGoals({
    db: connection, scope, allowSession, initialize: init,
  });
  let store = makeStore(db);

  const seedWorker = ({ sessionID, name, manager = OWNER, status = 'active' }) => {
    db.prepare(
      `INSERT INTO workers (session_id, name, title, role, manager, hired_at, status)
       VALUES (?,?,?,?,?,?,?)`
    ).run(sessionID, name, `worker: ${name}`, 'synthetic role', manager, Date.now() - 1000, status);
  };
  seedWorker({ sessionID: WORKER, name: 'org-worker' });
  seedWorker({ sessionID: WORKER_B, name: 'org-worker-b' });
  seedWorker({ sessionID: FOREIGN_WORKER, name: 'foreign', manager: MANAGER2 });
  seedWorker({ sessionID: RETIRED_WORKER, name: 'retired', status: 'retired' });

  const seedAssignment = ({ id, manager, worker, status = 'submitted' }) => {
    const now = Date.now();
    db.prepare(
      `INSERT INTO assignments
         (id, manager_session, worker_session, worker_name, text, status, current_attempt_id, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)`
    ).run(id, manager, worker, `worker for ${id}`, 'synthetic assignment text', status, `att_${id}`, now, now);
  };

  const seedRun = ({ id, manager, project = scope.projectID }) => {
    const now = Date.now();
    db.prepare(
      `INSERT INTO crew_playbook_runs
         (id, manager_session, project_id, idempotency_key, payload_hash, team_id, team_revision,
          team_digest, workflow_id, workflow_revision, workflow_digest, worker, role_id, step_id,
          instructions, brief, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(id, manager, project, `key-${id}`, 'a'.repeat(64), 'team', 1, 'b'.repeat(64),
      'flow', 1, 'c'.repeat(64), WORKER, 'author', 'draft', 'synthetic instructions', 'run brief', now);
  };

  const seedGraphRun = ({ id, manager, project = scope.projectID }) => {
    const now = Date.now();
    db.prepare(
      `INSERT INTO crew_playbook_graph_runs
         (id, manager_session, project_id, idempotency_key, payload_hash, team_id, team_revision,
          team_digest, workflow_id, workflow_revision, workflow_digest, plan_json, brief, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(id, manager, project, `key-${id}`, 'a'.repeat(64), 'team', 1, 'b'.repeat(64),
      'flow', 1, 'c'.repeat(64), '{"steps":[]}', 'graph brief', now);
  };

  const row = (table, id) => db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id) ?? null;
  const nativeRows = table => db.prepare(`SELECT * FROM ${table} ORDER BY session_id`).all();

  const orgTables = () => db.prepare(
    `SELECT name FROM sqlite_master
     WHERE type='table' AND name NOT LIKE 'sqlite_%'
       AND name NOT IN ('workers','assignments','crew_playbook_runs','crew_playbook_graph_runs')
     ORDER BY name`
  ).all().map(r => r.name);

  const digestOf = connection => {
    const names = connection.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
    ).all().map(r => r.name);
    return names.map(name => {
      const quoted = `"${name.replace(/"/g, '""')}"`;
      const rows = connection.prepare(`SELECT * FROM ${quoted}`).all()
        .map(entry => JSON.stringify(Object.keys(entry).sort().map(key => [key, entry[key]])));
      rows.sort();
      return `${name}#${rows.length}#${rows.join(',')}`;
    }).join('|');
  };

  const h = {
    root, dbPath, states, scope,
    get db() { return db; },
    get store() { return store; },
    setFlipArchiveAfterAllow: sessionID => { flipArchiveAfterAllow = sessionID; },
    resetActor: sessionID => { states.set(sessionID, defaultStates().get(sessionID)); },
    allowCallCount: () => allowCalls,
    seedWorker, seedAssignment, seedRun, seedGraphRun, row, nativeRows, orgTables,
    digest: () => digestOf(db),
    reopen: () => {
      try { db.close(); } catch { /* already closed */ }
      db = new DatabaseSync(dbPath);
      return db;
    },
    rebuildStore: () => { store = makeStore(db); return store; },
    rebuildStoreWithInitialize: init => { store = makeStore(db, init); return store; },
    unchanged: async fn => {
      const before = digestOf(db);
      const value = await fn();
      assert.equal(digestOf(db), before, 'logical database content must be unchanged');
      return value;
    },
  };

  t.after(() => {
    try { db.close(); } catch { /* already closed */ }
    rmSync(root, { recursive: true, force: true });
  });
  return h;
}

// Mutations on missing or foreign targets must be indistinguishably
// unavailable: either a thrown error or a null result, never a record.
async function expectRefusal(factory, label) {
  let result;
  let threw = null;
  try { result = await factory(); } catch (error) { threw = error; }
  if (threw === null && result !== null && result !== undefined) {
    assert.fail(`${label}: expected a refusal (thrown error or null), got ${JSON.stringify(result)}`);
  }
  return threw;
}

async function mustThrow(factory, label) {
  let result;
  let threw = null;
  try { result = await factory(); } catch (error) { threw = error; }
  if (threw === null) {
    assert.fail(`${label}: expected a thrown manager error, got ${JSON.stringify(result)}`);
  }
  return threw;
}

function assertGoalRecord(record, { title, brief, owner }) {
  assert.ok(record && typeof record === 'object', `goal record must be a plain object, got ${JSON.stringify(record)}`);
  assert.match(record.goalID, GOAL_ID, 'goal ID must be goal_<lowercase uuid>');
  assert.equal(record.title, title);
  assert.equal(record.brief, brief);
  assert.equal(record.ownerSessionID, owner);
}

function assertReadProjectionShape(result) {
  for (const key of Object.keys(result)) {
    assert.ok(['goal', 'links', 'grants'].includes(key), `unexpected projection key "${key}"`);
  }
}

// The frozen contract pins keyset ordering only for list(), not for the
// read projection's links array, so links are compared order-insensitively.
// (Observed: same-millisecond links are returned in nondeterministic order.)
function sortedLinks(links) {
  return [...links].sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
}

function assertLinksEqual(actual, expected) {
  assert.deepEqual(sortedLinks(actual), sortedLinks(expected));
}

test('store exposes the frozen async method surface', async t => {
  const h = harness(t);
  for (const name of ['create', 'list', 'read', 'delegate', 'revoke', 'link']) {
    assert.equal(typeof h.store[name], 'function', `store.${name} must be a function`);
  }
  const goal = await h.store.create({ title: 'surface', brief: 'b', idempotency_key: 'surface-1' }, OWNER);
  assertGoalRecord(goal, { title: 'surface', brief: 'b', owner: OWNER });
  // The goal must be persisted in the provided SQLite database, not memory.
  assert.ok(h.orgTables().length >= 1, 'initialization must persist goal tables in the given database');
});

test('create pins owner/session/project/location; duplicate key+payload replay is a stable no-op', async t => {
  const h = harness(t);
  const first = await h.store.create({ title: 'goal one', brief: BRIEF, idempotency_key: 'k1' }, OWNER);
  assertGoalRecord(first, { title: 'goal one', brief: BRIEF, owner: OWNER });
  const afterFirst = h.digest();

  const replay = await h.unchanged(() =>
    h.store.create({ title: 'goal one', brief: BRIEF, idempotency_key: 'k1' }, OWNER));
  assert.deepEqual(replay, first, 'exact duplicate key+payload replay returns the same goal record');

  // A different owner with the same key is a different idempotency scope.
  const other = await h.store.create({ title: 'goal one', brief: BRIEF, idempotency_key: 'k1' }, MANAGER2);
  assertGoalRecord(other, { title: 'goal one', brief: BRIEF, owner: MANAGER2 });
  assert.notEqual(other.goalID, first.goalID);
  assert.ok(afterFirst.length > 0);
});

test('create with a duplicate key and different payload conflicts and writes nothing', async t => {
  const h = harness(t);
  const first = await h.store.create({ title: 'goal one', brief: BRIEF, idempotency_key: 'k1' }, OWNER);
  await h.unchanged(() => mustThrow(() =>
    h.store.create({ title: 'goal one', brief: 'different brief', idempotency_key: 'k1' }, OWNER),
    'same key with different payload must conflict'));
  await h.unchanged(() => mustThrow(() =>
    h.store.create({ title: 'different title', brief: BRIEF, idempotency_key: 'k1' }, OWNER),
    'same key with different title must conflict'));
  const reread = await h.store.read({ goal_id: first.goalID }, OWNER);
  assert.equal(reread.goal.title, 'goal one');
});

test('create rejects malformed input without writing', async t => {
  const h = harness(t);
  await h.store.create({ title: 'seed', brief: 'b', idempotency_key: 'seed' }, OWNER);
  const cases = [
    ['missing title', { brief: 'b', idempotency_key: 'm1' }],
    ['missing brief', { title: 't', idempotency_key: 'm2' }],
    ['missing idempotency_key', { title: 't', brief: 'b' }],
    ['empty title', { title: '', brief: 'b', idempotency_key: 'm3' }],
    ['non-string title', { title: 7, brief: 'b', idempotency_key: 'm4' }],
    ['non-string brief', { title: 't', brief: null, idempotency_key: 'm5' }],
    ['non-string key', { title: 't', brief: 'b', idempotency_key: 42 }],
  ];
  for (const [label, input] of cases) {
    await h.unchanged(() => mustThrow(() => h.store.create(input, OWNER), `malformed create (${label})`));
  }
  // Read mutations on a malformed goal reference throw meaningful errors too.
  await h.unchanged(() => mustThrow(() => h.store.read({}, OWNER), 'read without goal_id'));
  await h.unchanged(() => mustThrow(() => h.store.read({ goal_id: 'not-a-goal-id' }, OWNER), 'read with malformed goal_id'));
});

test('create is unavailable to actors outside the exact native project and location', async t => {
  const h = harness(t);
  await h.store.create({ title: 'seed', brief: 'b', idempotency_key: 'seed' }, OWNER);
  for (const [label, actor] of [
    ['unknown session', 'ses_org_unknown'],
    ['archived session', ARCHIVED],
    ['same project but different directory', MOVED],
    ['different project in the same database', CROSS],
  ]) {
    await h.unchanged(() => expectRefusal(() =>
      h.store.create({ title: 'x', brief: 'y', idempotency_key: `scope-${label}` }, actor),
      `create by ${label}`));
  }
});

test('list is scoped, keyset-ordered by goal ID and bounded at 50', async t => {
  const h = harness(t);
  for (let i = 0; i < 60; i += 1) {
    await h.store.create({ title: `owner goal ${i}`, brief: `b${i}`, idempotency_key: `owner-${i}` }, OWNER);
  }
  for (let i = 0; i < 2; i += 1) {
    await h.store.create({ title: `manager2 goal ${i}`, brief: `m${i}`, idempotency_key: `manager2-${i}` }, MANAGER2);
  }

  await h.unchanged(async () => {
    const page1 = await h.store.list({ limit: 50 }, OWNER);
    assert.ok(Array.isArray(page1.items), 'list must return items array');
    assert.equal(page1.items.length, 50, 'limit 50 returns exactly 50 items');
    for (const item of page1.items) assertGoalRecord(item, { title: item.title, brief: item.brief, owner: OWNER });
    const ids = page1.items.map(item => item.goalID);
    const sorted = [...ids].sort();
    assert.deepEqual(ids, sorted, 'items are ordered ascending by goal ID');
    assert.equal(new Set(ids).size, 50, 'no duplicate goals in a page');
    assert.ok(typeof page1.nextAfter === 'string' && page1.nextAfter, 'non-final page must carry nextAfter');

    const page2 = await h.store.list({ limit: 50, after: page1.nextAfter }, OWNER);
    assert.equal(page2.items.length, 10, 'second page returns the remaining goals');
    assert.ok(!page2.nextAfter, 'final page must not carry nextAfter');
    const all = [...page1.items, ...page2.items].map(item => item.goalID);
    assert.equal(new Set(all).size, 60, 'pagination covers every goal exactly once');
    assert.deepEqual(all, [...all].sort(), 'pages concatenate into goal ID order');

    // Keyset filtering: everything strictly after a known cursor.
    const tail = await h.store.list({ limit: 50, after: ids[9] }, OWNER);
    assert.equal(tail.items.length, 50);
    for (const item of tail.items) assert.ok(item.goalID > ids[9], 'keyset items sort after the cursor');

    // Second manager in the same location sees only its own goals.
    const other = await h.store.list({ limit: 50 }, MANAGER2);
    assert.equal(other.items.length, 2);
    for (const item of other.items) assertGoalRecord(item, { title: item.title, brief: item.brief, owner: MANAGER2 });

    // A cursor beyond the last goal is an empty read, not an error.
    const beyond = await h.store.list({ limit: 10, after: `goal_ffffffff-ffff-ffff-ffff-ffffffffffff` }, OWNER);
    assert.ok(Array.isArray(beyond.items) && beyond.items.length === 0, 'cursor past the end yields an empty page');
  });

  // Bounds: limit max 50; non-positive or non-integer limits are malformed.
  await h.unchanged(() => mustThrow(() => h.store.list({ limit: 51 }, OWNER), 'limit above the max of 50'));
  await h.unchanged(() => mustThrow(() => h.store.list({ limit: 0 }, OWNER), 'limit of 0'));
  await h.unchanged(() => mustThrow(() => h.store.list({ limit: -3 }, OWNER), 'negative limit'));
  await h.unchanged(() => mustThrow(() => h.store.list({ limit: 'many' }, OWNER), 'non-integer limit'));
});

test('read returns the owner projection; foreign, unknown and out-of-scope reads are null', async t => {
  const h = harness(t);
  const goal = await h.store.create({ title: 'readable', brief: BRIEF, idempotency_key: 'read-1' }, OWNER);
  await h.store.create({ title: 'other manager', brief: 'b', idempotency_key: 'read-2' }, MANAGER2);

  const mine = await h.store.read({ goal_id: goal.goalID }, OWNER);
  assertReadProjectionShape(mine);
  assertGoalRecord(mine.goal, { title: 'readable', brief: BRIEF, owner: OWNER });
  assert.deepEqual(mine.links, []);
  assert.deepEqual(mine.grants, []);

  // Exact null, indistinguishable across unknown and inaccessible targets.
  assert.equal(await h.store.read({ goal_id: goalId() }, OWNER), null, 'unknown goal reads null');
  assert.equal(await h.store.read({ goal_id: goal.goalID }, MANAGER2), null, 'foreign goal reads null');
  assert.equal(await h.store.read({ goal_id: goal.goalID }, OWNER_B), null, 'cross-project actor reads null');
  assert.equal(await h.store.read({ goal_id: goal.goalID }, ARCHIVED), null, 'archived actor reads null');

  // INTERPRETATION: list for an in-scope session that owns no goals is an
  // empty page; an out-of-scope actor is refused (throw or null).
  const empty = await h.store.list({ limit: 10 }, WORKER);
  assert.ok(Array.isArray(empty.items) && empty.items.length === 0, 'non-owner list is empty');
  await expectRefusal(() => h.store.list({ limit: 10 }, CROSS), 'list by cross-project actor');
});

test('delegate grants a one-hop manager scoped to the goal only', async t => {
  const h = harness(t);
  const goalA = await h.store.create({ title: 'A', brief: 'a', idempotency_key: 'del-a' }, OWNER);
  const goalB = await h.store.create({ title: 'B', brief: 'b', idempotency_key: 'del-b' }, OWNER);
  const workersBefore = h.nativeRows('workers');

  const grant = await h.store.delegate({ goal_id: goalA.goalID, manager: WORKER }, OWNER);
  assert.ok(grant && typeof grant === 'object', 'delegate returns a grant projection');
  assert.match(grant.grantID, GRANT_ID, 'grant ID must be grant_<lowercase uuid>');
  assert.equal(grant.managerSessionID, WORKER);
  assert.equal(grant.active, true);

  // No worker or native authority changes: the ledger row is untouched.
  assert.deepEqual(h.nativeRows('workers'), workersBefore, 'delegate must not change main.workers');

  // The delegate can read the granted goal but nothing else of the owner.
  const read = await h.store.read({ goal_id: goalA.goalID }, WORKER);
  assertGoalRecord(read.goal, { title: 'A', brief: 'a', owner: OWNER });
  assert.equal(await h.store.read({ goal_id: goalB.goalID }, WORKER), null, 'grant does not reach other goals');
  await h.unchanged(() => expectRefusal(() =>
    h.store.delegate({ goal_id: goalB.goalID, manager: WORKER_B }, WORKER),
    'delegate cannot act for the owner on another goal'));
  await h.unchanged(() => expectRefusal(() =>
    h.store.link({ goal_id: goalB.goalID, kind: 'run', id: runId() }, WORKER),
    'delegate cannot link works to other goals'));
});

test('delegate targets must be exact non-self directly owned active workers', async t => {
  const h = harness(t);
  const goal = await h.store.create({ title: 'G', brief: 'g', idempotency_key: 'del-neg' }, OWNER);
  await h.store.create({ title: 'other manager goal', brief: 'b', idempotency_key: 'del-other' }, MANAGER2);

  for (const [label, target] of [
    ['the goal owner itself', OWNER],
    ['an unknown session', 'ses_org_unknown'],
    ['a worker owned by another manager', FOREIGN_WORKER],
    ['a retired worker of the owner', RETIRED_WORKER],
    ['a non-worker session with no ledger row', MANAGER2],
  ]) {
    await h.unchanged(() => expectRefusal(() =>
      h.store.delegate({ goal_id: goal.goalID, manager: target }, OWNER),
      `delegate to ${label}`));
  }
  await h.unchanged(() => expectRefusal(() =>
    h.store.delegate({ goal_id: goalId(), manager: WORKER }, OWNER),
    'delegate on an unknown goal'));
  await h.unchanged(() => expectRefusal(() =>
    h.store.delegate({ goal_id: goal.goalID, manager: WORKER }, MANAGER2),
    'delegate on a foreign goal by a second same-location manager'));
  await h.unchanged(() => mustThrow(() =>
    h.store.delegate({ goal_id: goal.goalID }, OWNER), 'delegate without manager'));
  await h.unchanged(() => mustThrow(() =>
    h.store.delegate({ goal_id: goal.goalID, manager: 123 }, OWNER), 'delegate with non-string manager'));
});

test('delegation is one-hop: delegates cannot re-delegate or inherit manager authority', async t => {
  const h = harness(t);
  const goal = await h.store.create({ title: 'G', brief: 'g', idempotency_key: 'one-hop' }, OWNER);
  await h.store.delegate({ goal_id: goal.goalID, manager: WORKER }, OWNER);

  await h.unchanged(() => expectRefusal(() =>
    h.store.delegate({ goal_id: goal.goalID, manager: WORKER_B }, WORKER),
    're-delegation by a delegate'));
  await h.unchanged(() => expectRefusal(() =>
    h.store.revoke({ goal_id: goal.goalID, grant_id: 'grant_00000000-0000-0000-0000-000000000000' }, WORKER),
    'revocation by a delegate'));
  // The ledger itself is unchanged by the delegate's attempts.
  const ownerRead = await h.store.read({ goal_id: goal.goalID }, OWNER);
  assert.equal(ownerRead.grants.length, 1);
  assert.equal(ownerRead.grants[0].managerSessionID, WORKER);
  assert.equal(ownerRead.grants[0].active, true);
});

test('read projection: owner sees links and grants, delegate sees own links only, revoked delegate sees nothing', async t => {
  const h = harness(t);
  const goal = await h.store.create({ title: 'G', brief: BRIEF, idempotency_key: 'proj-1' }, OWNER);
  const asgOwner = asgId();
  const runWorker = runId();
  h.seedAssignment({ id: asgOwner, manager: OWNER, worker: WORKER });
  h.seedRun({ id: runWorker, manager: WORKER });

  const grant = await h.store.delegate({ goal_id: goal.goalID, manager: WORKER }, OWNER);
  const ownerLink = await h.store.link({ goal_id: goal.goalID, kind: 'assignment', id: asgOwner }, OWNER);
  const workerLink = await h.store.link({ goal_id: goal.goalID, kind: 'run', id: runWorker }, WORKER);

  // Read-projection shape first: this is the shape the frozen contract pins.
  const ownerRead = await h.store.read({ goal_id: goal.goalID }, OWNER);
  assertReadProjectionShape(ownerRead);
  assertGoalRecord(ownerRead.goal, { title: 'G', brief: BRIEF, owner: OWNER });
  assertLinksEqual(ownerRead.links, [
    { kind: 'assignment', id: asgOwner, managerSessionID: OWNER },
    { kind: 'run', id: runWorker, managerSessionID: WORKER },
  ]);
  assert.deepEqual(ownerRead.grants, [{ grantID: grant.grantID, managerSessionID: WORKER, active: true }]);

  // Then the mutation-return projections.
  assert.deepEqual(ownerLink, { kind: 'assignment', id: asgOwner, managerSessionID: OWNER });
  assert.deepEqual(workerLink, { kind: 'run', id: runWorker, managerSessionID: WORKER });

  const delegateRead = await h.store.read({ goal_id: goal.goalID }, WORKER);
  assertReadProjectionShape(delegateRead);
  assertGoalRecord(delegateRead.goal, { title: 'G', brief: BRIEF, owner: OWNER });
  assert.deepEqual(delegateRead.links, [{ kind: 'run', id: runWorker, managerSessionID: WORKER }],
    'delegate sees only its own links');
  // INTERPRETATION: grants are owner-only; a delegate either gets no grants
  // key or an empty one, never another manager's grants.
  assert.ok(!('grants' in delegateRead)
    || (Array.isArray(delegateRead.grants) && delegateRead.grants.length === 0),
    'delegate read must not expose grants');

  // Revocation removes the delegate's view but not the retained history.
  await h.store.revoke({ goal_id: goal.goalID, grant_id: grant.grantID }, OWNER);
  assert.equal(await h.store.read({ goal_id: goal.goalID }, WORKER), null,
    'revoked delegate cannot see the goal');
  const afterRevoke = await h.store.read({ goal_id: goal.goalID }, OWNER);
  assertLinksEqual(afterRevoke.links, [
    { kind: 'assignment', id: asgOwner, managerSessionID: OWNER },
    { kind: 'run', id: runWorker, managerSessionID: WORKER },
  ], 'owner retains historical association metadata');
  assert.deepEqual(afterRevoke.grants, [{ grantID: grant.grantID, managerSessionID: WORKER, active: false }]);
});

test('link records exact caller-owned work and never mutates native rows', async t => {
  const h = harness(t);
  const goal = await h.store.create({ title: 'G', brief: 'g', idempotency_key: 'link-1' }, OWNER);
  const asg = asgId();
  const run = runId();
  const graph = graphId();
  h.seedAssignment({ id: asg, manager: OWNER, worker: WORKER });
  h.seedRun({ id: run, manager: OWNER });
  h.seedGraphRun({ id: graph, manager: OWNER });
  const assignmentBefore = h.row('assignments', asg);
  const runBefore = h.row('crew_playbook_runs', run);
  const graphBefore = h.row('crew_playbook_graph_runs', graph);
  const workersBefore = h.nativeRows('workers');

  const asgLink = await h.store.link({ goal_id: goal.goalID, kind: 'assignment', id: asg }, OWNER);
  const runLink = await h.store.link({ goal_id: goal.goalID, kind: 'run', id: run }, OWNER);
  const graphLink = await h.store.link({ goal_id: goal.goalID, kind: 'run', id: graph }, OWNER);

  // Read projection first (the shape the frozen contract pins), then the
  // mutation returns.
  const read = await h.store.read({ goal_id: goal.goalID }, OWNER);
  assertLinksEqual(read.links, [
    { kind: 'assignment', id: asg, managerSessionID: OWNER },
    { kind: 'run', id: run, managerSessionID: OWNER },
    { kind: 'run', id: graph, managerSessionID: OWNER },
  ]);
  assert.deepEqual(asgLink, { kind: 'assignment', id: asg, managerSessionID: OWNER });
  assert.deepEqual(runLink, { kind: 'run', id: run, managerSessionID: OWNER });
  assert.deepEqual(graphLink, { kind: 'run', id: graph, managerSessionID: OWNER });

  // Immutable link: replaying the same link is a stable no-op.
  const replay = await h.unchanged(() =>
    h.store.link({ goal_id: goal.goalID, kind: 'assignment', id: asg }, OWNER));
  assert.deepEqual(replay, asgLink, 'link replay returns the same projection without writing');

  // No native authority changes through links.
  assert.deepEqual(h.row('assignments', asg), assignmentBefore);
  assert.deepEqual(h.row('crew_playbook_runs', run), runBefore);
  assert.deepEqual(h.row('crew_playbook_graph_runs', graph), graphBefore);
  assert.deepEqual(h.nativeRows('workers'), workersBefore);
});

test('link rejects malformed kinds, prefix/kind mismatches and unsupported run_ IDs', async t => {
  const h = harness(t);
  const goal = await h.store.create({ title: 'G', brief: 'g', idempotency_key: 'link-neg' }, OWNER);
  const asg = asgId();
  const run = runId();
  h.seedAssignment({ id: asg, manager: OWNER, worker: WORKER });
  h.seedRun({ id: run, manager: OWNER });

  for (const [label, input] of [
    ['built-in fixed run_ ID lacking a persisted project pin', { goal_id: goal.goalID, kind: 'run', id: `run_${randomUUID()}` }],
    ['assignment kind with a run ID', { goal_id: goal.goalID, kind: 'assignment', id: run }],
    ['run kind with an assignment ID', { goal_id: goal.goalID, kind: 'run', id: asg }],
    ['unknown kind', { goal_id: goal.goalID, kind: 'report', id: asg }],
    ['missing kind', { goal_id: goal.goalID, id: asg }],
    ['missing id', { goal_id: goal.goalID, kind: 'assignment' }],
    ['non-string id', { goal_id: goal.goalID, kind: 'run', id: 9 }],
    ['malformed goal_id', { goal_id: 'goal-not-a-uuid', kind: 'run', id: run }],
  ]) {
    await h.unchanged(() => mustThrow(() => h.store.link(input, OWNER), `link malformed (${label})`));
  }
});

test('link refuses foreign or caller-unowned work and foreign goals without writing', async t => {
  const h = harness(t);
  const goal = await h.store.create({ title: 'mine', brief: 'm', idempotency_key: 'link-foreign' }, OWNER);
  const foreignGoal = await h.store.create({ title: 'theirs', brief: 't', idempotency_key: 'link-foreign-2' }, MANAGER2);

  const asgForeign = asgId();
  const asgOwner = asgId();
  const asgCrossWorker = asgId();
  const runForeign = runId();
  const runForeignProject = runId();
  const graphForeign = graphId();
  h.seedAssignment({ id: asgForeign, manager: MANAGER2, worker: FOREIGN_WORKER });
  h.seedAssignment({ id: asgOwner, manager: OWNER, worker: WORKER });
  h.seedAssignment({ id: asgCrossWorker, manager: OWNER, worker: CROSS });
  h.seedRun({ id: runForeign, manager: MANAGER2 });
  h.seedRun({ id: runForeignProject, manager: OWNER, project: 'project-b' });
  h.seedGraphRun({ id: graphForeign, manager: MANAGER2 });

  for (const [label, input, actor] of [
    ['assignment owned by another manager', { goal_id: goal.goalID, kind: 'assignment', id: asgForeign }, OWNER],
    ['assignment whose worker is outside the native scope', { goal_id: goal.goalID, kind: 'assignment', id: asgCrossWorker }, OWNER],
    ['run owned by another manager', { goal_id: goal.goalID, kind: 'run', id: runForeign }, OWNER],
    ['run pinned to a different project', { goal_id: goal.goalID, kind: 'run', id: runForeignProject }, OWNER],
    ['graph run owned by another manager', { goal_id: goal.goalID, kind: 'run', id: graphForeign }, OWNER],
    ['unknown work ID', { goal_id: goal.goalID, kind: 'run', id: runId() }, OWNER],
    ['unknown goal', { goal_id: goalId(), kind: 'run', id: runId() }, OWNER],
    ['goal of another manager without any grant', { goal_id: goal.goalID, kind: 'assignment', id: asgForeign }, MANAGER2],
    ['work owned by another manager on the actor\'s own goal', { goal_id: foreignGoal.goalID, kind: 'assignment', id: asgOwner }, MANAGER2],
  ]) {
    await h.unchanged(() => expectRefusal(() => h.store.link(input, actor), `link refused (${label})`));
  }
});

test('revoke is append-only by exact grant ID; regrant uses a new grant that stale revokes cannot hit', async t => {
  const h = harness(t);
  const goal = await h.store.create({ title: 'G', brief: 'g', idempotency_key: 'revoke-1' }, OWNER);

  const g1 = await h.store.delegate({ goal_id: goal.goalID, manager: WORKER }, OWNER);
  assert.ok(await h.store.read({ goal_id: goal.goalID }, WORKER), 'delegate can read before revocation');

  const revoked = await h.store.revoke({ goal_id: goal.goalID, grant_id: g1.grantID }, OWNER);
  assert.equal(await h.store.read({ goal_id: goal.goalID }, WORKER), null, 'revoked delegate cannot read');

  // Stable no-op replay of the same revocation.
  const replay = await h.unchanged(() =>
    h.store.revoke({ goal_id: goal.goalID, grant_id: g1.grantID }, OWNER));

  // Regrant: a new grant generation with a new ID.
  const g2 = await h.store.delegate({ goal_id: goal.goalID, manager: WORKER }, OWNER);
  assert.notEqual(g2.grantID, g1.grantID, 'regrant requires a new grant ID');
  assert.equal(g2.active, true);
  assert.ok(await h.store.read({ goal_id: goal.goalID }, WORKER), 'new generation restores access');

  // Stale revoke: the old generation's revocation cannot hit the successor.
  const stale = await h.store.revoke({ goal_id: goal.goalID, grant_id: g1.grantID }, OWNER);
  assert.ok(await h.store.read({ goal_id: goal.goalID }, WORKER), 'stale revoke does not suspend the successor');
  const ownerRead = await h.store.read({ goal_id: goal.goalID }, OWNER);
  assert.deepEqual(ownerRead.grants, [
    { grantID: g1.grantID, managerSessionID: WORKER, active: false },
    { grantID: g2.grantID, managerSessionID: WORKER, active: true },
  ], 'revocation history is append-only and retained');

  // Return-projection shapes last: the frozen grant projection has exactly
  // grantID, managerSessionID and active.
  assert.deepEqual(revoked, { grantID: g1.grantID, managerSessionID: WORKER, active: false });
  assert.deepEqual(replay, revoked, 'revoke replay returns the same revoked projection');
  assert.deepEqual(stale, revoked, 'stale revoke is a no-op on the already-revoked generation');

  // Only the goal owner may revoke.
  await h.unchanged(() => expectRefusal(() =>
    h.store.revoke({ goal_id: goal.goalID, grant_id: g2.grantID }, WORKER), 'revoke by the delegate'));
  await h.unchanged(() => expectRefusal(() =>
    h.store.revoke({ goal_id: goal.goalID, grant_id: g2.grantID }, MANAGER2), 'revoke by a foreign manager'));
  await h.unchanged(() => expectRefusal(() =>
    h.store.revoke({ goal_id: goalId(), grant_id: g2.grantID }, OWNER), 'revoke on an unknown goal'));
  await h.unchanged(() => expectRefusal(() =>
    h.store.revoke({ goal_id: goal.goalID, grant_id: 'grant_00000000-0000-0000-0000-000000000000' }, OWNER),
    'revoke of an unknown grant'));
  await h.unchanged(() => mustThrow(() =>
    h.store.revoke({ goal_id: goal.goalID }, OWNER), 'revoke without grant_id'));
  assert.ok(await h.store.read({ goal_id: goal.goalID }, WORKER), 'g2 remains active after refused revocations');
});

test('retirement suspends delegate access through a live ledger check from a second database', async t => {
  const h = harness(t);
  const goal = await h.store.create({ title: 'G', brief: 'g', idempotency_key: 'retire-1' }, OWNER);
  const run = runId();
  h.seedRun({ id: run, manager: WORKER });
  await h.store.delegate({ goal_id: goal.goalID, manager: WORKER }, OWNER);
  const firstLink = await h.store.link({ goal_id: goal.goalID, kind: 'run', id: run }, WORKER);
  assert.ok(firstLink, 'active delegate can link');
  const beforeRetirement = h.digest();

  // A second database connection retires the worker concurrently. It is
  // closed before the harness cleanup so the temporary directory can be
  // removed on Windows.
  const second = new DatabaseSync(h.dbPath);
  try {
    second.prepare(`UPDATE workers SET status='retired' WHERE session_id=?`).run(WORKER);

    assert.equal(await h.store.read({ goal_id: goal.goalID }, WORKER), null,
      'retired delegate cannot read despite an active grant');
    await expectRefusal(() =>
      h.store.link({ goal_id: goal.goalID, kind: 'run', id: runId() }, WORKER),
      'retired delegate cannot link');
    await expectRefusal(() =>
      h.store.delegate({ goal_id: goal.goalID, manager: WORKER_B }, WORKER),
      'retired delegate cannot delegate');

    // The owner still sees the goal; the grant itself is untouched by the
    // suspension (retirement is a live check, not a persisted revocation).
    const ownerRead = await h.store.read({ goal_id: goal.goalID }, OWNER);
    assert.equal(ownerRead.grants.length, 1);
    assert.equal(ownerRead.grants[0].managerSessionID, WORKER);
    assert.equal(ownerRead.grants[0].active, true,
      'retirement suspends access via a live ledger check, not by mutating the grant');

    // Un-retiring restores access: the suspension was never a write.
    second.prepare(`UPDATE workers SET status='active' WHERE session_id=?`).run(WORKER);
    assert.ok(await h.store.read({ goal_id: goal.goalID }, WORKER),
      'live check re-admits a delegate whose ledger row is active again');
    assert.equal(h.digest(), beforeRetirement, 'retirement suspension wrote nothing');
  } finally {
    try { second.close(); } catch { /* already closed */ }
  }
});

test('acting session scope is rechecked after target awaits', async t => {
  const h = harness(t);
  const goal = await h.store.create({ title: 'G', brief: 'g', idempotency_key: 'race-1' }, OWNER);
  const run = runId();
  h.seedRun({ id: run, manager: OWNER });

  // Control: without a mid-flight change the operations succeed.
  const controlGrant = await h.store.delegate({ goal_id: goal.goalID, manager: WORKER }, OWNER);
  assert.equal(controlGrant.active, true);
  const controlLink = await h.store.link({ goal_id: goal.goalID, kind: 'run', id: run }, OWNER);
  assert.ok(controlLink);

  // Race: the actor passes the first native read, then is archived before
  // the post-await recheck. Both mutations must be refused.
  h.setFlipArchiveAfterAllow(OWNER);
  await h.unchanged(() => expectRefusal(() =>
    h.store.delegate({ goal_id: goal.goalID, manager: WORKER_B }, OWNER),
    'delegate after the acting session is archived mid-flight'));
  h.resetActor(OWNER);

  h.setFlipArchiveAfterAllow(OWNER);
  await h.unchanged(() => expectRefusal(() =>
    h.store.link({ goal_id: goal.goalID, kind: 'run', id: run }, OWNER),
    'link after the acting session is archived mid-flight'));
  h.resetActor(OWNER);
});

test('restart over the same database preserves state without initialize and without writes', async t => {
  const h = harness(t);
  const goal = await h.store.create({ title: 'persisted', brief: BRIEF, idempotency_key: 'restart-1' }, OWNER);
  const other = await h.store.create({ title: 'other manager', brief: 'b', idempotency_key: 'restart-2' }, MANAGER2);
  const asg = asgId();
  h.seedAssignment({ id: asg, manager: OWNER, worker: WORKER });
  const grant = await h.store.delegate({ goal_id: goal.goalID, manager: WORKER }, OWNER);
  await h.store.link({ goal_id: goal.goalID, kind: 'assignment', id: asg }, OWNER);
  await h.store.revoke({ goal_id: goal.goalID, grant_id: grant.grantID }, OWNER);
  const grant2 = await h.store.delegate({ goal_id: goal.goalID, manager: WORKER }, OWNER);

  const ownerReadBefore = await h.store.read({ goal_id: goal.goalID }, OWNER);
  const listBefore = await h.store.list({ limit: 50 }, OWNER);
  const digestBefore = h.digest();

  h.reopen();
  const store2 = h.rebuildStoreWithInitialize(false);
  const ownerReadAfter = await store2.read({ goal_id: goal.goalID }, OWNER);
  assert.deepEqual(ownerReadAfter, ownerReadBefore, 'owner projection survives restart byte-for-byte');
  const listAfter = await store2.list({ limit: 50 }, OWNER);
  assert.deepEqual(listAfter.items.map(i => i.goalID), listBefore.items.map(i => i.goalID));
  assert.deepEqual(listAfter.nextAfter ?? null, listBefore.nextAfter ?? null);
  assert.ok(await store2.read({ goal_id: goal.goalID }, WORKER), 'regranted delegate access survives restart');
  assert.equal(await store2.read({ goal_id: other.goalID }, OWNER), null, 'scope pinning survives restart');

  // initialize=false wrote nothing.
  assert.equal(h.digest(), digestBefore, 'reopening with initialize=false must not write');

  // New work through the restarted store still functions.
  const fresh = await store2.create({ title: 'after restart', brief: 'b', idempotency_key: 'restart-3' }, OWNER);
  assertGoalRecord(fresh, { title: 'after restart', brief: 'b', owner: OWNER });
});

test('reads, lists and refusals never write or send', async t => {
  const h = harness(t);
  const goal = await h.store.create({ title: 'G', brief: 'g', idempotency_key: 'nowrite-1' }, OWNER);
  const asg = asgId();
  h.seedAssignment({ id: asg, manager: OWNER, worker: WORKER });
  await h.store.delegate({ goal_id: goal.goalID, manager: WORKER }, OWNER);
  await h.store.link({ goal_id: goal.goalID, kind: 'assignment', id: asg }, OWNER);
  const start = h.digest();

  await h.store.read({ goal_id: goal.goalID }, OWNER);
  await h.store.read({ goal_id: goal.goalID }, WORKER);
  assert.equal(await h.store.read({ goal_id: goalId() }, OWNER), null);
  assert.equal(await h.store.read({ goal_id: goal.goalID }, MANAGER2), null);
  await h.store.list({ limit: 50 }, OWNER);
  await h.store.list({ limit: 50, after: goal.goalID }, OWNER);
  await expectRefusal(() =>
    h.store.delegate({ goal_id: goal.goalID, manager: FOREIGN_WORKER }, OWNER), 'refused delegate');
  await expectRefusal(() =>
    h.store.link({ goal_id: goal.goalID, kind: 'run', id: runId() }, OWNER), 'refused link');
  await expectRefusal(() =>
    h.store.revoke({ goal_id: goal.goalID, grant_id: 'grant_00000000-0000-0000-0000-000000000000' }, OWNER),
    'refused revoke');
  await mustThrow(() =>
    h.store.create({ title: 'G', brief: 'other', idempotency_key: 'nowrite-1' }, OWNER), 'conflicting create');

  assert.equal(h.digest(), start, 'no read, list or refusal may change the database');
});

test('schema drift is refused: initialize=false on an empty or tampered database throws', async t => {
  const root = tempRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const allowSession = async () => true;

  // Empty database, no organization tables at all.
  {
    const db = new DatabaseSync(join(root, 'drift-empty.db'));
    createNativeSchema(db);
    let store = null;
    let threw = false;
    try {
      store = createOrganizationGoals({ db, scope: SCOPE_A, allowSession, initialize: false });
    } catch {
      threw = true;
    }
    if (!threw) {
      try {
        const record = await store.create({ title: 'x', brief: 'y', idempotency_key: 'drift-empty' }, OWNER);
        if (record && record.goalID) assert.fail('create must not silently succeed without persisted tables');
      } catch {
        threw = true;
      }
    }
    assert.ok(threw, 'missing schema with initialize=false must throw at construction or first use');
    db.close();
  }

  // Tampered schema: an organization table is dropped or gains a stray
  // column; reopening with initialize=false must not silently continue.
  for (const tamper of ['drop', 'add-column']) {
    const dbPath = join(root, `drift-${tamper}.db`);
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    createNativeSchema(db);
    const seeded = createOrganizationGoals({ db, scope: SCOPE_A, allowSession, initialize: true });
    const goal = await seeded.create({ title: 'seed', brief: 'b', idempotency_key: `drift-${tamper}` }, OWNER);
    assert.ok(goal.goalID);
    const orgTables = db.prepare(
      `SELECT name FROM sqlite_master
       WHERE type='table' AND name NOT LIKE 'sqlite_%'
         AND name NOT IN ('workers','assignments','crew_playbook_runs','crew_playbook_graph_runs')
       ORDER BY name`
    ).all().map(r => r.name);
    assert.ok(orgTables.length >= 1, 'goal tables must exist after initialization');
    const target = orgTables[0];
    const quoted = `"${target.replace(/"/g, '""')}"`;
    if (tamper === 'drop') {
      db.exec(`DROP TABLE ${quoted}`);
    } else {
      db.exec(`ALTER TABLE ${quoted} ADD COLUMN org_drift_probe TEXT`);
    }
    db.close();

    const reopened = new DatabaseSync(dbPath);
    let threw = false;
    let store = null;
    try {
      store = createOrganizationGoals({ db: reopened, scope: SCOPE_A, allowSession, initialize: false });
    } catch {
      threw = true;
    }
    if (!threw) {
      for (const attempt of [
        () => store.read({ goal_id: goal.goalID }, OWNER),
        () => store.list({ limit: 10 }, OWNER),
      ]) {
        try { await attempt(); } catch { threw = true; }
      }
    }
    assert.ok(threw, `schema drift (${tamper}) with initialize=false must throw, not silently continue`);
    reopened.close();
  }
});

test('goals are pinned to their original location and invisible to other scopes', async t => {
  const h = harness(t, { scope: SCOPE_A });
  const goalA = await h.store.create({ title: 'in A', brief: 'a', idempotency_key: 'scope-a' }, OWNER);

  const second = new DatabaseSync(h.dbPath);
  try {
    const storeB = createOrganizationGoals({
      db: second, scope: SCOPE_B,
      allowSession: async sessionID => {
        const record = h.states.get(sessionID);
        return !!record && record.projectID === SCOPE_B.projectID
          && record.directory === SCOPE_B.directory && (record.time?.archived ?? null) === null;
      },
      initialize: true,
    });
    const goalB = await storeB.create({ title: 'in B', brief: 'b', idempotency_key: 'scope-b' }, OWNER_B);

    const listA = await h.store.list({ limit: 50 }, OWNER);
    assert.equal(listA.items.length, 1);
    assert.equal(listA.items[0].goalID, goalA.goalID);
    assert.equal(await h.store.read({ goal_id: goalB.goalID }, OWNER), null,
      'a goal created in another scope is invisible');

    const listB = await storeB.list({ limit: 50 }, OWNER_B);
    assert.equal(listB.items.length, 1);
    assert.equal(listB.items[0].goalID, goalB.goalID);
    assert.equal(await storeB.read({ goal_id: goalA.goalID }, OWNER_B), null,
      'a goal from the first scope is invisible to the second');

    // Delegation stays anchored to the goal's original location.
    const grant = await h.store.delegate({ goal_id: goalA.goalID, manager: WORKER }, OWNER);
    assert.equal(grant.active, true);
    assert.ok(await h.store.read({ goal_id: goalA.goalID }, WORKER), 'delegate reads through the original scope');
    assert.equal(await storeB.read({ goal_id: goalA.goalID }, WORKER), null,
      'the delegate has no access through a different location scope');
  } finally {
    try { second.close(); } catch { /* already closed */ }
  }
});

test('links and grants per goal are bounded', async t => {
  const h = harness(t);
  const goal = await h.store.create({ title: 'bounded', brief: 'b', idempotency_key: 'bounded-1' }, OWNER);
  const workerInsert = h.db.prepare(
    `INSERT INTO workers (session_id, name, title, role, manager, hired_at, status)
     VALUES (?,?,?,?,?,?,'active')`
  );
  const runInsert = h.db.prepare(
    `INSERT INTO crew_playbook_runs
       (id, manager_session, project_id, idempotency_key, payload_hash, team_id, team_revision,
        team_digest, workflow_id, workflow_revision, workflow_digest, worker, role_id, step_id,
        instructions, brief, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  );
  const PROBE = 1000;

  let grants = 0;
  let grantRefusal = null;
  for (let i = 0; i < PROBE && !grantRefusal; i += 1) {
    const sessionID = `ses_org_bound_worker_${i}`;
    workerInsert.run(sessionID, `bound-${i}`, `worker: bound-${i}`, 'synthetic role', OWNER, Date.now() - 1000);
    let result;
    let threw = null;
    try {
      result = await h.store.delegate({ goal_id: goal.goalID, manager: sessionID }, OWNER);
    } catch (error) { threw = error; }
    if (threw !== null || result === null || result === undefined) { grantRefusal = threw ?? result; break; }
    grants += 1;
  }
  assert.ok(grantRefusal,
    `grants per goal must be bounded: no bound observed within ${grants} grants`);

  let links = 0;
  let linkRefusal = null;
  for (let i = 0; i < PROBE && !linkRefusal; i += 1) {
    const id = runId();
    runInsert.run(id, OWNER, SCOPE_A.projectID, `key-${id}`, 'a'.repeat(64), 'team', 1,
      'b'.repeat(64), 'flow', 1, 'c'.repeat(64), WORKER, 'author', 'draft', 'instructions', 'brief', Date.now());
    let result;
    let threw = null;
    try {
      result = await h.store.link({ goal_id: goal.goalID, kind: 'run', id }, OWNER);
    } catch (error) { threw = error; }
    if (threw !== null || result === null || result === undefined) { linkRefusal = threw ?? result; break; }
    links += 1;
  }
  assert.ok(linkRefusal,
    `links per goal must be bounded: no bound observed within ${links} links`);
});

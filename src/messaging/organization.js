// OpenCrew organization: goals, a work queue with schedules, and budgets.
//
// Goals give tracked work a purpose. A goal can have sub-goals and moves
// between active, done and dropped. Assignments link to a goal, and the goal's
// progress is counted from those assignments, never typed in by hand.
//
// The queue is a manager's backlog. A queued task waits for a free worker
// (one named worker, or any active worker of that manager) and is then handed
// over as an ordinary tracked assignment through the same opencrew_assign
// path a manager uses, with all of its ownership and project checks. A
// schedule adds a queued task every N minutes. Dispatch costs no model turn:
// the plugin's existing poller looks at the mailbox, and the only session
// woken is the worker that receives the task.
//
// Budgets cap what workers spend, in US dollars, using the cost OpenCode
// reports for each worker session. A budget covers one worker, each worker,
// or the whole crew, for all time or per calendar month (UTC). At 80% the
// manager gets one warning; at 100% the manager gets one notice and the
// worker gets no new tracked work (queue, assign or hire) until the limit is
// raised or the month turns. Work already running is not stopped unless the
// budgetInterrupt option is on.
//
// Spend rolls up a crew hierarchy: a worker that leads its own crew (see
// sub-crews.js) is charged for its crew's spend too, a crew budget counts
// every worker below the manager at any depth, and a sub-crew can take no
// new work while a budget above it is used up.
//
// Every write is one SQLite transaction. Several OpenCode windows can share a
// mailbox: a queued task is claimed with a compare-and-set before dispatch,
// and dispatch reuses one idempotency key per task, so a crash or a second
// window can repeat the call but never creates a second assignment.

import { randomBytes } from 'node:crypto';
import { ManagerControlError, managerOf, requireInput, findOwnedWorker, recheckOwnedWorker } from './manager-controls.js';
import { descendantsOf, managersAbove as managersAboveIn } from './sub-crews.js';

export const ORGANIZATION_TABLES = Object.freeze(['org_goals', 'org_goal_links', 'org_queue', 'org_schedules', 'org_budgets', 'org_cost_seen', 'org_cost_baselines', 'org_budget_notices', 'org_queue_state']);

const GOAL_STATUSES = ['active', 'done', 'dropped'];
const BUSY_STATUSES = ['open', 'picked_up', 'blocked', 'changes_requested'];
const DONE_STATUSES = ['accepted', 'reviewed'];
const BUDGET_SCOPES = ['worker', 'each', 'crew'];
const BUDGET_PERIODS = ['monthly', 'total'];
const MAX_TITLE = 200;
const MAX_TEXT = 20_000;
const MAX_KEY = 120;
const MIN_EVERY_MIN = 5;
const MAX_EVERY_MIN = 60 * 24 * 31;
const MAX_DISPATCH_TRIES = 5;
const WARN_AT = 0.8;
const NOTICE_SENDER = 'opencrew';

const now = () => Date.now();
const shortId = prefix => `${prefix}_${randomBytes(5).toString('hex')}`;

export function readOrganizationOptions(options) {
  const value = options?.organization;
  const all = value !== false;
  const part = key => all && (value === undefined || value === true || value?.[key] !== false);
  const pick = (key, fallback, min, max) => {
    const v = options?.[key];
    return Number.isSafeInteger(v) && v >= min && v <= max ? v : fallback;
  };
  return Object.freeze({
    goals: part('goals'),
    queue: part('queue'),
    budgets: part('budgets'),
    budgetCheckMs: pick('budgetCheckMs', 60_000, 20, 3_600_000),
    budgetInterrupt: options?.budgetInterrupt === true,
  });
}

export function applyOrganizationSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS org_goals (
      id TEXT PRIMARY KEY,
      manager_session TEXT NOT NULL,
      parent_id TEXT,
      title TEXT NOT NULL,
      brief TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('active','done','dropped')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_org_goals_manager ON org_goals(manager_session, status);
    CREATE TABLE IF NOT EXISTS org_goal_links (
      assignment_id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_org_goal_links_goal ON org_goal_links(goal_id);
    CREATE TABLE IF NOT EXISTS org_queue (
      id TEXT PRIMARY KEY,
      manager_session TEXT NOT NULL,
      goal_id TEXT,
      schedule_id TEXT,
      text TEXT NOT NULL,
      target_worker TEXT,
      priority INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('queued','dispatching','dispatched','failed','cancelled')),
      worker_session TEXT,
      dispatch_text TEXT,
      assignment_id TEXT,
      attempt_id TEXT,
      skip_workers TEXT NOT NULL DEFAULT '[]',
      tries INTEGER NOT NULL DEFAULT 0,
      idempotency_key TEXT,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (manager_session, idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS idx_org_queue_status ON org_queue(status, manager_session, priority, created_at);
    CREATE INDEX IF NOT EXISTS idx_org_queue_worker ON org_queue(worker_session, status);
    CREATE TABLE IF NOT EXISTS org_queue_state (
      manager_session TEXT PRIMARY KEY,
      paused INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS org_schedules (
      id TEXT PRIMARY KEY,
      manager_session TEXT NOT NULL,
      goal_id TEXT,
      text TEXT NOT NULL,
      target_worker TEXT,
      priority INTEGER NOT NULL DEFAULT 0,
      every_ms INTEGER NOT NULL,
      next_run_at INTEGER NOT NULL,
      runs INTEGER NOT NULL DEFAULT 0,
      skipped INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('active','paused','removed')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_org_schedules_due ON org_schedules(status, next_run_at);
    CREATE TABLE IF NOT EXISTS org_budgets (
      id TEXT PRIMARY KEY,
      manager_session TEXT NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('worker','each','crew')),
      worker_session TEXT NOT NULL DEFAULT '',
      limit_usd REAL NOT NULL CHECK (limit_usd > 0),
      period TEXT NOT NULL CHECK (period IN ('monthly','total')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (manager_session, scope, worker_session)
    );
    CREATE TABLE IF NOT EXISTS org_cost_seen (
      worker_session TEXT PRIMARY KEY,
      cost REAL NOT NULL,
      period TEXT NOT NULL,
      observed_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS org_cost_baselines (
      worker_session TEXT NOT NULL,
      period TEXT NOT NULL,
      cost REAL NOT NULL,
      PRIMARY KEY (worker_session, period)
    );
    CREATE TABLE IF NOT EXISTS org_budget_notices (
      budget_id TEXT NOT NULL,
      subject TEXT NOT NULL,
      period TEXT NOT NULL,
      level INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (budget_id, subject, period, level)
    );
  `);
}

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* keep the original error */ }
    throw error;
  }
}

function text(input, key, { required = false, max = MAX_TEXT } = {}) {
  const value = input[key];
  if (value === undefined) {
    if (required) throw new ManagerControlError(`"${key}" is required.`);
    return undefined;
  }
  if (typeof value !== 'string' || (required && !value.trim())) throw new ManagerControlError(`"${key}" must be a non-empty string.`);
  if (value.length > max) throw new ManagerControlError(`"${key}" must be at most ${max} characters; nothing was saved.`);
  return value.trim();
}

function integer(input, key, { min, max, fallback }) {
  const value = input[key];
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new ManagerControlError(`"${key}" must be a whole number from ${min} to ${max}.`);
  return value;
}

function oneLine(value, max) {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

const usd = value => `$${(Math.round(value * 100) / 100).toFixed(2)}`;

export function periodKey(time, period) {
  if (period === 'total') return 'total';
  const d = new Date(time);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// "90", "90m", "2h", "1d" -> minutes.
export function parseEvery(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : NaN;
  const match = /^\s*(\d{1,6})\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)?\s*$/i.exec(String(value ?? ''));
  if (!match) return NaN;
  const n = Number(match[1]);
  const unit = (match[2] ?? 'm').toLowerCase()[0];
  return unit === 'd' ? n * 1440 : unit === 'h' ? n * 60 : n;
}

function describeEvery(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

export function createOrganization({ db, getSessionInfo, insertMail, admitMail, assign, stopWorker = null, budgetSteps = null, options = {}, log = () => {} }) {
  if (typeof assign !== 'function') throw new TypeError('createOrganization requires the opencrew_assign executor.');
  const config = readOrganizationOptions(options);
  applyOrganizationSchema(db);

  // ---- helpers ----

  function workerRow(session) {
    return db.prepare('SELECT * FROM workers WHERE session_id=?').get(session) ?? null;
  }

  // Managers above a session, nearest first (a worker can manage its own crew).
  function managersAbove(session) {
    return managersAboveIn(db, session);
  }

  function goalRow(id) {
    return typeof id === 'string' ? db.prepare('SELECT * FROM org_goals WHERE id=?').get(id.trim()) ?? null : null;
  }

  // The owner can change a goal. The owner's workers (at any depth) can read
  // it, so a task can point at its goal for context.
  function requireGoal(id, caller, { write = false } = {}) {
    const goal = goalRow(id);
    if (!goal) throw new ManagerControlError(`goal ${id} was not found.`);
    if (goal.manager_session === caller) return goal;
    if (!write && managersAbove(caller).includes(goal.manager_session)) return goal;
    throw new ManagerControlError(write ? `goal ${id} belongs to another manager; only its owner can change it.` : `goal ${id} was not found.`);
  }

  function resolveWorker(manager, key) {
    const row = findOwnedWorker(db, manager, key);
    if (!row) throw new ManagerControlError(`no active worker named or with ID "${key}" is managed by this session.`);
    if (row.ambiguous) throw new ManagerControlError(`worker name "${key}" is ambiguous; use the full session ID.`);
    return row;
  }

  function sendNotice(manager, body) {
    const row = {
      id: `sl_${now().toString(36)}_${randomBytes(4).toString('hex')}`,
      created_at: now(), from_session: NOTICE_SENDER, from_agent: 'opencrew', from_title: 'OpenCrew', from_dir: '',
      to_session: manager, to_title: '', text: `[opencrew] ${body}`, reply_to: null, kind: 'org_notice',
    };
    insertMail(row);
    return row;
  }

  async function admit(rows) {
    for (const row of rows) {
      try { await admitMail(row); } catch (e) { log(`organization notice ${row.id} admission deferred: ${e?.message ?? e}`); }
    }
  }

  function linkAssignment(goalID, assignmentID) {
    db.prepare(`INSERT INTO org_goal_links (assignment_id, goal_id, created_at) VALUES (?,?,?)
      ON CONFLICT(assignment_id) DO UPDATE SET goal_id=excluded.goal_id`).run(assignmentID, goalID, now());
  }

  // ---- budgets ----

  function observe(worker, cost, time = now()) {
    if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) return;
    const period = periodKey(time, 'monthly');
    const known = db.prepare('SELECT * FROM org_cost_seen WHERE worker_session=?').get(worker);
    // Unchanged spend writes nothing, so an open panel does not refresh for it.
    if (known && known.cost === cost && known.period === period &&
      db.prepare('SELECT 1 FROM org_cost_baselines WHERE worker_session=? AND period=?').get(worker, period)) return;
    transaction(db, () => {
      const seen = db.prepare('SELECT * FROM org_cost_seen WHERE worker_session=?').get(worker);
      if (!db.prepare('SELECT 1 FROM org_cost_baselines WHERE worker_session=? AND period=?').get(worker, period)) {
        // Spend before the first observation this month belongs to the month
        // it was last seen in; a worker never seen before started at zero.
        db.prepare('INSERT INTO org_cost_baselines (worker_session, period, cost) VALUES (?,?,?)').run(worker, period, seen ? Math.min(seen.cost, cost) : 0);
      }
      db.prepare(`INSERT INTO org_cost_seen (worker_session, cost, period, observed_at) VALUES (?,?,?,?)
        ON CONFLICT(worker_session) DO UPDATE SET cost=excluded.cost, period=excluded.period, observed_at=excluded.observed_at`).run(worker, cost, period, time);
    });
  }

  async function observeWorker(worker) {
    let info = null;
    try { info = await getSessionInfo(worker); } catch { info = null; }
    const cost = Number(info?.cost);
    if (info && info.cost != null && Number.isFinite(cost)) observe(worker, cost);
  }

  // Workers being retired: read their spend one last time. The budget check
  // only reads active workers, so spend between its last read and the fire
  // would otherwise never count.
  async function observeWorkers(ids) {
    for (const id of ids) await observeWorker(id);
  }

  // A worker and its own crew, at every depth.
  async function observeTree(worker) {
    await observeWorker(worker);
    for (const row of descendantsOf(db, worker)) await observeWorker(row.session_id);
  }

  function spent(worker, period, time = now()) {
    const seen = db.prepare('SELECT * FROM org_cost_seen WHERE worker_session=?').get(worker);
    if (!seen) return 0;
    if (period === 'total') return seen.cost;
    const key = periodKey(time, 'monthly');
    if (seen.period !== key) return 0;
    const base = db.prepare('SELECT cost FROM org_cost_baselines WHERE worker_session=? AND period=?').get(worker, key);
    return Math.max(0, seen.cost - (base?.cost ?? 0));
  }

  function crewSessions(manager) {
    return db.prepare('SELECT session_id FROM workers WHERE manager=?').all(manager).map(row => row.session_id);
  }

  // A worker's spend including its own crew's, fired members too: the money
  // was spent.
  function spentTree(worker, period, time = now()) {
    return descendantsOf(db, worker, { activeOnly: false })
      .reduce((sum, row) => sum + spent(row.session_id, period, time), spent(worker, period, time));
  }

  // The budgets that apply to one worker: its own (or the manager's "each"
  // default) and the crew total.
  function budgetsFor(manager, worker) {
    const rows = db.prepare('SELECT * FROM org_budgets WHERE manager_session=?').all(manager);
    const own = rows.find(row => row.scope === 'worker' && row.worker_session === worker) ?? rows.find(row => row.scope === 'each');
    const crew = rows.find(row => row.scope === 'crew');
    return [own, crew].filter(Boolean);
  }

  function usageOf(budget, worker, time = now()) {
    if (budget.scope === 'crew') {
      return descendantsOf(db, budget.manager_session, { activeOnly: false }).reduce((sum, row) => sum + spent(row.session_id, budget.period, time), 0);
    }
    return spentTree(worker, budget.period, time);
  }

  // Null when the worker may take new work; otherwise why not.
  function budgetBlock(manager, worker) {
    if (!config.budgets) return null;
    for (const budget of budgetsFor(manager, worker)) {
      const used = usageOf(budget, worker);
      if (used >= budget.limit_usd) {
        const whose = budget.scope === 'crew' ? 'the crew' : `worker ${workerRow(worker)?.name ?? worker}`;
        return `${whose} has used ${usd(used)} of its ${usd(budget.limit_usd)} ${budget.period === 'monthly' ? 'monthly ' : ''}budget`;
      }
    }
    return null;
  }

  // How close the nearest budget over a worker is to its limit, as
  // { fraction, whose }, or null without budgets. With no worker (a new
  // hire), only the crew budget counts. Model routing steps down a tier from
  // this.
  function budgetPressure(manager, worker = null) {
    if (!config.budgets) return null;
    const budgets = worker ? budgetsFor(manager, worker)
      : db.prepare(`SELECT * FROM org_budgets WHERE manager_session=? AND scope='crew'`).all(manager);
    let worst = null;
    for (const budget of budgets) {
      if (!(budget.limit_usd > 0)) continue;
      const fraction = usageOf(budget, worker) / budget.limit_usd;
      if (!worst || fraction > worst.fraction) {
        worst = { fraction, whose: budget.scope === 'crew' ? 'the crew' : `worker ${workerRow(worker)?.name ?? worker}` };
      }
    }
    return worst;
  }

  function crewBlock(manager) {
    if (!config.budgets) return null;
    const crew = db.prepare(`SELECT * FROM org_budgets WHERE manager_session=? AND scope='crew'`).get(manager);
    const used = crew ? usageOf(crew, null) : 0;
    if (crew && used >= crew.limit_usd) return `the crew has used ${usd(used)} of its ${usd(crew.limit_usd)} ${crew.period === 'monthly' ? 'monthly ' : ''}budget`;
    return aboveBlock(manager);
  }

  // A crew lead's own work is limited by every budget above it: its
  // manager's budget for it, and so on up to the top manager.
  function aboveBlock(session) {
    if (!config.budgets) return null;
    let current = session;
    for (const manager of managersAbove(session)) {
      const block = budgetBlock(manager, current);
      if (block) return `${block} (a budget set above your crew)`;
      current = manager;
    }
    return null;
  }

  // Record each 80% and 100% crossing once per budget, subject and period,
  // and tell the manager in the same transaction.
  function budgetNotices(time = now(), steps = new Map()) {
    const created = [];
    // Model routing step-downs ride on the notice for the budget that caused
    // them, each once.
    const stepText = (manager, subject) => {
      const ids = subject ? [subject] : crewSessions(manager);
      const lines = [];
      for (const id of ids) {
        if (steps.has(id)) lines.push(steps.get(id));
        steps.delete(id);
      }
      return lines.length ? ` ${lines.join(' ')}` : '';
    };
    const stops = [];
    const budgets = db.prepare('SELECT * FROM org_budgets').all();
    for (const budget of budgets) {
      const subjects = budget.scope === 'crew' ? [''] : budget.scope === 'worker' ? [budget.worker_session]
        : db.prepare(`SELECT session_id FROM workers WHERE manager=? AND status='active'`).all(budget.manager_session).map(row => row.session_id)
          .filter(id => !db.prepare(`SELECT 1 FROM org_budgets WHERE manager_session=? AND scope='worker' AND worker_session=?`).get(budget.manager_session, id));
      const period = periodKey(time, budget.period);
      for (const subject of subjects) {
        const used = usageOf(budget, subject || null, time);
        const level = used >= budget.limit_usd ? 100 : used >= budget.limit_usd * WARN_AT ? 80 : 0;
        if (!level) continue;
        transaction(db, () => {
          const done = db.prepare('SELECT 1 FROM org_budget_notices WHERE budget_id=? AND subject=? AND period=? AND level=?').get(budget.id, subject, period, level);
          if (done) return;
          db.prepare('INSERT INTO org_budget_notices (budget_id, subject, period, level, created_at) VALUES (?,?,?,?,?)').run(budget.id, subject, period, level, time);
          // A worker that jumps straight past 100% gets one notice, not two.
          if (level === 100) db.prepare('INSERT OR IGNORE INTO org_budget_notices (budget_id, subject, period, level, created_at) VALUES (?,?,?,80,?)').run(budget.id, subject, period, time);
          const whose = subject ? `Worker ${workerRow(subject)?.name ?? subject} (${subject})` : 'Your crew';
          const span = budget.period === 'monthly' ? 'monthly budget' : 'budget';
          const body = level === 100
            ? `BUDGET REACHED: ${whose} has used ${usd(used)} of its ${usd(budget.limit_usd)} ${span}. OpenCrew gives ${subject ? 'it' : 'the crew'} no new tracked work until you raise the limit with opencrew_budget${budget.period === 'monthly' ? ' or the month ends' : ''}. ${config.budgetInterrupt ? 'Its running turn was interrupted.' : 'Work already running was not stopped.'}${stepText(budget.manager_session, subject)}`
            : `BUDGET WARNING: ${whose} has used ${usd(used)} of its ${usd(budget.limit_usd)} ${span} (80%).${stepText(budget.manager_session, subject)} No reply needed.`;
          created.push(sendNotice(budget.manager_session, body));
          if (level === 100 && config.budgetInterrupt) {
            const targets = subject ? [subject] : crewSessions(budget.manager_session);
            for (const id of targets) stops.push({ manager: budget.manager_session, worker: id });
          }
        });
      }
    }
    return { created, stops };
  }

  let lastBudgetCheck = 0;
  async function checkBudgets(time = now(), { force = false } = {}) {
    if (!config.budgets) return [];
    if (!force && time - lastBudgetCheck < config.budgetCheckMs) return [];
    lastBudgetCheck = time;
    const managers = db.prepare('SELECT DISTINCT manager_session FROM org_budgets').all().map(row => row.manager_session);
    if (!managers.length) return [];
    const observed = new Set();
    for (const manager of managers) {
      // A crew lead's budget also counts its crew, at every depth.
      for (const row of descendantsOf(db, manager)) {
        if (observed.has(row.session_id)) continue;
        observed.add(row.session_id);
        await observeWorker(row.session_id);
      }
    }
    let steps = new Map();
    if (typeof budgetSteps === 'function') {
      try { steps = await budgetSteps(time) ?? new Map(); } catch (e) { log(`model tier step-down failed: ${e?.message ?? e}`); }
    }
    const { created, stops } = budgetNotices(time, steps);
    await admit(created);
    for (const stop of stops) {
      try { await stopWorker?.(stop.manager, stop.worker); } catch (e) { log(`budget stop of ${stop.worker} failed: ${e?.message ?? e}`); }
    }
    return created.map(row => `budget notice to ${row.to_session}`);
  }

  // ---- queue ----

  function isPaused(manager) {
    return !!db.prepare('SELECT paused FROM org_queue_state WHERE manager_session=?').get(manager)?.paused;
  }

  function workerBusy(worker) {
    const marks = BUSY_STATUSES.map(() => '?').join(',');
    if (db.prepare(`SELECT 1 FROM assignments WHERE worker_session=? AND status IN (${marks}) LIMIT 1`).get(worker, ...BUSY_STATUSES)) return true;
    return !!db.prepare(`SELECT 1 FROM org_queue WHERE worker_session=? AND status='dispatching' LIMIT 1`).get(worker);
  }

  function enqueue(manager, { text: body, goal = null, worker = null, priority = 0, schedule = null, key = null }) {
    if (key) {
      const prior = db.prepare('SELECT * FROM org_queue WHERE manager_session=? AND idempotency_key=?').get(manager, key);
      if (prior) return { job: prior, replayed: true };
    }
    const id = shortId('job');
    const time = now();
    db.prepare(`INSERT INTO org_queue (id, manager_session, goal_id, schedule_id, text, target_worker, priority, status, idempotency_key, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,'queued',?,?,?)`).run(id, manager, goal, schedule, body, worker, priority, key, time, time);
    return { job: db.prepare('SELECT * FROM org_queue WHERE id=?').get(id), replayed: false };
  }

  function dispatchText(job) {
    const goal = job.goal_id ? goalRow(job.goal_id) : null;
    return goal ? `${job.text}\n\nGoal: ${goal.title} (${goal.id}). Read it with opencrew_goal if you need the context.` : job.text;
  }

  // Pick and reserve a worker for the next job, in one transaction. Jobs go
  // by priority, then age; free workers by who has waited longest for work.
  function claimNext(manager) {
    return transaction(db, () => {
      if (isPaused(manager)) return null;
      const jobs = db.prepare(`SELECT * FROM org_queue WHERE manager_session=? AND status='queued' ORDER BY priority DESC, created_at ASC, id ASC LIMIT 50`).all(manager);
      if (!jobs.length) return null;
      const free = db.prepare(`SELECT w.* FROM workers w WHERE w.manager=? AND w.status='active'
        ORDER BY COALESCE((SELECT MAX(a.created_at) FROM assignments a WHERE a.worker_session=w.session_id), w.hired_at) ASC, w.session_id ASC`).all(manager)
        .filter(row => !workerBusy(row.session_id) && !budgetBlock(manager, row.session_id));
      for (const job of jobs) {
        const skip = new Set(JSON.parse(job.skip_workers || '[]'));
        const pick = job.target_worker ? free.find(row => row.session_id === job.target_worker) : free.find(row => !skip.has(row.session_id));
        if (!pick) continue;
        const body = dispatchText(job);
        const changed = db.prepare(`UPDATE org_queue SET status='dispatching', worker_session=?, dispatch_text=?, updated_at=? WHERE id=? AND status='queued'`)
          .run(pick.session_id, body, now(), job.id);
        if (Number(changed.changes) !== 1) continue;
        return db.prepare('SELECT * FROM org_queue WHERE id=?').get(job.id);
      }
      return null;
    });
  }

  async function dispatch(job) {
    const key = `queue:${job.id}`;
    let error = null;
    try {
      await assign({ worker: job.worker_session, text: job.dispatch_text, idempotency_key: key }, { sessionID: job.manager_session });
    } catch (e) {
      error = e;
    }
    const attempt = db.prepare(`SELECT id, assignment_id FROM assignment_attempts WHERE manager_session=? AND idempotency_source='assign:explicit' AND idempotency_key=?`)
      .get(job.manager_session, key);
    const notices = [];
    transaction(db, () => {
      const fresh = db.prepare('SELECT * FROM org_queue WHERE id=?').get(job.id);
      if (!fresh || fresh.status !== 'dispatching') return;
      if (attempt) {
        db.prepare(`UPDATE org_queue SET status='dispatched', assignment_id=?, attempt_id=?, last_error=NULL, updated_at=? WHERE id=?`)
          .run(attempt.assignment_id, attempt.id, now(), job.id);
        if (fresh.goal_id && goalRow(fresh.goal_id)) linkAssignment(fresh.goal_id, attempt.assignment_id);
        return;
      }
      const message = String(error?.message ?? error ?? 'no assignment was created').slice(0, 400);
      const tries = fresh.tries + 1;
      const refused = error instanceof ManagerControlError;
      if (refused && !fresh.target_worker) {
        // This worker can't take it (moved project, retired); try another.
        const skip = [...new Set([...JSON.parse(fresh.skip_workers || '[]'), fresh.worker_session])];
        db.prepare(`UPDATE org_queue SET status='queued', worker_session=NULL, dispatch_text=NULL, skip_workers=?, tries=?, last_error=?, updated_at=? WHERE id=?`)
          .run(JSON.stringify(skip), tries, message, now(), job.id);
        return;
      }
      if (refused || tries >= MAX_DISPATCH_TRIES) {
        db.prepare(`UPDATE org_queue SET status='failed', tries=?, last_error=?, updated_at=? WHERE id=?`).run(tries, message, now(), job.id);
        notices.push(sendNotice(fresh.manager_session, `QUEUE TASK FAILED: ${fresh.id} ("${oneLine(fresh.text, 80)}") could not be assigned to ${workerRow(fresh.worker_session)?.name ?? fresh.worker_session}: ${message} Re-add it with opencrew_queue if it is still needed.`));
        return;
      }
      // A host read failed; keep the reservation and retry with the same key.
      db.prepare(`UPDATE org_queue SET tries=?, last_error=?, updated_at=? WHERE id=?`).run(tries, message, now(), job.id);
    });
    await admit(notices);
    return attempt ? `queue ${job.id} -> ${job.worker_session} (${attempt.assignment_id})` : `queue ${job.id} not dispatched: ${oneLine(error?.message ?? error, 160)}`;
  }

  // A task queued for one named worker can never start once that worker is
  // retired. Say so once instead of leaving it queued forever.
  async function failOrphans() {
    const notices = [];
    const actions = [];
    for (const job of db.prepare(`SELECT q.* FROM org_queue q LEFT JOIN workers w ON w.session_id=q.target_worker
      WHERE q.status='queued' AND q.target_worker IS NOT NULL AND (w.status IS NULL OR w.status<>'active') LIMIT 20`).all()) {
      transaction(db, () => {
        const changed = db.prepare(`UPDATE org_queue SET status='failed', last_error=?, updated_at=? WHERE id=? AND status='queued'`)
          .run('its worker was retired', now(), job.id);
        if (!Number(changed.changes)) return;
        // A schedule for that worker would fail the same way every run.
        const paused = job.schedule_id ? Number(db.prepare(`UPDATE org_schedules SET status='paused', updated_at=? WHERE id=? AND status='active'`).run(now(), job.schedule_id).changes) : 0;
        notices.push(sendNotice(job.manager_session, `QUEUE TASK FAILED: ${job.id} ("${oneLine(job.text, 80)}") was for ${workerRow(job.target_worker)?.name ?? job.target_worker}, which was retired. Re-add it for another worker if it is still needed.${paused ? ` Its schedule ${job.schedule_id} was paused.` : ''}`));
        actions.push(`queue ${job.id} failed: worker retired`);
      });
    }
    await admit(notices);
    return actions;
  }

  function runSchedules(time = now()) {
    const due = db.prepare(`SELECT * FROM org_schedules WHERE status='active' AND next_run_at<=? ORDER BY next_run_at ASC LIMIT 20`).all(time);
    const actions = [];
    for (const schedule of due) {
      transaction(db, () => {
        const fresh = db.prepare('SELECT * FROM org_schedules WHERE id=?').get(schedule.id);
        if (!fresh || fresh.status !== 'active' || fresh.next_run_at > time) return;
        let next = fresh.next_run_at;
        while (next <= time) next += fresh.every_ms;
        // Skip a run while the previous one is still waiting or being worked
        // on, so a slow worker never piles up copies of the same task.
        const last = db.prepare(`SELECT q.status, a.status AS work FROM org_queue q LEFT JOIN assignments a ON a.id=q.assignment_id
          WHERE q.schedule_id=? ORDER BY q.created_at DESC LIMIT 1`).get(fresh.id);
        const pending = last && (last.status === 'queued' || last.status === 'dispatching' || (last.status === 'dispatched' && BUSY_STATUSES.includes(last.work)));
        if (pending) {
          db.prepare('UPDATE org_schedules SET next_run_at=?, skipped=skipped+1, updated_at=? WHERE id=?').run(next, time, fresh.id);
          actions.push(`schedule ${fresh.id} skipped (previous run still open)`);
          return;
        }
        const goal = fresh.goal_id && goalRow(fresh.goal_id)?.status === 'active' ? fresh.goal_id : null;
        enqueue(fresh.manager_session, { text: fresh.text, goal, worker: fresh.target_worker, priority: fresh.priority, schedule: fresh.id, key: `sched:${fresh.id}:${fresh.runs + 1}` });
        db.prepare('UPDATE org_schedules SET next_run_at=?, runs=runs+1, updated_at=? WHERE id=?').run(next, time, fresh.id);
        actions.push(`schedule ${fresh.id} queued run ${fresh.runs + 1}`);
      });
    }
    return actions;
  }

  let pumping = false;
  async function pump(time = now()) {
    if (!config.queue || pumping) return [];
    pumping = true;
    const actions = [];
    try {
      actions.push(...runSchedules(time));
      // Reservations left by a crash or a failed host read are retried with
      // the same key; the assign path replays instead of creating a copy.
      for (const job of db.prepare(`SELECT * FROM org_queue WHERE status='dispatching' AND updated_at<=? LIMIT 10`).all(time - 30_000)) {
        actions.push(await dispatch(job));
      }
      actions.push(...await failOrphans());
      const managers = db.prepare(`SELECT DISTINCT manager_session FROM org_queue WHERE status='queued'`).all().map(row => row.manager_session);
      for (const manager of managers) {
        const above = aboveBlock(manager);
        if (above) { actions.push(`queue of ${manager} held: ${above}`); continue; }
        for (let n = 0; n < 20; n++) {
          const job = claimNext(manager);
          if (!job) break;
          if (config.budgets && budgetsFor(manager, job.worker_session).length) {
            await observeTree(job.worker_session);
            const block = budgetBlock(manager, job.worker_session);
            if (block) {
              db.prepare(`UPDATE org_queue SET status='queued', worker_session=NULL, dispatch_text=NULL, updated_at=? WHERE id=? AND status='dispatching'`).run(now(), job.id);
              actions.push(`queue ${job.id} held: ${block}`);
              break;
            }
          }
          actions.push(await dispatch(job));
        }
      }
    } finally {
      pumping = false;
    }
    return actions;
  }

  function hasQueueWork() {
    return !!db.prepare(`SELECT 1 FROM org_queue WHERE status IN ('queued','dispatching') LIMIT 1`).get() ||
      !!db.prepare(`SELECT 1 FROM org_schedules WHERE status='active' AND next_run_at<=? LIMIT 1`).get(now());
  }

  async function tick(time = now()) {
    const actions = [];
    if (config.budgets) actions.push(...await checkBudgets(time));
    if (config.queue && hasQueueWork()) actions.push(...await pump(time));
    return actions;
  }

  // ---- progress ----

  // A goal and its sub-goals at any depth, except dropped sub-goals: their
  // work no longer counts toward the parent.
  function goalTree(goalID) {
    const ids = [goalID];
    for (let i = 0; i < ids.length && ids.length < 500; i++) {
      for (const child of db.prepare(`SELECT id FROM org_goals WHERE parent_id=? AND status<>'dropped'`).all(ids[i])) {
        if (!ids.includes(child.id)) ids.push(child.id);
      }
    }
    return ids;
  }

  // Progress counts the goal's own linked work and its sub-goals' work.
  function goalProgress(goalID) {
    const counts = { done: 0, waiting_review: 0, working: 0, blocked: 0, closed: 0, queued: 0 };
    const ids = goalTree(goalID);
    const marks = ids.map(() => '?').join(',');
    for (const row of db.prepare(`SELECT a.status, COUNT(*) n FROM org_goal_links l JOIN assignments a ON a.id=l.assignment_id WHERE l.goal_id IN (${marks}) GROUP BY a.status`).all(...ids)) {
      const n = Number(row.n);
      if (DONE_STATUSES.includes(row.status)) counts.done += n;
      else if (row.status === 'submitted') counts.waiting_review += n;
      else if (row.status === 'blocked') counts.blocked += n;
      else if (row.status === 'closed') counts.closed += n;
      else counts.working += n;
    }
    counts.queued = Number(db.prepare(`SELECT COUNT(*) n FROM org_queue WHERE goal_id IN (${marks}) AND status IN ('queued','dispatching')`).get(...ids).n);
    return counts;
  }

  function progressLine(p) {
    const total = p.done + p.waiting_review + p.working + p.blocked + p.queued;
    const parts = [`${p.done}/${total} done`];
    if (p.waiting_review) parts.push(`${p.waiting_review} to review`);
    if (p.working) parts.push(`${p.working} in progress`);
    if (p.blocked) parts.push(`${p.blocked} blocked`);
    if (p.queued) parts.push(`${p.queued} queued`);
    return parts.join(', ');
  }

  // ---- tool: goals ----

  const GOAL_KEYS = ['action', 'goal_id', 'title', 'brief', 'parent_goal', 'status', 'assignment_id', 'all'];
  async function goalTool(input, call) {
    const caller = managerOf(call);
    const options = requireInput(input, GOAL_KEYS, 'opencrew_goal');
    const action = options.action ?? 'list';
    if (action === 'create') {
      const title = text(options, 'title', { required: true, max: MAX_TITLE });
      const brief = text(options, 'brief') ?? '';
      const parent = options.parent_goal === undefined ? null : requireGoal(options.parent_goal, caller, { write: true }).id;
      const id = shortId('goal');
      const time = now();
      db.prepare(`INSERT INTO org_goals (id, manager_session, parent_id, title, brief, status, created_at, updated_at) VALUES (?,?,?,?,?,'active',?,?)`)
        .run(id, caller, parent, title, brief, time, time);
      return { content: `Goal ${id} created${parent ? ` under ${parent}` : ''}: ${oneLine(title, 120)}. Pass goal: "${id}" to opencrew_assign or opencrew_queue to count work toward it.` };
    }
    if (action === 'update') {
      const goal = requireGoal(options.goal_id, caller, { write: true });
      const status = options.status === undefined ? goal.status : options.status;
      if (!GOAL_STATUSES.includes(status)) throw new ManagerControlError(`"status" must be one of ${GOAL_STATUSES.join(', ')}.`);
      const title = text(options, 'title', { max: MAX_TITLE }) || goal.title;
      const brief = options.brief === undefined ? goal.brief : text(options, 'brief');
      let parent = goal.parent_id;
      if (options.parent_goal !== undefined) {
        parent = options.parent_goal === '' ? null : requireGoal(options.parent_goal, caller, { write: true }).id;
        for (let p = parent; p; p = goalRow(p)?.parent_id) if (p === goal.id) throw new ManagerControlError('a goal cannot be its own ancestor.');
      }
      db.prepare('UPDATE org_goals SET title=?, brief=?, status=?, parent_id=?, updated_at=? WHERE id=?').run(title, brief, status, parent, now(), goal.id);
      let cancelled = 0;
      if (status !== 'active' && goal.status === 'active') {
        cancelled = Number(db.prepare(`UPDATE org_queue SET status='cancelled', updated_at=? WHERE goal_id=? AND status='queued'`).run(now(), goal.id).changes);
      }
      return { content: `Goal ${goal.id} is ${status}.${cancelled ? ` ${cancelled} queued task(s) for it were cancelled.` : ''}` };
    }
    if (action === 'link' || action === 'unlink') {
      const goal = requireGoal(options.goal_id, caller, { write: true });
      const assignmentID = text(options, 'assignment_id', { required: true, max: 200 });
      const row = db.prepare('SELECT manager_session FROM assignments WHERE id=?').get(assignmentID);
      if (!row || row.manager_session !== caller) throw new ManagerControlError(`assignment ${assignmentID} is not one of yours.`);
      if (action === 'link') linkAssignment(goal.id, assignmentID);
      else db.prepare('DELETE FROM org_goal_links WHERE assignment_id=? AND goal_id=?').run(assignmentID, goal.id);
      return { content: `${action === 'link' ? 'Linked' : 'Unlinked'} ${assignmentID} ${action === 'link' ? 'to' : 'from'} ${goal.id}.` };
    }
    if (action === 'read') {
      const goal = requireGoal(options.goal_id, caller);
      const lines = [`Goal ${goal.id} [${goal.status}] ${goal.title}`];
      if (goal.parent_id) lines.push(`Part of: ${goal.parent_id} ${oneLine(goalRow(goal.parent_id)?.title, 100)}`);
      if (goal.brief) lines.push('', goal.brief, '');
      lines.push(`Progress: ${progressLine(goalProgress(goal.id))}`);
      for (const child of db.prepare('SELECT * FROM org_goals WHERE parent_id=? ORDER BY created_at').all(goal.id)) {
        lines.push(`- sub-goal ${child.id} [${child.status}] ${oneLine(child.title, 100)}: ${progressLine(goalProgress(child.id))}`);
      }
      for (const work of db.prepare(`SELECT a.id, a.worker_name, a.status, a.text FROM org_goal_links l JOIN assignments a ON a.id=l.assignment_id
        WHERE l.goal_id=? ORDER BY a.created_at DESC LIMIT 20`).all(goal.id)) {
        lines.push(`- ${work.id} ${work.worker_name} [${work.status}] ${oneLine(work.text, 100)}`);
      }
      for (const job of db.prepare(`SELECT id, text FROM org_queue WHERE goal_id=? AND status IN ('queued','dispatching') ORDER BY priority DESC, created_at LIMIT 10`).all(goal.id)) {
        lines.push(`- ${job.id} [queued] ${oneLine(job.text, 100)}`);
      }
      return { content: lines.join('\n') };
    }
    if (action === 'list') {
      const owner = [caller, ...managersAbove(caller)].find(id => db.prepare('SELECT 1 FROM org_goals WHERE manager_session=? LIMIT 1').get(id)) ?? caller;
      const all = options.all === true;
      const goals = db.prepare(`SELECT * FROM org_goals WHERE manager_session=? ${all ? '' : `AND status='active'`} ORDER BY created_at`).all(owner);
      if (!goals.length) return { content: all ? 'No goals yet. Create one with action "create".' : 'No active goals. Pass all: true to include done and dropped goals.' };
      const byParent = new Map();
      for (const goal of goals) {
        const parent = goals.some(other => other.id === goal.parent_id) ? goal.parent_id : null;
        byParent.set(parent, [...(byParent.get(parent) ?? []), goal]);
      }
      const lines = [];
      const walk = (parent, depth) => {
        for (const goal of byParent.get(parent) ?? []) {
          lines.push(`${'  '.repeat(depth)}- ${goal.id} [${goal.status}] ${oneLine(goal.title, 100)}: ${progressLine(goalProgress(goal.id))}`);
          if (depth < 6) walk(goal.id, depth + 1);
        }
      };
      walk(null, 0);
      return { content: lines.join('\n') };
    }
    throw new ManagerControlError('"action" must be create, list, read, update, link or unlink.');
  }

  // ---- tool: queue ----

  const QUEUE_KEYS = ['action', 'text', 'worker', 'goal', 'priority', 'every', 'id', 'idempotency_key', 'all'];
  async function queueTool(input, call) {
    const manager = managerOf(call);
    const options = requireInput(input, QUEUE_KEYS, 'opencrew_queue');
    const action = options.action ?? 'list';
    if (action === 'add') {
      const body = text(options, 'text', { required: true });
      const goal = options.goal === undefined ? null : requireGoal(options.goal, manager, { write: true });
      if (goal && goal.status !== 'active') throw new ManagerControlError(`goal ${goal.id} is ${goal.status}; reopen it before queueing work for it.`);
      const worker = options.worker === undefined ? null : resolveWorker(manager, text(options, 'worker', { required: true, max: 200 })).session_id;
      const priority = integer(options, 'priority', { min: -100, max: 100, fallback: 0 });
      const key = text(options, 'idempotency_key', { max: MAX_KEY }) || null;
      if (options.every !== undefined) {
        const minutes = parseEvery(options.every);
        if (!Number.isSafeInteger(minutes) || minutes < MIN_EVERY_MIN || minutes > MAX_EVERY_MIN) {
          throw new ManagerControlError(`"every" must be an interval like "30m", "2h" or "1d", from ${MIN_EVERY_MIN} minutes to 31 days.`);
        }
        const id = shortId('sch');
        const time = now();
        const every = minutes * 60_000;
        db.prepare(`INSERT INTO org_schedules (id, manager_session, goal_id, text, target_worker, priority, every_ms, next_run_at, status, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,'active',?,?)`).run(id, manager, goal?.id ?? null, body, worker, priority, every, time + every, time, time);
        return { content: `Schedule ${id}: queues this task every ${describeEvery(every)}, first at ${new Date(time + every).toISOString().slice(0, 16)}Z. A run is skipped while the previous one is still open.` };
      }
      const { job, replayed } = enqueue(manager, { text: body, goal: goal?.id ?? null, worker, priority, key });
      setImmediate(() => { pump().catch(e => log(`queue pump failed: ${e?.message ?? e}`)); });
      const waiting = Number(db.prepare(`SELECT COUNT(*) n FROM org_queue WHERE manager_session=? AND status='queued'`).get(manager).n);
      const paused = isPaused(manager) ? ' The queue is paused; resume it to dispatch.' : '';
      return { content: `${replayed ? 'Already queued' : 'Queued'} ${job.id} (${waiting} waiting). It is assigned when ${worker ? 'that worker' : 'one of your workers'} is free; the worker's report wakes you as usual.${paused}` };
    }
    if (action === 'cancel') {
      const id = text(options, 'id', { required: true, max: 200 });
      if (id.startsWith('sch_')) {
        const changed = db.prepare(`UPDATE org_schedules SET status='removed', updated_at=? WHERE id=? AND manager_session=? AND status<>'removed'`).run(now(), id, manager);
        if (!Number(changed.changes)) throw new ManagerControlError(`schedule ${id} was not found.`);
        return { content: `Schedule ${id} removed. Tasks it already queued stay queued.` };
      }
      // A failed task can be cancelled too, which clears it from the list.
      const changed = db.prepare(`UPDATE org_queue SET status='cancelled', updated_at=? WHERE id=? AND manager_session=? AND status IN ('queued','failed')`).run(now(), id, manager);
      if (!Number(changed.changes)) {
        const row = db.prepare('SELECT status, assignment_id FROM org_queue WHERE id=? AND manager_session=?').get(id, manager);
        if (!row) throw new ManagerControlError(`queued task ${id} was not found.`);
        throw new ManagerControlError(`task ${id} is ${row.status}${row.assignment_id ? ` as ${row.assignment_id}; close that assignment instead` : ''}.`);
      }
      return { content: `Cancelled ${id}.` };
    }
    if (action === 'pause' || action === 'resume') {
      const id = options.id === undefined ? null : text(options, 'id', { required: true, max: 200 });
      if (id) {
        if (!id.startsWith('sch_')) throw new ManagerControlError('only a schedule (sch_...) can be paused by ID; omit id to pause the whole queue.');
        const row = db.prepare(`SELECT * FROM org_schedules WHERE id=? AND manager_session=? AND status<>'removed'`).get(id, manager);
        if (!row) throw new ManagerControlError(`schedule ${id} was not found.`);
        const next = action === 'resume' && row.status === 'paused' ? Math.max(row.next_run_at, now() + row.every_ms) : row.next_run_at;
        db.prepare('UPDATE org_schedules SET status=?, next_run_at=?, updated_at=? WHERE id=?').run(action === 'pause' ? 'paused' : 'active', next, now(), id);
        return { content: `Schedule ${id} ${action === 'pause' ? 'paused' : 'resumed'}.` };
      }
      db.prepare(`INSERT INTO org_queue_state (manager_session, paused, updated_at) VALUES (?,?,?)
        ON CONFLICT(manager_session) DO UPDATE SET paused=excluded.paused, updated_at=excluded.updated_at`).run(manager, action === 'pause' ? 1 : 0, now());
      if (action === 'resume') setImmediate(() => { pump().catch(e => log(`queue pump failed: ${e?.message ?? e}`)); });
      return { content: action === 'pause' ? 'Queue paused: no new tasks are assigned. Running work continues.' : 'Queue resumed.' };
    }
    if (action === 'list') {
      const all = options.all === true;
      const jobs = db.prepare(`SELECT * FROM org_queue WHERE manager_session=? AND status IN (${all ? `'queued','dispatching','failed','dispatched'` : `'queued','dispatching','failed'`})
        ORDER BY CASE status WHEN 'dispatching' THEN 0 WHEN 'queued' THEN 1 WHEN 'failed' THEN 2 ELSE 3 END, priority DESC, created_at ASC LIMIT 30`).all(manager);
      const schedules = db.prepare(`SELECT * FROM org_schedules WHERE manager_session=? AND status<>'removed' ORDER BY created_at`).all(manager);
      const lines = [];
      if (isPaused(manager)) lines.push('Queue is PAUSED.');
      for (const job of jobs) {
        const who = job.worker_session ? workerRow(job.worker_session)?.name : job.target_worker ? `for ${workerRow(job.target_worker)?.name}` : 'any worker';
        lines.push(`- ${job.id} [${job.status}${job.priority ? ` p${job.priority}` : ''}] ${who}${job.goal_id ? ` goal ${job.goal_id}` : ''}: ${oneLine(job.text, 90)}${job.assignment_id ? ` -> ${job.assignment_id}` : ''}${job.last_error && job.status !== 'dispatched' ? ` (${job.status === 'failed' ? '' : 'last try: '}${oneLine(job.last_error, 120)})` : ''}`);
      }
      for (const s of schedules) {
        lines.push(`- ${s.id} [schedule ${s.status}, every ${describeEvery(s.every_ms)}, next ${new Date(s.next_run_at).toISOString().slice(0, 16)}Z, ${s.runs} runs] ${s.target_worker ? workerRow(s.target_worker)?.name : 'any worker'}: ${oneLine(s.text, 80)}`);
      }
      return { content: lines.length ? lines.join('\n') : 'The queue is empty.' };
    }
    throw new ManagerControlError('"action" must be add, list, cancel, pause or resume.');
  }

  // ---- tool: budgets ----

  const BUDGET_KEYS = ['action', 'scope', 'worker', 'limit_usd', 'period'];
  // The manager's own session spend and its whole crew's (every worker it or
  // its leads ever hired), for the budget status and the fire reply.
  async function spendLine(manager) {
    const crewTotal = descendantsOf(db, manager, { activeOnly: false }).reduce((sum, row) => sum + spent(row.session_id, 'total'), 0);
    const own = Number((await getSessionInfo(manager))?.cost);
    if (!Number.isFinite(own) || own < 0) return null;
    return `You: ${usd(own)} in this session (not in crew budgets). Crew and you so far: ${usd(own + crewTotal)}.`;
  }

  async function budgetTool(input, call) {
    const manager = managerOf(call);
    const options = requireInput(input, BUDGET_KEYS, 'opencrew_budget');
    const action = options.action ?? 'status';
    const scopeOf = () => {
      const scope = options.scope ?? (options.worker !== undefined ? 'worker' : 'each');
      if (!BUDGET_SCOPES.includes(scope)) throw new ManagerControlError(`"scope" must be ${BUDGET_SCOPES.join(', ')}.`);
      if (scope === 'worker') return { scope, worker: resolveWorker(manager, text(options, 'worker', { required: true, max: 200 })).session_id };
      if (options.worker !== undefined) throw new ManagerControlError(`"worker" only applies to scope "worker".`);
      return { scope, worker: '' };
    };
    if (action === 'set') {
      const { scope, worker } = scopeOf();
      const limit = options.limit_usd;
      if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0 || limit > 1_000_000) throw new ManagerControlError('"limit_usd" must be a number of dollars above 0.');
      const period = options.period ?? 'monthly';
      if (!BUDGET_PERIODS.includes(period)) throw new ManagerControlError('"period" must be monthly or total.');
      const time = now();
      db.prepare(`INSERT INTO org_budgets (id, manager_session, scope, worker_session, limit_usd, period, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(manager_session, scope, worker_session) DO UPDATE SET limit_usd=excluded.limit_usd, period=excluded.period, updated_at=excluded.updated_at`)
        .run(shortId('bud'), manager, scope, worker, limit, period, time, time);
      // A raised limit can warn again; a lowered one is checked right away.
      const budget = db.prepare('SELECT id FROM org_budgets WHERE manager_session=? AND scope=? AND worker_session=?').get(manager, scope, worker);
      db.prepare('DELETE FROM org_budget_notices WHERE budget_id=?').run(budget.id);
      await checkBudgets(now(), { force: true });
      setImmediate(() => { pump().catch(e => log(`queue pump failed: ${e?.message ?? e}`)); });
      const subject = scope === 'crew' ? 'the whole crew' : scope === 'each' ? 'each worker without its own budget' : `worker ${workerRow(worker)?.name}`;
      return { content: `Budget set: ${usd(limit)} ${period === 'monthly' ? 'per month (UTC)' : 'in total'} for ${subject}.` };
    }
    if (action === 'remove') {
      const { scope, worker } = scopeOf();
      const changed = db.prepare('DELETE FROM org_budgets WHERE manager_session=? AND scope=? AND worker_session=?').run(manager, scope, worker);
      if (!Number(changed.changes)) throw new ManagerControlError('no such budget.');
      setImmediate(() => { pump().catch(e => log(`queue pump failed: ${e?.message ?? e}`)); });
      return { content: 'Budget removed.' };
    }
    if (action === 'status') {
      const workers = db.prepare(`SELECT session_id, name FROM workers WHERE manager=? AND status='active' ORDER BY name`).all(manager);
      for (const w of workers) await observeTree(w.session_id);
      const budgets = db.prepare('SELECT * FROM org_budgets WHERE manager_session=?').all(manager);
      const lines = [];
      const crew = budgets.find(b => b.scope === 'crew');
      if (crew) lines.push(`Crew: ${usd(usageOf(crew, null))} of ${usd(crew.limit_usd)} ${crew.period}`);
      for (const w of workers) {
        const own = budgetsFor(manager, w.session_id).find(b => b.scope !== 'crew');
        const seen = db.prepare('SELECT 1 FROM org_cost_seen WHERE worker_session=?').get(w.session_id);
        const usage = own ? `${usd(usageOf(own, w.session_id))} of ${usd(own.limit_usd)} ${own.period}` : `${usd(spentTree(w.session_id, 'monthly'))} this month, no limit`;
        const team = descendantsOf(db, w.session_id, { activeOnly: false }).length;
        lines.push(`- ${w.name}: ${seen ? usage : 'cost not reported by OpenCode yet'}${team ? ` (incl. its ${team} worker(s))` : ''}${budgetBlock(manager, w.session_id) ? ' [STOPPED: no new work]' : ''}`);
      }
      // Budgets count workers only. A spend report should also name the
      // manager's own session, usually the largest single cost.
      const spend = await spendLine(manager);
      if (spend) lines.push(spend);
      if (!budgets.length) lines.push('No budgets set. Use action "set" with limit_usd (scope each, worker or crew).');
      return { content: lines.join('\n') || 'No workers.' };
    }
    throw new ManagerControlError('"action" must be set, remove or status.');
  }

  // ---- wrappers for existing tools ----

  // opencrew_assign gains an optional goal and refuses work past a budget.
  function wrapAssign(def) {
    const properties = { ...def.input.properties };
    if (config.goals) properties.goal = { type: 'string', description: 'Goal ID this work counts toward' };
    return {
      ...def,
      input: { ...def.input, properties },
      async execute(input, call) {
        const manager = managerOf(call);
        let goal = null;
        let goalNote = null;
        let rest = input;
        if (input && typeof input === 'object' && Object.hasOwn(input, 'goal')) {
          ({ goal: goal, ...rest } = input);
          // Models often fill every optional field: an empty goal means none.
          if (goal === '' || goal === null) goal = null;
          else if (!config.goals) {
            goalNote = 'Goals are turned off in this install, so this work counts toward no goal.';
            goal = null;
          } else {
            // A label that is not one of this manager's goals (models pass an
            // incident or ticket name) is not worth a refused call: the work is
            // created and the reply says it is not linked.
            try { goal = requireGoal(goal, manager, { write: true }); }
            catch (error) {
              if (!(error instanceof ManagerControlError)) throw error;
              goalNote = `"${oneLine(String(goal), 60)}" is not one of your goal IDs, so this work counts toward no goal. Goal IDs come from opencrew_goal.`;
              goal = null;
            }
          }
        }
        if (config.budgets && typeof rest?.worker === 'string') {
          const row = findOwnedWorker(db, manager, rest.worker.trim());
          if (row && !row.ambiguous) {
            if (budgetsFor(manager, row.session_id).length) await observeTree(row.session_id);
            const block = budgetBlock(manager, row.session_id) ?? aboveBlock(manager);
            if (block) throw new ManagerControlError(`${block}; no assignment was created. Raise the limit with opencrew_budget, or ask the user.`);
          }
        }
        const result = await def.execute(rest, call);
        if (goal) {
          const id = /\b(asg_[A-Za-z0-9_-]+)/.exec(String(result?.content ?? ''))?.[1];
          if (id && db.prepare('SELECT 1 FROM assignments WHERE id=? AND manager_session=?').get(id, manager)) linkAssignment(goal.id, id);
        }
        if (goalNote && typeof result?.content === 'string') return { ...result, content: `${result.content}\n${goalNote}` };
        return result;
      },
    };
  }

  function wrapHire(execute) {
    return async (input, call) => {
      const manager = managerOf(call);
      const block = crewBlock(manager);
      if (block) throw new ManagerControlError(`${block}; no worker was hired. Raise the limit with opencrew_budget, or ask the user.`);
      return execute(input, call);
    };
  }

  // ---- panel ----

  function overview(manager) {
    const goals = config.goals ? db.prepare(`SELECT * FROM org_goals WHERE manager_session=? AND status='active' ORDER BY created_at LIMIT 20`).all(manager)
      .map(goal => ({ id: goal.id, title: oneLine(goal.title, 120), parent: goal.parent_id, progress: goalProgress(goal.id) })) : [];
    const queued = config.queue ? db.prepare(`SELECT * FROM org_queue WHERE manager_session=? AND status IN ('queued','dispatching','failed') ORDER BY priority DESC, created_at ASC LIMIT 20`).all(manager)
      .map(job => ({ id: job.id, status: job.status, text: oneLine(job.text, 140), worker: job.target_worker ? workerRow(job.target_worker)?.name ?? null : null, goal: job.goal_id, error: job.status === 'failed' ? oneLine(job.last_error, 160) : null })) : [];
    const schedules = config.queue ? db.prepare(`SELECT * FROM org_schedules WHERE manager_session=? AND status<>'removed' ORDER BY next_run_at LIMIT 20`).all(manager)
      .map(s => ({ id: s.id, status: s.status, every: describeEvery(s.every_ms), nextRunAt: s.next_run_at, text: oneLine(s.text, 120) })) : [];
    const budgets = {};
    if (config.budgets) {
      for (const w of db.prepare(`SELECT session_id FROM workers WHERE manager=? AND status='active'`).all(manager)) {
        const own = budgetsFor(manager, w.session_id).find(b => b.scope !== 'crew');
        const seen = db.prepare('SELECT 1 FROM org_cost_seen WHERE worker_session=?').get(w.session_id);
        budgets[w.session_id] = { spent: seen ? (own ? usageOf(own, w.session_id) : spentTree(w.session_id, 'monthly')) : null, limit: own?.limit_usd ?? null, period: own?.period ?? 'monthly', stopped: !!budgetBlock(manager, w.session_id), own: own?.scope === 'worker' };
      }
    }
    const crew = config.budgets ? db.prepare(`SELECT * FROM org_budgets WHERE manager_session=? AND scope='crew'`).get(manager) : null;
    const each = config.budgets ? db.prepare(`SELECT * FROM org_budgets WHERE manager_session=? AND scope='each'`).get(manager) : null;
    return {
      features: { goals: config.goals, queue: config.queue, budgets: config.budgets },
      goals, queued, schedules, budgets, paused: config.queue && isPaused(manager),
      crewBudget: crew ? { spent: usageOf(crew, null), limit: crew.limit_usd, period: crew.period } : null,
      eachBudget: each ? { limit: each.limit_usd, period: each.period } : null,
    };
  }

  const tools = [];
  if (config.goals) tools.push({
    name: 'opencrew_goal',
    description: 'Goals for your crew. Actions: create (title, brief, parent_goal), list (all), read, update (status, title, brief, parent_goal), link/unlink (assignment_id).',
    input: { type: 'object', properties: {
      action: { type: 'string', enum: ['create', 'list', 'read', 'update', 'link', 'unlink'] },
      goal_id: { type: 'string' }, title: { type: 'string' }, brief: { type: 'string' },
      parent_goal: { type: 'string', description: '"" on update: top level' },
      status: { type: 'string', enum: GOAL_STATUSES }, assignment_id: { type: 'string' },
      all: { type: 'boolean', description: 'list: include done and dropped' },
    }, required: ['action'], additionalProperties: false },
    execute: goalTool,
  });
  if (config.queue) tools.push({
    name: 'opencrew_queue',
    description: 'Backlog OpenCrew assigns to free workers without waking you. Actions: add (text, worker, goal, priority, every to repeat), list (all), cancel (id), pause/resume (queue, or a schedule id).',
    input: { type: 'object', properties: {
      action: { type: 'string', enum: ['add', 'list', 'cancel', 'pause', 'resume'] },
      text: { type: 'string' }, worker: { type: 'string', description: 'Omit for any free worker' },
      goal: { type: 'string' }, priority: { type: 'integer', description: '-100..100, higher first' },
      every: { type: 'string', description: 'e.g. 30m, 2h, 1d' },
      id: { type: 'string', description: 'job_... or sch_...' }, idempotency_key: { type: 'string' },
      all: { type: 'boolean', description: 'list: include assigned tasks' },
    }, required: ['action'], additionalProperties: false },
    execute: queueTool,
  });
  if (config.budgets) tools.push({
    name: 'opencrew_budget',
    description: 'Dollar limits on worker spend. Actions: status, set (limit_usd, scope, worker, period), remove. At the limit a worker gets no new tracked work.',
    input: { type: 'object', properties: {
      action: { type: 'string', enum: ['status', 'set', 'remove'] },
      scope: { type: 'string', enum: BUDGET_SCOPES }, worker: { type: 'string' },
      limit_usd: { type: 'number' }, period: { type: 'string', enum: BUDGET_PERIODS },
    }, required: ['action'], additionalProperties: false },
    execute: budgetTool,
  });

  return Object.freeze({
    config, tools, tick, pump, checkBudgets, overview, wrapAssign, wrapHire, budgetBlock, budgetPressure, observe, observeWorkers, spendLine,
  });
}

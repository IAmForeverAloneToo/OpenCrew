// The checklist: a session keeps working until the user's whole job is done.
//
// A session that gets a job with several questions, steps or files to update
// starts a checklist (opencrew_checklist): one item per thing the user must
// end up with. From then on the plugin, not the model, decides whether the
// session may stop:
//   - The session ended its turn with items open and nothing it waits for is
//     running: it gets the open items back as a message the user can see.
//   - Every item is closed: a separate check session (another context, and
//     a stronger model where one is set) compares the user's own
//     words with the checklist and the real files. It confirms items, reopens
//     them with a reason, or adds what the list missed. A long list is split
//     over several check sessions that run at the same time. A check that
//     works is never cut short; only one that shows no sign of life for a long
//     time is ended, and what it had not settled goes to a new check session.
// Only then is the job done and the final answer due.
//
// What ends it early: the user presses Stop, or asks in their own words (the
// quote is checked against what they typed), several rounds in which nothing
// moved, the round limit, or a model that keeps failing. A paused checklist
// tells the user why and can be resumed from the chat or the panel.
//
// Crew setting keepGoing turns the feature off for one session or all;
// finalCheck turns off only the separate check.
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ManagerControlError } from './manager-controls.js';
import { appendNotice } from './loop-guard.js';
import { workerPermissionRules } from './worker-placement.js';

export const CHECKLIST_TOOL = 'opencrew_checklist';
export const CHECKLIST_TABLES = Object.freeze(['checklists', 'checklist_items', 'checklist_words', 'checklist_log', 'checklist_alive', 'checklist_checkers']);
export const CHECKLIST_EVENTS = Object.freeze(['session.execution.started', 'session.execution.succeeded',
  'session.execution.failed', 'session.execution.interrupted']);

const ITEM_STATES = ['open', 'done', 'cannot', 'user', 'dropped'];
const CLOSED = new Set(['done', 'cannot', 'dropped']);
const MAX_ITEMS = 100;
const MAX_TEXT = 2_000;
const MAX_WORDS = 12_000;
const WORDS_KEPT = 12;
const DEFAULT_SETTLE_MS = 8_000;
const DEFAULT_MAX_ROUNDS = 60;
const SAME_ROUNDS = 3;      // rounds in a row in which nothing at all moved
const STUCK_ROUNDS = 8;     // rounds in a row in which no item was closed
const MAX_CHECKS = 3;
const MAX_FAILURES = 6;
const MAX_IDLE_MS = 24 * 60 * 60_000;    // closed for a day: ask before going on
const MAX_WAIT_MS = 30 * 60_000;         // background work that shows no sign of life
const DEFAULT_STALL_MS = 15 * 60_000;     // a check session in which nothing at all happened this long hangs
const CHECK_OUTPUT = 12_000;               // characters of one command's output a check session reads
const PART_ITEMS = 30;                     // items one check session takes on
const DEFAULT_PARTS = 3;                   // check sessions at the same time, at most
// Looking results up in files gains little from long thinking, and the check
// would otherwise take over the highest effort the session itself runs at.
const HIGH_EFFORTS = new Set(['high', 'xhigh', 'max', 'ultra']);
const CHECK_EFFORT = 'medium';
const CACHE_MS = 4 * 60_000;               // providers keep a prompt cache for about five minutes
const DEFAULT_DEAD_MS = 2 * 60_000;       // a turn no OpenCode process has vouched for this long is over

const oneLine = (value, max = 300) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
const clean = (value, max = MAX_TEXT) => String(value ?? '').trim().slice(0, max);
// Compare what the user typed with a quote of it: case, spacing and
// punctuation don't matter, the words do.
const words = value => String(value ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// "provider/model" or "provider/model#variant" as OpenCode takes it, or null.
function readModel(value) {
  const m = typeof value === 'string' ? /^([^/\s]+)\/([^\s#]+)(?:#(\S+))?$/.exec(value.trim()) : null;
  return m ? { providerID: m[1], id: m[2], ...(m[3] ? { variant: m[3] } : {}) } : null;
}

export function readChecklistOptions(options = {}) {
  const number = (value, fallback, min, max) => (Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback);
  return Object.freeze({
    keepGoing: options.keepGoing !== false,
    finalCheck: options.finalCheck !== false,
    model: readModel(options.finalCheckModel),
    maxRounds: number(options.keepGoingMaxRounds, DEFAULT_MAX_ROUNDS, 1, 1000),
    settleMs: number(options.keepGoingSettleMs, DEFAULT_SETTLE_MS, 0, 600_000),
    deadMs: number(options.keepGoingDeadMs, DEFAULT_DEAD_MS, 10, 3_600_000),
    stallMs: number(options.finalCheckStallMs, DEFAULT_STALL_MS, 1_000, 24 * 3_600_000),
    parts: number(options.finalCheckSessions, DEFAULT_PARTS, 1, 8),
  });
}

function applySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS checklists (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active','paused','done','dropped')),
      reason TEXT NOT NULL DEFAULT '',
      rounds INTEGER NOT NULL DEFAULT 0,
      same_rounds INTEGER NOT NULL DEFAULT 0,
      stuck_rounds INTEGER NOT NULL DEFAULT 0,
      mark TEXT NOT NULL DEFAULT '',
      open_seen INTEGER NOT NULL DEFAULT -1,
      failures INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL DEFAULT 0,
      checks INTEGER NOT NULL DEFAULT 0,
      check_session TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_checklists_session ON checklists(session_id, status);
    CREATE TABLE IF NOT EXISTS checklist_items (
      list_id TEXT NOT NULL,
      n INTEGER NOT NULL,
      text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      result TEXT NOT NULL DEFAULT '',
      evidence TEXT NOT NULL DEFAULT '',
      needed TEXT NOT NULL DEFAULT '',
      check_state TEXT NOT NULL DEFAULT '',
      check_note TEXT NOT NULL DEFAULT '',
      added_by TEXT NOT NULL DEFAULT 'session',
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (list_id, n)
    );
    CREATE TABLE IF NOT EXISTS checklist_words (
      list_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      text TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_checklist_words ON checklist_words(list_id, at);
    CREATE TABLE IF NOT EXISTS checklist_log (
      list_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_checklist_log ON checklist_log(list_id, at);
    CREATE TABLE IF NOT EXISTS checklist_checkers (
      session_id TEXT PRIMARY KEY,
      list_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS checklist_alive (
      session_id TEXT PRIMARY KEY,
      at INTEGER NOT NULL
    );
  `);
}

/**
 * The check session's verdict lines: "3 | confirmed | why", "4 | open | what is missing", "NEW | text".
 * strict takes only that exact form, for text written between its commands.
 */
export function parseVerdicts(text, numbers, { strict = false } = {}) {
  const known = new Set(numbers);
  const verdicts = new Map();
  const added = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.replace(/[`*]/g, '').replace(/^[\s|>-]+/, '').replace(/[\s|]+$/, '');
    let m = (strict ? /^(\d+)\s*\|\s*(confirmed|open)\s*\|\s*(.*)$/i
      : /^#?(\d+)(?:[.)]\s*[|:]?|\s*[|:])\s*(confirmed|open)\b\s*[|:,-]*\s*(.*)$/i).exec(line);
    if (m && known.has(Number(m[1]))) {
      verdicts.set(Number(m[1]), { state: m[2].toLowerCase(), note: clean(m[3], 1_000) });
      continue;
    }
    m = /^NEW\b\s*[|:]\s*(.+)$/.exec(line);
    if (m && !/^(none|n\/a|nothing)\b/i.test(m[1])) added.push(clean(m[1]));
  }
  return { verdicts, added };
}

/**
 * Cuts a long command output down to its start and end. Everything a check
 * session prints is paid for again at each of its later steps.
 */
export function capOutput(result, max = CHECK_OUTPUT) {
  const cut = (text) => {
    if (typeof text !== 'string' || text.length <= max) return text;
    const head = Math.floor(max * 0.75), tail = max - head;
    return `${text.slice(0, head)}\n\n[opencrew] ${text.length - max} characters left out here. Don't print this again: count, or select the lines and fields you need.\n\n${text.slice(-tail)}`;
  };
  if (!result || typeof result !== 'object') return;
  if (typeof result.content === 'string') result.content = cut(result.content);
  else if (Array.isArray(result.content)) result.content = result.content.map(part => (part?.type === 'text' ? { ...part, text: cut(part.text) } : part));
  else if (typeof result.output === 'string') result.output = cut(result.output);
}

/**
 * Divides the items over check sessions. Items that cite the same source stay
 * together, so each session opens as few of them as possible.
 */
export function splitItems(items, parts) {
  const count = Math.min(parts, Math.ceil(items.length / PART_ITEMS));
  if (count <= 1) return [items];
  const source = item => /[^\s;,()'"`]*[\\/.][^\s;,()'"`:]+/.exec(item.evidence)?.[0] ?? '';
  const first = new Map();     // source -> position of its first item
  items.forEach((item, at) => { if (!first.has(source(item))) first.set(source(item), at); });
  const sorted = [...items].sort((a, b) => first.get(source(a)) - first.get(source(b)) || a.n - b.n);
  const size = Math.ceil(items.length / count);
  return Array.from({ length: count }, (_, k) => sorted.slice(k * size, (k + 1) * size)).filter(part => part.length);
}

const WHEN = `When the user gives you a job with several parts (questions, steps, things to check or to keep updated), in the message or in a file it points to, call ${CHECKLIST_TOOL} with action "start" before you work on it. They ask once and don't want to remind you of the rest. Not for a quick question.`;
// Tool calls after the user's message at which a session without a checklist
// is reminded of it, in the result of that call.
const REMIND_AT = new Set([5, 20]);

const FOR_USER = 'waiting for your answer';

const RULES = `- Work through every open item. Don't ask the user to confirm, choose the next step or continue: do it.
- Record each result as you get it: status "done" with the result and its evidence (path:line, or the command and what it printed).
- "cannot" only when it can't be done or answered from here, after looking: result says what is known and what you tried, needed says what would settle it. "It was possible" is not "it happened".
- "user" only for a decision or secret nobody else has. Finish everything else first.
- New questions and follow-up work you find belong on the list: add them.
- When all items are closed, call finish before you write the final answer.`;

/**
 * session: context.session. strongModel(): the model routing's strong tier,
 * used for the check when finalCheckModel is not set. listModels() returns the
 * model catalogue ({ data: [...] } or a list). enabled(sessionID) and wantsCheck(sessionID) read
 * the crew settings. admitSynthetic sends one message to a session.
 */
export function createChecklists({ db, session, getSessionInfo, sessionState, options = {}, enabled = () => true,
  wantsCheck = () => true, strongModel = () => null, listModels = async () => [], onChange = () => {}, log = () => {}, now = Date.now }) {
  applySchema(db);
  const config = readChecklistOptions(options);
  const recentWords = new Map();   // session -> what the user typed lately, kept in memory until a list starts
  const background = new Map();    // session -> { at, kinds } reported by the host when it went idle
  const checkers = new Set();      // check sessions of this process: they get no OpenCrew tools
  const finishing = new Set();     // sessions inside a finish call
  const working = new Map();       // session at work in this process -> when that was last looked at
  const bootAt = now();

  const activeOf = db.prepare(`SELECT * FROM checklists WHERE session_id=? AND status IN ('active','paused') ORDER BY created_at DESC LIMIT 1`);
  const latestOf = db.prepare(`SELECT * FROM checklists WHERE session_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1`);
  const byId = db.prepare('SELECT * FROM checklists WHERE id=?');
  const itemsOf = db.prepare('SELECT * FROM checklist_items WHERE list_id=? ORDER BY n');
  const isWorker = db.prepare(`SELECT 1 FROM workers WHERE session_id=? AND status='active' LIMIT 1`);

  function note(listId, kind, text) {
    db.prepare('INSERT INTO checklist_log (list_id, at, kind, text) VALUES (?,?,?,?)').run(listId, now(), kind, oneLine(text, 1_000));
  }
  function patch(listId, fields) {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE checklists SET ${[...keys, 'updated_at'].map(key => `${key}=?`).join(', ')} WHERE id=?`)
      .run(...keys.map(key => fields[key]), now(), listId);
  }
  function saveWords(listId, text) {
    db.prepare('INSERT INTO checklist_words (list_id, at, text) VALUES (?,?,?)').run(listId, now(), clean(text, MAX_WORDS));
  }
  function userSaid(listId, quote) {
    const wanted = words(quote);
    if (wanted.length < 2) return false;
    return db.prepare('SELECT text FROM checklist_words WHERE list_id=?').all(listId)
      .some(row => ` ${words(row.text)} `.includes(` ${wanted} `));
  }
  // One entry in the session's instructions: when to start a checklist, or,
  // while its list is paused, that it is. Written only when it changes, so the
  // session's prompt cache keeps.
  const instructed = new Map();
  async function instruct(sessionID, text) {
    const entry = session?.instructions?.entry;
    if (instructed.get(sessionID) === text || (text && typeof entry?.put !== 'function') || (!text && typeof entry?.remove !== 'function')) return;
    try {
      if (text) await entry.put({ sessionID, key: 'opencrew-checklist', value: text });
      else await entry.remove({ sessionID, key: 'opencrew-checklist' });
      instructed.set(sessionID, text);
      if (instructed.size > 1_000) instructed.delete(instructed.keys().next().value);
    } catch (e) { log(`checklist instruction for ${sessionID} was not saved: ${e?.message ?? e}`); }
  }
  // Workers and subagents report to whoever started them.
  async function ownsJobs(sessionID) {
    if (isWorker.get(sessionID) || isChecker(sessionID)) return false;
    const info = await getSessionInfo(sessionID);
    return !!info && !info.parentID;
  }

  // A check session gets no OpenCrew tools. The table knows it after a restart.
  const checkRow = db.prepare(`SELECT 1 FROM checklist_checkers WHERE session_id=?1
    UNION ALL SELECT 1 FROM checklists WHERE check_session=?1 LIMIT 1`);
  const others = new Set();
  function isChecker(id) {
    if (checkers.has(id)) return true;
    if (others.has(id)) return false;
    if (checkRow.get(id) !== undefined) { checkers.add(id); return true; }
    if (others.size > 5_000) others.clear();
    others.add(id);
    return false;
  }

  // ---- reading ----

  function describe(item) {
    const lines = [`${item.n}. [${item.status}${item.check_state === 'confirmed' ? ', confirmed' : ''}] ${item.text}`];
    if (item.check_state === 'open' && item.status === 'open') lines.push(`   The check says: ${item.check_note}`);
    else if (item.result) lines.push(`   ${oneLine(item.result, 200)}`);
    return lines.join('\n');
  }
  const counts = (items) => {
    const c = { total: 0, open: 0, user: 0, closed: 0, cannot: 0 };
    for (const item of items) {
      if (item.status === 'dropped') continue;
      c.total += 1;
      if (item.status === 'open') c.open += 1;
      else if (item.status === 'user') c.user += 1;
      else { c.closed += 1; if (item.status === 'cannot') c.cannot += 1; }
    }
    return c;
  };
  function render(list) {
    const items = itemsOf.all(list.id);
    const c = counts(items);
    return `Checklist (${list.status}${list.reason ? `: ${list.reason}` : ''}): ${c.closed} of ${c.total} closed\n${items.filter(i => i.status !== 'dropped').map(describe).join('\n')}`;
  }

  // ---- the tool ----

  function requireList(sessionID, { paused = false } = {}) {
    const list = activeOf.get(sessionID);
    if (!list) throw new ManagerControlError('this session has no checklist. Use action "start" with items.');
    if (list.status === 'paused' && !paused) throw new ManagerControlError(`the checklist is paused (${list.reason}). If the user wants it continued, use action "resume" first.`);
    return list;
  }

  function addItems(list, texts, addedBy = 'session') {
    if (!Array.isArray(texts) || !texts.length) throw new ManagerControlError('"items" needs at least one text.');
    const existing = itemsOf.all(list.id);
    const have = new Set(existing.filter(i => i.status !== 'dropped').map(i => words(i.text)));
    let n = existing.at(-1)?.n ?? 0;
    const added = [];
    for (const value of texts) {
      const text = clean(value);
      if (!text || have.has(words(text))) continue;
      if (n >= MAX_ITEMS) throw new ManagerControlError(`a checklist holds at most ${MAX_ITEMS} items.`);
      n += 1;
      have.add(words(text));
      db.prepare('INSERT INTO checklist_items (list_id, n, text, added_by, updated_at) VALUES (?,?,?,?,?)').run(list.id, n, text, addedBy, now());
      added.push(n);
    }
    return added;
  }

  async function start(sessionID, input) {
    const current = activeOf.get(sessionID);
    if (current?.status === 'active') {
      const added = addItems(current, input.items);
      onChange();
      return `This session already has a checklist; ${added.length} item(s) added.\n${render(byId.get(current.id))}`;
    }
    const time = now();
    const id = `chk_${randomBytes(9).toString('hex')}`;
    const texts = Array.isArray(input.items) ? input.items : [];
    if (!texts.some(text => clean(text))) throw new ManagerControlError('"items" needs at least one text.');
    db.exec('BEGIN IMMEDIATE');
    try {
      if (current) patch(current.id, { status: 'dropped', reason: 'replaced by a new checklist' });
      db.prepare(`INSERT INTO checklists (id, session_id, title, status, created_at, updated_at) VALUES (?,?,?,'active',?,?)`)
        .run(id, sessionID, oneLine(input.title || texts[0], 120), time, time);
      addItems({ id }, texts);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw error;
    }
    for (const text of recentWords.get(sessionID) ?? await wordsFromHistory(sessionID)) saveWords(id, text);
    note(id, 'start', `${itemsOf.all(id).length} items`);
    await instruct(sessionID, WHEN);
    onChange();
    return `${render(byId.get(id))}\n\n${RULES}`;
  }

  // After a plugin reload the memory of what the user typed is gone; the
  // session's own messages still have it.
  async function wordsFromHistory(sessionID) {
    if (typeof session?.context !== 'function') return [];
    try {
      return (await session.context({ sessionID })).filter(m => m?.type === 'user' || m?.role === 'user')
        .map(m => m.text ?? (m.content ?? m.parts ?? []).map(part => part?.text ?? '').join('\n'))
        .filter(text => typeof text === 'string' && text.trim()).slice(-WORDS_KEPT);
    } catch { return []; }
  }

  function update(sessionID, input) {
    const list = requireList(sessionID);
    const updates = Array.isArray(input.updates) ? input.updates : [];
    if (!updates.length && !input.items?.length) throw new ManagerControlError('"updates" needs at least one entry.');
    const problems = [];
    const rows = new Map(itemsOf.all(list.id).map(item => [item.n, item]));
    for (const entry of updates) {
      const item = rows.get(Number(entry?.item));
      if (!item) { problems.push(`item ${entry?.item}: not on the list`); continue; }
      const next = { status: entry.status ?? item.status, result: clean(entry.result ?? item.result), evidence: clean(entry.evidence ?? item.evidence), needed: clean(entry.needed ?? item.needed) };
      if (!ITEM_STATES.includes(next.status)) { problems.push(`item ${item.n}: status must be ${ITEM_STATES.join(', ')}`); continue; }
      if (next.status === 'done' && (!next.result || !next.evidence)) { problems.push(`item ${item.n}: "done" needs result and evidence`); continue; }
      if (next.status === 'cannot' && (!next.result || !next.evidence || !next.needed)) { problems.push(`item ${item.n}: "cannot" needs result (what is known), evidence (where you looked) and needed (what would settle it)`); continue; }
      if (next.status === 'user' && !next.needed) { problems.push(`item ${item.n}: "user" needs the question for the user in needed`); continue; }
      if (next.status === 'dropped' && !userSaid(list.id, entry.user_said)) { problems.push(`item ${item.n}: only the user can drop an item. Pass user_said with their exact words`); continue; }
      const changed = next.status !== item.status || next.result !== item.result || next.evidence !== item.evidence || next.needed !== item.needed;
      if (!changed) continue;
      db.prepare(`UPDATE checklist_items SET status=?, result=?, evidence=?, needed=?, check_state=?, updated_at=? WHERE list_id=? AND n=?`)
        .run(next.status, next.result, next.evidence, next.needed, next.status === 'open' ? item.check_state : '', now(), list.id, item.n);
    }
    const added = input.items?.length ? addItems(list, input.items) : [];
    patch(list.id, { reason: '' });
    onChange();
    const items = itemsOf.all(list.id);
    const c = counts(items);
    const open = items.filter(i => i.status === 'open');
    return [
      ...(problems.length ? [`Not saved:\n- ${problems.join('\n- ')}`] : []),
      ...(added.length ? [`Added: ${added.join(', ')}`] : []),
      `${c.closed} of ${c.total} closed.${open.length ? ` Open: ${open.map(i => i.n).join(', ')}` : ''}`,
      ...(!open.length ? [`${c.user ? 'Only questions for the user are left' : 'All items are closed'}. Call finish before you write the final answer.`] : []),
    ].join('\n');
  }

  async function pause(list, reason, { tell = false } = {}) {
    patch(list.id, { status: 'paused', reason: oneLine(reason, 300) });
    note(list.id, 'pause', reason);
    const c = counts(itemsOf.all(list.id));
    await instruct(list.session_id, `This session's checklist is paused (${oneLine(reason, 200)}), ${c.open + c.user} of ${c.total} items open. If the user asks to continue the job, call ${CHECKLIST_TOOL} with action "resume" first. Otherwise leave it paused.`);
    if (tell) {
      await send(list, `[opencrew] CHECKLIST PAUSED: ${reason}. Stop working on it. Tell the user in a few lines what is finished, what is still open and why. They can say "continue" to start it again.`, 'Checklist paused');
    }
    onChange();
  }
  async function resume(list) {
    patch(list.id, { status: 'active', reason: '', rounds: 0, same_rounds: 0, stuck_rounds: 0, mark: '', failures: 0, next_at: 0 });
    note(list.id, 'resume', 'continued');
    await instruct(list.session_id, WHEN);
    onChange();
  }

  const DEFINITION = {
    name: CHECKLIST_TOOL,
    description: 'Keeps you going until the user\'s whole job is done. For a job with several questions, steps, or things to check or keep updated: start it before you work, one item per question, result or file they need (read files the request points to first), plus the checks such work needs. While items are open, ending your turn only waits for running work; then you are sent back to them. finish runs a separate check of the results. Not for a quick question.',
    input: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'update', 'list', 'finish', 'pause', 'resume'] },
        title: { type: 'string', description: 'start: the job in a few words' },
        items: { type: 'array', items: { type: 'string' }, description: 'start, update: items to add' },
        updates: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              item: { type: 'number' },
              status: { type: 'string', enum: ITEM_STATES },
              result: { type: 'string' },
              evidence: { type: 'string', description: 'path:line, or a command and its output' },
              needed: { type: 'string', description: 'cannot, user: what would settle it' },
              user_said: { type: 'string', description: 'dropped' },
            },
            required: ['item'],
            additionalProperties: false,
          },
        },
        user_said: { type: 'string', description: 'pause: the user\'s exact words' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(input, call) {
      const sessionID = call?.sessionID;
      if (typeof sessionID !== 'string' || !sessionID) throw new ManagerControlError('no session.');
      if (isWorker.get(sessionID)) throw new ManagerControlError('workers report with opencrew_report; the checklist belongs to the session that hired you.');
      if (!enabled(sessionID)) throw new ManagerControlError('"Keep going until the job is done" is off for this session in the OpenCrew settings. Do the job without a checklist.');
      const action = input?.action;
      if (action === 'start') {
        const info = await getSessionInfo(sessionID);
        if (info?.parentID) throw new ManagerControlError('a subagent has no checklist; do your task and report.');
        return { content: await start(sessionID, input) };
      }
      if (action === 'update') return { content: update(sessionID, input) };
      if (action === 'list') {
        const list = latestOf.get(sessionID);
        return { content: list ? render(list) : 'This session has no checklist.' };
      }
      if (action === 'pause') {
        const list = requireList(sessionID);
        if (!userSaid(list.id, input.user_said)) throw new ManagerControlError('only the user can pause the job. Pass user_said with their exact words, or keep working.');
        await pause(list, `the user said: ${oneLine(input.user_said, 200)}`);
        return { content: 'Paused. Stop here and tell the user what is still open.' };
      }
      if (action === 'resume') {
        const list = requireList(sessionID, { paused: true });
        if (list.status === 'paused') await resume(list);
        return { content: `${render(byId.get(list.id))}\n\n${RULES}` };
      }
      if (action === 'finish') return { content: await finish(sessionID, call?.signal) };
      throw new ManagerControlError('action must be start, update, list, finish, pause or resume.');
    },
  };

  // ---- the separate check ----

  function finalWords(list, items, { checked, disputed = [], unchecked = [] }) {
    const cannot = items.filter(i => i.status === 'cannot');
    const user = items.filter(i => i.status === 'user');
    note(list.id, user.length ? 'waiting' : 'done', `${counts(items).closed} items closed${checked ? ' and checked' : ''}${unchecked.length ? `, except ${unchecked.length} the check did not get to` : ''}${user.length ? `, ${user.length} waiting for the user` : ''}`);
    patch(list.id, user.length ? { reason: FOR_USER } : { status: 'done', reason: '' });
    onChange();
    return [
      `${checked ? 'The check is done. ' : ''}${user.length ? 'Everything that can be done without the user is done.' : 'The job is complete.'}`,
      ...(disputed.length ? [`The check still disagrees on these after ${MAX_CHECKS} rounds. Give the user both views:`,
        ...disputed.map(i => `- ${i.n}. ${i.text}\n  The check says: ${i.check_note}`)] : []),
      ...(unchecked.length ? [`The check did not get to these; say in the answer that they were not checked separately: ${unchecked.map(i => i.n).join(', ')}.`] : []),
      'Write the final answer now: every question with its answer, and what was changed. ' +
        (cannot.length ? `Say plainly which items could not be done and what is needed (${cannot.map(i => i.n).join(', ')}). ` : '') +
        'Don\'t mention the checklist or offer to continue.',
      ...(user.length ? [`End with these questions for the user, and carry on when they answer:\n${user.map(i => `- ${i.n}. ${i.text}: ${i.needed}`).join('\n')}`] : []),
    ].join('\n');
  }

  async function finish(sessionID, signal) {
    const list = requireList(sessionID);
    let items = itemsOf.all(list.id);
    const open = items.filter(i => i.status === 'open');
    if (open.length) return `Not finished: ${open.length} item(s) are open.\n${open.map(describe).join('\n')}`;
    if (finishing.has(sessionID)) return 'The check is already running.';
    if (!wantsCheck(sessionID) || typeof session?.create !== 'function') {
      return finalWords(list, items, { checked: false });
    }
    finishing.add(sessionID);
    try {
      const pending = items.filter(i => i.status !== 'dropped' && i.check_state !== 'confirmed');
      const first = !list.checks;
      const parts = splitItems(pending, config.parts);
      note(list.id, 'check', `check ${list.checks + 1} of ${pending.length} item(s)${parts.length > 1 ? ` in ${parts.length} parts` : ''}`);
      let outcome;
      try { outcome = await runCheck(list, parts, first, signal); }
      catch (e) {
        if (signal?.aborted) throw e;
        log(`final check of ${list.id} failed: ${e?.message ?? e}`);
        note(list.id, 'check', `the check could not run: ${e?.message ?? e}`);
        if (list.failures < 1) {
          patch(list.id, { failures: list.failures + 1 });
          return `The check could not run (${oneLine(e?.message ?? e, 200)}). Call finish once more.`;
        }
        return `The separate check could not run (${oneLine(e?.message ?? e, 200)}); say so in the answer.\n${finalWords(list, items, { checked: false })}`;
      }
      const checks = list.checks + 1;
      patch(list.id, { checks, failures: 0 });
      for (const item of pending) {
        const verdict = outcome.verdicts.get(item.n);
        if (!verdict) continue;
        db.prepare(`UPDATE checklist_items SET check_state=?, check_note=?, status=?, updated_at=? WHERE list_id=? AND n=?`)
          .run(verdict.state, verdict.note, verdict.state === 'open' && checks < MAX_CHECKS ? 'open' : item.status, now(), list.id, item.n);
      }
      // Later checks look only at what was worked on again.
      const added = first && outcome.added.length ? addItems(list, outcome.added, 'check') : [];
      onChange();
      items = itemsOf.all(list.id);
      const disputed = items.filter(i => i.check_state === 'open' && i.status !== 'dropped');
      const unchecked = items.filter(i => pending.some(p => p.n === i.n) && !outcome.verdicts.has(i.n));
      if (unchecked.length) note(list.id, 'check', `not checked: ${unchecked.map(i => i.n).join(', ')}${outcome.problem ? ` (${outcome.problem})` : ''}`);
      if (checks >= MAX_CHECKS || (!disputed.length && !added.length)) return finalWords(list, items, { checked: true, disputed, unchecked });
      note(list.id, 'check', `${disputed.length} reopened, ${added.length} added`);
      const back = items.filter(i => i.status === 'open');
      return `The check found more to do. Verify each point yourself, fix it, update the item, then call finish again. If the check is wrong, say why in the item's evidence.\n${back.map(describe).join('\n')}`;
    } finally { finishing.delete(sessionID); }
  }

  // part: the items this session checks. whole: it also compares the whole
  // list (all) with what the user wrote.
  function checkPrompt(list, part, { first, whole, all, count }) {
    const items = part.map(i => [`${i.n}. ${i.text}`, `   status: ${i.status}`, `   result: ${i.result}`, `   evidence: ${i.evidence}`,
      ...(i.needed ? [`   needed: ${i.needed}`] : []),
      ...(i.check_state === 'open' || i.check_note ? [`   the last check said: ${i.check_note}`] : [])].join('\n')).join('\n');
    const said = db.prepare('SELECT text FROM checklist_words WHERE list_id=? ORDER BY at').all(list.id).map(row => row.text).join('\n---\n') || list.title;
    const others = all.filter(i => !part.includes(i));
    return `You are the final check of a job that another session did for a user. You did none of it, and its claims are not proof. Don't change any file.

What the user wrote:
<user>
${whole ? said : clean(said, 4_000)}
</user>

${count > 1 ? `The checklist is split over ${count} checks that run at the same time. Yours:` : first ? 'The session\'s checklist with its results:' : 'These items were worked on again after an earlier check:'}
${items}
${whole && others.length ? `\nChecked by the others, listed only so that you know what is covered:\n${others.map(i => `${i.n}. ${oneLine(i.text, 160)}`).join('\n')}\n` : ''}
Check each item against the real files, data and command output:
- confirmed: the result is right, answers every part of the item, and the files it should have updated say the same.
- open: something is wrong, missing, not updated, or claims more than the evidence shows. If any number, name or time in the result is off, it is open.
- A result that says something did not happen, or stopped, needs records that would show it for that whole time. If they are missing or were turned off, it is open.
- For an item about a written file (a report, a table, a summary): once you know the facts, go through the file statement by statement. One wrong or missing fact makes the item open; name each.
- For status "user": confirm it only if nothing here answers it and only the user can.
- For status "cannot": search the material once for a way it could be answered or done. Confirm it if you find none.
${first ? '' : '- Where the last check named a problem, look whether that is settled and the new result is right. Don\'t look for new points in it.\n'}${whole ? 'Then compare what the user wrote, and any file it points to, with the whole list, for results the user asked for that no item covers. How the work was organised is not a result.\n' : ''}Report real problems only, not style or nice-to-haves. A mistake in a file that one item is about is a problem of that item, not of every item that mentions the same fact.

The user is waiting, so be quick:
- Read the files that were written for the user once, together, in your first command. Then go source by source, not item by item: one command or script per source that prints what all its items need (counts, times, matching lines).
- Print only what you need: counts and matching lines, cut to the fields that matter. Cap the output of every command at 10,000 characters (such as head -c 10000): everything you print is read again at every later step.
- Once the evidence settles an item, leave it. Don't prove it a second way.
- Re-run a command or test only if it just reads and an item depends on its output.

This replaces your usual report format. Write only verdict lines, one per item, exactly in this form, with at most 10 words for a confirmed item and 30 for an open one. Write them as soon as items are settled, above your next command, and each item once:
<number> | confirmed | <what shows it>
<number> | open | <what is wrong or missing, and where to look>${whole ? `
End with one line for each result the user asked for that no item covers, or with "NEW | none":
NEW | <what is missing>` : ''}`;
  }

  // The model of the check, at an effort that suits looking things up.
  // A finalCheckModel is taken as it is written.
  async function checkModel(caller) {
    if (config.model) return config.model;
    const model = readModel(strongModel()) ?? caller?.model;
    if (!model || !HIGH_EFFORTS.has(model.variant)) return model;
    try {
      const reply = await listModels();
      const known = (Array.isArray(reply) ? reply : reply?.data ?? []).find(m => m?.providerID === model.providerID && m?.id === model.id);
      if (known?.variants?.some(v => v?.id === CHECK_EFFORT)) return { ...model, variant: CHECK_EFFORT };
    } catch (e) { log(`the model catalogue could not be read for the final check: ${e?.message ?? e}`); }
    return model;
  }

  // A later check goes on in the session of the last one only while the
  // provider still has that in its prompt cache. After that, everything it
  // read before would be paid for in full again, so a new session is cheaper.
  async function sessionToReuse(list, parts) {
    if (!list.check_session || parts.length > 1) return null;
    const info = await getSessionInfo(list.check_session);
    return sessionState(info) === 'idle' && info.outcome !== 'failed' && now() - Number(info.time?.idle) < CACHE_MS ? info.id : null;
  }

  // Checks every item. Items left without a verdict because their session
  // failed or hung go to new sessions once.
  async function runCheck(list, parts, first, signal) {
    const all = parts.flat();
    const verdicts = new Map(), added = [];
    let whole = first, problem = '';
    for (let attempt = 0; parts.length && attempt < 2; attempt += 1) {
      const outcome = await runParts(list, parts, { first, whole, all, signal });
      for (const [n, verdict] of outcome.verdicts) verdicts.set(n, verdict);
      added.push(...outcome.added);
      if (!verdicts.size) throw new Error(outcome.problem || 'the check gave no verdicts');
      problem = outcome.problem;
      if (!problem) break;
      whole &&= !outcome.compared;
      parts = splitItems(all.filter(i => !verdicts.has(i.n)), config.parts).filter(part => part.length);
      if (parts.length && !attempt) note(list.id, 'check', `${problem}; checking ${parts.flat().length} item(s) again`);
    }
    return { verdicts, added, problem };
  }

  async function runParts(list, parts, { first, whole, all, signal }) {
    const caller = await getSessionInfo(list.session_id);
    const model = await checkModel(caller);
    const reuse = first ? null : await sessionToReuse(list, parts);
    const results = await Promise.allSettled(parts.map((part, k) => runPart(list, part, {
      caller, model, signal, reuse, prompt: checkPrompt(list, part, { first, whole: whole && k === 0, all, count: parts.length }),
      title: `Final check${parts.length > 1 ? ` ${k + 1}/${parts.length}` : ''}: ${list.title}`,
    })));
    signal?.throwIfAborted();
    const last = results.length === 1 && results[0].value;
    patch(list.id, { check_session: last && !last.problem ? last.id : '' });
    const verdicts = new Map(), added = [];
    for (const { value } of results) {
      if (!value) continue;
      for (const [n, verdict] of value.verdicts) verdicts.set(n, verdict);
      added.push(...value.added);
    }
    const problem = results.map(r => (r.status === 'rejected' ? r.reason?.message ?? String(r.reason) : r.value.problem)).find(Boolean) ?? '';
    return { verdicts, added, compared: results[0].status === 'fulfilled' && !results[0].value.problem, problem: oneLine(problem, 200) };
  }

  async function openCheckSession(list, caller, model, title) {
    const base = { parentID: list.session_id, title, ...(model ? { model } : {}),
      permissions: [...workerPermissionRules(caller), ...['edit', 'subagent', 'question', 'skill', 'opencrew_*'].map(action => ({ action, resource: '*', effect: 'deny' }))] };
    let created;
    try { created = await session.create({ ...base, agent: 'opencrew-reviewer' }); }
    catch { created = await session.create({ ...base, ...(caller?.agent ? { agent: caller.agent } : {}) }); }
    const id = created?.id;
    if (!id) throw new Error('OpenCode returned no check session');
    others.delete(id);
    checkers.add(id);
    db.prepare('INSERT OR IGNORE INTO checklist_checkers (session_id, list_id) VALUES (?,?)').run(id, list.id);
    return id;
  }

  // Resolves to the verdicts, and to the problem that ended it early, if any.
  async function runPart(list, part, { caller, model, prompt, title, reuse, signal }) {
    const id = reuse ?? await openCheckSession(list, caller, model, title);
    // What it said in an earlier check doesn't count for this one.
    const before = reuse ? replies(await session.context({ sessionID: id })).length : 0;
    const numbers = part.map(i => i.n);
    // Anything that changes in the session shows that it works.
    const pulse = async info => JSON.stringify([info.time, info.tokens, info.cost, toolCalls.get(id), (await session.context({ sessionID: id }))?.length]);
    // Waits for the end of the turn, however long that takes. Only a session in
    // which nothing happens any more is given up.
    const ask = async (text) => {
      const idleBefore = Number((await getSessionInfo(id))?.time?.idle) || 0;
      await session.synthetic({ sessionID: id, text, description: 'Final check', metadata: { source: 'opencrew', kind: 'final_check' } });
      let seen = '', movedAt = now(), lookedAt = 0;
      for (;;) {
        await delay(Math.min(1_000, Math.max(10, config.settleMs)), undefined, { signal });
        const info = await getSessionInfo(id);
        if (!info) throw new Error('the check session is gone');
        if (sessionState(info) === 'idle' && Number(info.time?.idle) > idleBefore) {
          if (info.outcome === 'failed') throw new Error('the check session\'s model call failed');
          return;
        }
        if (now() - lookedAt < config.stallMs / 30) continue;
        lookedAt = now();
        const mark = await pulse(info);
        if (mark !== seen) { seen = mark; movedAt = now(); }
        else if (now() - movedAt > config.stallMs) throw new Error('the check session hung');
      }
    };
    const read = async () => {
      const texts = replies(await session.context({ sessionID: id })).slice(before);
      const { verdicts, added } = parseVerdicts(texts.at(-1), numbers);
      const early = new Map();
      for (const text of texts.slice(0, -1)) {
        const found = parseVerdicts(text, numbers, { strict: true });
        for (const [n, verdict] of found.verdicts) early.set(n, verdict);
        added.push(...found.added);
      }
      return { verdicts: new Map([...early, ...verdicts]), added: [...new Set(added)] };
    };
    // OpenCode writes down what the check was just saying once the turn has
    // ended, so wait for that before reading it.
    const stop = async () => {
      try {
        await session.interrupt?.({ sessionID: id });
        for (let i = 0; i < 20 && sessionState(await getSessionInfo(id)) === 'running'; i += 1) await delay(250);
      } catch { /* it may have ended */ }
    };
    let outcome = { verdicts: new Map(), added: [] };
    const collect = async () => {
      const said = await read();
      outcome = { verdicts: new Map([...outcome.verdicts, ...said.verdicts]), added: [...new Set([...outcome.added, ...said.added])] };
    };
    try {
      await ask(prompt);
      await collect();
      // It stopped before the end of its list (a session has a limit of steps):
      // it goes on for as long as that brings new verdicts.
      for (;;) {
        const missing = numbers.filter(n => !outcome.verdicts.has(n));
        if (!missing.length) break;
        const had = outcome.verdicts.size;
        await ask(`You have not reported item(s) ${missing.join(', ')} yet. Go on with them in the same way and write a verdict line for each.`);
        await collect();
        if (outcome.verdicts.size === had) break;
      }
    } catch (e) {
      await stop();
      if (signal?.aborted) throw e;
      try { await collect(); } catch { /* the session is gone */ }
      return { ...outcome, id, problem: e?.message ?? String(e) };
    }
    return { ...outcome, id, problem: numbers.every(n => outcome.verdicts.has(n)) ? '' : 'the check gave no verdict' };
  }

  function replies(messages) {
    return (messages ?? []).filter(message => (message?.type ?? message?.role) === 'assistant')
      .map(message => message.text ?? (message.content ?? message.parts ?? []).filter(part => part?.type === 'text').map(part => part.text).join('\n'))
      .filter(text => text?.trim());
  }

  // ---- turns that died with OpenCode ----

  // When OpenCode is closed or crashes during a turn, the session keeps its
  // busy time and never gets an idle time, so it looks as if it still works.
  // Every process therefore writes down which sessions with a checklist, and
  // which of their workers, work in it. (Only those: open panels reload on
  // every mailbox write.) A busy session that started before this process and
  // that no process vouches for has stopped.
  const listMatters = db.prepare(`SELECT 1 FROM checklists WHERE status='active' AND
    (session_id=?1 OR session_id IN (SELECT manager FROM workers WHERE session_id=?1)) LIMIT 1`);
  function alive(sessionID) {
    if (now() - (working.get(sessionID) ?? 0) < config.deadMs / 4) return;
    working.set(sessionID, now());
    if (listMatters.get(sessionID)) db.prepare('INSERT INTO checklist_alive (session_id, at) VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET at=excluded.at').run(sessionID, now());
  }
  function ended(sessionID) {
    if (working.delete(sessionID) && listMatters.get(sessionID)) db.prepare('DELETE FROM checklist_alive WHERE session_id=?').run(sessionID);
  }
  async function stillWorking() {
    for (const [sessionID, at] of [...working]) {
      if (now() - at < config.deadMs / 4) continue;
      if (sessionState(await getSessionInfo(sessionID)) === 'running') alive(sessionID); else ended(sessionID);
    }
  }
  // { state, idleAt }, with state 'died' for such a session.
  function turnOf(info) {
    const state = sessionState(info);
    const idleAt = Number(info?.time?.idle) || 0;
    if (state !== 'running' || working.has(info.id) || info.time.busy >= bootAt) return { state, idleAt };
    const seen = Number(db.prepare('SELECT at FROM checklist_alive WHERE session_id=?').get(info.id)?.at) || 0;
    const last = Math.max(info.time.busy, Number(info.time.updated) || 0, seen);
    // OpenCode may pick the turn up again by itself right after it starts.
    return now() - Math.max(last, bootAt - config.deadMs / 2) < config.deadMs ? { state, idleAt } : { state: 'died', idleAt: last };
  }

  // ---- keeping the session going ----

  async function send(list, text, description) {
    await session.synthetic({ sessionID: list.session_id, text, description, metadata: { source: 'opencrew', kind: 'checklist', checklist: list.id } });
  }

  const has = (sql, ...args) => { try { return db.prepare(sql).get(...args) !== undefined; } catch { return false; } };
  // Work whose end wakes the session anyway: tracked tasks, queued tasks,
  // mail on its way and questions other sessions still have to answer.
  async function waitsFor(sessionID, idleAt, died) {
    const tasks = db.prepare(`SELECT worker_session, updated_at FROM assignments WHERE manager_session=? AND status IN ('open','picked_up','changes_requested')`).all(sessionID);
    for (const task of tasks) {
      const worker = await getSessionInfo(task.worker_session);
      const { state } = turnOf(worker);
      if (state === 'died') died.push(oneLine(worker.title ?? task.worker_session, 80));
      // A worker that went quiet without a report is left to the stall watch
      // first; after that the session has to deal with it.
      if (state === 'running' || (state === 'idle' && now() - Math.max(task.updated_at, Number(worker.time?.idle) || 0) < MAX_WAIT_MS)) return 'a worker';
    }
    if (has(`SELECT 1 FROM mail WHERE to_session=? AND status IN ('pending','delivering') LIMIT 1`, sessionID)) return 'mail';
    if (has(`SELECT 1 FROM org_queue WHERE manager_session=? AND status IN ('queued','dispatching') LIMIT 1`, sessionID)) return 'the queue';
    if (has(`SELECT 1 FROM request_items WHERE from_session=? AND answer_state='awaiting' AND admission_state NOT IN ('failed') AND created_at > ? LIMIT 1`, sessionID, now() - MAX_WAIT_MS)) return 'an answer';
    const host = background.get(sessionID);
    if (host?.kinds.length && host.at >= idleAt - 60_000 && now() - idleAt < MAX_WAIT_MS) return 'a background task';
    return '';
  }

  // Returns what it did, for the log.
  async function tick() {
    const actions = [];
    await stillWorking();
    for (const row of db.prepare(`SELECT * FROM checklists WHERE status='active' AND next_at<=?`).all(now())) {
      if (finishing.has(row.session_id) || !enabled(row.session_id)) continue;
      const info = await getSessionInfo(row.session_id);
      const { state, idleAt: idleSince } = turnOf(info);
      if (state === 'archived') { patch(row.id, { status: 'dropped', reason: 'the session was archived' }); continue; }
      if (state !== 'idle' && state !== 'died') continue;
      const idleAt = idleSince || row.updated_at;
      const at = now();
      if (at - Math.max(idleAt, row.updated_at) < config.settleMs) continue;
      const died = [];
      if (await waitsFor(row.session_id, idleAt, died)) continue;
      const items = itemsOf.all(row.id);
      const open = items.filter(i => i.status === 'open');
      const user = items.filter(i => i.status === 'user');
      if (!open.length && user.length && row.reason === FOR_USER) continue;     // the user's turn
      const list = byId.get(row.id);
      if (list.status !== 'active') continue;
      if (at - idleAt > MAX_IDLE_MS) { await pause(list, 'OpenCode was closed for more than a day'); actions.push(`${list.id} paused`); continue; }
      const mark = JSON.stringify([items.map(i => [i.n, i.status, i.updated_at]),
        db.prepare('SELECT COUNT(*) AS n, MAX(updated_at) AS at FROM assignments WHERE manager_session=?').get(row.session_id)]);
      const same = mark === list.mark ? list.same_rounds + 1 : 0;
      const stuck = list.open_seen >= 0 && open.length >= list.open_seen ? list.stuck_rounds + 1 : 0;
      // One OpenCode window wins the round.
      const won = db.prepare(`UPDATE checklists SET rounds=rounds+1, same_rounds=?, stuck_rounds=?, mark=?, open_seen=?, next_at=?, updated_at=?
        WHERE id=? AND status='active' AND rounds=?`).run(same, stuck, mark, open.length, at + config.settleMs * 4, at, list.id, list.rounds);
      if (!won.changes) continue;
      const stop = same >= SAME_ROUNDS ? `${same + 1} rounds in a row changed nothing`
        : stuck >= STUCK_ROUNDS ? `${stuck} rounds in a row closed no item`
          : list.rounds >= config.maxRounds ? `it reached the limit of ${config.maxRounds} rounds` : '';
      try {
        if (stop) { await pause(list, stop, { tell: true }); actions.push(`${list.id} paused: ${stop}`); continue; }
        const cut = [...(state === 'died' ? ['OpenCode was closed during your last turn, so check what that turn really finished.'] : []),
          ...(died.length ? [`OpenCode was closed while these workers were working; tell them to go on: ${[...new Set(died)].join(', ')}.`] : [])].map(line => `\n${line}`).join('');
        note(list.id, 'round', open.length ? `${open.length} open: ${open.map(i => i.n).join(', ')}` : 'all closed, not finished');
        await send(list, open.length
          ? `[opencrew] CHECKLIST: ${open.length} item(s) are still open and nothing is running. This is automatic, not the user.${cut}\n${open.map(describe).join('\n')}\nCarry on with the work now. Don't ask the user whether to continue.`
          : `[opencrew] CHECKLIST: every item is closed but the job isn't finished. This is automatic, not the user.${cut}\nCall ${CHECKLIST_TOOL} with action "finish", then write the final answer.`,
        open.length ? `${open.length} checklist item(s) still open` : 'Checklist: finish');
        actions.push(`${list.id} round ${list.rounds + 1}: ${open.length} open`);
        onChange();
      } catch (e) {
        log(`checklist message to ${list.session_id} failed: ${e?.message ?? e}`);
        patch(list.id, { next_at: now() + 60_000 });
      }
    }
    return actions;
  }

  async function onEvent(event) {
    const data = event?.data ?? event?.properties ?? {};
    const sessionID = data.sessionID;
    if (typeof sessionID !== 'string') return;
    if (event.type === 'session.execution.started') { background.delete(sessionID); alive(sessionID); return; }
    ended(sessionID);
    const list = activeOf.get(sessionID);
    if (!list || list.status !== 'active') return;
    if (event.type === 'session.execution.interrupted') {
      if (data.reason === undefined || data.reason === 'user') await pause(list, 'you pressed Stop');
      return;
    }
    if (event.type === 'session.execution.failed') {
      const failures = list.failures + 1;
      const message = oneLine(data.error?.message ?? data.error?.name ?? 'the model call failed', 200);
      note(list.id, 'failed', message);
      if (failures > MAX_FAILURES) { await pause(list, `the model failed ${failures} times in a row (${message})`); return; }
      patch(list.id, { failures, next_at: now() + Math.min(60_000 * 2 ** (failures - 1), 15 * 60_000) });
      return;
    }
    if (list.failures) patch(list.id, { failures: 0 });
  }

  // What the user types. OpenCode runs this hook for prompts, not for the
  // messages plugins send.
  async function onPrompt(event) {
    const text = event?.prompt?.text;
    const sessionID = event?.sessionID;
    if (typeof sessionID !== 'string' || typeof text !== 'string' || !text.trim() || event.metadata?.source === 'opencrew') return;
    const kept = [...(recentWords.get(sessionID) ?? []), clean(text, MAX_WORDS)].slice(-WORDS_KEPT);
    recentWords.delete(sessionID);
    recentWords.set(sessionID, kept);
    if (recentWords.size > 500) recentWords.delete(recentWords.keys().next().value);
    const list = activeOf.get(sessionID);
    steps.delete(sessionID);
    if (list) saveWords(list.id, text);
    if (!enabled(sessionID)) await instruct(sessionID, null);
    else if (list?.status !== 'paused' && !instructed.has(sessionID) && await ownsJobs(sessionID)) await instruct(sessionID, WHEN);
  }

  const toolCalls = new Map();   // check session of this process -> its finished tool calls
  const steps = new Map();   // session -> tool calls since the user's last message, while it has no checklist
  async function onToolResult(event) {
    const sessionID = event?.sessionID;
    if (typeof sessionID === 'string') alive(sessionID);
    if (checkers.has(sessionID)) {
      toolCalls.set(sessionID, (toolCalls.get(sessionID) ?? 0) + 1);
      if (toolCalls.size > 100) toolCalls.delete(toolCalls.keys().next().value);
      if (event.tool === 'shell') capOutput(event.result);
      return;
    }
    if (typeof sessionID !== 'string' || event.tool === CHECKLIST_TOOL || !recentWords.has(sessionID)) return;
    const count = (steps.get(sessionID) ?? 0) + 1;
    steps.set(sessionID, count);
    if (steps.size > 1_000) steps.delete(steps.keys().next().value);
    if (!REMIND_AT.has(count) || !enabled(sessionID) || activeOf.get(sessionID) || !(await ownsJobs(sessionID))) return;
    appendNotice(event.result, `[opencrew] You have no checklist for the user's request. If it has several parts, call ${CHECKLIST_TOOL} with action "start" now, with one item per question, result or file they need. If it is a single quick thing, ignore this.`);
  }

  function onIdle(event) {
    if (typeof event?.sessionID !== 'string') return;
    const kinds = (Array.isArray(event.background) ? event.background : [])
      .filter(task => task?.sessionID === undefined || task.sessionID === event.sessionID).map(task => String(task?.kind ?? 'task'));
    background.set(event.sessionID, { at: now(), kinds });
  }

  // ---- the panel ----

  function overview(sessionID) {
    const list = latestOf.get(sessionID);
    if (!list || list.status === 'dropped') return null;
    const items = itemsOf.all(list.id).filter(i => i.status !== 'dropped');
    return {
      id: list.id, title: list.title, reason: list.reason, rounds: list.rounds,
      status: list.status !== 'active' ? list.status : !enabled(sessionID) ? 'off' : finishing.has(sessionID) ? 'checking' : list.reason === FOR_USER ? 'waiting' : 'active',
      createdAt: list.created_at, updatedAt: list.updated_at, counts: counts(items),
      items: items.map(i => ({ n: i.n, text: oneLine(i.text, 300), status: i.status, result: oneLine(i.result, 400), needed: oneLine(i.needed, 300),
        check: i.check_state, checkNote: oneLine(i.check_note, 300), addedBy: i.added_by })),
      log: db.prepare('SELECT at, kind, text FROM checklist_log WHERE list_id=? ORDER BY at DESC, rowid DESC LIMIT 20').all(list.id),
    };
  }
  async function act(sessionID, action) {
    const list = action === 'drop' ? latestOf.get(sessionID) : activeOf.get(sessionID);
    if (!list) throw new ManagerControlError('this session has no running checklist.');
    if (action === 'pause') { if (list.status === 'active') await pause(list, 'you stopped it in the panel'); return; }
    if (action === 'resume') { if (list.status === 'paused') await resume(list); return; }
    if (action === 'drop') {
      patch(list.id, { status: 'dropped', reason: 'you removed it in the panel' });
      await instruct(sessionID, WHEN);
      onChange();
      return;
    }
    throw new ManagerControlError('unknown checklist action.');
  }

  // Finished checklists go with the other finished records (retentionDays).
  function prune(retentionMs) {
    if (!retentionMs) return 0;
    db.prepare('DELETE FROM checklist_alive WHERE at<?').run(now() - retentionMs);
    const old = db.prepare(`SELECT id FROM checklists WHERE status IN ('done','dropped') AND updated_at<? LIMIT 200`).all(now() - retentionMs);
    for (const { id } of old) {
      for (const table of ['checklist_items', 'checklist_words', 'checklist_log', 'checklist_checkers']) db.prepare(`DELETE FROM ${table} WHERE list_id=?`).run(id);
      db.prepare('DELETE FROM checklists WHERE id=?').run(id);
    }
    return old.length;
  }

  return Object.freeze({ tools: [DEFINITION], tick, onEvent, onPrompt, onIdle, onToolResult, overview, act, prune, isChecker });
}

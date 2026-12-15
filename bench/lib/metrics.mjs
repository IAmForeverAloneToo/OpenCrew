// Reads one benchmark run back from OpenCode's own database: every session
// whose directory is the run's folder, with its spend, model steps, wakes,
// prompt-cache use, tool calls and tool errors. Read-only.
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';

export function defaultDatabase(env = process.env) {
  const data = env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(data, 'opencode', 'opencode.db');
}

function parse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function toolText(state) {
  const content = Array.isArray(state?.content) ? state.content : [];
  return content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('');
}

// One session's numbers from its message records. Exported for tests.
export function summarizeSession(session, records) {
  const steps = [];
  const tools = {};
  const errors = [];
  const texts = [];
  let wakes = 0;
  for (const { type, data } of records) {
    if (!data) continue;
    // A prompt from the person ('user') or a delivered OpenCrew mail ('synthetic').
    if (type === 'user' || type === 'synthetic') { wakes++; continue; }
    if (type !== 'assistant') continue;
    const tokens = data.tokens ?? {};
    const cache = tokens.cache ?? {};
    const step = {
      start: data.time?.created ?? null,
      end: data.time?.completed ?? data.time?.created ?? null,
      cost: Number(data.cost ?? 0),
      input: tokens.input ?? 0,
      output: tokens.output ?? 0,
      cacheRead: cache.read ?? 0,
      cacheWrite: cache.write ?? 0,
      tools: [],
    };
    for (const part of data.content ?? []) {
      if (part?.type === 'text' && part.text) texts.push(part.text);
      if (part?.type !== 'tool') continue;
      const name = part.name ?? part.tool ?? 'unknown';
      step.tools.push(name);
      tools[name] = (tools[name] ?? 0) + 1;
      const text = toolText(part.state);
      if (part.state?.status === 'error' || /^Error\b/.test(text)) {
        errors.push(`${name}: ${(text || String(part.state?.error ?? 'error')).slice(0, 200)}`);
      }
    }
    steps.push(step);
  }
  const context = step => step.input + step.cacheRead + step.cacheWrite;
  const sum = key => steps.reduce((total, step) => total + step[key], 0);
  const model = parse(session.model ?? '') ?? {};
  return {
    id: session.id,
    title: session.title ?? '',
    agent: session.agent ?? null,
    model: model.providerID ? `${model.providerID}/${model.id}` : (model.id ?? null),
    parent: session.parent_id ?? null,
    created: session.time_created,
    cost: Number(session.cost ?? 0) || sum('cost'),
    wakes,
    steps: steps.length,
    input: sum('input'),
    output: sum('output'),
    cacheRead: sum('cacheRead'),
    cacheWrite: sum('cacheWrite'),
    contextMax: steps.reduce((max, step) => Math.max(max, context(step)), 0),
    // History this session had at its previous step but did not read from the
    // cache at this one, so it was written again: a changed tool list, an
    // expired cache, or a change earlier in the conversation.
    cacheRewrite: steps.reduce((total, step, index) => total + (index ? Math.max(0, context(steps[index - 1]) - step.cacheRead) : 0), 0),
    // Steps whose cache read fell back after the session already had a cache.
    cacheMisses: steps.filter((step, index) => index > 0 && step.cacheRead < context(steps[index - 1]) * 0.5).length,
    tools,
    errors,
    first: steps[0]?.start ?? null,
    last: steps.at(-1)?.end ?? null,
    finalText: texts.at(-1) ?? '',
    timeline: steps.map(step => ({ start: step.start, end: step.end, tools: step.tools, context: context(step), output: step.output, cost: step.cost })),
  };
}

export function collectRun(databasePath, directory) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const sessions = db.prepare(
      `SELECT id, title, agent, model, parent_id, cost, time_created FROM session_v2 WHERE directory=? ORDER BY time_created, id`
    ).all(directory);
    const read = db.prepare(`SELECT id, type, data FROM session_message WHERE session_id=? ORDER BY seq`);
    // OpenCode 2.5 keeps a message's text and tool calls in session_part
    // instead of the message's own content.
    const hasParts = Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_part'`).get());
    const parts = hasParts ? db.prepare(`SELECT data FROM session_part WHERE message_id=? ORDER BY ordinal`) : null;
    const withParts = row => {
      const data = parse(row.data);
      if (parts && data && (!Array.isArray(data.content) || !data.content.length)) {
        const found = parts.all(row.id).map(part => parse(part.data)).filter(Boolean);
        if (found.length) data.content = found;
      }
      return { type: row.type, data };
    };
    return sessions.map(session => summarizeSession(session, read.all(session.id).map(withParts)));
  } finally {
    db.close();
  }
}

// Keep-alive requests OpenCrew sent to these sessions to hold their prompt
// cache. OpenCode leaves them out of the session cost, so they are counted
// from OpenCrew's own mailbox. 0 when there is no mailbox or no table.
export function countKeepAlives(mailboxPath, sessionIds) {
  if (!sessionIds.length || !existsSync(mailboxPath)) return 0;
  const db = new DatabaseSync(mailboxPath, { readOnly: true });
  try {
    const marks = sessionIds.map(() => '?').join(',');
    return db.prepare(`SELECT COALESCE(SUM(sent), 0) AS n FROM keep_warm WHERE session_id IN (${marks})`).get(...sessionIds).n;
  } catch {
    return 0;
  } finally {
    db.close();
  }
}

// Whether the run is still moving: the newest update and how many sessions are busy.
export function runActivity(databasePath, directory) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const row = db.prepare(
      `SELECT MAX(time_updated) AS updated, COUNT(*) AS sessions,
              SUM(CASE WHEN time_busy > COALESCE(time_idle, 0) THEN 1 ELSE 0 END) AS busy
         FROM session_v2 WHERE directory=?`
    ).get(directory);
    return { updated: row?.updated ?? null, sessions: row?.sessions ?? 0, busy: row?.busy ?? 0 };
  } finally {
    db.close();
  }
}

// Totals for a run. The first session is the one the benchmark prompted: the
// manager in a crew run, the only session in a solo run.
export function totals(sessions) {
  const sum = key => sessions.reduce((total, session) => total + session[key], 0);
  const starts = sessions.map(s => s.first).filter(Boolean);
  const ends = sessions.map(s => s.last).filter(Boolean);
  const lead = sessions[0];
  const cost = sum('cost');
  return {
    sessions: sessions.length,
    cost,
    wallSeconds: starts.length && ends.length ? (Math.max(...ends) - Math.min(...starts)) / 1000 : 0,
    steps: sum('steps'),
    wakes: sum('wakes'),
    output: sum('output'),
    cacheRead: sum('cacheRead'),
    cacheWrite: sum('cacheWrite'),
    cacheRewrite: sum('cacheRewrite'),
    toolErrors: sessions.reduce((total, session) => total + session.errors.length, 0),
    leadCost: lead?.cost ?? 0,
    leadShare: cost > 0 ? (lead?.cost ?? 0) / cost : 0,
    leadSteps: lead?.steps ?? 0,
    leadWakes: lead?.wakes ?? 0,
  };
}

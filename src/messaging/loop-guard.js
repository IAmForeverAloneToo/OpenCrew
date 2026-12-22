// Tool-loop guard: a session that repeats the exact same tool call and keeps
// getting the exact same result is stuck, but it is busy, so the stall watch
// never sees it. After the 3rd identical result in a row the guard adds a
// short notice to the tool output. After the 5th it refuses the next identical
// call for the read-only file tools. Other tools only get the notice.
//
// Only completed calls whose result matches the previous one count, so a call
// that returns new information (a file that changed) starts the count again.
// The state is per process and shared by every OpenCrew instance in it, so a
// call seen by two instances is counted once.
import { createHash } from 'node:crypto';

export const LOOP_WARN_AT = 3;
export const LOOP_BLOCK_AT = 5;
const BLOCKING_TOOLS = new Set(['read', 'grep', 'glob', 'list']);
const MAX_SESSIONS = 500;
const MAX_SEEN_CALLS = 2000;

const hash = value => createHash('sha256').update(value).digest('hex');

// Stable JSON: object keys sorted, so {a,b} and {b,a} are the same call.
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function resultText(result) {
  if (!result || typeof result !== 'object') return null;
  const { content, output } = result;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return stable(content);
  if (typeof output === 'string') return output;
  if (output !== undefined) return stable(output);
  return null;
}

export function appendNotice(result, notice) {
  if (typeof result.content === 'string') result.content = `${result.content}\n\n${notice}`;
  else if (Array.isArray(result.content)) result.content.push({ type: 'text', text: notice });
  else if (typeof result.output === 'string') result.output = `${result.output}\n\n${notice}`;
  else return false;
  return true;
}

export function createLoopGuard() {
  const sessions = new Map();
  const seen = new Set();
  const signature = event => `${event.tool}\u0000${stable(event.input ?? null)}`;

  function touch(sessionID, state) {
    sessions.delete(sessionID);
    sessions.set(sessionID, state);
    while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
  }

  // Throws to refuse a call; the host shows the message to the model.
  function before(event) {
    if (typeof event?.sessionID !== 'string' || typeof event.tool !== 'string') return;
    if (!BLOCKING_TOOLS.has(event.tool)) return;
    const state = sessions.get(event.sessionID);
    if (!state || state.count < LOOP_BLOCK_AT || state.signature !== signature(event)) return;
    throw new Error(`[opencrew] Refused: this exact ${event.tool} call returned the same result ${state.count} times in a row. ` +
      'Use the result you already have, or try a different path, pattern or approach.');
  }

  // Returns the count after this call, or 0 when the call was not counted.
  function after(event) {
    if (typeof event?.sessionID !== 'string' || typeof event.tool !== 'string') return 0;
    if (typeof event.id === 'string') {
      const key = `${event.sessionID}\u0000${event.id}`;
      if (seen.has(key)) return 0;
      seen.add(key);
      if (seen.size > MAX_SEEN_CALLS) seen.delete(seen.values().next().value);
    }
    if (event.status !== undefined && event.status !== 'completed') return 0;
    const text = resultText(event.result);
    if (text === null) return 0;
    const sig = signature(event), result = hash(text);
    const prior = sessions.get(event.sessionID);
    const count = prior && prior.signature === sig && prior.result === result ? prior.count + 1 : 1;
    touch(event.sessionID, { signature: sig, result, count });
    if (count >= LOOP_WARN_AT) {
      appendNotice(event.result, `[opencrew] This exact ${event.tool} call has returned the same result ${count} times in a row. ` +
        'Stop repeating it and change approach.' +
        (BLOCKING_TOOLS.has(event.tool) && count < LOOP_BLOCK_AT ? ` Repeating it ${LOOP_BLOCK_AT - count} more time(s) will be refused.` : ''));
    }
    return count;
  }

  return { before, after, forget: sessionID => sessions.delete(sessionID) };
}

const SHARED = createLoopGuard();

// Registers the guard on an OpenCode 2 plugin context. Hosts without tool
// hooks (or with the option off) get nothing. Returns a dispose function.
export async function registerLoopGuard({ context, enabled = true, log = () => {}, guard = SHARED }) {
  if (!enabled || typeof context?.tool?.hook !== 'function') return async () => {};
  const registrations = [];
  try {
    registrations.push(await context.tool.hook('execute.before', async event => guard.before(event)));
    registrations.push(await context.tool.hook('execute.after', async event => {
      try { guard.after(event); } catch (error) { log(`loop guard skipped a result: ${error?.message ?? error}`); }
    }));
  } catch (error) {
    log(`loop guard was not registered: ${error?.message ?? error}`);
  }
  return async () => {
    for (const registration of registrations) {
      try { await registration?.dispose?.(); } catch {}
    }
  };
}

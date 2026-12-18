// The agent a worker was hired as, kept when someone types in its tab.
//
// OpenCode Desktop's chat box lists only the agents of its Build/Plan picker
// (not subagents, not hidden ones). In the tab of a worker that runs as any
// other agent (a role agent, `general`, a custom subagent) the box falls back
// to Build, and sending a message there first switches the worker to Build:
// the worker would lose its role's instructions, tools and step limit.
//
// OpenCrew records the agent each worker is hired as. When a message reaches
// a worker that now runs as Build, and the agent it was hired as is one the
// chat box cannot show, OpenCrew switches it back before the message runs.
// OpenCode's `prompt` hook runs before the turn's first model call, so the
// reply comes from the worker's own agent. A worker hired as an agent the box
// can show (Build itself, Plan, any primary agent) is left alone: the box
// shows that agent, and another one picked there was picked on purpose.
//
// Plain workers (no agent named) run as Build with `general`'s two limits as
// session rules: they ask no questions and start no subagents. The chat box
// can show Build, so it shows such a worker's real agent.

export const CHAT_BOX_FALLBACK_AGENT = 'build';

// `general`'s limits on top of Build, for a plain worker.
export const PLAIN_WORKER_LIMITS = Object.freeze([
  Object.freeze({ action: 'question', resource: '*', effect: 'deny' }),
  Object.freeze({ action: 'subagent', resource: '*', effect: 'deny' }),
]);

const SCHEMA = `CREATE TABLE IF NOT EXISTS worker_agents (
  session_id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  recorded_at INTEGER NOT NULL
)`;

const isName = value => typeof value === 'string' && value.length > 0 && value.length <= 200;

// Whether Desktop's chat box can show this agent (its picker's own filter).
export function chatBoxShows(agent) {
  return !!agent && agent.mode !== 'subagent' && !agent.hidden;
}

export function createWorkerAgents({ db, now = () => Date.now() }) {
  db.exec(SCHEMA);
  const insert = db.prepare(`INSERT OR IGNORE INTO worker_agents (session_id, agent, recorded_at) VALUES (?, ?, ?)`);
  const select = db.prepare(`SELECT agent FROM worker_agents WHERE session_id=?`);
  const isWorker = db.prepare(`SELECT 1 FROM workers WHERE session_id=? LIMIT 1`);
  return {
    // The first agent recorded for a worker stays.
    record(sessionID, agent) {
      if (isName(sessionID) && isName(agent)) insert.run(sessionID, agent, now());
    },
    get(sessionID) {
      return select.get(sessionID)?.agent;
    },
    isWorker(sessionID) {
      return !!isWorker.get(sessionID);
    },
  };
}

// The `prompt` hook. Returns the agent it switched the worker back to, or
// undefined when nothing changed.
export async function keepWorkerAgent({ store, session, readAgent, sessionID, log = () => {} }) {
  if (!isName(sessionID) || !store.isWorker(sessionID)) return undefined;
  const info = await session.get({ sessionID });
  const current = info?.agent;
  if (!isName(current) || info?.time?.archived) return undefined;
  let kept = store.get(sessionID);
  if (!kept) {
    // Hired before OpenCrew kept agents: what it runs as now, unless that is
    // already the chat box's fallback.
    if (current !== CHAT_BOX_FALLBACK_AGENT) store.record(sessionID, current);
    return undefined;
  }
  if (current === kept || current !== CHAT_BOX_FALLBACK_AGENT) return undefined;
  const directory = info.location?.directory ?? info.directory;
  const agent = await readAgent(directory, kept);
  if (!agent) {
    log(`worker ${sessionID} stays on ${current}: its agent ${kept} is no longer available`);
    return undefined;
  }
  if (chatBoxShows(agent)) return undefined;
  await session.switchAgent({ sessionID, agent: kept });
  log(`worker ${sessionID} was moved to ${current} by a message typed in its tab; switched it back to ${kept}`);
  return kept;
}

export async function registerWorkerAgentKeeper({ context, store, readAgent, log = () => {} }) {
  const session = context?.session;
  if (typeof session?.hook !== 'function' || typeof session.switchAgent !== 'function' || typeof session.get !== 'function') {
    log('this host cannot keep a worker\'s agent when someone types in its tab');
    return async () => {};
  }
  let registration;
  try {
    registration = await session.hook('prompt', async input => {
      try {
        await keepWorkerAgent({ store, session, readAgent, sessionID: input?.sessionID, log });
      } catch (error) {
        log(`could not keep the agent of worker ${input?.sessionID}: ${error?.message ?? error}`);
      }
    });
  } catch (error) {
    log(`worker agent keeper was not registered: ${error?.message ?? error}`);
  }
  return async () => {
    try { await registration?.dispose?.(); } catch {}
  };
}

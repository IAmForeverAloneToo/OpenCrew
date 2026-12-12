// Reuse before rehire. A manager that gets a follow-up job (part B of the
// same investigation) tends to hire a fresh set of workers instead of giving
// the new task to the ones it already has. Every hire is a new OpenCode
// session that starts cold, and the old workers sit idle in the session
// list. So a hire is refused while one of the manager's own workers on the
// same agent and model is free: its turn is over, it has no unfinished
// tracked work and no mail waiting for it. The refusal names those workers;
// the manager assigns the work to them, or repeats the hire with
// fresh: true when the user wants fresh eyes or the role needs a clean
// context. Panel hires are the person's own choice and always pass fresh.
//
// Every check fails open: a worker whose state or model cannot be read is
// not offered, and an error never blocks a hire.

import { sessionState } from './manager-controls.js';

// Work that is still the worker's to do. submitted waits for the manager's
// review, not for the worker, so a worker with only submitted work is free.
const UNFINISHED = ['open', 'picked_up', 'blocked', 'changes_requested'];
const MAX_LISTED = 5;

function lastTurnEnded(info) {
  const idle = info?.time?.idle;
  const busy = info?.time?.busy ?? 0;
  // A worker that never finished a turn is still starting on its mission.
  return typeof idle === 'number' && Number.isFinite(idle) && idle > busy ? idle : null;
}

function modelKey(selection) {
  return selection?.providerID && selection?.id ? `${selection.providerID}/${selection.id}` : null;
}

function hasTable(db, name) {
  return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name));
}

// Free workers of `manager` that run `agent` on the same model as the hire
// would. `wanted` is the model selection the hire resolved to (as from the
// worker-model view); readModel reads a worker's.
export async function findReusableWorkers({ db, manager, agent, wanted, getSessionInfo, readModel, limit = MAX_LISTED }) {
  const want = modelKey(wanted);
  if (!want || !agent) return [];
  const rows = db.prepare(
    `SELECT session_id, name, role, hired_at FROM workers WHERE manager=? AND status='active' ORDER BY hired_at ASC, session_id ASC LIMIT 200`
  ).all(manager);
  if (!rows.length) return [];
  const withAssignments = hasTable(db, 'assignments');
  const free = [];
  for (const row of rows) {
    if (withAssignments && db.prepare(
      `SELECT 1 FROM assignments WHERE worker_session=? AND status IN (${UNFINISHED.map(s => `'${s}'`).join(',')}) LIMIT 1`
    ).get(row.session_id)) continue;
    let info = null;
    try { info = await getSessionInfo(row.session_id); } catch { continue; }
    if (!info || sessionState(info) !== 'idle' || info.agent !== agent) continue;
    const endedAt = lastTurnEnded(info);
    if (endedAt === null) continue;
    // Mail not yet delivered, or delivered after its last turn ended, means
    // the worker is about to start again.
    if (db.prepare(
      `SELECT 1 FROM mail WHERE to_session=? AND (status IN ('pending','delivering') OR (status='delivered' AND delivered_at>?)) LIMIT 1`
    ).get(row.session_id, endedAt)) continue;
    let model = null;
    try { model = modelKey(await readModel(info)); } catch { continue; }
    if (model !== want) continue;
    free.push({ sessionID: row.session_id, name: row.name, role: row.role, model });
    if (free.length >= limit) break;
  }
  return free;
}

export function reuseRefusalText(free, model) {
  const listed = free.map(w => `"${w.name}" (${w.sessionID}, role: ${String(w.role ?? '').replace(/\s+/g, ' ').slice(0, 120)})`).join('; ');
  return [
    `Not hired: you already have ${free.length === 1 ? 'a free worker' : 'free workers'} on ${model} with no unfinished work: ${listed}.`,
    'Give the new task to one of them with opencrew_assign (worker, text); it keeps what it learned and its prompt cache, and no new session is added.',
    'To ask several workers the same question, assign it to each of them.',
    'Hire anyway only when the user wants fresh eyes or the task needs a clean context: repeat the hire with fresh: true.',
    'No worker was created and no task was sent.',
  ].join(' ');
}

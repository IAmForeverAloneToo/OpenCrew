// Which OpenCrew tools a session sees.
//
// OpenCode sends every tool definition with every model request of every
// session. Most sessions never run a crew, so by default a session sees only
// the messaging tools and opencrew_hire; the rest appear once the session
// needs them (it hires a worker, is hired, receives a conversation turn or a
// dispatched request). A hidden tool stays registered: the panel and a call
// from an older transcript still work.
//
// A tool, once shown to a session, stays shown. A change to the tool list
// invalidates the provider's prompt cache for the whole context, so the list
// may only grow, a few times in a session's life, never flip back and forth.

const BASE = Object.freeze(['opencrew_list', 'opencrew_send', 'opencrew_ask', 'opencrew_converse',
  'opencrew_broadcast', 'opencrew_dispatch', 'opencrew_hire']);

// Each group: the tools it shows and the mailbox fact that unlocks it.
export const TOOL_GROUPS = Object.freeze([
  { id: 'conversation', tools: ['opencrew_reply', 'opencrew_final'],
    sql: 'SELECT 1 FROM conversations WHERE to_session=? LIMIT 1' },
  { id: 'answer', tools: ['opencrew_answer'],
    sql: 'SELECT 1 FROM request_items WHERE to_session=? LIMIT 1' },
  { id: 'collect', tools: ['opencrew_collect'],
    sql: 'SELECT 1 FROM request_dispatches WHERE from_session=? LIMIT 1' },
  { id: 'worker', tools: ['opencrew_report', 'opencrew_assignment', 'opencrew_assignments'],
    sql: `SELECT 1 FROM workers WHERE session_id=?1
          UNION ALL SELECT 1 FROM assignments WHERE worker_session=?1 LIMIT 1` },
  { id: 'manager', tools: ['opencrew_workers', 'opencrew_assign', 'opencrew_assignment', 'opencrew_assignments',
    'opencrew_set_model', 'opencrew_stop_worker', 'opencrew_fire', 'opencrew_goal', 'opencrew_queue', 'opencrew_budget'],
    sql: `SELECT 1 FROM workers WHERE manager=?1
          UNION ALL SELECT 1 FROM assignments WHERE manager_session=?1 LIMIT 1` },
  // Crew notes: a manager always; anyone else in the crew once its board has
  // a note or a task or message to it names the tool (the manager asked for
  // notes), so a crew that never uses notes carries no notes tool.
  { id: 'notes', tools: ['opencrew_notes'],
    sql: `WITH RECURSIVE up(s, d) AS (SELECT ?1, 0
            UNION SELECT w.manager, up.d + 1 FROM workers w JOIN up ON w.session_id = up.s WHERE w.status = 'active' AND up.d < 8)
          SELECT 1 WHERE EXISTS (SELECT 1 FROM workers WHERE manager = ?1)
            OR EXISTS (SELECT 1 FROM crew_notes WHERE board IN (SELECT s FROM up))
            OR EXISTS (SELECT 1 FROM assignment_attempts WHERE worker_session = ?1 AND text LIKE '%opencrew_notes%')
            OR EXISTS (SELECT 1 FROM mail WHERE to_session = ?1 AND text LIKE '%opencrew_notes%')` },
  // A review run needs two workers; until then the run tools are noise.
  { id: 'runs', tools: ['opencrew_run_start', 'opencrew_run', 'opencrew_runs'],
    sql: `SELECT 1 WHERE (SELECT COUNT(*) FROM workers WHERE manager=?1) >= 2
          OR EXISTS (SELECT 1 FROM crew_runs WHERE manager_session=?1)` },
]);

export const BASE_TOOLS = BASE;

// A worker that was not hired to lead a crew cannot hire (sub-crews.js), so
// opencrew_hire is left out of its requests. Hire creates the worker row (and
// a lead's crew_leads row) before the worker's first step, so this is decided
// once and never changes for the session.
const HIRE = 'opencrew_hire';
const NO_HIRE_SQL = `SELECT 1 FROM workers WHERE session_id=?1
  AND NOT EXISTS (SELECT 1 FROM crew_leads WHERE session_id=?1) LIMIT 1`;

// "auto" (default) shows each session the tools it needs; "all" shows every
// tool to every session, as earlier versions did. Unknown values mean "auto".
export function readToolVisibility(options) {
  return options?.toolVisibility === 'all' ? 'all' : 'auto';
}

/**
 * Returns hiddenFor(sessionID): the registered OpenCrew tool names that
 * session should not see at this step. Tools that no group names (new or
 * third-party additions) are always shown.
 */
export function createToolVisibility({ db, toolNames, mode = 'auto', log = () => {} }) {
  const registered = new Set(toolNames);
  if (mode === 'all') return { mode, hiddenFor: () => [], visibleFor: () => [...registered] };
  // Indexes for the two request lookups (additive; the tables already exist).
  try {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_request_items_to ON request_items(to_session);
      CREATE INDEX IF NOT EXISTS idx_request_dispatches_from ON request_dispatches(from_session)`);
  } catch (e) { log(`tool visibility indexes not created: ${e?.message ?? e}`); }
  const gated = new Set(TOOL_GROUPS.flatMap(group => group.tools));
  const queries = [];
  for (const group of TOOL_GROUPS) {
    try { queries.push({ group, stmt: db.prepare(group.sql) }); }
    // A group whose tables this mailbox lacks stays shown rather than lost.
    catch (e) { log(`tool group ${group.id} always shown: ${e?.message ?? e}`); queries.push({ group, stmt: null }); }
  }
  const unlocked = new Map(); // sessionID -> Set of group ids (only grows)
  let noHireStmt = null;
  try { noHireStmt = db.prepare(NO_HIRE_SQL); }
  catch (e) { log(`opencrew_hire stays shown to workers: ${e?.message ?? e}`); }
  const noHire = new Map(); // sessionID -> boolean, decided at the first step

  function hidesHire(sessionID) {
    if (!noHireStmt) return false;
    if (!noHire.has(sessionID)) {
      let hide = false;
      try { hide = noHireStmt.get(sessionID) !== undefined; }
      catch (e) { log(`opencrew_hire shown after a failed lookup: ${e?.message ?? e}`); }
      noHire.set(sessionID, hide);
    }
    return noHire.get(sessionID);
  }

  function groupsFor(sessionID) {
    let groups = unlocked.get(sessionID);
    if (!groups) unlocked.set(sessionID, groups = new Set());
    if (groups.size === queries.length) return groups;
    for (const { group, stmt } of queries) {
      if (groups.has(group.id)) continue;
      let open = stmt === null;
      if (!open) {
        try { open = stmt.get(sessionID) !== undefined; }
        catch (e) { open = true; log(`tool group ${group.id} shown after a failed lookup: ${e?.message ?? e}`); }
      }
      if (open) groups.add(group.id);
    }
    return groups;
  }

  function visibleFor(sessionID) {
    const visible = new Set([...registered].filter(name => !gated.has(name)));
    const groups = groupsFor(String(sessionID ?? ''));
    for (const group of TOOL_GROUPS) if (groups.has(group.id)) for (const name of group.tools) visible.add(name);
    if (hidesHire(String(sessionID ?? ''))) visible.delete(HIRE);
    return [...registered].filter(name => visible.has(name));
  }

  function hiddenFor(sessionID) {
    const visible = new Set(visibleFor(sessionID));
    return [...registered].filter(name => !visible.has(name));
  }

  return { mode, hiddenFor, visibleFor };
}

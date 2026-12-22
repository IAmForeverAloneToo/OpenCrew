// Which OpenCrew tools a session sees.
//
// OpenCode sends every tool definition with every model request of every
// session. A tool list that changes mid-session throws away the provider's
// prompt cache for the session's whole context: the next step writes it all
// again, at several times the price of reading it. Tool text that stays put
// is read from the cache for a small fraction of that.
//
// So by default ("auto") a session's list is settled at its first step from
// what it is: a hired worker gets the messaging, report and notes tools (a
// lead also the crew tools); any other session gets every tool a manager or a
// conversation partner may need, so hiring, being asked or conversing later
// changes nothing. Only a fact no profile foresaw (such as an assignment to a
// session that was never hired) still adds a group later.
//
// "lean" shows each session only what it needs right now and adds tools as
// it starts to need them: smaller requests for sessions that never run a
// crew, at the price of one full cache rewrite per group added. A hidden tool
// stays registered: the panel and a call from an older transcript still work.
//
// A tool, once shown to a session, stays shown, so the list never flips back.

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
  // The checklist belongs to a session that talks to the user; a worker
  // reports to its manager instead.
  { id: 'checklist', tools: ['opencrew_checklist'],
    sql: 'SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM workers WHERE session_id=?1)' },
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

// "auto" (default) settles each session's tools at its first step; "lean"
// adds tools as a session needs them; "all" shows every tool to every session,
// as earlier versions did. Unknown values mean "auto".
export function readToolVisibility(options) {
  return ['all', 'lean'].includes(options?.toolVisibility) ? options.toolVisibility : 'auto';
}

// The groups a session starts with in "auto" mode.
const WORKER_PROFILE = Object.freeze(['worker', 'notes']);
const LEAD_PROFILE = Object.freeze(['worker', 'notes', 'manager', 'runs']);
const SESSION_PROFILE = Object.freeze(['manager', 'notes', 'runs', 'conversation', 'answer', 'collect', 'checklist']);
const PROFILE_SQL = `SELECT EXISTS (SELECT 1 FROM workers WHERE session_id=?1) AS worker,
  EXISTS (SELECT 1 FROM crew_leads WHERE session_id=?1) AS lead`;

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
  let profileStmt = null;
  if (mode === 'auto') {
    try { profileStmt = db.prepare(PROFILE_SQL); }
    catch (e) { log(`tool profiles unavailable, adding tools as needed: ${e?.message ?? e}`); }
  }
  // Decided once, at the session's first step: hire writes the worker row (and
  // a lead's crew_leads row) before a worker's first step.
  function profileOf(sessionID) {
    if (!profileStmt || !sessionID) return [];
    try {
      const row = profileStmt.get(sessionID);
      if (row?.lead) return LEAD_PROFILE;
      if (row?.worker) return WORKER_PROFILE;
      return SESSION_PROFILE;
    } catch (e) {
      log(`tool profile lookup failed, adding tools as needed: ${e?.message ?? e}`);
      return [];
    }
  }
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
    if (!groups) unlocked.set(sessionID, groups = new Set(profileOf(sessionID)));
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

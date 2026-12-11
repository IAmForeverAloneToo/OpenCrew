'use strict';
// Window half of the read-only Session Crew panel. Plain DOM; every record
// string is assigned through textContent only. No markup parsing, no dynamic
// code, no links, and no action that writes. The panel displays this session's
// own workers at this project and can open a worker's native tab. It cannot
// assign, stop, review, approve or message anyone.
//
// Session Crew 0.4 views: Attention (default) and Active assignments read
// crewWorkPage, Runs reads crewRunPage, and Workers keeps the legacy roster
// (crewState) with its search and retired filter. Each view pages through its
// own cursor stack, resets it on any session, server, location or view change,
// and drops replies that belong to an older request. The only navigation is
// opening the native tab of a worker id the server returned for this project.
// Admission is only admission to a work queue, never execution, and a ready run
// is only ready for a decision, never accepted work or human approval.

const PLUGIN_ID = 'opencode-session-link.crew-panel';
const ANY_OBJECT = { type: 'object' };
const PAGE_LIMIT = 25;
const RUN_LIMIT = 10;
const VIEWS = ['attention', 'active', 'runs', 'workers'];

// Must stay identical to DEFINITION in crew-panel.js.
const DEFINITION = {
  id: PLUGIN_ID,
  methods: {
    crewState: {
      input: {
        type: 'object',
        properties: {
          manager: { type: 'string', minLength: 4, maxLength: 128 },
          q: { type: 'string', maxLength: 200 },
          limit: { type: 'number', minimum: 1, maximum: 100 },
          cursor: { type: 'string', minLength: 1, maxLength: 400 },
          all: { type: 'boolean' },
        },
        required: ['manager'],
        additionalProperties: false,
      },
      output: ANY_OBJECT,
    },
    crewWorkPage: {
      input: {
        type: 'object',
        properties: {
          manager: { type: 'string', minLength: 4, maxLength: 128 },
          view: { type: 'string', enum: ['attention', 'active'] },
          limit: { type: 'number', minimum: 1, maximum: 50 },
          cursor: { type: 'string', minLength: 1, maxLength: 400 },
        },
        required: ['manager'],
        additionalProperties: false,
      },
      output: ANY_OBJECT,
    },
    crewRunPage: {
      input: {
        type: 'object',
        properties: {
          manager: { type: 'string', minLength: 4, maxLength: 128 },
          limit: { type: 'number', minimum: 1, maximum: 10 },
          cursor: { type: 'string', minLength: 1, maxLength: 400 },
        },
        required: ['manager'],
        additionalProperties: false,
      },
      output: ANY_OBJECT,
    },
  },
  events: {},
};

function sdk() {
  for (const name of ['@opencode/plugin/gui', '@opencode/plugin/gui/main']) {
    try {
      const mod = require(name);
      if (mod && mod.Plugin && mod.Panel) return mod;
    } catch (error) { /* try next */ }
  }
  throw new Error('No window SDK exposing Plugin and Panel was provided');
}

function h(tag, props, children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (key === 'text') el.textContent = String(value);
    else if (key.startsWith('on')) el.addEventListener(key.slice(2).toLowerCase(), value);
    else el.setAttribute(key, String(value));
  }
  for (const child of children || []) el.appendChild(child);
  return el;
}

const MONO = 'font-family:monospace;font-size:12px;';
const BUTTON = 'font-family:monospace;font-size:12px;border:1px solid #888;border-radius:4px;padding:3px 8px;margin:2px 2px 2px 0;cursor:pointer;background:transparent;color:inherit';
const SELECTED_BUTTON = BUTTON + ';font-weight:600;background:color-mix(in srgb,currentColor 12%,transparent)';
const DISABLED_BUTTON = BUTTON + ';opacity:.48;cursor:default';
const INPUT = 'font-family:monospace;font-size:12px;border:1px solid #888;border-radius:4px;padding:3px 6px;margin:2px 4px 2px 0;background:transparent;color:inherit';
const MUTED = MONO + 'color:#666;';
const CELL = 'padding:2px 10px 2px 0;vertical-align:top;overflow-wrap:anywhere';
const CELL_NOWRAP = 'padding:2px 10px 2px 0;vertical-align:top;white-space:nowrap';
const CARD = 'box-sizing:border-box;min-width:0;padding:10px 12px;border:1px solid #8886;border-radius:8px;overflow-wrap:anywhere';
const CARD_HEAD = 'display:flex;align-items:baseline;justify-content:space-between;gap:4px 12px;flex-wrap:wrap;min-width:0';
const LABEL = 'margin:0;font-size:13px;line-height:1.35;font-weight:600';
const SMALL = 'font-size:12px;line-height:1.5';

const text = (value) => (value === null || value === undefined ? '-' : String(value));

function when(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    try { return new Date(value).toISOString(); } catch { return 'unknown'; }
  }
  if (typeof value === 'string' && value) return value;
  return '-';
}

function modelCell(model) {
  if (!model?.providerID || !model.id) return 'unknown';
  const marker = { session: 'session pin', agent: 'agent default', project: 'project default' }[model.source];
  return marker ? `${model.id} (${marker})` : model.id;
}

function effortCell(model) {
  return model?.effort || '-';
}

function assignmentCell(assignment) {
  if (!assignment) return 'none';
  if (assignment.unavailable) return 'unavailable';
  return `${text(assignment.id)} [${text(assignment.state)}]`;
}

function workCell(assignment) {
  if (!assignment || assignment.unavailable) return '-';
  return text(assignment.workState);
}

function admissionCell(assignment) {
  if (!assignment || assignment.unavailable) return '-';
  return text(assignment.admissionState);
}

// Attention reasons are shown as plain readable labels. An unknown value from
// a newer server is rendered verbatim as inert text, never reinterpreted.
const REASON_LABELS = {
  failed_delivery: 'failed delivery',
  blocked: 'blocked',
  changes_requested: 'changes requested',
  awaiting_review: 'awaiting review (not accepted work)',
  unconfirmed_delivery: 'unconfirmed delivery (missing or unverified admission record)',
};

function reasonCell(reason) {
  if (reason === null || reason === undefined) return '-';
  return Object.hasOwn(REASON_LABELS, reason) ? REASON_LABELS[reason] : (typeof reason === 'string' && reason ? reason : '-');
}

// A run's attention or ready state is a display label only. Ready is never
// presented as accepted work or human approval; every other state is shown
// verbatim, and nothing is ever displayed as completed unless the server
// literally returned that state.
function runStatusCell(status) {
  if (status === 'attention') return 'ATTENTION';
  if (status === 'ready_for_decision') return 'ready for decision (not accepted work, not human approval)';
  return text(status);
}

function clear(el) {
  while (el.children && el.children.length) el.removeChild(el.children[0]);
}

function setDisabled(button, disabled) {
  button.setAttribute('style', disabled ? DISABLED_BUTTON : BUTTON);
  if (disabled) button.setAttribute('disabled', 'disabled');
  else if (typeof button.removeAttribute === 'function') button.removeAttribute('disabled');
}

function table(rows) {
  const headers = ['Worker', 'Session', 'State', 'Background model', 'Background effort', 'Assignment', 'Work', 'Admission', 'Updated', 'Open'];
  const head = h('tr', {}, headers.map((label) => h('th', {
    scope: 'col', style: 'text-align:left;padding:2px 10px 2px 0;white-space:nowrap', text: label,
  })));
  const body = rows.map((row) => h('tr', { 'data-crew-worker': row.sessionID }, [
    h('td', { style: 'padding:2px 10px 2px 0;vertical-align:top;overflow-wrap:anywhere', text: `${row.name}${row.retired ? ' (retired)' : ''}` }),
    h('td', { style: 'padding:2px 10px 2px 0;vertical-align:top;overflow-wrap:anywhere', text: row.sessionID }),
    h('td', { style: 'padding:2px 10px 2px 0;vertical-align:top', text: row.state }),
    h('td', { style: 'padding:2px 10px 2px 0;vertical-align:top;overflow-wrap:anywhere', title: row.model?.providerID ?? '', text: modelCell(row.model) }),
    h('td', { style: 'padding:2px 10px 2px 0;vertical-align:top', text: effortCell(row.model) }),
    h('td', { style: 'padding:2px 10px 2px 0;vertical-align:top;overflow-wrap:anywhere', text: assignmentCell(row.assignment) }),
    h('td', { style: 'padding:2px 10px 2px 0;vertical-align:top', text: workCell(row.assignment) }),
    h('td', { style: 'padding:2px 10px 2px 0;vertical-align:top', text: admissionCell(row.assignment) }),
    h('td', { style: 'padding:2px 10px 2px 0;vertical-align:top;white-space:nowrap', text: when(row.assignment && row.assignment.updated) }),
    h('td', { style: 'padding:2px 10px 2px 0;vertical-align:top' }, [row.open]),
  ]));
  return h('table', { style: MONO + 'width:100%;border-collapse:collapse' }, [head, ...body]);
}

const WORK_GROUPS = [
  { id: 'review', title: 'Needs review', reasons: ['awaiting_review'] },
  { id: 'blocked', title: 'Blocked or delivery issues', reasons: ['blocked', 'failed_delivery', 'unconfirmed_delivery'] },
  { id: 'follow-up', title: 'Follow-up', reasons: [] },
];
const WORK_ACTION = {
  awaiting_review: ['Review the submission', 'Submitted does not mean accepted.'],
  blocked: ['Check the blocker', 'The worker reported a blocker.'],
  failed_delivery: ['Check failed delivery', 'Delivery is marked failed. Check before retrying.'],
  unconfirmed_delivery: ['Verify delivery', 'Check what reached the worker before resending.'],
  changes_requested: ['Follow up on changes', 'Changes were requested on this assignment.'],
};
const ASSIGNMENT_LABELS = {
  open: 'Assigned', picked_up: 'Picked up', blocked: 'Blocked',
  submitted: 'Submitted', changes_requested: 'Changes requested',
};

function workCard(row, makeOpen) {
  const action = Object.hasOwn(WORK_ACTION, row.reason) && WORK_ACTION[row.reason];
  const assignment = Object.hasOwn(ASSIGNMENT_LABELS, row.assignmentState) ? ASSIGNMENT_LABELS[row.assignmentState] : 'Check status';
  const waiting = row.assignmentState === 'open' && (row.admissionState === 'pending' ? ['Waiting for delivery', '']
    : row.admissionState === 'admitted' ? ['Waiting for pickup', 'The worker has not acknowledged this assignment.'] : null);
  const [headline, hint] = action || (row.reason ? ['Check status', 'See the recorded reason below.'] : waiting || [assignment, '']);
  // Delivery and worker reports are separate. A delivery concern can sort
  // the row without burying the recorded work state or implying verification.
  const deliveryIssue = row.reason === 'failed_delivery' || row.reason === 'unconfirmed_delivery';
  const recordedWork = !deliveryIssue ? null
    : row.workState === 'submitted' ? 'The current attempt is marked submitted.'
    : row.workState === 'blocked' ? 'The current attempt is marked blocked.'
    : row.assignmentState === 'blocked' && !row.workState ? 'Assignment marked blocked; the current attempt state is unknown.'
    : row.assignmentState === 'submitted' && !row.workState ? 'Assignment marked submitted; the current attempt state is unknown.'
    : null;
  const details = [
    ['Assignment ID', text(row.assignmentID)], ['Attempt ID', text(row.attemptID)],
    ['Worker session', text(row.workerID)], ['Worker state', text(row.workerState)],
    ['Assignment state', text(row.assignmentState)], ['Work state', text(row.workState)],
    ['Admission', text(row.admissionState)], ['Updated', when(row.updatedAt)], ['Reason', reasonCell(row.reason)],
  ];
  const list = details.flatMap(([label, value]) => [
    h('dt', { style: 'font-weight:600;margin-top:4px', text: label }),
    h('dd', { style: MONO + 'margin:0;overflow-wrap:anywhere;user-select:text', text: value }),
  ]);
  return h('article', { 'data-crew-assignment': text(row.assignmentID), 'data-crew-worker': text(row.workerID), style: CARD }, [
    h('div', { style: CARD_HEAD }, [
      h('h4', { style: LABEL, text: headline }),
      h('span', { style: SMALL, text: text(row.workerName) }),
    ]),
    ...(hint ? [h('p', { style: SMALL + 'margin:4px 0 0', text: hint })] : []),
    ...(recordedWork ? [h('p', { style: SMALL + 'margin:4px 0 0', text: recordedWork })] : []),
    ...((row.reason === 'awaiting_review' || row.workState === 'submitted') && row.assignmentID
      ? [h('p', { style: SMALL + 'margin:4px 0 0', text: 'Use the assignment ID below in the manager chat to read the report.' })] : []),
    h('div', { style: 'margin-top:6px;display:flex;align-items:baseline;gap:4px 12px;flex-wrap:wrap' }, [makeOpen(row)]),
    h('details', { 'data-crew-assignment-details': '', style: SMALL + 'margin-top:4px' }, [
      h('summary', { style: 'cursor:pointer;width:fit-content', text: 'Assignment details' }),
      h('dl', { style: 'margin:4px 0' }, list),
    ]),
  ]);
}

// Group this page only. Preserve the server's immutable cursor order within
// a group; do not claim a page count is the whole queue or make a second RPC.
function workCards(rows, makeOpen, view) {
  const groups = view === 'attention' ? WORK_GROUPS : [{ id: 'active', title: 'Active assignments' }];
  const buckets = new Map(groups.map(group => [group.id, []]));
  for (const row of rows) {
    const group = view === 'attention' ? groups.find(g => g.reasons.includes(row.reason))?.id ?? 'follow-up' : 'active';
    buckets.get(group).push(row);
  }
  return h('div', { style: 'display:grid;gap:12px;min-width:0' }, groups.flatMap(({ id, title }) => {
    const entries = buckets.get(id);
    if (!entries.length) return [];
    return [h('section', { 'data-crew-work-group': id, style: 'display:grid;gap:6px;min-width:0' }, [
      h('h3', { style: LABEL, text: `${title} (${entries.length})` }),
      ...entries.map(row => workCard(row, makeOpen)),
    ])];
  }));
}

// One run and its current slots. Step states are the run's last observation,
// never live execution, and are rendered verbatim.
function stepTable(steps, makeOpen) {
  const headers = ['Phase', 'Slot', 'Worker', 'Output', 'Generation', 'State', 'Assignment', 'Attempt', 'Work', 'Admission', 'Updated', 'Open'];
  const head = h('tr', {}, headers.map((label) => h('th', {
    scope: 'col', style: 'text-align:left;padding:2px 10px 2px 0;white-space:nowrap', text: label,
  })));
  const body = steps.map((step) => h('tr', { 'data-crew-worker': typeof step.worker === 'string' ? step.worker : '' }, [
    h('td', { style: CELL, text: text(step.phase) }),
    h('td', { style: CELL, text: text(step.slot) }),
    h('td', { style: CELL, text: text(step.worker) }),
    h('td', { style: CELL, text: text(step.output) }),
    h('td', { style: CELL, text: text(step.generation) }),
    h('td', { style: CELL, text: text(step.state) }),
    h('td', { style: CELL, text: text(step.assignmentID) }),
    h('td', { style: CELL, text: text(step.attemptID) }),
    h('td', { style: CELL, text: text(step.workState) }),
    h('td', { style: CELL, text: text(step.admissionState) }),
    h('td', { style: CELL_NOWRAP, text: when(step.updatedAt) }),
    h('td', { style: 'padding:2px 10px 2px 0;vertical-align:top' }, [makeOpen(step.worker)]),
  ]));
  return h('table', { style: MONO + 'width:100%;border-collapse:collapse' }, [head, ...body]);
}

function runCard(run, makeOpen) {
  const steps = Array.isArray(run.steps) ? run.steps : [];
  const children = [
    h('div', { style: MONO + 'font-weight:bold', text: `run ${text(run.runID)} [${runStatusCell(run.status)}]` }),
    h('div', { style: MUTED, text: `created ${when(run.createdAt)} / updated ${when(run.updatedAt)}` }),
  ];
  // A run whose steps are not visible (for example an attention run with an
  // out-of-scope worker) shows the run id and no worker ids at all.
  children.push(steps.length
    ? stepTable(steps, makeOpen)
    : h('div', { style: MUTED, text: 'No current steps are visible for this run.' }));
  return h('div', { 'data-crew-run': text(run.runID), style: 'margin:0 0 12px 0' }, children);
}

const gui = sdk();

module.exports.default = gui.Plugin.define({
  setup(ctx) {
    const tab = { id: 'main', title: 'Session Crew', closable: 'compact' };

    ctx.add(gui.Panel, {
      id: 'main',
      region: 'side',
      list: (input) => (input.open.includes('main') ? [tab] : []),
      render: (props) => {
        // Read the routed session where it is used: after a session switch the
        // same render receives the next session, and Refresh follows it.
        const currentScope = () => {
          const session = props.session;
          const manager = typeof session?.id === 'string' ? session.id : '';
          const server = session?.server;
          const serverID = typeof server?.id === 'string' ? server.id : '';
          const directory = typeof session?.location?.directory === 'string' ? session.location.directory : '';
          return { manager, server, serverID, directory, key: JSON.stringify([serverID, manager, directory]) };
        };

        let view = 'attention';
        let cursors = [null];
        let pageIndex = 0;
        let nextCursor = null;
        let loadedScope = '';
        let busy = false;
        let requestSeq = 0;
        // The query and retired filter actually applied to the current cursor
        // stack in the workers roster. Typing alone does not change it; Search,
        // Enter, Refresh or the checkbox change does, and always restarts from
        // page one. The other views never send a query.
        const applied = { q: '', all: false };

        const status = h('div', { 'data-crew-status': 'idle', style: MONO, text: 'loading attention ...' });
        const notes = h('div', { 'data-crew-notes': 'none', style: MUTED });
        const tableHost = h('div', { 'data-crew-rows': 'empty', style: 'margin:8px 0' });
        const search = h('input', {
          type: 'search', 'aria-label': 'Search workers by name or session id', placeholder: 'name or session id',
          'data-crew-search': 'input', style: INPUT + 'width:220px',
        });
        const includeRetired = h('input', {
          type: 'checkbox', 'aria-label': 'Include retired workers', 'data-crew-all': 'input',
          onchange: () => refilter(),
        });
        const searchButton = h('button', { type: 'button', style: BUTTON, text: 'Search', 'data-crew-action': 'search', onclick: () => refilter() });
        const refreshButton = h('button', { type: 'button', style: BUTTON, text: 'Refresh', 'data-crew-action': 'refresh', onclick: () => refilter() });
        const prevButton = h('button', { type: 'button', style: BUTTON, text: 'Previous', 'data-crew-action': 'previous', onclick: () => { if (pageIndex > 0) { pageIndex -= 1; void load(); } } });
        const nextButton = h('button', { type: 'button', style: BUTTON, text: 'Next', 'data-crew-action': 'next', onclick: () => { if (nextCursor) { cursors[pageIndex + 1] = nextCursor; pageIndex += 1; void load(); } } });
        const pageLabel = h('span', { 'data-crew-page': '1', style: MONO, text: 'Page 1' });

        const VIEW_TITLES = { attention: 'Attention', active: 'Active assignments', runs: 'Runs', workers: 'Workers (roster)' };
        const VIEW_HINTS = {
          attention: 'This page separates review, blockers and follow-up. Admission is only admission to a work queue, not execution. Read reports in the manager chat.',
          active: 'Active assignments (open, picked up, blocked, submitted, changes requested) in this project. Admission is only admission to a work queue, not execution. Read reports in the manager chat.',
          runs: "Runs recorded by the run controller. Step states are the run's last observation, not live execution. Ready for decision is not accepted work or human approval.",
          workers: 'Your workers in this project only. Model and effort describe background assignments. The prompt box in a worker tab can use a different selection. This panel is read-only.',
        };

        const subtitle = h('div', { style: MUTED, text: VIEW_HINTS.attention });
        const viewButtons = new Map(VIEWS.map((name) => [name, h('button', {
          type: 'button',
          style: BUTTON,
          text: VIEW_TITLES[name],
          'data-crew-view': name,
          'aria-pressed': name === view ? 'true' : 'false',
          onclick: () => switchView(name),
        })]));
        const workerControls = h('div', { 'data-crew-controls': 'hidden', style: 'display:none' }, [
          search, searchButton,
          h('label', { style: MONO }, [includeRetired, h('span', { text: ' include retired' })]),
        ]);

        const root = h('div', { 'data-crew-panel': 'rendered', 'data-crew-current-view': 'attention', style: 'padding:12px' }, [
          h('div', { style: MONO + 'font-weight:bold;font-size:14px', text: 'Session Crew (read-only)' }),
          subtitle,
          h('div', { style: 'margin:8px 0;display:flex;flex-wrap:wrap;align-items:center;gap:6px' },
            [...VIEWS.map((name) => viewButtons.get(name)), refreshButton]),
          workerControls,
          status, notes, tableHost,
          h('div', { style: 'margin-top:8px;display:flex;flex-wrap:wrap;align-items:center;gap:6px' }, [prevButton, nextButton, pageLabel]),
        ]);

        function applyViewChrome() {
          for (const name of VIEWS) {
            const selected = name === view;
            const button = viewButtons.get(name);
            button.setAttribute('aria-pressed', selected ? 'true' : 'false');
            button.setAttribute('style', selected ? SELECTED_BUTTON : BUTTON);
          }
          const roster = view === 'workers';
          workerControls.setAttribute('style', roster ? 'margin:8px 0' : 'display:none');
          workerControls.setAttribute('data-crew-controls', roster ? 'workers' : 'hidden');
          subtitle.textContent = VIEW_HINTS[view] ?? '';
          root.setAttribute('data-crew-current-view', view);
        }

        function resetPage() {
          cursors = [null];
          pageIndex = 0;
          nextCursor = null;
        }

        // Search and the retired filter belong to the workers roster only. In
        // the other views the shared Refresh control just restarts the current
        // view from page one; a typed roster query is never sent with them.
        function refilter() {
          if (view !== 'workers') {
            resetPage();
            void load();
            return;
          }
          applied.q = search.value.trim();
          applied.all = includeRetired.checked === true;
          resetPage();
          clear(tableHost);
          tableHost.setAttribute('data-crew-rows', 'empty');
          void load();
        }

        // A changed view starts a fresh page traversal and removes the rows
        // that belonged to the previous one, so a stale reply can never be
        // mistaken for a result of the new view.
        function switchView(name) {
          if (!VIEWS.includes(name)) return;
          view = name;
          resetPage();
          clear(tableHost);
          tableHost.setAttribute('data-crew-rows', 'empty');
          applyViewChrome();
          void load();
        }

        function setButtons() {
          setDisabled(prevButton, busy || pageIndex === 0);
          setDisabled(nextButton, busy || !nextCursor);
          setDisabled(searchButton, busy);
          setDisabled(refreshButton, busy);
          pageLabel.textContent = `Page ${pageIndex + 1}`;
          pageLabel.setAttribute('data-crew-page', String(pageIndex + 1));
        }

        function showFailure(message) {
          nextCursor = null;
          status.setAttribute('data-crew-status', 'failed');
          status.textContent = `RPC FAILED: ${message}`;
          clear(tableHost);
          tableHost.setAttribute('data-crew-rows', 'empty');
        }

        function openWorker(sessionID, scope) {
          if (typeof sessionID !== 'string' || !sessionID) { status.textContent = 'No worker session to open.'; return; }
          if (currentScope().key !== scope.key) { void load(); return; }
          try {
            ctx.tabs.open({ server: scope.serverID, id: sessionID }, { focus: true });
          } catch (error) {
            status.textContent = `Cannot open that worker: ${error && error.message ? error.message : String(error)}`;
          }
        }

        // Navigation only, to a worker id the server returned as verified in
        // this manager's project. The scope capture makes a button from an old
        // server or location unusable after a session switch.
        const openButton = (workerID, workerName, scope, label = 'Open') => h('button', {
          type: 'button', style: BUTTON,
          text: label,
          'aria-label': `Open worker ${text(workerName)} (${text(workerID)})`,
          'data-crew-open': typeof workerID === 'string' && workerID ? workerID : '',
          onclick: () => openWorker(workerID, scope),
        });

        function pageSummary(entries, cursor, scopeText) {
          if (view === 'workers') {
            return entries.length === 0
              ? (cursor ? 'No workers matched on this page; more rows may match.' : 'No workers matched in this view.')
              : `${entries.length} worker(s) shown. Scope: ${text(scopeText)}.`;
          }
          if (entries.length === 0) {
            // An empty page with a continuation is not a negative result.
            if (cursor) return `No ${view === 'runs' ? 'runs' : 'assignments'} matched on this page; more may match.`;
            if (view === 'attention') return 'No assignments need attention in this view.';
            if (view === 'active') return 'No active assignments in this view.';
            return 'No runs are visible in this view.';
          }
          if (view === 'attention') return `${entries.length} assignment(s) need attention on this page.`;
          return `${entries.length} ${view === 'runs' ? 'run' : 'active assignment'}(s) shown.`;
        }

        async function load() {
          const seq = ++requestSeq;
          const scope = currentScope();
          const { manager, server, serverID, directory } = scope;
          if (scope.key !== loadedScope) {
            loadedScope = scope.key;
            applied.q = '';
            applied.all = includeRetired.checked === true;
            resetPage();
            if (search.value) search.value = '';
            clear(tableHost);
            tableHost.setAttribute('data-crew-rows', 'empty');
          }
          if (!manager || !serverID || !directory.trim()) {
            busy = false;
            status.setAttribute('data-crew-status', 'idle');
            status.textContent = !manager ? 'No session is routed in this tab.'
              : !serverID ? 'The routed session has no server. Refresh after it connects.'
              : 'The session location is not available yet. Refresh after the session loads.';
            clear(tableHost);
            tableHost.setAttribute('data-crew-rows', 'empty');
            setButtons();
            return;
          }

          busy = true;
          setButtons();
          status.setAttribute('data-crew-status', 'loading');
          status.textContent = `loading ${view} ...`;
          notes.textContent = '';
          notes.setAttribute('data-crew-notes', 'none');
          try {
            const cursor = cursors[pageIndex];
            let methodName;
            let input;
            if (view === 'workers') {
              // Use the applied filter, never the live input: a typed query
              // that was not submitted must not be paired with a cursor.
              methodName = 'crewState';
              const q = applied.q;
              const all = applied.all;
              input = {
                manager,
                limit: PAGE_LIMIT,
                ...(q ? { q } : {}),
                ...(cursor ? { cursor } : {}),
                ...(all ? { all: true } : {}),
              };
            } else if (view === 'runs') {
              methodName = 'crewRunPage';
              input = { manager, limit: RUN_LIMIT, ...(cursor ? { cursor } : {}) };
            } else {
              methodName = 'crewWorkPage';
              input = { manager, view, limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) };
            }
            // The renderer-global client has no location for this tab. Use
            // the routed session's server and the SDK's per-call location;
            // the request body is still only the read-only selection above.
            const client = server.client;
            if (typeof client?.rpc !== 'function') throw new Error('The routed session server has no plugin RPC client.');
            const result = await client.rpc(DEFINITION)[methodName](input, { location: { directory } });
            // A newer load (view, search, filter, page or session change)
            // owns the panel now. Drop this reply instead of overwriting
            // newer state.
            if (seq !== requestSeq) return;
            if (currentScope().key !== scope.key) { void load(); return; }
            if (!result || result.status !== 'ok') {
              showFailure(`${text(result && result.status)}: ${text(result && result.reason)}`);
              return;
            }
            const entries = view === 'runs'
              ? (Array.isArray(result.runs) ? result.runs : [])
              : view === 'workers'
                ? (Array.isArray(result.workers) ? result.workers : [])
                : (Array.isArray(result.rows) ? result.rows : []);
            nextCursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null;
            status.setAttribute('data-crew-status', 'ok');
            status.textContent = pageSummary(entries, nextCursor, result.scope);
            const notesList = Array.isArray(result.notes) ? result.notes.filter(note => typeof note === 'string' && note) : [];
            notes.textContent = notesList.join(' | ');
            notes.setAttribute('data-crew-notes', notesList.length ? 'present' : 'none');
            clear(tableHost);
            tableHost.setAttribute('data-crew-rows', entries.length ? 'present' : 'empty');
            if (view === 'workers') {
              if (entries.length) {
                tableHost.appendChild(table(entries.map((row) => ({
                  ...row,
                  open: openButton(row.sessionID, row.name, scope),
                }))));
              }
            } else if (view === 'runs') {
              for (const run of entries) {
                tableHost.appendChild(runCard(run, (workerID) => openButton(workerID, workerID, scope)));
              }
            } else if (entries.length) {
              tableHost.appendChild(workCards(entries, row => openButton(row.workerID, row.workerName, scope, 'Open worker'), view));
            }
          } catch (error) {
            if (seq !== requestSeq) return;
            if (currentScope().key !== scope.key) { void load(); return; }
            const detail = error && error.type ? `${error.type}: ${text(error && error.message)}` : text(error && error.message ? error.message : error);
            showFailure(detail);
          } finally {
            if (seq === requestSeq) {
              busy = false;
              setButtons();
            }
          }
        }

        if (typeof search.addEventListener === 'function') {
          search.addEventListener('keydown', (event) => {
            if (event && event.key === 'Enter') refilter();
          });
        }

        applyViewChrome();
        void load();
        return root;
      },
    });

    const openPanel = () => {
      const session = ctx.sessions.current();
      if (session) ctx.layout.open(`${ctx.id}:main`, session);
    };
    ctx.add(gui.Command, { id: 'open', title: 'Session Crew: open panel', keywords: 'session crew workers', run: openPanel });
    ctx.add(gui.MenuItem, { menu: 'session.panel', id: 'open', title: 'Session Crew', run: openPanel });
  },
});

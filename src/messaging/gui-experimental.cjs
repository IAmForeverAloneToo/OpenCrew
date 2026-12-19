'use strict';
// Window half of the OpenCrew panel: a live view of the routed session's crew
// with the actions a manager takes on it.
//
// Live without polling the model: the panel reads one crewOverview snapshot,
// then refetches only when the server emits its changed event (a mailbox
// write from any OpenCode window, a worker turn starting or ending, or a panel
// action). A slow safety refresh covers a dropped event connection. None of
// this runs a model turn or costs tokens.
//
// It follows the routed session: switching to another session tab reloads the
// panel for that session at once and drops any reply that belongs to the old
// one. All record text is assigned through textContent; nothing is parsed as
// markup. Actions go through crewAct, which runs the manager's own OpenCrew
// tools as that manager with all of their checks.
//
// The Notes view reads the crew's shared notes board (crewNotes): search,
// filter by kind, add or retract a note, and export the board as Markdown.

const PLUGIN_ID = 'opencrew.crew-panel';
const ANY_OBJECT = { type: 'object' };
const VIEWS = ['crew', 'plan', 'notes', 'runs'];
const VIEW_LABELS = { crew: 'Crew', plan: 'Plan', notes: 'Notes', runs: 'Runs' };
const RUN_LIMIT = 10;
const DEBOUNCE_MS = 150;
const SEARCH_DEBOUNCE_MS = 300;
const EVIDENCE_PREVIEW = 400;
const SAFETY_REFRESH_MS = 30_000;
const WATCH_MS = 1_000;
const CLOCK_MS = 15_000;
// Every status animation period (1 s, 2 s, 2.4 s) and Kit's (0.6 s, 0.8 s,
// 2 s) divides this, so a mark drawn now picks up its animation where the one
// it replaced had got to.
const MOTION_CYCLE_MS = 60_000;
const MENU_ICON = 'checklist';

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
    crewOverview: {
      input: {
        type: 'object',
        properties: {
          manager: { type: 'string', minLength: 4, maxLength: 128 },
          retired: { type: 'boolean' },
        },
        required: ['manager'],
        additionalProperties: false,
      },
      output: ANY_OBJECT,
    },
    crewNotes: {
      input: {
        type: 'object',
        properties: {
          manager: { type: 'string', minLength: 4, maxLength: 128 },
          q: { type: 'string', maxLength: 200 },
          kind: { type: 'string', enum: ['finding', 'lead', 'ruled_out', 'question'] },
          all: { type: 'boolean' },
          cursor: { type: 'string', minLength: 1, maxLength: 20 },
          markdown: { type: 'boolean' },
        },
        required: ['manager'],
        additionalProperties: false,
      },
      output: ANY_OBJECT,
    },
    crewAct: {
      input: {
        type: 'object',
        properties: {
          manager: { type: 'string', minLength: 4, maxLength: 128 },
          action: { type: 'string', enum: ['hire', 'assign', 'retry', 'handoff', 'review', 'close', 'stop', 'fire',
            'goal_create', 'goal_update', 'queue_add', 'queue_cancel', 'queue_pause', 'queue_resume', 'budget_set', 'budget_remove',
            'note_post', 'note_retract'] },
          requestID: { type: 'string', minLength: 8, maxLength: 80 },
          worker: { type: 'string', minLength: 1, maxLength: 128 },
          name: { type: 'string', maxLength: 100 },
          role: { type: 'string', maxLength: 500 },
          text: { type: 'string', maxLength: 20000 },
          model: { type: 'string', maxLength: 200 },
          tier: { type: 'string', enum: ['light', 'standard', 'strong'] },
          assignmentID: { type: 'string', minLength: 1, maxLength: 200 },
          attemptID: { type: 'string', minLength: 1, maxLength: 200 },
          reason: { type: 'string', maxLength: 2000 },
          decision: { type: 'string', enum: ['accepted', 'changes_requested'] },
          title: { type: 'string', maxLength: 200 },
          goalID: { type: 'string', minLength: 1, maxLength: 200 },
          parentGoal: { type: 'string', minLength: 1, maxLength: 200 },
          status: { type: 'string', enum: ['active', 'done', 'dropped'] },
          itemID: { type: 'string', minLength: 1, maxLength: 200 },
          every: { type: 'string', maxLength: 20 },
          priority: { type: 'number', minimum: -100, maximum: 100 },
          scope: { type: 'string', enum: ['each', 'worker', 'crew'] },
          limitUsd: { type: 'number', minimum: 0.01, maximum: 1000000 },
          period: { type: 'string', enum: ['monthly', 'total'] },
          evidence: { type: 'string', maxLength: 2000 },
          source: { type: 'string', maxLength: 300 },
          confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
          noteKind: { type: 'string', enum: ['finding', 'lead', 'ruled_out', 'question'] },
          noteID: { type: 'string', minLength: 6, maxLength: 40 },
        },
        required: ['manager', 'action', 'requestID'],
        additionalProperties: false,
      },
      output: ANY_OBJECT,
    },
  },
  events: {
    changed: {
      schema: {
        type: 'object',
        properties: {
          reason: { type: 'string', maxLength: 40 },
          at: { type: 'number' },
        },
        required: ['reason', 'at'],
        additionalProperties: false,
      },
    },
  },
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

// Solid is shared with plugin windows by the desktop app. When it is there,
// an effect follows the routed session the moment it changes; without it a
// one-second local check does the same job.
function optionalSolid() {
  try {
    const solid = require('solid-js');
    return solid && typeof solid.createEffect === 'function' ? solid : null;
  } catch (error) {
    return null;
  }
}

// ---- DOM helpers ---------------------------------------------------------

function h(tag, props, children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'text') el.textContent = String(value);
    else if (key === 'cls') el.setAttribute('class', String(value));
    else if (key.startsWith('on')) el.addEventListener(key.slice(2).toLowerCase(), value);
    else el.setAttribute(key, String(value));
  }
  for (const child of children || []) if (child) el.appendChild(child);
  return el;
}

function clear(el) {
  while (el.children && el.children.length) el.removeChild(el.children[0]);
}

function setDisabled(el, disabled) {
  if (disabled) el.setAttribute('disabled', 'disabled');
  else if (typeof el.removeAttribute === 'function') el.removeAttribute('disabled');
}

const text = (value) => (value === null || value === undefined ? '-' : String(value));

function ago(ms, now) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  const d = Math.max(0, now - ms);
  if (d < 45_000) return 'just now';
  if (d < 3_600_000) return `${Math.max(1, Math.round(d / 60_000))}m ago`;
  if (d < 86_400_000) return `${Math.round(d / 3_600_000)}h ago`;
  return `${Math.round(d / 86_400_000)}d ago`;
}

function span(ms, now) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  const d = Math.max(0, now - ms);
  if (d < 60_000) return '<1m';
  if (d < 3_600_000) return `${Math.round(d / 60_000)}m`;
  if (d < 86_400_000) return `${Math.round(d / 3_600_000)}h`;
  return `${Math.round(d / 86_400_000)}d`;
}

function capitalize(value) {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

function newRequestID() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return `ui_${crypto.randomUUID().replace(/-/g, '')}`;
  } catch (error) { /* fall through */ }
  return `ui_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function sameDirectory(a, b) {
  const norm = (value) => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

// ---- styles ----------------------------------------------------------------

const CSS = `
.ocw{--oc-line:color-mix(in srgb,currentColor 14%,transparent);--oc-soft:color-mix(in srgb,currentColor 6%,transparent);--oc-mute:color-mix(in srgb,currentColor 62%,transparent);
  --oc-green:#2f9e5f;--oc-amber:#c98a12;--oc-red:#d0453f;--oc-blue:#3b7ddd;--oc-gray:color-mix(in srgb,currentColor 45%,transparent);
  font-size:13px;line-height:1.45;padding:12px 12px 20px;display:grid;gap:10px;align-content:start;min-width:0;box-sizing:border-box;
  height:100%;min-height:0;flex:1 1 auto;overflow-y:auto;overscroll-behavior:contain}
.ocw *{box-sizing:border-box}
.ocw{padding-top:0}
.ocw-top{position:sticky;top:0;z-index:2;display:grid;gap:8px;padding-top:12px;padding-bottom:8px;margin:0 -12px;padding-left:12px;padding-right:12px;
  background:var(--ocw-bg,Canvas);border-bottom:1px solid var(--oc-line)}
.ocw-crewbar{display:grid;gap:6px}
.ocw-crewbar[hidden],.ocw-tab[hidden],.ocw-searchrow input[hidden]{display:none}
.ocw-hirehost{margin-left:auto}
.ocw-searchrow{display:flex;gap:6px;align-items:center}
.ocw-searchrow input[type=search]{flex:1 1 auto;min-width:0;border:1px solid var(--oc-line);border-radius:6px;padding:4px 7px;background:transparent}
button.ocw-chip{border:1px solid transparent;cursor:pointer}
button.ocw-chip:hover{border-color:var(--oc-line)}
button.ocw-chip[aria-pressed=true]{border-color:currentColor;font-weight:600}
button.ocw-chip:focus-visible,.ocw-rowhead:focus-visible,.ocw-group-head:focus-visible{outline:2px solid var(--oc-blue);outline-offset:1px}
.ocw-group-head{display:flex;align-items:center;gap:6px;background:none;border:0;padding:2px 0;cursor:pointer;color:var(--oc-mute);text-align:left}
.ocw-group-head>.ocw-section-title{margin:0}
.ocw-caret{width:10px;font-size:10px}
.ocw-group{border:1px solid var(--oc-line);border-radius:9px;overflow:hidden;display:grid}
.ocw-group>.ocw-card{border:0;border-radius:0;padding:0;gap:0}
.ocw-group>.ocw-card+.ocw-card{border-top:1px solid var(--oc-line)}
.ocw-group>.ocw-card[data-needs]{border-left:0;box-shadow:inset 3px 0 0 var(--oc-amber)}
.ocw-group>.ocw-card[data-needs=delivery]{box-shadow:inset 3px 0 0 var(--oc-red)}
.ocw-rowhead{display:grid;grid-template-columns:12px minmax(0,7.5em) auto minmax(0,1fr) auto;align-items:center;gap:8px;width:100%;min-height:40px;
  padding:6px 11px;background:none;border:0;cursor:pointer;text-align:left}
.ocw-rowhead:hover{background:var(--oc-soft)}
.ocw-card[data-open=true]>.ocw-rowhead{background:var(--oc-soft)}
.ocw-rowname{font-weight:650;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ocw-rowtask{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--oc-mute);font-size:12px}
.ocw-rowago{font-size:11px;color:var(--oc-mute);white-space:nowrap}
.ocw-rowhead>.ocw-badge{white-space:nowrap}
.ocw-rowbody{display:grid;gap:7px;padding:8px 11px 10px;min-width:0;overflow-wrap:anywhere}
.ocw-rowbody>.ocw-task>.ocw-row:first-child{display:none}
.ocw{container-type:inline-size}
@container (max-width:460px){
  .ocw-rowhead{grid-template-columns:12px minmax(0,1fr) auto auto;row-gap:2px}
  .ocw-rowhead>.ocw-badge{grid-row:1;grid-column:3}
  .ocw-rowago{grid-row:1;grid-column:4}
  .ocw-rowtask{grid-row:2;grid-column:2/-1}
}
.ocw>div:empty{display:none}
.ocw button,.ocw input,.ocw textarea,.ocw select{font:inherit;color:inherit}
.ocw-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.ocw-title{font-size:14px;font-weight:650;margin:0;letter-spacing:.01em}
.ocw-live{display:flex;align-items:center;gap:6px;color:var(--oc-mute);font-size:12px;white-space:nowrap}
.ocw-dot{width:8px;height:8px;border-radius:50%;background:var(--oc-gray);flex:none;display:inline-block}
.ocw-dot[data-tone=green]{background:var(--oc-green);box-shadow:0 0 0 3px color-mix(in srgb,var(--oc-green) 22%,transparent)}
.ocw-dot[data-tone=amber]{background:var(--oc-amber)}.ocw-dot[data-tone=red]{background:var(--oc-red)}.ocw-dot[data-tone=blue]{background:var(--oc-blue)}
/* Status motion. Working spins like OpenCode's busy mark: a 3 by 3 grid of
   dots with a lit hand stepping round it. With the manager and queued pulse
   softly; needs you sends out a slow ring until the row is opened. Everything
   else stands still, so motion always means something. --ocw-sync starts each
   animation on the wall clock, so a redraw continues it instead of restarting. */
.ocw-dot[data-motion]{position:relative;justify-self:center}
.ocw-dot[data-motion=spin]{width:12px;height:12px;border-radius:0;box-shadow:none;color:var(--oc-green);
  background:color-mix(in srgb,currentColor 38%,transparent);
  -webkit-mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'%3E%3Ccircle cx='2' cy='2' r='1.45'/%3E%3Ccircle cx='6' cy='2' r='1.45'/%3E%3Ccircle cx='10' cy='2' r='1.45'/%3E%3Ccircle cx='2' cy='6' r='1.45'/%3E%3Ccircle cx='6' cy='6' r='1.45'/%3E%3Ccircle cx='10' cy='6' r='1.45'/%3E%3Ccircle cx='2' cy='10' r='1.45'/%3E%3Ccircle cx='6' cy='10' r='1.45'/%3E%3Ccircle cx='10' cy='10' r='1.45'/%3E%3C/svg%3E") center/100% 100% no-repeat;mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'%3E%3Ccircle cx='2' cy='2' r='1.45'/%3E%3Ccircle cx='6' cy='2' r='1.45'/%3E%3Ccircle cx='10' cy='2' r='1.45'/%3E%3Ccircle cx='2' cy='6' r='1.45'/%3E%3Ccircle cx='6' cy='6' r='1.45'/%3E%3Ccircle cx='10' cy='6' r='1.45'/%3E%3Ccircle cx='2' cy='10' r='1.45'/%3E%3Ccircle cx='6' cy='10' r='1.45'/%3E%3Ccircle cx='10' cy='10' r='1.45'/%3E%3C/svg%3E") center/100% 100% no-repeat}
.ocw-dot[data-motion=spin]::before{content:'';position:absolute;inset:-25%;
  background:radial-gradient(circle,currentColor 0 1.6px,transparent 1.7px),conic-gradient(from -22.5deg,currentColor 0 45deg,transparent 45deg 270deg,
  color-mix(in srgb,currentColor 45%,transparent) 270deg 315deg,color-mix(in srgb,currentColor 75%,transparent) 315deg);
  animation:ocw-spin 1s steps(8) infinite;animation-delay:var(--ocw-sync,0s)}
.ocw-dot[data-motion=pulse]{box-shadow:none;animation:ocw-pulse 2s ease-in-out infinite;animation-delay:var(--ocw-sync,0s)}
.ocw-dot[data-motion=attention]::after{content:'';position:absolute;inset:0;border-radius:50%;background:inherit;
  animation:ocw-ring 2.4s ease-out infinite;animation-delay:var(--ocw-sync,0s)}
@keyframes ocw-spin{to{transform:rotate(1turn)}}
@keyframes ocw-pulse{0%,100%{opacity:.4}50%{opacity:1}}
@keyframes ocw-ring{0%{transform:scale(1);opacity:.6}70%,100%{transform:scale(2.6);opacity:0}}
/* Reduced motion: the system setting, unless OpenCode's own motion setting
   (copied onto .ocw as data-host-motion) says full; or OpenCode's own. */
@media (prefers-reduced-motion:reduce){.ocw:not([data-host-motion=full]) .ocw-dot[data-motion],.ocw:not([data-host-motion=full]) .ocw-dot[data-motion]::before,
  .ocw:not([data-host-motion=full]) .ocw-dot[data-motion]::after{animation:none}}
.ocw[data-host-motion=reduce] .ocw-dot[data-motion],.ocw[data-host-motion=reduce] .ocw-dot[data-motion]::before,.ocw[data-host-motion=reduce] .ocw-dot[data-motion]::after{animation:none}
.ocw-tabs{display:flex;gap:2px;border-bottom:1px solid var(--oc-line)}
.ocw-tab{background:none;border:0;border-bottom:2px solid transparent;padding:5px 10px 6px;cursor:pointer;color:var(--oc-mute);font-weight:550}
.ocw-tab[aria-pressed=true]{color:inherit;border-bottom-color:currentColor}
.ocw-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.ocw-chips{display:flex;gap:6px;flex-wrap:wrap}
.ocw-chip{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;background:var(--oc-soft);font-size:12px;white-space:nowrap}
.ocw-chip[data-tone=amber]{background:color-mix(in srgb,var(--oc-amber) 18%,transparent)}
.ocw-btn{border:1px solid var(--oc-line);background:var(--oc-soft);border-radius:6px;padding:3px 10px;cursor:pointer;white-space:nowrap}
.ocw-btn:hover{background:color-mix(in srgb,currentColor 11%,transparent)}
.ocw-btn:focus-visible,.ocw-tab:focus-visible,.ocw-icon:focus-visible{outline:2px solid var(--oc-blue);outline-offset:1px}
.ocw-btn[disabled]{opacity:.5;cursor:default}
.ocw-btn[data-kind=primary]{background:var(--oc-blue);border-color:var(--oc-blue);color:#fff}
.ocw-btn[data-kind=danger]{color:var(--oc-red);border-color:color-mix(in srgb,var(--oc-red) 45%,transparent);background:transparent}
.ocw-btn[data-kind=ghost]{background:transparent;border-color:transparent;color:var(--oc-mute)}
.ocw-icon{background:none;border:0;padding:2px 4px;border-radius:4px;cursor:pointer;color:var(--oc-mute);font-size:14px;line-height:1}
.ocw-icon:hover{background:var(--oc-soft);color:inherit}
.ocw-notice{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:7px 10px;border-radius:7px;font-size:12px;overflow-wrap:anywhere}
.ocw-notice[data-tone=ok]{background:color-mix(in srgb,var(--oc-green) 14%,transparent)}
.ocw-notice[data-tone=error]{background:color-mix(in srgb,var(--oc-red) 14%,transparent)}
.ocw-section{display:grid;gap:8px;min-width:0}
.ocw-section-title{margin:6px 0 0;font-size:11px;font-weight:650;letter-spacing:.06em;text-transform:uppercase;color:var(--oc-mute)}
.ocw-card{border:1px solid var(--oc-line);border-radius:9px;padding:10px 11px;display:grid;gap:7px;min-width:0;overflow-wrap:anywhere}
.ocw-card[data-needs]{border-left:3px solid var(--oc-amber)}
.ocw-card[data-needs=delivery]{border-left-color:var(--oc-red)}
.ocw-card[data-retired]{opacity:.65}
.ocw-row{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.ocw-name{display:flex;align-items:center;gap:7px;font-weight:650;min-width:0}
.ocw-name>span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ocw-state{font-size:12px;color:var(--oc-mute);white-space:nowrap}
.ocw-role{font-size:12px;color:var(--oc-mute);margin-top:-4px}
.ocw-task{background:var(--oc-soft);border-radius:7px;padding:7px 9px;display:grid;gap:3px}
.ocw-badge{display:inline-block;font-size:11px;font-weight:650;padding:1px 7px;border-radius:999px;background:color-mix(in srgb,currentColor 10%,transparent);width:fit-content}
.ocw-badge[data-tone=green]{background:color-mix(in srgb,var(--oc-green) 20%,transparent)}
.ocw-badge[data-tone=amber]{background:color-mix(in srgb,var(--oc-amber) 22%,transparent)}
.ocw-badge[data-tone=red]{background:color-mix(in srgb,var(--oc-red) 20%,transparent)}
.ocw-badge[data-tone=blue]{background:color-mix(in srgb,var(--oc-blue) 20%,transparent)}
.ocw-summary{font-weight:550}
.ocw-meta{font-size:12px;color:var(--oc-mute)}
.ocw-warn{font-size:12px;color:var(--oc-amber);font-weight:550}
.ocw-reply{border-left:2px solid var(--oc-line);padding:1px 0 1px 9px;font-size:12px}
.ocw-reply>div:first-child{color:var(--oc-mute)}
.ocw-actions{display:flex;flex-wrap:wrap;gap:5px;align-items:center}
.ocw-more{position:relative}
.ocw-more>summary{list-style:none;cursor:pointer;color:var(--oc-mute);padding:3px 8px;border-radius:6px}
.ocw-more>summary::-webkit-details-marker{display:none}
.ocw-more>summary:hover{background:var(--oc-soft);color:inherit}
.ocw-more[open]>div{display:flex;flex-wrap:wrap;gap:5px;margin-top:5px}
.ocw-form{display:grid;gap:6px;border:1px solid var(--oc-line);border-radius:8px;padding:9px;background:var(--oc-soft)}
.ocw-form label{display:grid;gap:3px;font-size:12px;color:var(--oc-mute)}
.ocw-form input,.ocw-form textarea,.ocw-form select{border:1px solid var(--oc-line);border-radius:6px;padding:5px 7px;background:transparent;width:100%;min-width:0}
.ocw-form textarea{min-height:72px;resize:vertical}
.ocw-form-title{font-weight:650;font-size:12px}
.ocw-empty{color:var(--oc-mute);text-align:center;padding:18px 8px;border:1px dashed var(--oc-line);border-radius:9px;display:grid;gap:8px;justify-items:center}
.ocw-notes{font-size:12px;color:var(--oc-mute)}
.ocw-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;color:var(--oc-mute)}
.ocw-foot label{display:flex;align-items:center;gap:5px;cursor:pointer}
.ocw-ids{font-family:ui-monospace,monospace;font-size:11px;color:var(--oc-mute);user-select:text}
.ocw-tasks{margin:2px 0 0;padding-left:16px;display:grid;gap:3px}
.ocw-tasks .ocw-badge{margin-right:6px}
.ocw-run{border:1px solid var(--oc-line);border-radius:9px;padding:10px 11px;display:grid;gap:6px;overflow-x:auto}
.ocw-run table{border-collapse:collapse;font-size:12px;width:100%}
.ocw-run th{text-align:left;color:var(--oc-mute);font-weight:550;padding:2px 8px 2px 0;white-space:nowrap}
.ocw-run td{padding:2px 8px 2px 0;vertical-align:top;overflow-wrap:anywhere}
.ocw-meter{height:4px;border-radius:2px;background:var(--oc-soft);overflow:hidden}
.ocw-meter>span{display:block;height:100%;background:var(--oc-green)}
.ocw-meter[data-tone=amber]>span{background:var(--oc-amber)}.ocw-meter[data-tone=red]>span{background:var(--oc-red)}
.ocw-goal{display:grid;gap:3px;padding:6px 9px;border:1px solid var(--oc-line);border-radius:8px}
.ocw-goal[data-depth="1"]{margin-left:14px}.ocw-goal[data-depth="2"]{margin-left:28px}
.ocw-job{display:flex;gap:7px;align-items:baseline;font-size:12px;min-width:0}
.ocw-job>span:nth-child(2){overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1}
.ocw-job>.ocw-mini-row{flex:none}
.ocw-sec-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:6px}
.ocw-sec-head>.ocw-section-title{margin:0}
.ocw-mini-row{display:flex;gap:4px;flex-wrap:wrap;align-items:center}
.ocw-mini{border:1px solid var(--oc-line);background:transparent;border-radius:5px;padding:0 7px;font-size:11px;line-height:18px;cursor:pointer;color:var(--oc-mute);white-space:nowrap}
.ocw-mini:hover{background:var(--oc-soft);color:inherit}
.ocw-mini:focus-visible{outline:2px solid var(--oc-blue);outline-offset:1px}
.ocw-mini[data-kind=primary]{color:var(--oc-blue);border-color:color-mix(in srgb,var(--oc-blue) 45%,transparent)}
.ocw-mini[data-kind=danger]{color:var(--oc-red);border-color:color-mix(in srgb,var(--oc-red) 40%,transparent)}
.ocw-mini[disabled]{opacity:.5;cursor:default}
.ocw-goal>.ocw-row>.ocw-summary{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ocw-budget{display:grid;gap:3px;padding:6px 9px;border:1px solid var(--oc-line);border-radius:8px}
.ocw-form-row{display:grid;grid-template-columns:1fr 1fr;gap:6px}
.ocw-sub{display:grid;gap:4px;border-left:2px solid var(--oc-line);padding:1px 0 1px 9px;min-width:0}
.ocw-sub-row{display:grid;gap:2px;min-width:0}
.ocw-sub-row>.ocw-row{font-size:12px}
.ocw-sub-row .ocw-name{font-weight:600}
.ocw-sub-task{display:flex;gap:6px;align-items:baseline;font-size:12px;min-width:0}
.ocw-sub-task>.ocw-badge{flex:none;white-space:nowrap}
.ocw-sub-task>span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.ocw-notebar{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.ocw-notebar[hidden]{display:none}
.ocw-notebar input[type=search],.ocw-notebar select{border:1px solid var(--oc-line);border-radius:6px;padding:4px 7px;background:transparent;min-width:0}
.ocw-notebar input[type=search]{flex:1 1 140px}
.ocw-notebar label{display:flex;align-items:center;gap:4px;font-size:12px;color:var(--oc-mute);cursor:pointer}
.ocw-note[data-status]{opacity:.62}
.ocw-evidence{margin:0;padding:6px 8px;border-radius:6px;background:var(--oc-soft);font-family:ui-monospace,monospace;font-size:11.5px;line-height:1.4;white-space:pre-wrap;overflow-wrap:anywhere;max-height:260px;overflow:auto;user-select:text}
.ocw-form textarea.ocw-export{min-height:220px;font-family:ui-monospace,monospace;font-size:11.5px}
@media (prefers-reduced-motion:no-preference){.ocw-card{transition:border-color .2s}}
`;

// ---- Kit, the crew cat -------------------------------------------------------
// The panel's mascot sits left of the title and follows the crew: it naps when
// all is quiet, types on its laptop while the crew works, raises a paw when a
// worker needs the person, and jumps when a report has just been accepted.
// Each mood is two frames of a 22 by 22 pixel grid (rows below 19 are empty),
// frame A on the left of each line and frame B on the right; a letter is a
// colour and a dot is clear. Shown at 2x, so 44 px, with crisp pixels.
const KIT_COLORS = {
  k: '#1b1e24', c: '#a9b8cc', C: '#7f91a8', w: '#f2f4f7', v: '#dfe4eb', p: '#f7a8b8', n: '#e2788f',
  g: '#dfe4ea', K: '#6b7480', B: '#9fd0ff', N: '#1d2b45', e: '#5ef0b4', z: '#8b96a3', a: '#f0a020',
  1: '#3b7ddd', 2: '#2f9e5f', 3: '#e05a7a',
};
const KIT_MOODS = {
  idle: { seconds: 2, frames: `
    ......................  .................zzzz.
    .................zzzz.  ...................z..
    ...................z..  ..................z...
    ..................z...  ...............z.zzzz.
    .....k.........k.zzzz.  .....k.........k......
    ....kpk.......kpk.....  ....kpk.......kpk.....
    ....kppkkkkkkkppk.....  ....kppkkkkkkkppk.....
    ....kccccCCCccccCk....  ....kccccCCCccccCk....
    ....kcccccCcccccCk....  ....kcccccCcccccCk....
    ....kckkcccccckkCk....  ....kckkcccccckkCk....
    ....kpccccnncccpCk....  ....kpccccnncccpCk....
    ....kcccccccccccCk....  ....kcccccccccccCk....
    .....kkcccccccckk.....  .....kkcccccccckk.....
    .....kcwwwwwwwvCk.....  .....kcwwwwwwwvCk.....
    ....kccwwwwwwwvcCk....  ....kccwwwwwwwvcCk....
    ....kccwwwwwwwvcCk....  ....kccwwwwwwwvcCk....
    ....kcccwwwwwvccCk...C  ....kcccwwwwwvccCk...C
    ....kcwvckkkkcwvckCCC.  ....kcwvckkkkcwvckCCC.
    ....kkkkkkkkkkkkkk....  ....kkkkkkkkkkkkkk....
  ` },
  working: { seconds: 0.6, frames: `
    ......................  ......................
    ......................  ......................
    ......................  ......................
    ......................  ......................
    .....k.........k......  .....k.........k......
    ....kpk.......kpk.....  ....kpk.......kpk.....
    ....kppkkkkkkkppk.....  ....kppkkkkkkkppk.....
    ....kccccCCCccccCk....  ....kccccCCCccccCk....
    ....kcccccccccccCk....  ....kcccccCcccccCk....
    ....kcckkcccckkcCk....  ....kcckkcccckkcCk....
    ....kpccccnncccpCk....  ....kpccccnncccpCk....
    ....kcccccccccccCk....  ....kcccccccccccCk....
    .....kkcccccccckk.C...  .....kkcccccccckk.....
    .....kcwwwwwwwvCk..C..  .....kcwwwwwwwvCk....C
    ....kckkkkkkkkkkCk.C..  ....kckkkkkkkkkkCk..C.
    ....kCkgBBBNNNgkCk.C..  ....kCkgBBBNNNgkCk..C.
    ....kCkgeeeeNNgkckC...  ....kCkgeeeeeNgkckCC..
    ....kCkggggggggkCk....  ....kCkggggggggkCk....
    ...kgKgKgKgKgKgKgKk...  ...kgKgKgKgKgKgKgKk...
  ` },
  needs: { seconds: 0.6, frames: `
    ...................aa.  ...................aa.
    ...................aa.  ...................aa.
    ...................aa.  ...................aa.
    ......................  ......................
    .....k.........k...aa.  .....k.........k......
    ....kpk.......kpk.....  ....kpk.......kpk.....
    ....kppkkkkkkkppk.....  ....kppkkkkkkkppk.....
    ....kcckkcccckkcCk....  ....kcckkcccckkcCk....
    ....kcckkcccckkcCk....  ....kcckkcccckkcCk....
    ....kcccccccccccCk....  ....kcccccccccccCk....
    .cC.kpccccnncccpCk....  ....kpccccnncccpCk....
    .cC.kcccccnnccccCk....  cC..kcccccnnccccCk....
    ..C..kkcccccccckk.C...  cC...kkcccccccckk.C...
    ...C.kcwwwwwwwvCk..C..  ..CC.kcwwwwwwwvCk..C..
    ....kccwwwwwwwvcCk.C..  ....kccwwwwwwwvcCk.C..
    ....kccwwwwwwwvcCk.C..  ....kccwwwwwwwvcCk.C..
    ....kcccwwwwwvccckC...  ....kcccwwwwwvccckC...
    ....kcwvckkkkcwvCk....  ....kcwvckkkkcwvCk....
    ....kkkkkkkkkkkkkk....  ....kkkkkkkkkkkkkk....
  ` },
  celebrate: { seconds: 0.8, frames: `
    ...3......2...........  .............3........
    ....................a.  ..3..a................
    .1....................  .....k.........k...1..
    ......................  ....kpk.......kpk.....
    .....k.........k..2...  ....kppkkkkkkkppk.....
    ....kpk.......kpk.....  ....kccccCCCccccCk..a.
    ....kppkkkkkkkppk.....  ....kccckccccckcCk...2
    a...kccccCCCccccCk....  ....kcckckccckckCk....
    ....kccckccccckcCk...3  .2C.kpccccnncccpCk.cC.
    ....kcckckccckckCk....  .cC.kccccknnkcccCk.cC.
    .cC.kpccccnncccpCk.cC.  ..C..kkcccccccckk..C..
    .cC.kccccknnkcccCk.cC.  ...C.kcwwwwwwwvCk.C...
    ..C..kkcccccccckk..C..  ....kccwwwwwwwvcCk....
    ...C.kcwwwwwwwvCk.C...  ....kccwwwwwwwvcCk....
    ....kccwwwwwwwvcCk....  ....kcccwwwwwvccCk....
    ....kccwwwwwwwvcCk....  ....kcwvckkkkcwvCk....
    ....kcccwwwwwvccCk....  ....kkkkkkkkkkkkkk....
    ....kcwvckkkkcwvCk....  ......................
    ....kkkkkkkkkkkkkk....  ......................
  ` },
};
// How long Kit celebrates an accepted report. A whole number of jumps.
const KIT_CHEER_MS = 8_000;

// One frame as an SVG data URI: a path per colour, one run of pixels per step.
function kitImage(rows) {
  const paths = new Map();
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length;) {
      const ch = row[x];
      let end = x + 1;
      while (end < row.length && row[end] === ch) end += 1;
      if (ch !== '.') paths.set(ch, `${paths.get(ch) || ''}M${x} ${y}h${end - x}v1h-${end - x}z`);
      x = end;
    }
  });
  const body = [...paths].map(([ch, d]) => `<path fill='${KIT_COLORS[ch]}' d='${d}'/>`).join('');
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 22 22' shape-rendering='crispEdges'>${body}</svg>`;
  return `url("data:image/svg+xml,${svg.replace(/#/g, '%23').replace(/</g, '%3C').replace(/>/g, '%3E')}")`;
}

function kitFrames(text) {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => line.split(/\s+/));
  return [lines.map((pair) => pair[0]), lines.map((pair) => pair[1])];
}

// Frame A shows for the first half of each period and frame B for the second.
// Reduced motion stops on frame A, like the status marks stop.
const KIT_CSS = `
.ocw-brand{display:flex;align-items:center;gap:8px;min-width:0}
.ocw-brandtext{display:grid;min-width:0}
.ocw-say{font-size:12px;color:var(--oc-mute);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ocw-say:empty{display:none}
.ocw-kit[data-mood=needs]+.ocw-brandtext>.ocw-say{color:var(--oc-amber)}
.ocw-kit[data-mood=celebrate]+.ocw-brandtext>.ocw-say{color:var(--oc-green)}
.ocw-kit{position:relative;flex:none;width:44px;height:44px;margin:-4px 0 -6px -6px}
.ocw-kit::before{content:'';position:absolute;left:10px;top:40px;width:24px;height:2px;background:currentColor;opacity:.12}
.ocw-kit>span{position:absolute;inset:0;background:center/100% 100% no-repeat;image-rendering:pixelated;
  animation:ocw-kit-a var(--ocw-kit-t,2s) steps(1,end) infinite;animation-delay:var(--ocw-sync,0s)}
.ocw-kit>.ocw-kit-b{opacity:0;animation-name:ocw-kit-b}
@keyframes ocw-kit-a{0%{opacity:1}50%,100%{opacity:0}}
@keyframes ocw-kit-b{0%{opacity:0}50%,100%{opacity:1}}
@media (prefers-reduced-motion:reduce){.ocw:not([data-host-motion=full]) .ocw-kit>span{animation:none}}
.ocw[data-host-motion=reduce] .ocw-kit>span{animation:none}
${Object.entries(KIT_MOODS).map(([mood, { seconds, frames }]) => {
  const [a, b] = kitFrames(frames);
  return `.ocw-kit[data-mood=${mood}]{--ocw-kit-t:${seconds}s}\n`
    + `.ocw-kit[data-mood=${mood}]>.ocw-kit-a{background-image:${kitImage(a)}}\n`
    + `.ocw-kit[data-mood=${mood}]>.ocw-kit-b{background-image:${kitImage(b)}}`;
}).join('\n')}
`;

// ---- labels --------------------------------------------------------------

const STATE_LABELS = { running: 'Working', idle: 'Idle', archived: 'Archived', unknown: 'Unknown' };

// What a task is doing, in words. An unknown phase from a newer server is
// shown as "Check status", never guessed.
const PHASES = {
  queued: ['Waiting to be delivered', 'gray'],
  delivered: ['Delivered, not started yet', 'gray'],
  working: ['In progress', 'green'],
  review: ['Waiting for manager review', 'blue'],
  blocked: ['Blocked', 'amber'],
  changes: ['Changes requested', 'amber'],
  stalled: ['Stalled', 'amber'],
  undelivered: ['Could not be delivered', 'red'],
  done: ['Done', 'green'],
  closed: ['Closed', 'gray'],
};
const NEEDS_HINTS = {
  review: 'The manager was reminded but has not reviewed this report. Ask it to in its chat, or accept the work or ask for changes here.',
  blocked: 'The worker is stuck. Retry with clearer instructions, hand it to someone else, or close it.',
  changes: 'Send the worker a new attempt with what should change, or hand it off.',
  stalled: 'Retry, hand it off, close it, or keep waiting.',
  delivery: 'The task never reached the worker. Hand it off or close it.',
};
const REPLY_LABELS = { submitted: 'Report', blocked: 'Blocker', picked_up: 'Note' };
// A sub-crew worker's needs belong to its lead, so they are worded that way.
const LEAD_NEEDS = {
  review: 'Lead to review',
  blocked: 'Blocked, lead told',
  changes: 'Lead asked for changes',
  stalled: 'Stalled, lead told',
  delivery: 'Not delivered, lead told',
};
const NOTE_KINDS = [['finding', 'Finding'], ['lead', 'Lead'], ['ruled_out', 'Ruled out'], ['question', 'Question']];
const NOTE_KIND_LABELS = Object.fromEntries(NOTE_KINDS);
const NOTE_KIND_TONES = { finding: 'blue', lead: 'amber', ruled_out: null, question: 'amber' };
const NOTE_COUNTS = { finding: ['finding', 'findings'], lead: ['lead', 'leads'], ruled_out: ['ruled out', 'ruled out'], question: ['question', 'questions'] };
const CONFIDENCE = [['medium', 'Medium'], ['high', 'High'], ['low', 'Low']];

function phaseOf(task) {
  if (!task) return null;
  // A review the manager left undone after its reminder is the person's.
  if (task.phase === 'review' && task.needs === 'review') return ["Manager hasn't reviewed", 'amber'];
  return Object.hasOwn(PHASES, task.phase) ? PHASES[task.phase] : ['Check status', 'gray'];
}

// Where a report waiting for the manager's review is, in words.
function reviewLine(task, now) {
  const review = task && task.phase === 'review' && !task.needs ? task.review : null;
  if (!review) return null;
  if (review.remindedAt) return `Sent to the manager; reminded ${ago(review.remindedAt, now)}.`;
  if (review.sentAt) return `Sent to the manager ${ago(review.sentAt, now)}; it reviews the report.`;
  return 'On its way to the manager for review.';
}

// ---- what the person opened or folded ------------------------------------

// Desktop mounts a new panel for each session tab, so the rows the person
// opened or shut and the groups they folded live here, shared by every panel
// in the window and kept in the window's storage across restarts. Rows go by
// worker session ID, groups by group, the same for every crew.
const UI_KEY = 'opencrew.panel.v1';
const UI_ROW_LIMIT = 500;
const GROUP_IDS = ['needs', 'working', 'manager', 'idle', 'fired'];

function windowStorage() {
  try {
    const storage = globalThis.localStorage;
    return storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function' ? storage : null;
  } catch (error) {
    return null; // storage turned off for this window
  }
}

function loadUiMemory() {
  const rows = new Map();
  const groups = new Map();
  const storage = windowStorage();
  try {
    const saved = storage ? JSON.parse(storage.getItem(UI_KEY) || 'null') : null;
    if (saved && typeof saved === 'object') {
      for (const [id, open] of Object.entries(saved.rows || {})) {
        if (typeof open === 'boolean' && id.length <= 128) rows.set(id, open);
      }
      for (const [id, shut] of Object.entries(saved.groups || {})) {
        if (typeof shut === 'boolean' && GROUP_IDS.includes(id)) groups.set(id, shut);
      }
    }
  } catch (error) { /* unreadable: start from the defaults */ }
  const save = () => {
    while (rows.size > UI_ROW_LIMIT) rows.delete(rows.keys().next().value);
    if (!storage) return;
    try {
      storage.setItem(UI_KEY, JSON.stringify({ rows: Object.fromEntries(rows), groups: Object.fromEntries(groups) }));
    } catch (error) { /* full or turned off: still kept for this window */ }
  };
  return {
    rows,
    groups,
    // The newest choice goes last, so the oldest is dropped first.
    setRow(id, open) { rows.delete(id); rows.set(id, open); save(); },
    setGroup(id, shut) { groups.set(id, shut); save(); },
  };
}

// ---- the chat box's model ------------------------------------------------

// Desktop's chat box shows a session's own model only while the session runs
// as an agent the box can pick. Role workers run as subagents (the role
// agents, general), so the box shows OpenCode's default model instead, and a
// message typed there would switch the worker to it. When the routed session
// runs as such an agent, put its model in the box (its own, else its agent's
// model line), once for each model: one the person then picks there stays.
// The box still says Build for such a worker; the server keeps the worker's
// agent when a message is sent there (worker-agent.js).
function composerModelSync(ctx) {
  const applied = new Map(); // server and session -> model put in the box
  const fallbacks = new Map(); // server and session -> what the box showed before
  const call = (target, name, ...args) => (target && typeof target[name] === 'function' ? target[name](...args) : undefined);
  const effort = (value) => (typeof value === 'string' && value && value !== 'default' ? value : undefined);
  return function sync() {
    try {
      const session = call(ctx.sessions, 'current');
      const screen = call(ctx.screen, 'current');
      const composer = screen && screen.composer;
      if (!session || typeof session.id !== 'string' || !composer || typeof composer.setModel !== 'function') return;
      const data = session.server && session.server.data;
      const info = call(data && data.session, 'get', session.id);
      if (!info || typeof info.agent !== 'string') return;
      const directory = typeof session.directory === 'string' && session.directory ? session.directory
        : info.location && typeof info.location.directory === 'string' ? info.location.directory : '';
      const agents = call(data.location && data.location.agent, 'list', { directory });
      if (!Array.isArray(agents)) return; // not loaded yet; the next check tries again
      const agent = agents.find((item) => item && (item.id || item.name) === info.agent);
      if (agent && agent.mode !== 'subagent' && !agent.hidden) return; // the box shows this one itself
      // A worker with no model of its own runs on its agent's model line.
      const pin = info.model || (agent && agent.model);
      if (!pin || typeof pin.providerID !== 'string' || typeof pin.id !== 'string') return;
      const variant = effort(pin.variant);
      const want = `${pin.providerID}/${pin.id}#${variant || 'default'}`;
      const key = `${session.server && session.server.id}\n${session.id}`;
      const shown = call(composer, 'model');
      const shownKey = shown ? `${shown.providerID}/${shown.modelID}#${effort(shown.variant) || 'default'}` : '';
      if (shownKey === want) {
        applied.set(key, want);
        return;
      }
      // Once put there, a model the person picks stays. Desktop drops it again
      // after a message is sent in the tab (the worker's agent is not Build),
      // and the box goes back to what it showed before: put the model back.
      if (applied.get(key) === want && shownKey !== fallbacks.get(key)) return;
      if (!fallbacks.has(key)) fallbacks.set(key, shownKey);
      // False while the box's model list is still loading: tried again.
      if (composer.setModel({ providerID: pin.providerID, modelID: pin.id, ...(variant ? { variant } : {}) }) === true) applied.set(key, want);
    } catch (error) { /* an older Desktop without these APIs: the box stays as it was */ }
  };
}

// ---- plugin ----------------------------------------------------------------

const gui = sdk();

module.exports.default = gui.Plugin.define({
  setup(ctx) {
    const tab = { id: 'main', title: 'OpenCrew', closable: 'compact' };
    const solid = optionalSolid();
    const ui = loadUiMemory();

    ctx.add(gui.Panel, {
      id: 'main',
      region: 'side',
      list: (input) => (input.open.includes('main') ? [tab] : []),
      render: (props) => {
        // Read the routed session where it is used: after a session switch the
        // same render receives the next session in place.
        const currentScope = () => {
          const session = props.session;
          const manager = typeof session?.id === 'string' ? session.id : '';
          const server = session?.server;
          const serverID = typeof server?.id === 'string' ? server.id : '';
          const directory = typeof session?.location?.directory === 'string' ? session.location.directory
            : typeof session?.directory === 'string' ? session.directory : '';
          return { manager, server, serverID, directory, key: JSON.stringify([serverID, manager, directory]) };
        };

        const state = {
          view: 'crew',
          scopeKey: '',
          overview: null,          // last ok crewOverview reply for scopeKey
          runs: null,              // last ok crewRunPage reply for scopeKey
          runCursor: null,
          notes: null,             // last crewNotes reply for scopeKey
          noteQuery: '',
          noteKind: '',
          noteAll: false,
          noteCursor: null,
          noteOpen: new Set(),     // notes whose whole evidence is shown
          exported: null,          // Markdown of the last export
          retired: false,
          crewFilter: '',          // one group shown alone, from a count chip
          crewQuery: '',           // crew search text
          rowOpen: ui.rows,        // worker rows the person opened or shut (shared, kept)
          seenNeeds: new Set(),    // needs the person has opened, so they stop pulsing
          groupShut: ui.groups,    // groups the person folded or unfolded (shared, kept)
          seq: 0,
          busy: false,
          dirty: false,
          lastLoad: 0,
          lastEvent: 0,
          live: 'connecting',      // connecting | live | polling | offline
          notice: null,            // { tone, text }
          form: null,              // { kind, worker?, requestID, values }
          pending: false,
          disposed: false,
          kitPhases: null,         // sessionID -> task phase at the last draw, to spot an accepted report
          kitCheerUntil: 0,
        };

        const style = h('style', { text: CSS + KIT_CSS });
        // Kit, the mascot, and the line under the title that says what the crew is doing.
        const kit = h('span', { cls: 'ocw-kit', 'data-mood': 'idle', 'data-crew-mascot': 'idle', 'aria-hidden': 'true' }, [
          h('span', { cls: 'ocw-kit-a' }), h('span', { cls: 'ocw-kit-b' }),
        ]);
        if (kit.style && typeof kit.style.setProperty === 'function') kit.style.setProperty('--ocw-sync', `-${Date.now() % MOTION_CYCLE_MS}ms`);
        const kitSay = h('span', { cls: 'ocw-say', 'data-crew-mascot-say': '' });
        const liveDot = h('span', { cls: 'ocw-dot', 'data-tone': 'gray' });
        const liveText = h('span', { text: 'Connecting' });
        const refreshButton = h('button', { type: 'button', cls: 'ocw-icon', title: 'Refresh now', 'aria-label': 'Refresh now', 'data-crew-action': 'refresh', text: '⟳', onclick: () => requestLoad('manual') });
        const status = h('div', { 'data-crew-status': 'idle', cls: 'ocw-notes', text: '' });
        const noticeHost = h('div', {});
        const body = h('div', { cls: 'ocw-section', 'data-crew-rows': 'empty' });
        const notes = h('div', { cls: 'ocw-notes', 'data-crew-notes': 'none' });
        const tabs = new Map(VIEWS.map((name) => [name, h('button', {
          type: 'button', cls: 'ocw-tab', 'data-crew-view': name, 'aria-pressed': name === state.view ? 'true' : 'false',
          text: VIEW_LABELS[name], onclick: () => switchView(name),
        })]));

        // The notes search bar lives outside the redrawn body, so a live
        // update never takes the caret away from someone typing a search.
        let searchTimer = null;
        const noteSearch = h('input', { type: 'search', placeholder: 'Search notes', 'aria-label': 'Search notes', 'data-crew-note-search': 'input' });
        noteSearch.addEventListener('input', () => {
          state.noteQuery = String(noteSearch.value || '');
          state.noteCursor = null;
          if (searchTimer) clearTimeout(searchTimer);
          searchTimer = setTimeout(() => { searchTimer = null; requestLoad('manual'); }, SEARCH_DEBOUNCE_MS);
          if (searchTimer && typeof searchTimer.unref === 'function') searchTimer.unref();
        });
        const noteKindPick = h('select', { 'aria-label': 'Kind of note', 'data-crew-note-kind': 'select' },
          [['', 'All kinds'], ...NOTE_KINDS].map(([value, label]) => h('option', { value, text: label })));
        noteKindPick.addEventListener('change', () => { state.noteKind = String(noteKindPick.value || ''); state.noteCursor = null; requestLoad('manual'); });
        const noteAllToggle = h('input', { type: 'checkbox', 'data-crew-note-all': 'input', 'aria-label': 'Show retracted and replaced notes' });
        noteAllToggle.addEventListener('change', () => { state.noteAll = noteAllToggle.checked === true; state.noteCursor = null; requestLoad('manual'); });
        const noteBar = h('div', { cls: 'ocw-notebar', 'data-crew-notebar': 'bar', hidden: 'hidden' }, [
          noteSearch, noteKindPick, h('label', {}, [noteAllToggle, h('span', { text: 'Withdrawn' })]),
        ]);

        // The crew bar: count chips that filter, a search box and + Hire. It
        // lives outside the redrawn body too, for the same reason.
        const chipsHost = h('div', { cls: 'ocw-chips', 'data-crew-chips': 'bar' });
        const crewSearch = h('input', { type: 'search', placeholder: 'Search workers or tasks', 'aria-label': 'Search workers or tasks', 'data-crew-search': 'input' });
        crewSearch.addEventListener('input', () => { state.crewQuery = String(crewSearch.value || ''); draw(); });
        const hireButton = h('button', {
          type: 'button', cls: 'ocw-btn', 'data-kind': 'primary', 'data-crew-act': 'hire', text: '+ Hire',
          onclick: () => { if (state.view !== 'crew') switchView('crew'); openForm('hire'); },
        });
        const hireHost = h('span', { cls: 'ocw-hirehost' });   // + Hire, only with actions on
        const crewBar = h('div', { cls: 'ocw-crewbar', 'data-crew-bar': 'bar' }, [
          chipsHost, h('div', { cls: 'ocw-searchrow' }, [crewSearch, hireHost]),
        ]);

        // The head, tabs and the view's bar stay on top while the list scrolls.
        const topBar = h('div', { cls: 'ocw-top' }, [
          h('div', { cls: 'ocw-head' }, [
            h('div', { cls: 'ocw-brand' }, [kit, h('div', { cls: 'ocw-brandtext' }, [h('h2', { cls: 'ocw-title', text: 'OpenCrew' }), kitSay])]),
            h('div', { cls: 'ocw-live', 'data-crew-live': 'indicator' }, [liveDot, liveText, refreshButton]),
          ]),
          h('div', { cls: 'ocw-tabs', role: 'tablist' }, VIEWS.map((name) => tabs.get(name))),
          crewBar, noteBar,
        ]);
        const root = h('div', { cls: 'ocw', 'data-crew-panel': 'rendered', 'data-crew-current-view': state.view }, [
          style, topBar, noticeHost, status, body, notes,
        ]);

        // ---- live connection -------------------------------------------------

        let subscription = null;   // { client, off }
        let debounceTimer = null;
        const timers = [];
        const every = (ms, fn) => {
          const id = setInterval(fn, ms);
          if (id && typeof id.unref === 'function') id.unref();
          timers.push(id);
        };

        function setLive(mode) {
          state.live = mode;
          const tone = { live: 'green', polling: 'amber', offline: 'red', connecting: 'gray' }[mode] || 'gray';
          liveDot.setAttribute('data-tone', tone);
          liveDot.setAttribute('title', {
            live: 'Live: updates arrive as they happen',
            polling: 'Live updates unavailable; refreshing every 30 seconds',
            offline: 'Cannot reach OpenCode; retrying',
            connecting: 'Connecting',
          }[mode] || '');
          renderClock();
        }

        function renderClock() {
          const now = Date.now();
          if (state.live === 'offline') liveText.textContent = 'Offline';
          else if (state.live === 'connecting') liveText.textContent = 'Connecting';
          else if (state.held) liveText.textContent = 'Paused while you type';
          else if (!state.lastLoad) liveText.textContent = state.live === 'live' ? 'Live' : 'Auto-refresh';
          else liveText.textContent = `${state.live === 'live' ? 'Live' : 'Auto-refresh'} · ${ago(state.lastLoad, now)}`;
          root.setAttribute('data-crew-live', state.live);
        }

        function unsubscribe() {
          if (!subscription) return;
          try { subscription.off?.(); } catch (error) { /* already closed */ }
          subscription = null;
        }

        function onChanged(event) {
          if (state.disposed) return;
          const scope = currentScope();
          const where = event && event.location && event.location.directory;
          // External clients receive every location's events; keep this one.
          if (where && scope.directory && !sameDirectory(where, scope.directory)) return;
          state.lastEvent = Date.now();
          if (state.live !== 'live') setLive('live');
          requestLoad('event');
        }

        function subscribe(scope) {
          const client = scope.server && scope.server.client;
          if (subscription && subscription.client === client) return;
          unsubscribe();
          if (!client || typeof client.rpc !== 'function') return;
          let off = null;
          try {
            const events = client.rpc(DEFINITION).events;
            if (events && typeof events.on === 'function') off = events.on('changed', onChanged);
          } catch (error) {
            off = null;
          }
          subscription = { client, off: typeof off === 'function' ? off : null };
          setLive(subscription.off ? 'live' : 'polling');
        }

        // ---- loading -----------------------------------------------------------

        function requestLoad(reason) {
          if (state.disposed) return;
          if (reason === 'manual' || reason === 'scope') { if (debounceTimer) clearTimeout(debounceTimer); debounceTimer = null; void load(); return; }
          if (debounceTimer) return;
          debounceTimer = setTimeout(() => { debounceTimer = null; void load(); }, DEBOUNCE_MS);
          if (debounceTimer && typeof debounceTimer.unref === 'function') debounceTimer.unref();
        }

        function checkScope() {
          if (state.disposed) return;
          const scope = currentScope();
          if (scope.key !== state.scopeKey) {
            state.scopeKey = scope.key;
            state.overview = null;
            state.runs = null;
            state.runCursor = null;
            state.notes = null;
            state.noteCursor = null;
            state.noteOpen = new Set();
            state.exported = null;
            state.form = null;
            state.notice = null;
            root.scrollTop = 0; // another session's crew starts at its top
            subscribe(scope);
            draw();
            requestLoad('scope');
            return;
          }
          subscribe(scope);
        }

        async function load() {
          if (state.disposed) return;
          if (state.busy) { state.dirty = true; return; }
          const scope = currentScope();
          if (scope.key !== state.scopeKey) { checkScope(); return; }
          if (!scope.manager || !scope.serverID || !scope.directory.trim()) {
            status.setAttribute('data-crew-status', 'idle');
            draw();
            return;
          }
          const client = scope.server && scope.server.client;
          if (!client || typeof client.rpc !== 'function') {
            status.setAttribute('data-crew-status', 'failed');
            setLive('offline');
            draw();
            return;
          }
          const seq = ++state.seq;
          state.busy = true;
          status.setAttribute('data-crew-status', 'loading');
          try {
            // The renderer-global client has no location for this tab: use
            // the routed session's server with the SDK's per-call location.
            const rpc = client.rpc(DEFINITION);
            const options = { location: { directory: scope.directory } };
            const view = state.view;
            const query = state.noteQuery.trim().slice(0, 200);
            const result = view === 'runs'
              ? await rpc.crewRunPage({ manager: scope.manager, limit: RUN_LIMIT, ...(state.runCursor ? { cursor: state.runCursor } : {}) }, options)
              : view === 'notes'
                ? await rpc.crewNotes({
                  manager: scope.manager, ...(query ? { q: query } : {}), ...(state.noteKind ? { kind: state.noteKind } : {}),
                  ...(state.noteAll ? { all: true } : {}), ...(state.noteCursor ? { cursor: state.noteCursor } : {}),
                }, options)
                : await rpc.crewOverview({ manager: scope.manager, ...(state.retired ? { retired: true } : {}) }, options);
            // A newer load or another session owns the panel now.
            if (seq !== state.seq || currentScope().key !== scope.key || state.disposed) return;
            if (view === 'runs') state.runs = result; else if (view === 'notes') state.notes = result; else state.overview = result;
            state.lastLoad = Date.now();
            status.setAttribute('data-crew-status', result && result.status === 'ok' ? 'ok' : 'failed');
            if (state.live === 'offline' || state.live === 'connecting') setLive(subscription && subscription.off ? 'live' : 'polling');
          } catch (error) {
            if (seq !== state.seq || currentScope().key !== scope.key || state.disposed) return;
            const detail = error && error.type ? `${error.type}: ${text(error.message)}` : text(error && error.message ? error.message : error);
            const failed = { status: 'error', reason: detail };
            if (state.view === 'runs') state.runs = failed; else if (state.view === 'notes') state.notes = failed; else state.overview = failed;
            status.setAttribute('data-crew-status', 'failed');
            setLive('offline');
          } finally {
            if (seq === state.seq) state.busy = false;
            // A redraw would take the focus and caret away from someone typing
            // in a form. Hold it until the form closes; the clock still moves.
            if (!state.disposed) { if (state.form && !state.pending) { state.held = true; renderClock(); } else draw(); }
            if (state.dirty && !state.busy) { state.dirty = false; requestLoad('event'); }
          }
        }

        // ---- actions -------------------------------------------------------

        async function act(input, done) {
          const scope = currentScope();
          const client = scope.server && scope.server.client;
          if (!scope.manager || !client || typeof client.rpc !== 'function' || state.pending) return;
          state.pending = true;
          draw();
          let result;
          try {
            result = await client.rpc(DEFINITION).crewAct({ manager: scope.manager, ...input }, { location: { directory: scope.directory } });
          } catch (error) {
            result = { status: 'error', message: error && error.message ? String(error.message) : 'The request failed.' };
          }
          state.pending = false;
          if (currentScope().key !== scope.key || state.disposed) return;
          const ok = result && result.status === 'ok';
          const said = ok && typeof result.summary === 'string' && result.summary ? result.summary : result && (result.message || result.reason);
          state.notice = { tone: ok ? 'ok' : 'error', text: capitalize(text(said)) };
          if (ok) {
            state.form = null;
            if (typeof done === 'function') done();
          }
          draw();
          requestLoad('manual');
        }

        function openForm(kind, worker, values) {
          state.form = { kind, worker: worker || null, requestID: newRequestID(), values: { ...(values || {}) } };
          state.notice = null;
          draw();
        }

        function closeForm() {
          state.form = null;
          state.exported = null;
          draw();
        }

        function openWorker(sessionID) {
          const scope = currentScope();
          if (typeof sessionID !== 'string' || !sessionID) return;
          try {
            ctx.tabs.open({ server: scope.serverID, id: sessionID }, { focus: true });
          } catch (error) {
            state.notice = { tone: 'error', text: `Cannot open that worker: ${error && error.message ? error.message : String(error)}` };
            draw();
          }
        }

        // ---- drawing -------------------------------------------------------

        function button(label, onclick, kind, extra) {
          return h('button', { type: 'button', cls: 'ocw-btn', 'data-kind': kind || null, text: label, onclick, ...(extra || {}) });
        }

        // A form field keeps its typed value across redraws (live updates can
        // redraw while the person is typing).
        function field(form, key, label, { multiline = false, placeholder = '', required = false, options = null } = {}) {
          let input;
          if (options) {
            input = h('select', { 'data-crew-field': key, 'aria-label': label }, options.map(([value, name]) => {
              const option = h('option', { value, text: name });
              if (form.values[key] === value) option.setAttribute('selected', 'selected');
              return option;
            }));
            if (form.values[key] === undefined && options.length) form.values[key] = options[0][0];
            input.addEventListener('change', () => { form.values[key] = input.value; });
          } else {
            input = h(multiline ? 'textarea' : 'input', {
              'data-crew-field': key, 'aria-label': label, placeholder, ...(multiline ? {} : { type: 'text' }),
              ...(required ? { 'aria-required': 'true' } : {}),
            });
            input.value = form.values[key] || '';
            input.addEventListener('input', () => { form.values[key] = input.value; });
          }
          // A choice always has a value, so it is never marked optional.
          return h('label', {}, [h('span', { text: required || options ? label : `${label} (optional)` }), input]);
        }

        function formFrame(title, fields, submitLabel, submit, kind) {
          const go = button(state.pending ? 'Working…' : submitLabel, submit, kind || 'primary', { 'data-crew-submit': state.form.kind });
          setDisabled(go, state.pending);
          return h('div', { cls: 'ocw-form', 'data-crew-form': state.form.kind }, [
            h('div', { cls: 'ocw-form-title', text: title }),
            ...fields.filter(Boolean),
            h('div', { cls: 'ocw-actions' }, [go, button('Cancel', closeForm, 'ghost')]),
          ]);
        }

        const val = (key) => String((state.form && state.form.values[key]) || '').trim();
        // True when every listed field has text; otherwise says which is missing.
        const filled = (...pairs) => {
          const missing = pairs.filter(([key]) => !val(key)).map(([, label]) => label);
          if (!missing.length) return true;
          state.notice = { tone: 'error', text: `Fill in ${missing.join(' and ')} first.` };
          draw();
          return false;
        };

        function hireForm() {
          const form = state.form;
          return formFrame('Hire a worker', [
            field(form, 'name', 'Name', { placeholder: 'researcher', required: true }),
            field(form, 'role', 'Role', { placeholder: 'What this worker is good at' }),
            field(form, 'text', 'First instructions', { multiline: true, required: true, placeholder: 'What should it do first?' }),
            routingOn() ? field(form, 'tier', 'Model tier', { options: tierChoices('Default for its role') }) : null,
            field(form, 'model', 'Model', { placeholder: routingOn() ? 'provider/model, instead of a tier' : 'provider/model, or leave empty for the default' }),
          ], 'Hire', () => {
            if (!filled(['name', 'the name'], ['text', 'the first instructions'])) return;
            if (val('model') && val('tier')) {
              state.notice = { tone: 'error', text: 'Choose a model tier or type a model, not both.' };
              draw();
              return;
            }
            void act({ action: 'hire', requestID: form.requestID, name: val('name'), text: val('text'),
              ...(val('role') ? { role: val('role') } : {}), ...(val('model') ? { model: val('model') } : {}), ...(val('tier') ? { tier: val('tier') } : {}) });
          });
        }

        function workerForm(worker, others) {
          const form = state.form;
          const task = worker.task || {};
          switch (form.kind) {
            case 'assign':
              return formFrame(`Assign a task to ${worker.name}`, [
                field(form, 'text', 'Task', { multiline: true, required: true, placeholder: 'What should it do? Say what “done” looks like.' }),
                goalChoices().length ? field(form, 'goal', 'Counts toward', { options: [['', 'No goal'], ...goalChoices()] }) : null,
                routingOn() ? field(form, 'tier', 'Model tier', { options: tierChoices('Keep its current model') }) : null,
              ], 'Assign', () => {
                if (!filled(['text', 'the task'])) return;
                void act({ action: 'assign', requestID: form.requestID, worker: worker.sessionID, text: val('text'), ...(val('goal') ? { goalID: val('goal') } : {}), ...(val('tier') ? { tier: val('tier') } : {}) });
              });
            case 'budget':
              return budgetForm(form, [[`worker:${worker.sessionID}`, `Only ${worker.name}`]], `Budget for ${worker.name}`);
            case 'retry':
              return formFrame(`New attempt for ${worker.name}`, [
                field(form, 'text', 'Updated instructions', { multiline: true, required: true, placeholder: 'Restate the task with what was missing.' }),
              ], 'Send new attempt', () => {
                if (!filled(['text', 'the updated instructions'])) return;
                void act({ action: 'retry', requestID: form.requestID, worker: worker.sessionID, attemptID: task.attemptID, text: val('text') });
              });
            case 'handoff':
              if (!others.length) {
                return formFrame('Hand this task to another worker', [
                  h('div', { cls: 'ocw-meta', text: 'There is no other active worker. Hire one first.' }),
                ], 'Hand off', () => {});
              }
              return formFrame('Hand this task to another worker', [
                field(form, 'to', 'Give it to', { required: true, options: others.map((other) => [other.sessionID, `${other.name} · ${STATE_LABELS[other.state] || other.state}`]) }),
                h('div', { cls: 'ocw-meta', text: 'Leave the task empty to pass it on exactly as it was given, or write a new version.' }),
                field(form, 'text', 'Task', { multiline: true, placeholder: task.summary ? `Same task: ${task.summary}` : 'Same task as before' }),
                field(form, 'reason', 'Why hand it off', { required: true, placeholder: `${worker.name} is stuck` }),
              ], 'Hand off', () => {
                if (!filled(['to', 'who gets it'], ['reason', 'the reason'])) return;
                void act({ action: 'handoff', requestID: form.requestID, worker: val('to'), attemptID: task.attemptID, ...(val('text') ? { text: val('text') } : {}), reason: val('reason') });
              });
            case 'changes':
              return formFrame('Ask for changes', [
                field(form, 'text', 'What should change', { multiline: true, required: true }),
              ], 'Request changes', () => {
                if (!filled(['text', 'what should change'])) return;
                void act({ action: 'review', requestID: form.requestID, assignmentID: task.assignmentID, attemptID: task.attemptID, decision: 'changes_requested', text: val('text') });
              });
            case 'close':
              return formFrame('Close this task without finishing it?', [
                field(form, 'text', 'Note'),
              ], 'Close task', () => {
                void act({ action: 'close', requestID: form.requestID, assignmentID: task.assignmentID, attemptID: task.attemptID, ...(val('text') ? { text: val('text') } : {}) });
              }, 'danger');
            case 'stop':
              return formFrame(`Stop ${worker.name}'s current turn?`, [
                h('div', { cls: 'ocw-meta', text: 'This interrupts the model turn. It does not undo work already done or stop programs it started.' }),
              ], 'Stop', () => void act({ action: 'stop', requestID: form.requestID, worker: worker.sessionID }), 'danger');
            case 'fire':
              return formFrame(`Fire ${worker.name}?`, [
                h('div', { cls: 'ocw-meta', text: 'It leaves your crew and gets no new work. The session and its transcript are kept.' }),
              ], 'Fire', () => void act({ action: 'fire', requestID: form.requestID, worker: worker.sessionID }), 'danger');
            default:
              return null;
          }
        }

        function taskBlock(worker, now) {
          const task = worker.task;
          if (!task) {
            return h('div', { cls: 'ocw-meta', text: worker.retired ? 'Fired.' : 'No task yet.' });
          }
          const [label, tone] = phaseOf(task);
          const lines = [
            h('div', { cls: 'ocw-row' }, [
              h('span', { cls: 'ocw-badge', 'data-tone': tone, 'data-crew-phase': text(task.phase), text: label }),
              h('span', { cls: 'ocw-meta', text: ago(task.updatedAt, now) }),
            ]),
            h('div', { cls: 'ocw-summary', 'data-crew-task': text(task.assignmentID), text: task.summary || '(no task text)' }),
          ];
          if (task.phase === 'stalled') {
            lines.push(h('div', { cls: 'ocw-warn', text: `No report after a reminder${task.stalledAt ? ` · flagged ${ago(task.stalledAt, now)}` : ''}.` }));
          } else if (task.nudgedAt) {
            lines.push(h('div', { cls: 'ocw-meta', text: `Went quiet without reporting; reminded ${ago(task.nudgedAt, now)}.` }));
          } else if (task.phase === 'working' && worker.state === 'idle' && worker.crew && Array.isArray(worker.crew.members) && worker.crew.members.length) {
            lines.push(h('div', { cls: 'ocw-meta', text: 'Waiting on its crew.' }));
          } else if (task.phase === 'working' && worker.state === 'idle' && worker.idleSince) {
            lines.push(h('div', { cls: 'ocw-meta', text: `Idle for ${span(worker.idleSince, now)} with this task open.` }));
          }
          const reviewing = reviewLine(task, now);
          if (reviewing) lines.push(h('div', { cls: 'ocw-meta', 'data-crew-review': 'manager', text: reviewing }));
          if (task.needs && NEEDS_HINTS[task.needs]) lines.push(h('div', { cls: 'ocw-meta', text: NEEDS_HINTS[task.needs] }));
          lines.push(h('div', { cls: 'ocw-ids', text: `${text(task.assignmentID)}${task.revision > 1 ? ` · attempt ${task.revision}` : ''}` }));
          // The card leads with the task that needs you; the worker's other
          // live tasks are listed under it so none is hidden.
          const others = (Array.isArray(worker.tasks) ? worker.tasks : []).filter((other) => other && other.assignmentID !== task.assignmentID);
          const extra = Number.isSafeInteger(worker.moreTasks) && worker.moreTasks > 0 ? worker.moreTasks : 0;
          if (others.length || extra) {
            const items = others.map((other) => {
              const [otherLabel, otherTone] = phaseOf(other);
              return h('li', { 'data-crew-task': text(other.assignmentID), title: text(other.assignmentID) }, [
                h('span', { cls: 'ocw-badge', 'data-tone': otherTone, 'data-crew-phase': text(other.phase), text: otherLabel }),
                h('span', { text: other.summary || '(no task text)' }),
              ]);
            });
            if (extra) items.push(h('li', { cls: 'ocw-meta', text: `and ${extra} more` }));
            lines.push(h('div', { cls: 'ocw-meta', text: `Also open: ${others.length + extra}` }));
            lines.push(h('ul', { cls: 'ocw-tasks', 'data-crew-other-tasks': String(others.length + extra) }, items));
          }
          return h('div', { cls: 'ocw-task' }, lines);
        }

        function replyBlock(worker, now) {
          const reply = worker.reply;
          if (!reply) return null;
          const label = reply.kind === 'report' ? (REPLY_LABELS[reply.state] || 'Report') : 'Message';
          return h('div', { cls: 'ocw-reply', 'data-crew-reply': reply.kind }, [
            h('div', { text: `${label} · ${ago(reply.at, now)}` }),
            h('div', { text: reply.excerpt }),
          ]);
        }

        // A lead's own crew, as a read-only tree. Its workers report to the
        // lead, so what they need is the lead's to handle, not yours.
        function subCrewBlock(crew, now, level) {
          if (!crew || typeof crew !== 'object') return null;
          const members = Array.isArray(crew.members) ? crew.members : [];
          const more = Number.isSafeInteger(crew.more) && crew.more > 0 ? crew.more : 0;
          const size = members.length + more;
          const head = level === 1
            ? `Leads ${size} worker${size === 1 ? '' : 's'}${crew.teamSize ? ` (up to ${crew.teamSize})` : ''}. You hear only from this lead.`
            : `Leads ${size}${crew.teamSize ? ` of up to ${crew.teamSize}` : ''}`;
          const rows = members.map((member) => {
            const stateLabel = STATE_LABELS[member.state] || 'Unknown';
            const since = member.state === 'running' ? member.busySince : member.state === 'idle' ? member.idleSince : null;
            const task = member.task;
            const phase = task ? phaseOf(task) : null;
            return h('div', { cls: 'ocw-sub-row', 'data-crew-sub-worker': member.sessionID }, [
              h('div', { cls: 'ocw-row' }, [
                h('div', { cls: 'ocw-name' }, [
                  statusDot(member, true),
                  h('span', { text: member.name, title: member.sessionID }),
                ]),
                h('div', { cls: 'ocw-mini-row' }, [
                  h('span', { cls: 'ocw-state', text: `${stateLabel}${since ? ` ${span(since, now)}` : ''}` }),
                  mini('Open', () => openWorker(member.sessionID), null, { 'data-crew-open': member.sessionID, 'aria-label': `Open worker ${member.name}` }),
                ]),
              ]),
              task ? h('div', { cls: 'ocw-sub-task' }, [
                h('span', { cls: 'ocw-badge', 'data-tone': phase[1], 'data-crew-phase': text(task.phase), text: (task.needs && LEAD_NEEDS[task.needs]) || (task.phase === 'review' ? LEAD_NEEDS.review : phase[0]) }),
                h('span', { text: task.summary || '(no task text)', title: task.summary || '' }),
              ]) : h('div', { cls: 'ocw-meta', text: 'No task yet.' }),
              subCrewBlock(member.crew, now, level + 1),
            ]);
          });
          return h('div', { cls: 'ocw-sub', 'data-crew-sub': String(size) }, [
            h('div', { cls: 'ocw-meta', text: head }),
            ...rows,
            more ? h('div', { cls: 'ocw-meta', text: `and ${more} more` }) : null,
          ]);
        }

        // Model tiers (plugin option routing). Absent on older plugins.
        function routing() {
          const result = state.overview;
          const value = result && result.status === 'ok' ? result.routing : null;
          return value && typeof value === 'object' && value.enabled ? value : null;
        }
        const routingOn = () => !!routing();
        const TIER_HINTS = { light: 'quick checks', standard: 'everyday fixes', strong: 'reviews and hard bugs' };
        function tierChoices(none) {
          const tiers = (routing() && routing().tiers) || {};
          return [['', none], ...['light', 'standard', 'strong'].map((tier) => {
            const model = typeof tiers[tier] === 'string' && tiers[tier] ? ` · ${tiers[tier]}` : '';
            return [tier, `${tier[0].toUpperCase()}${tier.slice(1)}: ${TIER_HINTS[tier]}${model}`];
          })];
        }

        function modelLine(model, sessionID) {
          const route = routing() && routing().workers && typeof routing().workers === 'object' ? routing().workers[sessionID] || null : null;
          if ((!model || !model.id) && !route) return null;
          // The project default is the usual case: only a different model shows.
          if (!route && model && model.source === 'project') return null;
          const source = model ? { session: 'pinned', agent: 'agent default', project: 'project default' }[model.source] : null;
          const tier = route && typeof route.tier === 'string' ? `${route.tier} tier` : '';
          const detail = [tier, source].filter(Boolean).join(', ');
          const name = model && model.id ? `Model ${model.id}${model.effort ? ` · ${model.effort}` : ''}` : 'Model: default';
          return h('div', { cls: 'ocw-meta', 'data-crew-model': route && route.tier ? route.tier : null }, [
            h('span', { text: `${name}${detail ? ` (${detail})` : ''}` }),
            route && route.stepped ? h('span', { cls: 'ocw-warn', text: ` · stepped down from ${route.asked} to save budget` }) : null,
          ]);
        }

        // ---- goals, queue and budgets ---------------------------------------

        function money(value) {
          return `$${(Math.round(Number(value) * 100) / 100).toFixed(2)}`;
        }

        function organization() {
          const result = state.overview;
          const org = result && result.status === 'ok' ? result.organization : null;
          return org && typeof org === 'object' ? org : null;
        }

        function budgetOf(sessionID) {
          const org = organization();
          return org && org.budgets && typeof org.budgets === 'object' ? org.budgets[sessionID] || null : null;
        }

        function meter(fraction) {
          const value = Math.max(0, Math.min(1, Number(fraction) || 0));
          const tone = value >= 1 ? 'red' : value >= 0.8 ? 'amber' : null;
          const fill = h('span', {});
          // CSSOM, not a style attribute, so a strict style policy still allows it.
          if (fill.style) fill.style.width = `${Math.round(value * 100)}%`;
          return h('div', { cls: 'ocw-meter', 'data-tone': tone, role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(value * 100)) }, [fill]);
        }

        function budgetLine(budget) {
          if (!budget || budget.spent === null || budget.spent === undefined) return null;
          const span = budget.period === 'total' ? 'in total' : 'this month';
          if (!budget.limit) return h('div', { cls: 'ocw-meta', 'data-crew-budget': 'none', text: `Spent ${money(budget.spent)} ${span}` });
          return h('div', { 'data-crew-budget': budget.stopped ? 'stopped' : 'ok' }, [
            h('div', { cls: budget.stopped ? 'ocw-warn' : 'ocw-meta',
              text: `${budget.stopped ? 'Budget reached, no new work: ' : 'Budget: '}${money(budget.spent)} of ${money(budget.limit)} ${span}` }),
            meter(budget.spent / budget.limit),
          ]);
        }

        function goalProgress(progress) {
          const p = progress || {};
          const total = (p.done || 0) + (p.waiting_review || 0) + (p.working || 0) + (p.blocked || 0) + (p.queued || 0);
          const parts = [`${p.done || 0} of ${total} done`];
          if (p.waiting_review) parts.push(`${p.waiting_review} to review`);
          if (p.working) parts.push(`${p.working} in progress`);
          if (p.blocked) parts.push(`${p.blocked} blocked`);
          if (p.queued) parts.push(`${p.queued} queued`);
          return { label: parts.join(' · '), fraction: total ? (p.done || 0) / total : 0 };
        }

        // Feature flags come with the overview; an older server sends none.
        function feature(org, key) {
          return !!org && (!org.features || org.features[key] !== false);
        }

        function goalChoices() {
          const org = organization();
          const goals = org && Array.isArray(org.goals) ? org.goals : [];
          return goals.map((goal) => [text(goal.id), text(goal.title)]);
        }

        function mini(label, onclick, kind, extra) {
          const el = h('button', { type: 'button', cls: 'ocw-mini', 'data-kind': kind || null, text: label, onclick, ...(extra || {}) });
          setDisabled(el, state.pending);
          return el;
        }

        function sectionHead(title, buttons) {
          return h('div', { cls: 'ocw-sec-head' }, [
            h('h3', { cls: 'ocw-section-title', text: title }),
            buttons && buttons.length ? h('div', { cls: 'ocw-mini-row' }, buttons) : null,
          ]);
        }

        const formOpen = (kind) => !!state.form && state.form.kind === kind && !state.form.worker;

        function goalForm() {
          const form = state.form;
          return formFrame(form.values.parent ? 'New sub-goal' : 'New goal', [
            field(form, 'title', 'Goal', { required: true, placeholder: 'Ship the v1 release' }),
            field(form, 'text', 'Brief', { multiline: true, placeholder: 'What it is for and what counts as done. Workers can read it.' }),
            field(form, 'parent', 'Part of', { options: [['', 'Top level'], ...goalChoices()] }),
          ], 'Create goal', () => {
            if (!filled(['title', 'the goal'])) return;
            void act({ action: 'goal_create', requestID: form.requestID, title: val('title'),
              ...(val('text') ? { text: val('text') } : {}), ...(val('parent') ? { parentGoal: val('parent') } : {}) });
          });
        }

        function goalDropForm(goal) {
          const form = state.form;
          return formFrame(`Drop “${text(goal.title)}”?`, [
            h('div', { cls: 'ocw-meta', text: 'Tasks still waiting in the queue for this goal are cancelled. Work already assigned keeps going.' }),
          ], 'Drop goal', () => void act({ action: 'goal_update', requestID: form.requestID, goalID: goal.id, status: 'dropped' }), 'danger');
        }

        const REPEATS = [['', 'Just once'], ['30m', 'Every 30 minutes'], ['1h', 'Every hour'], ['4h', 'Every 4 hours'], ['1d', 'Every day'], ['7d', 'Every week']];
        const PRIORITIES = [['0', 'Normal'], ['10', 'High'], ['-10', 'Low']];

        function queueForm(workers) {
          const form = state.form;
          return formFrame('Add a task to the queue', [
            h('div', { cls: 'ocw-meta', text: 'OpenCrew assigns it when a worker is free. The manager is not woken for it.' }),
            field(form, 'text', 'Task', { multiline: true, required: true, placeholder: 'What should be done? Say what “done” looks like.' }),
            h('div', { cls: 'ocw-form-row' }, [
              field(form, 'worker', 'Who', { options: [['', 'Any free worker'], ...workers.map((w) => [w.sessionID, w.name])] }),
              field(form, 'every', 'Repeat', { options: REPEATS }),
            ]),
            h('div', { cls: 'ocw-form-row' }, [
              goalChoices().length ? field(form, 'goal', 'Counts toward', { options: [['', 'No goal'], ...goalChoices()] }) : null,
              field(form, 'priority', 'Priority', { options: PRIORITIES }),
            ]),
          ], 'Add to queue', () => {
            if (!filled(['text', 'the task'])) return;
            const priority = Number(val('priority') || 0);
            void act({ action: 'queue_add', requestID: form.requestID, text: val('text'),
              ...(val('worker') ? { worker: val('worker') } : {}), ...(val('goal') ? { goalID: val('goal') } : {}),
              ...(val('every') ? { every: val('every') } : {}), ...(priority ? { priority } : {}) });
          });
        }

        function budgetForm(form, subjects, title) {
          return formFrame(title || 'Set a budget', [
            subjects.length > 1 ? field(form, 'subject', 'Applies to', { options: subjects }) : null,
            h('div', { cls: 'ocw-form-row' }, [
              field(form, 'limit', 'Limit in US dollars', { required: true, placeholder: '25' }),
              field(form, 'period', 'Period', { options: [['monthly', 'Per month (UTC)'], ['total', 'In total']] }),
            ]),
            h('div', { cls: 'ocw-meta', text: 'Spend is what OpenCode reports for each worker session. At the limit a worker gets no new tasks; running work is not stopped.' }),
          ], 'Save budget', () => {
            if (!filled(['limit', 'the limit'])) return;
            const limit = Number(val('limit').replace(/^\$/, '').replace(/,/g, ''));
            if (!Number.isFinite(limit) || limit < 0.01 || limit > 1000000) {
              state.notice = { tone: 'error', text: 'The limit must be a dollar amount, like 25 or 7.50.' };
              draw();
              return;
            }
            const subject = subjects.length > 1 ? (val('subject') || subjects[0][0]) : subjects[0][0];
            const scope = subject.startsWith('worker:') ? { scope: 'worker', worker: subject.slice(7) } : { scope: subject };
            void act({ action: 'budget_set', requestID: form.requestID, ...scope, limitUsd: Math.round(limit * 100) / 100, period: val('period') || 'monthly' });
          });
        }

        function drawGoals(org, actionsOn) {
          const goals = Array.isArray(org.goals) ? org.goals : [];
          if (!goals.length && !(actionsOn && feature(org, 'goals'))) return;
          const ids = new Set(goals.map((goal) => goal.id));
          const depth = (goal) => {
            let level = 0;
            for (let parent = goal.parent; parent && ids.has(parent) && level < 2; level++) parent = (goals.find((g) => g.id === parent) || {}).parent;
            return level;
          };
          const ordered = [];
          const walk = (parent) => goals.filter((goal) => (goal.parent && ids.has(goal.parent) ? goal.parent : null) === parent)
            .forEach((goal) => { ordered.push(goal); walk(goal.id); });
          walk(null);
          const head = sectionHead(`Goals (${goals.length})`, actionsOn
            ? [mini('+ Goal', () => openForm('goal'), 'primary', { 'data-crew-act': 'goal-new' })] : []);
          const rows = ordered.map((goal) => {
            const progress = goalProgress(goal.progress);
            const dropping = state.form && state.form.kind === 'goal-drop' && state.form.values.goal === goal.id;
            return h('div', { cls: 'ocw-goal', 'data-crew-goal': text(goal.id), 'data-depth': String(depth(goal)) }, [
              h('div', { cls: 'ocw-row' }, [
                h('div', { cls: 'ocw-summary', text: text(goal.title), title: text(goal.id) }),
                actionsOn && !dropping ? h('div', { cls: 'ocw-mini-row' }, [
                  mini('Sub-goal', () => openForm('goal', null, { parent: goal.id }), null, { 'data-crew-act': 'goal-sub', 'aria-label': `Add a sub-goal to ${text(goal.title)}` }),
                  mini('Done', () => void act({ action: 'goal_update', requestID: newRequestID(), goalID: goal.id, status: 'done' }), null, { 'data-crew-act': 'goal-done', 'aria-label': `Mark ${text(goal.title)} done` }),
                  mini('Drop', () => openForm('goal-drop', null, { goal: goal.id }), 'danger', { 'data-crew-act': 'goal-drop', 'aria-label': `Drop ${text(goal.title)}` }),
                ]) : null,
              ]),
              meter(progress.fraction),
              h('div', { cls: 'ocw-meta', text: progress.label }),
              dropping ? goalDropForm(goal) : null,
            ]);
          });
          body.appendChild(h('section', { cls: 'ocw-section', 'data-crew-section': 'goals' }, [
            head,
            formOpen('goal') ? goalForm() : null,
            ...rows,
            !goals.length && !formOpen('goal') ? h('div', { cls: 'ocw-meta', text: 'No goals yet. A goal groups tasks and counts their progress.' }) : null,
          ]));
        }

        function drawQueue(org, actionsOn, workers) {
          const jobs = Array.isArray(org.queued) ? org.queued : [];
          const schedules = Array.isArray(org.schedules) ? org.schedules : [];
          if (!(jobs.length || schedules.length || org.paused) && !(actionsOn && feature(org, 'queue'))) return;
          const label = { queued: 'Waiting', dispatching: 'Assigning', failed: 'Failed' };
          const buttons = actionsOn ? [
            mini('+ Task', () => openForm('queue'), 'primary', { 'data-crew-act': 'queue-new' }),
            org.paused
              ? mini('Resume queue', () => void act({ action: 'queue_resume', requestID: newRequestID() }), null, { 'data-crew-act': 'queue-resume' })
              : mini('Pause queue', () => void act({ action: 'queue_pause', requestID: newRequestID() }), null, { 'data-crew-act': 'queue-pause' }),
          ] : [];
          const cancel = (id, what) => mini('Cancel', () => void act({ action: 'queue_cancel', requestID: newRequestID(), itemID: id }), null, { 'data-crew-act': 'queue-cancel', 'aria-label': `Cancel ${what}` });
          body.appendChild(h('section', { cls: 'ocw-section', 'data-crew-section': 'queue' }, [
            sectionHead(`Queue (${jobs.filter((job) => job.status !== 'failed').length} waiting)${org.paused ? ' · paused' : ''}`, buttons),
            formOpen('queue') ? queueForm(workers) : null,
            ...jobs.map((job) => h('div', { cls: 'ocw-job', 'data-crew-job': text(job.id) }, [
              h('span', { cls: 'ocw-badge', 'data-tone': job.status === 'failed' ? 'red' : job.status === 'dispatching' ? 'blue' : null, text: label[job.status] || text(job.status) }),
              h('span', { text: `${job.worker ? `${text(job.worker)}: ` : ''}${text(job.text)}${job.error ? ` (${text(job.error)})` : ''}`, title: text(job.text) }),
              actionsOn && job.status !== 'dispatching' ? h('span', { cls: 'ocw-mini-row' }, [cancel(job.id, text(job.text))]) : null,
            ])),
            ...schedules.map((schedule) => h('div', { cls: 'ocw-job', 'data-crew-schedule': text(schedule.id) }, [
              h('span', { cls: 'ocw-badge', text: schedule.status === 'paused' ? 'Paused' : `Every ${text(schedule.every)}` }),
              h('span', { text: `${text(schedule.text)}${schedule.status === 'paused' ? '' : ` · next in ${span(Date.now(), schedule.nextRunAt)}`}`, title: text(schedule.text) }),
              actionsOn ? h('span', { cls: 'ocw-mini-row' }, [
                schedule.status === 'paused'
                  ? mini('Resume', () => void act({ action: 'queue_resume', requestID: newRequestID(), itemID: schedule.id }), null, { 'data-crew-act': 'schedule-resume' })
                  : mini('Pause', () => void act({ action: 'queue_pause', requestID: newRequestID(), itemID: schedule.id }), null, { 'data-crew-act': 'schedule-pause' }),
                mini('Remove', () => void act({ action: 'queue_cancel', requestID: newRequestID(), itemID: schedule.id }), 'danger', { 'data-crew-act': 'schedule-remove', 'aria-label': `Remove the schedule ${text(schedule.text)}` }),
              ]) : null,
            ])),
            !jobs.length && !schedules.length && !formOpen('queue') ? h('div', { cls: 'ocw-meta', text: 'Nothing queued. Queued tasks go to the next free worker without waking the manager.' }) : null,
          ]));
        }

        function drawBudgets(org, actionsOn, workers) {
          const own = workers.filter((w) => { const b = budgetOf(w.sessionID); return b && b.own && b.limit; });
          const any = (org.crewBudget && org.crewBudget.limit) || (org.eachBudget && org.eachBudget.limit) || own.length;
          if (!any && !(actionsOn && feature(org, 'budgets'))) return;
          const per = (period) => (period === 'total' ? 'in total' : 'per month');
          const remove = (input, label) => (actionsOn
            ? h('div', { cls: 'ocw-mini-row' }, [mini('Remove', () => void act({ action: 'budget_remove', requestID: newRequestID(), ...input }), 'danger', { 'data-crew-act': 'budget-remove', 'aria-label': `Remove the budget for ${label}` })])
            : null);
          const rows = [];
          if (org.crewBudget && org.crewBudget.limit) {
            const crew = org.crewBudget;
            rows.push(h('div', { cls: 'ocw-budget', 'data-crew-budget-row': 'crew' }, [
              h('div', { cls: 'ocw-row' }, [h('span', { text: `Whole crew: ${money(crew.spent)} of ${money(crew.limit)} ${crew.period === 'total' ? 'in total' : 'this month'}` }), remove({ scope: 'crew' }, 'the whole crew')]),
              meter(crew.spent / crew.limit),
            ]));
          }
          if (org.eachBudget && org.eachBudget.limit) {
            rows.push(h('div', { cls: 'ocw-budget', 'data-crew-budget-row': 'each' }, [
              h('div', { cls: 'ocw-row' }, [h('span', { text: `Each worker: ${money(org.eachBudget.limit)} ${per(org.eachBudget.period)}, unless it has its own` }), remove({ scope: 'each' }, 'each worker')]),
            ]));
          }
          for (const w of own) {
            const b = budgetOf(w.sessionID);
            rows.push(h('div', { cls: 'ocw-budget', 'data-crew-budget-row': w.sessionID }, [
              h('div', { cls: 'ocw-row' }, [h('span', { text: `${text(w.name)}: ${money(b.limit)} ${per(b.period)}` }), remove({ scope: 'worker', worker: w.sessionID }, text(w.name))]),
            ]));
          }
          const subjects = [['each', 'Each worker (unless it has its own)'], ['crew', 'The whole crew together'], ...workers.map((w) => [`worker:${w.sessionID}`, `Only ${w.name}`])];
          body.appendChild(h('section', { cls: 'ocw-section', 'data-crew-section': 'budgets' }, [
            sectionHead('Budgets', actionsOn ? [mini('+ Budget', () => openForm('budget'), 'primary', { 'data-crew-act': 'budget-new' })] : []),
            formOpen('budget') ? budgetForm(state.form, subjects) : null,
            ...rows,
            !rows.length && !formOpen('budget') ? h('div', { cls: 'ocw-meta', text: 'No budgets. Set one to cap what workers spend.' }) : null,
          ]));
        }

        function drawOrganization(org, actionsOn, workers) {
          drawGoals(org, actionsOn);
          drawQueue(org, actionsOn, workers);
          drawBudgets(org, actionsOn, workers);
        }

        // Which group of the crew list a worker is in. Each worker is in one.
        function groupOf(worker) {
          const task = worker.task;
          if (worker.retired) return 'fired';
          if (task && task.needs) return 'needs';
          if (worker.state === 'running' || (task && ['working', 'delivered', 'queued'].includes(task.phase))) return 'working';
          if (task && task.phase === 'review') return 'manager';
          return 'idle';
        }

        // How a worker's status mark moves, and its colour. It follows the
        // crew groups: working spins (or pulses while its task waits to
        // start), with the manager pulses, needs you rings until the person
        // opens the row, and the rest stand still. A sub-crew worker's needs
        // are its lead's, so they do not call for the person.
        function motionOf(worker, lead) {
          const task = worker.task;
          switch (groupOf(worker)) {
            case 'needs': {
              const tone = task.needs === 'delivery' ? 'red' : 'amber';
              return [lead || state.seenNeeds.has(needKey(worker)) ? 'still' : 'attention', tone];
            }
            case 'working':
              if (worker.state === 'running') return ['spin', 'green'];
              return ['pulse', task && task.phase === 'working' ? 'green' : 'gray'];
            case 'manager': return ['pulse', 'blue'];
            default: return ['still', 'gray'];
          }
        }

        function needKey(worker) {
          const task = worker.task || {};
          return [worker.sessionID, task.assignmentID, task.attemptID, task.needs].join('|');
        }

        function statusDot(worker, lead) {
          const [motion, tone] = motionOf(worker, lead);
          const dot = h('span', { cls: 'ocw-dot', 'data-tone': tone, 'data-motion': motion, 'data-crew-motion': motion, 'aria-hidden': 'true' });
          if (motion !== 'still' && dot.style && typeof dot.style.setProperty === 'function') {
            dot.style.setProperty('--ocw-sync', `-${Date.now() % MOTION_CYCLE_MS}ms`);
          }
          return dot;
        }

        // A row is open when the person opened it, when it holds a form, or by
        // default when it needs them or the crew is small enough to show all.
        function rowIsOpen(worker, small) {
          if (state.form && state.form.worker === worker.sessionID) return true;
          if (state.rowOpen.has(worker.sessionID)) return state.rowOpen.get(worker.sessionID);
          return Boolean(worker.task && worker.task.needs) || small;
        }

        function workerCard(worker, others, actionsOn, now, small) {
          const task = worker.task;
          const stateLabel = STATE_LABELS[worker.state] || 'Unknown';
          const since = worker.state === 'running' ? worker.busySince : worker.state === 'idle' ? worker.idleSince : null;
          const open = rowIsOpen(worker, small);
          const phase = task ? phaseOf(task) : null;
          const dot = statusDot(worker, false);
          // Touching a row that needs you (opening, closing, any button in
          // it) means it has been seen: its mark stops ringing.
          let ringing = motionOf(worker, false)[0] === 'attention';
          const seen = () => {
            if (!ringing) return;
            ringing = false;
            state.seenNeeds.add(needKey(worker));
            dot.setAttribute('data-motion', 'still');
            dot.setAttribute('data-crew-motion', 'still');
          };
          const card = h('article', {
            cls: 'ocw-card', 'data-crew-worker': worker.sessionID, 'data-open': open ? 'true' : 'false',
            'data-needs': task && task.needs ? task.needs : null, 'data-retired': worker.retired ? 'true' : null,
          }, [
            // One line: who, where its task stands, what it is, and when.
            h('button', {
              type: 'button', cls: 'ocw-rowhead', 'data-crew-row': worker.sessionID, 'aria-expanded': open ? 'true' : 'false',
              title: `${worker.name}: ${worker.retired ? 'Fired · ' : ''}${stateLabel}${since ? ` ${span(since, now)}` : ''}`,
              onclick: () => {
                seen();
                ui.setRow(worker.sessionID, !open);
                if (open && state.form && state.form.worker === worker.sessionID) state.form = null;
                draw();
              },
            }, [
              dot,
              h('span', { cls: 'ocw-rowname', text: worker.name }),
              phase
                ? h('span', { cls: 'ocw-badge', 'data-tone': phase[1], 'data-crew-phase': text(task.phase), text: phase[0] })
                : h('span', { cls: 'ocw-badge', text: worker.retired ? 'Fired' : 'No task' }),
              h('span', { cls: 'ocw-rowtask', text: task ? task.summary || '(no task text)' : worker.role || '' }),
              h('span', { cls: 'ocw-rowago', text: task ? ago(task.updatedAt, now).replace(' ago', '') : '' }),
            ]),
          ]);
          if (task && task.needs) {
            card.addEventListener('pointerdown', seen);
            card.addEventListener('keydown', seen);
          }
          if (!open) return card;

          const detail = h('div', { cls: 'ocw-rowbody' }, [
            h('div', { cls: 'ocw-row' }, [
              h('span', { cls: 'ocw-role', text: worker.role || '' }),
              h('span', { cls: 'ocw-state', 'data-crew-state': text(worker.state), text: `${worker.retired ? 'Fired · ' : ''}${stateLabel}${since ? ` ${span(since, now)}` : ''}` }),
            ]),
            taskBlock(worker, now),
            replyBlock(worker, now),
            modelLine(worker.model, worker.sessionID),
            budgetLine(budgetOf(worker.sessionID)),
            worker.retired ? null : subCrewBlock(worker.crew, now, 1),
          ]);
          card.appendChild(detail);

          const formHere = state.form && state.form.worker === worker.sessionID ? workerForm(worker, others) : null;
          // The next step leads; everything else is under the ••• menu.
          const buttons = [];
          const more = [];
          if (actionsOn && !worker.retired) {
            if (task && task.canReview) {
              // The manager reviews; these stay as an override, and lead
              // only once the review is the person's.
              buttons.push(button('Accept', () => {
                void act({ action: 'review', requestID: newRequestID(), assignmentID: task.assignmentID, attemptID: task.attemptID, decision: 'accepted' });
              }, task.needs ? 'primary' : null, { 'data-crew-act': 'accept' }));
              buttons.push(button('Ask for changes', () => openForm('changes', worker.sessionID), null, { 'data-crew-act': 'changes' }));
            }
            if (task && task.canRetry) buttons.push(button('Retry', () => openForm('retry', worker.sessionID), task.needs ? 'primary' : null, { 'data-crew-act': 'retry' }));
            if (task && task.canHandOff) buttons.push(button('Reassign', () => openForm('handoff', worker.sessionID), null, { 'data-crew-act': 'handoff' }));
            // Assign is the main action only for a worker with nothing open.
            const free = !task || task.phase === 'done' || task.phase === 'closed';
            const assign = button(free ? 'Assign' : 'Assign another task', () => openForm('assign', worker.sessionID), free ? 'primary' : null, { 'data-crew-act': 'assign' });
            if (free) buttons.push(assign); else more.push(assign);
            if (worker.state === 'running') buttons.push(button('Stop', () => openForm('stop', worker.sessionID), 'danger', { 'data-crew-act': 'stop' }));
            if (task && task.canClose) more.push(button('Close task', () => openForm('close', worker.sessionID), null, { 'data-crew-act': 'close' }));
            const org = organization();
            if (org && feature(org, 'budgets')) more.push(button('Set budget', () => openForm('budget', worker.sessionID), null, { 'data-crew-act': 'budget' }));
            more.push(button('Fire', () => openForm('fire', worker.sessionID), 'danger', { 'data-crew-act': 'fire' }));
          }
          buttons.push(button('Open chat', () => openWorker(worker.sessionID), 'ghost', { 'data-crew-open': worker.sessionID, 'aria-label': `Open worker ${worker.name}` }));
          if (formHere) {
            detail.appendChild(formHere);
          } else {
            const row = h('div', { cls: 'ocw-actions' }, buttons);
            if (more.length) {
              row.appendChild(h('details', { cls: 'ocw-more' }, [
                h('summary', { text: '•••', title: 'More actions', 'aria-label': `More actions for ${worker.name}` }),
                h('div', {}, more),
              ]));
            }
            detail.appendChild(row);
          }
          return card;
        }

        function drawNotice() {
          clear(noticeHost);
          if (!state.notice) return;
          noticeHost.appendChild(h('div', { cls: 'ocw-notice', 'data-tone': state.notice.tone, 'data-crew-notice': state.notice.tone, role: 'status' }, [
            h('span', { text: state.notice.text }),
            h('button', { type: 'button', cls: 'ocw-icon', 'aria-label': 'Dismiss', text: '×', onclick: () => { state.notice = null; draw(); } }),
          ]));
        }

        function drawEmpty(message, extra) {
          body.appendChild(h('div', { cls: 'ocw-empty' }, [h('div', { text: message }), ...(extra || [])]));
        }

        const GROUPS = [
          ['needs', 'Needs you'], ['working', 'Working'], ['manager', 'With the manager'], ['idle', 'Idle and done'], ['fired', 'Fired'],
        ];
        const SMALL_CREW = 3;   // up to this many workers, every row starts open

        // Is the overview loaded and usable? Otherwise says why in the body.
        function overviewReady() {
          const scope = currentScope();
          const result = state.overview;
          if (!scope.manager) { drawEmpty('Open a session to see its crew.'); return null; }
          if (!scope.serverID || !scope.directory.trim()) { drawEmpty('Waiting for this session to finish loading.'); return null; }
          if (!result) { drawEmpty('Loading the crew…'); return null; }
          if (result.status === 'unavailable') { drawEmpty("This session's crew is not visible from this window."); return null; }
          if (result.status !== 'ok') {
            drawEmpty(`Could not load the crew: ${text(result.reason || result.message)}`, [button('Try again', () => requestLoad('manual'))]);
            return null;
          }
          return result;
        }

        function matchesQuery(worker, query) {
          if (!query) return true;
          const hay = [worker.name, worker.role, worker.task && worker.task.summary].filter(Boolean).join('\n').toLowerCase();
          return hay.includes(query);
        }

        // The filter chips in the top bar: each group's count, and a click
        // shows only that group. Also the sub-crew and crew budget counts.
        function drawCrewBar(result, groups, counts) {
          clear(chipsHost);
          clear(hireHost);
          const actionsOn = result && result.status === 'ok' && result.actions === true;
          if (actionsOn) hireHost.appendChild(hireButton);
          const any = result && Array.isArray(result.workers) && result.workers.length > 0;
          if (any || state.crewQuery) crewSearch.removeAttribute('hidden'); else crewSearch.setAttribute('hidden', 'hidden');
          if (!result || result.status !== 'ok') return;
          const total = GROUPS.filter(([id]) => id !== 'fired').reduce((n, [id]) => n + groups[id].length, 0);
          const chip = (id, label, tone) => h('button', {
            type: 'button', cls: 'ocw-chip', 'data-tone': tone || null, 'data-crew-count': id,
            'aria-pressed': state.crewFilter === id ? 'true' : 'false',
            text: label, onclick: () => { state.crewFilter = state.crewFilter === id ? '' : id; draw(); },
          });
          chipsHost.appendChild(h('button', {
            type: 'button', cls: 'ocw-chip', 'data-crew-count': 'all', 'aria-pressed': state.crewFilter ? 'false' : 'true',
            text: `All ${total}`, onclick: () => { state.crewFilter = ''; draw(); },
          }));
          const n = (id) => groups[id].length;
          if (n('needs')) chipsHost.appendChild(chip('needs', `${n('needs')} need${n('needs') === 1 ? 's' : ''} you`, 'amber'));
          if (n('working')) chipsHost.appendChild(h('span', {}, [chip('working', `${n('working')} working`, 'green')]));
          if (n('manager')) chipsHost.appendChild(chip('manager', `${n('manager')} with the manager`, 'blue'));
          if (n('idle')) chipsHost.appendChild(chip('idle', `${n('idle')} idle`));
          if (counts.subWorkers) chipsHost.appendChild(h('span', { cls: 'ocw-chip', 'data-static': 'true', 'data-crew-count': 'sub', text: `${counts.subWorkers} in sub-crews` }));
          const org = organization();
          if (org && org.crewBudget && org.crewBudget.limit) {
            const crew = org.crewBudget;
            chipsHost.appendChild(h('span', { cls: 'ocw-chip', 'data-static': 'true', 'data-tone': crew.spent >= crew.limit ? 'amber' : null, 'data-crew-count': 'budget',
              text: `Crew ${money(crew.spent)} of ${money(crew.limit)}${crew.period === 'total' ? '' : ' this month'}` }));
          }
        }

        function drawCrew() {
          const result = overviewReady();
          const now = Date.now();
          if (!result) { drawCrewBar(null); return; }
          const workers = Array.isArray(result.workers) ? result.workers : [];
          const actionsOn = result.actions === true;
          const counts = result.counts || {};
          const groups = Object.fromEntries(GROUPS.map(([id]) => [id, []]));
          for (const worker of workers) groups[groupOf(worker)].push(worker);
          // Forget seen needs that are over, so a new one rings again.
          const openNeeds = new Set(groups.needs.map(needKey));
          for (const key of state.seenNeeds) if (!openNeeds.has(key)) state.seenNeeds.delete(key);
          drawCrewBar(result, groups, counts);
          if (state.form && state.form.kind === 'hire') body.appendChild(hireForm());

          const active = workers.filter((worker) => !worker.retired);
          if (!workers.length) {
            drawEmpty(actionsOn ? 'No workers yet. Hire one to get started.' : 'No workers yet. Ask the manager session to hire one.',
              actionsOn && !(state.form && state.form.kind === 'hire') ? [button('Hire a worker', () => openForm('hire'), 'primary')] : []);
          }
          const query = state.crewQuery.trim().toLowerCase();
          const small = active.length <= SMALL_CREW;
          let shown = 0;
          for (const [id, title] of GROUPS) {
            if (state.crewFilter && state.crewFilter !== id) continue;
            const list = groups[id].filter((worker) => matchesQuery(worker, query));
            if (!list.length) continue;
            shown += list.length;
            const folded = !query && !state.crewFilter &&
              (state.groupShut.has(id) ? state.groupShut.get(id) : id === 'idle');
            body.appendChild(h('section', { cls: 'ocw-section', 'data-crew-section': id, 'data-folded': folded ? 'true' : 'false' }, [
              h('button', {
                type: 'button', cls: 'ocw-group-head', 'data-crew-group': id, 'aria-expanded': folded ? 'false' : 'true',
                onclick: () => { ui.setGroup(id, !folded); draw(); },
              }, [h('span', { cls: 'ocw-caret', 'aria-hidden': 'true', text: folded ? '▸' : '▾' }), h('span', { cls: 'ocw-section-title', text: `${title} (${list.length})` })]),
              folded ? null : h('div', { cls: 'ocw-group' },
                list.map((worker) => workerCard(worker, active.filter((other) => other.sessionID !== worker.sessionID), actionsOn, now, small))),
            ]));
          }
          if (workers.length && !shown) {
            drawEmpty(query ? `No worker matches "${state.crewQuery.trim()}".` : 'Nobody in this group right now.',
              [button('Show everyone', () => { state.crewFilter = ''; state.crewQuery = ''; crewSearch.value = ''; draw(); })]);
          }

          const toggle = h('input', { type: 'checkbox', 'data-crew-all': 'input', 'aria-label': 'Show fired workers' });
          toggle.checked = state.retired;
          toggle.addEventListener('change', () => { state.retired = toggle.checked === true; requestLoad('manual'); });
          body.appendChild(h('div', { cls: 'ocw-foot' }, [
            h('label', {}, [toggle, h('span', { text: `Show fired workers${counts.retired ? ` (${counts.retired})` : ''}` })]),
            h('span', { text: actionsOn ? '' : 'Read-only: panel actions are off.' }),
          ]));
          body.setAttribute('data-crew-rows', workers.length ? 'present' : 'empty');
          const list = Array.isArray(result.notes) ? result.notes.filter((note) => typeof note === 'string' && note) : [];
          notes.textContent = list.join(' ');
          notes.setAttribute('data-crew-notes', list.length ? 'present' : 'none');
        }

        // The Plan tab: goals, the queue, schedules and budgets.
        function drawPlan() {
          const result = overviewReady();
          if (!result) return;
          const org = organization();
          if (!org) {
            drawEmpty('Goals, the queue and budgets are turned off for this crew.');
            return;
          }
          const workers = Array.isArray(result.workers) ? result.workers : [];
          drawOrganization(org, result.actions === true, workers.filter((worker) => !worker.retired));
          body.setAttribute('data-crew-rows', 'present');
        }

        // ---- notes view ---------------------------------------------------

        function noteForm() {
          const form = state.form;
          return formFrame('Add a note for the crew', [
            field(form, 'text', 'Note', { required: true, placeholder: 'One line: what is known' }),
            h('div', { cls: 'ocw-form-row' }, [
              field(form, 'noteKind', 'Kind', { options: NOTE_KINDS }),
              field(form, 'confidence', 'Confidence', { options: CONFIDENCE }),
            ]),
            field(form, 'source', 'Source', { placeholder: 'File, host, command or link' }),
            field(form, 'evidence', 'Evidence', { multiline: true, placeholder: 'Log lines, output or quotes' }),
          ], 'Add note', () => {
            if (!filled(['text', 'the note'])) return;
            void act({
              action: 'note_post', requestID: form.requestID, text: val('text').replace(/\s+/g, ' ').slice(0, 500),
              noteKind: val('noteKind') || 'finding', confidence: val('confidence') || 'medium',
              ...(val('source') ? { source: val('source').replace(/\s+/g, ' ').slice(0, 300) } : {}),
              ...(val('evidence') ? { evidence: val('evidence').slice(0, 2000) } : {}),
            });
          });
        }

        function retractForm(note) {
          const form = state.form;
          return formFrame('Retract this note? It stays in the export as withdrawn.', [
            field(form, 'reason', 'Why', { placeholder: 'For example: false positive, test traffic' }),
          ], 'Retract', () => {
            void act({ action: 'note_retract', requestID: form.requestID, noteID: note.id, ...(val('reason') ? { reason: val('reason').replace(/\s+/g, ' ').slice(0, 300) } : {}) });
          }, 'danger');
        }

        async function exportNotes() {
          const scope = currentScope();
          const client = scope.server && scope.server.client;
          if (!scope.manager || !client || typeof client.rpc !== 'function' || state.pending) return;
          state.pending = true;
          draw();
          let result;
          try {
            result = await client.rpc(DEFINITION).crewNotes({ manager: scope.manager, markdown: true }, { location: { directory: scope.directory } });
          } catch (error) {
            result = { status: 'error', reason: error && error.message ? String(error.message) : 'The request failed.' };
          }
          state.pending = false;
          if (currentScope().key !== scope.key || state.disposed) return;
          if (result && result.status === 'ok' && typeof result.markdown === 'string') {
            state.form = { kind: 'note-export', worker: null, requestID: newRequestID(), values: {} };
            state.exported = result.markdown;
            state.notice = null;
          } else {
            state.notice = { tone: 'error', text: `Could not export the notes: ${text(result && (result.reason || result.message))}` };
          }
          draw();
        }

        function copyExport() {
          const markdown = state.exported || '';
          const done = (ok) => {
            state.notice = ok ? { tone: 'ok', text: 'Copied the notes as Markdown.' } : { tone: 'error', text: 'This window could not copy. Select the text and copy it.' };
            draw();
          };
          try {
            const clipboard = typeof navigator !== 'undefined' && navigator.clipboard;
            if (clipboard && typeof clipboard.writeText === 'function') { clipboard.writeText(markdown).then(() => done(true), () => done(false)); return; }
          } catch (error) { /* fall through */ }
          done(false);
        }

        function downloadExport() {
          try {
            const blob = new Blob([state.exported || ''], { type: 'text/markdown' });
            const url = URL.createObjectURL(blob);
            const link = h('a', { href: url, download: `crew-notes-${new Date().toISOString().slice(0, 10)}.md` });
            const host = document.body || root;
            host.appendChild(link);
            link.click();
            host.removeChild(link);
            setTimeout(() => { try { URL.revokeObjectURL(url); } catch (error) { /* gone */ } }, 10_000);
          } catch (error) {
            state.notice = { tone: 'error', text: 'This window cannot save files. Copy the text instead.' };
            draw();
          }
        }

        function exportForm() {
          const area = h('textarea', { cls: 'ocw-export', readonly: 'readonly', 'aria-label': 'Crew notes as Markdown', 'data-crew-export': 'markdown' });
          area.value = state.exported || '';
          return h('div', { cls: 'ocw-form', 'data-crew-form': 'note-export' }, [
            h('div', { cls: 'ocw-form-title', text: 'Crew notes as Markdown' }),
            area,
            h('div', { cls: 'ocw-actions' }, [
              button('Copy', copyExport, 'primary', { 'data-crew-act': 'notes-copy' }),
              button('Save .md', downloadExport, null, { 'data-crew-act': 'notes-save' }),
              button('Close', closeForm, 'ghost'),
            ]),
          ]);
        }

        function noteCard(note, actionsOn, now) {
          const evidence = typeof note.evidence === 'string' ? note.evidence : '';
          const long = evidence.length > EVIDENCE_PREVIEW;
          const open = state.noteOpen.has(note.id);
          const retracting = state.form && state.form.kind === 'note-retract' && state.form.values.note === note.id;
          const active = note.status === 'active';
          const tags = Array.isArray(note.tags) ? note.tags.filter((tag) => typeof tag === 'string') : [];
          const meta = [
            note.via === 'panel' ? 'You (panel)' : text(note.author), ago(note.createdAt, now),
            note.source ? `Source: ${text(note.source)}` : null, tags.length ? tags.map((tag) => `#${tag}`).join(' ') : null,
            note.assignmentID ? text(note.assignmentID) : null,
          ].filter(Boolean).join(' · ');
          const withdrawn = note.status === 'retracted' ? `Retracted${note.statusReason ? `: ${text(note.statusReason)}` : ''}`
            : note.status === 'superseded' ? `Replaced by ${text(note.replacedBy)}` : null;
          return h('article', { cls: 'ocw-card ocw-note', 'data-crew-note': text(note.id), 'data-status': active ? null : text(note.status) }, [
            h('div', { cls: 'ocw-row' }, [
              h('div', { cls: 'ocw-mini-row' }, [
                h('span', { cls: 'ocw-badge', 'data-tone': NOTE_KIND_TONES[note.kind] || null, text: NOTE_KIND_LABELS[note.kind] || text(note.kind) }),
                h('span', { cls: 'ocw-badge', 'data-tone': note.confidence === 'high' ? 'green' : null, text: `${capitalize(text(note.confidence))} confidence` }),
                note.corroborations > 0 ? h('span', { cls: 'ocw-badge', 'data-tone': 'green', text: `Confirmed by ${note.corroborations + 1}` }) : null,
              ]),
              actionsOn && active && !retracting
                ? mini('Retract', () => openForm('note-retract', null, { note: note.id }), 'danger', { 'data-crew-act': 'note-retract', 'aria-label': `Retract the note ${text(note.text)}` })
                : null,
            ]),
            h('div', { cls: 'ocw-summary', text: text(note.text) }),
            evidence ? h('pre', { cls: 'ocw-evidence', 'data-crew-evidence': open || !long ? 'full' : 'preview', text: open || !long ? evidence : `${evidence.slice(0, EVIDENCE_PREVIEW)}…` }) : null,
            long ? h('div', {}, [mini(open ? 'Show less' : 'Show all evidence', () => {
              if (open) state.noteOpen.delete(note.id); else state.noteOpen.add(note.id);
              draw();
            }, null, { 'data-crew-act': 'note-evidence' })]) : null,
            h('div', { cls: 'ocw-meta', text: meta }),
            withdrawn ? h('div', { cls: 'ocw-meta', text: withdrawn }) : null,
            note.replaces ? h('div', { cls: 'ocw-meta', text: `Corrects ${text(note.replaces)}` }) : null,
            retracting ? retractForm(note) : null,
          ]);
        }

        function drawNotes() {
          const scope = currentScope();
          const result = state.notes;
          const now = Date.now();
          if (!scope.manager) { drawEmpty('Open a session to see its crew notes.'); return; }
          if (!scope.serverID || !scope.directory.trim()) { drawEmpty('Waiting for this session to finish loading.'); return; }
          if (!result) { drawEmpty('Loading notes…'); return; }
          if (result.status === 'disabled') { drawEmpty('Crew notes are turned off in this install (plugin option notes).'); return; }
          if (result.status === 'unavailable') { drawEmpty("This session's crew notes are not visible from this window."); return; }
          if (result.status !== 'ok') {
            drawEmpty(`Could not load the notes: ${text(result.reason || result.message)}`, [button('Try again', () => requestLoad('manual'))]);
            return;
          }
          if (!result.board) { drawEmpty('No crew yet. Notes start once this session hires a worker.'); return; }
          const actionsOn = result.actions === true;
          const counts = result.counts || {};
          const list = Array.isArray(result.notes) ? result.notes : [];
          const chips = [h('span', { cls: 'ocw-chip', 'data-crew-count': 'notes', text: `${counts.active || 0} active` })];
          for (const [kind] of NOTE_KINDS) {
            if (counts[kind]) chips.push(h('span', { cls: 'ocw-chip', 'data-crew-count': kind, text: `${counts[kind]} ${NOTE_COUNTS[kind][counts[kind] === 1 ? 0 : 1]}` }));
          }
          const buttons = [
            actionsOn ? button('+ Note', () => openForm('note', null, { noteKind: 'finding', confidence: 'medium' }), 'primary', { 'data-crew-act': 'note-new' }) : null,
            counts.active || counts.closed ? button('Export', () => void exportNotes(), null, { 'data-crew-act': 'notes-export' }) : null,
          ].filter(Boolean);
          body.appendChild(h('div', { cls: 'ocw-bar' }, [h('div', { cls: 'ocw-chips' }, chips), buttons.length ? h('div', { cls: 'ocw-actions' }, buttons) : null]));
          if (formOpen('note')) body.appendChild(noteForm());
          if (formOpen('note-export')) body.appendChild(exportForm());
          if (!result.own) body.appendChild(h('div', { cls: 'ocw-meta', text: 'These are the notes of the crew this session works in.' }));
          const filtered = !!(state.noteQuery.trim() || state.noteKind);
          if (!list.length) {
            drawEmpty(filtered ? 'No notes match.' : 'No notes yet. Workers post findings here with opencrew_notes when a task asks them to; nobody is woken by a note.');
          }
          body.appendChild(h('section', { cls: 'ocw-section', 'data-crew-section': 'notes' }, list.map((note) => noteCard(note, actionsOn, now))));
          if (typeof result.nextCursor === 'string' && result.nextCursor) {
            body.appendChild(button('Older notes', () => { state.noteCursor = result.nextCursor; requestLoad('manual'); }, null, { 'data-crew-act': 'notes-older' }));
          }
          if (state.noteCursor) body.appendChild(button('Newest notes', () => { state.noteCursor = null; requestLoad('manual'); }, 'ghost'));
          body.setAttribute('data-crew-rows', list.length ? 'present' : 'empty');
        }

        // ---- runs view (run controller, unchanged semantics) ----------------

        function runStatusLabel(value) {
          if (value === 'attention') return 'Needs attention';
          if (value === 'ready_for_decision') return 'Ready for decision (not accepted work)';
          return text(value);
        }

        function runCard(run) {
          const steps = Array.isArray(run.steps) ? run.steps : [];
          const now = Date.now();
          const headers = ['Phase', 'Slot', 'Worker', 'State', 'Work', 'Updated', ''];
          const table = h('table', {}, [
            h('tr', {}, headers.map((label) => h('th', { scope: 'col', text: label }))),
            ...steps.map((step) => h('tr', { 'data-crew-worker': typeof step.worker === 'string' ? step.worker : '' }, [
              h('td', { text: text(step.phase) }), h('td', { text: text(step.slot) }),
              h('td', { cls: 'ocw-ids', text: text(step.worker) }), h('td', { text: text(step.state) }),
              h('td', { text: text(step.workState) }), h('td', { text: ago(step.updatedAt, now) || '-' }),
              h('td', {}, [typeof step.worker === 'string' && step.worker ? button('Open', () => openWorker(step.worker), 'ghost', { 'data-crew-open': step.worker }) : null]),
            ])),
          ]);
          return h('div', { cls: 'ocw-run', 'data-crew-run': text(run.runID) }, [
            h('div', { cls: 'ocw-row' }, [
              h('span', { cls: 'ocw-ids', text: text(run.runID) }),
              h('span', { cls: 'ocw-badge', 'data-tone': run.status === 'attention' ? 'amber' : 'gray', text: runStatusLabel(run.status) }),
            ]),
            steps.length ? table : h('div', { cls: 'ocw-meta', text: 'No current steps are visible for this run.' }),
          ]);
        }

        function drawRuns() {
          const scope = currentScope();
          const result = state.runs;
          if (!scope.manager) { drawEmpty('Open a session to see its runs.'); return; }
          if (!result) { drawEmpty('Loading runs…'); return; }
          if (result.status !== 'ok') { drawEmpty(`Runs are not available: ${text(result.reason || result.message)}`); return; }
          const runs = Array.isArray(result.runs) ? result.runs : [];
          if (!runs.length) drawEmpty('No runs yet. Runs appear when the manager starts a review run.');
          for (const run of runs) body.appendChild(runCard(run));
          if (typeof result.nextCursor === 'string' && result.nextCursor) {
            body.appendChild(button('Older runs', () => { state.runCursor = result.nextCursor; requestLoad('manual'); }));
          }
          if (state.runCursor) body.appendChild(button('Newest runs', () => { state.runCursor = null; requestLoad('manual'); }, 'ghost'));
          body.setAttribute('data-crew-rows', runs.length ? 'present' : 'empty');
          const list = Array.isArray(result.notes) ? result.notes.filter((note) => typeof note === 'string' && note) : [];
          notes.textContent = list.join(' ');
          notes.setAttribute('data-crew-notes', list.length ? 'present' : 'none');
        }

        // The sticky top bar needs a solid background: borrow the host's, since
        // the panel itself is transparent. Falls back to the system Canvas.
        function matchBackground() {
          if (typeof getComputedStyle !== 'function' || !root.parentElement) return;
          try {
            for (let node = root.parentElement; node && node.nodeType === 1; node = node.parentElement) {
              const color = getComputedStyle(node).backgroundColor;
              if (color && color !== 'transparent' && !/rgba\([^)]*,\s*0\)$/.test(color)) {
                if (root.style.getPropertyValue('--ocw-bg') !== color) root.style.setProperty('--ocw-bg', color);
                return;
              }
            }
          } catch (error) { /* keep the fallback */ }
        }

        // OpenCode's own motion setting, if any, sits on its root element.
        function matchMotion() {
          const host = typeof document !== 'undefined' && document.documentElement
            && typeof document.documentElement.getAttribute === 'function' ? document.documentElement.getAttribute('data-motion') : null;
          if (host === 'reduce' || host === 'full') root.setAttribute('data-host-motion', host);
          else if (typeof root.removeAttribute === 'function') root.removeAttribute('data-host-motion');
        }

        // Kit's mood follows the top crew: someone needs the person, a report
        // was just accepted, someone is working, or all is quiet. A report
        // counts as just accepted when a task seen at the last draw turned
        // done, or a worker new since then shows up with a task done just now
        // (hired, done and accepted between two refreshes).
        let kitTimer = null;
        function drawKit() {
          const overview = state.overview && state.overview.status === 'ok' ? state.overview : null;
          const workers = overview && Array.isArray(overview.workers) ? overview.workers.filter((worker) => !worker.retired) : [];
          const now = Date.now();
          if (overview) {
            const phases = new Map(workers.map((worker) => [worker.sessionID, worker.task ? worker.task.phase : null]));
            const accepted = state.kitPhases && workers.some((worker) => phases.get(worker.sessionID) === 'done'
              && (state.kitPhases.has(worker.sessionID) ? state.kitPhases.get(worker.sessionID) !== 'done'
                : typeof worker.task.updatedAt === 'number' && now - worker.task.updatedAt < KIT_CHEER_MS));
            state.kitPhases = phases;
            if (accepted) {
              state.kitCheerUntil = now + KIT_CHEER_MS;
              if (kitTimer) clearTimeout(kitTimer);
              kitTimer = setTimeout(() => { kitTimer = null; if (!state.disposed) drawKit(); }, KIT_CHEER_MS + 50);
              if (kitTimer && typeof kitTimer.unref === 'function') kitTimer.unref();
            }
          }
          const count = (group) => workers.filter((worker) => groupOf(worker) === group).length;
          const needs = count('needs');
          const working = count('working');
          const manager = count('manager');
          let mood = 'idle';
          let say = '';
          if (needs) { mood = 'needs'; say = needs === 1 ? '1 needs you' : `${needs} need you`; }
          else if (state.kitCheerUntil > now) { mood = 'celebrate'; say = 'Report accepted'; }
          else if (working) { mood = 'working'; say = `${working} working`; }
          else if (manager) say = manager === 1 ? '1 report with the manager' : `${manager} reports with the manager`;
          else if (overview) say = workers.length ? 'All quiet' : 'No crew yet';
          kit.setAttribute('data-mood', mood);
          kit.setAttribute('data-crew-mascot', mood);
          if (kitSay.textContent !== say) kitSay.textContent = say;
        }

        function draw() {
          if (state.disposed) return;
          matchBackground();
          matchMotion();
          state.held = false;
          for (const name of VIEWS) tabs.get(name).setAttribute('aria-pressed', name === state.view ? 'true' : 'false');
          const board = state.notes && state.notes.status === 'ok' && state.notes.counts ? state.notes.counts.active
            : state.overview && state.overview.noteBoard ? state.overview.noteBoard.active : 0;
          tabs.get('notes').textContent = board ? `Notes (${board})` : 'Notes';
          const overview = state.overview && state.overview.status === 'ok' ? state.overview : null;
          const crewSize = overview && Array.isArray(overview.workers) ? overview.workers.filter((worker) => !worker.retired).length : 0;
          tabs.get('crew').textContent = crewSize ? `Crew (${crewSize})` : 'Crew';
          drawKit();
          // Plan shows only for a crew with goals, the queue or budgets on.
          const planOff = overview && !organization() && state.view !== 'plan';
          if (planOff) tabs.get('plan').setAttribute('hidden', 'hidden'); else tabs.get('plan').removeAttribute('hidden');
          if (state.view === 'notes') noteBar.removeAttribute('hidden'); else noteBar.setAttribute('hidden', 'hidden');
          if (state.view === 'crew') crewBar.removeAttribute('hidden'); else crewBar.setAttribute('hidden', 'hidden');
          root.setAttribute('data-crew-current-view', state.view);
          // The panel itself scrolls; a live redraw keeps the reader's place.
          const scrolled = root.scrollTop;
          drawNotice();
          clear(body);
          notes.textContent = '';
          notes.setAttribute('data-crew-notes', 'none');
          body.setAttribute('data-crew-rows', 'empty');
          if (state.view === 'runs') drawRuns(); else if (state.view === 'notes') drawNotes();
          else if (state.view === 'plan') drawPlan(); else drawCrew();
          renderClock();
          if (scrolled && root.scrollTop !== scrolled) root.scrollTop = scrolled;
        }

        function switchView(name) {
          if (!VIEWS.includes(name) || name === state.view) return;
          state.view = name;
          state.form = null;
          state.exported = null;
          state.seq += 1; // drop a reply that belongs to the other view
          state.busy = false;
          root.scrollTop = 0; // a new view starts at its top
          draw();
          requestLoad('manual');
        }

        // ---- lifetime -----------------------------------------------------

        let seenConnected = false;
        function dispose() {
          if (state.disposed) return;
          state.disposed = true;
          unsubscribe();
          if (debounceTimer) clearTimeout(debounceTimer);
          if (searchTimer) clearTimeout(searchTimer);
          if (kitTimer) clearTimeout(kitTimer);
          for (const id of timers) clearInterval(id);
          if (motionWatch) motionWatch.disconnect();
        }

        // Follow OpenCode's own motion setting as soon as it changes.
        let motionWatch = null;
        if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.documentElement) {
          try {
            motionWatch = new MutationObserver(() => { if (!state.disposed) matchMotion(); });
            motionWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-motion'] });
          } catch (error) { motionWatch = null; /* each draw still copies it */ }
        }

        every(WATCH_MS, () => {
          if (root.isConnected === true) seenConnected = true;
          else if (root.isConnected === false && seenConnected) { dispose(); return; }
          checkScope();
        });
        every(SAFETY_REFRESH_MS, () => {
          const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
          if (!hidden && Date.now() - state.lastLoad >= SAFETY_REFRESH_MS - 1000) requestLoad('safety');
        });
        every(CLOCK_MS, () => { if (!state.busy) renderClock(); });
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', () => {
            if (!state.disposed && document.visibilityState === 'visible') requestLoad('event');
          });
        }
        if (ctx.signal && typeof ctx.signal.addEventListener === 'function') ctx.signal.addEventListener('abort', dispose, { once: true });
        if (solid) {
          try {
            solid.createEffect(() => {
              void currentScope().key; // tracks props.session
              Promise.resolve().then(checkScope);
            });
            if (typeof solid.onCleanup === 'function') solid.onCleanup(dispose);
          } catch (error) { /* the one-second check still follows the session */ }
        }

        checkScope();
        return root;
      },
    });

    const openPanel = () => {
      const session = ctx.sessions.current();
      if (session) ctx.layout.open(`${ctx.id}:main`, session);
    };
    ctx.add(gui.Command, { id: 'open', title: 'OpenCrew: open panel', keywords: 'opencrew crew workers hire assign', run: openPanel });
    // The icon is one of the desktop's own icon names, like Review's and Terminal's.
    ctx.add(gui.MenuItem, { menu: 'session.panel', id: 'open', title: 'OpenCrew', icon: MENU_ICON, order: 40, run: openPanel });

    // Keep the chat box on a worker's own model, whether or not the panel is
    // open. The effect reacts as the routed session, its model or the box's
    // model list change; the one-second check covers a Desktop without Solid.
    const syncComposer = composerModelSync(ctx);
    const syncTimer = setInterval(syncComposer, WATCH_MS);
    if (syncTimer && typeof syncTimer.unref === 'function') syncTimer.unref();
    if (ctx.signal && typeof ctx.signal.addEventListener === 'function') ctx.signal.addEventListener('abort', () => clearInterval(syncTimer), { once: true });
    if (solid) {
      try { solid.createEffect(syncComposer); } catch (error) { /* the one-second check still runs */ }
    } else {
      syncComposer();
    }
  },
});

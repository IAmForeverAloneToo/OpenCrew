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
    crewSettings: {
      input: {
        type: 'object',
        properties: {
          manager: { type: 'string', minLength: 4, maxLength: 128 },
          set: {
            type: 'object',
            properties: {
              stallAfterMs: { type: 'number', minimum: 0, maximum: 86400000 },
              reviewAfterMs: { type: 'number', minimum: 0, maximum: 86400000 },
              keepWarmMs: { type: 'number', minimum: 0, maximum: 86400000 },
              reuseIdleWorkers: { type: 'boolean' },
              keepGoing: { type: 'boolean' },
              finalCheck: { type: 'boolean' },
            },
            additionalProperties: false,
          },
          reset: { type: 'array', maxItems: 6, items: { type: 'string', enum: ['stallAfterMs', 'reviewAfterMs', 'keepWarmMs', 'reuseIdleWorkers', 'keepGoing', 'finalCheck'] } },
          all: { type: 'boolean' },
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
            'note_post', 'note_retract', 'checklist_pause', 'checklist_resume', 'checklist_drop'] },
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

// ---- icons -----------------------------------------------------------------

// Drawn here on a 16 px grid instead of typed as characters, so they look the
// same whatever fonts the computer has. Each is a mask filled with the text
// colour, so it follows the hover state and whatever background is on.
const ICONS = {
  gear: "<path stroke-width='1.3' d='M6.41 3.26L6.67 1.03L9.33 1.03L9.59 3.26L11.31 4.25L13.37 3.36L14.71 5.67L12.9 7.01L12.9 8.99L14.71 10.33L13.37 12.64L11.31 11.75L9.59 12.74L9.33 14.97L6.67 14.97L6.41 12.74L4.69 11.75L2.63 12.64L1.29 10.33L3.1 8.99L3.1 7.01L1.29 5.67L2.63 3.36L4.69 4.25z'/><circle stroke-width='1.3' cx='8' cy='8' r='2.1'/>",
  refresh: "<path d='M13.5 8A5.5 5.5 0 1 1 11.6 3.9L13.5 5.5M13.5 2.2V5.5H10.2'/>",
  close: "<path d='M4.5 4.5l7 7M11.5 4.5l-7 7'/>",
  more: "<path stroke-width='3' d='M3.5 8h0M8 8h0M12.5 8h0'/>",
  down: "<path d='M4.5 6.5L8 10L11.5 6.5'/>",
  right: "<path d='M6.5 4.5L10 8L6.5 11.5'/>",
  open: "<circle cx='8' cy='8' r='4.8'/>",
  check: "<path stroke-width='1.8' d='M3.5 8.5L6.7 11.7L12.5 4.8'/>",
  dash: "<path stroke-width='2' d='M4.5 8h7'/>",
};
const ICON_CSS = `
.ocw-i{display:block;flex:none;width:16px;height:16px;background:currentColor;forced-color-adjust:none;
  -webkit-mask:center/100% 100% no-repeat;mask:center/100% 100% no-repeat}
${Object.entries(ICONS).map(([name, body]) => {
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='#000' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'>${body}</svg>`;
  const url = `url("data:image/svg+xml,${svg.replace(/#/g, '%23').replace(/</g, '%3C').replace(/>/g, '%3E')}")`;
  return `.ocw-i[data-icon=${name}]{-webkit-mask-image:${url};mask-image:${url}}`;
}).join('\n')}
`;
const icon = (name, props) => h('span', { cls: 'ocw-i', 'data-icon': name, 'aria-hidden': 'true', ...props });

// ---- styles ----------------------------------------------------------------

const CSS = `
.ocw{--oc-line:color-mix(in srgb,currentColor 14%,transparent);--oc-soft:color-mix(in srgb,currentColor 6%,transparent);--oc-mute:color-mix(in srgb,currentColor 62%,transparent);
  --oc-green:#2f9e5f;--oc-amber:#c98a12;--oc-red:#d0453f;--oc-blue:#3b7ddd;--oc-gray:color-mix(in srgb,currentColor 45%,transparent);
  font-size:13px;line-height:1.45;position:relative;display:flex;flex-direction:column;min-width:0;box-sizing:border-box;
  height:100%;min-height:0;flex:1 1 auto;overflow:hidden}
.ocw *{box-sizing:border-box}
.ocw-scroll{position:relative;z-index:1;flex:1 1 auto;min-height:0;min-width:0;padding:0 12px 20px;display:grid;gap:10px;align-content:start;
  overflow-y:auto;overscroll-behavior:contain}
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
.ocw-group-head>.ocw-i{width:14px;height:14px;margin-left:-3px}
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
.ocw-scroll>div:empty{display:none}
.ocw button,.ocw input,.ocw textarea,.ocw select{font:inherit;color:inherit}
.ocw-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.ocw-title{font-size:14px;font-weight:650;margin:0;letter-spacing:.01em}
.ocw-live{display:flex;align-items:center;gap:6px;color:var(--oc-mute);font-size:12px;white-space:nowrap}
.ocw-dot{width:8px;height:8px;border-radius:50%;background:var(--oc-gray);flex:none;display:inline-block}
.ocw-dot[data-tone=green]{background:var(--oc-green);box-shadow:0 0 0 3px color-mix(in srgb,var(--oc-green) 22%,transparent)}
.ocw-dot[data-tone=amber]{background:var(--oc-amber)}.ocw-dot[data-tone=red]{background:var(--oc-red)}.ocw-dot[data-tone=blue]{background:var(--oc-blue)}
/* Status motion. Working spins like OpenCode's busy mark: a 3 by 3 grid of
   dots with a lit hand stepping round it. With the manager and queued pulse
   softly; needs you sends out a slow ring until the row is opened. The dot by
   Live sends one out while updates are arriving. Everything else stands still, so motion always means something. --ocw-sync starts each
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
.ocw-dot[data-motion=live]::after{content:'';position:absolute;inset:0;border-radius:inherit;background:var(--oc-green);
  animation:ocw-live 3s ease-in-out infinite;animation-delay:var(--ocw-sync,0s)}
.ocw-dot[data-motion=attention]::after{content:'';position:absolute;inset:0;border-radius:50%;background:inherit;
  animation:ocw-ring 2.4s ease-out infinite;animation-delay:var(--ocw-sync,0s)}
@keyframes ocw-spin{to{transform:rotate(1turn)}}
@keyframes ocw-pulse{0%,100%{opacity:.4}50%{opacity:1}}
@keyframes ocw-live{0%{transform:scale(1);opacity:.8}65%,100%{transform:scale(2.7);opacity:0}}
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
.ocw-icon{display:inline-flex;flex:none;background:none;border:0;padding:4px;border-radius:5px;cursor:pointer;color:var(--oc-mute)}
.ocw-live>.ocw-icon+.ocw-icon{margin-left:-4px}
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
.ocw-more>summary{list-style:none;cursor:pointer;color:var(--oc-mute);padding:5px 8px;border-radius:6px;width:fit-content}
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

// ---- the settings view ----------------------------------------------------
// The gear in the top bar opens it.
const CHECKLIST_CSS = `
.ocw-check{padding:9px 11px;display:grid;gap:7px;min-width:0}
.ocw-check-bar{height:5px;border-radius:999px;background:color-mix(in srgb,currentColor 14%,transparent);overflow:hidden}
.ocw-check-bar>span{display:block;height:100%;background:var(--ocw-accent,var(--oc-green));border-radius:inherit}
.ocw-check-list{list-style:none;margin:0;padding:0;display:grid;gap:4px;font-size:12px}
.ocw-check-list>li{display:grid;grid-template-columns:16px minmax(0,1fr);gap:6px;overflow-wrap:anywhere}
.ocw-check-list>li[data-item=done],.ocw-check-list>li[data-item=cannot]{color:var(--oc-mute)}
.ocw-check-mark{text-align:center;font-weight:650}
.ocw-check-mark>.ocw-i{margin-top:calc((1lh - 16px)/2)}
.ocw-check-list>li[data-item=done]>.ocw-check-mark{color:var(--oc-green)}
.ocw-check-list>li[data-item=user]>.ocw-check-mark{color:var(--oc-amber)}
.ocw-check-list .ocw-meta{display:block}
.ocw-section[data-crew-checklist]>.ocw-group-head>.ocw-badge{margin-left:auto}
.ocw-section[data-crew-checklist]>.ocw-group-head{width:100%}
`;

const SETTINGS_CSS = `
.ocw-titleline{display:flex;align-items:baseline;min-width:0}
.ocw-icon[aria-pressed=true]{background:var(--oc-soft);color:inherit}
.ocw-set{display:grid;gap:12px;min-width:0}
.ocw-set-intro{margin:0;font-size:12px;color:var(--oc-mute)}
.ocw-set-card{border:1px solid var(--oc-line);border-radius:9px;padding:10px 11px;display:grid;gap:9px;min-width:0}
.ocw-set-head{display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0}
.ocw-set-title{font-weight:650;margin:0;font-size:13px}
.ocw-set-hint{font-size:12px;color:var(--oc-mute);line-height:1.35}
.ocw-switch{appearance:none;-webkit-appearance:none;flex:none;width:30px;height:17px;border-radius:999px;background:var(--oc-gray);position:relative;cursor:pointer;margin:0;border:0;opacity:.75}
.ocw-switch::after{content:'';position:absolute;top:2px;left:2px;width:13px;height:13px;border-radius:inherit;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.3)}
.ocw-switch:checked{background:var(--ocw-accent,var(--oc-blue));opacity:1}
.ocw-switch:checked::after{transform:translateX(13px)}
.ocw-switch[disabled]{cursor:default;opacity:.4}
.ocw-switch:focus-visible,.ocw-choice:focus-visible,.ocw-seg>button:focus-visible,.ocw-set-row select:focus-visible{outline:2px solid var(--oc-blue);outline-offset:1px}
@media (prefers-reduced-motion:no-preference){.ocw-switch,.ocw-switch::after{transition:background .15s,transform .15s}}
.ocw-choices{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:6px}
.ocw-choice{display:flex;align-items:center;gap:9px;text-align:left;border:1px solid var(--oc-line);border-radius:8px;padding:6px 8px;background:none;color:inherit;
  cursor:pointer;min-width:0;font:inherit}
.ocw-choice:hover{background:var(--oc-soft)}
.ocw-choice[aria-pressed=true]{border-color:var(--oc-blue);box-shadow:inset 0 0 0 1px var(--oc-blue)}
.ocw-choices[data-off]>.ocw-choice{opacity:.62}
.ocw-choice-text{display:grid;min-width:0}
.ocw-choice-name{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ocw-choice-hint{font-size:11.5px;color:var(--oc-mute);line-height:1.3}
.ocw-choice>.ocw-kit{margin:-4px -2px -4px -4px}
.ocw-choice>.ocw-kit::before{display:none}
.ocw-seg{display:inline-flex;border:1px solid var(--oc-line);border-radius:7px;overflow:hidden;flex:none;max-width:100%}
.ocw-seg>button{background:none;border:0;padding:3px 10px;cursor:pointer;color:var(--oc-mute);font:inherit;font-size:12px;white-space:nowrap}
.ocw-seg>button+button{border-left:1px solid var(--oc-line)}
.ocw-seg>button[aria-pressed=true]{background:var(--oc-soft);color:inherit;font-weight:650}
.ocw-seg>button[disabled]{cursor:default}
.ocw-set-row{display:flex;align-items:center;justify-content:space-between;gap:4px 10px;flex-wrap:wrap;min-width:0}
.ocw-set-row>.ocw-set-label{display:grid;min-width:0;flex:1 1 160px}
.ocw-set-row select{border:1px solid var(--oc-line);border-radius:6px;padding:3px 6px;background:transparent;color:inherit;font:inherit;font-size:12px;max-width:170px}
.ocw-set-row+.ocw-set-row{border-top:1px solid var(--oc-line);padding-top:8px}
.ocw-set-foot{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;font-size:12px;color:var(--oc-mute)}
.ocw-set-foot:empty{display:none}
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
function kitImage(rows, colors = KIT_COLORS) {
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
  const body = [...paths].map(([ch, d]) => `<path fill='${colors[ch]}' d='${d}'/>`).join('');
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 22 22' shape-rendering='crispEdges'>${body}</svg>`;
  return `url("data:image/svg+xml,${svg.replace(/#/g, '%23').replace(/</g, '%3C').replace(/>/g, '%3E')}")`;
}

function kitFrames(text) {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => line.split(/\s+/));
  return [lines.map((pair) => pair[0]), lines.map((pair) => pair[1])];
}


// ---- Nox, the night-watch owl ------------------------------------------------
// The other mascot, picked in Settings: an owl in a detective's hat who keeps
// one eye open while all is quiet, sweeps a magnifying glass and turns up a
// bug while the crew works, raises a wing and a red alert when a worker needs
// the person, and puts both wings up for an accepted report. Same grid, sizes
// and timing as Kit.
const NOX_COLORS = {
  k: '#1b1e24', o: '#c9b38a', w: '#8f7752', y: '#7a5a3c', h: '#5a4029', b: '#ecdcbf', B: '#f2b632', d: '#e08a2e',
  D: '#d2bd98', r: '#ffffff', R: '#bfe3ff', s: '#6b4a2b', S: '#7a1f1a', f: '#e0453a', z: '#8b96a3', a: '#f0a020',
  1: '#3b7ddd', 2: '#2f9e5f', 3: '#e05a7a',
};
const NOX_MOODS = {
  idle: { seconds: 2, frames: `
    ......................  .................zzzz.
    .................zzzz.  ...................z..
    ........kkkkkk.....z..  ........kkkkkk....z...
    .......kowoowok...z...  .......kowoowokz.zzzz.
    ......kowoowoowk.zzzz.  ......kowoowoowk......
    ....kkwowoowoowokk....  ....kkwowoowoowokk....
    ...kwwkkkkkkkkkkwwk...  ...kwwkkkkkkkkkkwwk...
    ...kyyyyyyyyyyyyyhk...  ...kyyyyyyyyyyyyyhk...
    ...kybbbbbyybbbbbhk...  ...kybbbbbyybbbbbhk...
    ...kbbbbbbbbbBBBbhk...  ...kbbbbbbbbbbbbbhk...
    ...kbbkkkbbbbBkBbhk...  ...kbbkkkbbbbkkkbhk...
    ...kbbbbbbddbBBBbhk...  ...kbbbbbbddbbbbbhk...
    ...kybbbbbbdbbbbyhk...  ...kybbbbbbdbbbbyhk...
    ..khyybbbbbbbbbyyhhk..  ..khyybbbbbbbbbyyhhk..
    ..khybDbDbDbDbDbyhhk..  ..khybDbDbDbDbDbyhhk..
    ..khybbbbbbbbbbbyhhk..  ..khybbbbbbbbbbbyhhk..
    ..khyybDbDbDbDbyyhhk..  ..khyybDbDbDbDbyyhhk..
    ...khyybbbbbbbbyyhk...  ...khyybbbbbbbbyyhk...
    ....kkkddkkkkddkkk....  ....kkkddkkkkddkkk....
  ` },
  working: { seconds: 0.6, frames: `
    ......................  ......................
    ......................  ......................
    ........kkkkkk........  ........kkkkkk........
    .......kowoowok.......  .......kowoowok.......
    ......kowoowoowk......  ......kowoowoowk......
    ....kkwowoowoowokk....  ....kkwowoowoowokk....
    ...kwwkkkkkkkkkkwwk...  ...kwwkkkkkkkkkkwwk...
    ...kyyyyyyyyyyyyyhk...  ...kyyyyyyyyyyyyyhk...
    ...kybbbbbyybbbbbhk...  ...kybbbbbyybbbbbhk...
    ...kbbBBBbbbbBBBbhk...  ...kbbBBBbbbbBBBkkkk..
    ...kbbBBkbbbbBBkkkk...  ...kbbBBkbbbbBBkSRRSk.
    ...kbbBBBbddbBkrrRRk..  ...kbbBBBbddbBBkRffRk.
    ...kybbbbbbdbbkrRRRk..  ...kybbbbbbdbbbkSffSk.
    ..khyybbbbbbbbkRRRRk..  ..khyybbbbbbbbbkRffRk.
    ..khybDbDbDbDbkRRRRk..  ..khybDbDbDbDbDskkkk..
    ..khybbbbbbbbbskkkkk..  ..khybbbbbbbbbsbyhhk..
    ..khyybDbDbDbsbyyhhk..  ..khyybDbDbDbsbyyhhk..
    ...khyybbbbbsbbyyhk...  ...khyybbbbbbbbyyhk...
    ....kkkddkkkkddkkk....  ....kkkddkkkkddkkk....
  ` },
  needs: { seconds: 0.6, frames: `
    ...................ff.  ...................ff.
    ...................ff.  ...................ff.
    ........kkkkkk.....ff.  ........kkkkkk.....ff.
    .......kowoowok.......  .......kowoowok.......
    ......kowoowoowk...ff.  ......kowoowoowk......
    ....kkwowoowoowokk....  ....kkwowoowoowokk....
    ...kwwkkkkkkkkkkwwkkk.  ...kwwkkkkkkkkkkwwk...
    ...kyyyyyyyyyyyyyhkyhk  ...kyyyyyyyyyyyyyhk...
    ...kybbbbbyybbbbbhkyhk  ...kybbbbbyybbbbbhkkk.
    ...kbbBBBbbbbBBBbhkyhk  ...kbbBBBbbbbBBBbhkyhk
    ...kbbBkBbbbbBkBbhkyhk  ...kbbBkBbbbbBkBbhkyhk
    ...kbbBBBbddbBBBbhkyhk  ...kbbBBBbddbBBBbhkyhk
    ...kybbbbbbdbbbbyhyyhk  ...kybbbbbbdbbbbyhyyhk
    ..khyybbbbbbbbbyyykkk.  ..khyybbbbbbbbbyyykkk.
    ..khybDbDbDbDbDbyyk...  ..khybDbDbDbDbDbyyk...
    ..khybbbbbbbbbbbyyk...  ..khybbbbbbbbbbbyyk...
    ..khyybDbDbDbDbyyyk...  ..khyybDbDbDbDbyyyk...
    ...khyybbbbbbbbyyk....  ...khyybbbbbbbbyyk....
    ....kkkddkkkkddkkk....  ....kkkddkkkkddkkk....
  ` },
  celebrate: { seconds: 0.8, frames: `
    ...3......2...........  ........kkkkk3........
    ....................a.  ..3..a.kowoowok.......
    .1......kkkkkk........  ......kowoowoowk...1..
    .......kowoowok.......  ....kkwowoowoowokk....
    ......kowoowoowk..2...  .kkkwwkkkkkkkkkkwwkkk.
    ....kkwowoowoowokk....  khykyyyyyyyyyyyyyhkyak
    .kkkwwkkkkkkkkkkwwkkk.  khykybbbbbyybbbbbhkyh2
    ahykyyyyyyyyyyyyyhkyhk  khykbbbkbbbbbbkbbhkyhk
    khykybbbbbyybbbbbhkyh3  khykbbkbkbbbbkbkbhkyhk
    khykbbbkbbbbbbkbbhkyhk  khykbbbbbbddbbbbbhkyhk
    khykbbkbkbbbbkbkbhkyhk  2hyyybbbbbbdbbbbyhyyhk
    khykbbbbbbddbbbbbhkyhk  .kkkyybbbbbbbbbyyykkk.
    khyyybbbbbbdbbbbyhyyhk  ...kybDbDbDbDbDbyyk...
    .kkkyybbbbbbbbbyyykkk.  ...kybbbbbbbbbbbyyk...
    ...kybDbDbDbDbDbyyk...  ...kyybDbDbDbDbyyyk...
    ...kybbbbbbbbbbbyyk...  ....kyybbbbbbbbyyk....
    ...kyybDbDbDbDbyyyk...  ....kkkddkkkkddkkk....
    ....kyybbbbbbbbyyk....  ......................
    ....kkkddkkkkddkkk....  ......................
  ` },};


const MASCOTS = { kit: { name: 'Kit', hint: 'A cat on a laptop', colors: KIT_COLORS, moods: KIT_MOODS },
  nox: { name: 'Nox', hint: 'A night-watch owl', colors: NOX_COLORS, moods: NOX_MOODS } };
const MASCOT_IDS = Object.keys(MASCOTS);

// Each mascot's frames as CSS. Kit's rules carry no data-who, so a panel
// without a choice still shows Kit; another mascot's rules are more specific.
function mascotCss(who) {
  const { colors, moods } = MASCOTS[who];
  const sel = who === 'kit' ? '.ocw-kit' : `.ocw-kit[data-who=${who}]`;
  return Object.entries(moods).map(([mood, { seconds, frames }]) => {
    const [a, b] = kitFrames(frames);
    return `${sel}[data-mood=${mood}]{--ocw-kit-t:${seconds}s}\n`
      + `${sel}[data-mood=${mood}]>.ocw-kit-a{background-image:${kitImage(a, colors)}}\n`
      + `${sel}[data-mood=${mood}]>.ocw-kit-b{background-image:${kitImage(b, colors)}}`;
  }).join('\n');
}

// Frame A shows for the first half of each period and frame B for the second.
// Reduced motion stops on frame A, like the status marks stop.
const KIT_CSS = `
.ocw-brand{display:flex;align-items:center;gap:8px;min-width:0}
.ocw-brandtext{display:grid;min-width:0}
.ocw-say{font-size:12px;color:var(--oc-mute);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ocw-say:empty,.ocw-say[hidden],.ocw-kit[hidden]{display:none}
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
${MASCOT_IDS.map(mascotCss).join('\n')}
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
// The crew settings on the settings view: [key, title, hint, choices].
const CREW_FIELDS = [
  ['stallAfterMs', 'Stall reminder', 'A quiet worker is reminded after this long, and the manager told after as long again.',
    [0, 120_000, 300_000, 600_000, 1_200_000, 1_800_000, 3_600_000]],
  ['reviewAfterMs', 'Review reminder', 'A manager that leaves a report unreviewed is reminded once, this long after its turn.',
    [0, 30_000, 60_000, 120_000, 300_000, 600_000]],
  ['keepWarmMs', 'Keep warm', "A manager waiting on its crew is kept warm this long, so its prompt cache doesn't expire.",
    [0, 900_000, 1_800_000, 3_600_000, 7_200_000]],
  ['reuseIdleWorkers', 'Reuse idle workers', 'Follow-up work goes to a free worker instead of a new hire.', [true, false]],
];
const CREW_WRITE_MS = 10_000;   // a change without an answer after this long is reported
// What a main session does by itself: [key, title, hint]. Also set for all sessions.
const SESSION_FIELDS = [
  ['keepGoing', 'Keep going until the job is done', 'For a job with several parts the session keeps a checklist and goes back to the open items by itself. Stop ends it at any time.'],
  ['finalCheck', 'Check the result before it finishes', "A separate session compares the results with what you asked. It uses extra tokens."],
];
const CHECKLIST_BADGES = { active: ['Working', 'blue'], waiting: ['Waiting for you', 'amber'], checking: ['Checking', 'blue'], paused: ['Paused', 'amber'], done: ['Done', 'green'], off: ['Turned off', 'gray'] };
// [icon, or null for a question mark, name]
const ITEM_MARKS = { open: ['open', 'Open'], done: ['check', 'Done'], cannot: ['dash', 'Can\'t be done'], user: [null, 'Needs your answer'] };
function crewValueLabel(value) {
  if (value === true) return 'On';
  if (value === false || value === 0) return 'Off';
  if (typeof value !== 'number' || !Number.isFinite(value)) return '-';
  if (value < 60_000) return `${Math.round(value / 1000)} s`;
  if (value < 3_600_000) return `${Math.round(value / 60_000)} min`;
  const hours = value / 3_600_000;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} h`;
}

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

// ---- backgrounds (themes) ------------------------------------------------------
// A background restyles the whole panel: colours, type, and a decoration layer
// behind (and for the screen themes, in front of) the crew list. Off by
// default. Everything that moves runs only while .ocw has data-anim=on, which
// follows the Animations setting, OpenCode's own motion setting and the
// system's reduced-motion setting. Decorations are aria-hidden and never take
// a click. The text in them is made up (documentation IP ranges, .example
// names); none of it is read from the crew.
const THEME_FONTS = {
  'ocw-vt': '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',
  'ocw-pixel': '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',
  'ocw-silk': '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',
  'ocw-synth': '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',
  'ocw-hand': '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',
};
const THEMES = [
  { id: 'rain', name: 'Glyph rain', hint: 'Green glyphs falling behind the crew' },
  { id: 'crt', name: 'CRT phosphor', hint: 'Green screen, scanlines, a rolling bar' },
  { id: 'amber', name: 'Amber terminal', hint: 'Old amber monitor in a double frame' },
  { id: 'hex', name: 'Hex stream', hint: 'Calm: a faint hex dump drifting up' },
  { id: 'incident', name: 'Incident console', hint: 'A SOC log scrolling behind, red sweep' },
  { id: 'casefile', name: 'Case file', hint: 'Calm: graph paper, stamps, exhibit numbers' },
  { id: 'blueprint', name: 'Blueprint', hint: 'Drawing sheet with a title block' },
  { id: 'synthwave', name: 'Synthwave', hint: 'Neon sun over a moving grid' },
  { id: 'quest', name: 'Pixel quest', hint: 'Game menus and a dialog box' },
  { id: 'notebook', name: 'Field notebook', hint: 'Light: ruled paper and handwriting' },
];
const THEME_IDS = THEMES.map((theme) => theme.id);
// Fonts a background needs that a computer may not have, embedded so nothing
// is fetched from the network. Small subsets (Latin letters, digits and the
// panel's symbols) of fonts under the SIL Open Font License 1.1, renamed:
// VT323 (Copyright 2011, The VT323 Project Authors), Pixelify Sans (Copyright
// 2021 The Pixelify Sans Project Authors), Silkscreen (Copyright 2001 The
// Silkscreen Project Authors), Orbitron (Copyright 2018 The Orbitron Project
// Authors, Reserved Font Name "Orbitron"; this subset is renamed OCW Synth)
// and Caveat (Copyright 2014 The Caveat Project Authors). License:
// https://openfontlicense.org (full text in docs/fonts-license.md).
const THEME_FONT_USE = { amber: ['ocw-vt'], quest: ['ocw-pixel', 'ocw-silk'], synthwave: ['ocw-synth'], notebook: ['ocw-hand'] };
const MONO = '"JetBrains Mono","Cascadia Mono","Cascadia Code","SF Mono",Consolas,Menlo,"DejaVu Sans Mono",ui-monospace,monospace';
const SANS = 'Inter,"Segoe UI",system-ui,-apple-system,sans-serif';
const COND = '"IBM Plex Sans Condensed","Roboto Condensed","Arial Narrow","Segoe UI",sans-serif';

function themeFontCss(theme) {
  return (THEME_FONT_USE[theme] || []).map((family) =>
    `@font-face{font-family:'${family}';src:url(data:font/woff2;base64,${THEME_FONTS[family]}) format('woff2');font-display:swap}`).join('\n');
}

// A seeded generator, so every panel draws the same decoration.
function seeded(seed) {
  let s = seed;
  return () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; };
}

const FX_LOGS = [
  ['WS-0142', 'proc_create', 'winword.exe -> cmd.exe /c', 'powershell -enc', 'red'],
  ['WS-0142', 'net_conn', 'powershell.exe -> 443/tcp', '203.0.113.47', 'red'],
  ['WS-0142', 'file_write', 'C:\\Users\\Public\\', 'upd4te.dll', 'red'],
  ['SRV-DC01', 'auth', '4624 logon type 3 svc_backup', '', ''],
  ['WS-0142', 'reg_set', 'HKCU\\...\\Run\\Updater', 'persistence', 'amber'],
  ['WS-0177', 'dns_query', 'cdn-sync.example.net', 'new domain', 'amber'],
  ['WS-0142', 'proc_inject', 'rundll32.exe -> explorer.exe', 'T1055', 'amber'],
  ['SRV-FS02', 'smb_read', '\\\\fs02\\finance$\\q3.xlsx', '', ''],
  ['WS-0177', 'proc_create', 'svchost.exe -k netsvcs', '', ''],
  ['WS-0142', 'hash_match', 'upd4te.dll sha256', '9f3c...a71e', 'red'],
  ['SRV-DC01', 'auth', '4625 failed logon x14', 'brute force?', 'amber'],
  ['WS-0201', 'net_conn', 'chrome.exe -> 443/tcp', '', ''],
  ['WS-0142', 'proc_create', 'whoami /all', 'recon', 'amber'],
  ['WS-0177', 'net_conn', 'rundll32.exe -> 198.51.100.9', '198.51.100.9', 'red'],
  ['SRV-FS02', 'file_del', 'shadow copies cleared', 'vssadmin', 'red'],
];
const FX_ASM = [['push ebp', ''], ['mov ebp, esp', ''], ['sub esp, 0x40', ''], ['xor ecx, ecx', 'v'], ['mov al, [esi+ecx]', ''],
  ['xor al, 0x5a', 'r'], ['mov [edi+ecx], al', ''], ['inc ecx', ''], ['cmp ecx, 0x200', ''], ['jl 0x401a2c', 'y'], ['call VirtualAlloc', 'r'],
  ['push 0x40', ''], ['call 0x4021f0', 'y'], ['test eax, eax', ''], ['jz 0x401b90', 'y'], ['ret', 'v']];

// The fingerprint behind the case file, as a CSS image.
function fingerprintImage() {
  const ridges = [];
  for (let i = 0; i < 14; i += 1) {
    const dash = i % 3 === 0 ? '40 6 90 8' : i % 3 === 1 ? '120 10 30 5' : '70 9';
    ridges.push(`<ellipse cx='100' cy='${104 + i * 1.5}' rx='${(12 + i * 6.2).toFixed(1)}' ry='${(16 + i * 7.4).toFixed(1)}' stroke-dasharray='${dash}' transform='rotate(-18 100 100)'/>`);
  }
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 200 200' fill='none' stroke='#9fb3d1' stroke-width='2.2' stroke-linecap='round'>${ridges.join('')}</svg>`;
  return `url("data:image/svg+xml,${svg.replace(/#/g, '%23').replace(/</g, '%3C').replace(/>/g, '%3E')}")`;
}

// The decoration for one background: [behind the list, in front of it].
// Built with createElement and textContent only.
function themeFx(theme, h) {
  const under = [];
  const over = [];
  const set = (el, props) => { if (el.style && typeof el.style.setProperty === 'function') for (const [k, v] of Object.entries(props)) el.style.setProperty(k, v); return el; };
  if (theme === 'rain') {
    const rnd = seeded(7);
    const glyphs = 'ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝ0123456789<>/{}=+*';
    for (let i = 0; i < 28; i += 1) {
      let tail = '';
      const n = 14 + Math.floor(rnd() * 22);
      for (let j = 0; j < n; j += 1) tail += glyphs[Math.floor(rnd() * glyphs.length)];
      under.push(set(h('div', { cls: 'ocw-fx-rain' }, [h('span', { text: tail.slice(0, -1) }), h('span', { cls: 'ocw-fx-head', text: tail.slice(-1) })]), {
        left: `${(i * 3.6 + rnd() * 0.8).toFixed(1)}%`, 'font-size': `${13 + Math.floor(rnd() * 4)}px`,
        opacity: (0.5 * (0.45 + rnd() * 0.55)).toFixed(2), 'animation-duration': `${(11 + rnd() * 14).toFixed(1)}s`,
        'animation-delay': `-${(rnd() * 25).toFixed(1)}s`, '--ocw-y': `${Math.floor(rnd() * 60)}vh`,
      }));
    }
  } else if (theme === 'crt') {
    over.push(h('div', { cls: 'ocw-fx-roll' }), h('div', { cls: 'ocw-fx-scan' }), h('div', { cls: 'ocw-fx-vignette' }));
  } else if (theme === 'amber') {
    over.push(h('div', { cls: 'ocw-fx-scan' }), h('div', { cls: 'ocw-fx-vignette' }), h('div', { cls: 'ocw-fx-frame' }));
  } else if (theme === 'hex') {
    const rnd = seeded(11);
    const src = 'opencrew hire scout --task map-billing; assign builder fix-export; review mapper; notes add; ';
    const lines = [];
    for (let i = 0; i < 64; i += 1) {
      const bytes = [];
      const ascii = [];
      for (let j = 0; j < 12; j += 1) {
        const c = rnd() < 0.55 ? src.charCodeAt((i * 12 + j) % src.length) : Math.floor(rnd() * 256);
        bytes.push(c.toString(16).padStart(2, '0'));
        ascii.push(c >= 33 && c < 127 ? String.fromCharCode(c) : '.');
      }
      lines.push([(i * 12).toString(16).padStart(6, '0'), bytes.join(' '), ascii.join('')]);
    }
    under.push(h('div', { cls: 'ocw-fx-hex' }, [...lines, ...lines].map(([off, bytes, ascii]) => h('div', {}, [
      h('span', { cls: 'ocw-fx-off', text: off }), h('span', { text: `  ${bytes}  ` }), h('span', { cls: 'ocw-fx-asc', text: ascii }),
    ]))));
  } else if (theme === 'incident') {
    const logs = [];
    for (let i = 0; i < 40; i += 1) {
      const [host, kind, what, ioc, tone] = FX_LOGS[(i * 7) % FX_LOGS.length];
      const sec = 2521 + i * 13;
      const t = `18:${String(Math.floor(sec / 60) % 60).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}.${String((i * 337) % 1000).padStart(3, '0')}`;
      logs.push([t, host.padEnd(8, ' '), kind.padEnd(11, ' '), what, ioc, tone]);
    }
    under.push(h('div', { cls: 'ocw-fx-logs' }, [...logs, ...logs].map(([t, host, kind, what, ioc, tone]) => h('div', {}, [
      h('span', { cls: 'ocw-fx-t', text: `${t}  ` }), h('span', { cls: 'ocw-fx-host', text: `${host}  ` }), h('span', { cls: 'ocw-fx-kind', text: `${kind}  ` }),
      h('span', { text: `${what} ` }), ioc ? h('span', { cls: 'ocw-fx-ioc', 'data-tone': tone, text: ioc }) : null,
    ]))));
    const asm = FX_ASM.concat(FX_ASM, FX_ASM).map(([op, tone], i) => h('div', {}, [h('span', { cls: 'ocw-fx-t', text: `${(0x401a10 + i * 3).toString(16)} ` }), h('span', { 'data-tone': tone || null, text: op })]));
    under.push(h('div', { cls: 'ocw-fx-asm' }, [...asm, ...asm]), h('div', { cls: 'ocw-fx-sweep' }));
  } else if (theme === 'casefile') {
    under.push(h('div', { cls: 'ocw-fx-print' }));
  } else if (theme === 'synthwave') {
    under.push(h('div', { cls: 'ocw-fx-stars' }), h('div', { cls: 'ocw-fx-sun' }),
      h('div', { cls: 'ocw-fx-floor' }, [h('div', { cls: 'ocw-fx-grid' })]), h('div', { cls: 'ocw-fx-horizon' }));
  } else if (theme === 'notebook') {
    under.push(h('div', { cls: 'ocw-fx-margin' }), h('div', { cls: 'ocw-fx-holes' }));
  }
  return [under, over];
}

const THEME_CSS = `
.ocw-fx,.ocw-fx-over{position:absolute;inset:0;overflow:hidden;pointer-events:none;z-index:0}
.ocw-fx-over{z-index:3}
.ocw-tag,.ocw-strip,.ocw-quest{display:none}
.ocw[data-theme]{background:var(--ocw-paper);color:var(--ocw-ink);font-family:var(--ocw-font,inherit)}
.ocw[data-theme] .ocw-top{background:var(--ocw-top);-webkit-backdrop-filter:blur(4px);backdrop-filter:blur(4px);border-bottom-color:var(--oc-line)}
.ocw[data-theme] :is(.ocw-group,.ocw-form,.ocw-goal,.ocw-budget,.ocw-run,.ocw-empty,.ocw-set-card,.ocw-notice){background:var(--ocw-card)}
.ocw[data-theme] .ocw-form{background-image:linear-gradient(var(--oc-soft),var(--oc-soft))}
.ocw[data-theme] :is(.ocw-group-head,.ocw-sec-head>.ocw-section-title,.ocw-foot>label,.ocw-foot>span:not(:empty),.ocw-set-intro,div.ocw-notes:not(:empty)){
  background:var(--ocw-label);width:fit-content;padding:1px 5px;margin-left:-5px}
.ocw[data-theme] .ocw-tab[aria-pressed=true]{border-bottom-color:var(--ocw-accent)}
.ocw[data-theme] .ocw-btn[data-kind=primary]{background:var(--ocw-pri-bg);border-color:var(--ocw-pri-line);color:var(--ocw-pri-fg)}
.ocw[data-theme] :is(input:not([type=checkbox]),select,textarea){background:var(--ocw-field,transparent)}
.ocw[data-theme] input[type=checkbox]{accent-color:var(--ocw-accent)}
.ocw[data-theme] button.ocw-chip[aria-pressed=true]{border-color:var(--ocw-accent)}
.ocw[data-theme] .ocw-choice[aria-pressed=true]{border-color:var(--ocw-accent);box-shadow:inset 0 0 0 1px var(--ocw-accent)}
.ocw[data-theme] .ocw-kit>span{filter:var(--ocw-kit-filter,none)}
.ocw[data-theme=incident] .ocw-tag{display:inline-block;font-family:${MONO};font-size:11px;padding:0 5px;border-radius:3px;margin-left:8px;vertical-align:2px;font-weight:500;letter-spacing:0}

/* A: glyph rain */
.ocw[data-theme=rain]{--ocw-paper:#020703;--ocw-ink:#d6f5de;--oc-mute:#8fcca2;--oc-line:#1d4a2a;--oc-soft:rgba(61,255,134,.07);--oc-gray:#5f8f6c;
  --oc-green:#3dff86;--oc-amber:#f2b53a;--oc-red:#ff6b6b;--oc-blue:#6ebeff;--ocw-top:rgba(2,8,4,.86);--ocw-card:rgba(3,11,6,.84);--ocw-label:rgba(2,8,4,.85);
  --ocw-field:#030b05;--ocw-accent:#3dff86;--ocw-pri-bg:#0f3a1c;--ocw-pri-line:#3dff86;--ocw-pri-fg:#eafff0;--ocw-font:${MONO};color-scheme:dark;font-size:12.5px}
.ocw[data-theme=rain] .ocw-title{color:#eafff0;text-shadow:0 0 10px rgba(61,255,134,.35);font-weight:700}
.ocw[data-theme=rain] .ocw-dot[data-tone=green]:not([data-motion=spin]){box-shadow:0 0 6px #3dff86}
.ocw[data-theme=rain] .ocw-badge[data-tone=amber]{color:#ffd27a}.ocw[data-theme=rain] .ocw-badge[data-tone=green]{color:#b9f2c9}.ocw[data-theme=rain] .ocw-badge[data-tone=blue]{color:#a8d6ff}
.ocw-fx-rain{position:absolute;top:0;width:15px;text-align:center;line-height:1.15;word-break:break-all;color:#2fd567;font-family:"Noto Sans JP","Yu Gothic","MS Gothic",${MONO};
  transform:translateY(var(--ocw-y,0));-webkit-mask-image:linear-gradient(to bottom,transparent,#000 70%);mask-image:linear-gradient(to bottom,transparent,#000 70%)}
.ocw-fx-head{color:#e6ffee;text-shadow:0 0 8px #3dff86}
.ocw[data-anim=on] .ocw-fx-rain{animation:ocw-rain linear infinite}
@keyframes ocw-rain{from{transform:translateY(-100%)}to{transform:translateY(100vh)}}

/* B: CRT phosphor */
.ocw[data-theme=crt]{--ocw-paper:radial-gradient(ellipse at 50% 40%,#06240f 0%,#031207 55%,#010502 100%);--ocw-ink:#9dffbb;--oc-mute:#6fdc92;--oc-line:#2f8a4c;
  --oc-soft:rgba(157,255,187,.08);--oc-gray:#3fae64;--oc-green:#9dffbb;--oc-amber:#e6fff0;--oc-red:#ffb3a3;--oc-blue:#6fdc92;--ocw-top:rgba(3,18,7,.92);
  --ocw-card:rgba(1,10,4,.55);--ocw-label:transparent;--ocw-field:rgba(0,0,0,.35);--ocw-accent:#9dffbb;--ocw-pri-bg:rgba(157,255,187,.12);--ocw-pri-line:#9dffbb;
  --ocw-pri-fg:#d4ffe0;--ocw-font:"IBM Plex Mono",${MONO};--ocw-kit-filter:sepia(1) hue-rotate(70deg) saturate(2.6) brightness(1.05);color-scheme:dark;font-size:12.5px}
.ocw[data-theme=crt] .ocw-scroll{text-shadow:0 0 5px rgba(80,255,140,.45)}
.ocw[data-theme=crt] :is(.ocw-btn,.ocw-mini,.ocw-chip,.ocw-badge,.ocw-group,.ocw-form,.ocw-card,.ocw-notice,.ocw-goal,.ocw-budget,.ocw-run,.ocw-empty,.ocw-set-card,.ocw-choice,.ocw-seg,input,select,textarea,.ocw-task,.ocw-swatch){border-radius:0}
.ocw[data-theme=crt] :is(.ocw-title,.ocw-tab,.ocw-btn,.ocw-mini,.ocw-badge,.ocw-section-title,.ocw-chip){text-transform:uppercase;letter-spacing:.06em}
.ocw[data-theme=crt] .ocw-title{font-size:16px;font-weight:700;color:#d4ffe0}
.ocw[data-theme=crt] .ocw-say::before{content:'$ ';color:#9dffbb}
.ocw[data-theme=crt] .ocw-say::after{content:'';display:inline-block;width:7px;height:12px;margin-left:3px;vertical-align:-2px;background:#9dffbb}
.ocw[data-anim=on][data-theme=crt] .ocw-say::after{animation:ocw-blink 1.2s steps(1) infinite}
.ocw[data-theme=crt] .ocw-tabs{border-bottom:0;gap:6px}
.ocw[data-theme=crt] .ocw-tab{border:1px solid #2f8a4c;padding:3px 9px;color:#8ff0ac}
.ocw[data-theme=crt] .ocw-tab[aria-pressed=true]{background:#9dffbb;color:#031207;text-shadow:none;border-color:#9dffbb}
.ocw[data-theme=crt] .ocw-chip{background:none;padding:0 2px}
.ocw[data-theme=crt] .ocw-chip::before{content:'['}.ocw[data-theme=crt] .ocw-chip::after{content:']'}
.ocw[data-theme=crt] .ocw-badge{background:transparent;border:1px solid #2f8a4c;color:#8ff0ac}
.ocw[data-theme=crt] .ocw-badge[data-tone=green]{border-color:#9dffbb;color:#d4ffe0}
.ocw[data-theme=crt] .ocw-badge[data-tone=amber],.ocw[data-theme=crt] .ocw-badge[data-tone=red]{background:#e6fff0;color:#031207;border-color:#e6fff0;text-shadow:none}
.ocw[data-theme=crt] .ocw-card[data-needs]>.ocw-rowhead{background:rgba(157,255,187,.1)}
.ocw[data-theme=crt] .ocw-group>.ocw-card[data-needs]{box-shadow:inset 3px 0 0 #e6fff0}
.ocw[data-theme=crt] .ocw-group-head .ocw-section-title::before{content:'> '}
.ocw[data-theme=crt] .ocw-btn{background:none;border-color:#2f8a4c}
.ocw[data-theme=crt] .ocw-btn[data-kind=danger]{color:#ffc9bd;border-color:#ffb3a3}
.ocw-fx-scan{position:absolute;inset:0;background:repeating-linear-gradient(to bottom,rgba(0,0,0,.3) 0,rgba(0,0,0,.3) 1px,transparent 1px,transparent 3px)}
.ocw-fx-vignette{position:absolute;inset:0;box-shadow:inset 0 0 90px rgba(0,0,0,.75)}
.ocw-fx-roll{position:absolute;left:0;right:0;top:0;height:140px;display:none;background:linear-gradient(to bottom,transparent,rgba(140,255,180,.05) 60%,rgba(140,255,180,.09) 92%,transparent)}
.ocw[data-anim=on] .ocw-fx-roll{display:block;animation:ocw-roll 9s linear infinite}
@keyframes ocw-roll{from{transform:translateY(-160px)}to{transform:translateY(100vh)}}
@keyframes ocw-blink{0%,49%{opacity:1}50%,100%{opacity:0}}

/* C: amber terminal */
.ocw[data-theme=amber]{--ocw-paper:radial-gradient(ellipse at 50% 35%,#2a1700 0%,#170c00 60%,#0a0500 100%);--ocw-ink:#ffb640;--oc-mute:#e09a2e;--oc-line:#a86a10;
  --oc-soft:rgba(255,182,64,.08);--oc-gray:#a86a10;--oc-green:#ffd27a;--oc-amber:#ffb640;--oc-red:#ff8a5c;--oc-blue:#e09a2e;--ocw-top:rgba(23,12,0,.94);
  --ocw-card:rgba(10,5,0,.45);--ocw-label:transparent;--ocw-field:rgba(0,0,0,.3);--ocw-accent:#ffb640;--ocw-pri-bg:rgba(255,182,64,.14);--ocw-pri-line:#ffb640;
  --ocw-pri-fg:#ffd27a;--ocw-font:'ocw-vt',"Lucida Console","Courier New",monospace;--ocw-kit-filter:sepia(1) saturate(3.2) hue-rotate(-12deg) brightness(1.05);
  color-scheme:dark;font-size:18px;line-height:1.15}
.ocw[data-theme=amber] .ocw-scroll{text-shadow:0 0 6px rgba(255,166,0,.5);padding-left:24px;padding-right:24px;padding-bottom:26px}
.ocw[data-theme=amber] .ocw-top{margin:0 -24px;padding:20px 24px 8px}
.ocw[data-theme=amber] .ocw-scroll *{text-transform:uppercase}
.ocw[data-theme=amber] :is(.ocw-btn,.ocw-mini,.ocw-chip,.ocw-badge,.ocw-group,.ocw-form,.ocw-card,.ocw-notice,.ocw-goal,.ocw-budget,.ocw-run,.ocw-empty,.ocw-set-card,.ocw-choice,.ocw-seg,input,select,textarea,.ocw-task,.ocw-swatch){border-radius:0}
.ocw[data-theme=amber] :is(.ocw-rowtask,.ocw-rowago,.ocw-meta,.ocw-state,.ocw-role,.ocw-ids,.ocw-chip,.ocw-badge,.ocw-mini,.ocw-say,.ocw-live,.ocw-section-title,.ocw-choice-hint,.ocw-reply,.ocw-foot,.ocw-notes,.ocw-set-hint,.ocw-set-intro,.ocw-notice){font-size:16px;letter-spacing:.02em}
.ocw[data-theme=amber] :is(.ocw-ids,.ocw-evidence,textarea.ocw-export){font-family:inherit}
.ocw[data-theme=amber] .ocw-title{font-size:27px;font-weight:400;letter-spacing:.06em;color:#ffd27a}
.ocw[data-theme=amber] .ocw-tabs{border-bottom:0;gap:12px}
.ocw[data-theme=amber] .ocw-tab{padding:0 5px;color:#e09a2e;border:0;font-weight:400}
.ocw[data-theme=amber] .ocw-tab[aria-pressed=true]{background:#ffb640;color:#170c00;text-shadow:none}
.ocw[data-theme=amber] .ocw-tab[data-crew-view=crew]::before{content:'F1 '}.ocw[data-theme=amber] .ocw-tab[data-crew-view=plan]::before{content:'F2 '}
.ocw[data-theme=amber] .ocw-tab[data-crew-view=notes]::before{content:'F3 '}.ocw[data-theme=amber] .ocw-tab[data-crew-view=runs]::before{content:'F4 '}
.ocw[data-theme=amber] .ocw-chip{background:none;padding:0 4px}
.ocw[data-theme=amber] .ocw-badge{background:transparent;border:1px solid #a86a10;font-weight:400}
.ocw[data-theme=amber] .ocw-badge[data-tone=green]{border-color:#ffb640;color:#ffd27a}
.ocw[data-theme=amber] .ocw-card[data-needs]>.ocw-rowhead{background:#ffb640;color:#170c00;text-shadow:none}
.ocw[data-theme=amber] .ocw-card[data-needs]>.ocw-rowhead :is(.ocw-rowtask,.ocw-rowago,.ocw-rowname){color:#170c00}
.ocw[data-theme=amber] .ocw-card[data-needs]>.ocw-rowhead .ocw-badge{border-color:#170c00;color:#170c00}
.ocw[data-theme=amber] .ocw-card[data-needs]>.ocw-rowhead .ocw-dot{background:#170c00}
.ocw[data-theme=amber] .ocw-group{border-style:dashed}
.ocw[data-theme=amber] .ocw-btn{background:none;font-weight:400}
.ocw[data-theme=amber] .ocw-rowname,.ocw[data-theme=amber] .ocw-summary,.ocw[data-theme=amber] .ocw-set-title,.ocw[data-theme=amber] .ocw-choice-name{font-weight:400;color:#ffd27a}
.ocw[data-theme=amber] .ocw-fx-scan{background:repeating-linear-gradient(to bottom,rgba(0,0,0,.28) 0,rgba(0,0,0,.28) 2px,transparent 2px,transparent 4px)}
.ocw[data-anim=on][data-theme=amber] .ocw-fx-scan{animation:ocw-drift 1.6s linear infinite}
.ocw[data-theme=amber] .ocw-fx-vignette{box-shadow:inset 0 0 110px rgba(0,0,0,.8)}
.ocw-fx-frame{position:absolute;inset:6px;border:4px double #c98420}
@keyframes ocw-drift{from{background-position:0 0}to{background-position:0 4px}}

/* D: hex stream */
.ocw[data-theme=hex]{--ocw-paper:#0a0e16;--ocw-ink:#e3e9f2;--oc-mute:#9aa8bc;--oc-line:#1e2838;--oc-soft:rgba(120,150,200,.07);--oc-gray:#6b7a90;
  --oc-green:#3ddc97;--oc-amber:#f0b43c;--oc-red:#f07178;--oc-blue:#4f96ff;--ocw-top:rgba(10,14,22,.9);--ocw-card:rgba(13,18,28,.88);--ocw-label:rgba(10,14,22,.85);
  --ocw-field:#0d131e;--ocw-accent:#4fd6ff;--ocw-pri-bg:#2f7de1;--ocw-pri-line:#2f7de1;--ocw-pri-fg:#fff;--ocw-font:${SANS};color-scheme:dark}
.ocw[data-theme=hex] .ocw-title{font-size:16px;font-weight:700;font-family:"Space Grotesk",${SANS}}
.ocw[data-theme=hex] .ocw-badge[data-tone=amber]{color:#ffd17a}.ocw[data-theme=hex] .ocw-badge[data-tone=green]{color:#8ff0c4}.ocw[data-theme=hex] .ocw-badge[data-tone=blue]{color:#a9cbff}
.ocw[data-theme=hex] .ocw-fx{-webkit-mask-image:linear-gradient(to bottom,rgba(0,0,0,.5),#000 40%,#000 80%,rgba(0,0,0,.3));mask-image:linear-gradient(to bottom,rgba(0,0,0,.5),#000 40%,#000 80%,rgba(0,0,0,.3))}
.ocw-fx-hex{padding:8px 14px;font:11px/16px ${MONO};white-space:pre;color:#4fd6ff;opacity:.16}
.ocw-fx-off{color:#8a7dff}.ocw-fx-asc{color:#7cf0c0}
.ocw[data-anim=on] .ocw-fx-hex{animation:ocw-up 120s linear infinite}
@keyframes ocw-up{from{transform:translateY(0)}to{transform:translateY(-50%)}}

/* E: incident console */
.ocw[data-theme=incident]{--ocw-paper:radial-gradient(ellipse at 100% 0%,rgba(255,70,80,.14),transparent 55%),#0b0d11;--ocw-ink:#e4e7ec;--oc-mute:#9aa3b2;--oc-line:#262b35;
  --oc-soft:rgba(160,170,190,.07);--oc-gray:#6b7484;--oc-green:#5ccfe6;--oc-amber:#ffb020;--oc-red:#ff5a5f;--oc-blue:#a08cff;--ocw-top:rgba(11,13,17,.9);
  --ocw-card:rgba(15,18,24,.9);--ocw-label:rgba(11,13,17,.85);--ocw-field:#0f1218;--ocw-accent:#ff5a5f;--ocw-pri-bg:#d93a41;--ocw-pri-line:#d93a41;--ocw-pri-fg:#fff;
  --ocw-font:"IBM Plex Sans",${SANS};color-scheme:dark}
.ocw[data-theme=incident] .ocw-title{font-size:16px;font-weight:700}
.ocw[data-theme=incident] .ocw-tag{color:#ff8a8e;border:1px solid #6e2a2e}
.ocw[data-theme=incident] :is(.ocw-live,.ocw-section-title,.ocw-ids){font-family:"IBM Plex Mono",${MONO}}
.ocw:is([data-theme=incident],[data-theme=blueprint]) .ocw-live>.ocw-dot::after{display:none}
.ocw[data-theme=incident] .ocw-live>.ocw-dot[data-tone=green]{background:#ff5a5f;box-shadow:0 0 8px #ff5a5f}
.ocw[data-anim=on][data-theme=incident] .ocw-live>.ocw-dot[data-tone=green]{animation:ocw-rec 1.6s ease-in-out infinite}
.ocw[data-theme=incident] .ocw-badge[data-tone=amber]{color:#ffcf70}.ocw[data-theme=incident] .ocw-badge[data-tone=green]{color:#9be3f2}.ocw[data-theme=incident] .ocw-badge[data-tone=blue]{color:#c4b8ff}
.ocw[data-theme=incident] .ocw-fx{opacity:.36}
.ocw-fx-logs{position:absolute;left:10px;top:0;width:70%;overflow:hidden;font:10.5px/16px ${MONO};white-space:pre;color:#c7ccd6}
.ocw-fx-t{color:#6b7686}.ocw-fx-host{color:#5ccfe6}.ocw-fx-kind{color:#9aa3b2}
.ocw-fx-ioc{padding:0 3px}.ocw-fx-ioc[data-tone=red]{background:rgba(255,90,95,.28);color:#ffb3b6}.ocw-fx-ioc[data-tone=amber]{background:rgba(255,176,32,.22);color:#ffd88a}
.ocw-fx-asm{position:absolute;right:10px;top:0;width:150px;font:10px/15px ${MONO};white-space:pre;color:#8f98a8;transform:translateY(-50%)}
.ocw-fx-asm [data-tone=r]{color:#ff8a8e}.ocw-fx-asm [data-tone=y]{color:#ffcf70}.ocw-fx-asm [data-tone=v]{color:#c792ea}
.ocw-fx-sweep{position:absolute;left:0;right:0;top:0;height:2px;display:none;background:linear-gradient(90deg,transparent,rgba(255,90,95,.9),transparent);box-shadow:0 0 18px rgba(255,90,95,.7)}
.ocw[data-anim=on] .ocw-fx-logs{animation:ocw-up 90s linear infinite}
.ocw[data-anim=on] .ocw-fx-asm{animation:ocw-down 140s linear infinite}
.ocw[data-anim=on] .ocw-fx-sweep{display:block;animation:ocw-sweep 12s ease-in-out infinite}
@keyframes ocw-down{from{transform:translateY(-50%)}to{transform:translateY(0)}}
@keyframes ocw-sweep{from{transform:translateY(-60px)}to{transform:translateY(100vh)}}
@keyframes ocw-rec{0%,100%{opacity:1}50%{opacity:.3}}

/* E2: case file */
.ocw[data-theme=casefile]{--ocw-paper:linear-gradient(rgba(120,140,170,.06) 1px,transparent 1px) 0 0/24px 24px,linear-gradient(90deg,rgba(120,140,170,.06) 1px,transparent 1px) 0 0/24px 24px,#0c0e12;
  --ocw-ink:#e2e5ea;--oc-mute:#9aa3b2;--oc-line:#2a303c;--oc-soft:rgba(150,160,180,.07);--oc-gray:#a7aebb;--oc-green:#5ccfe6;--oc-amber:#ffb020;--oc-red:#ff5a5f;
  --oc-blue:#a99bff;--ocw-top:rgba(12,14,18,.94);--ocw-card:rgba(18,21,28,.94);--ocw-label:#0c0e12;--ocw-field:#0f1217;--ocw-accent:#ff5a5f;--ocw-pri-bg:#2a1416;
  --ocw-pri-line:#ff5a5f;--ocw-pri-fg:#ffd9da;--ocw-font:"IBM Plex Sans",${SANS};color-scheme:dark}
.ocw-fx-print{position:absolute;right:-110px;bottom:-90px;width:420px;height:420px;opacity:.07;background:center/contain no-repeat;background-image:${fingerprintImage()}}
.ocw[data-theme=casefile] :is(.ocw-live,.ocw-say,.ocw-section-title,.ocw-ids,.ocw-rowago,.ocw-chip,.ocw-strip-k,.ocw-strip-m){font-family:"IBM Plex Mono",${MONO}}
.ocw[data-theme=casefile] .ocw-title{font-size:15px;font-weight:700}
.ocw[data-theme=casefile] .ocw-strip{display:grid;grid-template-columns:auto minmax(0,1fr) auto;border:1px solid #2a303c;border-radius:6px;overflow:hidden;background:rgba(18,21,28,.92)}
.ocw[data-theme=casefile] .ocw-strip>div{padding:6px 11px;display:grid;align-content:center;gap:1px;min-width:0}
.ocw[data-theme=casefile] .ocw-strip>div:first-child{background:#2a1416;border-right:1px solid #5a2427}
.ocw[data-theme=casefile] .ocw-strip>div:last-child{border-left:1px solid #2a303c;justify-items:center}
.ocw[data-theme=casefile] .ocw-strip-k{font-size:10px;letter-spacing:.12em;color:#8e97a6}
.ocw[data-theme=casefile] .ocw-strip>div:first-child>.ocw-strip-k{color:#ff9a9e}
.ocw[data-theme=casefile] .ocw-strip-v{font-weight:700;font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ocw[data-theme=casefile] .ocw-strip>div:first-child>.ocw-strip-v{color:#ffd9da}.ocw[data-theme=casefile] .ocw-strip>div:last-child>.ocw-strip-v{color:#ffb020}
.ocw[data-theme=casefile] .ocw-strip-t{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ocw[data-theme=casefile] .ocw-strip-m{font-size:10.5px;color:#8e97a6;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ocw[data-theme=casefile] .ocw-tabs{gap:4px;align-items:flex-end;border-bottom-color:#2a303c}
.ocw[data-theme=casefile] .ocw-tab[aria-pressed=true]{border:1px solid #2a303c;border-bottom:0;border-radius:6px 6px 0 0;margin-bottom:-1px;background:#12151c;color:#e2e5ea;padding:5px 13px 7px}
.ocw[data-theme=casefile] .ocw-chip{background:none;border:1px solid #2f3541;border-radius:4px;font-size:11px}
.ocw[data-theme=casefile] .ocw-chip[data-tone=amber]{border-color:#6b4a12;color:#ffcf70}.ocw[data-theme=casefile] .ocw-chip[data-tone=green]{border-color:#1f4a55;color:#9be3f2}
.ocw[data-theme=casefile] .ocw-chip[data-tone=blue]{border-color:#3b3566;color:#c4b8ff}
.ocw[data-theme=casefile] .ocw-badge{background:transparent;border:1.5px solid currentColor;border-radius:3px;font-size:10.5px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:#8fb9c4}
.ocw[data-theme=casefile] .ocw-badge[data-tone=amber]{color:#ffb020}.ocw[data-theme=casefile] .ocw-badge[data-tone=green]{color:#5ccfe6}
.ocw[data-theme=casefile] .ocw-badge[data-tone=blue]{color:#b8adff}.ocw[data-theme=casefile] .ocw-badge[data-tone=red]{color:#ff5a5f}
.ocw[data-theme=casefile] .ocw-dot[data-tone=amber]:not([data-motion=spin]),.ocw[data-theme=casefile] .ocw-dot[data-tone=red]:not([data-motion=spin]){border-radius:1px;transform:rotate(45deg)}
.ocw[data-theme=casefile] .ocw-dot[data-tone=blue]{border-radius:1px}
.ocw[data-theme=casefile] .ocw-dot[data-tone=gray]{background:transparent;border:1.5px solid #a7aebb}
.ocw[data-theme=casefile] .ocw-section[data-crew-section]{position:relative;padding-left:22px}
.ocw[data-theme=casefile] .ocw-section[data-crew-section]::before{content:'';position:absolute;left:9px;top:4px;bottom:-14px;width:1px;background:#2a303c}
.ocw[data-theme=casefile] .ocw-section[data-crew-section]>.ocw-group-head{margin-left:-22px;padding-left:4px}
.ocw[data-theme=casefile] .ocw-scroll{counter-reset:ocw-ex}
.ocw[data-theme=casefile] .ocw-rowname::before{counter-increment:ocw-ex;content:'EX-' counter(ocw-ex,decimal-leading-zero) ' ';font:500 10.5px ${MONO};color:#7d8696}
.ocw[data-theme=casefile] .ocw-scroll::after{content:'◆ needs you  ● working  ■ with manager  ○ idle';font:10.5px ${MONO};color:#7d8696;border-top:1px solid #20252e;padding-top:8px;white-space:pre-wrap}

/* F: blueprint */
.ocw[data-theme=blueprint]{--ocw-paper:linear-gradient(rgba(220,235,255,.16) 1px,transparent 1px) 0 0/100px 100px,linear-gradient(90deg,rgba(220,235,255,.16) 1px,transparent 1px) 0 0/100px 100px,
  linear-gradient(rgba(220,235,255,.06) 1px,transparent 1px) 0 0/20px 20px,linear-gradient(90deg,rgba(220,235,255,.06) 1px,transparent 1px) 0 0/20px 20px,#0f3a6b;
  --ocw-ink:#eef5ff;--oc-mute:#a9c6ee;--oc-line:#6f9bd2;--oc-soft:rgba(220,235,255,.08);--oc-gray:#cfe0f7;--oc-green:#eef5ff;--oc-amber:#ffd54a;--oc-red:#ff9f8a;
  --oc-blue:#cfe0f7;--ocw-top:rgba(15,58,107,.94);--ocw-card:rgba(15,58,107,.92);--ocw-label:#0f3a6b;--ocw-field:rgba(15,58,107,.9);--ocw-accent:#ffd54a;
  --ocw-pri-bg:rgba(15,58,107,.9);--ocw-pri-line:#ffd54a;--ocw-pri-fg:#ffe08a;--ocw-font:${COND};color-scheme:dark}
.ocw[data-theme=blueprint] :is(.ocw-btn,.ocw-mini,.ocw-chip,.ocw-badge,.ocw-group,.ocw-form,.ocw-card,.ocw-notice,.ocw-goal,.ocw-budget,.ocw-run,.ocw-empty,.ocw-set-card,.ocw-choice,.ocw-seg,input,select,textarea,.ocw-task,.ocw-swatch){border-radius:0}
.ocw[data-theme=blueprint] :is(.ocw-title,.ocw-tab,.ocw-btn,.ocw-section-title,.ocw-rowname,.ocw-set-title){text-transform:uppercase;letter-spacing:.08em}
.ocw[data-theme=blueprint] :is(.ocw-live,.ocw-say,.ocw-ids,.ocw-badge,.ocw-rowago,.ocw-chip,.ocw-strip-k){font-family:"IBM Plex Mono",${MONO}}
.ocw[data-theme=blueprint] .ocw-title{font-size:18px;font-weight:700}
.ocw[data-theme=blueprint] .ocw-strip{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));border:1.5px solid #eef5ff;background:rgba(15,58,107,.9)}
.ocw[data-theme=blueprint] .ocw-strip>div{padding:3px 8px;display:grid;min-width:0}
.ocw[data-theme=blueprint] .ocw-strip>div+div{border-left:1px solid #eef5ff}
.ocw[data-theme=blueprint] .ocw-strip-k{font-size:9.5px;letter-spacing:.14em;color:#a9c6ee}
.ocw[data-theme=blueprint] .ocw-strip-v{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ocw[data-theme=blueprint] .ocw-strip-t,.ocw[data-theme=blueprint] .ocw-strip-m{display:none}
.ocw[data-theme=blueprint] .ocw-tabs{border-bottom:0;gap:0}
.ocw[data-theme=blueprint] .ocw-tab{border:1.5px solid #eef5ff;color:#eef5ff;padding:4px 12px;font-weight:600;background:rgba(15,58,107,.9)}
.ocw[data-theme=blueprint] .ocw-tab+.ocw-tab{border-left:0}
.ocw[data-theme=blueprint] .ocw-tab[aria-pressed=true]{background:#eef5ff;color:#0f3a6b;border-color:#eef5ff}
.ocw[data-theme=blueprint] .ocw-btn[data-kind=primary]{border-style:dashed}
.ocw[data-theme=blueprint] .ocw-group{border:1.5px solid #eef5ff}
.ocw[data-theme=blueprint] .ocw-group>.ocw-card+.ocw-card{border-top:1px dashed #6f9bd2}
.ocw[data-theme=blueprint] :is(.ocw-section[data-crew-section=manager],.ocw-section[data-crew-section=idle],.ocw-section[data-crew-section=fired]) .ocw-group{border-style:dashed;border-color:#cfe0f7}
.ocw[data-theme=blueprint] .ocw-section[data-crew-section=needs] .ocw-group{border-color:#ffd54a}
.ocw[data-theme=blueprint] .ocw-group>.ocw-card[data-needs]{box-shadow:none}
.ocw[data-theme=blueprint] .ocw-badge{background:#eef5ff;color:#0f3a6b;font-weight:500}
.ocw[data-theme=blueprint] .ocw-badge[data-tone=amber]{background:#ffd54a}
.ocw[data-theme=blueprint] :is(.ocw-badge[data-tone=blue],.ocw-badge[data-tone=gray],.ocw-badge:not([data-tone])){background:transparent;color:#cfe0f7;outline:1px solid #cfe0f7}
.ocw[data-theme=blueprint] .ocw-scroll{counter-reset:ocw-part}
.ocw[data-theme=blueprint] .ocw-rowname::before{counter-increment:ocw-part;content:counter(ocw-part);display:inline-grid;place-items:center;width:18px;height:18px;margin-right:6px;
  border:1.5px solid currentColor;border-radius:50%;font:600 10px ${MONO};vertical-align:1px}
.ocw[data-theme=blueprint] .ocw-card[data-needs] .ocw-rowname{color:#ffd54a}
.ocw[data-theme=blueprint] .ocw-scroll::after{content:'SOLID = ACTIVE · DASHED = WAITING · YELLOW = NEEDS YOU';font:10.5px ${MONO};color:#a9c6ee}
.ocw[data-anim=on][data-theme=blueprint] .ocw-live>.ocw-dot{animation:ocw-rec 2s ease-in-out infinite}
.ocw[data-theme=blueprint] .ocw-live>.ocw-dot{border-radius:0;background:#ffd54a;box-shadow:none}

/* G: synthwave */
.ocw[data-theme=synthwave]{--ocw-paper:linear-gradient(to bottom,#0c0420 0%,#1d0838 45%,#46105e 70%,#2a0a3d 75%,#0c0420 100%);--ocw-ink:#f3e9ff;--oc-mute:#d6c2ff;
  --oc-line:rgba(214,194,255,.28);--oc-soft:rgba(214,194,255,.08);--oc-gray:#bba6e6;--oc-green:#3ef2ff;--oc-amber:#ffb36b;--oc-red:#ff6b8b;--oc-blue:#b48cff;
  --ocw-top:rgba(12,4,32,.88);--ocw-card:rgba(20,6,40,.86);--ocw-label:rgba(20,6,40,.75);--ocw-field:rgba(20,6,40,.85);--ocw-accent:#ff7ad9;
  --ocw-pri-bg:linear-gradient(90deg,#ff4fc8,#ff9d5c);--ocw-pri-line:transparent;--ocw-pri-fg:#1a0630;--ocw-font:"Exo 2",${SANS};color-scheme:dark}
.ocw[data-theme=synthwave] .ocw-title{font:800 19px 'ocw-synth',${SANS};letter-spacing:.08em;text-transform:uppercase;background:linear-gradient(to bottom,#fff 0%,#c9f6ff 45%,#ff7ad9 55%,#ffd27a 100%);
  -webkit-background-clip:text;background-clip:text;color:transparent;filter:drop-shadow(0 0 6px rgba(255,79,200,.6))}
.ocw[data-theme=synthwave] :is(.ocw-section-title,.ocw-live){font-family:'ocw-synth',${SANS};letter-spacing:.16em}
.ocw[data-theme=synthwave] .ocw-section-title{font-size:10px}
.ocw[data-theme=synthwave] .ocw-section[data-crew-section=needs] .ocw-section-title{color:#ffb36b;text-shadow:0 0 8px #ffb36b}
.ocw[data-theme=synthwave] .ocw-section[data-crew-section=working] .ocw-section-title{color:#3ef2ff;text-shadow:0 0 8px #3ef2ff}
.ocw[data-theme=synthwave] .ocw-section[data-crew-section=manager] .ocw-section-title{color:#c9a8ff;text-shadow:0 0 8px #c9a8ff}
.ocw[data-theme=synthwave] .ocw-tabs{border-bottom:0;gap:6px}
.ocw[data-theme=synthwave] .ocw-tab{border:1.5px solid rgba(214,194,255,.3);border-radius:999px;padding:4px 13px;background:rgba(20,6,40,.7);color:#d6c2ff}
.ocw[data-theme=synthwave] .ocw-tab[aria-pressed=true]{border-color:#ff7ad9;background:rgba(255,79,200,.18);color:#fff;box-shadow:0 0 12px rgba(255,79,200,.45)}
.ocw[data-theme=synthwave] .ocw-group{border:1.5px solid rgba(62,242,255,.4);border-radius:10px;box-shadow:0 0 12px rgba(62,242,255,.2)}
.ocw[data-theme=synthwave] .ocw-section[data-crew-section=needs] .ocw-group{border-color:#ff9d5c;box-shadow:0 0 16px rgba(255,157,92,.45)}
.ocw[data-theme=synthwave] .ocw-section[data-crew-section=manager] .ocw-group{border-color:rgba(180,140,255,.4);box-shadow:none}
.ocw[data-theme=synthwave] .ocw-dot:not([data-motion=spin]){box-shadow:0 0 8px currentColor}
.ocw[data-theme=synthwave] .ocw-badge[data-tone=amber]{color:#ffd2a8}.ocw[data-theme=synthwave] .ocw-badge[data-tone=green]{color:#b4f9ff}.ocw[data-theme=synthwave] .ocw-badge[data-tone=blue]{color:#dccbff}
.ocw[data-theme=synthwave] .ocw-btn[data-kind=primary]{font-weight:700}
.ocw-fx-stars{position:absolute;inset:0 0 40% 0;opacity:.7;background-image:radial-gradient(1px 1px at 7% 8%,#fff,transparent),radial-gradient(1px 1px at 29% 4%,#ffd6f5,transparent),
  radial-gradient(1px 1px at 54% 11%,#fff,transparent),radial-gradient(1px 1px at 84% 6%,#c9f6ff,transparent),radial-gradient(1px 1px at 93% 20%,#fff,transparent),
  radial-gradient(1px 1px at 16% 26%,#fff,transparent),radial-gradient(1px 1px at 70% 30%,#ffd6f5,transparent),radial-gradient(1px 1px at 40% 40%,#fff,transparent)}
.ocw-fx-sun{position:absolute;left:50%;top:58%;width:min(280px,60%);aspect-ratio:1;transform:translateX(-50%);border-radius:50%;opacity:.85;
  background:linear-gradient(to bottom,#ffe66d 0%,#ff9d5c 40%,#ff4f9a 75%);box-shadow:0 0 80px rgba(255,79,154,.5);
  -webkit-mask-image:linear-gradient(to bottom,#000 0 52%,transparent 52% 55%,#000 55% 60%,transparent 60% 64%,#000 64% 69%,transparent 69% 74%,#000 74% 79%,transparent 79%);
  mask-image:linear-gradient(to bottom,#000 0 52%,transparent 52% 55%,#000 55% 60%,transparent 60% 64%,#000 64% 69%,transparent 69% 74%,#000 74% 79%,transparent 79%)}
.ocw-fx-floor{position:absolute;left:-200px;right:-200px;top:76%;bottom:0;perspective:220px;perspective-origin:50% 0;overflow:hidden}
.ocw-fx-grid{position:absolute;inset:0 0 -60px 0;transform:rotateX(62deg);transform-origin:50% 0;background-color:#12052a;
  background-image:linear-gradient(rgba(255,79,200,.75) 2px,transparent 2px),linear-gradient(90deg,rgba(255,79,200,.75) 2px,transparent 2px);background-size:48px 40px}
.ocw[data-anim=on] .ocw-fx-grid{animation:ocw-floor 3.5s linear infinite}
.ocw-fx-horizon{position:absolute;left:0;right:0;top:76%;height:3px;background:#ff7ad9;box-shadow:0 0 16px #ff4fc8}
@keyframes ocw-floor{from{background-position:0 0}to{background-position:0 40px}}

/* H: pixel quest */
.ocw[data-theme=quest]{--ocw-paper:radial-gradient(#3a3270 1.5px,transparent 1.5px) 8px 12px/64px 64px,radial-gradient(#2a2452 1.5px,transparent 1.5px) 30px 34px/40px 40px,#0e0b22;
  --ocw-ink:#f4f0ff;--oc-mute:#cfc6ff;--oc-line:#5b4fb8;--oc-soft:rgba(160,140,255,.1);--oc-gray:#9b90e0;--oc-green:#9ff7c4;--oc-amber:#ffe66b;--oc-red:#ff8a8a;
  --oc-blue:#d9b8ff;--ocw-top:#0e0b22;--ocw-card:#241d55;--ocw-label:transparent;--ocw-field:#17123a;--ocw-accent:#ffe66b;--ocw-pri-bg:#5a3d0e;--ocw-pri-line:#f4f0ff;
  --ocw-pri-fg:#ffe66b;--ocw-font:'ocw-pixel',${MONO};color-scheme:dark;font-size:14px;line-height:1.3;font-variant-ligatures:none;font-feature-settings:'liga' 0,'clig' 0}
.ocw[data-theme=quest] .ocw-scroll{gap:14px;padding-left:16px;padding-right:16px}
.ocw[data-theme=quest] .ocw-top{margin:0 -16px;padding:14px 16px 10px;gap:12px;border-bottom:0;-webkit-backdrop-filter:none;backdrop-filter:none}
.ocw[data-theme=quest] :is(.ocw-head,.ocw-tabs,.ocw-group,.ocw-form,.ocw-quest,.ocw-set-card,.ocw-empty,.ocw-goal,.ocw-budget,.ocw-run){background:#241d55;border:3px solid #f4f0ff;border-radius:0;
  box-shadow:0 0 0 3px #0e0b22,0 0 0 6px #7d6fe0;margin:6px}
.ocw[data-theme=quest] .ocw-head{padding:6px 10px}
.ocw[data-theme=quest] .ocw-tabs{padding:3px 6px}
.ocw[data-theme=quest] :is(.ocw-title,.ocw-tab,.ocw-section-title,.ocw-rowname,.ocw-set-title,.ocw-quest-who){font-family:'ocw-silk',${MONO};text-transform:uppercase;letter-spacing:.02em}
.ocw[data-theme=quest] .ocw-title{font-size:16px}
.ocw[data-theme=quest] .ocw-tab{font-size:12px;border:0;color:#cfc6ff;padding:2px 8px}
.ocw[data-theme=quest] .ocw-tab[aria-pressed=true]{color:#ffe66b}
.ocw[data-theme=quest] .ocw-tab[aria-pressed=true]::before{content:'▶ '}
.ocw[data-anim=on][data-theme=quest] .ocw-tab[aria-pressed=true]::before{animation:ocw-blink 1s steps(1) infinite}
.ocw[data-theme=quest] :is(.ocw-btn,.ocw-mini,.ocw-chip,.ocw-badge,.ocw-card,.ocw-notice,.ocw-choice,.ocw-seg,input,select,textarea,.ocw-task,.ocw-swatch){border-radius:0}
.ocw[data-theme=quest] .ocw-btn{border:2px solid #cfc6ff;background:#17123a}
.ocw[data-theme=quest] .ocw-btn[data-kind=primary]{border:3px solid #f4f0ff;box-shadow:0 0 0 3px #e0a83a}
.ocw[data-theme=quest] .ocw-btn[data-kind=danger]{border-color:#ff8a8a;background:#3a1420;color:#ffc2c2}
.ocw[data-theme=quest] .ocw-section-title{font-size:11px}
.ocw[data-theme=quest] .ocw-section[data-crew-section=needs] .ocw-section-title{color:#ffe66b}
.ocw[data-theme=quest] .ocw-section[data-crew-section=working] .ocw-section-title{color:#9ff7c4}
.ocw[data-theme=quest] .ocw-section[data-crew-section=manager] .ocw-section-title{color:#d9b8ff}
.ocw[data-theme=quest] .ocw-group>.ocw-card[data-needs]{box-shadow:inset 0 0 0 2px #e0a83a;background:rgba(255,230,107,.08)}
.ocw[data-theme=quest] .ocw-badge{background:transparent;font-weight:700}
.ocw[data-theme=quest] .ocw-badge[data-tone=amber]{color:#ffe66b}.ocw[data-theme=quest] .ocw-badge[data-tone=green]{color:#9ff7c4}.ocw[data-theme=quest] .ocw-badge[data-tone=blue]{color:#d9b8ff}
.ocw[data-theme=quest] .ocw-dot:not([data-motion=spin]){border-radius:0}
.ocw[data-theme=quest] .ocw-quest{display:grid;gap:6px;padding:9px 12px;position:sticky;bottom:8px;z-index:2}
.ocw[data-theme=quest] .ocw-quest[hidden]{display:none}
.ocw[data-theme=quest] .ocw-quest{box-shadow:0 0 0 3px #0e0b22,0 0 0 6px #e0a83a}
.ocw-quest-who{color:#ffe66b;margin-right:6px}
.ocw-quest-go{display:flex;gap:16px}
.ocw-quest-go>button{background:none;border:0;padding:0;cursor:pointer;color:#cfc6ff}
.ocw-quest-go>button:first-child{color:#ffe66b}.ocw-quest-go>button:first-child::before{content:'▶ '}

/* I: field notebook */
.ocw[data-theme=notebook]{--ocw-paper:linear-gradient(#cdd9ec 1px,transparent 1px) 0 20px/100% 28px,#f7f2e6;--ocw-ink:#26303d;--oc-mute:#4a5566;--oc-line:rgba(60,70,90,.22);
  --oc-soft:rgba(60,70,90,.05);--oc-gray:#8a96a8;--oc-green:#1f5fbf;--oc-amber:#b3261e;--oc-red:#b3261e;--oc-blue:#6b3fa0;--ocw-top:rgba(247,242,230,.95);
  --ocw-card:#fffdf7;--ocw-label:#f7f2e6;--ocw-field:#fffdf7;--ocw-accent:#1f3a66;--ocw-pri-bg:#1f3a66;--ocw-pri-line:#1f3a66;--ocw-pri-fg:#fffdf7;--ocw-font:${SANS};
  color-scheme:light}
.ocw[data-theme=notebook] .ocw-scroll{padding-left:44px}
.ocw[data-theme=notebook] .ocw-top{margin-left:-44px;padding-left:44px;-webkit-backdrop-filter:none;backdrop-filter:none}
.ocw-fx-margin{position:absolute;top:0;bottom:0;left:34px;width:1.5px;background:#e8a3a3}
.ocw-fx-holes{position:absolute;top:0;bottom:0;left:0;width:22px;background-image:radial-gradient(circle at 11px 14px,#d8cfbb 5px,transparent 5.5px);background-size:22px 56px}
.ocw[data-theme=notebook] :is(.ocw-title,.ocw-say,.ocw-tab,.ocw-section-title,.ocw-rowhead>.ocw-badge,.ocw-set-title){font-family:'ocw-hand',"Segoe Print","Ink Free","Bradley Hand",cursive;font-weight:700;letter-spacing:0;text-transform:none}
.ocw[data-theme=notebook] .ocw-title{font-size:30px;line-height:1;color:#1f3a66}
.ocw[data-theme=notebook] .ocw-say{font-size:18px}
.ocw[data-theme=notebook] .ocw-tabs{border-bottom:0;gap:6px;align-items:flex-end}
.ocw[data-theme=notebook] .ocw-tab{font-size:19px;padding:0 12px;border:0;background:#cfe6d6;color:#1f4d33;transform:rotate(1deg)}
.ocw[data-theme=notebook] .ocw-tab[data-crew-view=notes]{background:#d6e1f5;color:#1f3a66;transform:rotate(-.5deg)}
.ocw[data-theme=notebook] .ocw-tab[data-crew-view=runs]{background:#f2d6df;color:#6b1f3a;transform:rotate(1.5deg)}
.ocw[data-theme=notebook] .ocw-tab[aria-pressed=true]{background:#ffe08a;color:#3a2a00;transform:rotate(-1.5deg);box-shadow:0 1px 2px rgba(60,50,30,.25)}
.ocw[data-theme=notebook] .ocw-section-title{font-size:21px;color:#4a5566}
.ocw[data-theme=notebook] .ocw-section[data-crew-section=needs] .ocw-section-title{color:#b3261e}
.ocw[data-theme=notebook] .ocw-section[data-crew-section=working] .ocw-section-title{color:#1f5fbf}
.ocw[data-theme=notebook] .ocw-section[data-crew-section=manager] .ocw-section-title{color:#6b3fa0}
.ocw[data-theme=notebook] .ocw-group{border:0;border-radius:2px;box-shadow:0 1px 3px rgba(60,50,30,.22)}
.ocw[data-theme=notebook] .ocw-group>.ocw-card[data-needs]{box-shadow:none}
.ocw[data-theme=notebook] .ocw-card[data-needs] .ocw-rowtask{background:#fff09a;color:#26303d;padding:0 3px}
.ocw[data-theme=notebook] .ocw-rowhead>.ocw-badge{background:none;font-size:17px;padding:0;color:#1f5fbf}
.ocw[data-theme=notebook] .ocw-rowhead>.ocw-badge[data-tone=amber],.ocw[data-theme=notebook] .ocw-rowhead>.ocw-badge[data-tone=red]{color:#b3261e}
.ocw[data-theme=notebook] .ocw-rowhead>.ocw-badge[data-tone=blue]{color:#6b3fa0}
.ocw[data-theme=notebook] .ocw-rowhead>.ocw-badge:not([data-tone]),.ocw[data-theme=notebook] .ocw-rowhead>.ocw-badge[data-tone=gray]{color:#4a5566}
.ocw[data-theme=notebook] .ocw-dot{background:transparent!important;border:1.8px solid currentColor;border-radius:2px;width:12px;height:12px;transform:rotate(-6deg);box-shadow:none!important}
.ocw[data-theme=notebook] .ocw-dot[data-motion=spin]{border:0;border-radius:0;transform:none;background:color-mix(in srgb,currentColor 38%,transparent)!important}
.ocw[data-theme=notebook] .ocw-dot[data-tone=green]{color:#1f5fbf}.ocw[data-theme=notebook] .ocw-dot[data-tone=amber],.ocw[data-theme=notebook] .ocw-dot[data-tone=red]{color:#b3261e;border-radius:50%}
.ocw[data-theme=notebook] .ocw-dot[data-tone=blue]{color:#6b3fa0}.ocw[data-theme=notebook] .ocw-dot[data-tone=gray]{color:#8a96a8}
.ocw[data-theme=notebook] .ocw-kit{background:#fffdf7;box-shadow:0 1px 3px rgba(60,50,30,.25);transform:rotate(-4deg);margin:2px 4px 2px 0}
.ocw[data-theme=notebook] .ocw-kit::after{content:'';position:absolute;top:-6px;left:9px;width:26px;height:10px;background:rgba(236,200,120,.7);transform:rotate(3deg)}
.ocw[data-theme=notebook] .ocw-kit::before{display:none}
.ocw[data-theme=notebook] .ocw-scroll::after{content:'— Kit was here';justify-self:end;font:700 19px 'ocw-hand',"Segoe Print",cursive;color:#6b7686;transform:rotate(-2deg)}
.ocw[data-theme=notebook][data-mascot=nox] .ocw-scroll::after{content:'— Nox was here'}
.ocw[data-theme=notebook][data-mascot=off] .ocw-scroll::after{content:none}

/* the pickers' little previews */
.ocw-swatch{width:42px;height:32px;flex:none;border-radius:5px;border:1px solid var(--oc-line);position:relative;overflow:hidden}
.ocw-swatch[data-swatch=rain]{background:repeating-linear-gradient(transparent 0 2px,#020703 2px 3px),
  linear-gradient(transparent,#2fd567 85%,#c9ffd9 85%) 4px 0/2px 18px no-repeat,linear-gradient(transparent,#2fd567 85%,#c9ffd9 85%) 11px 4px/2px 24px no-repeat,
  linear-gradient(transparent,#2fd567 85%,#c9ffd9 85%) 18px 0/2px 12px no-repeat,linear-gradient(transparent,#2fd567 85%,#c9ffd9 85%) 25px 6px/2px 21px no-repeat,
  linear-gradient(transparent,#2fd567 85%,#c9ffd9 85%) 32px 0/2px 21px no-repeat,#020703}
.ocw-swatch[data-swatch=crt]{background:repeating-linear-gradient(transparent 0 2px,rgba(0,0,0,.35) 2px 3px),radial-gradient(#0a3a18,#010502)}
.ocw-swatch[data-swatch=amber]{background:repeating-linear-gradient(transparent 0 2px,rgba(0,0,0,.35) 2px 3px),radial-gradient(#3a2200,#0a0500);box-shadow:inset 0 0 0 3px #0a0500,inset 0 0 0 5px #c98420}
.ocw-swatch[data-swatch=hex]{background:repeating-linear-gradient(90deg,rgba(79,214,255,.35) 0 2px,transparent 2px 5px) 0 4px/100% 3px no-repeat,repeating-linear-gradient(90deg,rgba(79,214,255,.25) 0 2px,transparent 2px 5px) 0 12px/100% 3px no-repeat,repeating-linear-gradient(90deg,rgba(124,240,192,.25) 0 2px,transparent 2px 5px) 0 20px/100% 3px no-repeat,#0a0e16}
.ocw-swatch[data-swatch=incident]{background:linear-gradient(90deg,transparent,#ff5a5f,transparent) 0 60%/100% 2px no-repeat,radial-gradient(ellipse at 100% 0,rgba(255,70,80,.35),transparent 60%),#0b0d11}
.ocw-swatch[data-swatch=casefile]{background:linear-gradient(#2a1416,#2a1416) 0 0/100% 6px no-repeat,linear-gradient(rgba(150,170,200,.18) 1px,transparent 1px) 0 0/6px 6px,linear-gradient(90deg,rgba(150,170,200,.18) 1px,transparent 1px) 0 0/6px 6px,#0c0e12}
.ocw-swatch[data-swatch=blueprint]{background:linear-gradient(rgba(220,235,255,.3) 1px,transparent 1px) 0 0/8px 8px,linear-gradient(90deg,rgba(220,235,255,.3) 1px,transparent 1px) 0 0/8px 8px,#0f3a6b}
.ocw-swatch[data-swatch=synthwave]{background:radial-gradient(circle at 50% 70%,#ffe66d 0 7px,#ff4f9a 8px 9px,transparent 10px) no-repeat,linear-gradient(transparent 70%,#ff7ad9 70% 73%,#12052a 73%),linear-gradient(#0c0420,#46105e)}
.ocw-swatch[data-swatch=quest]{background:#0e0b22;box-shadow:inset 0 0 0 4px #0e0b22,inset 0 0 0 6px #f4f0ff,inset 0 0 0 30px #241d55}
.ocw-swatch[data-swatch=notebook]{background:linear-gradient(90deg,transparent 9px,#e8a3a3 9px 10px,transparent 10px),linear-gradient(#cdd9ec 1px,transparent 1px) 0 2px/100% 6px,#f7f2e6}
`;

// ---- settings ------------------------------------------------------------------
// The panel's look is set per session, falling back to a default for all
// sessions. Both live in this window's storage, so they stay on this computer
// and survive a restart. Every panel render shares one copy and hears every
// change, from this window or another.
const SETTINGS_KEY = 'opencrew.settings.v1';
const SETTINGS_SESSION_LIMIT = 500;
const bool = (value) => typeof value === 'boolean';
const LOOK = {
  mascot: { def: true, ok: bool },
  mascotWho: { def: 'kit', ok: (value) => MASCOT_IDS.includes(value) },
  background: { def: false, ok: bool },
  theme: { def: 'rain', ok: (value) => THEME_IDS.includes(value) },
  motion: { def: 'auto', ok: (value) => ['auto', 'on', 'off'].includes(value) },
  caption: { def: true, ok: bool },
  fired: { def: false, ok: bool },
};
const LOOK_LABELS = { mascot: 'mascot', mascotWho: 'mascot', background: 'background', theme: 'background', motion: 'animations', caption: 'status line', fired: 'fired workers' };

function cleanLook(value) {
  const out = {};
  if (!value || typeof value !== 'object') return out;
  for (const [key, spec] of Object.entries(LOOK)) if (spec.ok(value[key])) out[key] = value[key];
  return out;
}

function loadSettings() {
  const storage = windowStorage();
  let defaults = {};
  const sessions = new Map();
  const listeners = new Set();
  const read = () => {
    defaults = {};
    sessions.clear();
    try {
      const saved = storage ? JSON.parse(storage.getItem(SETTINGS_KEY) || 'null') : null;
      if (saved && typeof saved === 'object') {
        defaults = cleanLook(saved.defaults);
        for (const [id, look] of Object.entries(saved.sessions || {})) {
          const clean = cleanLook(look);
          if (id.length >= 4 && id.length <= 128 && Object.keys(clean).length) sessions.set(id, clean);
        }
      }
    } catch (error) { /* unreadable: start from the defaults */ }
  };
  const save = () => {
    while (sessions.size > SETTINGS_SESSION_LIMIT) sessions.delete(sessions.keys().next().value);
    if (!storage) return;
    try {
      storage.setItem(SETTINGS_KEY, JSON.stringify({ defaults, sessions: Object.fromEntries(sessions) }));
    } catch (error) { /* full or turned off: still kept for this window */ }
  };
  const notify = () => { for (const fn of [...listeners]) { try { fn(); } catch (error) { /* one panel's failure is its own */ } } };
  const base = () => Object.fromEntries(Object.entries(LOOK).map(([key, spec]) => [key, key in defaults ? defaults[key] : spec.def]));
  read();
  if (typeof globalThis.addEventListener === 'function') {
    try {
      globalThis.addEventListener('storage', (event) => { if (!event || event.key === SETTINGS_KEY || event.key === null) { read(); notify(); } });
    } catch (error) { /* no cross-window updates */ }
  }
  return {
    defaults: base,
    // What a session shows: its own choices over the defaults.
    look(id) { return { ...base(), ...(id && sessions.get(id) || {}) }; },
    own(id) { return { ...(id && sessions.get(id) || {}) }; },
    // scope: 'default', or a session ID. A session choice equal to the
    // default is not kept, so the session follows later default changes.
    set(scope, key, value) {
      if (!LOOK[key] || !LOOK[key].ok(value)) return;
      if (scope === 'default') {
        defaults[key] = value;
      } else if (typeof scope === 'string' && scope) {
        const own = { ...(sessions.get(scope) || {}) };
        if (base()[key] === value) delete own[key]; else own[key] = value;
        sessions.delete(scope);
        if (Object.keys(own).length) sessions.set(scope, own);
      } else {
        return;
      }
      save();
      notify();
    },
    reset(id) {
      if (!sessions.has(id)) return;
      sessions.delete(id);
      save();
      notify();
    },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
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
    const settings = loadSettings();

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
          backView: 'crew',        // the tab the settings view goes back to
          setScope: 'session',     // settings edits this session, or the default for all
          crew: null,              // last crewSettings reply for scopeKey
          crewWrites: [],          // crew setting changes on their way, oldest first
          setSig: '',              // what the settings view was drawn from
          theme: '',               // background whose decoration is built
          checkFold: {},           // checklists the person folded or unfolded, by id
          checkAll: false,         // closed items shown too
        };
        // This session's look: its own settings over the defaults.
        const look = () => settings.look(currentScope().manager);
        let reduceQuery = null;   // the system's reduced-motion setting
        try {
          reduceQuery = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
        } catch (error) { reduceQuery = null; }

        const style = h('style', { text: CSS + ICON_CSS + CHECKLIST_CSS + SETTINGS_CSS + KIT_CSS + THEME_CSS });
        const fontStyle = h('style', { 'data-crew-fonts': '' });   // a background's embedded fonts
        const fxUnder = h('div', { cls: 'ocw-fx', 'aria-hidden': 'true', 'data-crew-fx': 'under' });
        const fxOver = h('div', { cls: 'ocw-fx-over', 'aria-hidden': 'true', 'data-crew-fx': 'over' });
        // Kit, the mascot, and the line under the title that says what the crew is doing.
        const kit = h('span', { cls: 'ocw-kit', 'data-mood': 'idle', 'data-crew-mascot': 'idle', 'aria-hidden': 'true' }, [
          h('span', { cls: 'ocw-kit-a' }), h('span', { cls: 'ocw-kit-b' }),
        ]);
        if (kit.style && typeof kit.style.setProperty === 'function') kit.style.setProperty('--ocw-sync', `-${Date.now() % MOTION_CYCLE_MS}ms`);
        const kitSay = h('span', { cls: 'ocw-say', 'data-crew-mascot-say': '' });
        const liveDot = h('span', { cls: 'ocw-dot', 'data-tone': 'gray', 'data-motion': 'pulse' });
        const liveText = h('span', { text: 'Connecting' });
        const refreshButton = h('button', { type: 'button', cls: 'ocw-icon', title: 'Refresh now', 'aria-label': 'Refresh now', 'data-crew-action': 'refresh', onclick: () => requestLoad('manual') }, [icon('refresh')]);
        const gearButton = h('button', {
          type: 'button', cls: 'ocw-icon', title: 'Settings', 'aria-label': 'Settings', 'aria-pressed': 'false', 'data-crew-action': 'settings',
          onclick: () => switchView(state.view === 'settings' ? state.backView : 'settings'),
        }, [icon('gear')]);
        // Some backgrounds add a case tag by the title, a title block under
        // the head, or a game dialog for the worker who needs the person.
        const titleTag = h('span', { cls: 'ocw-tag', 'data-crew-tag': '' });
        const strip = h('div', { cls: 'ocw-strip', 'data-crew-strip': '' });
        const quest = h('div', { cls: 'ocw-quest', 'data-crew-quest': '', hidden: 'hidden' });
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
            h('div', { cls: 'ocw-brand' }, [kit, h('div', { cls: 'ocw-brandtext' }, [
              h('div', { cls: 'ocw-titleline' }, [h('h2', { cls: 'ocw-title', text: 'OpenCrew' }), titleTag]), kitSay,
            ])]),
            h('div', { cls: 'ocw-live', 'data-crew-live': 'indicator' }, [liveDot, liveText, refreshButton, gearButton]),
          ]),
          strip,
          h('div', { cls: 'ocw-tabs', role: 'tablist' }, VIEWS.map((name) => tabs.get(name))),
          crewBar, noteBar,
        ]);
        // The panel is a fixed frame: a background's decoration sits behind
        // (and for screen effects, in front of) the part that scrolls.
        const scroller = h('div', { cls: 'ocw-scroll' }, [topBar, noticeHost, status, body, notes, quest]);
        const root = h('div', { cls: 'ocw', 'data-crew-panel': 'rendered', 'data-crew-current-view': state.view }, [
          style, fontStyle, fxUnder, scroller, fxOver,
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
          liveDot.setAttribute('data-motion', { live: 'live', polling: 'pulse', connecting: 'pulse' }[mode] || 'still');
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
            scroller.scrollTop = 0; // another session's crew starts at its top
            state.crew = null;
            state.setSig = '';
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
            const fired = look().fired;
            state.loadedFired = fired;
            const result = view === 'runs'
              ? await rpc.crewRunPage({ manager: scope.manager, limit: RUN_LIMIT, ...(state.runCursor ? { cursor: state.runCursor } : {}) }, options)
              : view === 'notes'
                ? await rpc.crewNotes({
                  manager: scope.manager, ...(query ? { q: query } : {}), ...(state.noteKind ? { kind: state.noteKind } : {}),
                  ...(state.noteAll ? { all: true } : {}), ...(state.noteCursor ? { cursor: state.noteCursor } : {}),
                }, options)
                : await rpc.crewOverview({ manager: scope.manager, ...(fired ? { retired: true } : {}) }, options);
            if (view === 'settings') {
              // The crew settings come with the overview; an older OpenCrew
              // without them still shows the look settings.
              try {
                state.crew = await rpc.crewSettings({ manager: scope.manager }, options);
              } catch (error) {
                state.crew = { status: 'error', reason: error && error.message ? String(error.message) : 'The crew settings could not be read.' };
              }
            }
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
                h('summary', { title: 'More actions', 'aria-label': `More actions for ${worker.name}` }, [icon('more')]),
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
            h('button', { type: 'button', cls: 'ocw-icon', 'aria-label': 'Dismiss', onclick: () => { state.notice = null; draw(); } }, [icon('close')]),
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

        // The session's own checklist: what is open, why it stopped, and Stop
        // or Continue.
        function checklistBlock(list, actionsOn, now) {
          if (!list || typeof list !== 'object' || !Array.isArray(list.items) || !CHECKLIST_BADGES[list.status]) return null;
          const counts = list.counts || {};
          const [label, tone] = CHECKLIST_BADGES[list.status];
          const folded = list.id in state.checkFold ? state.checkFold[list.id] : list.status === 'done';
          const live = ['active', 'waiting', 'checking'].includes(list.status);
          const percent = counts.total ? Math.round((100 * counts.closed) / counts.total) : 0;
          const closed = list.items.filter((item) => item.status === 'done' || item.status === 'cannot');
          const shown = state.checkAll ? list.items : list.items.filter((item) => !closed.includes(item));
          const fill = h('span');
          if (fill.style && typeof fill.style.setProperty === 'function') fill.style.setProperty('width', `${percent}%`);
          const act1 = (action) => () => void act({ action, requestID: newRequestID() });
          const why = list.status === 'paused' ? `Paused: ${text(list.reason)}.`
            : list.status === 'waiting' ? 'Everything else is done. Answer in the chat and it carries on.'
              : list.status === 'checking' ? 'A separate session is comparing the results with what you asked.'
                : list.status === 'off' ? '"Keep going until the job is done" is off in the settings, so nothing sends it back to these.'
                  : list.status === 'done' ? `Finished ${ago(list.updatedAt, now)}.` : 'It goes back to the open items by itself until all are done.';
          return h('section', { cls: 'ocw-section', 'data-crew-checklist': list.status, 'data-folded': folded ? 'true' : 'false' }, [
            h('button', {
              type: 'button', cls: 'ocw-group-head', 'data-crew-group': 'checklist', 'aria-expanded': folded ? 'false' : 'true',
              onclick: () => { state.checkFold[list.id] = !folded; draw(); },
            }, [
              icon(folded ? 'right' : 'down'),
              h('span', { cls: 'ocw-section-title', text: `Checklist (${counts.closed} of ${counts.total})` }),
              h('span', { cls: 'ocw-badge', 'data-tone': tone, text: label }),
            ]),
            folded ? null : h('div', { cls: 'ocw-group' }, [h('div', { cls: 'ocw-check' }, [
              h('div', { cls: 'ocw-summary', text: text(list.title) }),
              h('div', { cls: 'ocw-check-bar', role: 'progressbar', 'aria-label': 'Checklist progress', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(percent) }, [fill]),
              h('div', { cls: 'ocw-meta', 'data-crew-checklist-why': '', text: why }),
              shown.length ? h('ul', { cls: 'ocw-check-list' }, shown.map((item) => {
                const [mark, name] = ITEM_MARKS[item.status] || ITEM_MARKS.open;
                const detail = item.status === 'open' && item.check === 'open' ? `The check found: ${item.checkNote}`
                  : item.status === 'user' ? item.needed
                    : item.check === 'open' ? `${item.result} (the check disagrees: ${item.checkNote})` : item.status === 'open' ? '' : item.result;
                return h('li', { 'data-item': item.status, 'data-crew-item': String(item.n) }, [
                  h('span', { cls: 'ocw-check-mark', title: name, role: 'img', 'aria-label': name, text: mark ? null : '?' }, [mark ? icon(mark) : null]),
                  h('span', {}, [h('span', { text: item.text }), detail ? h('span', { cls: 'ocw-meta', text: detail }) : null]),
                ]);
              })) : null,
              h('div', { cls: 'ocw-actions' }, [
                closed.length ? button(state.checkAll ? 'Hide finished items' : `Show ${closed.length} finished`, () => { state.checkAll = !state.checkAll; draw(); }, 'ghost', { 'data-crew-checklist-act': 'all' }) : null,
                actionsOn && live ? button('Stop', act1('checklist_pause'), null, { 'data-crew-checklist-act': 'pause', title: 'The session finishes its current turn and then stays idle' }) : null,
                actionsOn && list.status === 'paused' ? button('Continue', act1('checklist_resume'), 'primary', { 'data-crew-checklist-act': 'resume' }) : null,
                actionsOn && !live ? button('Remove', act1('checklist_drop'), 'ghost', { 'data-crew-checklist-act': 'drop' }) : null,
              ].filter(Boolean)),
            ])]),
          ]);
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
          const checklist = checklistBlock(result.checklist, actionsOn, now);
          if (checklist) body.appendChild(checklist);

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
              }, [icon(folded ? 'right' : 'down'), h('span', { cls: 'ocw-section-title', text: `${title} (${list.length})` })]),
              folded ? null : h('div', { cls: 'ocw-group' },
                list.map((worker) => workerCard(worker, active.filter((other) => other.sessionID !== worker.sessionID), actionsOn, now, small))),
            ]));
          }
          if (workers.length && !shown) {
            drawEmpty(query ? `No worker matches "${state.crewQuery.trim()}".` : 'Nobody in this group right now.',
              [button('Show everyone', () => { state.crewFilter = ''; state.crewQuery = ''; crewSearch.value = ''; draw(); })]);
          }

          const toggle = h('input', { type: 'checkbox', 'data-crew-all': 'input', 'aria-label': 'Show fired workers' });
          toggle.checked = look().fired;
          toggle.addEventListener('change', () => { setLook('fired', toggle.checked === true, 'session'); requestLoad('manual'); });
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
        // The Animations setting wins over it: On runs everything, Off stops
        // everything. data-anim says whether a background's decoration moves.
        // Returns who asks for less motion under Auto, or null.
        function matchMotion() {
          const host = typeof document !== 'undefined' && document.documentElement
            && typeof document.documentElement.getAttribute === 'function' ? document.documentElement.getAttribute('data-motion') : null;
          const pref = look().motion;
          const motion = pref === 'on' ? 'full' : pref === 'off' ? 'reduce' : host;
          if (motion === 'reduce' || motion === 'full') root.setAttribute('data-host-motion', motion);
          else if (typeof root.removeAttribute === 'function') root.removeAttribute('data-host-motion');
          const systemReduce = reduceQuery ? reduceQuery.matches === true : false;
          root.setAttribute('data-anim', motion === 'full' || (motion !== 'reduce' && !systemReduce) ? 'on' : 'off');
          return host === 'reduce' ? 'OpenCode' : host !== 'full' && systemReduce ? 'Your system' : null;
        }

        // The look settings: the background, its fonts and decoration, the
        // mascot and the status line.
        function applyLook() {
          const now = look();
          const theme = now.background ? now.theme : '';
          if (theme) root.setAttribute('data-theme', theme); else if (typeof root.removeAttribute === 'function') root.removeAttribute('data-theme');
          root.setAttribute('data-mascot', now.mascot ? now.mascotWho : 'off');
          kit.setAttribute('data-who', now.mascotWho);
          if (now.mascot) kit.removeAttribute('hidden'); else kit.setAttribute('hidden', 'hidden');
          if (now.caption) kitSay.removeAttribute('hidden'); else kitSay.setAttribute('hidden', 'hidden');
          const fonts = themeFontCss(theme);
          if (fontStyle.textContent !== fonts) fontStyle.textContent = fonts;
          if (state.theme !== theme) {
            state.theme = theme;
            clear(fxUnder);
            clear(fxOver);
            if (theme) {
              const [under, over] = themeFx(theme, h);
              for (const el of under) fxUnder.appendChild(el);
              for (const el of over) fxOver.appendChild(el);
            }
          }
          matchMotion();
        }

        function sessionTitle(scope) {
          try {
            const session = props.session;
            if (session && typeof session.title === 'string' && session.title.trim()) return session.title.trim();
            const stored = scope.server && scope.server.data && scope.server.data.session && typeof scope.server.data.session.get === 'function'
              ? scope.server.data.session.get(scope.manager) : null;
            if (stored && typeof stored.title === 'string' && stored.title.trim()) return stored.title.trim();
          } catch (error) { /* no title */ }
          return 'This session';
        }

        // A background's extras: the case tag, the title block and the
        // game dialog. Built from the crew, so redrawn with it.
        function drawExtras() {
          const theme = state.theme;
          const scope = currentScope();
          const short = scope.manager ? scope.manager.slice(-4).toUpperCase() : '----';
          const overview = state.overview && state.overview.status === 'ok' ? state.overview : null;
          const workers = overview && Array.isArray(overview.workers) ? overview.workers.filter((worker) => !worker.retired) : [];
          const needing = workers.filter((worker) => groupOf(worker) === 'needs');
          const tag = theme === 'incident' ? `CASE IR-${short}` : '';
          if (titleTag.textContent !== tag) titleTag.textContent = tag;
          clear(strip);
          const cell = (children) => h('div', {}, children);
          const kv = (k, v) => cell([h('span', { cls: 'ocw-strip-k', text: k }), h('span', { cls: 'ocw-strip-v', text: v })]);
          if (theme === 'casefile') {
            strip.appendChild(kv('CASE', `IR-${short}`));
            strip.appendChild(cell([h('span', { cls: 'ocw-strip-t', text: sessionTitle(scope) }),
              h('span', { cls: 'ocw-strip-m', text: `${workers.length} ${workers.length === 1 ? 'worker' : 'workers'} · ${needing.length} need${needing.length === 1 ? 's' : ''} you` })]));
            strip.appendChild(kv('CREW', String(workers.length)));
          } else if (theme === 'blueprint') {
            const sheet = VIEWS.indexOf(state.view) + 1;
            strip.appendChild(kv('DWG NO.', `CREW-${short}`));
            strip.appendChild(kv('STATUS', { live: 'Live', polling: 'Polling', offline: 'Offline', connecting: 'Connecting' }[state.live] || 'Live'));
            strip.appendChild(kv('PARTS', String(workers.length)));
            strip.appendChild(kv('SHEET', sheet ? `${sheet} OF ${VIEWS.length}` : 'SETTINGS'));
          }
          clear(quest);
          const first = theme === 'quest' && state.view === 'crew' ? needing[0] : null;
          if (!first) { quest.setAttribute('hidden', 'hidden'); return; }
          quest.removeAttribute('hidden');
          const what = first.task && typeof first.task.summary === 'string' && first.task.summary ? first.task.summary : 'needs you';
          quest.appendChild(h('div', {}, [h('span', { cls: 'ocw-quest-who', text: `${first.name}:` }), h('span', { text: what })]));
          quest.appendChild(h('div', { cls: 'ocw-quest-go' }, [
            h('button', { type: 'button', 'data-crew-quest-open': first.sessionID, text: 'Open chat', onclick: () => openWorker(first.sessionID) }),
            h('button', { type: 'button', 'data-crew-quest-show': 'needs', text: 'Show', onclick: () => { state.crewFilter = 'needs'; draw(); } }),
          ]));
        }

        // ---- the settings view ------------------------------------------------

        function setLook(key, value, where) {
          const id = currentScope().manager;
          const target = (where || state.setScope) === 'default' || !id ? 'default' : id;
          settings.set(target, key, value);
        }

        // Changes are sent one after the other, so the last click wins. The
        // controls show a change at once and stay usable while it is on its
        // way: a slow or stuck OpenCode must not leave a switch greyed out.
        let crewQueue = Promise.resolve();
        function writeCrew(change) {
          const scope = currentScope();
          const client = scope.server && scope.server.client;
          if (!scope.manager || !client || typeof client.rpc !== 'function') return;
          const write = { key: scope.key, change };
          state.crewWrites.push(write);
          draw();
          crewQueue = crewQueue.then(() => sendCrew(scope, client, write));
        }

        async function sendCrew(scope, client, write) {
          // Say so when it takes long, but keep waiting: a second request beside
          // an unanswered one could be handled first, and undo the last click.
          const timer = setTimeout(() => {
            if (currentScope().key !== scope.key || state.disposed) return;
            state.notice = { tone: 'error', text: 'OpenCode has not answered yet. The change is saved once it does.' };
            draw();
          }, CREW_WRITE_MS);
          if (timer && typeof timer.unref === 'function') timer.unref();
          let result;
          try {
            result = await client.rpc(DEFINITION).crewSettings({ manager: scope.manager, ...write.change }, { location: { directory: scope.directory } });
          } catch (error) {
            result = { status: 'error', message: error && error.message ? String(error.message) : 'The request failed.' };
          }
          clearTimeout(timer);
          state.crewWrites = state.crewWrites.filter((item) => item !== write);
          if (currentScope().key !== scope.key || state.disposed) return;
          if (result && result.status === 'ok') { state.crew = result; state.notice = null; }
          else state.notice = { tone: 'error', text: capitalize(text(result && (result.message || result.reason))) };
          draw();
        }

        // The crew settings as they will be once the changes on their way are saved.
        function crewShown() {
          const crew = state.crew;
          const key = currentScope().key;
          const writes = state.crewWrites.filter((write) => write.key === key);
          if (!crew || crew.status !== 'ok' || !writes.length) return crew;
          const own = { ...crew.own };
          const defaults = { ...crew.defaults };
          const effective = { ...crew.effective };
          for (const { change } of writes) {
            for (const [name, value] of Object.entries(change.set || {})) {
              if (change.all) { defaults[name] = value; if (!(name in own)) effective[name] = value; }
              else { own[name] = value; effective[name] = value; }
            }
            for (const name of change.reset || []) { delete own[name]; effective[name] = defaults[name]; }
          }
          return { ...crew, own, defaults, effective };
        }

        function settingsSig() {
          const id = currentScope().manager;
          return JSON.stringify([id, state.setScope, settings.defaults(), id ? settings.own(id) : {}, crewShown(), matchMotion()]);
        }

        function drawSettings() {
          const scope = currentScope();
          const id = scope.manager;
          const forAll = state.setScope === 'default' || !id;
          const shown = forAll ? settings.defaults() : look();
          const own = id ? settings.own(id) : {};
          const stiller = matchMotion();   // who asks for less motion, if anyone
          const sync = `-${Date.now() % MOTION_CYCLE_MS}ms`;
          const seg = (attr, options, value, onpick) => h('div', { cls: 'ocw-seg', role: 'group' }, options.map(([v, label]) => h('button', {
            type: 'button', [attr]: v, 'aria-pressed': v === value ? 'true' : 'false', text: label, onclick: () => { if (v !== value) onpick(v); },
          })));
          const toggle = (key, label, checked, onchange) => {
            const el = h('input', { type: 'checkbox', role: 'switch', cls: 'ocw-switch', 'data-crew-setting': key, 'aria-label': label });
            el.checked = checked;
            el.addEventListener('change', () => onchange(el.checked === true));
            return el;
          };
          const head = (title, hint, control) => h('div', { cls: 'ocw-set-head' }, [
            h('div', { cls: 'ocw-set-label' }, [h('h3', { cls: 'ocw-set-title', text: title }), hint ? h('div', { cls: 'ocw-set-hint', text: hint }) : null]),
            control,
          ]);
          const row = (title, hint, control) => h('div', { cls: 'ocw-set-row' }, [
            h('div', { cls: 'ocw-set-label' }, [h('span', { text: title }), hint ? h('span', { cls: 'ocw-set-hint', text: hint }) : null]),
            control,
          ]);
          const preview = (who) => {
            const el = h('span', { cls: 'ocw-kit', 'data-who': who, 'data-mood': 'idle', 'aria-hidden': 'true' }, [h('span', { cls: 'ocw-kit-a' }), h('span', { cls: 'ocw-kit-b' })]);
            if (el.style && typeof el.style.setProperty === 'function') el.style.setProperty('--ocw-sync', sync);
            return el;
          };
          const choiceText = (name, hint) => h('span', { cls: 'ocw-choice-text' }, [h('span', { cls: 'ocw-choice-name', text: name }), h('span', { cls: 'ocw-choice-hint', text: hint })]);

          const wrap = h('div', { cls: 'ocw-set', 'data-crew-settings': forAll ? 'default' : 'session' });
          wrap.appendChild(h('div', { cls: 'ocw-set-head' }, [
            h('p', {
              cls: 'ocw-set-intro',
              text: forAll ? 'The defaults for every session. A session that changed a setting keeps its own.'
                : 'Changes here apply to this session only. The rest follows All sessions.',
            }),
            id ? seg('data-crew-scope', [['session', 'This session'], ['default', 'All sessions']], forAll ? 'default' : 'session',
              (value) => { state.setScope = value; draw(); }) : null,
          ]));

          const crew = crewShown();
          // What a session does by itself, for this session or for all. These
          // switches are never greyed out, not even in a read-only panel: it
          // must always be possible to turn off what runs by itself.
          if (crew && crew.status === 'ok' && crew.effective && typeof crew.effective.keepGoing === 'boolean') {
            const mine = crew.own || {};
            const from = forAll ? crew.defaults || {} : crew.effective;
            wrap.appendChild(h('section', { cls: 'ocw-set-card', 'data-crew-set': 'session' }, [
              ...SESSION_FIELDS.map(([key, title, hint]) => {
                const control = toggle(key, title, from[key] === true, (on) => {
                  const all = forAll ? { all: true } : {};
                  writeCrew(!forAll && on === crew.defaults[key] ? { reset: [key] } : { set: { [key]: on }, ...all });
                });
                const idle = key === 'finalCheck' && from.keepGoing !== true ? ' Not used while the switch above is off.' : '';
                return row(title, `${hint}${idle}${!forAll && key in mine ? ' Set for this session.' : ''}`, control);
              }),
            ]));
          }

          wrap.appendChild(h('section', { cls: 'ocw-set-card', 'data-crew-set': 'mascot' }, [
            head('Mascot', 'Sits by the title and shows what the crew is up to.',
              toggle('mascot', 'Show the mascot', shown.mascot, (on) => setLook('mascot', on))),
            h('div', { cls: 'ocw-choices', 'data-off': shown.mascot ? null : 'true' }, MASCOT_IDS.map((who) => h('button', {
              type: 'button', cls: 'ocw-choice', 'data-crew-mascot-pick': who, 'aria-pressed': shown.mascot && shown.mascotWho === who ? 'true' : 'false',
              onclick: () => { setLook('mascotWho', who); if (!shown.mascot) setLook('mascot', true); },
            }, [preview(who), choiceText(MASCOTS[who].name, MASCOTS[who].hint)]))),
          ]));

          wrap.appendChild(h('section', { cls: 'ocw-set-card', 'data-crew-set': 'background' }, [
            head('Background', 'Restyles the whole panel. Off keeps OpenCode\'s own look.',
              toggle('background', 'Show a background', shown.background, (on) => setLook('background', on))),
            h('div', { cls: 'ocw-choices', 'data-off': shown.background ? null : 'true' }, THEMES.map((theme) => h('button', {
              type: 'button', cls: 'ocw-choice', 'data-crew-theme-pick': theme.id, 'aria-pressed': shown.background && shown.theme === theme.id ? 'true' : 'false',
              onclick: () => { setLook('theme', theme.id); if (!shown.background) setLook('background', true); },
            }, [h('span', { cls: 'ocw-swatch', 'data-swatch': theme.id, 'aria-hidden': 'true' }), choiceText(theme.name, theme.hint)]))),
          ]));

          wrap.appendChild(h('section', { cls: 'ocw-set-card', 'data-crew-set': 'panel' }, [
            row('Animations', shown.motion === 'auto' && stiller
              ? `${stiller} is set to reduce motion, so Auto keeps everything still. Pick On to run the animations anyway.`
              : 'Auto follows OpenCode and your system. Off stops the background, the mascot and the status marks.',
              seg('data-crew-motion', [['auto', 'Auto'], ['on', 'On'], ['off', 'Off']], shown.motion, (value) => setLook('motion', value))),
            row('Status line', 'The line under the title, such as "2 working".',
              toggle('caption', 'Show the status line', shown.caption, (on) => setLook('caption', on))),
            row('Show fired workers', 'Fired workers stay in a group at the end of the crew list.',
              toggle('fired', 'Show fired workers', shown.fired, (on) => setLook('fired', on))),
          ]));

          const crewCard = h('section', { cls: 'ocw-set-card', 'data-crew-set': 'crew' });
          const ok = crew && crew.status === 'ok';
          crewCard.appendChild(head('Crew', forAll
            ? 'The defaults come from OpenCrew\'s options in opencode.json. Change them for one session under This session.'
            : ok && !crew.actions ? 'Read-only: panel actions are off.'
              : 'Saved with OpenCrew for this session\'s crew; its sub-crews follow it. Default is your opencode.json setting.', null));
          if (!crew) crewCard.appendChild(h('div', { cls: 'ocw-set-hint', text: 'Loading…' }));
          else if (!ok) crewCard.appendChild(h('div', { cls: 'ocw-set-hint', text: capitalize(text(crew.reason || crew.message || 'The crew settings could not be read.')) }));
          else {
            for (const [key, title, hint, choices] of CREW_FIELDS) {
              const defaults = crew.defaults || {};
              const mine = crew.own || {};
              if (forAll) { crewCard.appendChild(row(title, hint, h('span', { cls: 'ocw-badge', 'data-crew-default': key, text: crewValueLabel(defaults[key]) }))); continue; }
              const values = [...choices];
              if (key in mine && !values.includes(mine[key])) values.push(mine[key]);
              const pick = h('select', { 'data-crew-crew-setting': key, 'aria-label': title, disabled: crew.actions ? null : 'disabled' }, [
                h('option', { value: '', text: `Default (${crewValueLabel(defaults[key])})` }),
                ...values.map((value) => h('option', { value: String(value), text: crewValueLabel(value) })),
              ]);
              pick.value = key in mine ? String(mine[key]) : '';
              pick.addEventListener('change', () => {
                const value = String(pick.value || '');
                if (!value) { writeCrew({ reset: [key] }); return; }
                writeCrew({ set: { [key]: key === 'reuseIdleWorkers' ? value === 'true' : Number(value) } });
              });
              crewCard.appendChild(row(title, hint, pick));
            }
          }
          wrap.appendChild(crewCard);

          const ownKeys = [...new Set(Object.keys(own).map((key) => LOOK_LABELS[key]))];
          if (!forAll && ownKeys.length) {
            wrap.appendChild(h('div', { cls: 'ocw-set-foot', 'data-crew-set': 'own' }, [
              h('span', { text: `This session has its own ${ownKeys.join(', ')}.` }),
              h('button', { type: 'button', cls: 'ocw-mini', 'data-crew-action': 'settings-reset', text: 'Use the defaults', onclick: () => settings.reset(id) }),
            ]));
          }
          body.appendChild(wrap);
          body.setAttribute('data-crew-rows', 'settings');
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
          else if (overview && overview.checklist && ['active', 'checking'].includes(overview.checklist.status)) { mood = 'working'; say = `${overview.checklist.counts.closed} of ${overview.checklist.counts.total} done`; }
          else if (manager) say = manager === 1 ? '1 report with the manager' : `${manager} reports with the manager`;
          else if (overview) say = workers.length ? 'All quiet' : 'No crew yet';
          kit.setAttribute('data-mood', mood);
          kit.setAttribute('data-crew-mascot', mood);
          if (kitSay.textContent !== say) kitSay.textContent = say;
        }

        function draw() {
          if (state.disposed) return;
          matchBackground();
          applyLook();
          state.held = false;
          gearButton.setAttribute('aria-pressed', state.view === 'settings' ? 'true' : 'false');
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
          const scrolled = scroller.scrollTop;
          drawNotice();
          drawExtras();
          if (state.view === 'settings') {
            // Redrawn only when a setting changed, so a live update does not
            // close a menu someone has open.
            const sig = settingsSig();
            if (sig !== state.setSig) {
              state.setSig = sig;
              clear(body);
              notes.textContent = '';
              notes.setAttribute('data-crew-notes', 'none');
              drawSettings();
            }
            renderClock();
            if (scrolled && scroller.scrollTop !== scrolled) scroller.scrollTop = scrolled;
            return;
          }
          clear(body);
          notes.textContent = '';
          notes.setAttribute('data-crew-notes', 'none');
          body.setAttribute('data-crew-rows', 'empty');
          if (state.view === 'runs') drawRuns(); else if (state.view === 'notes') drawNotes();
          else if (state.view === 'plan') drawPlan(); else drawCrew();
          renderClock();
          if (scrolled && scroller.scrollTop !== scrolled) scroller.scrollTop = scrolled;
        }

        function switchView(name) {
          if ((!VIEWS.includes(name) && name !== 'settings') || name === state.view) return;
          if (name === 'settings') state.backView = state.view;
          state.setSig = '';
          state.view = name;
          state.form = null;
          state.exported = null;
          state.seq += 1; // drop a reply that belongs to the other view
          state.busy = false;
          scroller.scrollTop = 0; // a new view starts at its top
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
          offSettings();
          if (reduceQuery && typeof reduceQuery.removeEventListener === 'function') reduceQuery.removeEventListener('change', onReduce);
        }

        // A settings change from this panel, another panel or another window.
        const offSettings = settings.subscribe(() => {
          if (state.disposed) return;
          draw();
          if (state.view !== 'runs' && state.view !== 'notes' && state.loadedFired !== look().fired) requestLoad('manual');
        });

        // Follow OpenCode's own motion setting as soon as it changes.
        let motionWatch = null;
        const onReduce = () => { if (!state.disposed) matchMotion(); };
        if (reduceQuery && typeof reduceQuery.addEventListener === 'function') reduceQuery.addEventListener('change', onReduce);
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

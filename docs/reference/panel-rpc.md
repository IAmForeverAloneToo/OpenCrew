# Panel RPC reference

The OpenCrew panel talks to the plugin over OpenCode's plugin RPC, under the
ID `opencrew.crew-panel`. This page is for developers. For what the panel
does, see [the OpenCrew panel](../panel.md).

| Method | Kind | Used for |
| --- | --- | --- |
| `crewOverview` | read | The live crew view: workers, tasks, replies, goals, queue and budgets |
| `crewAct` | write | Every panel button |
| `crewState` | read | The original roster |
| `crewWorkPage` | read | Attention and active assignment pages |
| `crewRunPage` | read | The Runs tab |

## Live view and actions

`opencrew.crew-panel` keeps `crewState`, `crewWorkPage` and `crewRunPage`
alongside the read methods below and adds:

| Method | Input | Reply |
| --- | --- | --- |
| `crewOverview` | `{manager, retired?}` | `{status:"ok", actions, now, counts, workers, more, notes}` |
| `crewAct` | `{manager, action, requestID, ...}` | `{status:"ok"\|"error", action, message, summary?}` |
| `crewNotes` | `{manager, q?, kind?, all?, cursor?, markdown?}` | `{status:"ok", actions, board, own, notes, counts, nextCursor, markdown?}`, or `{status:"disabled"}` with notes off |
| `crewSettings` | `{manager, set?, reset?}` | `{status:"ok", actions, own, defaults, effective}` |

A worker is `{sessionID, name, role, state, retired, hiredAt, busySince,
idleSince, model, task, reply}`. `task` is `null` or `{assignmentID, attemptID,
revision, status, workState, admission, phase, needs, summary, createdAt,
updatedAt, admittedAt, nudgedAt, stalledAt, canRetry, canHandOff, canClose,
canReview, review}`. `review` is `null` except for a submitted task:
`{sentAt, remindedAt, overdue}`, when the report reached the manager and when
it was reminded to review it. A submitted task has `needs: null` (the manager
reviews it) until `overdue`: the manager ended its turn after the reminder
without a review, or the report or reminder could not be delivered. `reply` is `null` or `{kind: "report"|"message", state, excerpt,
at}`. Text fields are one line: `summary` at most 140 characters, `role` 120,
`excerpt` 240.

With model tiers on (the default), the `crewOverview` reply also has
`routing: {enabled, tiers, workers}`: `tiers` maps `light`, `standard` and
`strong` to the model set in the `routing` option (or `null`), and `workers`
maps a worker's session ID to `{tier, asked, stepped}` for routed workers.

`crewAct` actions and their fields: `hire` (`name`, `text`, optional `role`,
and `model` or `tier`), `assign` (`worker`, `text`, optional `tier`), `retry` (`worker`, `attemptID`,
`text`), `handoff` (`worker` = the new worker, `attemptID`, `reason`, optional
`text`: without it the attempt's own task text is used, read only from that
manager's attempts),
`review` (`assignmentID`, `attemptID`, `decision` accepted or
changes_requested, `text` required for changes), `close` (`assignmentID`,
`attemptID`, optional `text`), `stop` and `fire` (`worker`). `worker` is
always the exact session ID. `assign` also takes an optional `goalID`. The
organization actions `goal_create`, `goal_update`, `queue_add`,
`queue_cancel`, `queue_pause`, `queue_resume`, `budget_set` and
`budget_remove` run the matching `opencrew_goal`, `opencrew_queue` and
`opencrew_budget` actions. `requestID` is 8 to 80 letters, digits, `-` or
`_`, and becomes the tool call ID. `note_post` (`text`, optional `evidence`,
`source`, `confidence`, `noteKind`) and `note_retract` (`noteID`, optional
`reason`) run `opencrew_notes` post and retract. `checklist_pause`,
`checklist_resume` and `checklist_drop` act on the session's checklist.

`crewSettings` reads, and with `set` or `reset` changes, one manager
session's crew settings: `stallAfterMs`, `reviewAfterMs` and `keepWarmMs`
(`0` is off, otherwise 60 seconds to one day; `reviewAfterMs` from 10
seconds), `reuseIdleWorkers`, `keepGoing` and `finalCheck` (`true` or
`false`). With `all: true`, `keepGoing` and `finalCheck` are set for every
session that has no value of its own. `set` stores values,
`reset` lists keys to go back to the default. `own` is what the session set,
`defaults` the plugin options (or the value for all sessions) and `effective` what applies, including a value
inherited from the lead of a sub-crew. A change needs panel actions on,
except for `keepGoing` and `finalCheck`, and emits `changed`. Stored in the `crew_settings` table; the panel's look
settings are not sent to the server.

`crewOverview` carries `checklist` when the session has one: `{id, title,
status, reason, rounds, createdAt, updatedAt, counts, items, log}`. `status` is
`active`, `waiting` (for the user), `checking`, `paused`, `done` or `off`
(turned off in the settings). An item is `{n, text, status, result, needed,
check, checkNote, addedBy}` with status `open`, `done`, `cannot` or `user`.

`crewNotes` returns up to 50 notes of the crew's board, newest first: `board`
is the top manager's session ID (`null` when the session has no crew) and
`own` says whether that is this session. A note is `{id, kind, text, evidence,
source, tags, confidence, author, authorSession, via, assignmentID, status,
statusReason, replaces, replacedBy, corroborations, createdAt, updatedAt}`.
`counts` is `{active, finding, lead, ruled_out, question, closed}`. Pass
`nextCursor` back as `cursor` for older notes. `markdown: true` adds the whole
board as Markdown. `crewOverview` also carries `noteBoard: {active, latestAt}`
when the session has a crew and notes are on.

The `changed` event's data is `{reason, at}`.

The manager ID is checked the same way as the read methods: it must be a
session at this plugin instance's location and project, otherwise the reply is
`{status:"unavailable"}`. Plugin RPC carries no caller identity, so anyone who
can call the local OpenCode server can call `crewAct` for a manager at this
location, just as they could call the server's own session APIs. Set
`panelActions: false` if that is not acceptable on a shared machine.

## Work and run pages

Two read methods page through assignments and runs. `crewState` keeps its
original output shape for the roster.

| Method | Input | Success |
| --- | --- | --- |
| `crewWorkPage` | `{manager,view?,limit?,cursor?}`. `view` is `attention` (default) or `active`. Limit 1–50, default 25. | `{status:"ok", view, rows, nextCursor, notes}` |
| `crewRunPage` | `{manager,limit?,cursor?}`. Limit 1–10, default 10. | `{status:"ok", runs, nextCursor, notes}` |

Strictly recheck input on the server. Both methods use the same unavailable
reply as `crewState` for an unknown/cross-location manager. Use the existing
structured error shape for invalid input and generic unavailable errors.

An assignment row is `{assignmentID,attemptID,workerID,workerName,workerState,
assignmentState,workState,admissionState,updatedAt,reason}`. No last_error,
titles, roles, bodies, review text, evidence or provider fields. Unknown
work/admission is `null`, native `workerState` can be `unknown`. An
attention `reason` is `worker_retired`, `failed_delivery`, `blocked`,
`changes_requested`, `awaiting_review`, or `unconfirmed_delivery`; otherwise
`null`. `worker_retired` marks unfinished work of a fired worker; submitted
work of a fired worker stays `awaiting_review`. Unconfirmed
means missing/unverified admission record, not an ordinary known pending
queue entry. Filter/sort server-side with bounded searches; rows without a
verified worker in the manager's project are omitted with bounded generic
notes and an honest continuation if applicable. Known retired workers with
unfinished work remain visible if their project matches.

A run row is `{runID,status,createdAt,updatedAt,steps}`. A step is
`{phase,slot,worker,output,generation,state,assignmentID,attemptID,workState,
admissionState,updatedAt}`. Display only current slots. If a step's worker
is outside scope or cannot be verified, expose the manager's run ID with
`status:"attention"` and empty steps, not its worker IDs or output labels.
The native worker tab button is navigation only.

## Rules for the read views

The **Attention**, **Active assignments** and **Runs** views show exact
assignment, attempt, worker and run identifiers. They only reads metadata or navigates to an exact worker tab. It cannot
start, advance, replace, close, review, or approve anything. The RPC has no
caller identity; manager ID is a display selector, not authority. Reuse the
tab-location guard and do not depend on role names or working directories as
authorization.

Open and refresh through the tab's own server client and explicitly scoped
RPC options. Reset cursors when changing tabs, server, location, or view.
Ignore older responses from a prior scope or filter. Render all returned text
as inert text. Never return role or title text, the work brief, assignment or
report bodies, review comments, raw errors, or model provider settings.

### Assignment metadata

Use the exact current assignment attempt, its matching outbox entry, and the
manager's own verified same-project worker. Active includes open, picked up,
blocked, submitted, and changes requested. The Attention view highlights
blocked, changes requested, failed or unconfirmed delivery, and submitted awaiting review.
Admitted is only admission. Show missing worker/session/attempt/outbox state
as unknown when visibility can still be established, not as idle, running or
completed. The regular roster display remains available independently.

Use bounded server-side filtering and keyset paging with an immutable sort
key. A cursor is bound to the display manager and filter. Clearing a filter
or Refresh starts a new page traversal. An empty page with a continuation
is not a negative result. Results from separate requests are not one frozen
snapshot; a state change between calls can change membership of the view.

### Runs

Use the controller's read-only `readRuns`/`readRun` projections. The panel
requests at most ten run rows per page; underlying ready proof verification
must not be skipped to produce a faster apparent success result. Show author
and review slots, their exact current attempts, and the run's attention or
ready state. Display work/admission as last observed by the run, not live
worker execution. Ready for decision is not accepted work or human approval.
A historical or unresolved attempt must never be displayed as completed.

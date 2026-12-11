# OpenCrew panel

The OpenCrew panel is a side panel in OpenCode Desktop. Open it from the
side panel's New tab list (**OpenCrew**, with a checklist icon next to Review,
Browser and Terminal) or the command palette (**OpenCrew: open panel**). It shows the crew of the session you are looking at and lets you act
on it.

## What it shows

One card per worker the session manages in this project:

- **Status**: Working (a model turn is running) or Idle, and for how long.
- **Current task**: a one-line summary of the latest tracked assignment and
  where it stands: waiting to be delivered, delivered but not started, in
  progress, ready for your review, blocked, changes requested, stalled, could
  not be delivered, done or closed.
- **Stalls**: when the stall watch reminded a worker, or told the manager the
  work stalled, the card says so and when.
- **Latest reply**: the worker's most recent report or message to the manager,
  shortened to one paragraph. Read the whole report in the manager chat.
- **Model**: the model and effort the worker's background turns use.
- **Budget**: what the worker has spent this month (or in total), and its limit
  with a bar that turns amber at 80% and red at the limit.

Workers that need you (a report to review, a blocker, a stall, a failed
delivery or requested changes) are listed first under **Needs you**. Fired
workers are hidden unless you tick **Show fired workers**.

Below the crew, **Goals** shows each active goal and its sub-goals with
their progress, **Queue** shows tasks waiting for a free worker, failed tasks
and schedules, and **Budgets** shows the crew budget, the per-worker default
and each worker's own budget. A crew budget also shows as a chip next to the
worker counts. See [goals, queue, schedules and
budgets](opencrew-organization.md).

The **Runs** tab lists review runs recorded by the run controller.

## What you can do

| Button | What it does | Same as |
| --- | --- | --- |
| + Hire | Hires a worker with a name, an optional role and model, and its first instructions. | `opencrew_hire` |
| Assign | Gives the worker a tracked task. | `opencrew_assign` |
| Accept / Ask for changes | Reviews a submitted report. Asking for changes needs a note. | `opencrew_assignment` review |
| Retry | Sends the same worker a new attempt of a blocked, stalled or changes-requested task. | `opencrew_assign` with `retry_of` |
| Reassign | Hands a blocked, stalled or changes-requested task to another worker, with a reason. Leave the task empty to pass on the whole task as it was given, or write a new version. | `opencrew_assign` with `handoff_of` |
| Close task | Closes the task without finishing it. | `opencrew_assignment` close |
| Stop | Interrupts the worker's current model turn. Work already done and programs it started are not undone. | `opencrew_stop_worker` |
| Fire | Retires the worker. Its session and transcript are kept. | `opencrew_fire` |
| Open | Opens the worker's own session tab. | |
| + Goal / Sub-goal | Creates a goal (title, optional brief, optional parent goal). | `opencrew_goal` create |
| Done / Drop | Marks a goal done, or drops it after a confirmation. Either one cancels tasks still queued for it; assigned work keeps going. | `opencrew_goal` update |
| Counts toward (Assign) | Links the new task to a goal, so it counts toward its progress. | `opencrew_assign` with `goal` |
| + Task | Queues a task for any free worker or one worker, optionally toward a goal, with a priority, once or on a repeat (every 30 minutes up to every week). | `opencrew_queue` add |
| Cancel | Cancels a waiting or failed queued task. | `opencrew_queue` cancel |
| Pause queue / Resume queue | Stops or restarts handing out queued tasks. Running work continues. | `opencrew_queue` pause / resume |
| Pause / Resume / Remove (schedule) | Pauses, resumes or removes one schedule. Tasks it already queued stay queued. | `opencrew_queue` pause / resume / cancel with the schedule ID |
| + Budget / Set budget | Sets a dollar limit per month or in total for each worker, the whole crew, or one worker (also from a worker's **More** menu). | `opencrew_budget` set |
| Remove (budget) | Removes that budget. | `opencrew_budget` remove |

Each button runs the same tool the manager session would call, as that
manager, with all of the tool's checks: a manager can act only on its own
workers in its own project. A panel action does not wake the manager or cost
a model turn. Instead, OpenCrew adds a short note to the manager's session
instructions ("The person acted on your crew from the OpenCrew panel...") so
that its next turn knows what changed and does not redo it. A repeated click
or a retried request reuses the same request ID, so it cannot create a second
assignment, queued task, goal or schedule. Goal, queue and budget buttons only
appear when that feature is on (plugin option `organization`).

To make the panel read-only, set the plugin option `panelActions` to `false`
on the OpenCrew entry (see [Plugin options](install.md#plugin-options)):

```jsonc
{
  "plugins": [{ "package": "file:///home/you/.config/opencode/plugins/opencrew", "options": { "panelActions": false } }],
}
```

## How it stays live

The panel does not poll a model and costs no tokens. It reads one snapshot
(`crewOverview`) and refetches only when the plugin's `changed` event says
something happened:

- the mailbox changed, from this window or any other OpenCode window on the
  same mailbox (checked once per delivery poll, `pollIntervalMs`, with SQLite's
  `data_version`; no table is read),
- a crew session started or finished a turn, or was archived (host session
  events),
- an action was taken from a panel.

Events are coalesced to at most one every 250 ms, and the panel waits 150 ms
before refetching, so a burst of changes costs one read. The event carries only
a reason and a time. A 30-second safety refresh covers a dropped event
connection. The dot next to **Live** turns amber when the host offers no event
stream (the panel then refreshes every 30 seconds) and red when OpenCode cannot
be reached.

Switching to another session tab reloads the panel for that session at once.
A reply that arrives late for the previous session is dropped. While you type
in a form, updates are held so the text box keeps its focus; they show as soon
as the form closes.

## RPC contract

`opencrew.crew-panel` keeps `crewState`, `crewWorkPage` and `crewRunPage`
unchanged (see [run panel](opencrew-run-panel.md)) and adds:

| Method | Input | Reply |
| --- | --- | --- |
| `crewOverview` | `{manager, retired?}` | `{status:"ok", actions, now, counts, workers, more, notes}` |
| `crewAct` | `{manager, action, requestID, ...}` | `{status:"ok"|"error", action, message, summary?}` |

A worker is `{sessionID, name, role, state, retired, hiredAt, busySince,
idleSince, model, task, reply}`. `task` is `null` or `{assignmentID, attemptID,
revision, status, workState, admission, phase, needs, summary, createdAt,
updatedAt, admittedAt, nudgedAt, stalledAt, canRetry, canHandOff, canClose,
canReview}`. `reply` is `null` or `{kind: "report"|"message", state, excerpt,
at}`. Text fields are one line: `summary` at most 140 characters, `role` 120,
`excerpt` 240.

`crewAct` actions and their fields: `hire` (`name`, `text`, optional `role`,
`model`), `assign` (`worker`, `text`), `retry` (`worker`, `attemptID`,
`text`), `handoff` (`worker` = the new worker, `attemptID`, `reason`, optional
`text`: without it the attempt's own task text is used, read only from that
manager's attempts),
`review` (`assignmentID`, `attemptID`, `decision` accepted or
changes_requested, `text` required for changes), `close` (`assignmentID`,
`attemptID`, optional `text`), `stop` and `fire` (`worker`). `worker` is
always the exact session ID. `requestID` is 8 to 80 letters, digits, `-` or
`_`, and becomes the tool call ID.

The `changed` event's data is `{reason, at}`.

The manager ID is checked the same way as the read methods: it must be a
session at this plugin instance's location and project, otherwise the reply is
`{status:"unavailable"}`. Plugin RPC carries no caller identity, so anyone who
can call the local OpenCode server can call `crewAct` for a manager at this
location, just as they could call the server's own session APIs. Set
`panelActions: false` if that is not acceptable on a shared machine.

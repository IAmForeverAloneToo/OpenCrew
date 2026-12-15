# OpenCrew panel

The OpenCrew panel is a side panel in OpenCode Desktop. Open it from the
side panel's New tab list (**OpenCrew**, with a checklist icon next to Review,
Browser and Terminal) or the command palette (**OpenCrew: open panel**). It
shows the crew of the session you are looking at and lets you act on it.

![The OpenCrew panel with a report ready for review](images/review.png)

## What it shows

One card per worker the session manages in this project:

- **Status**: Working (a model turn is running) or Idle, and for how long.
- **Current task**: a one-line summary of the latest tracked assignment and
  where it stands: waiting to be delivered, delivered but not started, in
  progress, waiting for manager review, blocked, changes requested, stalled,
  could not be delivered, done or closed.
- **Reviews**: a submitted report goes to the manager session, which reviews
  it. The card says when it was sent and, if the manager ended its turn
  without a review, when it was reminded. Once the manager accepts or reviews
  it the task shows as done. Only when the manager ignored its one reminder
  does the card say **Manager hasn't reviewed** and move under **Needs you**.
- **Stalls**: when the stall watch reminded a worker, or told the manager the
  work stalled, the card says so and when.
- **Latest reply**: the worker's most recent report or message to the manager,
  shortened to one paragraph. Read the whole report in the manager chat.
- **Model**: the model and effort the worker's background turns use, and its
  [model tier](workers.md#model-tiers) if it has one. A worker moved down a
  tier to save budget says so.
- **Budget**: what the worker has spent this month (or in total), and its limit
  with a bar that turns amber at 80% and red at the limit. A lead's spend
  includes its crew's.
- **Sub-crew**: for a worker that [leads its own crew](workers.md#sub-crews),
  its workers as an indented tree with their status and current task, and
  their workers under them. What they need (a review, a blocker) is the
  lead's to handle, so it is labelled that way and not counted as needing
  you. Each has an **Open** button; the manager actions stay on the lead.

Workers that need you (a report the manager did not review after its
reminder, a blocker, a stall, a failed delivery or requested changes) are
listed first under **Needs you**.

The panel scrolls on its own, so a long crew, its goals and budgets can be
scrolled inside the side panel. Fired
workers are hidden unless you tick **Show fired workers**.

Below the crew, **Goals** shows each active goal and its sub-goals with
their progress, **Queue** shows tasks waiting for a free worker, failed tasks
and schedules, and **Budgets** shows the crew budget, the per-worker default
and each worker's own budget. A crew budget also shows as a chip next to the
worker counts. See [goals, queue, schedules and
budgets](organization.md).

The **Notes** tab shows the crew's shared notes board: search it, add or
retract a note, and export it as Markdown. See [crew notes](notes.md#in-the-panel).

The **Runs** tab lists review runs recorded by the run controller.

## What you can do

| Button | What it does | Same as |
| --- | --- | --- |
| + Hire | Hires a worker with a name, an optional role, a model tier or a model, and its first instructions. | `opencrew_hire` |
| Assign | Gives the worker a tracked task, optionally on another model tier. | `opencrew_assign` |
| Accept / Ask for changes | Reviews a submitted report in the manager's place. The manager normally does this; the buttons lead only once it ignored its reminder. Asking for changes needs a note. | `opencrew_assignment` review |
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
| + Note (Notes tab) | Adds your note to the crew's board. The manager sees it as from you. | `opencrew_notes` post |
| Retract (Notes tab) | Withdraws a note, with an optional reason. | `opencrew_notes` retract |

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

Developers: the panel's RPC methods are described in the
[panel RPC reference](reference/panel-rpc.md).

# OpenCrew panel

The OpenCrew panel is a side panel in OpenCode Desktop. Open it from the
side panel's New tab list (**OpenCrew**, with a checklist icon next to Review,
Browser and Terminal) or the command palette (**OpenCrew: open panel**). It
shows the crew of the session you are looking at and lets you act on it.

![The OpenCrew panel with a report ready for review](images/review.png)

## What it shows

The top bar stays in place while the list scrolls. It has the tabs
(**Crew**, **Plan**, **Notes** and **Runs**), and on the Crew tab:

- **Count chips**: how many workers need you, are working, wait for the
  manager and are idle. Click a chip to show only that group; click it again,
  or **All**, to show everyone. A crew budget also shows here as a chip.
- **Search**: narrows the crew to workers whose name, role or task matches.
- **+ Hire**: opens the hire form.

While the session works on a job with several parts, its
[checklist](keep-going.md) comes first: how far it is, what is still open,
what the final check sent back, and why it stopped if it did.

The Crew tab groups workers by what is happening:

| Group | Who is in it |
| --- | --- |
| **Needs you** | A report the manager did not review after its reminder, a blocker, a stall, a failed delivery or requested changes. |
| **Working** | A model turn is running, or a task is on its way or not started yet. |
| **With the manager** | A report the manager session has and is reviewing. |
| **Idle and done** | Everyone else. It starts folded. |

Click a group's title to fold or unfold it. Each worker is one line: a
status mark, its name, where its task stands, the task, and how long ago it
changed. The rows you open or shut and the groups you fold stay that way when
you switch session tabs and when you restart OpenCode.

The status mark moves only when something is happening, so you can tell at a
glance:

| Mark | Means |
| --- | --- |
| Green dots turning, like OpenCode's busy mark | A model turn is running. |
| Soft pulse (gray, or green between turns) | The task is on its way, not started yet, or in progress between turns. |
| Soft blue pulse | The report is with the manager. |
| Amber (red for a failed delivery) dot sending out a ring | The worker needs you. It stops once you open, shut or use the row, and starts again for a new problem. |
| Still dot | Idle, done or fired. |

The marks stand still when your system asks for reduced motion, or when
OpenCode's own motion setting says so. Click the
line to open it. Rows that need you start open, and so does every row in a
crew of three or fewer. An open row shows:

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
  tier to save budget says so. A worker on the project's default model shows
  no model line.
- **IDs**: the task's assignment ID, for the manager chat or the logs.
- **Buttons**: the next step leads (for example **Accept**, **Retry** or
  **Assign**), then **Open chat**. The rest are under **•••**.
- **Budget**: what the worker has spent this month (or in total), and its limit
  with a bar that turns amber at 80% and red at the limit. A lead's spend
  includes its crew's.
- **Sub-crew**: for a worker that [leads its own crew](workers.md#sub-crews),
  its workers as an indented tree with their status and current task, and
  their workers under them. What they need (a review, a blocker) is the
  lead's to handle, so it is labelled that way and not counted as needing
  you. Each has an **Open** button; the manager actions stay on the lead.

The panel scrolls on its own, so a long crew can be scrolled inside the side
panel. In a narrow panel each row's task moves to a second line. Fired
workers are hidden unless you tick **Show fired workers**.

The **Plan** tab shows **Goals** (each active goal and its sub-goals with
their progress), **Queue** (tasks waiting for a free worker, failed tasks and
schedules) and **Budgets** (the crew budget, the per-worker default and each
worker's own budget). It only appears when goals, the queue or budgets are
on. See [goals, queue, schedules and budgets](organization.md).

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
| Open chat | Opens the worker's own session tab. Its chat box shows the worker's model and effort (see below). | |
| Stop / Continue (checklist) | Stops the session from going back to its open items, or lets it go on. A turn that is running still ends by itself. | |
| Remove (checklist) | Takes a stopped or finished checklist off the panel. | |
| + Goal / Sub-goal (Plan tab) | Creates a goal (title, optional brief, optional parent goal). | `opencrew_goal` create |
| Done / Drop | Marks a goal done, or drops it after a confirmation. Either one cancels tasks still queued for it; assigned work keeps going. | `opencrew_goal` update |
| Counts toward (Assign) | Links the new task to a goal, so it counts toward its progress. | `opencrew_assign` with `goal` |
| + Task (Plan tab) | Queues a task for any free worker or one worker, optionally toward a goal, with a priority, once or on a repeat (every 30 minutes up to every week). | `opencrew_queue` add |
| Cancel | Cancels a waiting or failed queued task. | `opencrew_queue` cancel |
| Pause queue / Resume queue | Stops or restarts handing out queued tasks. Running work continues. | `opencrew_queue` pause / resume |
| Pause / Resume / Remove (schedule) | Pauses, resumes or removes one schedule. Tasks it already queued stay queued. | `opencrew_queue` pause / resume / cancel with the schedule ID |
| + Budget / Set budget | Sets a dollar limit per month or in total for each worker, the whole crew, or one worker (also from a worker's **•••** menu). | `opencrew_budget` set |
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

The switches for [keep going](keep-going.md) in Settings still work then.

## Settings

The gear next to the refresh button opens **Settings**. Click it again, or a
tab, to go back. Settings change how the panel looks, whether the session
keeps going until its job is done, and how its crew is watched.

At the top, **This session** or **All sessions** says what you are changing.
A change under This session applies to the session you are looking at; under
All sessions it changes the default for every session that has not set its
own. A session with settings of its own says so at the bottom, with
**Use the defaults** to drop them.

| Setting | Default | What it does |
| --- | --- | --- |
| **Keep going until the job is done** | On | For a job with several parts, the session keeps a checklist and goes back to the open items by itself. See [keep going](keep-going.md). |
| **Check the result before it finishes** | On | A separate session compares the results with what you asked before the job counts as done. |
| **Mascot** | On, Kit | The pixel mascot by the title shows what the crew is up to: it rests while all is quiet, works while the crew works, raises an alert when a worker needs you and celebrates an accepted report. Pick **Kit** (a cat on a laptop) or **Nox** (a night-watch owl), or turn it off. |
| **Background** | Off | Restyles the whole panel. Picking one turns it on. See the list below. |
| **Animations** | Auto | **Auto** follows OpenCode's own motion setting and your system's reduced-motion setting. **Off** stops the background, the mascot and the status marks; **On** runs them anyway. When Auto is keeping everything still, the row says whose setting asks for it. |
| **Status line** | On | The line under the title, such as "2 working" or "1 needs you". |
| **Show fired workers** | Off | The same as the switch at the end of the crew list. |

The first two are saved in the OpenCrew mailbox. The look settings are kept on this computer (in the window's local storage),
not in the mailbox, so they survive a restart but do not follow you to
another computer.

The backgrounds:

| Background | Look |
| --- | --- |
| Glyph rain | Green glyphs falling behind the crew, in a monospace font. |
| CRT phosphor | A green screen with a glow, scanlines and a slow rolling bar. |
| Amber terminal | An old amber monitor in a double frame, with F-key tabs. |
| Hex stream | Calm and close to the plain panel: a faint hex dump drifting up. |
| Incident console | A made-up security log scrolling behind the crew, with a red sweep line and a case tag by the title. |
| Case file | Calm: graph paper, a case header, exhibit numbers and status stamps. |
| Blueprint | A drawing sheet with a title block and numbered parts. Dashed lines wait. |
| Synthwave | A neon sun over a moving grid floor. |
| Pixel quest | Game menu windows, and a dialog box for the worker who needs you. |
| Field notebook | Light: ruled paper, handwriting and paper tabs. |

Everything a background draws is decoration: the log lines, addresses and
case numbers in it are made up and never read from your crew. Status stays
readable in every background by words and brightness, not by colour alone.
The fonts some backgrounds use are embedded, so nothing is downloaded; see
[font licenses](fonts-license.md).

The **Crew** section changes four [plugin options](install.md#plugin-options) for
this session's crew: **Stall reminder** (`stallAfterMs`), **Review
reminder** (`reviewAfterMs`), **Keep warm** (`keepWarmMs`) and **Reuse idle
workers** (`reuseIdleWorkers`). **Default** uses the value from
`opencode.json`, shown in brackets. They are saved in the OpenCrew mailbox, so
every OpenCode window on it uses them. A worker who leads its own
[sub-crew](workers.md) passes its session's settings down: the nearest
session up the chain that set a value wins. With `panelActions: false` they
are read-only. Under All sessions the section shows the defaults; change those
in `opencode.json`.

## A worker's chat box

A plain worker runs as OpenCode's Build agent, so its tab's chat box shows
Build and the worker's model and effort, as for any session.

A worker hired as a [role agent](agents.md) (or another subagent) is
different: OpenCode Desktop's chat box can only show agents from its
Build/Plan picker, so in that worker's tab it used to show Build with
OpenCode's default model and effort, and a message you typed there moved the
worker onto both. OpenCrew now puts the worker's model and effort in the chat
box when you open its tab (its own, or its agent's model line), so a message
you type runs on the worker's model. If you pick another model there, that one
stays, and the worker switches to it when you send. When the worker's model
changes (for example `opencrew_set_model` or a budget step-down), the chat box
follows.

The agent chip still says **Build** for such a worker, because the chat box
can't show an agent that isn't in the picker. When you send, Desktop switches
the worker to Build, and OpenCrew switches it back to its own agent before your
message runs, so the reply comes from the worker's role. Pick Plan or another
agent the chip lists and the worker moves to that one, as you chose.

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
connection. The dot next to **Live** sends out a slow ring while updates arrive.
It turns amber when the host offers no event stream (the panel then refreshes
every 30 seconds) and red when OpenCode cannot be reached.

Switching to another session tab reloads the panel for that session at once.
A reply that arrives late for the previous session is dropped. While you type
in a form, updates are held so the text box keeps its focus; they show as soon
as the form closes.

Developers: the panel's RPC methods are described in the
[panel RPC reference](reference/panel-rpc.md).

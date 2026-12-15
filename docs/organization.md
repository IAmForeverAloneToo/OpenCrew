# Goals, queue, schedules and budgets

These ship in the normal install and are on by default. In the
[panel](panel.md) they appear on the **Plan** tab as **Goals**, **Queue** and
**Budgets**. Each manager has its own goals, queue and budgets; a worker
that manages its own crew has its own too.

![Goals, queue and budgets in the OpenCrew panel](images/organization.png)

## Goals

`opencrew_goal` gives tracked work a purpose.

| Action | Fields | Effect |
| --- | --- | --- |
| `create` | `title`, optional `brief`, `parent_goal` | New active goal, or a sub-goal of one of yours. |
| `list` | optional `all` | Your goals as a tree with progress. `all` includes done and dropped goals. |
| `read` | `goal_id` | The brief, progress, sub-goals, linked assignments and queued tasks. |
| `update` | `goal_id`, any of `status`, `title`, `brief`, `parent_goal` | `status` is `active`, `done` or `dropped`. Leaving `active` cancels the goal's queued tasks. `parent_goal: ""` makes it top level. |
| `link` / `unlink` | `goal_id`, `assignment_id` | Count one of your existing assignments toward the goal, or stop counting it. |

`opencrew_assign` and `opencrew_queue` take an optional `goal`, which links
the new assignment. Progress is counted from the linked assignments:
accepted or reviewed is done, submitted is waiting for review, blocked is
blocked, closed is not counted, everything else is in progress. Queued tasks
are counted too. A goal's progress includes the work of its sub-goals at any
depth, so a parent shows the whole picture; a dropped sub-goal's work no
longer counts.

Workers can read the goals of the managers above them, so a task can point a
worker at its goal for context. Only the owner can change a goal.

## Queue and schedules

`opencrew_queue` is a backlog that OpenCrew works through for you.

| Action | Fields | Effect |
| --- | --- | --- |
| `add` | `text`, optional `worker`, `goal`, `priority`, `every`, `idempotency_key` | Queue a task. Without `worker`, any of your active workers can take it. `priority` is -100 to 100, higher first. With `every` ("30m", "2h", "1d"; 5 minutes to 31 days) it creates a schedule instead. |
| `list` | optional `all` | Waiting, in-flight and failed tasks plus schedules. `all` adds dispatched tasks. |
| `cancel` | `id` | Cancel a waiting task (`job_...`) or remove a schedule (`sch_...`). |
| `pause` / `resume` | optional `id` | Pause or resume the whole queue, or one schedule. |

A worker is free when it has no assignment that is open, picked up, blocked or
has changes requested. A submitted assignment does not hold the worker. When a
worker is free, OpenCrew hands it the highest-priority waiting task as an
ordinary tracked assignment, through the same checks as `opencrew_assign`.
Among free workers, the one that has waited longest for work goes first.
Dispatch happens in the plugin's existing poller: it wakes only the worker
that gets the task, never the manager. The worker's report wakes the manager
as usual.

Each task is dispatched with one fixed idempotency key, so a crash, a restart
or a second OpenCode window on the same mailbox never creates a second
assignment for it. If a worker can't take a task meant for any worker (for
example it moved to another project), the task goes back to the queue for
another worker. A task for a named worker that is retired, or that fails to
dispatch five times, is marked failed and the manager gets one notice.

A schedule queues its task every interval. While the previous run is still
waiting or being worked on, the next run is skipped and counted, so a slow
worker never piles up copies.

## Budgets

`opencrew_budget` caps what workers spend, in US dollars, from the cost
OpenCode reports for each worker session.

| Action | Fields | Effect |
| --- | --- | --- |
| `status` | none | Spend and limits for each worker and the crew. |
| `set` | `limit_usd`, optional `scope`, `worker`, `period` | `scope` is `each` (default: every worker without its own budget), `worker` (one worker, needs `worker`) or `crew` (all your workers together). `period` is `monthly` (default, calendar month in UTC) or `total`. Setting a budget again changes it. |
| `remove` | `scope`, `worker` | Remove that budget. |

Spend is checked about once a minute (plugin option `budgetCheckMs`) and
before each dispatch or assignment to a worker with a budget. When a budget
reaches 80%, the manager gets one warning; at 100% it gets one notice. Each is
sent once per budget, worker and period, and again only after the limit is
changed. From 100%, the worker (or the whole crew) gets no new tracked work:
`opencrew_assign` refuses, queued tasks wait, and a crew at its limit cannot
hire. Raising the limit, removing the budget or the start of a new month
releases waiting tasks. Work already running continues unless the plugin
option `budgetInterrupt: true` is set, which also interrupts the worker's
running turn when it reaches its limit.

Workers hired on a [model tier](workers.md#model-tiers) step down one tier
when their budget reaches 80%, so they keep working for less; the warning says
which model they moved to.

Spend rolls up a [sub-crew](workers.md#sub-crews): a lead's own budget counts
what its crew spends too, a crew budget counts every worker below you at any
depth, and fired workers' spend still counts. While a budget above a lead is
used up, the lead can neither hire nor assign, and its queued tasks wait. The
notices go to the manager who set the budget. A lead can set budgets for its
own crew; those notices go to the lead.

Apart from sub-crews, cost comes only from the worker's own session. Subagent sessions a worker
starts are not counted, and nothing is charged for a session whose cost
OpenCode does not report. Monthly spend is counted from the first time the
worker is seen in that month, so spend from before OpenCrew first saw a
worker counts as earlier.

## Options

In the [plugin options](install.md#plugin-options) of `opencode.json`:

| Option | Default | Effect |
| --- | --- | --- |
| `organization` | `true` | `false` turns off goals, the queue and budgets. An object such as `{ "budgets": false }` turns off one part. |
| `budgetCheckMs` | `60000` | How often worker spend is read. |
| `budgetInterrupt` | `false` | Interrupt a worker's running turn when it reaches its limit. |

The tables live in the same mailbox (`org_*`). Turning a part off hides its
tools and stops its background work; its data is kept.

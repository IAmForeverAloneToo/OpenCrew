# Goals, queue, schedules and budgets

Each manager has its own goals, queue and budgets. All three can be turned off
in the plugin options; if a tool is missing, they are off.

## Goals: `opencrew_goal`

- `action: "create"` with `title`, optional `brief` and `parent_goal` (for a
  sub-goal). Keep the returned goal ID.
- Pass `goal` to `opencrew_assign` or `opencrew_queue` to count that work
  toward the goal. `link` / `unlink` with `goal_id` and `assignment_id`
  attaches existing work.
- `list` shows your goals with progress; `read` with `goal_id` shows the
  details. Accepted or reviewed work counts as done, submitted work waits for
  your review, closed work is not counted. A goal's progress includes the
  work of its sub-goals.
- `update` with `goal_id` and `status: "done"` or `"dropped"` when finished.
  Leaving `active` cancels the goal's queued tasks.

## Queue and schedules: `opencrew_queue`

- `action: "add"` with `text` (the full task, as for `opencrew_assign`),
  optional `worker` (omit for any free worker), `goal` and `priority`
  (-100 to 100, higher first).
- OpenCrew gives each task to a free worker as an ordinary tracked
  assignment without waking you. A worker is free when it has no open,
  picked-up, blocked or changes-requested assignment; submitted work does not
  hold it. Each report wakes you as usual: review it with `opencrew_assignment`.
- To run tasks one after another on one worker, queue them all for that
  worker in one turn, then end your turn. Don't assign the first by hand and
  queue the rest.
- `every` (for example `"30m"`, `"2h"`, `"1d"`) makes a schedule that queues
  the task every interval; a run is skipped while the previous one is open.
- `list` shows waiting, in-flight and failed tasks and schedules. `cancel`
  takes a waiting or failed `job_...` or a `sch_...` `id`. `pause` / `resume` act on the whole
  queue, or on one schedule with its `id`.
- `QUEUE TASK FAILED` means the task could not be assigned (its worker was
  retired or dispatch kept failing). Re-add it for another worker if it is
  still needed.

## Budgets: `opencrew_budget`

- `action: "set"` with `limit_usd`, `scope` (`each`: every worker without
  its own budget, the default; `worker` with `worker`; or `crew`: all your
  workers together) and `period` (`monthly`, the default, or `total`).
  Setting it again changes the limit. `remove` with the same `scope`.
- `status` shows spend and limits. Spend is the cost OpenCode reports for
  each worker session.
- At 80% you get one `BUDGET WARNING`; it needs no action. Workers on a
  tier step down one tier then, and the warning says so. At 100% you get
  one `BUDGET REACHED`: that worker (or the whole crew) gets no new tracked
  work, so assign, queued tasks and, for the crew, hire are refused. Running
  work continues. Tell the user; only raise the limit if the user asks.

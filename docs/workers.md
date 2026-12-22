# Workers

A worker is an ordinary top-level OpenCode session that a manager session
hired with `opencrew_hire`. It keeps its context between tasks, shows up in
your session list, and you can open it and talk to it like any other session.
Ownership is recorded in OpenCrew's worker ledger, not in OpenCode's
parent/child relationship.

## Hiring

`opencrew_hire` takes a `name`, a `role`, a `mission` (the worker's first
turn) and optionally `task`, `agent`, `model`, `effort`, `directory`,
`fresh` and `team_size` (see [sub-crews](#sub-crews)).

- **Reuse before rehire.** Workers keep their context, so the next part of
  the same job goes to the workers you have. A hire is refused while one of
  your workers on the same agent and model is free: its last turn is over,
  it has no open, blocked or returned work and no mail waiting. Work that
  waits for the manager's review does not count. The reply names the free workers
  and nothing is created. Assign the task to them, the same text to each
  for several views. Hire with `fresh: true` when you want fresh eyes or a
  clean context. Hires from the panel are the person's own choice and skip
  the check, and the `reuseIdleWorkers: false` option turns it off. A
  worker whose model cannot be read is never offered, so the check never
  blocks a hire on a guess.

- **Agent.** With no `agent`, the worker runs as OpenCode's `build` agent
  with `general`'s limits (no questions to you, no subagents), so OpenCode
  Desktop's chat box shows its real agent. Without `build` it runs as
  `general`, then `opencrew-fixer`, and the reply says so. A named agent the
  project does not have is refused. A worker keeps the agent it was hired as
  when a message typed in its tab would move it to Build. See
  [role agents](agents.md) for the explorer, fixer and reviewer agents that
  OpenCrew installs.

- **Where the worker runs.** The worker uses the manager's project and exact
  working directory. If the manager is at another location than the session
  that calls the tool, OpenCrew moves the new session there and waits until
  OpenCode confirms the move before it records the hire or sends the mission.
- **Output folder.** `directory` is an optional absolute path inside the
  manager's directory. It must exist. It is named in the mission, but the
  worker still runs in the manager's project. Relative paths, missing paths
  and links that lead outside the manager's directory are refused before
  anything is created.
- **Permissions.** The selected agent's own permissions apply. The caller's
  and manager's agents and session rules can only narrow them: a tool call
  is denied if any of them denies it and asks if any of them asks, but an
  `allow` there never widens what the worker's agent allows. Each policy's
  rule order is kept, so an agent that denies `*` and then allows a few tools
  (like `opencrew-explorer` and `opencrew-reviewer`) keeps those tools. Where
  two rule patterns overlap in a way one pattern cannot express, the worker
  gets the stricter answer. This is not a filesystem sandbox, and rules are
  copied once at hire time, not kept in sync.
- **Mission or assignment.** The mission is the worker's first turn and is
  untracked: no report, review or stall notice. Keep it to who the worker is
  and give the work with `opencrew_assign`. A hire whose mission is longer
  than 400 characters says so in its reply.
- **Hire with a first task.** `task` assigns the worker its first tracked
  task in the same call, as `opencrew_assign` would (budgets, goals and
  tiers apply), and the reply ends with the assignment. With a `task`, the
  `mission` may be left out. A refused hire assigns nothing.
- **One wake for mission and first task.** A hire made during the manager's
  turn holds the mission. The first task, given with `task` or the first
  `opencrew_assign` to that worker, carries it, so the worker starts once,
  on tracked work. With no assignment, the
  mission goes out on its own when the manager's turn ends. A hire from the
  panel sends it at once.
- **Failures.** If placement fails, the mission is not sent. OpenCrew tries
  to archive the unstarted session and says whether that worked; it never
  deletes it. Two hires at once cannot take the same active worker name.

## Models and reasoning effort

Pick the model when you hire, or change it later.

- At hire: `model: "providerID/modelID#effort"`, or `model` and `effort`
  separately. `variant` is another name for `effort`. If you give more than
  one form, they must agree. With neither, the worker uses its agent's or
  project's default.
- Later: `opencrew_set_model` with the worker's name or session ID and at
  least one of `model`, `effort` or `variant`. Effort alone keeps the model;
  model alone uses that model's default settings. `effort: "default"` removes
  the effort override and keeps the model.

Model IDs and variants are checked against what is available at the worker's
location, not the hiring session's. Errors list the valid variants, and an
invalid hire creates nothing. A bare model ID works only if exactly one
provider offers it there; otherwise use `providerID/modelID`.

A model change applies to the worker's next model request. It does not
interrupt a running request, wake an idle worker or rewrite earlier messages.
Choosing a model for the worker in another OpenCode client can still override
it. Only the worker's recorded manager can change its model with this tool.

The roster (`opencrew_workers`) and the panel show each worker's model and
effort, or the default it falls back to, and its tier if it has one.

## Model tiers

Instead of naming a model, a manager can name a **tier** by the size of the
job. Set the models once in the [plugin options](install.md#plugin-options):

```jsonc
"options": {
  "routing": {
    "light": "provider/small-fast-model",
    "standard": "provider/everyday-model",
    "strong": "provider/best-model#high"
  }
}
```

| Tier | Meant for |
| --- | --- |
| `light` | Searches, quick checks, reading logs |
| `standard` | Everyday fixes and features |
| `strong` | Reviews, design work and hard bugs |

Put your own `providerID/modelID` values in place of these; `opencode models`
lists them. A `#variant` sets the effort.

OpenCrew checks these names against OpenCode's models when it starts. A name
OpenCode does not have, or an effort the model lacks, is written to the
OpenCrew log, shown next to the tier in the panel's hire and assign forms, and
listed by `opencrew_workers`, with the closest real name when there is one
(`routing.light is "acme/cheep", which is not one of OpenCode's models; did
you mean acme/cheap?`). Hires and tasks on that tier are refused with the same
sentence until you fix the option and restart OpenCode; the other tiers and
hires that name a model keep working.

- At hire: `tier: "light"` (or `standard`, `strong`). `effort` still works and
  replaces the tier's own effort. `model` and `tier` together are refused.
- Per task: `opencrew_assign` with `tier` moves the worker to that tier
  before the task arrives, without waking it. Leave it out to keep the
  worker's model.
- Later: `opencrew_set_model` with `tier`.

**Defaults.** A tier the option leaves out uses the `model:` line of its
[role agent](agents.md#choose-a-model-per-role) (`light`: opencrew-explorer,
`standard`: opencrew-fixer, `strong`: opencrew-reviewer). With neither, the
worker gets the default model and the reply says so. A hire with no tier
takes its agent's tier when the agent is a role agent, so a hire with
`agent: "opencrew-reviewer"` runs on `strong`. Any other hire with no tier and
no model works exactly as before. Override the role mapping with
`"roles": { "build": "standard", "opencrew-explorer": null }`.

**Budgets.** When the [budget](organization.md#budgets) over a worker is at
80% or more (the crew budget, for a new hire), a tier choice drops one step:
`strong` becomes `standard`, `standard` becomes `light`. A routed worker
already above `light` also steps down once a month when its spend crosses
that line, and the `BUDGET WARNING` says which worker moved to which model. A model
you name yourself is never changed, but a hire with one near the limit gets a
note. Set `"downgradeAt": 0.9` to step down later (the step is then shown in
the roster and panel rather than in the 80% warning), or `false` never to
step down. After raising the budget, assign with a higher `tier` to move a
worker back up.

`"routing": false` turns tiers off: the `tier` argument disappears and
nothing is routed.

## Hiring for another manager

By default a session can hire only for itself. `opencrew_hire` takes an
optional `parent`, the session ID of the manager the worker will report to,
but it is refused unless a trusted operator allowed that pairing with
`hireDelegations` in the plugin options:

```jsonc
{
  "options": {
    "hireDelegations": [
      { "caller": "ses_...", "manager": "ses_...", "projectID": "..." }
    ]
  }
}
```

Each entry needs the exact `caller`, `manager` and `projectID`. Wildcards are
not accepted, and identities written in mission text are ignored.

## Sub-crews

For a big job with separate parts, a worker can lead a small crew of its own,
like a team lead in an org chart. Hire it with `team_size`, the most workers
it may keep:

```jsonc
{ "name": "triage-lead", "role": "Leads the log search", "mission": "...", "team_size": 3 }
```

- **Who may hire.** A session that is not a worker hires as before. A worker
  hires only if its manager gave it a `team_size`, and only up to that many
  active workers; firing one frees its place. Any other worker's
  `opencrew_hire` is refused with a short reason, so it does the work itself
  or tells its manager.
- **How deep.** Crews go at most two levels of workers below the top manager
  by default: your workers, and their workers. A lead's own workers cannot be
  given a `team_size` unless the `subCrews` option allows more levels.
- **Who hears what.** Each worker reports to the session that hired it. A
  sub-worker's reports, reminders, stall notices and its lead's budget notices
  go to the lead. The lead's mission tells it to review its crew's work and
  send you one combined result, so you are woken once per lead, not once per
  sub-worker. A lead waiting on its crew is not nudged as stalled.
- **Budgets** roll up: a lead's budget includes its crew's spend, and a used
  up budget above a lead stops its crew from getting new work. See
  [budgets](organization.md#budgets).
- **Stop and fire.** Stopping a lead also interrupts its crew's running turns.
  Firing a lead retires its whole crew with it, at every depth, in the same
  step: their unfinished and submitted work is closed (nobody is left to
  review it) and the lead's queued tasks and schedules are cancelled. The
  lead's own submitted work still waits for the manager's review. Nobody is woken.
- **Seeing it.** `opencrew_workers` shows `leads N of up to M worker(s)` for a
  lead. In the [panel](panel.md), a lead's card shows its crew as a tree.

The `subCrews` plugin option sets the limits:

```jsonc
{ "options": { "subCrews": { "maxDepth": 2, "maxTeamSize": 4 } } }
```

`maxDepth` is 1 to 4 (1 means no sub-crews) and `maxTeamSize` is 1 to 10.
`"subCrews": false` turns sub-crews off: no worker can hire. Before this
version any worker could hire without limits; now only a lead can.

## Stopping and firing

- `opencrew_stop_worker` interrupts the worker's current model turn. Work it
  already did and programs it started are not undone. For a lead, its crew's
  running turns are interrupted too.
- `opencrew_fire` retires the worker. Its session and transcript are kept. Its
  unfinished assignments are closed in the same step and listed in the reply;
  submitted work still waits for the manager's review. Firing a lead retires its crew
  too (see [sub-crews](#sub-crews)).

## Which tools a session sees

OpenCode sends every tool definition with every model call. A tool list that
changes partway through a session costs the most: the provider can no longer
use its prompt cache, so the next call writes the session's whole context
again, at several times the price of reading it. A first hire in a long
session could cost more than the rest of the turn.

So by default (the `toolVisibility` option, `"auto"`) each session's tools are
settled at its first model call, from what the session is:

| The session | Sees, from its first call |
| --- | --- |
| A worker | the messaging tools, `opencrew_report`, `opencrew_assignment`, `opencrew_assignments` and `opencrew_notes`; no `opencrew_hire` |
| A worker hired to [lead a crew](#sub-crews) | the worker tools, `opencrew_hire` and the crew tools below |
| Any other session | every other tool: messaging (`opencrew_list`, `opencrew_send`, `opencrew_ask`, `opencrew_converse`, `opencrew_broadcast`, `opencrew_dispatch`), `opencrew_hire`, the crew tools (`opencrew_workers`, `opencrew_assign`, `opencrew_assignment`, `opencrew_assignments`, `opencrew_set_model`, `opencrew_stop_worker`, `opencrew_fire`, goals, queue and budgets), `opencrew_checklist`, `opencrew_notes`, the [review run](reference/review-runs.md) tools, `opencrew_reply`, `opencrew_final`, `opencrew_answer` and `opencrew_collect` |

Hiring, conversing or dispatching then changes no session's tools. The fixed
tool text is read from the cache at every call, which costs little. A tool
is only added later when something no profile foresaw happens, such as work
assigned to a session that was never hired, and a tool once shown stays
shown, also after a restart.

`"lean"` shows each session only what it needs right now, adding tools when
it hires, is asked, converses or its crew starts using notes. Requests from
sessions that never run a crew are smaller, but each added group costs one
full cache rewrite.

Hidden tools are still registered: the panel and calls written in older
transcripts keep working. Set `"toolVisibility": "all"` in the
[plugin options](install.md#plugin-options) to show every tool to every
session, as earlier versions did.

## Boundaries

Worker ownership applies to OpenCrew's tools. It is not an operating system
sandbox. Messages between sessions are for coordination; keep credentials and
sensitive files out of them.

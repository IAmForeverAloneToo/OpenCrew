# Changelog

All notable changes to OpenCrew. Versions follow [semantic versioning](https://semver.org/);
before 1.0 a minor version may change behavior.

## 0.7.0 - unreleased

The first version to be published to npm.

### Added

- **Keep going until the job is done.** A session that gets a job with several
  parts writes a checklist (`opencrew_checklist`) and works until every item
  is closed. If it stops early, OpenCrew sends it back to the open items. When
  all are closed, a separate session compares the results with what you asked
  and with the real files, and sends back what is wrong or missing. Stop it
  with OpenCode's Stop button, in the chat or in the panel. Turn it off for
  one session or all in the panel's Settings, or with the `keepGoing` and
  `finalCheck` options; the switches always work, also in a read-only panel.
  See [keep going](docs/keep-going.md).

### Changed

- **The final check is faster and cheaper.** It no longer takes over a high
  effort setting from the session, splits a list of more than 30 items over up
  to three sessions, reads each source once, and sees only the start and end
  of very long command output. It has no time limit: a check that works
  finishes the whole list. Before, a check was cut off after 20 minutes and
  started over. New options: `finalCheckSessions` and `finalCheckStallMs`. See
  [keep going](docs/keep-going.md#cost-and-data).
- The panel's icons (refresh, settings, close, arrows, checklist marks) are
  redrawn as clean line icons that no longer depend on the computer's fonts.
  The dot next to **Live** now moves while updates arrive, and Settings says
  so when a reduced-motion setting is keeping the panel still.
- **Big jobs go to the crew.** The hire tool and the manager skill now send a
  job with several parts or much to read to hired workers. Before, sessions
  tended to pick native subagents unless the request mentioned a crew.
- In OpenCode Desktop, a worker's tab now shows the worker's own model and
  effort in the chat box. Workers ran as subagents, which the chat box cannot
  show, so it used to show OpenCode's default model, and a message typed there
  moved the worker onto that default.
- A worker hired without an agent now runs as Build, with `general`'s limits
  (it asks no questions and starts no subagents), instead of `general`. The
  chat box in its tab now shows the agent it really runs as. Without Build,
  hires fall back to `general`, then `opencrew-fixer`.
- A worker hired as a role agent (or another subagent) keeps it when you type
  in its tab. The chat box there still says Build and Desktop switches the
  worker to Build before the message; OpenCrew now switches it back before the
  message runs, so the reply comes from the worker's role. A worker with no
  model of its own also gets its agent's model line in the chat box.
- The panel keeps the rows you open or shut and the groups you fold when you
  switch session tabs or restart OpenCode, instead of opening every row again.
- The panel's **Idle and done** group starts folded for every crew, not only
  for crews of more than five.
- The manager skill tells the manager to call the crew tools directly. On
  OpenCode 2.5 a manager often first tried to hire through a Code Mode
  `execute` script, which can only call OpenCode's own tools, so the hire
  failed and cost it a step.
- A manager accepts a submitted report by ending its turn. It used to take two
  model steps per report (the review call, then another step to end the
  turn); now the usual case takes one. Sending work back is unchanged: the
  report shows the exact `changes_requested` call. OpenCrew records the accept
  only when the manager's model read the report and its turn then ended
  normally; a failed or interrupted turn accepts nothing and the review
  reminder still applies. Option `acceptOnTurnEnd: false` keeps the explicit
  review.
- A report wake carries the crew notes that are new to the manager, so it no
  longer calls `opencrew_notes` to read them.
- The `routing` option's models are checked against OpenCode's models when
  OpenCrew starts. A mistyped name shows in the log, next to the tier in the
  panel's forms and in `opencrew_workers`, with the closest real name, and
  hires on that tier are refused with that reason instead of failing in the
  middle of a job.
- The role agents (`opencrew-explorer`, `opencrew-fixer`, `opencrew-reviewer`)
  no longer show in OpenCode's Build/Plan agent picker. They ship as
  subagents now: sessions still call them as native subagents, the manager
  still hires workers as them and model tiers still use their model lines. The
  installer switches the mode line of a copy you edited and keeps the rest of
  your edits.
- The panel's status marks move when something is happening: a working
  worker's mark turns like OpenCode's own busy mark, one waiting to start or
  with the manager pulses softly, and one that needs you sends out an amber
  ring until you open its row. Idle, done and fired workers stand still. The
  animations are CSS only, carry on smoothly through live refreshes, and stop
  for reduced motion.
- Sessions now load the `opencrew-messaging` skill before they message another
  session (27 of 27 messaging tasks in real OpenCode, up from 1 of 16). Its
  description names the asks that need it, `opencrew_list` points to it, and
  `opencrew_ask` says to pass `wait: false` when the other session has work
  to do first, so a slow answer doesn't hold the turn for minutes.
- The panel is easier to find your way around. Each worker is one line that
  opens on click, and the crew is grouped into **Needs you**, **Working**,
  **With the manager** and **Idle and done** (folded for a big crew). The top
  bar stays put while the list scrolls and has count chips that filter, a
  search box and **+ Hire**. Goals, the queue, schedules and budgets moved to
  a new **Plan** tab. An open row leads with its next step and keeps the rest
  under **•••**; the model line shows only when it differs from the project
  default.
- A submitted report is the manager session's to review, not yours. The
  panel now says **Waiting for manager review** (it said "Ready for your
  review") and no longer counts it under **Needs you**. A manager whose turn
  ends without reviewing a report it was sent gets one reminder, a minute
  later (`reviewAfterMs`), listing every report it left unreviewed; once it
  accepts or reviews them the task shows as done. Only a reminder it ignored
  makes the review yours in the panel (**Manager hasn't reviewed**).
- The panel scrolls. In OpenCode Desktop a crew taller than the side panel
  was cut off with no way to reach the rest.
- A manager reuses its workers: `opencrew_hire` is refused while one of its
  workers on the same agent and model is free (its turn is over and it has
  no unfinished work), and the reply names that worker. Before, a follow-up
  question (the next part of the same investigation) hired a new set of
  workers each time and left the old ones idle in the session list. Pass
  `fresh: true` to hire anyway, for fresh eyes; panel hires skip the check;
  `reuseIdleWorkers: false` turns it off.
- Each session's OpenCrew tools are now settled at its first model call
  (`toolVisibility` `"auto"`): a worker gets the report and notes tools, a
  lead also the crew tools, and any other session every tool it may need to
  hire, converse or answer. Hiring or conversing later no longer changes the
  tool list, which made the provider write the session's whole context to its
  prompt cache again. On the benchmark's small job this cut the crew's cost by
  25% and its time by 16%. A plain session's requests are about 4,400 tokens
  larger, read from the cache. `"lean"` keeps the old behaviour of adding
  tools as they are needed.
- `opencrew_assign` with a `goal` that is not one of your goal IDs (models
  pass an incident or ticket name) now creates the work, unlinked, and says
  so, instead of refusing the call.
- The fire reply ends with your own session spend and the crew's, so a
  wrap-up needs no budget call.
- The assignment envelope tells workers to name crew notes rather than repeat
  them in the report, and to end the turn after reporting.
- Reports are batched: a submitted report to a manager that is between turns
  and still has work out waits up to 30 seconds (`reportBatchMs`) for the
  rest, and the waiting reports reach the manager in one wake. The last
  report out goes at once.
- Compaction and other transient requests on a session (such as keep-alive
  requests) now get the same OpenCrew tools as the session's own steps, so
  they read its prompt cache instead of writing a second copy.
- The manager skill says when a crew pays and when one session should just
  do the job.

### Added

- A **Settings** view in the panel, opened with the gear in the top bar. Per
  session, or as the default for all sessions: the mascot (on or off, Kit the
  cat or Nox the owl), a background (off by default; ten to pick from, from
  glyph rain and a CRT screen to a blueprint, synthwave, a pixel game and a
  field notebook), animations (auto, on or off), the status line under the
  title, and showing fired workers. A Crew section sets this session's stall
  reminder, review reminder, keep-warm time and reuse of idle workers over
  the `opencode.json` options; a sub-crew follows its lead's. New panel RPC
  method `crewSettings`, stored in a new `crew_settings` table.
- Kit, a pixel cat by the panel's title, rests, works, raises a paw or jumps
  with the crew.
- Keep-warm: a manager that waits between turns with work out gets a short
  keep-alive request every four minutes, for up to an hour after its turn
  ended (`keepWarmMs`, `0` is off), so its prompt cache has not expired when
  a late report wakes it.
- A third benchmark job, `review`: a release code review of 32 files in
  eight services with eight planted bugs, which has to be read and judged
  rather than grepped. There a crew of light-tier workers found all eight
  for half the cost of one session, in 2.7 times the time.
- A benchmark, `node bench/run.mjs`, that runs an investigation job in real
  OpenCode as a crew, a single session or native subagents, and reports cost,
  time, steps, wakes, prompt-cache rewrites, tool errors and how much of the
  planted answer was found. Two jobs: a small one and a six-service one. Not
  part of the npm package. See [benchmark](docs/benchmark.md).
- Crew notes: `opencrew_notes` is a shared findings board per crew. Workers
  post one-line notes with evidence, source, confidence, kind and tags; the
  manager reads a digest of what is new; repeats count as confirmations and
  corrections supersede old notes. Nobody is woken by a note. The panel's
  **Notes** tab searches the board, adds and retracts notes, and exports it as
  Markdown. Plugin option `notes` (default `true`). See [crew notes](docs/notes.md).
- `npx opencrew install` installs OpenCrew without cloning the repository. The
  `opencrew` command also runs `status`, `uninstall`, `runs status|pause|resume`
  and `--version`, exactly like `node scripts/install.mjs`.
- `wait: false` on `opencrew_ask`, `opencrew_converse` and `opencrew_broadcast`:
  the call returns at once and the answer comes back once as a message.
- The panel lists every live task of a worker. The card leads with the task that
  needs you, and the others are listed under it.
- Panel buttons for goals, the work queue and budgets: add and update goals,
  queue, cancel, pause and resume tasks, and set or remove budgets.
- The `opencrew-messaging` skill: when to send, ask, converse, broadcast or
  dispatch, when to wait, and how to avoid chatter. The installer copies it
  next to `opencrew-manager`.
- The `toolVisibility` option. `"all"` shows every tool to every session, as
  earlier versions did.
- Role agents `opencrew-explorer` (read-only checks), `opencrew-fixer`
  (bounded edits) and `opencrew-reviewer` (second opinions). The installer
  copies them to `~/.config/opencode/agents/` and never overwrites a copy you
  changed. Use them as native subagents for quick checks or as a worker's
  `agent`. See [role agents](docs/agents.md).
- Sub-crews: `opencrew_hire` takes `team_size`, letting a worker lead a small
  crew of its own for a big job. Its workers report to it and it sends its
  manager one combined result. Depth and size are limited (plugin option
  `subCrews`, default two levels and four workers per lead), budgets roll up,
  stopping or firing a lead covers its crew, and the panel shows each lead's
  crew as a tree. See [sub-crews](docs/workers.md#sub-crews).
- A tool-loop guard: a session that repeats the same tool call with the same
  result gets a notice from the 3rd time, and the 6th identical `read`, `grep`,
  `glob` or `list` is refused. Plugin option `loopGuard` (default `true`).
- Model tiers: `tier` (`light`, `standard` or `strong`) on `opencrew_hire`,
  `opencrew_assign` and `opencrew_set_model`, and in the panel's hire and
  assign forms. The `routing` plugin option maps tiers to models; without it,
  each tier uses its role agent's model. Role-agent hires take their tier.
  Near a budget limit, tier choices and routed workers step down one tier, and
  the budget warning says so. The panel and roster show each worker's tier.
  See [model tiers](docs/workers.md#model-tiers).

- A worker whose model call fails (out of credits, a usage limit, an unknown
  or unavailable model, a provider outage) is reported to its manager at once
  with the provider's error. Open tracked work becomes a `STALLED ASSIGNMENT`
  with no reminder to the broken worker; a failed hire mission or message
  gives one `WORKER FAILED` notice. Before, the manager heard nothing for two
  stall windows and then read that the worker had gone idle, and a failed
  mission was never reported.
- The manager skill has a new reference file, `references/routing.md`, for
  model tiers, budget step-downs and what to do when a model fails.

### Changed

- The manager skill is shorter (3,851 characters, from 4,495). The core keeps
  hiring, assigning, reviews, stalls and failures; tiers, sub-crews, notes,
  goals, the queue, budgets and review runs are read from reference files
  only when a job needs them. It now says to keep the mission to one line and
  put the work in `opencrew_assign`.
- A hire whose mission is longer than 400 characters says that the mission is
  untracked and that work it needs back goes through `opencrew_assign`.
- A worker that was not hired to lead a crew no longer sees `opencrew_hire`,
  which it could not use. This shortens every model request of such workers.

- A worker can hire only if it was hired as a lead with `team_size`. Before,
  any worker could hire without limits.
- Each session is offered only the OpenCrew tools it needs: a session that
  runs no crew gets 7 tools instead of 25 (about 4,300 characters instead of
  18,000 on every model call). Crew tools appear after the first hire, report
  tools once a session is hired, and reply, answer and collect once they
  apply. Shown tools stay shown. Shorter tool descriptions throughout.
- A hire without `agent` falls back to `opencrew-fixer`, then `build`, when
  OpenCode's `general` agent is missing (oh-my-opencode-slim removes it), and
  says so. A named agent the project does not have is refused with a clear
  message instead of a permission-policy error.
- The `opencrew-manager` skill names the role agents for one-off work.
- `opencrew_ask`, `opencrew_converse` and `opencrew_broadcast` wait 2 minutes by
  default and at most 5 (was 5 and 10), and check for the answer less often the
  longer they wait.
- The build takes its version from `package.json`.
- The README and docs are reorganized: guides in `docs/`, contracts in
  `docs/reference/`, and stale release notes removed. `docs/upgrading.md`
  replaces `docs/opencrew-rename-upgrade.md`.

### Fixed

- A worker is no longer reminded in the moment between a message arriving and
  the turn it starts.
- The reminder about unreviewed reports no longer goes out in the moment
  between another report arriving and the manager's turn starting on it.
- If OpenCrew cannot open its mailbox at startup, `opencrew_list` now says
  why (for example a locked or damaged file) instead of OpenCrew's tools
  silently missing.
- The startup check of the `routing` models tries again when OpenCode cannot
  list its models yet, instead of giving up for the session.
- `opencrew install --force` with OpenCode still open backs up the mailbox
  as one consistent SQLite copy, not a file copy that could catch it
  mid-write.
- An install reached through a junction, a symlinked or redirected profile
  folder or a Windows short path (`C:\Users\FIRSTN~1`) passes the release
  check. Links inside the plugin folder are still refused.
- A long mail queue for one busy session no longer holds up mail to every
  other session.
- `opencrew_ask`, `opencrew_converse` and `opencrew_broadcast` end with a
  plain message when OpenCode closes or reloads mid-wait, instead of a
  database error.
- A plugin instance that OpenCode never shut down closes its mailbox
  connection when a new one starts for the same folder.
- On Windows, `opencrew install` no longer fails when the virus scanner or
  an Explorer window holds a fresh file for a moment: moves are retried for
  about 10 seconds. An install that still stops part way now puts the
  previous plugin, skills, role agents and config back, instead of leaving a
  config that points at a missing plugin folder.
- A worker that waited on its own dispatch or sub-crew for longer than the
  stall window is no longer reminded the moment the answer arrives, before
  the notice that wakes it reaches its inbox.
- A manager is no longer sent a review reminder while another report is
  still on its way to it; the one reminder after that turn names both.
- The live panel, worker failure notices and the accept at turn end keep
  working after the host's event stream drops: OpenCrew subscribes again.
- The test suite passes on Windows: the install tests no longer delete a
  mailbox the plugin still has open (EPERM). The tests now run on Windows and
  Linux for each pull request.
- A worker hired as `opencrew-explorer`, `opencrew-reviewer` or any other
  agent that denies `*` and then allows a few tools now keeps those tools.
  The hire copied the agent's `*` deny into the worker session without the
  allows that follow it, and there it came last and won, so the worker had
  no tools at all and wrote its tool calls as plain text. Inherited rules
  from the caller and manager are now merged in order, and can still only
  narrow what the worker's agent allows.
- Firing a worker reads its spend, and its crew's, one last time. Budgets read
  only active workers, so spend after the last budget check (up to
  `budgetCheckMs`, a minute by default) was never counted for a fired worker
  and a crew budget came out low.
- Mail that OpenCode admitted while the mailbox could not record it (for example
  a busy database) is recorded later instead of being delivered a second time.
- A failed rollback in the review-run supervisor no longer hides the error that
  caused it.

### Removed

- The frozen 0.4 activation and 0.5 supervision release lanes: their startup
  checks, permits, build profiles (`--activation`, `--supervision-cutover`,
  `--supervision-release`), tests and docs. A release built by the installer is
  the only installed form.

## 0.6.0 - 2026-12-11

First public version, installed from a clone of the repository.

- One-command install, upgrade and uninstall with `node scripts/install.mjs`,
  including an in-place upgrade from `opencode-session-link`.
- Live OpenCrew panel: refreshes on its own and can hire, assign, review, retry,
  reassign, stop and fire.
- Goals, a work queue with repeating schedules, and dollar budgets.
- Stall watch: one reminder to a quiet worker, then one notice to its manager.
- Review runs take 2 to 6 workers.
- Renamed from `opencode-session-link` to OpenCrew.
- Fewer wakes and less repeated context to cut token use.

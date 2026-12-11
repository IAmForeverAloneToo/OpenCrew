# Changelog

All notable changes to OpenCrew. Versions follow [semantic versioning](https://semver.org/);
before 1.0 a minor version may change behavior.

## 0.7.0 - unreleased

The first version to be published to npm.

### Added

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

### Changed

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

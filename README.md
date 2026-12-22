<div align="center">

# OpenCrew

**Hire, assign and review a crew of persistent OpenCode sessions.**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node 24.20+](https://img.shields.io/badge/node-%E2%89%A5%2024.20-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![OpenCode plugin](https://img.shields.io/badge/OpenCode-plugin-111111)](https://opencode.ai/)
[![Status: pre-alpha](https://img.shields.io/badge/status-pre--alpha-orange)](docs/roadmap.md)

[Install](#install) · [Quick start](#quick-start) · [Configuration](#configuration) · [Docs](docs/README.md)

<img src="docs/images/hero.png" alt="A manager session in OpenCode Desktop with the OpenCrew panel open, showing three workers on tracked assignments" width="900">

</div>

OpenCrew is an OpenCode plugin that turns one session into a manager. It hires
**workers**, which are ordinary top-level sessions that keep their context
between tasks, hands them **tracked assignments**, and is woken only when a
report, a blocker or a stall needs it. A **live side panel** in OpenCode
Desktop shows the whole crew and lets you act on it with a click.

## Features

| Feature | What you get |
| --- | --- |
| 🧑‍💼 **Persistent workers** | Each worker is a real OpenCode session you can open and talk to. Pick a model tier by job size (light, standard, strong) or name a model; tiers step down near a budget limit. |
| 🔁 **Keeps going until it's done** | Ask once. The session keeps a checklist, goes back to what is open by itself, and a separate check compares the result with what you asked. |
| 📋 **Tracked assignments** | Every task has an ID, attempts, reports and a review. Accept, ask for changes, retry, or hand it to another worker. |
| ⏰ **Stall watch** | A worker that goes quiet gets one reminder. If it stays quiet, the manager is told once. |
| 🖥️ **Live panel** | Cards for every worker, a **Needs you** list, and buttons to hire, assign, review, stop and fire. It refreshes on its own and costs no tokens. |
| 🎯 **Goals, queue and budgets** | Goals with sub-goals and progress, a work queue with repeating schedules, and dollar budgets per worker or crew. |
| 📝 **Crew notes** | A shared findings board: workers post what they found with evidence and confidence, the manager reads a short digest of what is new, and nobody is woken. Search and export it from the panel. |
| 💬 **Session messaging** | One-way mail, questions, conversations, broadcasts, and fan-out requests whose answers wake you once. |
| 🔎 **Role agents** | Explorer, fixer and reviewer agents for quick checks as native subagents, each with its own model if you like. A guard stops sessions that loop on the same tool call. |

No npm dependencies, no install scripts, and nothing outside your own OpenCode
profile. The mailbox is a local SQLite file.

## Install

You need **Node.js 24.20 or newer** and OpenCode Desktop or the OpenCode CLI.
Close OpenCode first, then run:

```sh
git clone https://github.com/IAmForeverAloneToo/OpenCrew.git
cd OpenCrew
node scripts/install.mjs
```

The installer builds the plugin, copies it, the `opencrew-manager` and
`opencrew-messaging` skills and the role agents into your OpenCode profile,
adds it to `opencode.json`, and backs up anything it replaces. Run the same
command again to upgrade.

| Command | What it does |
| --- | --- |
| `node scripts/install.mjs --dry-run` | Shows what it would change, without changing anything |
| `node scripts/install.mjs status` | Installed version, config entry and mailbox in use |
| `node scripts/install.mjs uninstall` | Removes the plugin and skill; keeps your mailbox |

> [!NOTE]
> Coming from `opencode-session-link`? The same command upgrades it in place
> and keeps your workers and mail. See [upgrading](docs/upgrading.md).

Full details are in the [install guide](docs/install.md).

## Quick start

1. Start OpenCode and open a session in your project. This session is the manager.
2. Tell it what you want done:

   ```text
   Load the opencrew-manager skill. Hire a "tester" to add tests for src/notes.js
   and a "docs" worker to document every endpoint in README.md, then assign
   each of them their task.
   ```

3. Open the panel: **OpenCrew** in the side panel's New tab list, or
   **OpenCrew: open panel** in the command palette.
4. When a worker submits, its card moves to **Needs you**. Read the report,
   then **Accept** or **Ask for changes**, from the panel or by telling the
   manager.

<p align="center">
  <img src="docs/images/review.png" alt="A worker card in the OpenCrew panel showing a report ready for review with Accept and Ask for changes buttons" width="640">
</p>

<details>
<summary><b>The tools behind it</b></summary>

<br>

| Area | Tools |
| --- | --- |
| Crew | `opencrew_hire`, `opencrew_workers`, `opencrew_set_model`, `opencrew_stop_worker`, `opencrew_fire` |
| Assignments | `opencrew_assign`, `opencrew_assignments`, `opencrew_assignment`, `opencrew_report` |
| Organization | `opencrew_goal`, `opencrew_queue`, `opencrew_budget` |
| Messaging | `opencrew_send`, `opencrew_ask`, `opencrew_converse`, `opencrew_reply`, `opencrew_final`, `opencrew_broadcast`, `opencrew_list` |
| Fan-out requests | `opencrew_dispatch`, `opencrew_answer`, `opencrew_collect` |
| Review runs | `opencrew_run_start`, `opencrew_run`, `opencrew_runs` |

A session sees only the tools it needs: the messaging tools and
`opencrew_hire` at first, the crew tools once it hires, and the report tools
once it is hired. See [which tools a session sees](docs/workers.md#which-tools-a-session-sees).

Two bundled skills teach a session how to use them: `opencrew-manager` for
running a crew and `opencrew-messaging` for talking to other sessions. See
the [coordination protocol](docs/reference/protocol.md) for the exact contract.

</details>

## Goals, queue and budgets

Give work a purpose, let OpenCrew hand out a backlog to whoever is free, and
cap what each worker spends.

<p align="center">
  <img src="docs/images/organization.png" alt="The Goals, Queue and Budgets sections of the OpenCrew panel" width="640">
</p>

See [goals, queue, schedules and budgets](docs/organization.md).

## Configuration

Options go on the OpenCrew entry in `opencode.json`. Keep the path the
installer wrote and switch the entry to the object form:

```jsonc
{
  "plugins": [
    {
      "package": "file:///home/you/.config/opencode/plugins/opencrew",
      "options": { "stallAfterMs": 300000, "panelActions": true }
    }
  ]
}
```

| Option | Default | What it does |
| --- | --- | --- |
| `stallAfterMs` | `600000` (10 min) | Idle time before a worker is reminded, and again before the manager is told. `0` turns the stall watch off. |
| `pollIntervalMs` | `2000` | How often the mailbox is checked for mail to deliver. |
| `requestDeadlineMs` | `1800000` (30 min) | When a fan-out request still missing answers wakes its sender with what arrived. `0` is off. |
| `reportBatchMs` | `30000` (30 s) | How long a report waits for others while its manager has work out, so one wake reads several. `0` is off. |
| `reviewAfterMs` | `60000` (1 min) | How long after its turn a manager that left a submitted report unreviewed gets one reminder to review it. `0` is off. |
| `keepWarmMs` | `3600000` (1 h) | How long a manager waiting on work is kept warm (a keep-alive request every 4 minutes) so its prompt cache doesn't expire. `0` is off. |
| `reuseIdleWorkers` | `true` | A hire is refused while a free worker on the same model could take the task, so follow-up work goes to the workers you have. `false` is off. |
| `keepGoing` | `true` | A session that gets a job with several parts keeps going until all of it is done. `false` turns it off; the panel's settings can too. See [keep going](docs/keep-going.md). |
| `finalCheck` | `true` | A separate session checks the result before the job counts as done. `false` skips it. |
| `retentionDays` | `30` | How long delivered mail and finished conversations are kept. Workers and assignments are always kept. `0` keeps everything. |
| `panelActions` | `true` | `false` makes the panel read-only. |

A session can change `keepGoing`, `finalCheck`, `stallAfterMs`,
`reviewAfterMs`, `keepWarmMs` and `reuseIdleWorkers` for its own crew in the panel's
[Settings](docs/panel.md#settings); these options are the defaults.
| `organization` | `true` | `false` turns off goals, the queue and budgets; `{ "budgets": false }` turns off one part. |
| `budgetCheckMs` | `60000` | How often worker spend is read. |
| `budgetInterrupt` | `false` | Also interrupt a worker's running turn when it reaches its budget. |
| `hireDelegations` | none | Lets a trusted session hire for another manager. See [workers](docs/workers.md#hiring-for-another-manager). |
| `loopGuard` | `true` | Warns a session stuck repeating the same tool call, and refuses repeated reads. `false` turns it off. See [tool-loop guard](docs/agents.md#tool-loop-guard). |

## Keeping token costs down

Every message, assignment and report starts a model turn in the session that
receives it, and each turn re-reads that session's whole context.

- **Keep the manager small.** Let workers read files and run long commands, and ask them for short results.
- **Shed context sooner.** With OpenCode's built-in compaction, raise `compaction.buffer`. With [Magic Context](https://github.com/cortexkit/magic-context), set `execute_threshold_tokens`, for example `{ "default": 150000 }`.

More in [keeping token costs down](docs/costs.md).

## Documentation

| Guide | What's in it |
| --- | --- |
| [Install](docs/install.md) | Install, upgrade, options, uninstall and going back |
| [Upgrading from opencode-session-link](docs/upgrading.md) | What was renamed and what carries over |
| [Keep going until the job is done](docs/keep-going.md) | Ask once and get all of it: the checklist, the check at the end, stopping it |
| [The OpenCrew panel](docs/panel.md) | What the panel shows and what each button does |
| [Workers](docs/workers.md) | Hiring, placement, models and delegation |
| [Role agents](docs/agents.md) | Explorer, fixer and reviewer agents for quick checks, and the tool-loop guard |
| [Goals, queue and budgets](docs/organization.md) | Organizing work across the crew |
| [Token costs](docs/costs.md) | Where the spend goes and how to cut it |
| [Development](docs/development.md) | Building, testing and the repository layout |
| [Reference](docs/README.md#reference) | Protocol, review runs and panel RPC contracts |

## Status

OpenCrew is **pre-alpha**. The hire, assign and review loop is covered by
end-to-end tests against a simulated OpenCode host, and the panel has been
used in OpenCode Desktop 2.2.5. Next up is real multi-worker use. See the
[roadmap](docs/roadmap.md).

## Development

```sh
npm test                 # the whole suite
npm run test:coverage    # with coverage
node scripts/build-opencrew.mjs <new-output-directory>   # build without installing
```

Tests use only synthetic fixtures in a temp folder. A few native-host checks
need Windows. See [development](docs/development.md).

## License

[MIT](LICENSE)

# Installing OpenCrew

OpenCrew installs into your own OpenCode profile with one command. The same
command upgrades an existing OpenCrew install, or one made under the earlier
`opencode-session-link` name.

- [What you need](#what-you-need)
- [Install or upgrade](#install-or-upgrade)
- [Check that it works](#check-that-it-works)
- [Plugin options](#plugin-options)
- [Review runs](#review-runs)
- [Uninstall](#uninstall)
- [Going back to a previous install](#going-back-to-a-previous-install)
- [Custom locations](#custom-locations)

## What you need

- Node.js 24.20 or newer (`node --version`).
- OpenCode Desktop or the OpenCode CLI, closed while you install.
- A clone of this repository.

## Install or upgrade

Close OpenCode (Desktop, TUI and any `opencode serve`). Then, in the
repository:

```sh
node scripts/install.mjs
```

To see what it would do first, without changing anything:

```sh
node scripts/install.mjs --dry-run
```

> [!NOTE]
> An npm package (`npx opencrew install`) is prepared but not published yet.
> Until it is, install from a clone as shown here.

Do not add the repository, or `opencrew`, to the `plugins` list in
`opencode.json` yourself. The installer builds the plugin and writes the
right entry.

The installer:

1. Builds the plugin and puts it in `~/.config/opencode/plugins/opencrew`
   (on Windows, `%USERPROFILE%\.config\opencode\plugins\opencrew`).
2. Copies the `opencrew-manager` and `opencrew-messaging` skills to
   `~/.config/opencode/skills/`.
3. Adds the plugin to the `plugins` list in `opencode.json` or
   `opencode.jsonc`, or creates `opencode.json` if you have no config.
   Comments, other plugins and other settings are kept as they are. An
   OpenCrew or opencode-session-link entry under the older `plugin` key is
   moved to `plugins`, with its options.
4. Uses your mailbox where it is: `~/.local/share/opencode/opencrew`, or the
   older `session-link` folder if that is the one with `mailbox.db`. A fresh
   install creates the mailbox the first time OpenCode starts.

Before it replaces anything it moves the old copy to
`~/.config/opencode/opencrew-backups/<date-time>/`: the previous plugin
folder, the previous skills, the config file and a copy of the mailbox.
Nothing is deleted. `install-record.json` in that folder lists what was moved.

The installer stops if OpenCode is still running, because OpenCode loads
plugins only when it starts and keeps the mailbox open. `--force` skips that
check.

Upgrading from `opencode-session-link` uses the same command. It also points
the old plugin entry at OpenCrew with its options kept, renames
`session_link_*` tool names and the old skill name in the config file, and
moves the old plugin and skill folders to the backup folder so only one copy
loads. See [upgrading from opencode-session-link](upgrading.md).

## Check that it works

1. Start OpenCode and open a session in any project.
2. Ask it: "Call opencrew_list." It should list the sessions in that
   project. (`opencrew_workers` and the other crew tools appear only after
   the session hires its first worker.)
3. Open the **OpenCrew** panel from the side panel's New tab list or the
   command palette.
4. `node scripts/install.mjs status` shows the installed version, the config
   entry and which mailbox is in use.

If OpenCrew does not load, its log is `opencrew.log` in the mailbox folder.

## Plugin options

The installer adds OpenCrew as a plain path. To set options, change that
entry to the object form OpenCode 2 reads, keeping the path the installer
wrote:

```jsonc
{
  "plugins": [
    { "package": "file:///home/you/.config/opencode/plugins/opencrew", "options": { "stallAfterMs": 300000 } }
  ]
}
```

Options in a `{ "package", "options" }` entry under the older `plugin` key
are not read. Running the installer again keeps the options and the object
form. Invalid values fall back to the default instead of stopping OpenCrew.

| Option | Default | What it does |
| --- | --- | --- |
| `stallAfterMs` | `600000` (10 min) | Idle time after a task or report before the worker gets one reminder, and again before its manager is told. `0` turns the stall watch off. |
| `pollIntervalMs` | `2000` | How often the mailbox is checked for mail to deliver. Retry backoff scales with it. |
| `requestDeadlineMs` | `1800000` (30 min) | When a dispatch still missing answers wakes its sender once with what arrived. `0` is off. |
| `reportBatchMs` | `30000` (30 s) | How long a submitted report waits for others when its manager is between turns and still has work out, so one wake reads several. `0` wakes the manager for every report. |
| `acceptOnTurnEnd` | `true` | A manager that reads a submitted report and ends its turn without asking for changes accepts it: no review call is needed, which saves it a model step per report. It still sends work back with `opencrew_assignment` and `changes_requested`. A turn that fails or is interrupted accepts nothing. `false` keeps the explicit review. |
| `reviewAfterMs` | `60000` (1 min) | A manager whose turn ended without reviewing a submitted report it was sent, and that has no other tracked work out, gets one reminder this long after that turn. One reminder lists every such report. If it still does not review, the [panel](panel.md) shows the review as yours. `0` is off. |
| `keepWarmMs` | `3600000` (1 h) | While a manager waits between turns with work out, it gets a short keep-alive request every 4 minutes, for up to this long after its turn ended, so its prompt cache is still there when the reports come in. Each costs a cache read of the context. `0` is off. |
| `reuseIdleWorkers` | `true` | A hire is refused while one of the manager's workers on the same agent and model is free (its turn is over and it has no unfinished work), and the reply names that worker so the manager assigns the task to it. `fresh: true` on the hire, and hires from the panel, skip the check. `false` turns it off. |
| `keepGoing` | `true` | A session that gets a job with several parts keeps going until all of it is done. `false` turns it off; the panel's settings can too. See [keep going](keep-going.md). |
| `finalCheck` | `true` | A separate session checks the result before the job counts as done. `false` skips it. |
| `finalCheckModel` | the `strong` tier, else the session's model | The model of that check, as `provider/model`. |
| `finalCheckSessions` | `3` | How many sessions may share one check of a long list. |
| `finalCheckStallMs` | `900000` (15 min) | A check session in which nothing at all happens for this long counts as hung. What it settled counts, and a new session checks the rest. A check that works has no time limit. |
| `keepGoingMaxRounds` | `60` | How often one job may be sent back to its open items before it stops and tells you. |
| `retentionDays` | `30` | How long delivered or failed mail, finished conversations and ask answers are kept. Workers, assignments and anything they still point to are kept. `0` keeps everything. |
| `panelActions` | `true` | `false` makes the [panel](panel.md) read-only. |
| `organization` | `true` | `false` turns off goals, the queue and budgets. An object such as `{ "budgets": false }` turns off one part. |
| `budgetCheckMs` | `60000` | How often worker spend is read. |
| `budgetInterrupt` | `false` | Also interrupt a worker's running turn when it reaches its budget. |
| `routing` | role agents' models | Models for the `light`, `standard` and `strong` tiers, plus optional `roles` and `downgradeAt`. `false` turns tiers off. See [model tiers](workers.md#model-tiers). |
| `notes` | `true` | `false` turns off [crew notes](notes.md). |
| `toolVisibility` | `"auto"` | `"auto"` settles each session's tools at its first call, so hiring or conversing never throws away its prompt cache (see [which tools a session sees](workers.md#which-tools-a-session-sees)). `"lean"` adds tools only as a session needs them. `"all"` shows every tool to every session, as earlier versions did. |
| `subCrews` | `{ "maxDepth": 2, "maxTeamSize": 4 }` | How deep [sub-crews](workers.md#sub-crews) may go and how many workers a lead may keep. `false`: no worker can hire. |
| `hireDelegations` | none | Lets a trusted session hire for another manager. See [hiring for another manager](workers.md#hiring-for-another-manager). |
| `loopGuard` | `true` | Warns a session that repeats the same tool call with the same result, and refuses the 6th identical `read`, `grep`, `glob` or `list`. `false` turns it off. See [tool-loop guard](agents.md#tool-loop-guard). |

## Review runs

The fixed cross-review runs (`opencrew_run_start`, `opencrew_run`) start
paused on a new mailbox. Hiring, assignments and messages are not affected.
To turn runs on or off:

```sh
node scripts/install.mjs runs status
node scripts/install.mjs runs resume
node scripts/install.mjs runs pause
```

This works while OpenCode is running. OpenCode must have started once with
OpenCrew installed so that the mailbox exists. See
[review runs](reference/review-runs.md).

## Uninstall

```sh
node scripts/install.mjs uninstall
```

This removes the plugin entry from the config and moves the plugin and skill
folders to the backup folder. The mailbox stays where it is, so reinstalling
brings everything back.

## Going back to a previous install

Close OpenCode, then copy the folders and the config file from the backup
folder back to where `install-record.json` says they came from. Replace the
mailbox files only if you also want to discard everything recorded since that
install.

## Custom locations

- `XDG_CONFIG_HOME` moves the config folder, as it does for OpenCode.
- `OPENCREW_DATA_DIR` makes OpenCrew use another mailbox folder. Set it for
  OpenCode as well as for the installer.

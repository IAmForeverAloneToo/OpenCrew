# Role agents and quick checks

OpenCrew installs three OpenCode agents for jobs that are too small to hire a
worker for. They are ordinary agent files, so you can use them as native
subagents for one-off work, or as the agent behind a hired worker.

They are subagents (`mode: subagent`), so they stay out of the Build/Plan
agent picker: you don't switch to them yourself, sessions call them and the
manager hires workers as them. To list one in the picker anyway, set its
`mode` to `all` in your copy.

| Agent | What it does | Can edit files |
| --- | --- | --- |
| `opencrew-explorer` | Quick read-only checks: finds code, reads files, runs read-only commands and looks up docs, then answers in a few lines with `path:line` evidence. | No |
| `opencrew-fixer` | One clearly scoped change across one or a few files, checked with the related tests or build. | Yes |
| `opencrew-reviewer` | A second opinion on a plan, a diff or a worker's report: bugs, regressions and simpler alternatives, with a one-line verdict. | No |

## Quick checks: use a subagent, not an assignment

A native subagent runs in the background in its own child session and reports
back once, so it costs the asking session about one extra turn. A tracked
assignment costs the manager several turns (assign, report, review), which is
worth it only for work that needs tracking, review or a worker that keeps its
context.

- Ask in plain words: "use the opencrew-explorer subagent to check whether
  `parseDate` handles time zones". OpenCode lists each agent with its
  description, so a session usually picks the right one by itself.
- The `opencrew-manager` skill tells managers to do one-off work this way and
  to hire only when the worker will get more work later.
- A worker can use these subagents too, for example a fixer worker asking the
  explorer to find every caller before it edits.

## Choose a model per role

Without a `model` line, a subagent uses the model of the session that called
it, and a worker uses the project's default. To give a role its own model, add
a line to the agent's front matter in `~/.config/opencode/agents/`:

```markdown
---
description: Quick read-only checks. ...
mode: subagent
model: providerID/modelID#variant
steps: 40
```

A fast, cheap model suits the explorer; your strongest model suits the
reviewer. `opencode models` lists what you can use.

These lines are also the default [model tiers](workers.md#model-tiers): the
explorer's model is the `light` tier, the fixer's `standard` and the
reviewer's `strong`, unless the `routing` plugin option sets a tier itself.

The installer never overwrites a copy you changed. On upgrade, an agent file is
replaced only while it still matches what OpenCrew shipped, and a file of the
same name that OpenCrew did not install is left alone. `uninstall` removes only
unchanged copies. The install report says what it did with each one.

## Hire a worker as a role agent

`opencrew_hire` takes an `agent`. For example, hire a coding worker with
`agent: "opencrew-fixer"`, or a standing reviewer with
`agent: "opencrew-reviewer"`. The role agents allow every `opencrew_*` tool,
so a worker hired as the explorer or the reviewer can still report its work.

With no `agent`, a hire runs as OpenCode's `build` agent with the limits of
OpenCode's `general` agent: it asks you no questions and starts no subagents.
Build is the agent OpenCode Desktop's chat box can show, so the worker's tab
shows the agent it really runs as. Without `build`, the hire runs as `general`,
or as `opencrew-fixer` if a plugin removed that too (oh-my-opencode-slim does
by default), and its reply says so. A named agent that the project does not
have is refused before anything is created.

A worker hired as a role agent keeps it when you type in its tab. Desktop's
chat box can't show a subagent, so it says **Build** there and switches the
worker to Build before your message. OpenCrew switches it back before the
message runs, so the reply still comes from the role agent. The same goes for
any other subagent a worker was hired as. To see a role agent's name in that
chip, set its `mode` to `all`: it then shows in the Build/Plan picker too.

## Tool-loop guard

A worker on a small model can get stuck repeating the same tool call. It is
busy, not idle, so the [stall watch](workers.md) never fires, and every
repeat re-reads the worker's whole context.

OpenCrew watches every session for the same tool call with the same arguments
returning the same result:

- From the 3rd identical result in a row, the tool output ends with a short
  `[opencrew]` notice telling the model to change approach.
- After the 5th, the next identical `read`, `grep`, `glob` or `list` call is
  refused. Other tools only get the notice.
- A call that returns something new, such as a file that changed, starts the
  count again.

Set the plugin option `loopGuard` to `false` to turn it off. It needs an
OpenCode version with tool hooks; on older versions it does nothing.

## Replacing oh-my-opencode-slim

oh-my-opencode-slim's specialists run on OpenCode's native subagents, which
stay when you remove it. The role agents cover its explorer, fixer and oracle
roles, and the loop guard covers its tool-loop guard. While both are
installed:

- Hiring without an `agent` works: plain workers run as `build`, which it
  leaves in place.
- Its Orchestrator becomes the default agent and has its own delegation rules.
  Start manager sessions on `build`, or set `"setDefaultAgent": false`.
- Both plugins warn about tool loops. Turn one guard off: `loopGuard: false`
  here, or `"disabled_hooks": ["tool-loop-guard"]` there.
- Its `context7` and `gh_grep` MCP servers can be added to `mcp` in
  `opencode.json` directly, and any of its skills you use can be copied into
  `~/.config/opencode/skills/`.

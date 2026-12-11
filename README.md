# OpenCrew

OpenCrew is an OpenCode plugin that lets sessions message each other and lets a manager session hire persistent worker sessions, assign tracked work to them, and collect their results.

This repository builds the plugin. The repository itself is **not** a plugin directory. Do not add it directly to OpenCode's plugin configuration.

## Install

Close OpenCode, then run:

```powershell
npx opencrew install
```

From a clone of this repository, `node scripts/install.mjs` does the same with the code in the clone. Either way it builds the plugin, installs it with the `opencrew-manager` skill into your OpenCode profile, adds it to `opencode.json`, and backs up anything it replaces. The same command upgrades an existing install, including one made under the earlier `opencode-session-link` name, and keeps your mailbox. See [installing OpenCrew](docs/install.md) for details, `status`, `uninstall` and turning review runs on.

## What it does

OpenCrew provides persistent worker sessions, manager-only worker controls, tracked assignments, goals, a work queue with schedules, dollar budgets (see [goals, queue, schedules and budgets](docs/opencrew-organization.md)), async reply collection, and a live Desktop panel to watch and direct the crew (see [the OpenCrew panel](docs/opencrew-panel.md)). The plugin ID is `opencrew` and its tools use `opencrew_*` names. Installs made under the earlier `opencode-session-link` name can upgrade in place: see [upgrading from opencode-session-link](docs/opencrew-rename-upgrade.md).

To only build the package, run `node scripts/build-opencrew.mjs <new-output-directory>`. See the [coordination contract](docs/opencrew-protocol.md). The standalone `skills/opencrew-manager` directory is usable without other skills.

## Keeping token costs down

Each model call re-reads the session's whole context, so cost grows with context size times the number of turns. Every OpenCrew message, assignment or report also starts a turn in the session that receives it. Two settings help most:

- Keep manager sessions small. A manager that reads files and runs long shell commands itself pays for that context again on every worker report. The bundled skill tells managers to delegate that work.
- Shed context earlier. Context managers usually act at a share of the model's context window, which on a large-window model can mean several hundred thousand tokens per call before anything is dropped. Lower the threshold:
  - With OpenCode's built-in compaction, a larger `compaction.buffer` in `opencode.json` starts compaction sooner. For example, `"buffer": "75%"` compacts once a quarter of the window is used. See OpenCode's [compaction settings](https://opencode.ai/docs/compaction/).
  - With [Magic Context](https://github.com/cortexkit/magic-context), which replaces built-in compaction, set `execute_threshold_tokens` in `magic-context.jsonc`, for example `{ "default": 150000 }`. Queued `ctx_reduce` drops wait for that threshold or a cache expiry, so in a long tool loop they otherwise wait until the percentage threshold (65% by default) is reached.

  Each time context is shed, the prompt cache is rebuilt once, and summaries cost a model call. Pick the lowest cap at which those stay rare compared with ordinary turns.

## Requirements and tests

Node.js 24.20.0 or newer. No npm dependencies or install scripts.

```powershell
npm test
npm run test:coverage
```

Tests use only synthetic local fixtures under a unique directory in the per-user temp folder. A few native-harness tests need Windows and are skipped or fail elsewhere.

## License

MIT

# OpenCrew

OpenCrew is an OpenCode plugin that lets sessions message each other and lets a manager session hire persistent worker sessions, assign tracked work to them, and collect their results.

This repository builds the plugin. The repository itself is **not** a plugin directory. Do not add it directly to OpenCode's plugin configuration.

## What it does

OpenCrew provides persistent worker sessions, manager-only worker controls, tracked assignments, async reply collection, and a read-only Desktop panel. Its plugin ID and tools keep the original `opencode-session-link` and `session_link_*` names for compatibility with existing installs, and some docs still use the earlier working name, Session Crew.

Build a release with `node scripts/build-session-crew.mjs <new-output-directory>`. See [package and skill installation](docs/session-crew-package.md) and the [coordination contract](docs/session-crew-protocol.md). The standalone `skills/session-link-manager` directory is usable without other skills.

## Keeping token costs down

Each model call re-reads the session's whole context, so cost grows with context size times the number of turns. Every OpenCrew message, assignment or report also starts a turn in the session that receives it. Two settings help most:

- Keep manager sessions small. A manager that reads files and runs long shell commands itself pays for that context again on every worker report. The bundled skill tells managers to delegate that work.
- Compact earlier. OpenCode compacts automatically only when a conversation nears the model's context limit, which on large-window models can mean several hundred thousand tokens per call. A larger `compaction.buffer` in `opencode.json` starts compaction sooner, at the cost of a lossy summary. For example, `"buffer": "75%"` compacts once a quarter of the window is used. See OpenCode's [compaction settings](https://opencode.ai/docs/compaction/).

## Requirements and tests

Node.js 24.20.0 or newer. No npm dependencies or install scripts.

```powershell
npm test
npm run test:coverage
```

Tests use only synthetic local fixtures under a unique directory in the per-user temp folder. Some install, release and supervision tests exercise Windows-only paths and are expected to fail or skip elsewhere.

## License

MIT

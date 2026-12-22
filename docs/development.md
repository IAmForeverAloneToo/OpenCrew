# Development

OpenCrew has no npm dependencies and no install scripts. You need Node.js
24.20 or newer.

## Repository layout

| Path | What it holds |
| --- | --- |
| `src/messaging/` | The plugin. `server.js` is the entry point and tool registry; `assignments.js`, `requests.js`, `organization.js`, `crew-notes.js`, `crew-runs.js` and friends each own one area. `crew-panel.js` and `gui-experimental.cjs` are the Desktop panel. |
| `skills/opencrew-manager/` | The manager skill and its reference files, installed next to the plugin. |
| `skills/opencrew-messaging/` | The messaging skill, installed next to the plugin. |
| `agents/` | The role agents (explorer, fixer, reviewer), installed into the OpenCode agents folder. |
| `scripts/install.mjs` | The installer (`install`, `status`, `uninstall`, `runs`). |
| `scripts/build-opencrew.mjs` | Builds the plugin folder without installing it. |
| `scripts/verify-*.mjs` | Checks against a real OpenCode host (see below). |
| `bench/` | The benchmark: jobs, the runner and its metrics. See [benchmark](benchmark.md). |
| `test/messaging/` | The test suite. `e2e-host.js` is a simulated OpenCode host used by the end-to-end tests. |
| `docs/` | These docs. `docs/plugin-readme.md` becomes the README inside the built plugin folder. |

## Tests

```sh
npm test
npm run test:coverage
```

`npm test` runs every `*.test.js` and `*.test.mjs` file under `test/` and
`scripts/`. Tests use only synthetic fixtures in a unique folder under the
system temp directory, never a real mailbox or OpenCode profile.

| Area | Covered by |
| --- | --- |
| Hire, assign, report and review loop | `hire-assign-e2e`, `loop-gaps-e2e`, `assignments`, `manager-controls` |
| Goals, queue, schedules and budgets | `organization-e2e` |
| Keep going until the job is done | `checklist-e2e` |
| Messaging and fan-out requests | `requests`, `message-envelopes`, `delivery`, `mailbox-retention` |
| Panel | `crew-live-panel`, `crew-panel`, `crew-panel-gui`, `crew-board*` |
| Review runs and supervision | `crew-run*`, `crew-runs`, `run-supervisor`, `supervision-*` |
| Install, upgrade and the rename | `install`, `build-opencrew`, `crew-upgrade`, `opencrew-rename-compat` |
| Manager skill | `manager-skill` |
| Benchmark jobs, metrics and answer checks | `bench` |

`install.test.js` builds and installs a package into a fake home folder, edits
its config, upgrades from `opencode-session-link`, and runs the hire, assign
and report loop from the installed copy on its own default mailbox.

## Building

```sh
node scripts/build-opencrew.mjs <new-output-directory>
```

The output folder must not exist yet. The build writes the plugin with an
`opencrew-manifest.json` that lists every file's hash; OpenCrew checks it at
startup and refuses to run from a changed or half-copied folder. A new module
in `src/messaging/` must be added to `CORE_MODULES` in the build script, or
the build stops.

`--core-only` builds without the Desktop panel. `--supervision-stage` builds
the development supervisor described in
[supervision](reference/supervision.md).

## Checks against a real OpenCode host

A source test or a build is never proof that the plugin loaded in OpenCode.
These scripts check a built plugin against a real host. They need the OpenCode
2.2.5 CLI or Desktop, marked temp fixture folders and model credentials, and
were written for Windows.

| Script | What it checks |
| --- | --- |
| `scripts/verify-opencrew-stage.mjs <artifact>/dist/index.js` | Tool registration, mail routing, stable native message IDs and retries on a controlled host |
| `scripts/verify-opencrew-controls.mjs <gate> <artifact> --stage` | Standalone hire, manager checks, scope and retirement without deleting transcripts |
| `scripts/verify-worker-model-native.mjs <stage-root> --stage` | Model and effort selection at hire and after a switch |
| `scripts/verify-opencrew-runs.mjs` | A full review run in the Desktop host |

The staged copy uses its own mailbox and tool namespace. Incoming transcripts
are matched to their exact synthetic prompt. Test sessions are archived, not
deleted, and only after their identity and fixture location are checked. The
scripts remove only their own temporary config entries.

## Rules worth knowing

- Files listed in `.gitattributes` as `-text` are copied into the build byte
  for byte. Keep their line endings as they are.
- Every OpenCode window on the machine shares one mailbox, so plugin code
  must cope with another window writing at the same time.
- Old names from `opencode-session-link` are recognised only through
  `src/messaging/legacy-names.js`. See [upgrading](upgrading.md).

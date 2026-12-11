# OpenCrew

OpenCrew adds persistent worker sessions and coordination tools to OpenCode.
It does not depend on OMO, Magic Context, or any particular model provider.
Hired workers are ordinary top-level sessions that you can open and message.
The plugin ID is `opencrew`; the tools use `opencrew_*`. To move an install
made under the earlier `opencode-session-link` name, follow
`docs/opencrew-rename-upgrade.md` in the source repository.

## 0.4 development qualification only

Do not add this package to a normal OpenCode configuration or replace an
installed 0.3.x release. This build uses mailbox schema 2 for run records. The
schema-1 installer refuses it; the plugin bootstrap also refuses the normal
mailbox and requires a separate synthetic directory under the approved temp
root. Copying code or rolling back code is not a database rollback. A supported
live upgrade and rollback path is a separate gate.

Keep the `opencrew-manifest.json` with all of the package files. The real
Desktop qualifies staged synthetic sessions through the repository harness; a
successful build or unit test is not an install approval. OpenCrew does
not automatically delete mail, conversation turns, assignments or answers.

## Open the panel and skill

In OpenCode Desktop, open a manager session. Choose **OpenCrew** from the
side-panel menu or command palette. **Attention** shows work that needs a
decision or has a problem. **Active assignments** shows current work, **Runs**
shows author and review steps, and **Workers** shows the roster. Select **Open**
to navigate to the exact worker tab. The panel cannot assign work, change
models, advance a run or approve anything. It uses the local OpenCode API trust
boundary, not a separate login, and does not expose task bodies or reports.

Use `opencrew_run_start` to prepare a three-worker review run without
sending messages. Use `opencrew_run` to read or explicitly advance it,
and `opencrew_runs` to find past runs. A run with uncertain admission
needs attention and is not replayed. Ready for decision is not acceptance.

New run work starts paused. The source-only `scripts/opencrew-run-mode.mjs`
operator command can read, pause, or resume an exact synthetic mailbox. Pause
keeps the current database and blocks new run work, not assignments already
committed. It is not a schema downgrade or a way to install this package.

Load the `opencrew-manager` skill when coordinating workers, or refer to
the packaged `skills/opencrew-manager/SKILL.md` directly. It does not load
any other skill.

## Build from development source

Once the panel and skill sources are present, run
`node scripts/build-opencrew.mjs <new-output-directory>` in the source
repository. Before then, only `--core-only` builds are available for synthetic
qualification. This copies source bytes and writes a SHA-256 file manifest. It does
not change the installed plugin, config, or mailbox. Qualify the release on
the real desktop host with synthetic sessions before installing it. Local test
results by themselves do not establish host compatibility.

## Boundaries

Worker ownership applies to OpenCrew tools, not an operating system sandbox.
Peer mail is coordination, not a repository for evidence, credentials, or
retention-controlled records. Inbox admission, worker reports and accepted work
are different states. None proves an investigation finding or authorizes
changes to a live system.

By default, a session can hire only for itself. A trusted operator can set
`hireDelegations` in the plugin entry's options. Each entry requires the exact
`caller`, `manager`, and target `projectID`. No wildcards or identities from
mission text are accepted. The worker keeps restrictive native rules read from
the caller, manager, and selected worker's configured agent at hire time. Rules
aren't a sandbox or continuously synced.

Bare model IDs resolve only if they identify exactly one model provider in the
worker's location. Use `providerID/modelID` to disambiguate. The same rules
apply regardless of which providers are installed.

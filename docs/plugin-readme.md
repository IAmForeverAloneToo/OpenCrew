# OpenCrew

OpenCrew adds persistent worker sessions and coordination tools to OpenCode.
It does not depend on OMO, Magic Context, or any particular model provider.
Hired workers are ordinary top-level sessions that you can open and message.
The plugin ID is `opencrew`; the tools use `opencrew_*`.

## Install

This folder is a built plugin. Install, upgrade and remove it with
`node scripts/install.mjs` in a clone of the OpenCrew repository rather than
by copying it by hand. The installer also copies the `opencrew-manager`
and `opencrew-messaging` skills and the role agents in `agents/`, updates `opencode.json`, and keeps a backup of everything it replaces.
See `docs/install.md` in the repository.

Keep `opencrew-manifest.json` with the package files. OpenCrew checks every
packaged file against it when OpenCode starts and refuses to run from a
changed or half-copied folder. It then uses the default mailbox in
`~/.local/share/opencode/opencrew` (or an existing `session-link` mailbox
from an earlier install, or `OPENCREW_DATA_DIR`). Delivered or failed mail,
finished conversations and ask answers older than `retentionDays` (default
30) are deleted; workers and assignments are kept.

## Open the panel and skill

In OpenCode Desktop, open a manager session. Choose **OpenCrew** from the
side-panel menu or command palette (**OpenCrew: open panel**). It shows one
card per worker, with workers that need a decision listed first under
**Needs you**, and a **Runs** tab. It refreshes on its own, and its buttons
hire, assign, review, retry, reassign, stop and fire, the same as the
matching `opencrew_*` tools. The panel uses the local OpenCode API trust
boundary, not a separate login.

Load the `opencrew-manager` skill when coordinating workers, and the
`opencrew-messaging` skill before messaging another session. Neither loads
another skill. Each session's tools are settled at its first call from
what it is (worker, lead or other session); the `toolVisibility` option
`"lean"` adds tools as they are needed and `"all"` offers every tool to every
session.

## Review runs

Use `opencrew_run_start` to prepare a three-worker review run without
sending messages. Use `opencrew_run` to read or explicitly advance it,
and `opencrew_runs` to find past runs. A run with uncertain admission
needs attention and is not replayed. Ready for decision is not acceptance.

New run work starts paused. `node scripts/install.mjs runs resume` turns
it on and `runs pause` stops new run work, not assignments already committed.

## Boundaries

Worker ownership applies to OpenCrew tools, not an operating system sandbox.
Peer mail is coordination, not a repository for evidence, credentials, or
retention-controlled records. Inbox admission, worker reports and accepted work
are different states.

By default, a session can hire only for itself. A trusted operator can set
`hireDelegations` in the plugin entry's options. Each entry requires the exact
`caller`, `manager`, and target `projectID`. No wildcards or identities from
mission text are accepted. The worker keeps restrictive native rules read from
the caller, manager, and selected worker's configured agent at hire time. Rules
aren't a sandbox or continuously synced.

Bare model IDs resolve only if they identify exactly one model provider in the
worker's location. Use `providerID/modelID` to disambiguate. The same rules
apply regardless of which providers are installed.

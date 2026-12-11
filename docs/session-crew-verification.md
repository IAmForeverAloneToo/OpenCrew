# Session Crew verification

The development repo, installable Session Crew artifact and installed plugin
are separate. A source test or archive build is never proof that the plugin
loaded in OpenCode. No verification uses real user data, live source systems,
or credentials beyond the normally configured model provider for synthetic
native tool calls.

## Repeatable checks

| Check | What it establishes |
| --- | --- |
| `npm test` | Manager-only actions and before/after state, scoped discovery, packet correlation, tracked work revisions, retry, stale reports, report authority, reply pagination, the panel renderer and its read-only RPC contract |
| `scripts/verify-session-link-stage.mjs <artifact>/dist/index.js 18` | Actual built plugin tool registration, legacy mail routing, stable native message IDs and retry behavior on a controlled host |
| `scripts/verify-session-crew-controls.mjs <gate> <artifact> --stage` | Actual desktop host: standalone hire, manager checks, scope and retirement without transcript deletion |
| `scripts/verify-session-crew-release.mjs <gate> <artifact> --stage` | Actual desktop host: durable worker report and review protocol, exact multipart results, packaged GUI bundle and read-only RPC with a location boundary |
| Repeat the native release script with `--installed` | The installed files, not just a staged copy, load on the paired host and exercise those same checks |

Native scripts on this machine require the paired Windows OpenCode 2.2.5 CLI,
explicitly marked temp fixture folders and available model credentials. The
namespace and mailbox of the staged copy are isolated. Incoming transcripts are
matched to their exact synthetic prompt, not to the latest transcript turn.
Sessions are archived only after verifying their identity and fixture location.
The scripts remove only their own temporary config entries.

## Upgrade and scope

- A package contains no personal skill dependency.
- The synthetic upgrade regression adds tracked tables while preserving exact
  retained legacy worker, mail, conversation and turn rows. New assignment and
  async results do not depend on an unpruned legacy mail record. The established
  legacy mailbox retention policy is not an evidence or transcript policy.
- No existing native child is detached or moved. Ownership is the plugin
  worker ledger; a worker's ability to report or accept an assignment is tested
  separately from its native busy/idle state.
- The panel's GUI bundle and RPC are verifiable on the native host. Simulated
  rendering and tab navigation tests do not substitute for observing the
  panel in a real desktop window.

## Paging while replies arrive

Version 0.2.0 could silently skip a late part whose declared index preceded a
page cursor. The part remained in SQLite. Version 0.2.1 binds each continuation
to the number of immutable parts seen in the same read snapshot as that page.
If the count changes, or the caller supplies an old cursor, collect from page
one again. Nothing is resent, no part is removed, and the ordering remains
recipient then declared part number. The native release script exercises
this with an actual out-of-order multipart reply, a second recipient, and
  collection before and after the late part.

## Audit fixes in 0.3.0

- Exact Windows 2.2.5 staged package passed 24 checks. `native-89ca032d.json`
  binds that result and successful cleanup to manifest SHA-256
  `2d8a337730e4c390eeebf8033a3d08d334540e9153a0e1891507c521c1170bd5`.
  A fresh rebuild matched that manifest. Installed 0.2.1 passed read-only
  upgrade preflight without changes to its plugin files or standalone skill.
- The full source suite passed 490 tests, with one Windows privilege skip.
  Installer tests include a real built package, simulated interrupted swaps,
  drifted standalone skill, and a damaged backup refused before any restore.
  Native activation after an installed upgrade is a distinct check.
- The native panel test checks the served bundle and read-only RPC. Checkbox
  refresh, stale-response handling, and search cost are covered by synthetic
  panel tests, not by an observed Desktop window.

## Panel location routing in 0.3.1

The installed 0.3.0 panel opened in the Desktop window but failed when its
default RPC location differed from the current tab's project. A request with
no location reproduced the user's `unavailable` error; the same request
against the tab's actual location returned the expected workers. The server
location check was correct and is unchanged.

The renderer now uses the tab's own server client and the Promise RPC
method's second argument to send the tab's location. Unknown location awaits
Refresh rather than guessing. Switching scope invalidates old page cursors,
responses, and open-worker buttons. The release gate now evaluates the hosted
bundle and sends its exact renderer-issued scope through the real Desktop
RPC. That test uses a stand-in DOM; visual UI confirmation remains separate.

Installed 0.3.1 passed 24/24 on the paired Desktop. Windows UI Automation
confirmed the real panel showed the known worker row and its Open button.

## Background selections and the Desktop model picker

At OpenCode v2.2.5, background execution resolves the durable session pin,
otherwise the agent selection and workspace default (`core/src/session/runner/model.ts:77-98`).
The Desktop prompt composer first uses its local draft and filters subagent-only
and hidden agents (`app/src/providers/models/selection.tsx:95-99,160-166,277-315`).
If the composer falls back to another agent, it ignores the saved pin of the
other agent. Sending from the composer can persist its own agent/model before
prompt admission (`app/src/composer/submit.ts:596-628`). Opening a tab alone is
not evidence that a worker's background pin was changed.

The model-panel update labels configured background selections explicitly and
shows a known agent/project default instead of just `unpinned`. Variant `default`
does not report the provider's effective reasoning budget. Neither view
changes agent permissions or reads unsent composer drafts. Diagnostics and the
panel use allowlisted model identity/variant metadata only; model catalog
settings, provider headers and raw errors must not be displayed or logged.

The underlying Desktop fix is a separate source patch,
`patches/opencode-v2.2.5-standalone-composer-agent.patch`. It preserves only the
exact assigned, non-hidden agent in its existing root session's picker. It
does not promote other subagents, change permissions, or overwrite a user's
explicit unsent draft. `scripts/verify-opencode-composer-agent.mjs` extracts
the model precedence expressions from the pinned renderer and exercises the
original mismatch and corrected selection. This is an offline source test;
no patched Electron app has been built, run, or installed yet.

# OpenCrew run and assignment panel design

> The live crew view and panel actions are described in
> [the OpenCrew panel](opencrew-panel.md). This page covers the original
> read-only views and their RPC methods, which are unchanged.

## Display scope

Keep the existing roster. Add **Attention**, **Active assignments**, and
**Runs** views with exact assignment, attempt, worker, and run identifiers.
The panel only reads metadata or navigates to an exact worker tab. It cannot
start, advance, replace, close, review, or approve anything. The RPC has no
caller identity; manager ID is a display selector, not authority. Reuse the
tab-location guard and do not depend on role names or working directories as
authorization.

Open and refresh through the tab's own server client and explicitly scoped
RPC options. Reset cursors when changing tabs, server, location, or view.
Ignore older responses from a prior scope or filter. Render all returned text
as inert text. Never return role or title text, the work brief, assignment or
report bodies, review comments, raw errors, or model provider settings.

## Assignment metadata

Use the exact current assignment attempt, its matching outbox entry, and the
manager's own verified same-project worker. Active includes open, picked up,
blocked, submitted, and changes requested. The Attention view highlights
blocked, changes requested, failed or unconfirmed delivery, and submitted awaiting review.
Admitted is only admission. Show missing worker/session/attempt/outbox state
as unknown when visibility can still be established, not as idle, running or
completed. The regular roster display remains available independently.

Use bounded server-side filtering and keyset paging with an immutable sort
key. A cursor is bound to the display manager and filter. Clearing a filter
or Refresh starts a new page traversal. An empty page with a continuation
is not a negative result. Results from separate requests are not one frozen
snapshot; a state change between calls can change membership of the view.

## Runs

Use the controller's read-only `readRuns`/`readRun` projections. The panel
requests at most ten run rows per page; underlying ready proof verification
must not be skipped to produce a faster apparent success result. Show author
and review slots, their exact current attempts, and the run's attention or
ready state. Display work/admission as last observed by the run, not live
worker execution. Ready for decision is not accepted work or human approval.
A historical or unresolved attempt must never be displayed as completed.

## Native verification

Use staged synthetic workers only. Qualify roster compatibility and panel
reads through the actual hosted renderer and correctly routed native RPC.
Reach a real Desktop-hosted 3-author/3-review run with one stalled author;
close and explicitly replace the exact attempt, preserve late old text without
advancing the replacement, and verify no distinct dispatch key was sent twice.
Exercise partial/stale/outsider reads and confirm no body leaks into the panel.
Qualify crash/reopen separately with real child processes and SQLite receipts.
A host plugin reload is not a full Desktop restart. Report the actual
Electron window observation separately from the stand-in DOM checks.

Run `scripts/verify-opencrew-runs.mjs` and
`scripts/verify-opencrew-release.mjs` as separate native jobs with separate
deadlines. Keep the manifest digest the same for both. An append-only
`native-*.progress.jsonl` records fixture ownership and checks already observed
if the host stops the job before cleanup. It is not a passing receipt. Only
the final `native-*.json` with all checks, `complete: true`, and no cleanup
errors qualifies that suite. On interruption, corroborate each fixture's exact
native ID, title and directory before archiving it and removing only its own
temporary plugin configuration. Retain the original fixture history.

The harness sends each test prompt once. It separately bounds waiting for
that exact prompt to enter the transcript, the requested tool to finish, and
the first idle event. A terminal tool call is not itself a pass. The verifier
continues checking the exact inputs, number of calls and persisted outcome.
Teardown waits for its worker to go idle before retiring it. A slow test must
not make a valid in-flight report stale by retiring the worker first.

The experimental run package uses mailbox schema 2. It can initialize or
migrate synthetic copies of earlier mailboxes, but is not a live upgrade.
The qualified schema-1 installer refuses it, and the native harness will
not run its installed-mode test against the live mailbox. Runtime startup
also rejects non-fixture mailbox directories before opening the database.
Production migration, recovery and rollback need their own approved gate.

### Initial 0.4 development qualification

On Windows OpenCode Desktop 2.2.5, manifest SHA-256
`0cf314614a3c04db2616bb898ffe4745ac56a340b055dd729f405a2a631114fd`
passed 11 workflow checks (`native-6GL7WR/native-23a9de4b.json`) and 24
compatibility checks (`native-e8vBvD/native-3eade917.json`) under the same
Desktop host. Both fixtures were archived with transcripts retained and their
temporary plugins unloaded. The run fixture contains seven distinct dispatch
keys (three original authors, one replacement, three reviews), three distinct
reviewed source reports, and one unapplied late report from the closed attempt.
The interrupted compatibility run does not count toward the result.

The source suite passed 592 tests with one Windows symlink privilege skip.
The native check exercised the hosted bundle with a stand-in DOM and real
location-scoped RPC. It did not observe the actual 0.4 side panel window or
restart the Desktop app. Separate child-process tests cover crash and reopen.
The installed 0.3.1 plugin is not part of this result and was not upgraded.

The later run-pause build also has a separate bundled service restart check:
`scripts/verify-opencrew-isolated-service.mjs <gate> <package> <digest>`.
It launches the paired 2.2.5 CLI with its own home, config, database and private
loopback port. It loads the exact package without stage-source rewrites,
matches the served GUI digest, flips the mode and checks that the exact saved
pause survives a new service PID. It checks that the live config and service
registration bytes are unchanged and stops only its own processes. Without
`--desktop-window` it does not launch Electron.

To exercise the actual window, add `--desktop-window` after approving the
separate graphical launch. It uses a disposable profile and the same private
service, not the running Desktop. Packaged OpenCode re-registers its existing
protocol handler on launch. The test starts only synthetic sessions, sends no
mail, and takes one screenshot on each side of restarting both the isolated
app and its service.

The real window exposed a bug missed by the earlier staged run: the run list
accepted the overall `prepared` status but rejected `prepared` steps, hiding
all three bindings and showing Attention. The engine-to-panel regression
uses real prepared steps and reproduces the bug on the old allowlist. The
corrected manifest SHA-256 is
`987d5b25a143b50d7b76ca0edb7ca04282f9e06594b84e6b1d29a0b0759680e7`.
`isolated-service-proof-UpSjTg/isolated-service-proof.json` records the fixed
panel in two actual Desktop processes and two service processes. Both
screenshots show the same prepared run with all three steps and Open buttons;
the fixture brief is absent and the saved pause did not change. The original
Desktop and service PIDs remained alive. This is not a live upgrade.

The corrected package also passed all 16 staged workflow checks
(`native-svSyEa/native-52e7ee95.json`) and all 24 staged compatibility checks
(`native-Lsh3RK/native-85362083.json`) on the paired 2.2.5 host. The same
manifest digest is in both receipts. Independently verified the 13 fixture
sessions were archived, their transcripts retained, and both staged plugins
unloaded. The completed workflow fixture has seven distinct dispatch keys,
three distinct source reports bound to cross-reviews, and one unapplied late
report from the closed attempt. The timed-out compatibility fixture does not
count toward the passing result. The exact source suite passed 602 tests with
one Windows symlink privilege skip.

### Rollback boundary

A synthetic rehearsal ran the exact 0.3.1 and 0.4 development packages against
the same fixture. Migration preserved all 16 existing tables and added the
three run tables without redelivering the existing assignment. After creating
four more assignments and one run, 0.3.1 refused to open the schema-2 mailbox.
It opened the old snapshot on a separate path, but that snapshot lacked those
new records. Reopening the unchanged schema-2 fixture with the 0.4 code
preserved all five assignments and did not resend them.

Do not restore a pre-upgrade snapshot over a mailbox that has taken new work.
The staged run-pause mode preserves the current mailbox and blocks new run
work without resending it. It does not revoke previously committed work. The
rehearsal and pause tests do not qualify a live downgrade, migration or
installer; production activation requires its own supported procedure.
See [mailbox cutover and recovery](opencrew-mailbox-migration.md) for the
separate isolated rehearsal of that procedure and the deployment boundary.

## Phase 2 wire contract

Add two read methods under the existing `opencrew.crew-panel`
RPC ID. Keep `crewState` and its output shape for the existing roster.

| Method | Input | Success |
| --- | --- | --- |
| `crewWorkPage` | `{manager,view?,limit?,cursor?}`. `view` is `attention` (default) or `active`. Limit 1–50, default 25. | `{status:"ok", view, rows, nextCursor, notes}` |
| `crewRunPage` | `{manager,limit?,cursor?}`. Limit 1–10, default 10. | `{status:"ok", runs, nextCursor, notes}` |

Strictly recheck input on the server. Both methods use the same unavailable
reply as `crewState` for an unknown/cross-location manager. Use the existing
structured error shape for invalid input and generic unavailable errors.

An assignment row is `{assignmentID,attemptID,workerID,workerName,workerState,
assignmentState,workState,admissionState,updatedAt,reason}`. No last_error,
titles, roles, bodies, review text, evidence or provider fields. Unknown
work/admission is `null`, native `workerState` can be `unknown`. An
attention `reason` is `failed_delivery`, `blocked`, `changes_requested`,
`awaiting_review`, or `unconfirmed_delivery`; otherwise `null`. Unconfirmed
means missing/unverified admission record, not an ordinary known pending
queue entry. Filter/sort server-side with bounded searches; rows without a
verified worker in the manager's project are omitted with bounded generic
notes and an honest continuation if applicable. Known retired workers with
unfinished work remain visible if their project matches.

A run row is `{runID,status,createdAt,updatedAt,steps}`. A step is
`{phase,slot,worker,output,generation,state,assignmentID,attemptID,workState,
admissionState,updatedAt}`. Display only current slots. If a step's worker
is outside scope or cannot be verified, expose the manager's run ID with
`status:"attention"` and empty steps, not its worker IDs or output labels.
The native worker tab button is navigation only.

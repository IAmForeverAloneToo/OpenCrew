# Review runs

A review run is a fixed cross-review of 2 to 6 workers' text: each worker
writes an output, then each reviews another's. It is local coordination, not a
human approval mechanism. Runs have no daemon, no automatic retry and no
cross-project work. They start paused on a new mailbox; see
[review runs](../install.md#review-runs) in the install guide to turn them on.

## Interfaces

- `makeCrewRuns({db, assignmentAdapter})` (src/messaging/crew-runs.js) returns
  `tools`, and `readRuns({manager,limit?,cursor?})`, `readRun({manager,runID})`.
  The latter are synchronous, bounded projections for an already scoped read
  adapter, never dispatching or mutating. Result contains no brief/report text.
- `opencrew_run_start({brief,workers:[{worker,output}],idempotency_key})`
  prepares a run without sending messages. 2 to 6 distinct full worker
  IDs and distinct single-line output labels; brief 10,000 characters. Key
  required, 1..120 chars, and scoped to authenticated host session. Reuse with
  identical payload returns the same run; different payload refuses. Verify
  caller and workers via the adapter; no writes on rejected create.
- `opencrew_run({run_id, action?, slot?, worker?, attempt_id?})`: read by
  default; manager explicitly requests `advance`, or `replace` one author slot
  (slot is 1 to the number of workers; exact old `attempt_id`; new exact `worker` ID). Replace
  only a closed current author attempt before any review binding exists.
  No implicit sends from replace. Do not interrupt native work. Replacement
  distinct from current authors; immutable history for the old binding. Use
  `opencrew_assignment` for full bodies and explicit generic review/close.
- `opencrew_runs({limit?,cursor?})`: manager-only metadata list, no body
  text, bounded scope-keyset paging. Every tool uses host `call.sessionID`.

## Assignment adapter (existing authoritative work ledger)

`createAssignmentTools(...)` adds `runAdapter`, not a standalone tool:

- `async checkWorkers({manager,workers})`: all exact owned active full IDs in
  the manager's current native project. Reject duplicates, archived/unknown,
  wrong project, and ledger drift after awaits. Ordinary generic assign is
  unchanged. `async submit({manager,worker,key,text})`: invoke the same
  assignment/outbox transaction with `idempotency_source='run'` in a private
  code path. Check ownership/project again. Do not route through an LLM or fake
  a user prompt. `key` is `run_` + opaque run ID/slot/phase/generation derived
  by the engine; it is never supplied by the tool caller. A generic assign
  with the same text/key cannot impersonate a run receipt. Return value isn't
  a completion receipt. Generic `retry_of` on a run-generated attempt refuses
  without mutation (use run recovery); generic reports/close/review still work.
- `lookup({manager,worker,key, includeSubmission=false})`: synchronous, null
  when absent; same exact reserved key + owner + worker (mismatch throws).
  Return `{assignmentID, attemptID, currentAttemptID, status, workState,
  admissionState, updatedAt, submission?}`. `status` is assignment status;
  `workState` is actual attempt state; `admissionState` is native inbox ledger
  state, not worker state. Only if requested, `submission` is either null or
  `{reportID,text,createdAt}` for exact applied nonempty submitted body. No
  parsing tool receipts or harvesting latest assistant text. Supply null for
  missing/invalid proof, don't invent content. A current proof must satisfy
  `attemptID===currentAttemptID`, status `submitted|accepted|reviewed`, and
  `submission` exists. Report bodies and authority remain in the assignment
  ledger; the run can pin the report ID and digest for revalidation.

## Durable steps and projections

Persist immutable unique dispatch claims before any `submit` await. Use the
assignment transaction as the receipt; a claim without a receipt is **needs
attention**, never auto-replayed. A repeated advance with a persisted receipt
does not call submit again. A concurrent advance can't take the same claim.
Stop broader dispatch when a submitted set is uncertain or assignment fails;
report blocked, closed, proof unavailable and legacy attempt mismatch honestly.
Presence of a durable receipt is not evidence of delivery, read, or output.
An ambiguous review claim cannot be replaced in this slice. It remains visible
for a manager to reconcile or abandon; the controller cannot safely replay an
unknown outcome. Author replacement is refused once review bindings exist, even
before their delivery. No original attempt is erased.

## Pause without restoring an old mailbox

New run work starts paused. On an installed OpenCrew, change it with the
installer (this is not an agent tool or panel action):

```text
node scripts/install.mjs runs status
node scripts/install.mjs runs resume
node scripts/install.mjs runs pause
```

For a synthetic development mailbox, point the development script at
the existing mailbox directory, not a database file:

```text
node scripts/opencrew-run-mode.mjs status --stage-mailbox <absolute-fixture-directory>
node scripts/opencrew-run-mode.mjs pause --stage-mailbox <absolute-fixture-directory>
node scripts/opencrew-run-mode.mjs resume --stage-mailbox <absolute-fixture-directory>
```

An actual mode transition changes the saved epoch. New starts, advances and
replacements require an active epoch; new author and reviewer assignment
transactions recheck that exact epoch after host lookups. This applies across
plugin locations sharing the mailbox. A call from before a pause cannot issue
new work after resume. A repeat of the same desired mode does not change the
epoch. Resume only permits future explicit calls; it neither sends nor wakes.

A pause leaves existing runs visible and doesn't cancel a worker or revoke
committed work. Mail committed before the pause can still reach the worker,
and in-flight receipt bookkeeping can finish. Ordinary messaging and manual
assignments, reports, reviews and closures still work. If pause interrupts an
advance after it claims but before it creates the assignment receipt, the
claim remains unresolved and is not automatically retried.

Run pause is a same-mailbox mode, not a schema downgrade. The development
script above only accepts synthetic fixture mailboxes.

## Review proof and read projections

All current author submissions must be exact nonempty immutable report
records, each within a 12,000-character bound, before planning reviews. Review
slot N reviews output N+1 and the last slot reviews output 1, using the current
workers, so no author reviews its own output.
Freeze author attempt ID, report ID and a SHA-256 of its exact UTF-8 submitted
body. Send complete bounded source text as explicitly labelled peer data.
No truncation. Recheck pins before each dispatch and before calling the run
ready. Prove a distinct current reviewer submission for every slot; these only mean
**ready for decision**. The tool never creates a human decision or approves
evidence. Do not include prompt or report bodies in a summary projection.

Read projections: a bounded `readRuns` page has `{runs,nextCursor}`; each run
has `{runID,status,createdAt,updatedAt,steps}`, each step has `{phase,slot,
worker,output,generation,state,assignmentID,attemptID,workState,admissionState,
updatedAt,sourceAttemptID,sourceReportID,sourceSha256}` (null when unavailable,
append-only older bindings are retained, not required in the list). Stable
statuses `prepared|authoring|reviewing|attention|ready_for_decision`. Step
`state` describes its run progress, separate from native delivery and exact
assignment `workState`. Work and admission are the last states observed during
an advance, not necessarily the worker's current state. Use the exact
assignment receipt for current states. `ready_for_decision` is revalidated in
the read snapshot: a changed, missing or stale linked proof projects attention
without writing a new state. Worker runtime comes separately from the existing
scoped roster, never from claims.

The first released run schema pins both author and review proofs. A developer
fixture from a prototype with no pinned review proof can be migrated without
losing rows, but an old `ready` flag is not trusted or backfilled. It remains
in history and projects attention; there is no such supported released
database to upgrade. A locked initialization can be retried when the other
SQLite writer finishes.

Restart qualification uses an isolated SQLite mailbox, real child-process
boundaries and exact durable counts. A staged Desktop plugin tests native
activation/GUI-RPC; it does not restart the current Desktop process.

Runs are advanced by the manager. The unwired automatic supervisor described
in [supervision](supervision.md) only handles three-worker runs.

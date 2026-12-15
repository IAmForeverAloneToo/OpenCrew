# Coordination protocol

The exact contract of OpenCrew's assignment, messaging and request tools. For
a gentler introduction, start with the [README](../../README.md) and the
`opencrew-manager` and `opencrew-messaging` skills. The local mailbox is not
an operating system or account isolation boundary.

Every tool below is registered in every session, but a session's model is
offered only the tools it needs (see
[which tools a session sees](../workers.md#which-tools-a-session-sees)). A
tool that is not offered yet still works when the panel or an older
transcript calls it.

## Assignment control

- `opencrew_assign({worker,text,idempotency_key?,retry_of?})`: an exact
  active worker ID or name owned by the caller. Validate and snapshot all
  fields, reject oversized requests, resolve the native session, recheck
  ownership by its immutable ID, then commit the assignment, attempt and outbox
  entry together. A retry of a tool call returns the prior receipt; a conflicting
  payload for the same key is an error. `retry_of` is an explicit new attempt on
  an existing assignment; it never interrupts work or rewrites a prior attempt.
- `opencrew_assign({worker,text,handoff_of,handoff_reason})`: explicitly
  move a current blocked, stalled or changes-requested generic attempt to a **different**
  active worker owned by the same manager and in the same project. Use the
  replacement's full session ID and the original's exact attempt ID. The reason
  records why it is safe to repeat this work, not human authorization. Do not
  pass `retry_of` or `idempotency_key`; the original attempt is the one-shot key.
  The old closure, new linked assignment, and its outbox commit together. An
  identical replay reads the same receipt and does not admit another message.
  If the original task delivery is still in progress, the handoff refuses.
  Use run recovery for run-owned work. A handoff does not stop the original
  session, cancel an OS process, or revoke already admitted work.
- `opencrew_assignments({worker?,status?,all?,limit?,cursor?})`: find
  assignments by participant without a saved ID. Follow the continuation to
  read all matching rows. The list does not contain task or report bodies.
- `opencrew_assignment({assignment_id,action?})`: the manager or assigned
  worker reads by stable ID with no wake. For more detail, pass `include` as
  `task`, `reports`, `reviews`, or `history`; optionally scope it to an exact
  `attempt_id`. Long histories are paged without truncating individual bodies.
  Only the common manager sees handoff links in the original or replacement
  assignment summary and detail reads. Workers cannot read the other side.
  If `action:"review"`, only the recorded manager may record
  review of a submitted current attempt. Require its exact `attempt_id`. Where
  a trusted adapter links it to a workflow task, only the workflow reports
  actual case review/completion; this tool never approves the task. OpenCrew
  must be useful without the adapter or any other installed skill.
  `changes_requested` requires `text`. In the same transaction it supersedes
  the submitted attempt and creates the next revision for the same worker,
  whose task is the note followed by the task as last assigned, and sends it:
  one wake for the worker and none for the manager. If the worker is fired,
  archived or in another project, nothing is sent and the assignment stays
  `changes_requested` for `handoff_of` or close. A revision the worker has not
  picked up can also be handed off. `accepted` and `reviewed` are finished:
  `opencrew_assignments` with `all:false` leaves them out, and they can be
  closed for bookkeeping.
- `opencrew_assignment({assignment_id,action:"close",attempt_id,text?})`:
  only the manager may close the exact current unfinished attempt. This keeps
  prior reports, reviews, and any native inbox admission. It requests no native
  interruption and does not revoke already-admitted work. A late report is
  retained against the original attempt without changing its state or waking
  the manager. Use `handoff_of` for a current blocked or changes-requested
  generic attempt. For other unfinished work, check whether it can safely be
  repeated before closing it and creating a separate assignment. A submitted
  attempt waits for review and cannot be closed before it.
- `opencrew_fire` closes the fired worker's open, picked-up, blocked and
  changes-requested assignments (not run-owned ones) in the same transaction
  and lists them in its reply. Submitted work stays open for review.
- `opencrew_report({attempt_id,state,text?,idempotency_key?})`: only the
  assigned worker identity can acknowledge or report its attempt. `picked_up`,
  `blocked` and `submitted` are worker assertions, not host evidence.
  `picked_up` is an optional acknowledgement that wakes nobody; a first
  `blocked` or `submitted` report also counts as receipt. `submitted` requires
  text, because that text is what wakes the manager. Late reports stay
  associated with their original attempt; a superseded attempt does not advance
  the current assignment or cause a notification.
- Report batching: a `submitted` report to a manager that is between turns
  and still has other tracked work out (`open`, `picked_up` or
  `changes_requested`) waits up to `reportBatchMs` (its mail row's
  `next_retry_at`). The last report out, a manager turn starting, or the
  work being closed or its worker fired lets it go at once. Reports that
  wait for the same manager go out in one delivery with one message ID;
  if that delivery fails, they all wait for its retry.
  `blocked` reports and notices never wait, and a manager mid-turn gets each
  report at the next step.
- Keep-warm: a manager session that is idle with tracked work out (`open`,
  `picked_up` or `changes_requested`) gets a transient keep-alive request
  (OpenCode's `session.generate`) every four minutes, until `keepWarmMs`
  after its turn ended. It reads the session's prompt cache and leaves no
  history. Instances sharing a mailbox claim each interval in the
  `keep_warm` table, which also counts the requests sent (`sent`), since
  OpenCode leaves them out of the session's cost.
- Stall watch: an attempt can only end with a worker report, so a worker whose
  turn ends without one would otherwise leave its manager waiting forever. The
  delivery poller checks open, non-run attempts of active workers. When the
  task was admitted and the worker has been idle for `stallAfterMs` since the
  admission or its last report, the worker gets one reminder
  (`[opencrew] REMINDER`). If it is idle for `stallAfterMs` again, or the task
  or reminder failed delivery for good, or the worker session is archived or
  has been missing for a whole window, the manager is woken once with
  `[opencrew] STALLED ASSIGNMENT`. A running worker is never reminded, nor one
  waiting on requests it dispatched (for up to three windows) or on tracked
  work it manages. The attempt stays open: a later report still wakes the
  manager, and the manager may `retry_of` or `handoff_of` a stalled attempt
  like a blocked one, or close it. Both steps are outbox rows (`nudge`,
  `stall`) written with their mail in one transaction, so restarts and several
  OpenCode windows on one mailbox never repeat them; no schema change.
- Review watch: a submitted report is the manager session's to review. When
  its delivered report has no review, the manager's turn ended after the
  report reached it, at least `reviewAfterMs` ago, its last turn did not fail,
  and it has no other open, picked-up or changes-requested work that is not
  stalled (that work's report wakes it anyway), the manager is woken once
  with `[opencrew] REVIEW PENDING`, listing every such report. The reminder is
  one mail with a `review_nudge` outbox row per attempt, written in one
  transaction, so each report is reminded about once. A reminder whose
  reports were all reviewed or closed before delivery is not sent. The
  panel's `crewOverview` shows a submitted task with `needs: null` and
  `review: {sentAt, remindedAt, overdue}`; `overdue` (and `needs: "review"`)
  only once the manager's turn after the reminder ended without a review, or
  the report or reminder could not be delivered.
- Model failures: when OpenCode reports that an active worker's turn failed
  (`session.execution.failed`: out of credits, a usage limit, an unknown
  model, a provider outage), the worker cannot continue and a reminder would
  fail the same way. Its open tracked attempts are stalled at once with reason
  `model-error` and the provider's error, with no reminder. With no open
  tracked work (a hire mission or a message failed), the manager gets one
  `[opencrew] WORKER FAILED` notice instead. Table `worker_failures` records
  the failure once across instances; the worker's next successful turn clears
  it, so a later failure is reported again. Without the event, the stall watch
  still reads a failed last turn from the session and skips the reminder.
- Plugin options that tune this loop (`stallAfterMs`, `pollIntervalMs`,
  `requestDeadlineMs`, `retentionDays` and others) are listed in
  [plugin options](../install.md#plugin-options). Retry backoff scales with
  the poll interval: the first retry after five intervals, at most thirty
  times that apart. A native delivery that does not answer within 60 s is
  retried with the same message ID, which the native inbox reconciles
  instead of duplicating. Old mail is deleted in bounded batches every six
  hours, starting ten minutes after start, and never mail that tracked
  assignments or requests still point to.
- Distinguish outbox pending, native admitted, acknowledgement, blocked,
  submitted, generic manager review, superseded, and delivery failure. An idle
  session cannot prove any of those states. Terminal attempts and receipts are
  not deleted by legacy mailbox housekeeping.

## Async requests and results

- `opencrew_dispatch({to,text,idempotency_key?})`: bounded fan-out to exact
  session IDs with one group ID and one distinct request ID per recipient.
  Dispatch returns without waiting on other agents. Preparing all applicable
  deliveries is atomic; success cannot hide a missing recipient. Include the
  request ID and reply contract in the message.
- `opencrew_answer({request_id,text,part?,total?})`: only the recipient can
  answer. One answer defaults to part 1 of 1. If multipart, validate a bounded
  part range, immutable total and exact duplicate content. Incomplete, failed and
  contradictory states must remain distinguishable from a full answer. The
  implementation preserves accepted parts in order by index, not arrival time.
  The answer that settles a dispatch (every request complete or not admitted)
  also writes one notice mail to the sender, in the same transaction, so the
  sender is woken once instead of polling. Answers up to 8,000 characters in
  total are inlined in that notice; longer ones point to `opencrew_collect`.
  A dispatch can also settle because a request failed delivery after dispatch
  returned; the poller then sends the same notice once. If a dispatch is still
  open at `requestDeadlineMs`, the sender gets one deadline notice with the
  answers so far, and the settled notice still follows.
- `opencrew_collect({dispatch_id,cursor?,limit?})`: only the sender can collect an
  aggregate. Reading or collecting never resends or wakes a session, and can
  return partial and late results while keeping their provenance. Give bounded
  result pages or part references and explicit incomplete status where needed;
  do not quietly drop parts behind a success flag. A cursor is valid only for
  the same set of recorded parts. If parts arrive between pages, start at page
  one again without a cursor, including when rechecking an incomplete result.
- Existing synchronous tools are for brief exchanges. Bind replies to explicit
  IDs and fail explicitly instead of taking an unrelated latest assistant turn.
  `reply`/`final` without an ID may infer only a unique waiting conversation.
  When `opencrew_ask`, `opencrew_converse` or `opencrew_broadcast` stops
  waiting, an answer that arrives later is sent to the caller once as mail
  (`[opencrew] Late answer ...`). An answer that arrives in time wakes nobody.
  A conversation turn that failed delivery is included again with the next
  turn to that session.
  Existing recorded request IDs remain visible; no mailbox history rewrite.
- Peer sends refuse archived targets. Oversized messages are refused before
  delivery, not truncated to fit. Broadcast is limited to 20 recipients; when
  a saved answer does not fit its output budget, the receipt points to the
  stored conversation. Read an existing conversation using `to` and its exact
  `conversation_id` without `text`. Sending new text to a closed conversation
  is an error rather than an implicit read of an old answer.

## Delivery into OpenCode

OpenCrew delivers mail by adding a synthetic message to the target session's
native inbox.

- Messages (`send`, `ask`, `converse`) and assignment reports use `steer`
  delivery: the message becomes eligible at the next step boundary while the
  target is working. This does not interrupt a running tool or model step.
- Task assignments and first hire missions use `queue` delivery, so they keep
  their order as next-turn input. Unknown future mail kinds stay queued.
- Each mail maps to a fixed `msg_session_link_<sha256>` message ID. OpenCode
  reconciles a retry with the same ID instead of adding a second message, so
  retries across the admission and receipt window are safe. The ID prefix
  keeps its old name on purpose (see [upgrading](../upgrading.md#names-that-did-not-change)).
- Envelopes show the mail's creation time. Receipts distinguish inbox
  admission from reading, running and finishing. The mailbox status
  `delivered` and column `delivered_at` mean **admitted**, not read or done.

The delivery policy lives in `src/messaging/delivery.js`.

## Safety and replay

Use only the host's call identity, not a caller-supplied session or role.
Preflight and native request receipt are separate. SQLite transactions are short,
contain no awaits, and keep each dispatch with its outbox row. Retry the same
native message ID after an ambiguous delivery response. A user action to repeat
work is not the same as a transport retry. Do not automatically delete mail,
conversation history, or tracked records. Do not send evidence bytes or
secrets via either protocol.

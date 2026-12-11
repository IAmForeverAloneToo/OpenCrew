# Session Crew coordination protocol

Implementation contract for the tracked coordination phase. The local mailbox is not an OS or account isolation boundary.

## Assignment control

- `session_link_assign({worker,text,idempotency_key?,retry_of?})`: an exact
  active worker ID or name owned by the caller. Validate and snapshot all
  fields, reject oversized requests, resolve the native session, recheck
  ownership by its immutable ID, then commit the assignment, attempt and outbox
  entry together. A retry of a tool call returns the prior receipt; a conflicting
  payload for the same key is an error. `retry_of` is an explicit new attempt on
  an existing assignment; it never interrupts work or rewrites a prior attempt.
- `session_link_assign({worker,text,handoff_of,handoff_reason})`: explicitly
  move a current blocked or changes-requested generic attempt to a **different**
  active worker owned by the same manager and in the same project. Use the
  replacement's full session ID and the original's exact attempt ID. The reason
  records why it is safe to repeat this work, not human authorization. Do not
  pass `retry_of` or `idempotency_key`; the original attempt is the one-shot key.
  The old closure, new linked assignment, and its outbox commit together. An
  identical replay reads the same receipt and does not admit another message.
  If the original task delivery is still in progress, the handoff refuses.
  Use run recovery for run-owned work. A handoff does not stop the original
  session, cancel an OS process, or revoke already admitted work.
- `session_link_assignments({worker?,status?,all?,limit?,cursor?})`: find
  assignments by participant without a saved ID. Follow the continuation to
  read all matching rows. The list does not contain task or report bodies.
- `session_link_assignment({assignment_id,action?})`: the manager or assigned
  worker reads by stable ID with no wake. For more detail, pass `include` as
  `task`, `reports`, `reviews`, or `history`; optionally scope it to an exact
  `attempt_id`. Long histories are paged without truncating individual bodies.
  Only the common manager sees handoff links in the original or replacement
  assignment summary and detail reads. Workers cannot read the other side.
  If `action:"review"`, only the recorded manager may record
  review of a submitted current attempt. Require its exact `attempt_id`. Where
  a trusted adapter links it to a workflow task, only the workflow reports
  actual case review/completion; this tool never approves the task. Session
  Crew must be useful without the adapter or any other installed skill.
- `session_link_assignment({assignment_id,action:"close",attempt_id,text?})`:
  only the manager may close the exact current unfinished attempt. This keeps
  prior reports, reviews, and any native inbox admission. It requests no native
  interruption and does not revoke already-admitted work. A late report is
  retained against the original attempt without changing its state or waking
  the manager. Use `handoff_of` for a current blocked or changes-requested
  generic attempt. For other unfinished work, check whether it can safely be
  repeated before closing it and creating a separate assignment.
- `session_link_report({attempt_id,state,text?})`: only the assigned worker
  identity can acknowledge or report its attempt. `picked_up`, `blocked` and
  `submitted` are worker assertions, not host evidence. A worker must obtain an
  acknowledgement for the exact current attempt before starting its work. Late
  reports stay associated with their original attempt; a superseded attempt
  does not advance the current assignment or cause a notification.
- Distinguish outbox pending, native admitted, acknowledgement, blocked,
  submitted, generic manager review, superseded, and delivery failure. An idle
  session cannot prove any of those states. Terminal attempts and receipts are
  not deleted by legacy mailbox housekeeping.

## Async requests and results

- `session_link_dispatch({to,text,idempotency_key?})`: bounded fan-out to exact
  session IDs with one group ID and one distinct request ID per recipient.
  Dispatch returns without waiting on other agents. Preparing all applicable
  deliveries is atomic; success cannot hide a missing recipient. Include the
  request ID and reply contract in the message.
- `session_link_answer({request_id,text,part?,total?})`: only the recipient can
  answer. One answer defaults to part 1 of 1. If multipart, validate a bounded
  part range, immutable total and exact duplicate content. Incomplete, failed and
  contradictory states must remain distinguishable from a full answer. The
  implementation preserves accepted parts in order by index, not arrival time.
  The answer that settles a dispatch (every request complete or not admitted)
  also writes one notice mail to the sender, in the same transaction, so the
  sender is woken once instead of polling. Answers up to 8,000 characters in
  total are inlined in that notice; longer ones point to `session_link_collect`.
- `session_link_collect({dispatch_id,cursor?,limit?})`: only the sender can collect an
  aggregate. Reading or collecting never resends or wakes a session, and can
  return partial and late results while keeping their provenance. Give bounded
  result pages or part references and explicit incomplete status where needed;
  do not quietly drop parts behind a success flag. A cursor is valid only for
  the same set of recorded parts. If parts arrive between pages, start at page
  one again without a cursor, including when rechecking an incomplete result.
- Existing synchronous tools are for brief exchanges. Bind replies to explicit
  IDs and fail explicitly instead of taking an unrelated latest assistant turn.
  `reply`/`final` without an ID may infer only a unique waiting conversation.
  Existing recorded request IDs remain visible; no mailbox history rewrite.
- Peer sends refuse archived targets. Oversized messages are refused before
  delivery, not truncated to fit. Broadcast is limited to 20 recipients; when
  a saved answer does not fit its output budget, the receipt points to the
  stored conversation. Read an existing conversation using `to` and its exact
  `conversation_id` without `text`. Sending new text to a closed conversation
  is an error rather than an implicit read of an old answer.

## Safety and replay

Use only the host's call identity, not a caller-supplied session or role.
Preflight and native request receipt are separate. SQLite transactions are short,
contain no awaits, and keep each dispatch with its outbox row. Retry the same
native message ID after an ambiguous delivery response. A user action to repeat
work is not the same as a transport retry. Do not automatically delete mail,
conversation history, or tracked records. Do not send evidence bytes or
secrets via either protocol.

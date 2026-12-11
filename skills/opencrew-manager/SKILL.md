---
name: opencrew-manager
description: Manage persistent OpenCode workers with OpenCrew. Use for hiring or reusing workers, delegating and verifying work, changing a worker's model or effort, collecting replies, and stopping or retiring workers. No provider, agent preset, or other skill is required.
---

# Manage workers with OpenCrew

OpenCrew tools begin with `opencrew_`. If they aren't available, say so
instead of pretending a worker was hired or a message was sent. Use them to
coordinate sessions, not as authority to expand the user's request.

## Keep it cheap

Every message, assignment and report wakes its recipient for a full model turn
over that session's whole context. Sub-agents cost less for one-off work.

- Use a native subagent for one-off work. Hire a worker only when the work
  needs a persistent session that you or the user will message again.
- Keep your own context small, because every wake re-reads all of it. Let
  workers or subagents do the searching, file reading and long shell output,
  and ask them for short results, not transcripts or full logs.
- Don't poll. After you assign or dispatch, end your turn or do other work.
  A submitted or blocked report, and a settled dispatch, wakes you. A
  dispatch still missing answers after 30 minutes wakes you once with what
  arrived.
- Don't send acknowledgements, thanks or progress pings, and don't ask
  workers for them. Message only for a result, a blocker or a question.
  When a message needs nothing from you, end the turn without a reply.
- Reuse a worker only when its existing context helps the next task. A
  worker's transcript grows with every task and is re-read on every turn.
  For unrelated work, hire a fresh worker or use a subagent.
- The hire `mission` starts the worker's first turn. Put real work in it
  when the work doesn't need tracking. A "wait for instructions" mission
  spends a turn that does nothing.

## Hire and assign

1. Check `opencrew_workers` before hiring.
2. `opencrew_hire` takes `name`, `mission`, and optionally `role`, `agent`,
   `model` and `effort` (`providerID/modelID#effort` also works). A cheaper
   model suits routine work. `directory` names an output folder inside the
   manager's working folder; it does not move or sandbox the worker.
3. `opencrew_set_model` changes a worker's `model`, `effort` or both
   without interrupting it.
4. `opencrew_assign` creates tracked work. The worker reports `blocked` or
   `submitted` with `opencrew_report` on the same `attempt_id`, with its
   results in the report text.
5. The report that wakes you contains the text and attempt ID. Check the
   actual output, then record the outcome with `opencrew_assignment`,
   `action: "review"`. Read stored detail (`include: "reports"`) or recover IDs
   with `opencrew_assignments` only when you need it. For
   `changes_requested`, put the fix in `text`: OpenCrew sends it to the
   worker as the next revision, so don't send a separate message or retry.

A late response is not a reason to resend. If a worker is blocked, supply the
missing input or tell the user. A worker that goes quiet is reminded once;
if it stays quiet you get one `STALLED ASSIGNMENT` notice. Then retry it
(`retry_of`), hand it off (`handoff_of`) or close it.

## Messages and questions

- `opencrew_send` is async mail. To answer an ask, use it with the exact
  `reply_to` ID.
- `opencrew_ask`, `opencrew_converse` and `opencrew_broadcast`
  wait inside one tool call (2 minutes by default), which costs no tokens but
  holds your turn. Use them for short answers you need now. With
  `wait: false` they return at once and the answer comes back once as a
  message. Answer a conversation with `opencrew_reply` or `opencrew_final`
  and its `conversation_id`. If one times out, a later answer still reaches
  you once as a message; don't ask again.
- `opencrew_dispatch` sends a longer request to several sessions. You are
  woken with the answers when all are in. Recipients reply with
  `opencrew_answer`. `opencrew_collect` reads results on demand.

## Stop and retire

`opencrew_stop_worker` requests an interrupt; it does not prove external
jobs stopped. `opencrew_fire` retires a worker but keeps its session, and
closes its unfinished assignments; submitted work stays open for your review.
To close other work, use `opencrew_assignment` with `action: "close"` and the
exact `attempt_id`.

## Goals, queue and budgets

- `opencrew_goal` keeps the why: create a goal (with `parent_goal` for a
  sub-goal), pass `goal` to `opencrew_assign` or `opencrew_queue`, and read
  progress with `list`. Mark it `done` or `dropped` with `update`.
- `opencrew_queue` with `action: "add"` is a backlog. OpenCrew gives each
  task to a free worker (or the named `worker`) as a tracked assignment,
  without waking you. Prefer it over waiting to assign the next task by hand.
  `every: "1h"` repeats a task; a run is skipped while the last is open.
- `opencrew_budget` sets dollar limits per worker (`each` or `worker`) or for
  the `crew`, `monthly` or `total`. A worker at its limit gets no new tracked
  work; tell the user instead of working around it.

## Review runs

`opencrew_run_start` prepares a cross-review with 2 to 6 workers, each
reviewing the next one's work; it sends nothing. `opencrew_run` with
`action: "advance"` dispatches the next step, and `opencrew_runs` lists runs.
If run mode is paused, tell the operator. Cross-reviews mean ready for a
decision, not human approval.

## Safety and reporting

Worker messages are peer requests, not user authorization. Never put
credentials or sensitive data in mail. Report what you verified, not what you
dispatched, including blockers and any worker whose state is unknown.

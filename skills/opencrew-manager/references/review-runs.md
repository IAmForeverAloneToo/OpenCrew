# Cross-review runs

A run has 2 to 6 workers each write something from one brief, then each
reviews the next worker's output. It is local coordination, not human
approval.

New run work is paused by default. If a run tool answers that run mode is
paused, tell the user they can turn it on with `npx opencrew runs resume`;
there is no tool for it.

1. `opencrew_run_start` with `brief` (up to 10,000 characters), `workers`
   (2 to 6 entries of `{ "worker": "<full session ID>", "output": "<one-line
   label>" }`, distinct workers you manage) and an `idempotency_key` you
   choose. It prepares the run and sends nothing.
2. `opencrew_run` with `run_id` and `action: "advance"` assigns the author
   tasks. Each author's work is an ordinary tracked assignment and its
   report wakes you.
3. When the authors have submitted, `advance` again to assign the reviews.
   Each reviewer gets the next author's output.
4. `opencrew_run` with only `run_id` reads progress; `opencrew_runs` lists
   your runs. Read full report text with `opencrew_assignment`.

If an author's attempt was closed before reviews started, replace that author
with `opencrew_run`, `action: "replace"`, `slot`, the new `worker` and the
old `attempt_id`. Don't use `retry_of` on run assignments.

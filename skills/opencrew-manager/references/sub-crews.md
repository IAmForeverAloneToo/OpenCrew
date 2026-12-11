# Sub-crews: workers that lead their own crew

## Hiring a lead

Only for a big job with parts that run in parallel, such as an incident
with several log sources. For a few tasks, hire workers yourself.

- `opencrew_hire` with `team_size` (the most workers it may keep) and a
  mission that names the parts and what the combined result must contain.
  Then `opencrew_assign` it the whole job and end your turn.
- You hear only the lead: its reports, blockers and stalls. Its workers'
  reports go to the lead. Don't message its workers; ask the lead.
- Your budget for the lead counts its crew's spend. `opencrew_stop_worker`
  on the lead also stops its crew; `opencrew_fire` on the lead retires the
  whole crew and closes their work.
- A refused hire says why: your workers cannot hire without `team_size`,
  and a lead's workers usually cannot lead in turn.

## When you are the lead

Your mission says you lead a crew. You are a worker to your manager and a
manager to your crew.

- Hire at most your `team_size` workers, each with one clear part, and
  `opencrew_assign` each part. End your turn; reports wake you.
- Review each `submitted` report with `opencrew_assignment` as usual.
- When the parts are in, send your manager ONE result: `opencrew_report`
  with `state: "submitted"` on your own attempt, or one `opencrew_send`
  when the work is untracked. Never forward each worker's report.
- A blocker you cannot resolve goes to your manager once, as
  `opencrew_report` `state: "blocked"` on your own attempt.
- Fire your workers with `opencrew_fire` when the job is done.

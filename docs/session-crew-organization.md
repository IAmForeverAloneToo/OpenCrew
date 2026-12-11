# Session Crew organization controls

## Goals and manager delegation

A goal groups existing assignments and saved playbook runs. It is not an
assignment, an execution lease, or an approval. The manager who creates a goal
owns it in the current native project and location.

The private organization fixture adds `session_link_goal`:

| Action | Fields | Effect |
| --- | --- | --- |
| `create` | `title`, `brief`, `idempotency_key` | Create one goal. Repeating the same key and details returns that goal. |
| `list` | Optional `limit`, `after` | Read a page of goals you own or may access. |
| `read` | `goal_id` | Read the goal and visible work IDs. An inaccessible goal looks like a missing one. |
| `delegate` | `goal_id`, `manager` | Grant access to that goal to an active worker the owner directly manages in this location. Repeating an active grant returns its existing ID. |
| `revoke` | `goal_id`, `grant_id` | Revoke that exact grant. A later grant has a different ID. |
| `link` | `goal_id`, `kind`, `id` | Associate an exact assignment or playbook run you own. Does not send or change the work. |

A delegate can link their own work and see their own links for that goal. The
owner can see the goal's link and grant history. A delegate cannot pass on
access to that goal or control another manager's workers, assignments or runs.
Retirement suspends access without deleting the unrevoked grant. Directory,
project and session state are checked through OpenCode immediately before
the SQLite transaction. Native session changes and mailbox writes do not
share a transaction. These checks are not a filesystem or process sandbox.

Links are immutable in this slice. A link records the work owner and scope
when linked, not a guarantee that the work never moves or changes afterward.
Link and grant views show IDs, not worker messages, reports or approvals.
Fixed review run IDs are not accepted as playbook run IDs.

## Shared queue

The private fixture also exposes `session_link_queue`. Members of a goal can
create and list jobs. Only an explicit new claim can send one tracked job,
and only to a worker the claimant manages. Merely enqueuing a job does not
send work. Pausing runs stops new claims from dispatching, not work that was
already admitted.
Queue text uses the tracked assignment outer-whitespace rule at creation;
dispatch uses the persisted body and never truncates it.

| Action | Fields | Effect |
| --- | --- | --- |
| `enqueue` | `goal_id`, `text`, `idempotency_key` | Record one job, without dispatch. |
| `list` | `goal_id`, optional `limit`, `after` | Read job IDs and their current states, including a previous claim after restart, without sending. |
| `claim` | `goal_id`, `job_id`, `worker` | Reserve an available slot and dispatch once. Contenders do not become owners. |
| `reconcile` | `goal_id`, `job_id` | Release your claim if its exact receipt and idle proof qualify. Otherwise report why it is still held. Never resend. |

The private fixture allows one held queue slot per native project, including
across locations, and never more than one held slot per worker. This is not a
limit on manual assignments or native model turns. If admission is uncertain,
the slot stays held. An applied submission on the current admitted attempt
and a native idle timestamp at or after that submission release the slot.
An idle timestamp tied with a busy timestamp does not establish which came last.
Closing, revoking, retiring, losing contact, or waiting does not release a slot
by itself. There is no automatic retry or recovery for a claim with no receipt.
Dispatch checks the native session snapshots it just read. OpenCode can move
a session between those reads and the mailbox commit; the queue cannot lock
the native sessions as part of its SQLite transaction.

## Queue budget

The optional private budget fixture reserves a fixed number of units before
sending work. It creates the reservation and queue claim together. If the
project does not have enough units, neither is recorded and no work is sent.
Two managers cannot reserve the same remaining units. The check does not
apply to ordinary assignments or direct model calls.

Reserved units are estimates, not money charged by a provider. A worker
submission or released queue slot does not settle cost. An exact observation
from a trusted source can settle a reservation once; if none is available,
the estimate stays held. The fixture does not read or measure live bills, and
no agent tool can set the cap or submit actuals.

## Qualification boundary

The organization fixture is an explicit programmatic build of the private
keyless playbook stage. Ordinary packages and the default keyless stage do
not expose these tools. Run
`node scripts/verify-session-crew-organization-stage.mjs` for the private
Windows 2.2.5 chat and restart checks. It uses synthetic sessions and a
scripted provider, not a live Desktop session or installed release.
Pass `--queue` for the separate queue qualification.
Pass `--budget` to verify refusal and restart with two slots and a budget for
one job. This test uses fixed synthetic units, not provider pricing. These
fixture variants are not a way to convert an existing queue to a new policy.

## Passive queue notices

The alert fixture adds `session_link_queue_alert` for an exact `goal_id` and
`job_id`. `inspect` checks your claimed job and can record one notice. `read`
only returns an existing notice. Neither action sends a message, wakes a
worker, retries dispatch, or changes an assignment.

A failed or unconfirmed admission is not a worker stall. For admitted work,
an idle worker with no confirmed progress is reported separately from a job
whose progress could not be verified. The notice records the exact attempt
when known, an observation time, and a suggested next action, not the job
body. Repeated inspection does not repost it. A stored notice is historical,
not proof that work is still stalled.

Pass `--alerts` to exercise this on the private service. This fixture uses
on-demand inspection, not automatic detection or scheduled dispatch.

## Opt-in scheduling fixture

`--schedule` exercises one explicitly enrolled queue job on the private
Windows service. The enrollment names the exact job, manager, worker,
project, and due time and is bound to that mailbox. No manager or worker
tool can create a schedule or supply its clock. There is no default or
recurring scheduler.

A due schedule uses the normal queue to check pause, authority, worker
capacity, and budget. A committed occurrence is not attempted again after
restart. A hold or unclear outcome is not an admission or a completion.
Turning the clock off does not cancel work already admitted. This qualifies
the private fixture, not production user configuration or deployment.

# Saved teams and workflows

A team definition names roles and gives each role an agent and optional
model and effort defaults. It does not hire workers. A workflow definition
names the work, its dependencies, the role for each step, and what each
step is expected to produce. It does not execute a command, grant a tool
permission, or approve anything.

For example, a manager can define an outline and a proposal as independent
steps, a review that depends on both, and a final summary after review.
A prepared plan should still use the agreed outline and review rules if
somebody edits the saved workflow later.

## Library contract

- Team roles use `{id, agent, model?}`. A model, when set, uses
  `{providerID, id, effort?}`. Provider selectors are defaults, not proof of
  availability or user entitlement.
- Workflow steps use `{id, role, kind, instructions, dependsOn, output}`.
  A review step must name at least one predecessor. `output` uses
  `{kind, label}` where `kind` is `text` or `file`; the label is not a path.
  Human acceptance is declared in the definition, but template compilation
  records no human decision.
- Definitions are scoped to one verified manager and project. Store revisions
  by exact expected revision, retain old revisions, and build plans from the
  precise team/workflow revisions requested, not whatever is newest.
  Saving identical normalized content at the exact latest revision is a no-op.
  A stale save conflicts even when its content matches. Missing and foreign
  revisions both return no result.
- Validation rejects missing and cyclic dependencies, missing roles,
  unsupported fields, and oversized or malformed text. It does not truncate
  accepted instructions. Neither instruction text nor a role name is authority.

The installed plugin does not expose playbooks. The private chat stage supports
owned workers, text and small file outputs, dependent steps, independent
review, and explicit replacement of a closed attempt. Recorded human
decisions are separate work. Do not load the stage against the installed
mailbox or use it as a platform sandbox.
Revalidation detects malformed stored definitions and inconsistent hashes; it
does not authenticate a database changed by an operator with direct SQL access.

Use `node --test test/messaging/playbook-definitions.test.js test/messaging/playbook-library.test.js test/messaging/playbook-integration.audit.test.js`
to check the contracts in synthetic fixtures.

## Private text workflow stage

- `session_link_playbook_save`, `session_link_playbook_read`, and
  `session_link_playbook_list` use the current manager session and project.
- `session_link_playbook_run` with `action: "prepare"` pins the exact team and
  workflow revisions, the brief, and the role bindings as
  `workers: [{role, worker}]`, where `worker` is a full owned session ID. The
  original one-step form uses `worker` instead of `workers`. The two forms
  cannot use the same idempotency key in the same manager/project scope.
  Preparing writes no assignment or inbox item. Later definition edits have
  no effect. `action: "read"` returns status without dispatching work.
- Only `action: "advance"` can dispatch. Pause blocks new work. A persisted
  claim can only recover its original receipt, not authorize a second send.
  A missing receipt after the claim expires needs attention; it is not proof
  that the worker never received the task. Inbox admission is not completion.
- Each advance releases at most one eligible step. A review cannot be sent to
  a worker who produced one of its direct inputs, even under a different role.
  A later step waits for the exact
  admitted, submitted upstream attempts and stops if a source used by their
  review is no longer current. It receives only the complete texts of its
  declared dependencies, with their report IDs and hashes. When a literal
  line resembles a Session Crew header, decode the `json-string` entry to
  recover the exact original text. Oversized inputs are refused, not cut.

The claim expires after 30 seconds. If the submit cannot commit in that
window, the step needs attention and is not resent. If the next candidate has
an oversized packet or a corrupt proof, the advance refuses rather than
skipping it. Exact byte preservation applies to the framed report text;
ordinary brief and instruction text still uses tracked mail's header quoting.

Run `node scripts/verify-session-crew-playbook-stage.mjs` and
`node scripts/verify-session-crew-playbook-graph.mjs` for the private Windows
2.2.5 chat, exact inbox, and simulated worker-report fixtures. Neither
contacts an external model, installs the stage, or records a human decision.

## Recovery checks

In a graph run, close the exact original attempt with `session_link_assignment`
before calling `session_link_playbook_run` with `action: "replace"`, `run_id`,
`step_id`, the closed `attempt_id`, the full replacement `worker` ID, and a
`reason`. The original attempt must have confirmed inbox admission. Replace
is allowed once per step and only before any dependent step has a claim.
It records intent without sending or stopping work. An identical request
does not send anything either. Use `advance` to release the new attempt.
Late reports from the original attempt do not count toward later steps.
If the replacement retires or its dispatch ends without a verified receipt,
this run does not automatically replay it or permit another replacement for
that step. Resolve the existing work before deliberately preparing a new run.

`node --test test/messaging/playbook-graph-crash.test.js` runs hard process
exits on either side of assignment commit. A claim with no committed
assignment needs attention once its lease expires. A committed assignment
is recovered by the exact original attempt ID, not by the latest task from
the same worker. Neither case automatically repeats the claimed dispatch.
This is a local SQLite process-exit test, not a Desktop restart test.

`node scripts/verify-session-crew-playbook-graph.mjs --restart-and-replace`
tests replacement across two restarts of the owned private Windows service:
one before dispatch and one after native inbox admission. It checks both
attempt histories and verifies that the old worker's late report sends no
notice and does not count as output. It does not restart the live Desktop app.

## File outputs

For a graph step with `output.kind: "file"`, its assigned worker uses
`session_link_playbook_file` with `action: "put"`, the exact `run_id`,
`step_id`, `attempt_id`, and canonical `content_base64`. It accepts bytes,
not a filesystem path. A file is at most 16 KiB, including empty files. An
identical upload is a no-op; replacing the bytes on the same attempt is
refused. The worker also submits the usual tracked text report. Neither input
alone releases the next step.

The manager can read the exact current snapshot with `action: "read"` and
the same IDs. Each direct consumer receives the file bytes, original attempt
ID, length and hash in a dedicated JSON packet. Indirect consumers do not
receive the file. Packets over 32 KiB are refused, not truncated. Keep sensitive
files out of workflows unless all direct consumers are authorized to receive
their contents. The hash checks the bytes, not the truth of the file or any
human approval.

Run `node scripts/verify-session-crew-playbook-graph.mjs --file-output` for
the private binary-file test: modify the source after submission, restart
the isolated service, and compare the original bytes with the stored file and
the real review inbox.

## Decision handoff

`session_link_playbook_run` with `action: "decision"` checks an exact graph run
without sending work or recording a decision. The manager gets `not_ready`
until every effective step has a current, applied submission with its required
file snapshot and intact dependencies. `ready_for_decision` returns the exact
attempts, reports and hashes, not their contents. It does not mean accepted.
No key is needed, and the tool does not accept an approval, decline or voter.

`node scripts/verify-session-crew-playbook-graph.mjs --decision-handoff` checks
this read in the private Windows chat fixture, including a graph with a binary
file dependency. Nothing in this fixture records human approval.

## Optional operator receipt (private qualification only)

The keyless build is unchanged. A separate private test build can verify
an externally signed accept or decline against the exact ready outputs, run,
package and mailbox. The tool can show a verified receipt but cannot create,
sign or publish one. If the outputs become stale, the current decision is not
shown; the external receipt is not changed. Receipt verification does not
dispatch work or write anything to the mailbox.

The signing key must stay outside the agent's reach. A same-user terminal or
OpenCode form is not proof of independent human approval. The native fixture
uses throwaway keys outside its private OpenCode service. It is not a setup
step for normal runs or an installation option.

The verifier requires the exact compact UTF-8 receipt encoding. Reformatting
the JSON, reordering fields, or adding a BOM makes the receipt unverified.

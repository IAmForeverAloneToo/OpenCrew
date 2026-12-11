# Manager skill companion: private playbooks

Source-only guidance for the private playbook stage. The ordinary package
does not ship this file or register the tools below. If you cannot see those
tools in the session, stop and report the missing capability.

1. Use `session_link_playbook_save` to save a team and workflow by `kind`, `id`,
   `expectedRevision` and `definition`. Use revision `0` for a new definition.
   Use `session_link_playbook_read` to confirm the exact saved revisions.
   The current workflow schema uses `acceptance: "human"`. That field does not
   require a key, record approval, or change how a manual run advances.
2. Use `session_link_playbook_run` with `action: "prepare"`. Pass each `team`
   and `workflow` as `{id, revision}`, a brief, an `idempotency_key`, and the
   graph bindings `workers: [{role, worker}]` using full worker session IDs.
   Preparing sends nothing. A reviewer must not be an author of its inputs.
3. Keep the returned `run_id`. Use `action: "read"` after reconnecting and
   `action: "advance"` to release one eligible step. Advance the same run, not
   a new copy. If delivery is uncertain, check the exact assignment and
   attempt before doing anything else; do not resend on a guess.
4. Workers pick up and submit their exact attempt with `session_link_report`.
   For a file step, the worker also attaches the exact bytes using
   `session_link_playbook_file` with `action: "put"`, `run_id`, `step_id`,
   `attempt_id` and `content_base64`. No path is accepted. Each file is at most
   16 KiB. Both the file and a tracked submission are required.
5. To replace a worker, close the exact admitted original attempt first. Use
   `action: "replace"` with `run_id`, `step_id`, `attempt_id`, the replacement
   `worker` and `reason`. It is allowed once per step before dependent work
   is claimed. It sends nothing and does not stop the old worker. Advance to
   release the replacement; late old reports are historical only.
6. Use `action: "decision"` to find the exact ready output IDs and hashes,
   then read the final assignment with `session_link_assignment`,
   `include: "reports"`. Ready does not mean approved or published. Manual
   playbooks need no operator key or side panel.

See the [book-swap pilot](../../docs/session-crew-playbook-pilot.md) for a
complete fictional example and the limits of its private verification.

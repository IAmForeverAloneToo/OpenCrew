# Session Crew roadmap

Session Crew is a general-purpose worker coordination harness for OpenCode on
Windows. It owns session messaging, assignments and coordination. The user's
brief or skill defines the team's process, not the plugin.

| Stage | Exit check |
| --- | --- |
| 0.4 | Top-level workers, cross-session messages, durable assignment records, and a restart-safe fixed three-worker review workflow. The deployed run mode is paused. |
| 1. Usable runs | [Operator controls and live restart pilot verified](session-crew-live-run-mode.md). Manager skill updated in source; the installed copy has not been refreshed. |
| 2. Supervision | 0.5 shipped with optional signed supervision for the fixed review run. The live Windows install is keyless, automatic reviews are off, and runs are paused. [Upgrade and rollback contract](session-crew-production-install.md). |
| Next. Safer handoffs | Explicitly move blocked or changes-requested generic work to another owned worker without losing the original reports or creating duplicate replacements. Source and private Windows restart checks passed; not installed on the live profile. |
| Deferred. Desktop work board | The cards were tested in a private Windows Desktop window but rejected as the UX direction. Do not ship that prototype with a core coordination release. Revisit the layout when the core workflow is useful without it. |
| 3. Reusable teams and workflows | Saved roles and model defaults, configurable steps and dependencies, exact output bindings, reviewer recovery, and human acceptance. |
| 4. Organization controls | Project goals, manager hierarchies, shared queues, schedules, concurrency limits and budget admission. |

Next coordination work: make handoff outcomes and exceptions easy to recover,
then use the same rules in reusable teams and workflows. When board work
resumes, keep controls read-only until the corresponding authority can be checked.
Parallel work: fresh Windows installs and portable qualification.

Prompts guide behavior; enforceable tool or resource restrictions require an
explicit policy.

# OpenCrew roadmap

OpenCrew is a general-purpose worker coordination harness for OpenCode. It
owns session messaging, assignments and coordination. The user's brief or
skill defines the team's process, not the plugin.

| Stage | State |
| --- | --- |
| Core loop | Top-level workers, cross-session messages, durable assignment records with stall watch, and a restart-safe cross-review workflow for 2 to 6 workers. Covered by end-to-end tests against a simulated host. |
| Organization | Goals with sub-goals and progress, a work queue that assigns tasks to free workers, repeating schedules, and dollar budgets per worker or crew. See [goals, queue, schedules and budgets](opencrew-organization.md). |
| Live panel | The OpenCrew panel refreshes on its own and can hire, assign, review, retry, reassign, stop and fire. |
| Install | `scripts/install.mjs` installs, upgrades (including from `opencode-session-link`) and removes OpenCrew in the local profile and keeps the mailbox. Review runs start paused; `runs resume` turns them on. |
| Next. Real trial | Use the installed plugin on real multi-worker jobs and fix what breaks. |
| Later. Safer handoffs | Explicitly move blocked or changes-requested work to another owned worker without losing the original reports or creating duplicate replacements. |
| Later. Reusable teams and workflows | Saved roles and model defaults, configurable steps and dependencies, and human acceptance. |

The startup lanes for the frozen 0.4 activation and 0.5 supervision
packages are still in `src/messaging/server.js`. Their scripted installers
were retired because the exact release bytes they pinned are not in this
repository's history.

Prompts guide behavior; enforceable tool or resource restrictions require an
explicit policy.

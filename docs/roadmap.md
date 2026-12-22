# Roadmap

OpenCrew is a general-purpose crew harness for OpenCode. It owns session
messaging, hiring, assignments and coordination. Your brief or skill defines
how the team works, not the plugin.

| | Stage | State |
| --- | --- | --- |
| ✅ | **Core loop** | Top-level workers, messages between sessions, tracked assignments with stall watch, and cross-review runs for 2 to 6 workers. Covered by end-to-end tests against a simulated host. |
| ✅ | **Organization** | Goals with sub-goals and progress, a work queue that hands tasks to free workers, repeating schedules, and dollar budgets per worker or crew. See [goals, queue and budgets](organization.md). |
| ✅ | **Keep going** | One request is enough: a checklist per job, automatic rounds until it is closed, and a separate check at the end. See [keep going](keep-going.md). |
| ✅ | **Crew notes** | A shared findings board per crew with a digest for the manager, duplicate counting, corrections, and search and Markdown export in the panel. See [crew notes](notes.md). |
| ✅ | **Live panel** | The OpenCrew panel refreshes on its own and can hire, assign, review, retry, reassign, stop and fire, and run goals, the queue and budgets. See [the panel](panel.md). |
| ✅ | **Install** | `node scripts/install.mjs` installs, upgrades (including from `opencode-session-link`) and removes OpenCrew in your profile and keeps the mailbox. |
| 🔜 | **npm package** | `npx opencrew install`, so no clone is needed. Prepared, not published yet. |
| 🔜 | **Real trial** | Use the installed plugin on real multi-worker jobs and fix what breaks. |
| 💭 | **Reusable teams and workflows** | Saved roles and model defaults, configurable steps and dependencies, and human acceptance. |

Prompts guide behavior. Enforceable tool or resource restrictions need an
explicit policy.

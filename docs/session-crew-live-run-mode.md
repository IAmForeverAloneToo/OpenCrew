# Control run dispatch on Windows

For an existing **activated Session Crew 0.4.0** installation, run from a
trusted checkout in a normal Windows terminal:

```powershell
node scripts/session-crew-live-run-mode.mjs status
node scripts/session-crew-live-run-mode.mjs resume
node scripts/session-crew-live-run-mode.mjs pause
```

For a change, type `RESUME` or `PAUSE` at the prompt. There is no unattended
flag, alternate mailbox argument, panel mutation, or agent tool for changes.
This is an interactive local operator command, not a separate Windows login or
a security boundary against software already running as the same OS user.

| Action | Effect |
| --- | --- |
| `status` | Read the saved mode and epoch; do not initiate work. |
| `resume` | Allow future explicit run preparation, advance, and replacement. No wake or dispatch. |
| `pause` | Block new run work. Already committed work can still arrive or finish. |

The mode applies to **every project using this mailbox**, not just the current
tab or one run. Manual assignments, mail, reads, and reports are unaffected.
The service can stay running. The next run write checks the new epoch; a call
from before a pause cannot create new work under a later epoch.

The command requires the standard Windows profile, the exact installed release,
the permit matching the sealed and completed upgrade, and the original mailbox
file with the supported schema in WAL mode. It serializes a change with the
installer and SQLite, checks that the mode did not change while confirmation was
open, and changes only the existing mode row. It never creates, migrates,
repairs, or restores a mailbox. A repeated request for the current mode stays a
read. If anything changes or a lock remains, inspect status and reconcile it;
do not remove the lock or retry a denied transition blindly.

## First live pilot

1. With explicit approval, choose a scratch project with three owned, idle
   workers. Use a harmless brief requiring only a short text answer. No live
   sources, file changes, or external tools are needed.
2. Verify no other manager run will inadvertently start. Resume from the
   operator console, then check mode and prepare exactly one run. Record its
   ID and the three author attempt IDs. Advance and verify the real reports.
3. Pause at a clean handoff. Restart only in an approved quiet window. Reopen
   the same manager run, check the unchanged author attempts and saved mode,
   then explicitly resume and advance. Verify three distinct reviews and
   `ready_for_decision`, not automatic approval. Check the admitted IDs against
   the ledger and confirm there were no duplicates or extra attempts.
4. Pause again and verify the final mode and retained records.

## Verification

`test/messaging/crew-live-run-mode.test.js` checks refusal, no-op, identity,
lock, catalog, epoch and real noninteractive CLI behavior. The isolation driver
`scripts/verify-session-crew-live-run-mode.mjs <qualified-package> <receipt>`
installs the exact qualified bytes in a private Windows service home and
qualifies the operator across a real service restart. Its fixture supplies
deterministic submissions and queues native inbox messages without waking any
model. It does not verify a user's interactive terminal, a Desktop restart on
the live instance, or real-worker output quality.

### Live pilot, 2026-11-27

On the installed 0.4.0 package and OpenCode Desktop 2.2.5, three real workers
completed a text-only fictional bookstore brief and cross-reviewed the results.
Both Desktop and its background service exited and restarted. The same run,
three author submissions, and paused epoch survived the restart. Review
messages carried the complete original author submissions bound to their
attempt IDs, report IDs, and hashes. The final explicit advance dispatched
nothing and left the run ready for decision, not approved.

Independent readback matched six assignment deliveries and six report
notifications to exact native message IDs. All 12 had one admission attempt,
with no duplicates. The operator's final pause matched live state; the run
and all six submissions stayed readable. The installed plugin, configuration,
and standalone manager skill were not changed.

Metadata and hash receipts:
`%LOCALAPPDATA%/OpenCode/SessionCrew/pilots/0.4.0-bookstore-TglMLF/pilot-summary.json`.
The OpenCode transcripts were retained. This exercised one manual run, not
autonomous supervision, stalled-review recovery, or delivery under load.

The command and manager skill can be updated independently of the plugin
package. Do not replace any file under the activated package directory: the
permit pins those exact bytes, including the skill bundled in the package.

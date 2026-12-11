# Session Crew 0.5.1: safer assignment handoffs

This Windows Desktop 2.2.5 update is for the exact keyless Session Crew 0.5.0
release. It adds blocked-assignment handoff and changes no panel, installed
skill, worker or mailbox schema. Runs stay paused. This is not a fresh
installer, an upgrade from another version, or a signed-supervision migration.

Use `session_link_assign` with `handoff_of` set to the exact current blocked
attempt (or an attempt with changes requested), the exact replacement worker
session ID, a new brief, and `handoff_reason`. The manager must own both
workers in the same project. An identical repeat returns the original result
without sending a second assignment. Already admitted work is not interrupted
or revoked, and late reports on the original attempt remain in history.

## Qualification and offline switch

`node scripts/verify-session-crew-handoff-release.mjs` exercises the exact
package on the bundled Windows service in a private home using synthetic
assignments. The receipt identifies the package, test source and executable.
The rehearsal is not permission to deploy.

When the maintenance window is approved, first pause runs, let work and
delivery settle, and close Desktop, TUI and the service. In an external
terminal, with the exact qualified candidate and receipt:

```powershell
node scripts/session-crew-install-handoff.mjs preflight upgrade $package $proof $proofSha
node scripts/session-crew-install-handoff.mjs apply upgrade $package $proof $proofSha $approval
```

Use only the fresh approval returned for the same action and observed mailbox
state. Once the switch is verified, reopen Desktop. If interrupted, keep
OpenCode closed and obtain a new preflight for the same action. If the tool
reports an unresolved lock or unknown files, retain them for reconciliation.
Once rollback begins, finish rollback before attempting another upgrade.
Do not hand-edit permits or replace the database.

Use `scripts/session-crew-supervision-control.mjs status|pause|resume` from
the matching **0.5.1 operator source**. Archived 0.5.0 controls pin their own
older manifest and correctly refuse to operate 0.5.1. No signing is required.

## Return to 0.5.0

Use the same offline checks and arguments with `rollback` in place of `upgrade`.
This returns exact 0.5.0 code and its original permit while retaining the
latest schema-2 mailbox on the same physical file. Handoffs already recorded
are not undone, redelivered or deleted. The old release does not offer the new
handoff operation. Keep retained directories outside OpenCode plugin discovery.

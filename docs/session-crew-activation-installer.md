# Session Crew 0.4 Windows activation installer

This is the separate offline installer for an existing default local Session
Crew 0.3.1 installation on Windows OpenCode 2.2.5. Do not use the 0.3.x
installer for 0.4. The development build remains stage-only. An activation
build is a different package and must pass its own qualification.

Building or rehearsing the installer does not approve running it against
your actual installation. Plan a quiet window with OpenCode closed. Keep
its Desktop app, TUI, and managed background service stopped until the
installer finishes. The installer checks the process view repeatedly and
does not terminate processes for you. It does not edit OpenCode config,
the native session database, or the installed skill. It verifies the existing
default local registration without displaying other config fields.

## Build and rehearse

From this repository, with Node 24 and Git:

```powershell
node scripts/verify-session-crew-activation.mjs
```

The rehearsal builds its own `0.4.0` activation artifact, starts a separate
copy of the real bundled service with a freshly generated home, and checks
the baseline upgrade, pre-activation refusal, post-upgrade work and recovery.
Its default-mailbox test first verifies the native process resolves the
isolated home; no package is loaded during that probe. The legacy package
also receives an explicit synthetic path. The rehearsal does not use the
live service, open the live mailbox, launch Electron, or wake a model.

A complete receipt binds the exact package manifest, installer source and
Windows bundled service executable. Keep the package and receipt together.
An OpenCode binary change requires a new rehearsal. Hash checks
detect drift, not authenticity; do not use a receipt or source from an
untrusted directory. A development archive or partial smoke run is refused.

## Approved production run

Only after deployment is separately approved, run these from an ordinary
PowerShell window outside OpenCode. Use the absolute package and receipt
paths from the exact successful rehearsal.

```powershell
node scripts/session-crew-install-v2.mjs preflight --package <package> --proof <receipt>
node scripts/session-crew-install-v2.mjs apply --package <package> --proof <receipt> --approve <approval-from-preflight>
```

Preflight computes an approval value for the observed package and legacy
mailbox state; it does not install code or migrate data. SQLite readback can
maintain its own empty sidecars. If the observed state changes, rerun
preflight rather than reusing an old approval. Inspect the preflight output
before applying. Keep the qualification artifact and saved plan unchanged.
There is no force flag, alternate profile argument or downgrade command.
The installer requires the supported mailbox schema and existing WAL mode.
An active blocking wait, a delivery still in progress, or an unconfirmed
assignment outbox entry (including a failed entry not yet superseded) blocks
the cutover. Resolve it through Session Crew before the quiet window, not
by manually editing the database.

The installer retains a verified copy of the old mailbox and the old plugin
files before activating schema 2. It supports the two known historical
`dist/index.js.bak-pre-audit-20261118` and
`dist/index.js.bak-pre-round2-20261118` archives if present. They are hashed
into the plan, retained unchanged, and never installed as active code. Other
unlisted plugin files cause a refusal. It never swaps in the old database as
recovery. The live database file is migrated transactionally in place, then
the installer publishes the matching activation receipt. The new plugin
refuses to start without that receipt and the supported schema. Startup
does not create or repair missing tables, indexes, or admission triggers.
New run work starts paused. Do not
resume it as part of validating the installation.

## If interrupted

Keep OpenCode stopped and preserve the original files, backup, and receipt.
Use the same verified package and original approval value:

```powershell
node scripts/session-crew-install-v2.mjs recover --package <package> --proof <receipt> --approve <original-approval>
```

Recovery reconciles the observed cutover state. Once schema 2 has been
committed, it keeps the current database and pauses new run work. Requests
already admitted, work in flight, and recorded reports are not erased,
revoked, or resubmitted. If the records disagree or file identity cannot be
verified, the installer stops rather than guessing. Do not restore the old
copy, manually change SQLite's version marker, or reopen 0.3.1 against the
new database. See [the migration rehearsal](session-crew-mailbox-migration.md)
for why a code/data downgrade is unsafe after cutover.

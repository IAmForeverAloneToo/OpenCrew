# Session Crew supervision qualification

The 0.5 supervision release adds automatic cross-review to one opted-in run.
The operator starts the three authors manually. The supervisor can dispatch
the fixed review round and mark it ready for a decision. It cannot approve
work, pick a new worker, or repeat an uncertain action.

## Verify on Windows

Run the source suite with `node scripts/run-tests.mjs`. To exercise the
exact package on a private OpenCode 2.2.5 background service, run:

```powershell
node scripts/verify-session-crew-production-supervisor.mjs
```

The driver takes no target or credential arguments. It builds the exact
package and uses an isolated service home, synthetic bookstore text, and a
fixture-only signing key. It checks missing startup authority, absent and
invalid grants, wrong signer and project, a stale pause epoch, and valid
grant pickup without a reload. It then restarts the private service, checks
the original review attempts, withdraws and restores the grant, and verifies
the passive ready notice. Each expected native message ID is checked against
both queued inbox entries and promoted synthetic messages, not counted
solely from a tool response. The final readback verifies the original
mailbox identity and activation permit, no approval, paused mode, and
actual exit of each owned service.

The driver then manually returns the private fixture to the exact 0.4
package and checks that it opens the same latest mailbox, keeps every
record, and resends nothing. That proves storage compatibility, not the
production installer's approval, interruption, or rollback behavior.

This is not a real-provider quality test or an Electron window test. The
private host runs in simulation mode and the fixture supplies reports. The
qualification receipt covers an exact package and host binary. A failed or
missing receipt is not a qualification.

## Before deployment

The runtime and rollback installer are separate gates. A successful test
of the service does not authorize installing either package. The release
requires an operator public key selected out of band, an approved cutover
that verifies the latest existing mailbox, and a working pause, grant
publication and same-file rollback procedure. Never restore an old mailbox
over recorded work to roll back code.

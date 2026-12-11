# Session Crew 0.5.0 supervision release

This package is the production supervision release of Session Crew: the
same fixed three-author ordinary text review coordination, plus an
operator-authorized production supervisor. It is built from source as
`buildSessionCrew(destination, { supervisionRelease: true })` (or
`node scripts/build-session-crew.mjs <new-output-directory>
--supervision-release`) and is exclusive with every other build lane.

The automatic supervisor only supports the fixed three-author text review
round. It adds no arbitrary scheduling, evidence handling or network
feature. Every automatic action additionally
requires all of: this exact package's startup authority, an active run mode
epoch, and a finite Ed25519 operator-signed grant for one exact
manager/run/project/location and three original author attempts.

## Startup authority

The runtime verifies its code, permits and mailbox identity before opening
the mailbox. It checks the catalog and run mode with a read-only connection
before opening a writable connection or registering tools. It never
migrates, creates or repairs a mailbox at startup.

- The home is the canonical default home of the current process (a
  redirected service home is accepted only through trusted process
  environment variables that resolve to the canonical locations under that
  home). `SESSION_LINK_DATA_DIR` and any noncanonical APPDATA,
  LOCALAPPDATA or XDG_DATA_HOME redirect are refused.
- The mailbox is the canonical default schema-2 WAL mailbox of that home.
  An existing catalog is required; nothing is created, migrated, stamped,
  repaired or pruned. A previously saved active run mode is accepted after
  restart; installation and rollback require paused.
- The package bytes still hash exactly to the release manifest.
- The original 0.4 `activation.json` permit is intact and still pins the
  exact 0.4 baseline manifest.
- The installer-published `supervision-release.json` version 2 permit
  pins: the 0.4 baseline manifest SHA-256, this exact package manifest
  SHA-256, this exact mailbox by bigint decimal dev/ino identity, the
  whole-file SHA-256 of the unchanged original `activation.json`, and the
  optional operator Ed25519 public key (SPKI). A manual-only install
  records `null` in its place. When supplied, the key is selected out-of-band and pinned by
  the separately approved installer; it never comes from a grant
  envelope, a tool, an RPC/GUI input, an environment variable or a stage
  marker.

## Supervisor behavior

Without a key the runtime does not attach a supervisor. Manual runs and
ordinary messaging are available without signing or publishing a grant.
With startup verified and a key set, the runtime attaches its packaged supervisor.
If the supervisor cannot attach, the run panel reports that it is
unavailable while ordinary Session Crew tools remain available. Without
an active operator-signed grant, the supervisor creates no tables,
records no notices, dispatches no work, and wakes nobody. Ordinary Session
Crew messaging continues to work. Grant authority additionally
requires the exact active run-mode epoch, the exact manager, project and
location, and the three original author attempts; pause/resume changes the
epoch and invalidates every prior grant. Automation never produces human
approval, repeats an ambiguous action, starts author work, or expands to
more runs. Notices stay read-only and never confer control. Review claims
survive restart and grant rotation. The ordinary transport may still retry
the same committed message ID; it does not create another assignment.
The supervisor catalog is additive over mailbox schema 2, so the exact
0.4 runtime can still read the same mailbox.

This is a startup identity fence, not an OS sandbox: it does not protect
against a process with unrestricted local rights over the code, the
SQLite database or the permits.

## Deployment

This package is a source-derived release artifact. Installing or replacing
any live OpenCode plugin with it requires the separately approved
installer and validation gate; do not add it to a live configuration
manually. The rollback gate requires a paused run mode and must keep the
latest contents of the original mailbox and its 0.4 activation permit.
It must revoke the newer startup permit without restoring an older mailbox.

For a 0.4 return, use the exact qualified 0.4 package or rebuild from its
qualified source checkpoint (`74fd606d`). The activation and cutover build
options on this checkout do not reproduce their historical release bytes.
See `docs/session-crew-production-supervision.md` in the source repository
for verification steps and what each receipt covers.

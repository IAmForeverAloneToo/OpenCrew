# Session Crew 0.4 mailbox cutover and recovery

This procedure is rehearsed against synthetic local mailboxes. It is not an
instruction to replace the installed plugin or the live database. The 0.4
development package and the current installer still reject a production
schema-2 installation. See [the existing installer limits](session-crew-upgrade.md).

## The decision before starting the new service

| Recorded state | Authoritative data | Recovery action |
| --- | --- | --- |
| No prepared copy, no cutover intent and no conflicting artifacts | Original schema-1 mailbox | Use the unchanged 0.3.1 code and original mailbox. Do not assume it is safe if a journal is missing but candidate artifacts exist. |
| Verified prepared copy, no cutover intent | Original schema-1 mailbox | Either abandon the prepared branch or verify it is still current before authorizing cutover. A changed original makes an old copy unusable. |
| Durable cutover intent, even with no successful startup receipt | The exact schema-2 candidate named in that intent | Keep that database and its SQLite sidecars. Verify identity and schema, pause new run work, then restart verified schema-2-compatible code on the same mailbox. |
| Torn journal, missing or changed current mailbox, or uncertain host ownership | Not established | Stop. Do not select a snapshot, lower `user_version`, retry the migration, or resend work. Reconcile the journal and disk state first. |

The critical boundary is the durable intent **before** a schema-2 service can
admit work, not whether the service later returns a successful readiness
receipt. The fixture seals the intent in an exclusive file before appending
it to the journal. A lost complete journal tail leaves the matching seal
forward-only; a torn or contradictory record blocks both branches.
Restoring the old backup after that boundary would omit new work.
It is not a valid rollback. The approved behavior rollback is pausing new
runs while keeping the latest schema-2 mailbox. Previously committed mail may
still be admitted normally; a pause does not cancel worker turns or revoke
already admitted mail.

## Qualification result

The exact 0.3.1 release (schema 1) and previously qualified 0.4 development
release (schema 2) completed all six rehearsal checks in the private Windows
OpenCode 2.2.5 profile. The prepared copy preserved all 16 legacy tables and
59 schema objects. It had 73 schema objects after adding run storage. After
cutover, the fixture created three run assignments and stored an applied
submission. The same-schema pause and recovery left five native inbox
admissions intact, each with a distinct message ID, and no assistant turns.
The original schema-1 branch was not brought back after cutover. All three
private service launches used distinct PIDs and their processes were stopped.

The final passing receipt is `crew-migration-fixture-twQy4Y/migration-qualification.json`.
The loader also refused three attempted launches: 0.4 before cutover, 0.3.1
after cutover, and recovery while runs were active. It rechecks the recorded
mailbox identity and paused epoch immediately before spawning the service.
File identities use exact decimal strings obtained from 64-bit filesystem
values; ordinary JavaScript Numbers rounded real NTFS IDs on this host.

The earlier fixture `crew-migration-fixture-DWLeo4` stopped on the strict
reopen allowlist because `.cache`, an expected private service directory,
was missing from it. It was not counted as a pass. The supported fixture
layout now includes that exact plain directory and still rejects unknown
entries. The source suite passed 629 tests with one existing Windows skip.
Directory junction and file hardlink refusals were exercised. The individual
file symlink negative did not run because this host denied creating one.

## Rehearsal

Use Windows with the OpenCode 2.2.5 bundled service, Node 24 and Git. The
local repository must contain the 0.3.1 source commit
`d47186efeaf4e5451a8b92afb013f61c856e4cd3`. Pass a direct package child of
`%LOCALAPPDATA%\Temp\opencode\sl-manager-<10 lowercase hex digits>`, with
manifest SHA-256 `987d5b25a143b50d7b76ca0edb7ca04282f9e06594b84e6b1d29a0b0759680e7`:

```text
node scripts/verify-session-crew-mailbox-migration.mjs <exact-qualified-0.4-package-directory>
```

The verifier uses the exact 0.3.1 release as a baseline, creates a private
service profile under the approved temp root, and uses only synthetic
sessions. It never launches Electron, reads a live mailbox, or changes the
installed plugin. It hashes the real config and service registration only
to check for changes; it does not parse or print them. It reads the compiled GUI from the fixture service and
verifies the location-scoped data RPC. This is not a second visual GUI check;
see [the exact package's earlier Desktop qualification](session-crew-run-panel.md).

The copied mailbox is prepared while the owning fixture service is stopped.
Windows can leave WAL/SHM files after the process has stopped. The verifier
asks SQLite to checkpoint the owned source and proves its logical fingerprint
is unchanged. SQLite can remove cleared sidecars; the verifier never unlinks
them itself. A failed checkpoint or unsettled source blocks preparation, but
sidecar checks alone are not proof that every writer stopped. SQLite backup
is used instead of copying an open `.db` file: committed work can still be in
`-wal`. The operator script validates `integrity_check`, old
schema objects and every legacy row in an ordered, typed SQLite snapshot.
It adds the run storage and version marker in one transaction and verifies
the new mode is paused. The backup is a separate retained pre-cutover record.
Receipt hashes detect drift; they are not signatures or proof of legal chain
of custody.

Once the new test service is open, the verifier exercises the exact package
tool handlers through a synthetic host adapter. The private native service
accepts mail in its actual inbox. For the fixture, sends are queued without
requesting a model turn. The test inspects both the plugin records and the
native inbox, keeps the same native sessions and current mailbox across
recovery, and separately checks the original remains unchanged. New run
assignments and reports must survive. Every admitted inbox ID must have an
exact match in both the harness's attempt records and the mailbox's durable
attempt counter. A deduplicated inbox row alone does not prove a single attempt.

## Requirements for any later live change

- Get separate approval for the exact deployment and deployment window.
  Do not use the stage path, fixture journal, or environment overrides to
  bypass the production guard. Qualify the actual activation artifact and
  its same-schema recovery code, not just an earlier staged build.
- Use a quiet window. Verify the real host and all writers have stopped
  and hand off or resolve in-flight deliveries/permission waits before the
  snapshot. A SQLite transaction lock alone cannot prove no service will
  start later or no native message was already admitted.
- Keep a verified baseline, a separately retained pre-cutover backup, and
  a durable record binding the current package and mailbox. Check that the
  actual starting mailbox is supported; never infer a complete schema from
  `user_version` alone.
- Start compatible code only after the prepared state is independently
  verified. Keep new runs paused through startup verification. Decide about
  enabling them separately. Never use 0.3.1 against a version-2 mailbox.

The gates cover controlled process exits and restarts with synthetic data.
The bundled executable is identified by installed path, actual listener PID
and API version, not by a signed binary attestation. If the verifier itself
is killed, reconcile its private child before touching the fixture again.
They do not promise recovery from disk loss, arbitrary concurrent writers,
or a lost journal after an unverified filesystem or hardware failure.

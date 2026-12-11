# Session Crew upgrade and rollback

Use this supported helper for an existing Windows Desktop installation. It
updates plugin files and, if requested, the standalone skill. It does not
change OpenCode config, migrate or restore the mailbox, restart the host, or
confirm the running plugin loaded new code. Never use it while Session Crew
work, blocking calls, or unresolved permission prompts are active. Close the
app if the installation window cannot be kept quiet; OpenCode must not load a
partially swapped release as a normal run. Each file replacement is verified;
the whole directory is not replaced in one transaction.

The plugin release version is in `session-crew-manifest.json`. Do not use the
repository's root `package.json` version to identify the plugin.

1. Build the release with `node scripts/build-session-crew.mjs <new-dir>`.
   Qualify that exact directory with `scripts/verify-session-crew-release.mjs`
   against the Windows 2.2.5 host. Keep the native staged receipt and confirm
   its `manifestSha256` is the package manifest's SHA-256. Starting with 0.3.1,
   the installer also requires the hosted renderer's scoped RPC check. A
   draft result does not qualify a different build.
2. Supply a reviewed baseline with every installed relative file path,
   including the installed manifest and any separately approved legacy extras:
   `{"schemaVersion":0,"mailboxSchemaVersion":0,"files":[{"path":"index.js","sha":"<SHA-256>"}]}`.
   Use the existing release manifest hashes for its files. Independently
   verify any extras before adding them. A baseline computed from unknown live
   bytes alone is not a trusted baseline. An unversioned 0.2.1 mailbox is `0`;
   Session Crew 0.3.0 uses `1`. The helper never touches the SQLite file.
3. Run `node scripts/session-crew-install.mjs preflight --package <dir> --live <plugin-dir> --baseline <json> --proof <staged-json> --backup-root <durable-dir> --host-pid <pid>`.
   Use a backup directory outside the installed plugin, repo, and Temp, such as
   `%LOCALAPPDATA%\OpenCode\SessionCrew\backups`. The PID comes from the actual
   paired Desktop host at qualification; never supply a guessed PID. For the
   standalone skill add `--skill <absolute-SKILL.md> --skill-baseline <old-sha>`
   or `--skill-baseline absent` to install it for the first time.
4. Review preflight, confirm the planned files and rollback path, get approval
   for the live change, then use the same arguments with `apply`. Keep the
   resulting backup directory and receipts. Verify the loaded plugin with the
   same Desktop qualification script using `--installed`. A successful
   `apply` means file hashes matched, not that the host loaded the release.
5. To restore the known baseline, get approval for rollback and run
   `node scripts/session-crew-install.mjs rollback --backup <exact-backup-dir>`.
   Stop if drift is reported. Verify the restored files and separately verify
   native behavior. A code-only rollback to 0.2.1 reintroduces its 30-day
   housekeeping; review retention before starting that version. Never restore
   an older mailbox over new assignments or results.

The helper's hashes detect drift from the selected release and baseline. They
are not package signatures, and a local test receipt is not an authenticity
proof. Keep only trusted files in the release and backup locations.

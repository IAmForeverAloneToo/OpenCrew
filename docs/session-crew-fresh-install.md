# Fresh Session Crew install on Windows

This installer is for a blank OpenCode profile. It installs the exact keyless
Session Crew 0.5.0 release alongside the qualified OpenCode Desktop 2.2.5
service. It does not update Desktop, download packages, merge a configuration,
or upgrade an existing Session Crew mailbox. Development features are not
included.

## Operator workflow

Use Node.js 24.20 or later and the exact qualified release directory. Close
OpenCode Desktop, the TUI and the background service before running the
commands. The installer does not stop or start any of them.

```powershell
node scripts/session-crew-install-fresh-windows.mjs preflight --package 'C:\path\to\qualified\package'
node scripts/session-crew-install-fresh-windows.mjs apply --package 'C:\path\to\qualified\package' --approve '<approval from preflight>'
```

Preflight writes nothing. If the profile already has configuration or a Crew
installation, stop. This is not an upgrade command. The operator's approval
is for the reported target and package, not for any future attempt involving
a different target or existing state.

The new mailbox starts empty and paused. No operator key is required or
generated. The two startup markers accompany the exact mailbox and release;
their names do not mean an older plugin had to be installed. Manual
coordination is available after opening OpenCode. Starting or resuming other
features still requires their own controls and permissions.

If installation is interrupted, do not remove or overwrite a partial install
to clear the refusal. Preserve the files for inspection. No retry should
replace an existing mailbox, package, or OpenCode configuration.

## Qualification

The verifier `node scripts/verify-session-crew-fresh-install.mjs` uses its own
temporary profile and a private copy of the real Windows 2.2.5 service. It
checks the release hashes, paused mailbox, installer-written registration,
native tool execution, and same-mailbox reopen after a service restart. Its
model transport is scripted. It does not exercise the Desktop window or
change the installed plugin.

# Session Crew 0.5 upgrade and return to 0.4

Use this procedure only for the qualified 0.5 package on Windows OpenCode
Desktop 2.2.5 with the exact 0.4 activation release already installed. It is
not a fresh installer. It does not replace the mailbox, change OpenCode
configuration, or start or stop OpenCode.

## Upgrade while closed

1. Pause runs. Let current work settle, then quit Desktop, TUI, and the
   managed service. Pause blocks new run work; it does not cancel admitted
   work or interrupt a session.
2. Obtain the qualified 0.5 package and its **installer** qualification
   receipt. The separate runtime receipt is not sufficient. No signing key
   is needed for manual runs.
3. Run `preflight`. Use the returned approval only for the exact state and
   arguments you just reviewed.

```powershell
node scripts/session-crew-install-supervision.mjs preflight --package $package --proof $installerProof
node scripts/session-crew-install-supervision.mjs apply --package $package --proof $installerProof --approve $approval
```

No supervisor should act on first launch. Runs stay paused, with no grant
published. If apply stops part way through, do not try another apply or open
OpenCode to see what happened. Use `preflight` to identify the sealed plan,
then `recover` to return to exact 0.4. If the tool reports ambiguous state,
retain the files and reconcile the reported problem before continuing.

## Optional: authorize automatic reviews

Only if you want automatic reviews, include `--operator-public-key $publicKey`
in both upgrade commands and compare the preflight fingerprint with the
independently obtained operator fingerprint. Keep the private key outside
OpenCode's access. A keyless install will not draft, publish, or act on a grant.

The manager starts the three authors manually. To authorize reviews, use
the controls from a local terminal, not an agent tool.

```powershell
node scripts/session-crew-supervision-control.mjs status
node scripts/session-crew-supervision-control.mjs resume
node scripts/session-crew-supervision-control.mjs draft --manager $manager --run $run --ttl-minutes 10 --out $unsignedFile
```

Review and sign the draft using `scripts/session-crew-sign-grant.mjs` in the
operator's separate signing environment. Bring back only the signed grant.

```powershell
node scripts/session-crew-supervision-control.mjs publish --grant $signedFile
node scripts/session-crew-supervision-control.mjs pause
```

The grant binds one run, its three exact author attempts, and the active
mode epoch. Pause invalidates it, and resume never renews it. Publication
does not overwrite an existing grant. This release does not offer online
grant rotation. A notice that a run is ready is not an approval.

## Return to 0.4 while closed

Pause and close OpenCode as above. Run `preflight` with the same package and
receipt. If a key was provided at install, pass the same key to `preflight`
and `recover`. If it confirms the expected sealed plan, run:

```powershell
node scripts/session-crew-install-supervision.mjs recover --package $package --proof $installerProof --approve $approval
```

Recovery returns the retained exact 0.4 code, not an old SQLite snapshot.
It keeps the latest records and original activation permit on the same
mailbox file. It archives the 0.5 permit and any current grant outside plugin
discovery. It does not interrupt work, resend work, or approve a run.

## Qualification boundary

`node scripts/verify-session-crew-production-install.mjs` rehearses the
offline code switch and rollback using a private Windows service, an isolated
home, and synthetic work. No production signing key or real user data
is used. A missing or failed receipt is not an approval. Production use
requires its own explicit maintenance window and decision.

Run the verifier from a clean Windows checkout with the bundled OpenCode
2.2.5 service and both retained qualification kits in place:

| Under `%LOCALAPPDATA%/OpenCode/SessionCrew` | Required inputs |
| --- | --- |
| `qualified/0.4.0-4c79161f6aa4` | The qualified `package`, activation receipt and exact `recovery-source-74fd606d` checkout |
| `development-proofs/production-runtime-07de07646a25` | The exact `private-candidate` 0.5 package and `production-supervisor-qualification.json` |

The verifier checks the pinned bytes of these earlier artifacts. It does not
rebuild them from the current tree. After a successful rehearsal it writes
`production-install-qualification.json` in the reported fixture directory.
The receipt checks consistency with the package, host and source inputs. It
is not a signature, a substitute for the retained evidence, or permission to
install on another profile.

# Automatic run supervision

> [!IMPORTANT]
> Not part of the installed plugin. The supervisor code is kept in the
> repository but no normal build wires it in. Review runs are advanced by
> their manager.

The supervisor can move one [review run](review-runs.md) of one exact manager
forward without a model turn: once all three author outputs are confirmed it
dispatches the fixed review round, and once three reviews are confirmed it
marks the run **ready for decision**. It never approves, replaces, cancels or
starts runs.

- It acts on assignment attempts, exact report proofs and native admission
  receipts, not on transcripts, idle status or what workers say in chat.
- A shared SQLite claim allows at most one automatic action per run and phase
  across timers and restarts. A lost or expired claim is never reissued; the
  manager can still reconcile by hand. A missing or inconsistent receipt, a
  partial dispatch, a closed attempt, a reported block or a changed author
  proof stops it and needs manual attention.
- It records stalls, blocked or uncertain cases and ready-for-decision events
  as passive notices, without copies for repeated observations. Notices show
  as read-only history in the Runs view and never wake the manager.
- Pausing stops new automatic dispatch, not work already committed.

`node scripts/build-opencrew.mjs <new-output-directory> --supervision-stage`
builds a separate development package with a stage supervisor that only runs
against a dedicated synthetic `crew-supervisor-*` mailbox and an explicit
opt-in file. `test/messaging/run-supervisor.test.js` covers concurrent
supervisors, a crash after claiming work, stale proofs, admission failures and
deduplication after reopen.

The signed-grant supervisor in `src/messaging/supervision/production-host.js`
is the intended release path. Its grant format follows.

## Supervisor grant

A supervisor grant authorizes the fixed review round for one run. It does not
start the author round, choose new workers, approve work, or grant tool access.
The installer chooses the operator's public key separately. The operator signs
from a trusted machine or account that OpenCode cannot access. The plugin and
its staging or deployment helpers never receive the private key.

The signed payload, in canonical property order, is:

```text
{ version: 1, purpose: "opencrew/fixed-review-v1",
  grantID, packageSha256, mailboxIdentity: { dev, ino }, epoch,
  runID, manager, projectID, directory, authorDigest, issuedAt, expiresAt }
```

`grantID` and `epoch` are lowercase UUID v4. Hashes are lowercase SHA-256.
Mailbox IDs are canonical unsigned 64-bit decimal strings, not JSON numbers.
The file number is nonzero. Session
and run IDs must be exact and bounded. `directory` is an absolute native
location; comparison is case-insensitive on Windows, not on POSIX. Times are
UTC milliseconds, with a maximum signed lifetime of 24 hours. An expired
grant, a future-issued grant, or a grant outside the active mode epoch is
not authority. The three author slot identities and current assignment
attempts are frozen by `authorDigest`. Replacing an author needs a new grant.
The runtime requires the host's exact project ID as well as its directory.
A missing project ID does not authorize even a correctly signed grant.

The signed envelope is `{ payload, signature }`. Encode signatures as
unpadded base64url. Bytes signed are compact UTF-8 JSON of the normalized
payload in the field order above. At the file boundary the envelope itself
must be canonical compact UTF-8 JSON, with no trailing newline, extra
properties, duplicate keys, or hidden fields. The verification key comes from
an independent installer-controlled trust pin and is not carried by the grant.
The profile's code, database, installer and trust pin must themselves be
protected. Signing is not a sandbox for tools or a defense against a process
that can rewrite the installed code or the trust pin.

Pausing stops new automatic dispatch. A subsequent resume uses a new epoch;
old signatures cannot turn supervision back on. Removing a grant can stop
future actions, but pasting the same unexpired grant back into the same epoch
would restore the authorization. Use pause to invalidate it. Neither action
cancels an assignment or recalls work already admitted to OpenCode.

## Offline signer

In a separate trusted environment, `node scripts/opencrew-sign-grant.mjs
public <operator-key-file>` prints the public SPKI pin on the first line and
its SHA-256 fingerprint on the second. The `sign` command takes the canonical
draft, an unencrypted Ed25519 PKCS#8 PEM file, and a new output path, in that
order. It never writes over an existing file. The command refuses expired
drafts and reads no OpenCode state. Keep the private key outside the account
used by OpenCode; only the public pin and signed grant are transferred. The
offline signer is not shipped inside the plugin.

# Supervisor grant contract

A supervisor grant authorizes the fixed review round for one run. It does not
start the author round, choose new workers, approve work, or grant tool access.
The installer chooses the operator's public key separately. The operator signs
from a trusted machine or account that OpenCode cannot access. The plugin and
its staging or deployment helpers never receive the private key.

The signed payload, in canonical property order, is:

```text
{ version: 1, purpose: "session-crew/fixed-review-v1",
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

In a separate trusted environment, `node scripts/session-crew-sign-grant.mjs
public <operator-key-file>` prints the public SPKI pin on the first line and
its SHA-256 fingerprint on the second. The `sign` command takes the canonical
draft, an unencrypted Ed25519 PKCS#8 PEM file, and a new output path, in that
order. It never writes over an existing file. The command refuses expired
drafts and reads no OpenCode state. Keep the private key outside the account
used by OpenCode; only the public pin and signed grant are transferred. The
offline signer is not shipped inside the plugin.

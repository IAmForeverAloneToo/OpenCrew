# Standalone workers in Session Link

Deployed to the authorized installed plugin on 2026-11-26, Windows OpenCode
2.2.5.

## Contract

- `session_link_hire` creates a root session. `parent` is an optional manager
  session ID in the worker ledger; it is never sent to OpenCode as `parentID`.
- The worker uses the designated manager's existing project and exact working
  directory. `directory` is now an optional absolute output path inside that
  directory. The folder must exist. It is mentioned in the mission but is not
  passed to the native placement API. Relative paths, missing paths and
  junctions that escape the manager directory are rejected before creation.
- OpenCode's plugin `session.create` runs at the caller's location. For a
  manager at another location, the plugin queues a native move and waits for
  read-back before recording the hire or sending its first mission. Move
  admission alone did not update the observed project in the native test.
- The selected agent's native permissions still apply. Explicit `ask` and
  `deny` rules on the caller and manager are retained on the new worker; the
  worker does not inherit their `allow` rules. This is not a filesystem sandbox.
- A failed placement does not send the mission. The plugin attempts to archive
  the unstarted session, reports whether that was confirmed, and never deletes
  it. Concurrent hires cannot both reserve the same active worker name.
- Existing workers, transcripts and project records remain unchanged. Pinned
  2.2.5 has no supported update to detach an existing child's `parentID`.
  Moving a session can change its project but does not make it a root.

## Verification and replay

- `npm test`: 308 tests, 307 passed, one existing Windows symlink-privilege
  skip. Controlled-host messaging regression: 11 passed.
- The real desktop background server passed 14 checks with a staged copy in
  synthetic directories, then the same 14 checks using the installed plugin.
  Checks included the root-list query used for user-visible projects, a direct
  user prompt, a worker's report back to its manager, native permission denial
  against a non-denied control, cross-project placement, and a project registry
  check that the requested output folder did not become a project. Installation
  and verification used the same server PID. Temporary test plugin config was
  removed; test sessions were archived, not deleted.
- Future deployments must keep the existing delivery fix and add
  `src/messaging/worker-placement.js` and `src/messaging/standalone-hire.js` at
  the installed `dist/` root. Apply `patches/session-link-standalone-hire.patch`
  to the delivery-patched plugin in a staged copy first, then re-run both test
  gates. The staged patch replay was checked with `git apply
  --ignore-space-change` for CRLF/LF differences and compared after newline
  normalization. Do not overwrite an unrelated installed change.

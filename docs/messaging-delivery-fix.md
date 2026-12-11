# Session-link delivery hotfix: inflight-v1

Deployed on 2026-11-19 to the separately installed plugin. This is a transport
fix.

## Root cause

The live plugin passed `delivery: "queue"` for every synthetic mail. On pinned
OpenCode 2.2.5, that means next-turn input, not a mid-work update. Its inbox
promotes only one such queued input at an input/idle boundary. A long manager
turn therefore accumulated reports; each later turn exposed another old report.

Five exact reports were traced across the mailbox and native transcript:
`sl_mwmztfic_4z1zt7k2`, `sl_mwmzvvj2_hsr146nc`,
`sl_mwmzxqn9_lgn6z7gt`, `sl_mwmzz6uc_hckl5w7m`,
`sl_mwmzzwg5_v65s7v2a`. Each had one attempt, native admission in 5–7 ms,
and exactly one originating synthetic transcript entry, roughly 2h46m later.
For example the first was admitted at 03:31:00.427 UTC but promoted at
06:18:35.873 UTC. This observed symptom was not a retry-duplication event.

The plugin also called admission “delivered” and claimed the target was awake
or executing without checking either condition.

Pinned source references:
- `anomalyco/opencode`, tag `v2.2.5`,
  `packages/core/src/session/inbox.ts`: `promote`, `nextPromotable`, `reconcile`.
- `packages/core/src/session/session.ts`: `synthetic`, `steerInbox`.
- `packages/schema/src/session-message.ts`: message ids require the `msg_` prefix.
- The running host's OpenAPI: `PATCH /api/session/{sessionID}/inbox/{inboxID}`
  with `{"delivery":"steer"}` changes a pending item's mode and wakes execution.

## Narrow changes

- `send`, `ask`, and `converse` use `steer`: eligible at the next step boundary
  during ongoing work. This does **not** interrupt a running tool/provider step.
- Task assignments and initial hire missions retain deliberate `queue` ordering.
  Unknown future mail kinds conservatively remain queued.
- Each mail maps deterministically to a `msg_session_link_<sha256>` id. Native
  reconciliation makes retries idempotent across the admission/receipt window.
  This is not retroactive protection for unknown ids created by the old code.
- New envelopes display their source creation time; receipts distinguish inbox
  admission from reading, execution and completion.
- The legacy SQL status `delivered` and column `delivered_at` are retained for
  compatibility. They mean **admitted**, not read or finished.

Source policy: `src/messaging/delivery.js`. Integration patch:
`patches/session-link-inflight-v1.patch`. The installed copy has the helper at
`~/.config/opencode/plugins/opencode-session-link/dist/delivery.js` beside the
patched `dist/index.js`. Future updates must retain both, or explicitly rebase
the patch; do not blindly overwrite a changed plugin.

The other five original installed-plugin files were also verified unchanged.
The helper is byte-identical to the staged/source copy and the tested index is
byte-identical to the deployed index. All seven live plugin locations logged
`delivery policy: inflight-v1`; no application restart was required.

## Verification and preservation

- `npm test`: **227 tests, 226 passed, 0 failed, 1 existing Windows symlink
  privilege skip**. Five new ordinary policy/receipt tests are included.
- `node scripts/verify-session-link-stage.mjs <trusted-plugin-dist/index.js>`:
  **11/11 controlled-host checks** against the actual staged plugin, including
  all 11 tool registrations, real send/assign paths, and simulated response loss
  after admission followed by an idempotent retry. This is not a native-host test.
- Separate native-host checks passed: duplicate admission while pending and
  again after promotion; one resulting message, no second queued item.
- A separate synthetic idle session woke, called the real installed send tool,
  and its acknowledgement entered the manager while that same manager execution
  remained busy. The native message metadata confirms `delivery: "steer"`.
- **17** old queued manager reports were promoted through the native API, never
  deleted or resent: 16 from the diagnostic snapshot plus one that arrived
  during diagnosis before deployment. Every original message id, full text,
  description and metadata was checked against the preserved payload. Final
  native manager plugin-inbox count: **0**.

No real user data was accessed for qualification. Synthetic
test-session history remains retained. No native OpenCode database was edited
directly. Mailbox/native snapshots were taken using SQLite's backup API, not by
copying a live database file without its WAL.

Local raw verification artifacts:
- `%LOCALAPPDATA%/Temp/opencode/session-link-delivery-BHIFz5/`:
  database snapshots, exact API schema, preserved backlog manifests and
  `final-audit.json` (all 17 payload hashes and native-state assertions).
- `%LOCALAPPDATA%/Temp/opencode/session-link-delivery-stage-nWTBTz/`:
  all six original installed files, their manifest, and the tested candidate.

## Remaining boundaries

This does not implement assignment-generation acknowledgements, multipart result
bundling, artifact-qualified job completion or recovery supervision. Those are
separate controller/protocol work, not properties of successful mail delivery.
No claim is made that every integration/third-party plugin behavior or arbitrary
crash interleaving was exhaustively tested.

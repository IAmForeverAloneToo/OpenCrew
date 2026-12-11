# Worker model controls

`session_link_hire` can select the exact provider, model and reasoning effort
before starting the first mission. Use `model: "providerID/modelID#effort"` or
give `model` and `effort` separately. A bare model ID uses the configured default
provider. `variant` is an alias for `effort`. Multiple forms must
agree if supplied together. With neither model nor effort, the worker stays
unpinned and uses its normal configured agent or project default.

`session_link_set_model` takes the exact worker name or full session ID and at
least one of `model`, `effort` or `variant`. Effort alone keeps the worker's
model (including its effective model if it was unpinned); model alone uses that
model's default settings. `effort: "default"` removes the variant override but
keeps the model pinned. The roster shows the selection or marks it unpinned.

Both operations check the available model IDs and variants in the worker's
location, not the hiring session's. Errors list valid variants when the model
is available, and an invalid hire does not create a native session. The
OpenCode 2.2.5 plugin `model.list`/`default` operations are location-bound, so
Session Link uses the model surface of the target location's instance. If it
cannot establish the target location and catalogue, it refuses to guess.

Only the manager stored in the active hire record can switch a worker through
this tool. That check uses the ledger, not OpenCode's native parent relationship.
The native gate uses standalone hires. The tool does not modify user-facing model controls
or the provider's enforcement. Native model switch updates the pin used for
subsequent model requests and adds a `model-switched` timeline marker. It does
not interrupt an in-flight request, wake an idle worker, or rewrite prior
messages. A model change via another OpenCode client can still supersede it.

## Release verification

- Deployed on the Windows OpenCode 2.2.5 desktop on 2026-11-26 without a
  service restart. Staged and installed native runs each passed 14 checks.
  The suite passed 317 tests with one existing Windows privilege skip, and the
  controlled-host messaging regression passed 11 checks. All 13 locations
  loaded at verification registered the feature; the original demo worker was
  unchanged.
- Source: `src/messaging/worker-model.js`. Replay
  `patches/session-link-worker-model.patch` on top of the installed standalone
  hire patch in a staged copy and place the helper at `dist/worker-model.js`.
  Preserve the standalone and in-flight delivery helpers.
- Run `npm test` and `node scripts/verify-session-link-stage.mjs <candidate/dist/index.js> 12`.
- Native gate: `node scripts/verify-worker-model-native.mjs <stage-root> --stage`;
  after deployment repeat with `--installed` against the same fixture project
  paths. The stage config is isolated to synthetic projects with a separate
  mailbox and tool namespace. Test sessions are archived, not deleted.
- The native checks inspect the first and post-switch assistant message model
  metadata, saved model selections, caller ownership, rejection before
  mutation, model-default behavior, and cross-project catalogue lookup. Model
  metadata proves OpenCode's selection, not the provider's internal budget.

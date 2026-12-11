# Model tiers

A tier picks a worker's model by the size of the job, from the models the
person set in the plugin options. If `tier` is not offered, tiers are off.

| Tier | For |
| --- | --- |
| `light` | searches, quick checks, reading logs |
| `standard` | everyday fixes and features |
| `strong` | reviews, design work and hard bugs |

- At hire: `opencrew_hire` with `tier`. `model` and `tier` together are
  refused; name a `model` only when the user names one. An `effort` still
  applies on top of the tier.
- Per task: `opencrew_assign` with `tier` moves the worker to that tier
  before the task arrives, without waking it. Leave it out to keep the
  worker's model. Move a cheap worker up for one hard task instead of
  hiring another.
- Any time: `opencrew_set_model` with `worker` and `tier`, `model` or
  `effort`. It does not wake the worker.
- A hire with `agent` set to a role agent and no tier takes that agent's
  tier (`opencrew-explorer` light, `opencrew-fixer` standard,
  `opencrew-reviewer` strong).

## Budgets step tiers down

When the budget over a worker is at 80% or more, a tier you choose steps
down one (`strong` to `standard`, `standard` to `light`); for a new hire the
crew budget counts. A worker already on a tier steps down once a month when
its spend crosses that line, and the `BUDGET WARNING` names who moved. A
model you named is never changed.

## When a model fails

A `STALLED ASSIGNMENT` that says the model call failed, or a
`WORKER FAILED` notice, quotes the provider's error (out of credits, a
usage limit, an unknown model). Retrying on the same model fails the same
way: switch the worker with `opencrew_set_model` (another `tier`, or a
`model`), then retry with `retry_of`, or hand off with `handoff_of` to a
worker on another model. If every tier fails, tell the user.

# Workers

A worker is an ordinary top-level OpenCode session that a manager session
hired with `opencrew_hire`. It keeps its context between tasks, shows up in
your session list, and you can open it and talk to it like any other session.
Ownership is recorded in OpenCrew's worker ledger, not in OpenCode's
parent/child relationship.

## Hiring

`opencrew_hire` takes a `name`, a `role`, a `mission` (the worker's first
turn) and optionally `model`, `effort` and `directory`.

- **Where the worker runs.** The worker uses the manager's project and exact
  working directory. If the manager is at another location than the session
  that calls the tool, OpenCrew moves the new session there and waits until
  OpenCode confirms the move before it records the hire or sends the mission.
- **Output folder.** `directory` is an optional absolute path inside the
  manager's directory. It must exist. It is named in the mission, but the
  worker still runs in the manager's project. Relative paths, missing paths
  and links that lead outside the manager's directory are refused before
  anything is created.
- **Permissions.** The selected agent's own permissions apply. Explicit `ask`
  and `deny` rules of the caller and manager are carried over to the worker;
  their `allow` rules are not. This is not a filesystem sandbox, and rules are
  copied once at hire time, not kept in sync.
- **Failures.** If placement fails, the mission is not sent. OpenCrew tries
  to archive the unstarted session and says whether that worked; it never
  deletes it. Two hires at once cannot take the same active worker name.

## Models and reasoning effort

Pick the model when you hire, or change it later.

- At hire: `model: "providerID/modelID#effort"`, or `model` and `effort`
  separately. `variant` is another name for `effort`. If you give more than
  one form, they must agree. With neither, the worker uses its agent's or
  project's default.
- Later: `opencrew_set_model` with the worker's name or session ID and at
  least one of `model`, `effort` or `variant`. Effort alone keeps the model;
  model alone uses that model's default settings. `effort: "default"` removes
  the effort override and keeps the model.

Model IDs and variants are checked against what is available at the worker's
location, not the hiring session's. Errors list the valid variants, and an
invalid hire creates nothing. A bare model ID works only if exactly one
provider offers it there; otherwise use `providerID/modelID`.

A model change applies to the worker's next model request. It does not
interrupt a running request, wake an idle worker or rewrite earlier messages.
Choosing a model for the worker in another OpenCode client can still override
it. Only the worker's recorded manager can change its model with this tool.

The roster (`opencrew_workers`) and the panel show each worker's model and
effort, or the default it falls back to.

## Hiring for another manager

By default a session can hire only for itself. `opencrew_hire` takes an
optional `parent`, the session ID of the manager the worker will report to,
but it is refused unless a trusted operator allowed that pairing with
`hireDelegations` in the plugin options:

```jsonc
{
  "options": {
    "hireDelegations": [
      { "caller": "ses_...", "manager": "ses_...", "projectID": "..." }
    ]
  }
}
```

Each entry needs the exact `caller`, `manager` and `projectID`. Wildcards are
not accepted, and identities written in mission text are ignored.

## Stopping and firing

- `opencrew_stop_worker` interrupts the worker's current model turn. Work it
  already did and programs it started are not undone.
- `opencrew_fire` retires the worker. Its session and transcript are kept. Its
  unfinished assignments are closed in the same step and listed in the reply;
  submitted work still waits for your review.

## Boundaries

Worker ownership applies to OpenCrew's tools. It is not an operating system
sandbox. Messages between sessions are for coordination; keep credentials and
sensitive files out of them.

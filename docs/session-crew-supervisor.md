# Session Crew supervisor, stage 2

This is a development integration, not part of the installed 0.4.0 runtime.
It supervises one run belonging to one exact manager. No agent tool or panel
can enrol a run, change the binding, or start the timer.

## What advances

The manager still prepares the run and dispatches its authors. The supervisor
uses the current assignment attempts, exact report proofs, and native
admission receipts, not transcripts, idle status, or worker claims in chat.
It can dispatch the fixed review round after all three author outputs are
confirmed. It then reconciles three confirmed reviews to **ready for
decision**. It never approves, replaces, cancels, or starts new runs.

While a claim is in flight, the supervisor waits for its durable receipt. A
missing or inconsistent receipt, partial dispatch, closed attempt, reported
block, changed author proof, or failed admission requires manual attention.
An early pending or failed review admission also stops dispatch of later
slots in that round. Admission does not mean pickup or completion.

## Recovery and notices

- A shared SQLite claim gives at most one automatic action per run and phase
  across timers and restarts. A lost or expired claim is never reissued. A
  manager can still reconcile manually through the existing run engine.
- Before committing even one review assignment, recheck the active epoch,
  claim, exact current author proofs, and preceding review receipts. Pause,
  timer stop, or an expired claim prevents future commits, not delivery of
  already committed work. The stage claim deadline is two minutes; this is
  not a cancellation timeout for a worker or model request.
- Record distinct stalls, blocked or uncertain cases, and ready-for-decision
  events as passive, durable notices. Repeated observations of the same
  situation do not add copies. Stall means no durable progress for the
  configured interval, not proof of a hung process. Nothing wakes a manager.

## Private host opt-in and visibility

`node scripts/build-session-crew.mjs <new-output-directory> --supervision-stage` produces a distinct development
artifact. Normal and activation builds omit the supervisor implementation.
The stage entry only accepts an explicit `SESSION_LINK_DATA_DIR` pointing
to a dedicated `crew-supervisor-*` mailbox in the private temp profile.

At plugin setup, the fixture operator's `supervision-stage-opt-in.json`
binds the run, manager, native project, exact location, and physical mailbox
identity. Only the matching plugin instance can attach the timer. The file
must be plain and single-link. Missing, invalid, or out-of-scope opt-in keeps
supervision disabled. A permit change, manager locality change observed by
the host, operator pause, or plugin unload stops further work. The guard
rechecks the permit and most recent manager read at assignment commit. This
is a fixture operator's local file boundary, not an OS sandbox or separate
login. Changing files does not revoke work already committed.

Notices appear as read-only history in the Runs view for the enrolled manager
and only on a page containing that run. No task or report body is shown, and
the display selector is not authority. The history is passive and does not
send a message or wake the manager.

## Qualification and release boundary

`test/messaging/run-supervisor.test.js` exercises the exact run and assignment
implementation with dedicated synthetic mailboxes. It covers concurrent
supervisors, a process exit after claiming work, interruption during a host
read, stale proofs, admission failures, and deduplication after reopen.

`node scripts/verify-session-crew-supervisor.mjs` uses a private Windows
OpenCode 2.2.5 background service and a separate, explicitly named supervision
mailbox. It restarts the service, supplies fixed reports without calling a
model, starts the prototype timer, and matches all 12 native inbox entries
to one admission each. This first proof runs the supervisor in the fixture
process, not the host plugin.

`node scripts/verify-session-crew-supervision-host.mjs` exercises the exact
wrapped package in the private 2.2.5 host. It proves no opt-in and a wrong
manager cannot act, unload stops the timer, a full service restart preserves
the pause and original deliveries, and the scoped hosted renderer displays
one passive notice without any extra native admission. Stage transport uses
queue admission without waking models. The renderer test uses a stand-in DOM
with real RPC by default.

With explicit approval, `--desktop-window` also opened a second, isolated
OpenCode 2.2.5 Desktop window and displayed the exact run in its Runs view.
The visible notice read **Ready for your decision. No approval was recorded.**
The original Desktop and service did not restart. Their config, registration,
and OpenCode link-handler target were unchanged, and all four owned test
processes exited. No live supervisor ran. Screenshot and receipt:
`%LOCALAPPDATA%/OpenCode/SessionCrew/development-proofs/supervision-stage-a4e735d5f98f-visual`.

Next: design a separate release and recovery path with a real operator
enrolment boundary. Do not copy these development files into the installed
plugin. For 0.4.0 recovery, use the original qualified source instead of this
development checkout. Its exact Windows checkout bytes and receipt are kept
under `%LOCALAPPDATA%/OpenCode/SessionCrew/qualified/0.4.0-4c79161f6aa4`, in
`recovery-source-74fd606d` and `activation-qualification.json` respectively.

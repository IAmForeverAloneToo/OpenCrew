# Keep going until the job is done

Ask a session once, in plain words, and it works until every part of the job
is finished. You don't have to come back and ask whether it found the answer
to the third question or updated the tracker.

It works for any job with several parts: questions to answer, files to keep
updated, a list of fixes. There is nothing to type. A quick question stays a
quick question.

## How it works

1. **A checklist.** Before it starts, the session writes one item for each
   result you need, from your message and any file it points to
   (`opencrew_checklist`). What it finds on the way is added.
2. **An item closes only with its result and the evidence for it.** "Can't be
   done" needs what was tried and what would settle it. Only you can drop an
   item: the session has to quote your own words, and OpenCrew compares the
   quote with what you typed.
3. **It can't stop halfway.** When the session ends its turn with items open
   and nothing it waits for is running, OpenCrew sends it the open items as a
   message you can see. While workers, queued tasks or background commands
   still run, it waits.
4. **A separate check.** When every item is closed, another session that did
   none of the work compares the results with what you wrote and with the
   real files. It confirms items, reopens them with the reason, or adds what
   the list missed. After three checks that still disagree, the answer tells
   you both views.
5. **Then the final answer**, with anything only you can settle at the end.

A session with [a crew](workers.md) does the same: its workers do the
tasks, and the checklist keeps the manager going.

## Stopping it

- Press **Stop** in OpenCode, or **Stop** on the checklist in the
  [panel](panel.md). It stays stopped until you say to continue or press
  **Continue**.
- Or say so in the chat.

It also stops by itself, and says why, when:

- four rounds in a row changed nothing, or eight closed no item;
- it was sent back 60 times (`keepGoingMaxRounds`);
- the model failed seven times in a row. Before that it waits 1 minute after
  the first failure, then longer each time, up to 15 minutes;
- OpenCode was closed for more than a day with the job unfinished.

After a restart it goes on once OpenCode opens the project again. If OpenCode
was closed or crashed in the middle of a turn, that takes one to two minutes:
OpenCrew first makes sure no other OpenCode window is still working on it.

## In the panel

The **Crew** tab shows the checklist at the top: how far it is, what is open,
what the check sent back, and why it stopped.

## Turning it off

In the panel, open **Settings** (the gear). **Keep going until the job is
done** turns it off for this session, or for every session under **All
sessions**. **Check the result before it finishes** turns off only the
separate check. Both switches work at any time, also while a job runs and in
a panel that `panelActions: false` made read-only.

The same as [plugin options](install.md#plugin-options):

| Option | Default | What it does |
| --- | --- | --- |
| `keepGoing` | `true` | `false` turns it off for every session that did not turn it on. |
| `finalCheck` | `true` | `false` skips the separate check. |
| `finalCheckModel` | the `strong` [tier](workers.md#model-tiers), else the session's own model | The model of the check, as `provider/model`. |
| `keepGoingMaxRounds` | `60` | How often one job may be sent back to its open items. |

## Cost and data

Each time the session is sent back is one more model turn. The check reads the
evidence again, so on a small job it can add half of the job's cost or more. A
job that is done in one turn has only the check on top.

While a job runs, OpenCrew keeps the checklist and the messages you typed in
that session in its mailbox on your computer, because the check reads them and
quotes are compared with them. They are deleted with other finished records
(`retentionDays`).

The check session can't edit files or use the OpenCrew tools. It can run
commands, so it can run your tests.

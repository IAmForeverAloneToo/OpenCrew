# Crew notes

A shared findings board for each crew. Workers post short, structured notes
as they work: what they found, the evidence, how sure they are, and where it
came from. The manager reads one compact digest of what is new instead of
every full report, and opens a single note only when it needs the evidence.
You see the board live in the panel's **Notes** tab and can export it as
Markdown for a write-up.

It suits investigations and any big job where several workers find things:
each worker sees what is already known, repeated findings are counted rather
than copied, and wrong ones are retracted rather than lost.

## How it works

- **One board per crew.** A worker posts to its manager's board. The lead of
  a sub-crew and its own workers post to the board of the manager at the top,
  so one job has one board however the crew is organized.
- **Nobody is woken.** Posting, reading, correcting and retracting a note
  never sends mail or starts a model turn. When a report wakes the manager,
  the notes that are new to it ride in the same message, grouped like a
  digest, so it reads them without a separate call. It can read the board any
  other time with a digest.
- **The manager asks for it.** A worker sees `opencrew_notes` once a task or
  message to it names the tool, or the board already has a note. A crew that
  never uses notes carries no extra tool on its model calls. The manager skill
  tells the manager to add a line like this to the task:

  > Post each finding with `opencrew_notes`. Keep the report short: what you
  > checked and how many notes you posted.

## The tool

`opencrew_notes`, for managers and every worker (with the `"lean"` [tool visibility](workers.md#which-tools-a-session-sees), only the workers of a crew that uses it).

| Action | Fields | Effect |
| --- | --- | --- |
| `post` | `text` (one line), optional `evidence`, `source`, `confidence` (`low`, `medium`, `high`), `kind` (`finding`, `lead`, `ruled_out`, `question`), `tags`, `replaces` | Adds a note. With `replaces` it corrects one of your notes and marks the old one superseded. |
| `digest` | optional `all` | Notes that are new to you since your last digest, grouped by kind, most confident first, without the evidence. Your own notes are left out. `all` shows the whole board. |
| `search` | `q`, optional `kind`, `all` | Words in the text, evidence, source, tags or author name. `all` includes withdrawn notes. |
| `read` | `note_id` | One note with its evidence, source, task and who confirmed it. |
| `retract` | `note_id`, optional `reason` | Withdraws a wrong note. It stays in the export under **Withdrawn**. |

A digest looks like this:

```text
Crew notes: 3 new (12 active).
Findings:
- note_6f83837173 [H ×2] web01 beacons to 203.0.113.7 every 60 seconds · src: web01:/var/log/dns.log · alpha · #web01 #c2
Ruled out:
- note_9a5e89c713 [H] No ransomware notes on db02 · beta
Open questions:
- note_0b44e1a2c9 [M] Did the backup job run on Sunday? · beta
Evidence: action "read" with note_id.
```

`[H ×2]` means high confidence, confirmed by two workers.

### Duplicates and corrections

- A note with the same words as an active note of the same kind (ignoring
  case, punctuation and a few filler words like "the") is not added again.
  From another worker it counts as a confirmation and can raise the note's
  confidence. A different host, address, number or name makes it a different
  note.
- Only the author of a note, or a manager above the author, can replace or
  retract it.

### Limits

| Limit | Value |
| --- | --- |
| Note text | 500 characters, one line |
| Evidence | 2,000 characters |
| Source | 300 characters |
| Tags | 5, each up to 32 characters |
| Active notes per board | 500 (retract or replace old ones) |
| Notes per author | 30 in any 10 minutes |
| Digest | 40 notes or about 6,000 characters per call; call again for the rest |

Past 2,000 notes on one board, the oldest withdrawn notes are deleted.

## In the panel

The **Notes** tab shows the board of the routed session's crew, newest first,
with the number of active notes on the tab.

- **Search** matches words in the text, evidence, source, tags and author.
  Pick a kind to filter, and tick **Withdrawn** to include retracted and
  replaced notes.
- Each card shows the kind, the confidence, how many workers confirmed it,
  the text, the evidence (long evidence opens with **Show all evidence**), the
  author, the source, the tags and the task it came from.
- **+ Note** adds your own note to the board. The manager's digest shows it
  as from the person. **Retract** withdraws a note, with an optional reason.
- **Export** shows the whole board as Markdown, grouped by kind with the
  evidence in code blocks and the withdrawn notes listed at the end. **Copy**
  puts it on the clipboard and **Save .md** downloads it.

The tab refreshes on its own like the rest of the panel. With
`panelActions: false` the tab is read-only; search and export still work.

## Storage and options

Notes live in the local mailbox (`crew_notes` and `crew_note_reads`). They
are not removed by `retentionDays`: a board keeps its notes until they are
retracted and pushed out by the 2,000-note limit. Notes are crew data like
reports: keep credentials and personal data out of them.

Set the plugin option `notes` to `false` to turn crew notes off (see
[plugin options](install.md#plugin-options)). The tool is then not
registered and the panel tab says notes are off.

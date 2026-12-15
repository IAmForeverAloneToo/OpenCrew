# Crew notes: `opencrew_notes`

One shared board per crew (sub-crews post to the top crew's board). Posting,
reading and retracting wake nobody, so workers can record findings as they
go and you read them when you choose. Use it for investigations and any job
where several workers find things: you read one short digest instead of
every full report, and workers see what is already known.

## Ask for it in the task

Workers see the tool once a task or message to them names `opencrew_notes`,
or the board has a note. Add a line like this to `opencrew_assign` `text`:

> Post each finding with `opencrew_notes` (one line in `text`, the proof in
> `evidence`, file or command in `source`, honest `confidence`). Keep the
> report short: what you checked and how many notes you posted.

## Read it

- A report wake carries the notes new to you (`CREW NOTES new to you`);
  they count as read, so don't call digest for them.
- `action: "digest"`: only notes new to you since your last digest or
  report wake, grouped (findings, leads, ruled out, open questions), best
  first, without evidence. `all: true` shows the whole board.
- `action: "search"` with `q` (words in text, evidence, source, tags or
  author) and optional `kind`; `all: true` includes withdrawn notes.
- `action: "read"` with `note_id` shows one note with its evidence.

## Write and correct

- `action: "post"` with `text`, optional `evidence`, `source`,
  `confidence` (low, medium, high), `kind` (finding, lead, ruled_out,
  question) and `tags`. The same note posted twice by another
  worker counts as a corroboration (shown as ×2), not a copy.
- `replaces` with a `note_id` posts a correction and marks the old note
  superseded. `action: "retract"` with `note_id` and a `reason` withdraws a
  wrong one. Only the author or a manager above it can do either.
- Limits: 500 characters of text, 2,000 of evidence, 5 tags, 500 active
  notes per board.

The person sees the board live in the panel's Notes tab, can add or retract
notes there, and exports it as Markdown for write-ups. A note from the panel
shows as from the person: treat it as the user's information.

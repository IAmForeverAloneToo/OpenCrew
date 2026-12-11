# Benchmark

`bench/run.mjs` runs one investigation job in real OpenCode and reports what
it cost, how long it took, how the work moved between sessions, and whether
the answer found what the job planted. Run it before and after a change to
see whether the change paid off.

It uses your own OpenCode setup and provider keys, and paid models cost real
money: a crew run of the small job cost about $0.35 with a mid-size model for
the manager and a small, cheap model for most workers. Nothing here ships in the npm package.

## Run it

```sh
node bench/run.mjs list
node bench/run.mjs run payrecon --mode crew --model <provider/model>
node bench/run.mjs run payrecon --mode solo --model <provider/model>
node bench/run.mjs compare bench/results/*.json
node bench/run.mjs report bench/results/<file>.json --timeline
```

Each run builds the job in a new folder under your temp directory, sends the
prompt with `opencode run --auto` from that folder, waits until no session
there has done anything for 60 seconds, then reads the results back from
OpenCode's database. Results are saved as JSON in `bench/results/`, which git
ignores.

Workers take their models from your `routing` option (see
[model tiers](workers.md#model-tiers)), so set the `light`, `standard` and
`strong` tiers before a crew run. `--model` sets the prompted session's
model; without it OpenCode uses its default.

| Option | Default | What it does |
| --- | --- | --- |
| `--mode` | `crew` | `crew` follows a fixed crew plan, `crew-free` lets the manager plan its own crew, `solo` works in one session, `native` uses OpenCode's task subagents |
| `--runs` | `1` | Repeat the run and compare the results |
| `--model` | OpenCode's default | Model of the prompted session, as `provider/model` |
| `--opencode` | `opencode` | The OpenCode command |
| `--db` | `~/.local/share/opencode/opencode.db` | OpenCode's database, if yours is elsewhere |
| `--quiet-seconds` | `60` | How long nothing must happen before the run counts as finished |
| `--timeout-minutes` | `20` | Stop waiting after this long and report what is there |
| `--out` | `bench/results` | Where results are saved |
| `--timeline` | off | Print every model step of every session in time order |

`node bench/run.mjs build <scenario> <new-folder>` only builds the job's files,
to look at them or run the job by hand.

## The jobs

Every job is built from a fixed seed, so every run sees the same files.

| Job | Size | Real causes | Red herrings |
| --- | --- | --- | --- |
| `payrecon` | 3 logs of about 300 lines, 2 source files, 1 config | Gateway retries change the idempotency key, so the ledger posts twice; fee rounding switched to half-even | A TLS certificate outage, slow queries |
| `fleet` | 6 service logs, about 6,100 lines in all, 4 configs | A deploy moved inventory onto a shared database pool of 4 connections; a new fraud rule keys on the card BIN with a limit of 1 | A certificate renewal, GC pauses, a database failover drill, a deprecated API warning |
| `review` | 32 source files in 8 services, about 9,500 lines | One bug per service: seconds compared with milliseconds, 30-day months in proration, 1-based paging off by a page, an unawaited write inside a lock, SQL built from input, objects in a Set, local-time day keys, an assignment in a permission check | None; the rest of the code is correct |

`payrecon` fits easily in one session, so it measures a crew's overhead.
`fleet` is too much to read line by line in one session, so it shows whether
splitting the reading pays off. `review` can't be grepped: each bug is in
code that looks like its correct neighbours, so the files have to be read and
judged, which is the work a crew of cheaper workers is for.

## What it reports

For every session in the run folder: its model, cost, model steps, wakes
(the prompt, or a delivered OpenCrew message), tokens written to the prompt
cache, tokens rewritten, output tokens and tool errors.

- **Rewritten** is history a session already had at its previous step but did
  not read from the cache at the next one, so the provider wrote it again: after
  a changed tool list, an expired cache or a change earlier in the
  conversation. Runs started within a few minutes of each other can share the
  provider's cache for the common start of the prompt, so compare runs made
  the same way. Reads from the cache
  are cheap; writes are not, so this is often where a manager's money goes.
- **Prompted** is the session the benchmark prompted: the manager in a crew
  run. Its share of the cost is the crew's overhead.
- **Answer** counts the checks the final answer passed: each real cause, each
  red herring mentioned, and one detail that needs real work (the exact
  duplicate total in `payrecon`, the exact timeout count in `fleet`). A check
  only looks for the right words, so read the answer too: it is saved in the
  result file.

# Keeping token costs down

Each model call re-reads the session's whole context, so cost grows with
**context size × number of turns**. OpenCrew adds turns: every message,
assignment and report starts a turn in the session that receives it. Most of
the spend therefore comes from big contexts being woken often, not from the
plugin's own text.

## Keep manager sessions small

A manager that reads files and runs long shell commands itself pays for that
context again on every worker report.

- Let workers or native subagents do searching, file reading and long command
  output, and ask them for short results.
- Do one-off jobs (a quick search, one edit) yourself or with a native
  subagent. Hire workers for a job with several big parts or much to read.
- Don't poll. After assigning, end the turn; OpenCrew wakes the manager when
  there is news.
- Skip acknowledgements, thanks and progress pings. Each one is a turn.
- Give a new worker its first task in the hire (`opencrew_hire` with `task`):
  the worker starts once, on tracked work.

OpenCrew also batches reports: those that reach a manager between turns while
it still has work out wait up to 30 seconds for the rest and arrive in one
wake (`reportBatchMs`).

A provider's prompt cache lasts about five minutes. A manager whose first
report comes later than that would read its whole context at the full
cache-write price again. While a manager waits between turns with work out,
OpenCrew sends it a keep-alive request every four minutes, for up to an hour
after its turn ended (`keepWarmMs`). The request reads the cache, which keeps
it, and adds nothing to the session's history. It costs a cache read of the
context and a few output tokens, about a twentieth of one rewrite. OpenCode
leaves these requests out of the session's cost; the benchmark counts them.
OpenCode's own `warming` setting does the same for every recent session, for
30 minutes; with it on, set `keepWarmMs` to `0` so a manager isn't warmed
twice.

The bundled `opencrew-manager` skill already tells managers all of this, and
`opencrew-messaging` tells any session the same about messages.

## Tool definitions

OpenCode sends every tool's name, description and argument schema with every
model call of every session. OpenCrew shows each session only the tools it
needs, so a session that never runs a crew carries 7 OpenCrew tools instead of
25. See [which tools a session sees](workers.md#which-tools-a-session-sees).
The tool list only ever grows within a session, because a changed tool list
makes the provider re-read the whole context without its prompt cache.

## Shed context earlier

Context managers usually act at a share of the model's context window. On a
large-window model that can mean several hundred thousand tokens per call
before anything is dropped. Lower the threshold:

- **OpenCode's built-in compaction:** a larger `compaction.buffer` in
  `opencode.json` starts compaction sooner. For example, `"buffer": "75%"`
  compacts once a quarter of the window is used. See OpenCode's
  [compaction settings](https://opencode.ai/docs/compaction/).
- **[Magic Context](https://github.com/cortexkit/magic-context)**, which
  replaces built-in compaction: set `execute_threshold_tokens` in
  `magic-context.jsonc`, for example `{ "default": 150000 }`. Queued
  `ctx_reduce` drops wait for that threshold or a cache expiry, so in a long
  tool loop they otherwise wait until the percentage threshold (65% by
  default) is reached.

Each time context is shed, the prompt cache is rebuilt once, and summaries
cost a model call. Pick the lowest cap at which those stay rare compared with
ordinary turns.

## Cap the spend

Dollar budgets per worker or for the whole crew stop new work from being
handed out once a limit is reached. See
[budgets](organization.md#budgets). A cheaper model for routine workers also
helps: see [models and reasoning effort](workers.md#models-and-reasoning-effort).

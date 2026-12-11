# Upgrading from opencode-session-link

OpenCrew was previously published as `opencode-session-link` (also called
Session Link and Session Crew). Every public name now uses OpenCrew. An
existing install keeps its workers, assignments, runs and permits: the
mailbox is reused in place and no data is copied.

## What changed

| Before | Now |
| --- | --- |
| Plugin ID and package name `opencode-session-link` | `opencrew` |
| Plugin folder `~/.config/opencode/plugins/opencode-session-link` | `~/.config/opencode/plugins/opencrew` |
| Tools `session_link_*` (for example `session_link_hire`) | `opencrew_*` (for example `opencrew_hire`) |
| Skill `session-link-manager` | `opencrew-manager` |
| Desktop panel "Session Crew" (`opencode-session-link.crew-panel`) | "OpenCrew" (`opencrew.crew-panel`) |
| Mailbox folder `~/.local/share/opencode/session-link` | `~/.local/share/opencode/opencrew` |
| Log file `session-link.log` | `opencrew.log` |
| Release manifest `session-crew-manifest.json` | `opencrew-manifest.json` |
| Envelope header `[session-link]` | `[opencrew]` |
| `SESSION_LINK_DATA_DIR` | `OPENCREW_DATA_DIR` |
| `SESSION_CREW_MANAGER_MODEL`, `SESSION_CREW_ALT_MODEL` (test scripts) | `OPENCREW_MANAGER_MODEL`, `OPENCREW_ALT_MODEL` |
| Supervisor notices column `incident_key` | `stall_key` |
| Scripts `scripts/session-crew-*.mjs`, `scripts/build-session-crew.mjs` | `scripts/opencrew-*.mjs`, `scripts/build-opencrew.mjs` |

Every tool keeps its suffix, so `session_link_assign` is now
`opencrew_assign`, `session_link_playbook_run` is now
`opencrew_playbook_run`, and so on.

## What carries over on its own

- **Mailbox.** OpenCrew uses whichever of `~/.local/share/opencode/opencrew`
  and the old `session-link` folder holds `mailbox.db`, so an upgraded
  install keeps its mailbox in place, even if an empty `opencrew` folder was
  created first. New log lines go to `opencrew.log` in that folder. If both
  folders hold a `mailbox.db`, OpenCrew refuses to start and names both paths
  rather than guess. To move the mailbox, close OpenCode and rename the whole
  `session-link` folder to `opencrew`. Do not keep both folders.
- **Environment variables.** If a new `OPENCREW_*` variable is unset, its old
  name is still read. Every guard that refuses a custom data folder refuses
  either name.
- **Supervisor notices.** A mailbox whose `crew_supervision_notices` table
  still has the exact earlier `incident_key` layout is accepted and read as it
  is. The next authorized supervisor write renames the column to `stall_key`
  inside the same transaction. Any other layout is still refused, not repaired.
- **Peer text.** Both `[opencrew]` and `[session-link]` headers inside peer
  text are quoted, so older transcripts cannot be used to forge a header.

## Steps

1. Close OpenCode Desktop.
2. Run `node scripts/install.mjs` in the OpenCrew repository (see
   [installing OpenCrew](install.md)). It installs `plugins/opencrew` and the
   `opencrew-manager` skill, points the `opencode-session-link` plugin entry at
   OpenCrew with its options kept, renames `session_link_*` tool names and the
   old skill name in the config file, and moves the old plugin and skill
   folders to `opencrew-backups`. Only one entry is left: if OpenCrew finds the
   old plugin loaded in the same host, it stays inert and writes the reason to
   its log.
3. Replace `session_link_*` with `opencrew_*` anywhere else you name tools
   yourself, such as custom prompts or project-level `opencode.json` files.
4. Optionally rename `SESSION_LINK_DATA_DIR` and the model variables to their
   `OPENCREW_*` names.
5. Start OpenCode, open a manager session and check that `opencrew_workers`
   lists your existing workers and that the **OpenCrew** panel opens.

Workers that were hired before the upgrade keep working. Their transcripts
still mention `session_link_*` tools, but they are offered only the
`opencrew_*` tools from now on. Worker, assignment, attempt, run and mail IDs
do not change.

## Rolling back

Close OpenCode and copy the old plugin folder and config file back from the
backup folder the installer printed. If a supervisor write
already renamed the notices column, an older build refuses that table. With
OpenCode closed, rename it back first:

```sql
ALTER TABLE crew_supervision_notices RENAME COLUMN stall_key TO incident_key;
```

## Names that did not change

A few internal values keep their earlier spelling because changing them would
break stored data. None of them is shown in the UI or used as a tool name.

- The native message ID prefix `msg_session_link_`. OpenCode stores it and
  de-duplicates retries by the full ID, so a new prefix would deliver mail
  that was in flight during the upgrade a second time.
- The playbook decision signing domains `session-crew/graph-decision-v1` and
  `session-crew/graph-decision-candidate-v1`. Existing receipts are signed
  over them.

The old names that OpenCrew still has to recognise live in
`src/messaging/legacy-names.js`.

# Installing OpenCrew

OpenCrew installs into your own OpenCode profile with one command. The same
command upgrades an existing OpenCrew install or one made under the earlier
`opencode-session-link` name.

## What you need

- Node.js 24.20 or newer (`node --version`).
- OpenCode Desktop or the OpenCode CLI, closed while you install.

## Install or upgrade

Close OpenCode (Desktop, TUI and any `opencode serve`). Then run:

```powershell
npx opencrew install
```

To see what it would do first, without changing anything:

```powershell
npx opencrew install --dry-run
```

`npx opencrew@0.7.0 install` installs that exact version. Every command in this
guide also works from a clone of the repository as `node scripts/install.mjs`
in place of `npx opencrew`, which installs the code in that clone.

Do not add `opencrew` to the `plugins` list in `opencode.json` yourself. The
npm package is the installer, not the plugin; the installer writes the right
entry.

The installer:

1. Builds the plugin from the package (or clone) and puts it in
   `~/.config/opencode/plugins/opencrew` (on Windows,
   `%USERPROFILE%\.config\opencode\plugins\opencrew`).
2. Copies the `opencrew-manager` skill to
   `~/.config/opencode/skills/opencrew-manager/SKILL.md`.
3. Adds the plugin to the `plugins` list in `opencode.json` or
   `opencode.jsonc`, or creates `opencode.json` if you have no config.
   Comments, other plugins and other settings are kept as they are. An OpenCrew
   or opencode-session-link entry under the older `plugin` key is moved to
   `plugins`, with its options.
4. Uses your mailbox where it is: `~/.local/share/opencode/opencrew`, or the
   older `session-link` folder if that is the one with `mailbox.db`. A fresh
   install creates the mailbox the first time OpenCode starts.

Before it replaces anything it moves the old copy to
`~/.config/opencode/opencrew-backups/<date-time>/`: the previous plugin folder,
the previous skill, the config file and a copy of the mailbox. Nothing is
deleted. `install-record.json` in that folder lists what was moved.

The installer stops if OpenCode is still running, because OpenCode loads
plugins only when it starts and keeps the mailbox open. `--force` skips that
check.

## Plugin options

The installer adds OpenCrew as a plain path. To set options, change that entry
to the object form OpenCode 2 reads, keeping the path the installer wrote:

```jsonc
{
  "plugins": [
    { "package": "file:///home/you/.config/opencode/plugins/opencrew", "options": { "stallAfterMs": 300000 } }
  ]
}
```

Options in a `{ "package", "options" }` entry under the older `plugin` key are
not read. Running the installer again keeps the options and the object form.

## Upgrading from opencode-session-link

Run the same command. It also:

- points your existing `opencode-session-link` plugin entry at OpenCrew and
  keeps its options, such as `hireDelegations`,
- renames `session_link_*` tool names and the `session-link-manager` skill name
  wherever they appear in the config file,
- moves the old plugin and skill folders to the backup folder, so only one
  copy loads.

Workers, assignments and mail carry over because the mailbox is reused in
place. Rename tool names yourself in any other place you wrote them, such as
custom prompts. See [upgrading from opencode-session-link](opencrew-rename-upgrade.md)
for the full list of renamed names.

## Check that it works

1. Start OpenCode and open a session in any project.
2. Ask it: "Call opencrew_workers." It should answer with an empty roster (or
   your existing workers).
3. Open the **OpenCrew** panel from the side panel menu or command palette.
4. `npx opencrew status` shows the installed version, the config
   entry and which mailbox is in use.

If OpenCrew does not load, its log is `opencrew.log` in the mailbox folder.

## Review runs

The fixed three-author review runs (`opencrew_run_start`, `opencrew_run`)
start paused on a new mailbox. Hiring, assignments and messages are not
affected. To turn runs on or off:

```powershell
npx opencrew runs status
npx opencrew runs resume
npx opencrew runs pause
```

This works while OpenCode is running. OpenCode must have started once with
OpenCrew installed so that the mailbox exists.

## Uninstall

```powershell
npx opencrew uninstall
```

This removes the plugin entry from the config and moves the plugin and skill
folders to the backup folder. The mailbox stays where it is, so reinstalling
brings everything back.

## Going back to a previous install

Close OpenCode, then copy the folders and the config file from the backup
folder back to where `install-record.json` says they came from. Replace the
mailbox files only if you also want to discard everything recorded since that
install.

## Custom locations

- `XDG_CONFIG_HOME` moves the config folder, as it does for OpenCode.
- `OPENCREW_DATA_DIR` makes OpenCrew use another mailbox folder. Set it for
  OpenCode as well as for the installer.

# Shared Drive Refresh

Shows notes that coworkers add, change or delete on a shared network drive, without restarting Obsidian.

## Why

Obsidian notices file changes through your computer's file watcher. When a vault lives on a network drive (a Windows mapped drive, a NAS, an SMB share), changes made from *other* computers often never reach that watcher. A coworker's new note, a new row in a shared base, an edit or a delete stays invisible until you restart Obsidian.

This plugin checks the drive every few seconds and tells Obsidian what changed. Obsidian then updates its own index, so the file list, search, Bases and other plugins all catch up by themselves.

It only reads. It never changes, moves or deletes anything on the drive.

## Features

- **Picks up new, edited, deleted and renamed notes** made on other computers, and new folders.
- **Three ways to choose what's checked:**
  - **The whole vault** (default). A big vault is gone through a part at a time.
  - **Recently active folders.** Folders where something changed in the last few days are checked every time; the rest of the vault slowly.
  - **Only the folders you choose**, with their subfolders.
- **Leaves things alone** that you tell it to: a skip list, and (by default) whatever Obsidian's *Excluded files* setting hides.
- **Light on the drive.** A folder whose own modified time hasn't moved isn't listed again; only notes are checked for edits unless you ask for every file.
- **Safe when the drive drops out.** If the vault folder can't be read, nothing is changed in Obsidian. When many notes vanish from one folder at once, it waits a few seconds and looks again first. Before anything is dropped, it checks for the file directly as well.
- **Status bar** shows the time of the last check; click it to check now.

## Commands

- **Check for changes now** (also: click the status bar item)
- **Turn checking on or off**

No hotkeys by default; add them in Settings → Hotkeys.

## Settings

| Setting | What it does |
|---|---|
| Check for changes | Turns checking on or off. |
| Folders | The whole vault, recently active folders, or only the folders you choose. |
| Check every | How often, from 5 seconds to 5 minutes (default 15 seconds). |
| Folders per check | How many folders one check may look at; a bigger vault is covered over several checks. |
| Check when you come back to Obsidian | Also checks the folders of open notes when you switch back or open a note. |
| Skip Obsidian's excluded files | Folders hidden by Settings → Files and links → Excluded files aren't checked. |
| Check edits to | Notes, bases and canvases (default), or every file. |
| Folders to skip | Never checked. |
| Show in the status bar / Notify when changes are picked up | Display options. |

The settings tab also shows how long a full pass through the vault takes, so you can tune these.

## Install

### From the community store

Install it from the [Shared Drive Refresh store page](https://community.obsidian.md/plugins/shared-drive-refresh), or in Obsidian go to **Settings → Community plugins → Browse**, search for "Shared Drive Refresh", then install and enable it.

### With BRAT

1. Install **BRAT** from Settings → Community plugins.
2. Run the command **BRAT: Add a beta plugin for testing** and enter:
   ```
   grub-basket/Shared-Drive-Refresh
   ```
3. Turn on **Shared Drive Refresh** in Settings → Community plugins.

### By hand

Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/grub-basket/Shared-Drive-Refresh/releases/latest) into `<your vault>/.obsidian/plugins/shared-drive-refresh/`, then turn the plugin on in Settings → Community plugins.

## Good to know

- Desktop only.
- Other people's changes show at the next check, not instantly.
- If you use **Bases Toolbox** (its *Live refresh* setting) or **Stashpad** (its *Live refresh* setting), turn those off while this plugin is on, so the drive isn't read twice.
- If two people edit the same note at the same moment, the last save wins, just as without this plugin.
- It uses parts of Obsidian's desktop file adapter that aren't in its public API (to ask Obsidian to re-read a path). They're checked before use; if a future Obsidian changes them, the plugin does nothing rather than misbehave.

## Building

```
pnpm install --frozen-lockfile
pnpm run build
pnpm test
```

## Credits

The idea of skipping folders whose own modified time hasn't changed, and of time limits on each disk call, comes from [Auto Refresh Explorer](https://github.com/mathieubonvaletpro-commits/auto-refresh-explorer).

## License

MIT

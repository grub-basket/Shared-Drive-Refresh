import { App, Notice, PluginSettingTab, Setting, TFolder } from "obsidian";
import { FolderSuggest } from "./folder-suggest";
import { describeCheck, timeOf } from "./format";
import type SharedDriveRefreshPlugin from "./main";
import { FOLDER_BUDGETS, Scope, cleanFolder } from "./settings";

const SCOPE_NAMES: Record<Scope, string> = {
  vault: "The whole vault",
  recent: "Recently active folders",
  folders: "Only the folders I choose",
};

const SCOPE_HELP: Record<Scope, string> = {
  vault:
    "Every folder is checked. A big vault is gone through a part at a time, so a change far away can take a few checks to show.",
  recent:
    "Folders where something changed lately are checked every time. The rest of the vault is gone through slowly, to find new activity.",
  folders: "Only these folders and their subfolders are checked. Notes open in tabs are always checked too.",
};

const INTERVALS = [5, 10, 15, 30, 60, 120, 300];
const RECENT_DAYS = [1, 3, 7, 14, 30, 60];

export class SharedDriveRefreshSettingTab extends PluginSettingTab {
  private statusLines: HTMLElement[] = [];

  constructor(
    app: App,
    private readonly plugin: SharedDriveRefreshPlugin
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    const plugin = this.plugin;
    const s = plugin.settings;
    containerEl.empty();
    this.statusLines = [];

    const save = async (restartPass = false): Promise<void> => {
      if (restartPass) plugin.refresher.restartPass();
      await plugin.saveSettings();
    };

    // Status
    const status = new Setting(containerEl).setName("Status");
    for (let i = 0; i < 4; i++) this.statusLines.push(status.descEl.createDiv());
    status.addButton((b) =>
      b
        .setButtonText("Check now")
        .setCta()
        .onClick(async () => {
          b.setDisabled(true);
          try {
            await plugin.checkNow();
          } finally {
            b.setDisabled(false);
          }
        })
    );
    this.fillStatus();

    new Setting(containerEl)
      .setName("Check for changes")
      .setDesc("Look for notes that other computers added, edited or deleted on the drive, and show them without restarting Obsidian.")
      .addToggle((t) =>
        t.setValue(s.enabled).onChange(async (v) => {
          s.enabled = v;
          await save();
          this.refreshStatus();
        })
      );

    // What to check
    new Setting(containerEl).setName("What to check").setHeading();
    new Setting(containerEl)
      .setName("Folders")
      .setDesc(SCOPE_HELP[s.scope])
      .addDropdown((d) =>
        d
          .addOptions(SCOPE_NAMES)
          .setValue(s.scope)
          .onChange(async (v) => {
            s.scope = v as Scope;
            await save(true);
            this.display();
          })
      );

    if (s.scope === "recent") {
      new Setting(containerEl)
        .setName("Recently active means changed in the last")
        .setDesc("Based on when notes were last saved, by anyone.")
        .addDropdown((d) => {
          for (const n of RECENT_DAYS) d.addOption(String(n), n === 1 ? "1 day" : `${n} days`);
          if (!RECENT_DAYS.includes(s.recentDays)) d.addOption(String(s.recentDays), `${s.recentDays} days`);
          d.setValue(String(s.recentDays)).onChange(async (v) => {
            s.recentDays = Number(v);
            await save();
            this.refreshStatus();
          });
        });
      new Setting(containerEl)
        .setName("Also go through the rest of the vault slowly")
        .setDesc("Finds new activity in other folders, a few folders per check. Turn off to check only the active folders and the notes open in tabs.")
        .addToggle((t) =>
          t.setValue(s.recentSweep).onChange(async (v) => {
            s.recentSweep = v;
            await save(true);
          })
        );
    }

    if (s.scope === "folders") {
      this.folderList(containerEl, s.folders, "Add a folder to check", () => save(true));
    }

    // How often
    new Setting(containerEl).setName("How often").setHeading();
    new Setting(containerEl)
      .setName("Check every")
      .setDesc("How soon other people's changes show. Shorter means more reading from the drive.")
      .addDropdown((d) => {
        for (const n of INTERVALS) d.addOption(String(n), n < 60 ? `${n} seconds` : n === 60 ? "1 minute" : `${n / 60} minutes`);
        if (!INTERVALS.includes(s.intervalSeconds)) d.addOption(String(s.intervalSeconds), `${s.intervalSeconds} seconds`);
        d.setValue(String(s.intervalSeconds)).onChange(async (v) => {
          s.intervalSeconds = Number(v);
          await save();
        });
      });
    new Setting(containerEl)
      .setName("Folders per check")
      .setDesc("A vault with more folders than this is gone through over several checks. Lower it if Obsidian feels slow while checking; raise it if changes take too long to show.")
      .addDropdown((d) => {
        for (const n of FOLDER_BUDGETS) d.addOption(String(n), n.toLocaleString());
        if (!FOLDER_BUDGETS.includes(s.folderBudget)) d.addOption(String(s.folderBudget), s.folderBudget.toLocaleString());
        d.setValue(String(s.folderBudget)).onChange(async (v) => {
          s.folderBudget = Number(v);
          await save();
        });
      });
    new Setting(containerEl)
      .setName("Check when you come back to Obsidian")
      .setDesc("Also checks the folders of open notes when you switch back to Obsidian or open a note.")
      .addToggle((t) =>
        t.setValue(s.checkOnFocus).onChange(async (v) => {
          s.checkOnFocus = v;
          await save();
        })
      );

    // Leave alone
    new Setting(containerEl).setName("Leave alone").setHeading();
    new Setting(containerEl)
      .setName("Skip Obsidian's excluded files")
      .setDesc("Folders listed in Settings → Files and links → Excluded files aren't checked. A quick way to leave out big folders nobody uses in Obsidian.")
      .addToggle((t) =>
        t.setValue(s.skipExcluded).onChange(async (v) => {
          s.skipExcluded = v;
          await save(true);
        })
      );
    new Setting(containerEl)
      .setName("Check edits to")
      .setDesc("New and deleted files are found either way. Checking for edits reads each file's details once per check.")
      .addDropdown((d) =>
        d
          .addOptions({ notes: "Notes, bases and canvases", all: "Every file (slower)" })
          .setValue(s.editTypes)
          .onChange(async (v) => {
            s.editTypes = v === "all" ? "all" : "notes";
            await save();
          })
      );
    new Setting(containerEl).setName("Folders to skip").setDesc("Never checked, whatever is chosen above.");
    this.folderList(containerEl, s.skipFolders, "Add a folder to skip", () => save(true));

    // Display
    new Setting(containerEl).setName("Display").setHeading();
    new Setting(containerEl)
      .setName("Show in the status bar")
      .setDesc("The time of the last check. Click it to check now.")
      .addToggle((t) =>
        t.setValue(s.statusBar).onChange(async (v) => {
          s.statusBar = v;
          await save();
        })
      );
    new Setting(containerEl)
      .setName("Notify when changes are picked up")
      .setDesc("A short message each time other people's changes are found.")
      .addToggle((t) =>
        t.setValue(s.noticeOnChanges).onChange(async (v) => {
          s.noticeOnChanges = v;
          await save();
        })
      );

    this.help(containerEl);
  }

  /** Updates the status lines in place after a check, if the tab is open. */
  refreshStatus(): void {
    if (this.statusLines.length && this.containerEl.isConnected) this.fillStatus();
  }

  private fillStatus(): void {
    const plugin = this.plugin;
    const s = plugin.settings;
    const r = plugin.refresher;
    const [lastEl, passEl, activeEl, totalsEl] = this.statusLines;

    if (!s.enabled) lastEl.setText("Checking is off. Check now still works.");
    else if (r.last) lastEl.setText(`Last check ${timeOf(r.last.at)}: ${describeCheck(r.last, false)}`);
    else lastEl.setText("Waiting for the first check.");

    const progress = r.passProgress();
    const scopeName = s.scope === "folders" ? "chosen folders" : "vault";
    if (progress) {
      passEl.setText(
        `Going through the ${scopeName}: ${progress.folders.toLocaleString()} folders so far in ${progress.checks.toLocaleString()} checks, about ${progress.waiting.toLocaleString()} more to start from.`
      );
    } else if (r.lastPass) {
      const p = r.lastPass;
      passEl.setText(
        `Last full pass of the ${scopeName}: ${p.folders.toLocaleString()} folders and ${p.files.toLocaleString()} notes in ${p.checks.toLocaleString()} ${p.checks === 1 ? "check" : "checks"} (${duration(p.ms)}).`
      );
    } else {
      passEl.setText("");
    }

    activeEl.setText(s.scope === "recent" ? `${r.recentFolders(s).length.toLocaleString()} folders count as recently active.` : "");

    const t = r.totals;
    totalsEl.setText(
      t.added + t.changed + t.removed
        ? `Picked up since Obsidian started: ${t.added} new, ${t.changed} edited, ${t.removed} removed.`
        : "Nothing picked up since Obsidian started."
    );
  }

  /** A list of folders with remove buttons and an add box with folder suggestions. */
  private folderList(container: HTMLElement, list: string[], addLabel: string, onChange: () => Promise<void>): void {
    const wrap = container.createDiv({ cls: "shared-drive-refresh-list" });
    const render = (): void => {
      wrap.empty();
      for (const folder of [...list]) {
        const found = this.app.vault.getAbstractFileByPath(folder) instanceof TFolder;
        new Setting(wrap)
          .setName(folder)
          .setDesc(found ? "" : "Not in the vault right now.")
          .addExtraButton((b) =>
            b
              .setIcon("x")
              .setTooltip("Remove")
              .onClick(async () => {
                const i = list.indexOf(folder);
                if (i !== -1) list.splice(i, 1);
                await onChange();
                render();
              })
          );
      }
      let typed = "";
      const add = async (): Promise<void> => {
        const folder = cleanFolder(typed);
        if (!folder) {
          new Notice("Type or pick a folder first.");
          return;
        }
        if (!list.includes(folder)) list.push(folder);
        await onChange();
        render();
      };
      new Setting(wrap)
        .setName(addLabel)
        .addText((t) => {
          t.setPlaceholder("Start typing a folder name");
          new FolderSuggest(this.app, t.inputEl);
          t.onChange((v) => {
            typed = v;
          });
          t.inputEl.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void add();
            }
          });
        })
        .addButton((b) => b.setButtonText("Add").onClick(() => void add()));
    };
    render();
  }

  private help(container: HTMLElement): void {
    new Setting(container).setName("Help").setHeading();
    const el = container.createDiv({ cls: "shared-drive-refresh-help" });
    el.createEl("p", {
      text: "Obsidian normally hears about changed files from your computer. On a network drive, changes made from other computers often never reach it, so coworkers' new or edited notes don't show until you restart. This plugin looks at the drive every few seconds and tells Obsidian what changed. The file list, search, Bases and other plugins then update by themselves.",
    });
    el.createEl("p", { text: "It only reads. It never changes, moves or deletes anything on the drive." });

    el.createEl("p", { cls: "shared-drive-refresh-subhead", text: "Commands" });
    const cmds = el.createEl("ul");
    cmds.createEl("li", { text: "Check for changes now (also: click the time in the status bar)" });
    cmds.createEl("li", { text: "Turn checking on or off" });
    el.createEl("p", { text: "Neither has a hotkey by default; add one in Settings → Hotkeys." });

    el.createEl("p", { cls: "shared-drive-refresh-subhead", text: "Good to know" });
    const notes = el.createEl("ul");
    notes.createEl("li", {
      text: "Other people's changes show at the next check, not instantly. A big vault is gone through a part at a time; the status above says how long a full pass takes.",
    });
    notes.createEl("li", {
      text: "If the drive disconnects, nothing is changed in Obsidian; checks carry on and pick up again when it's back.",
    });
    notes.createEl("li", {
      text: "A note deleted elsewhere disappears at the next check. When many notes vanish from one folder at once, the plugin waits a few seconds and looks again first, in case the drive hiccuped.",
    });
    notes.createEl("li", {
      text: "Bases Toolbox (Live refresh) and Stashpad can also check for changes on their own. With this plugin on, turn those off so the drive isn't read twice.",
    });
    notes.createEl("li", {
      text: "If two people edit the same note at the same moment, the last save wins, just as without this plugin.",
    });
    notes.createEl("li", { text: "Desktop only." });

    el.createEl("p", { cls: "setting-item-description", text: `Version ${this.plugin.manifest.version}` });
  }
}

function duration(ms: number): string {
  if (ms < 1000) return "under a second";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec} s`;
  const min = Math.floor(sec / 60);
  return `${min} min ${sec % 60} s`;
}

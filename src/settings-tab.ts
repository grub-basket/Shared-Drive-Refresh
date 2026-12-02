import { App, Notice, PluginSettingTab, Setting, TFolder } from "obsidian";
import type { SettingDefinition, SettingDefinitionItem } from "obsidian";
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

/** A settings row: the name and description used for search, and what to put on the row. */
interface Row {
  section?: undefined;
  name: string;
  desc?: string;
  aliases?: string[];
  build: (setting: Setting) => void;
}

/** Custom content that isn't one settings row (lists, help). */
interface Section {
  section: true;
  name: string;
  aliases?: string[];
  build: (host: HTMLElement) => void;
}

/**
 * The tab is described once (rows and sections grouped under headings) and drawn two ways:
 * on Obsidian 1.13+ from getSettingDefinitions(), so its settings show in settings search,
 * and on older versions from display(), which 1.13+ doesn't call when definitions exist.
 */
export class SharedDriveRefreshSettingTab extends PluginSettingTab {
  private statusLines: HTMLElement[] = [];
  private rebuildScopeOptions: (() => void) | null = null;

  constructor(
    app: App,
    private readonly plugin: SharedDriveRefreshPlugin
  ) {
    super(app, plugin);
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return this.layout().map(({ heading, parts }) => ({
      type: "group" as const,
      heading,
      items: parts.map((part): SettingDefinition => (isRow(part) ? rowDef(part) : sectionDef(part))),
    }));
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    for (const { heading, parts } of this.layout()) {
      if (heading) new Setting(containerEl).setName(heading).setHeading();
      for (const part of parts) {
        if (isRow(part)) {
          const row = new Setting(containerEl).setName(part.name);
          if (part.desc) row.setDesc(part.desc);
          part.build(row);
        }
        else part.build(containerEl.createDiv());
      }
    }
  }

  /** Updates the status lines in place after a check, if the tab is open. */
  refreshStatus(): void {
    if (this.statusLines.length && this.statusLines[0].isConnected) this.fillStatus();
  }

  private save = async (restartPass = false): Promise<void> => {
    if (restartPass) this.plugin.refresher.restartPass();
    await this.plugin.saveSettings();
  };

  private layout(): { heading?: string; parts: (Row | Section)[] }[] {
    // Read on every draw: Obsidian 1.13+ caches these definitions from load time, before
    // the saved settings replace the defaults object.
    const s = (): SharedDriveRefreshPlugin["settings"] => this.plugin.settings;
    const save = this.save;
    return [
      {
        parts: [
          {
            name: "Status",
            aliases: ["check now", "last check"],
            build: (st) => {
              st.setName("Status");
              this.statusLines = [];
              for (let i = 0; i < 4; i++) this.statusLines.push(st.descEl.createDiv());
              st.addButton((b) =>
                b
                  .setButtonText("Check now")
                  .setCta()
                  .onClick(async () => {
                    b.setDisabled(true);
                    try {
                      await this.plugin.checkNow();
                    } finally {
                      b.setDisabled(false);
                    }
                  })
              );
              this.fillStatus();
            },
          },
          {
            name: "Check for changes",
            desc: "Look for notes that other computers added, edited or deleted on the drive, and show them without restarting Obsidian.",
            aliases: ["enable", "turn off"],
            build: (st) => {
              st.addToggle((t) =>
                t.setValue(s().enabled).onChange(async (v) => {
                  s().enabled = v;
                  await save();
                  this.refreshStatus();
                })
              );
            },
          },
        ],
      },
      {
        heading: "What to check",
        parts: [
          {
            name: "Folders",
            desc: SCOPE_HELP[s().scope],
            aliases: ["scope", "whole vault", "recently active", "choose folders"],
            build: (st) => {
              st.setDesc(SCOPE_HELP[s().scope]);
              st.addDropdown((d) =>
                d
                  .addOptions(SCOPE_NAMES)
                  .setValue(s().scope)
                  .onChange(async (v) => {
                    s().scope = v as Scope;
                    st.setDesc(SCOPE_HELP[s().scope]);
                    await save(true);
                    this.rebuildScopeOptions?.();
                    this.refreshStatus();
                  })
              );
            },
          },
          {
            section: true,
            name: "Recently active folders and chosen folders",
            aliases: ["recently active means", "go through the rest of the vault", "add a folder to check"],
            build: (host) => {
              const draw = (): void => {
                host.empty();
                this.scopeOptions(host);
              };
              this.rebuildScopeOptions = draw;
              draw();
            },
          },
        ],
      },
      {
        heading: "How often",
        parts: [
          {
            name: "Check every",
            desc: "How soon other people's changes show. Shorter means more reading from the drive.",
            aliases: ["interval", "seconds"],
            build: (st) => {
              st.addDropdown((d) => {
                for (const n of INTERVALS) d.addOption(String(n), n < 60 ? `${n} seconds` : n === 60 ? "1 minute" : `${n / 60} minutes`);
                if (!INTERVALS.includes(s().intervalSeconds)) d.addOption(String(s().intervalSeconds), `${s().intervalSeconds} seconds`);
                d.setValue(String(s().intervalSeconds)).onChange(async (v) => {
                  s().intervalSeconds = Number(v);
                  await save();
                });
              });
            },
          },
          {
            name: "Folders per check",
            desc: "A vault with more folders than this is gone through over several checks. Lower it if Obsidian feels slow while checking; raise it if changes take too long to show.",
            build: (st) => {
              st.addDropdown((d) => {
                for (const n of FOLDER_BUDGETS) d.addOption(String(n), n.toLocaleString());
                if (!FOLDER_BUDGETS.includes(s().folderBudget)) d.addOption(String(s().folderBudget), s().folderBudget.toLocaleString());
                d.setValue(String(s().folderBudget)).onChange(async (v) => {
                  s().folderBudget = Number(v);
                  await save();
                });
              });
            },
          },
          {
            name: "Check when you come back to Obsidian",
            desc: "Also checks the folders of open notes when you switch back to Obsidian or open a note.",
            build: (st) => {
              st.addToggle((t) =>
                t.setValue(s().checkOnFocus).onChange(async (v) => {
                  s().checkOnFocus = v;
                  await save();
                })
              );
            },
          },
        ],
      },
      {
        heading: "Leave alone",
        parts: [
          {
            name: "Skip Obsidian's excluded files",
            desc: "Folders listed in Settings → Files and links → Excluded files aren't checked. A quick way to leave out big folders nobody uses in Obsidian.",
            build: (st) => {
              st.addToggle((t) =>
                t.setValue(s().skipExcluded).onChange(async (v) => {
                  s().skipExcluded = v;
                  await save(true);
                })
              );
            },
          },
          {
            name: "Check edits to",
            desc: "New and deleted files are found either way. Checking for edits reads each file's details once per check.",
            aliases: ["file types", "every file"],
            build: (st) => {
              st.addDropdown((d) =>
                d
                  .addOptions({ notes: "Notes, bases and canvases", all: "Every file (slower)" })
                  .setValue(s().editTypes)
                  .onChange(async (v) => {
                    s().editTypes = v === "all" ? "all" : "notes";
                    await save();
                  })
              );
            },
          },
          {
            section: true,
            name: "Folders to skip",
            aliases: ["add a folder to skip", "exclude"],
            build: (host) => {
              new Setting(host).setName("Folders to skip").setDesc("Never checked, whatever is chosen above.");
              this.folderList(host, s().skipFolders, "Add a folder to skip", () => save(true));
            },
          },
        ],
      },
      {
        heading: "Display",
        parts: [
          {
            name: "Show in the status bar",
            desc: "The time of the last check. Click it to check now.",
            build: (st) => {
              st.addToggle((t) =>
                t.setValue(s().statusBar).onChange(async (v) => {
                  s().statusBar = v;
                  await save();
                })
              );
            },
          },
          {
            name: "Notify when changes are picked up",
            desc: "A short message each time other people's changes are found.",
            aliases: ["notice"],
            build: (st) => {
              st.addToggle((t) =>
                t.setValue(s().noticeOnChanges).onChange(async (v) => {
                  s().noticeOnChanges = v;
                  await save();
                })
              );
            },
          },
        ],
      },
      {
        heading: "Help",
        parts: [{ section: true, name: "Help", aliases: ["commands", "good to know", "version"], build: (host) => this.help(host) }],
      },
    ];
  }

  /** The rows that depend on the chosen folders option. Redrawn in place when it changes. */
  private scopeOptions(host: HTMLElement): void {
    const s = this.plugin.settings;
    const save = this.save;
    if (s.scope === "recent") {
      new Setting(host)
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
      new Setting(host)
        .setName("Also go through the rest of the vault slowly")
        .setDesc("Finds new activity in other folders, a few folders per check. Turn off to check only the active folders and the notes open in tabs.")
        .addToggle((t) =>
          t.setValue(s.recentSweep).onChange(async (v) => {
            s.recentSweep = v;
            await save(true);
          })
        );
    } else if (s.scope === "folders") {
      this.folderList(host, s.folders, "Add a folder to check", () => save(true));
    }
  }

  private fillStatus(): void {
    const plugin = this.plugin;
    const s = plugin.settings;
    const r = plugin.refresher;
    const [lastEl, passEl, activeEl, totalsEl] = this.statusLines;
    if (!lastEl) return;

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

function isRow(part: Row | Section): part is Row {
  return part.section !== true;
}

function rowDef(row: Row): SettingDefinition {
  return { name: row.name, desc: row.desc, aliases: row.aliases, render: (setting: Setting) => {
    setting.setName(row.name);
    if (row.desc) setting.setDesc(row.desc);
    row.build(setting);
  } };
}

/** Custom content drawn into the row's own element, with the row styling taken off. */
function sectionDef(section: Section): SettingDefinition {
  return {
    name: section.name,
    aliases: section.aliases,
    render: (setting: Setting) => {
      const host = setting.settingEl;
      host.empty();
      host.removeClass("setting-item");
      host.addClass("shared-drive-refresh-section");
      section.build(host);
    },
  };
}

function duration(ms: number): string {
  if (ms < 1000) return "under a second";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec} s`;
  const min = Math.floor(sec / 60);
  return `${min} min ${sec % 60} s`;
}

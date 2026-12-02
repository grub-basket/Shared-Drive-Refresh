import { App, TFile } from "obsidian";
import { CheckOptions, CheckResult, EngineState, WorkItem, runCheck } from "./engine";
import { obsidianSides } from "./obsidian-io";
import { Settings, cleanFolder } from "./settings";

/** What one check did, for the status bar, the settings tab and notices. */
export interface CheckSummary {
  at: number;
  ran: boolean;
  unreachable: boolean;
  aborted: boolean;
  folders: number;
  files: number;
  added: number;
  changed: number;
  removed: number;
  failed: number;
  /** The background pass through the vault or the chosen folders is still going. */
  passInProgress: boolean;
}

/** A finished pass through everything in scope. */
export interface PassSummary {
  finishedAt: number;
  ms: number;
  checks: number;
  folders: number;
  files: number;
}

/**
 * "tick": the timer; the quick folders plus the next part of the background pass.
 * "quick": the quick folders only (focus, opening a note, a second look).
 * "manual": like a tick, with four times the folder budget.
 */
export type CheckKind = "tick" | "quick" | "manual";

const NOTE_EXTENSIONS = new Set(["md", "base", "canvas"]);
const RECOUNT_ACTIVE_MS = 60 * 1000;
const MAX_QUICK_FOLDERS = 1000;
/** A second look at possible removals, just after the engine will accept it. */
const CONFIRM_DELAY_MS = 6000;

export class Refresher {
  private readonly state = new EngineState();
  /** What's left of the current background pass. */
  private pass: WorkItem[] = [];
  private passStats = { startedAt: 0, checks: 0, folders: 0, files: 0 };
  /** Folders where this plugin saw changes, with when. */
  private readonly active = new Map<string, number>();
  private activeFromIndex: { at: number; folders: Map<string, number> } | null = null;
  private pendingRemoval = new Set<string>();
  private confirmTimer: number | null = null;
  private running: Promise<CheckSummary> | null = null;
  private stopped = false;

  last: CheckSummary | null = null;
  lastPass: PassSummary | null = null;
  readonly totals = { added: 0, changed: 0, removed: 0 };

  constructor(
    private readonly app: App,
    private readonly settings: () => Settings,
    private readonly onChecked: (summary: CheckSummary) => void
  ) {}

  /** Bumped by restartPass, so a check that was already running doesn't write the old pass back. */
  private passGeneration = 0;

  /** Forget the background pass, after the scope or the skip list changed. */
  restartPass(): void {
    this.passGeneration++;
    this.pass = [];
    this.passStats = { startedAt: 0, checks: 0, folders: 0, files: 0 };
  }

  stop(): void {
    this.stopped = true;
    if (this.confirmTimer !== null) window.clearTimeout(this.confirmTimer);
    this.confirmTimer = null;
  }

  isRunning(): boolean {
    return this.running !== null;
  }

  /** Runs one check. A check already running is reused, except that a manual one waits its turn. */
  async check(kind: CheckKind): Promise<CheckSummary | null> {
    if (this.running !== null) {
      if (kind !== "manual") return this.running;
      await this.running.catch(() => undefined);
      if (this.running !== null) return this.running;
    }
    this.running = this.run(kind).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async run(kind: CheckKind): Promise<CheckSummary> {
    const s = this.settings();
    const summary: CheckSummary = {
      at: Date.now(),
      ran: false,
      unreachable: false,
      aborted: false,
      folders: 0,
      files: 0,
      added: 0,
      changed: 0,
      removed: 0,
      failed: 0,
      passInProgress: false,
    };
    const sides = obsidianSides(this.app);
    if (!sides || this.stopped || (kind !== "manual" && !s.enabled)) return summary;
    summary.ran = true;

    const realOf = (folder: string) => sides.vault.realPathOf(folder);
    const opts = (folderBudget: number): CheckOptions => ({
      skip: this.skipper(s),
      checkEdits: s.editTypes === "all" ? () => true : (p) => NOTE_EXTENSIONS.has(extensionOf(p)),
      folderBudget,
      statBudget: 20000,
      // Turning checking off stops a timed check; a check asked for by hand still finishes.
      shouldStop: () => this.stopped || (kind !== "manual" && !this.settings().enabled),
    });
    const add = (r: CheckResult) => {
      summary.folders += r.foldersListed + r.foldersUnchanged;
      summary.files += r.filesChecked;
      summary.added += r.added;
      summary.changed += r.changed;
      summary.removed += r.removed;
      summary.failed += r.failed.length;
      summary.unreachable ||= r.unreachable;
      summary.aborted ||= r.aborted;
      const t = Date.now();
      for (const f of r.activeFolders) this.active.set(f, t);
      for (const f of r.pendingRemovalFolders) this.pendingRemoval.add(f);
    };

    // Quick folders, without their subfolders. Recently active folders only on
    // the timer or a check by hand, not on every focus or note opened.
    const quick = this.quickFolders(s, kind !== "quick").slice(0, Math.min(MAX_QUICK_FOLDERS, s.folderBudget));
    this.pendingRemoval.clear();
    if (quick.length) {
      add(
        await runCheck(
          sides.io,
          sides.vault,
          this.state,
          quick.map((folder) => ({ folder, real: realOf(folder), deep: false })),
          opts(quick.length)
        )
      );
    }

    // The background pass: the next part of the vault (or the chosen folders).
    if (kind !== "quick" && !summary.unreachable && !this.stopped) {
      const roots = this.passRoots(s);
      if (roots.length) {
        if (!this.pass.length) {
          this.pass = roots.map((folder) => ({ folder, real: realOf(folder), deep: true }));
          this.passStats = { startedAt: Date.now(), checks: 0, folders: 0, files: 0 };
        }
        const budget = s.scope === "recent" ? Math.max(25, Math.round(s.folderBudget / 5)) : s.folderBudget;
        const generation = this.passGeneration;
        const r = await runCheck(
          sides.io,
          sides.vault,
          this.state,
          this.pass,
          opts(kind === "manual" ? budget * 4 : budget)
        );
        add(r);
        // If the scope changed while this ran, leave the new (empty) pass alone:
        // it starts fresh next time.
        if (generation === this.passGeneration) {
          this.pass = r.remaining;
          this.passStats.checks++;
          this.passStats.folders += r.foldersListed + r.foldersUnchanged;
          this.passStats.files += r.filesChecked;
          if (!this.pass.length) {
            this.lastPass = {
              finishedAt: Date.now(),
              ms: Date.now() - this.passStats.startedAt,
              checks: this.passStats.checks,
              folders: this.passStats.folders,
              files: this.passStats.files,
            };
          }
        }
        summary.passInProgress = this.pass.length > 0;
      } else {
        this.pass = [];
      }
    }

    this.totals.added += summary.added;
    this.totals.changed += summary.changed;
    this.totals.removed += summary.removed;
    this.last = summary;
    if (this.pendingRemoval.size) this.scheduleConfirm();
    this.onChecked(summary);
    return summary;
  }

  /** Possible removals get their second look a few seconds later, not at the next tick. */
  private scheduleConfirm(): void {
    if (this.confirmTimer !== null || this.stopped) return;
    this.confirmTimer = window.setTimeout(() => {
      this.confirmTimer = null;
      void this.check("quick");
    }, CONFIRM_DELAY_MS);
  }

  /** Folders worth a look every time: open notes, possible removals, and recent activity. */
  private quickFolders(s: Settings, includeRecent: boolean): string[] {
    const out = new Set<string>(this.pendingRemoval);
    this.app.workspace.iterateAllLeaves((leaf) => {
      // Background tabs Obsidian hasn't loaded keep their file in the saved state.
      const viewFile = (leaf.view as { file?: unknown } | undefined)?.file;
      const saved = (leaf.getViewState()?.state as { file?: unknown } | undefined)?.file;
      const path = viewFile instanceof TFile ? viewFile.path : typeof saved === "string" ? saved : null;
      if (path) out.add(parentOf(path));
    });
    if (includeRecent && s.scope === "recent") for (const f of this.recentFolders(s)) out.add(f);
    const skip = this.skipper(s);
    return [...out].filter((f) => f === "" || !skip(f));
  }

  /** Folders with a change in the last few days: from Obsidian's index, plus what this plugin saw. */
  recentFolders(s: Settings): string[] {
    const now = Date.now();
    const cutoff = now - s.recentDays * 86400 * 1000;
    if (!this.activeFromIndex || now - this.activeFromIndex.at > RECOUNT_ACTIVE_MS) {
      const folders = new Map<string, number>();
      for (const f of this.app.vault.getFiles()) {
        if (f.stat.mtime < cutoff) continue;
        const p = parentOf(f.path);
        folders.set(p, Math.max(folders.get(p) ?? 0, f.stat.mtime));
      }
      this.activeFromIndex = { at: now, folders };
    }
    const merged = new Map(this.activeFromIndex.folders);
    for (const [f, t] of this.active) {
      if (t < cutoff) this.active.delete(f);
      else merged.set(f, Math.max(merged.get(f) ?? 0, t));
    }
    return [...merged]
      .filter(([, t]) => t >= cutoff)
      .sort((a, b) => b[1] - a[1])
      .map(([f]) => f);
  }

  private passRoots(s: Settings): string[] {
    if (s.scope === "vault") return [""];
    if (s.scope === "recent") return s.recentSweep ? [""] : [];
    const roots = [...new Set(s.folders.map(cleanFolder))];
    // A folder inside another chosen folder is covered already.
    return roots.filter((f) => !roots.some((o) => o !== f && (o === "" || f.startsWith(o + "/"))));
  }

  private skipper(s: Settings): (path: string) => boolean {
    const skips = s.skipFolders.map(cleanFolder).filter(Boolean);
    const cache = this.app.metadataCache as unknown as { isUserIgnored?: (path: string) => boolean };
    const excluded =
      s.skipExcluded && typeof cache.isUserIgnored === "function" ? cache.isUserIgnored.bind(cache) : null;
    return (path: string) =>
      skips.some((f) => path === f || path.startsWith(f + "/")) ||
      (excluded !== null && (excluded(path) || excluded(path + "/")));
  }

  /** How far the background pass has got, for the settings tab. */
  passProgress(): { folders: number; checks: number; waiting: number } | null {
    return this.pass.length ? { folders: this.passStats.folders, checks: this.passStats.checks, waiting: this.pass.length } : null;
  }
}

function parentOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

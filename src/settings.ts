/** Which folders a check looks at. */
export type Scope = "vault" | "recent" | "folders";
/** Which files get checked for edits (one disk read each). New and removed files are found in every case. */
export type EditTypes = "notes" | "all";

export interface Settings {
  /** Check for changes at all. */
  enabled: boolean;
  scope: Scope;
  /** Seconds between checks. */
  intervalSeconds: number;
  /** Most folders listed per check; a bigger vault is covered over several checks. */
  folderBudget: number;
  /** "Recently active": folders with a change in this many days are checked every time. */
  recentDays: number;
  /** "Recently active": also go through the whole vault a little at a time, to find new activity. */
  recentSweep: boolean;
  /** "Only these folders": the folders checked, with their subfolders. */
  folders: string[];
  /** Folders never checked, in every mode. */
  skipFolders: string[];
  /** Also leave alone what Obsidian's "Excluded files" setting hides. */
  skipExcluded: boolean;
  editTypes: EditTypes;
  /** Check at once when you come back to Obsidian or open a note. */
  checkOnFocus: boolean;
  statusBar: boolean;
  noticeOnChanges: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  scope: "vault",
  intervalSeconds: 15,
  folderBudget: 500,
  recentDays: 7,
  recentSweep: true,
  folders: [],
  skipFolders: [],
  skipExcluded: true,
  editTypes: "notes",
  checkOnFocus: true,
  statusBar: true,
  noticeOnChanges: false,
};

export const INTERVAL_MIN = 5;
export const INTERVAL_MAX = 300;
export const FOLDER_BUDGETS = [100, 250, 500, 1000, 2500, 5000];

/** Fills in anything missing or out of range from older or hand-edited settings. */
export function cleanSettings(raw: unknown): Settings {
  const s: Settings = { ...DEFAULT_SETTINGS, ...(raw && typeof raw === "object" ? (raw as Partial<Settings>) : {}) };
  if (!["vault", "recent", "folders"].includes(s.scope)) s.scope = DEFAULT_SETTINGS.scope;
  if (!["notes", "all"].includes(s.editTypes)) s.editTypes = DEFAULT_SETTINGS.editTypes;
  const num = (v: unknown, d: number, lo: number, hi: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : d;
  s.intervalSeconds = num(s.intervalSeconds, DEFAULT_SETTINGS.intervalSeconds, INTERVAL_MIN, INTERVAL_MAX);
  s.folderBudget = num(s.folderBudget, DEFAULT_SETTINGS.folderBudget, 50, 20000);
  s.recentDays = num(s.recentDays, DEFAULT_SETTINGS.recentDays, 1, 90);
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  s.folders = list(s.folders);
  s.skipFolders = list(s.skipFolders);
  for (const k of ["enabled", "recentSweep", "skipExcluded", "checkOnFocus", "statusBar", "noticeOnChanges"] as const) {
    if (typeof s[k] !== "boolean") s[k] = DEFAULT_SETTINGS[k];
  }
  return s;
}

/** A folder path as the vault spells it: trimmed, forward slashes, no leading or trailing slash. */
export function cleanFolder(path: string): string {
  return path
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/|\/$/g, "");
}

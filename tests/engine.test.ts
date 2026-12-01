import { describe, expect, it } from "vitest";
import {
  DirEntry,
  DiskIo,
  DiskStat,
  EngineState,
  Known,
  VaultSide,
  WorkItem,
  runCheck,
  vaultName,
} from "../src/engine";

const parent = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/** A disk: real path → file stat, or a folder marker. "" is the root. */
class FakeDisk implements DiskIo {
  files = new Map<string, DiskStat>();
  folders = new Set<string>([""]);
  down = false;
  failList = new Set<string>();
  /** Folders this user may not open. */
  denied = new Set<string>();
  /** Listings after which the disk goes down (to imitate a drop mid-check). */
  dropAfterLists = Infinity;
  lists = 0;
  /** Paths a listing pretends not to see (a flaky server). */
  hideFromListing = new Set<string>();

  /** A folder's own modified time: moves when something in it is added, deleted or renamed, as on a real disk. */
  dirTimes = new Map<string, number>();
  private clock = 1;
  /** Listings per folder, to see which were skipped. */
  listsOf = new Map<string, number>();

  private touch(folder: string): void {
    this.dirTimes.set(folder, ++this.clock);
  }
  addFile(path: string, mtime = 1, size = 1): void {
    const isNew = !this.files.has(path);
    this.files.set(path, { mtime, size });
    this.ensureParents(path);
    if (isNew) this.touch(parent(path)); // an edit leaves the folder's time alone
  }
  addFolder(path: string): void {
    const isNew = !this.folders.has(path);
    this.folders.add(path);
    this.ensureParents(path);
    if (isNew) this.touch(parent(path));
  }
  private ensureParents(path: string): void {
    let p = path;
    while (p.includes("/")) {
      p = p.slice(0, p.lastIndexOf("/"));
      if (!this.folders.has(p)) this.touch(parent(p));
      this.folders.add(p);
    }
  }
  async folderMtime(real: string): Promise<number | null> {
    if (this.down) throw Object.assign(new Error("EIO"), { code: "EIO" });
    return this.folders.has(real) ? (this.dirTimes.get(real) ?? 0) : null;
  }
  remove(path: string): void {
    this.touch(parent(path));
    this.files.delete(path);
    this.folders.delete(path);
    for (const f of [...this.files.keys()]) if (f.startsWith(path + "/")) this.files.delete(f);
    for (const f of [...this.folders]) if (f.startsWith(path + "/")) this.folders.delete(f);
  }
  private childrenOf(folder: string): DirEntry[] {
    const out: DirEntry[] = [];
    const direct = (p: string) => {
      const parent = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
      return p !== "" && parent === folder;
    };
    const name = (p: string) => p.slice(p.lastIndexOf("/") + 1);
    for (const f of this.files.keys()) if (direct(f) && !this.hideFromListing.has(f)) out.push({ name: name(f), kind: "file" });
    for (const f of this.folders) if (direct(f) && !this.hideFromListing.has(f)) out.push({ name: name(f), kind: "folder" });
    return out;
  }
  async list(real: string): Promise<DirEntry[]> {
    this.lists++;
    this.listsOf.set(real, (this.listsOf.get(real) ?? 0) + 1);
    if (this.lists > this.dropAfterLists) this.down = true;
    if (this.down || this.failList.has(real)) throw Object.assign(new Error("EIO"), { code: "EIO" });
    if (this.denied.has(real)) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    if (!this.folders.has(real)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return this.childrenOf(real);
  }
  async stat(real: string): Promise<DiskStat | null> {
    if (this.down) throw new Error("EIO");
    return this.files.get(real) ?? null;
  }
  /** Really there, whatever a listing says. */
  has(real: string): boolean {
    return !this.down && (this.files.has(real) || this.folders.has(real));
  }
  /** Turned off to test without the engine's own direct look. */
  directLook = true;
  async exists(real: string): Promise<boolean> {
    if (this.down) throw Object.assign(new Error("EIO"), { code: "EIO" });
    if (!this.directLook) return false;
    return this.has(real);
  }
  /** As a listing shows it (a flaky listing can hide it). */
  listed(real: string): boolean {
    return this.has(real) && !this.hideFromListing.has(real);
  }
}

/** Obsidian's index, re-reading from the fake disk the way the real adapter does. */
class FakeVault implements VaultSide {
  entries = new Map<string, Known>([["", { kind: "folder" }]]);
  rereads: string[] = [];
  /** Obsidian on Windows re-reads the folder listing before dropping something. */
  windows = false;
  constructor(private disk: FakeDisk) {}

  /** Load everything currently on disk, like Obsidian's start-up listing. */
  loadAll(): this {
    for (const f of this.disk.folders) if (f !== "") this.put(f, { kind: "folder" });
    for (const [p, st] of this.disk.files) this.put(p, { kind: "file", ...st });
    return this;
  }
  private put(path: string, k: Known): void {
    this.entries.set(path, k);
  }
  private drop(path: string): void {
    for (const p of [...this.entries.keys()]) if (p === path || p.startsWith(path + "/")) this.entries.delete(p);
  }
  known(path: string): Known {
    return this.entries.get(path) ?? null;
  }
  childrenOf(folder: string): string[] {
    return [...this.entries.keys()].filter((p) => p !== "" && (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "") === folder);
  }
  realPathOf(path: string): string {
    return path;
  }
  async reread(path: string, real: string): Promise<void> {
    this.rereads.push(path);
    if (this.disk.down) throw new Error("EIO");
    // Obsidian's check before dropping something: a direct look (lstat) on a
    // Mac; on Windows it reads the folder listing again.
    const there = this.windows ? this.disk.listed(real) : this.disk.has(real);
    if (!there) {
      this.drop(path);
      return;
    }
    const st = this.disk.files.get(real);
    if (st) {
      this.put(path, { kind: "file", ...st });
      return;
    }
    this.put(path, { kind: "folder" });
    for (const f of this.disk.folders) if (f.startsWith(real + "/")) this.put(f, { kind: "folder" });
    for (const [p, s] of this.disk.files) if (p.startsWith(real + "/")) this.put(p, { kind: "file", ...s });
  }
}

const ROOT: WorkItem = { folder: "", real: "", deep: true };
const opts = (over: Partial<Parameters<typeof runCheck>[4]> = {}) => ({
  checkEdits: (p: string) => p.endsWith(".md"),
  folderBudget: 1000,
  statBudget: 1000,
  ...over,
});

function setup() {
  const disk = new FakeDisk();
  disk.addFile("Notes/a.md");
  disk.addFile("Notes/b.md");
  disk.addFile("Notes/Sub/c.md");
  disk.addFile("Other/x.pdf");
  const vault = new FakeVault(disk).loadAll();
  return { disk, vault, state: new EngineState() };
}

describe("runCheck", () => {
  it("does nothing when nothing changed", async () => {
    const { disk, vault, state } = setup();
    const r = await runCheck(disk, vault, state, [ROOT], opts());
    expect(vault.rereads).toEqual([]);
    expect(r.foldersListed).toBe(4);
    expect(r.filesChecked).toBe(3); // the .md files only
  });

  it("adds a coworker's new note", async () => {
    const { disk, vault, state } = setup();
    disk.addFile("Notes/Sub/new.md");
    const r = await runCheck(disk, vault, state, [ROOT], opts());
    expect(r.added).toBe(1);
    expect(vault.known("Notes/Sub/new.md")?.kind).toBe("file");
    expect([...r.activeFolders]).toEqual(["Notes/Sub"]);
  });

  it("adds a new folder once, which brings in what's inside", async () => {
    const { disk, vault, state } = setup();
    disk.addFile("New/Deep/one.md");
    disk.addFile("New/two.md");
    const r = await runCheck(disk, vault, state, [ROOT], opts());
    expect(vault.rereads).toEqual(["New"]);
    expect(vault.known("New/Deep/one.md")?.kind).toBe("file");
    expect(r.added).toBe(1);
  });

  it("re-reads an edited note, and only checks edits for the chosen types", async () => {
    const { disk, vault, state } = setup();
    disk.addFile("Notes/a.md", 99, 1);
    disk.addFile("Other/x.pdf", 99, 5);
    const r = await runCheck(disk, vault, state, [ROOT], opts());
    expect(vault.rereads).toEqual(["Notes/a.md"]);
    expect(r.changed).toBe(1);
  });

  it("drops a deleted note at once when only a few items went", async () => {
    const { disk, vault, state } = setup();
    disk.remove("Notes/b.md");
    const r = await runCheck(disk, vault, state, [ROOT], opts());
    expect(r.removed).toBe(1);
    expect(vault.known("Notes/b.md")).toBeNull();
  });

  it("shows a rename under the new name only", async () => {
    const { disk, vault, state } = setup();
    disk.remove("Notes/a.md");
    disk.addFile("Notes/renamed.md");
    await runCheck(disk, vault, state, [ROOT], opts());
    expect(vault.known("Notes/a.md")).toBeNull();
    expect(vault.known("Notes/renamed.md")?.kind).toBe("file");
    expect(vault.rereads).toEqual(["Notes/a.md", "Notes/renamed.md"]);
  });

  it("waits for a second listing before dropping many items from one folder", async () => {
    const disk = new FakeDisk();
    for (let i = 0; i < 20; i++) disk.addFile(`Big/n${i}.md`);
    const vault = new FakeVault(disk).loadAll();
    const state = new EngineState();
    for (let i = 0; i < 12; i++) disk.hideFromListing.add(`Big/n${i}.md`); // a flaky listing...
    let t = 1000;
    const r1 = await runCheck(disk, vault, state, [ROOT], opts({ now: () => t }));
    expect(r1.removed).toBe(0);
    expect([...r1.pendingRemovalFolders]).toEqual(["Big"]);
    // ...that recovers: nothing is dropped, and the sighting is forgotten.
    disk.hideFromListing.clear();
    t += 10000;
    const r2 = await runCheck(disk, vault, state, [ROOT], opts({ now: () => t }));
    expect(r2.removed).toBe(0);
    expect(state.missingSince.size).toBe(0);
    expect(vault.known("Big/n3.md")?.kind).toBe("file");
  });

  it("drops many items once two listings far enough apart agree", async () => {
    const disk = new FakeDisk();
    for (let i = 0; i < 20; i++) disk.addFile(`Big/n${i}.md`);
    const vault = new FakeVault(disk).loadAll();
    const state = new EngineState();
    for (let i = 0; i < 12; i++) disk.remove(`Big/n${i}.md`);
    let t = 1000;
    await runCheck(disk, vault, state, [ROOT], opts({ now: () => t }));
    t += 1000; // too soon
    const early = await runCheck(disk, vault, state, [ROOT], opts({ now: () => t }));
    expect(early.removed).toBe(0);
    t += 5000;
    const late = await runCheck(disk, vault, state, [ROOT], opts({ now: () => t }));
    expect(late.removed).toBe(12);
    expect(vault.known("Big/n0.md")).toBeNull();
    expect(vault.known("Big/n19.md")?.kind).toBe("file");
  });

  it("never drops a file a flaky listing missed but the disk still has", async () => {
    const { disk, vault, state } = setup();
    disk.hideFromListing.add("Notes/a.md");
    const r = await runCheck(disk, vault, state, [ROOT], opts());
    expect(r.removed).toBe(0);
    expect(vault.known("Notes/a.md")?.kind).toBe("file");
  });

  it("on Windows too, where Obsidian's own re-check repeats the listing", async () => {
    const { disk, vault, state } = setup();
    vault.windows = true;
    disk.hideFromListing.add("Notes/a.md"); // Obsidian's re-check would agree it's gone...
    const r = await runCheck(disk, vault, state, [ROOT], opts());
    expect(r.removed).toBe(0); // ...so the engine's own direct look is what keeps it
    expect(vault.known("Notes/a.md")?.kind).toBe("file");
    // Negative control: without that look, the note would be dropped.
    disk.directLook = false;
    await runCheck(disk, vault, new EngineState(), [ROOT], opts());
    expect(vault.known("Notes/a.md")).toBeNull();
  });

  it("still drops a note whose name only changed case", async () => {
    const { disk, vault, state } = setup();
    vault.windows = true;
    disk.remove("Notes/a.md");
    disk.addFile("Notes/A.md");
    // On Windows the old spelling still answers a direct look.
    const realExists = disk.exists.bind(disk);
    disk.exists = async (real) => real.toLowerCase() === "notes/a.md" || realExists(real);
    await runCheck(disk, vault, state, [ROOT], opts());
    expect(vault.known("Notes/a.md")).toBeNull();
    expect(vault.known("Notes/A.md")?.kind).toBe("file");
  });

  it("isn't stopped for good by folders a coworker moved away", async () => {
    const disk = new FakeDisk();
    for (let i = 0; i < 10; i++) disk.addFile(`Clients/C${i}/n.md`);
    disk.addFile("Later/x.md");
    const vault = new FakeVault(disk).loadAll();
    const state = new EngineState();
    // The pass has Clients' subfolders queued; then Clients is moved into Archive.
    const queued: WorkItem[] = [...Array(10).keys()].map((i) => ({ folder: `Clients/C${i}`, real: `Clients/C${i}`, deep: true }));
    queued.push({ folder: "Later", real: "Later", deep: true });
    disk.remove("Clients");
    disk.addFile("Later/new.md");
    const r = await runCheck(disk, vault, state, queued, opts({ maxFailuresInRow: 3, folderConcurrency: 1 }));
    expect(r.aborted).toBe(false);
    expect(r.failed).toEqual([]); // gone isn't a failure
    expect(vault.known("Later/new.md")?.kind).toBe("file"); // the pass moved on
    expect([...r.pendingRemovalFolders]).toContain("Clients"); // and asks for a look at the parent
  });

  it("isn't stopped for good by folders that keep failing while the share is fine", async () => {
    const disk = new FakeDisk();
    for (let i = 0; i < 12; i++) disk.addFile(`F${i}/n.md`);
    const vault = new FakeVault(disk).loadAll();
    for (let i = 0; i < 11; i++) disk.failList.add(`F${i}`);
    disk.addFile("F11/new.md");
    const r = await runCheck(disk, vault, new EngineState(), [ROOT], opts({ maxFailuresInRow: 3, folderConcurrency: 1 }));
    expect(r.aborted).toBe(false);
    expect(vault.known("F11/new.md")?.kind).toBe("file");
  });

  it("goes into linked folders Obsidian shows, and hands new links to Obsidian", async () => {
    const disk = new FakeDisk();
    disk.addFile("Linked/n.md");
    const vault = new FakeVault(disk).loadAll();
    disk.addFile("Linked/new.md");
    disk.addFolder("NewLink");
    const realList = disk.list.bind(disk);
    // Both show up as special entries, the way Windows lists a DFS link.
    disk.list = async (real) =>
      (await realList(real)).map((e) => (e.name === "Linked" || e.name === "NewLink" ? { ...e, kind: "other" as const } : e));
    await runCheck(disk, vault, new EngineState(), [ROOT], opts());
    expect(vault.known("Linked/new.md")?.kind).toBe("file");
    expect(vault.known("NewLink")?.kind).toBe("folder");
  });

  it("does nothing at all when the share is unreachable", async () => {
    const { disk, vault, state } = setup();
    disk.down = true;
    const r = await runCheck(disk, vault, state, [ROOT], opts());
    expect(r.unreachable).toBe(true);
    expect(r.remaining).toEqual([ROOT]);
    expect(vault.rereads).toEqual([]);
  });

  it("re-reads nothing when the share drops during the check", async () => {
    const { disk, vault, state } = setup();
    disk.remove("Notes/b.md");
    disk.addFile("Notes/new.md");
    disk.dropAfterLists = 4; // every folder lists, then the re-check before acting fails
    const r = await runCheck(disk, vault, state, [ROOT], opts());
    expect(r.unreachable).toBe(true);
    expect(vault.rereads).toEqual([]);
    expect(vault.known("Notes/b.md")?.kind).toBe("file");
  });

  it("leaves a folder alone when its listing fails", async () => {
    const { disk, vault, state } = setup();
    disk.remove("Notes/Sub/c.md");
    disk.failList.add("Notes/Sub");
    const r = await runCheck(disk, vault, state, [ROOT], opts());
    expect(r.failed).toEqual(["Notes/Sub"]);
    expect(vault.known("Notes/Sub/c.md")?.kind).toBe("file");
  });

  it("stops when the share goes down mid-check, and re-reads nothing", async () => {
    const disk = new FakeDisk();
    for (let i = 0; i < 12; i++) disk.addFile(`F${i}/n.md`);
    const vault = new FakeVault(disk).loadAll();
    disk.addFile("F0/new.md");
    disk.dropAfterLists = 3; // the root and two folders list, then nothing answers
    const r = await runCheck(disk, vault, new EngineState(), [ROOT], opts({ maxFailuresInRow: 3, folderConcurrency: 1 }));
    expect(r.aborted).toBe(true);
    expect(vault.rereads).toEqual([]);
    expect(r.remaining).toEqual([ROOT]);
  });

  it("keeps going past folders this user may not open", async () => {
    const disk = new FakeDisk();
    for (let i = 0; i < 12; i++) disk.addFile(`F${i}/n.md`);
    const vault = new FakeVault(disk).loadAll();
    for (let i = 0; i < 11; i++) disk.denied.add(`F${i}`);
    disk.addFile("F11/new.md");
    const r = await runCheck(disk, vault, new EngineState(), [ROOT], opts({ maxFailuresInRow: 3, folderConcurrency: 1 }));
    expect(r.aborted).toBe(false);
    expect(r.failed.length).toBe(11);
    expect(vault.known("F11/new.md")?.kind).toBe("file");
    expect(vault.known("F0/n.md")?.kind).toBe("file"); // a locked folder's notes are left as they were
  });

  it("doesn't re-read an edit Obsidian already took in while the check ran (a local save)", async () => {
    const { disk, vault, state } = setup();
    disk.addFile("Notes/a.md", 99, 1); // saved on this computer...
    const realStat = disk.stat.bind(disk);
    disk.stat = async (real) => {
      const st = await realStat(real);
      // ...and Obsidian records the save between the folder listing and this stat.
      if (real === "Notes/a.md" && st) vault.entries.set("Notes/a.md", { kind: "file", ...st });
      return st;
    };
    const r = await runCheck(disk, vault, state, [ROOT], opts());
    expect(vault.rereads).toEqual([]);
    expect(r.changed).toBe(0);
  });

  it("counts an edit only when Obsidian took in something new", async () => {
    const { disk, vault, state } = setup();
    disk.addFile("Notes/a.md", 99, 1);
    vault.reread = async () => {}; // Obsidian already had it, say
    const r = await runCheck(disk, vault, state, [ROOT], opts());
    expect(r.changed).toBe(0);
  });

  it("starts a stopped part over next time, since nothing was re-read", async () => {
    const disk = new FakeDisk();
    for (let i = 0; i < 6; i++) disk.addFile(`F${i}/n.md`);
    const vault = new FakeVault(disk).loadAll();
    let calls = 0;
    const items: WorkItem[] = [{ folder: "F0", real: "F0", deep: true }, { folder: "F1", real: "F1", deep: true }];
    const r = await runCheck(disk, vault, new EngineState(), items, opts({ shouldStop: () => ++calls > 2, folderConcurrency: 1 }));
    expect(r.remaining).toEqual(items);
  });

  it("continues where it left off when the folder budget runs out", async () => {
    const disk = new FakeDisk();
    for (let i = 0; i < 10; i++) disk.addFile(`F${i}/n.md`);
    const vault = new FakeVault(disk).loadAll();
    disk.addFile("F9/new.md");
    const state = new EngineState();
    const r1 = await runCheck(disk, vault, state, [ROOT], opts({ folderBudget: 4, folderConcurrency: 2 }));
    expect(r1.foldersListed).toBe(4);
    expect(r1.remaining.length).toBe(7);
    const r2 = await runCheck(disk, vault, state, r1.remaining, opts({ folderBudget: 100 }));
    expect(r2.remaining).toEqual([]);
    expect(vault.known("F9/new.md")?.kind).toBe("file");
  });

  it("checks a flat folder without its subfolders", async () => {
    const { disk, vault, state } = setup();
    disk.addFile("Notes/Sub/new.md");
    disk.addFile("Notes/top.md");
    await runCheck(disk, vault, state, [{ folder: "Notes", real: "Notes", deep: false }], opts());
    expect(vault.known("Notes/top.md")?.kind).toBe("file");
    expect(vault.known("Notes/Sub/new.md")).toBeNull();
  });

  it("leaves hidden and skipped paths alone", async () => {
    const { disk, vault, state } = setup();
    disk.addFile(".obsidian/plugins/x.json");
    disk.addFile("Archive/old.md");
    disk.addFile("Notes/.draft.md");
    await runCheck(disk, vault, state, [ROOT], opts({ skip: (p) => p === "Archive" || p.startsWith("Archive/") }));
    expect(vault.rereads).toEqual([]);
  });

  it("spells names the way Obsidian does but re-reads them by their real name", async () => {
    const disk = new FakeDisk();
    disk.addFolder("Notes");
    const vault = new FakeVault(disk).loadAll();
    const decomposed = "Cafe\u0301\u00A0list.md";
    disk.addFile(`Notes/${decomposed}`);
    const seen: [string, string][] = [];
    const orig = vault.reread.bind(vault);
    vault.reread = async (p, real) => {
      seen.push([p, real]);
      return orig(p, real);
    };
    await runCheck(disk, vault, new EngineState(), [ROOT], opts());
    expect(seen).toEqual([[`Notes/${vaultName(decomposed)}`, `Notes/${decomposed}`]]);
    expect(vaultName(decomposed)).toBe("Café list.md");
  });

  it("gives up on a path Obsidian won't add after three tries", async () => {
    const { disk, vault, state } = setup();
    disk.addFile("Notes/odd.md");
    vault.reread = async () => {}; // Obsidian ignores it
    for (let i = 0; i < 4; i++) await runCheck(disk, vault, state, [ROOT], opts());
    expect(state.unresolvable.has("Notes/odd.md")).toBe(true);
  });

  describe("skipping unchanged folders", () => {
    it("doesn't list an unchanged folder again, but still checks its notes for edits", async () => {
      const { disk, vault, state } = setup();
      await runCheck(disk, vault, state, [ROOT], opts());
      const before = disk.listsOf.get("Notes");
      disk.addFile("Notes/a.md", 99, 1); // an edit: the folder's own time doesn't move
      const r = await runCheck(disk, vault, state, [ROOT], opts());
      expect(disk.listsOf.get("Notes")).toBe(before);
      expect(r.foldersUnchanged).toBe(3);
      expect(r.changed).toBe(1);
    });

    it("lists a folder again once something in it was added", async () => {
      const { disk, vault, state } = setup();
      await runCheck(disk, vault, state, [ROOT], opts());
      disk.addFile("Notes/Sub/new.md");
      const r = await runCheck(disk, vault, state, [ROOT], opts());
      expect(r.added).toBe(1);
      expect(r.foldersListed).toBe(2); // the root (always) and Notes/Sub
    });

    it("lists a changed folder once more after it settles, then trusts its time until the relist", async () => {
      const { disk, vault, state } = setup();
      let t = 1000;
      const check = () => runCheck(disk, vault, state, [ROOT], opts({ now: () => t, relistAfterMs: 120000 }));
      expect((await check()).foldersUnchanged).toBe(0); // first listing
      t += 10000;
      expect((await check()).foldersUnchanged).toBe(3); // too soon to list again
      t += 25000;
      expect((await check()).foldersUnchanged).toBe(0); // 35 s on: listed again, now settled
      t += 60000;
      expect((await check()).foldersUnchanged).toBe(3); // trusted
      t += 70000;
      expect((await check()).foldersUnchanged).toBe(0); // 130 s since the last listing: relisted
    });

    it("catches a change an out-of-date listing missed, at the settle listing", async () => {
      const { disk, vault, state } = setup();
      let t = 1000;
      const check = () => runCheck(disk, vault, state, [ROOT], opts({ now: () => t }));
      await check();
      t += 40000;
      await check(); // settled
      disk.addFile("Notes/new.md"); // the folder's time moves...
      disk.hideFromListing.add("Notes/new.md"); // ...but Windows serves an old listing
      t += 15000;
      await check();
      expect(vault.known("Notes/new.md")).toBeNull();
      disk.hideFromListing.clear(); // the cached listing expires
      t += 15000;
      await check(); // still within the settle time: Obsidian's list is used
      t += 20000;
      await check(); // 35 s after that listing: listed again
      expect(vault.known("Notes/new.md")?.kind).toBe("file");
    });

    it("lists a folder with a removal waiting for its second look", async () => {
      const disk = new FakeDisk();
      for (let i = 0; i < 20; i++) disk.addFile(`Big/n${i}.md`);
      const vault = new FakeVault(disk).loadAll();
      const state = new EngineState();
      let t = 1000;
      await runCheck(disk, vault, state, [ROOT], opts({ now: () => t }));
      for (let i = 0; i < 12; i++) disk.remove(`Big/n${i}.md`);
      t += 1000;
      await runCheck(disk, vault, state, [ROOT], opts({ now: () => t })); // first sighting
      const lists = disk.listsOf.get("Big");
      t += 6000;
      const r = await runCheck(disk, vault, state, [ROOT], opts({ now: () => t }));
      expect(disk.listsOf.get("Big")).toBe((lists ?? 0) + 1);
      expect(r.removed).toBe(12);
    });

    it("lists a folder again after a new file there couldn't be added", async () => {
      const { disk, vault, state } = setup();
      await runCheck(disk, vault, state, [ROOT], opts());
      disk.addFile("Notes/new.md");
      const realReread = vault.reread.bind(vault);
      vault.reread = async () => {}; // Obsidian doesn't take it this time
      await runCheck(disk, vault, state, [ROOT], opts());
      vault.reread = realReread;
      const r = await runCheck(disk, vault, state, [ROOT], opts());
      expect(r.added).toBe(1);
    });
  });

  it("stops between steps when asked", async () => {
    const { disk, vault, state } = setup();
    disk.addFile("Notes/new.md");
    const r = await runCheck(disk, vault, state, [ROOT], opts({ shouldStop: () => true }));
    expect(vault.rereads).toEqual([]);
    expect(r.remaining).toEqual([ROOT]);
  });
});

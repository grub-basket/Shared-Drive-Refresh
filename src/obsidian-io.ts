import { App, FileSystemAdapter, Platform, TFile, TFolder } from "obsidian";

/** The parts of Node's directory entry used here (no Node import needed). */
interface Dirent {
  name: string;
  isDirectory(): boolean;
  isFile(): boolean;
}
import type { DirEntry, DiskIo, Known, VaultSide } from "./engine";

/**
 * The parts of Obsidian's desktop file adapter this plugin uses that aren't in
 * its public typings. Each is checked before use.
 */
interface AdapterInternals {
  fsPromises?: {
    readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]>;
    stat(path: string): Promise<{ isFile(): boolean; isDirectory(): boolean; mtimeMs: number; size: number }>;
  };
  /** Re-reads one vault path, queued behind the adapter's own writes and renames. */
  update?(path: string): Promise<void>;
  /** The real path Obsidian uses on disk for a vault path. */
  getRealPath?(path: string): string;
  /** Re-reads a path given its real spelling on disk; must run inside `queue`. */
  reconcileFile?(realPath: string, path: string, immediate?: boolean): Promise<void>;
  queue?<T>(fn: () => Promise<T>): Promise<T>;
  /** Node's path module, which the adapter keeps (so this file needs no Node import). */
  path?: { join(...parts: string[]): string };
}

/**
 * A network share that stops answering can leave a file call hanging for a
 * minute or more. Past this, the call counts as failed so the check can finish
 * and say the drive is unreachable. (The call itself can't be cancelled.)
 */
const DISK_TIMEOUT_MS = 15000;

function timed<T>(work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(Object.assign(new Error("The drive didn't answer in time"), { code: "ETIMEDOUT" }));
    }, DISK_TIMEOUT_MS);
    work.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        window.clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function isGone(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export interface ObsidianSides {
  io: DiskIo;
  vault: VaultSide;
}

/** Disk and vault access for the engine; null where this can't work (mobile, unusual adapters). */
export function obsidianSides(app: App): ObsidianSides | null {
  const adapter = app.vault.adapter;
  if (!Platform.isDesktopApp || !(adapter instanceof FileSystemAdapter)) return null;
  const internals = adapter as unknown as AdapterInternals;
  const fsp = internals.fsPromises;
  if (!fsp || typeof fsp.readdir !== "function" || typeof internals.update !== "function") return null;
  const update = internals.update.bind(adapter);
  const base = adapter.getBasePath();
  const pathModule = internals.path;
  // Node accepts "/" on Windows too, so the fallback is safe there.
  const join =
    pathModule && typeof pathModule.join === "function"
      ? (a: string, b: string) => pathModule.join(a, b)
      : (a: string, b: string) => `${a.replace(/[\\/]+$/, "")}/${b}`;
  const full = (real: string): string => (real === "" ? base : join(base, real));

  const io: DiskIo = {
    async list(real: string): Promise<DirEntry[]> {
      // File types come with the listing (no stat per entry), which matters on a big share.
      const entries = await timed(fsp.readdir(full(real), { withFileTypes: true }));
      return entries.map((d) => ({
        name: d.name,
        kind: d.isDirectory() ? "folder" : d.isFile() ? "file" : "other",
      }));
    },
    async stat(real: string) {
      try {
        const st = await timed(fsp.stat(full(real)));
        return st.isFile() ? { mtime: Math.round(st.mtimeMs), size: st.size } : null;
      } catch (err) {
        if (isGone(err)) return null;
        throw err;
      }
    },
    async exists(real: string): Promise<boolean> {
      try {
        await timed(fsp.stat(full(real)));
        return true;
      } catch (err) {
        if (isGone(err)) return false;
        throw err;
      }
    },
    async folderMtime(real: string): Promise<number | null> {
      try {
        const st = await timed(fsp.stat(full(real)));
        return st.isDirectory() ? Math.round(st.mtimeMs) : null;
      } catch (err) {
        if (isGone(err)) return null;
        throw err;
      }
    },
  };

  const lookup = (path: string) => (path === "" ? app.vault.getRoot() : app.vault.getAbstractFileByPath(path));
  const known = (path: string): Known => {
    const f = lookup(path);
    if (f instanceof TFile) return { kind: "file", mtime: f.stat.mtime, size: f.stat.size };
    if (f instanceof TFolder) return { kind: "folder" };
    return null;
  };

  const vault: VaultSide = {
    known,
    childrenOf(folder: string): string[] {
      const f = lookup(folder);
      return f instanceof TFolder ? f.children.map((c) => c.path) : [];
    },
    realPathOf(path: string): string {
      return typeof internals.getRealPath === "function" ? internals.getRealPath.call(adapter, path) : path;
    },
    async reread(path: string, real: string): Promise<void> {
      // A new name spelled differently on disk (a Mac writing decomposed
      // accents to the share, say): Obsidian has to be given the disk's spelling.
      if (
        real !== path &&
        !known(path) &&
        typeof internals.reconcileFile === "function" &&
        typeof internals.queue === "function"
      ) {
        const reconcile = internals.reconcileFile.bind(adapter);
        await internals.queue.call(adapter, () => reconcile(real, path, true));
        return;
      }
      await update(path);
    },
  };
  return { io, vault };
}

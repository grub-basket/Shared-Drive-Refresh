import type { CheckSummary } from "./refresher";

export function timeOf(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function plural(n: number, word: string): string {
  return `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;
}

/** One sentence about a check, for notices and tooltips. */
export function describeCheck(r: CheckSummary, forNotice: boolean): string {
  if (r.unreachable || r.aborted) return "Couldn't read the vault folder, so nothing was changed. Is the drive connected?";
  const parts: string[] = [];
  if (r.added) parts.push(`${r.added.toLocaleString()} new`);
  if (r.changed) parts.push(`${r.changed.toLocaleString()} edited`);
  if (r.removed) parts.push(`${r.removed.toLocaleString()} removed`);
  const looked = `${plural(r.folders, "folder")} and ${plural(r.files, "note")}`;
  let text = parts.length ? `Picked up ${parts.join(", ")} (checked ${looked}).` : `No changes in ${looked}.`;
  if (r.failed) text += ` ${plural(r.failed, "folder")} couldn't be read.`;
  if (forNotice && r.passInProgress) text += " The rest is checked over the next few checks.";
  return text;
}

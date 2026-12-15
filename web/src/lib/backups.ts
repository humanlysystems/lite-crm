// Settings › Backups (mock backups): the API's shapes, and how backup times read. Backups are made at the
// workspace's 3:00 AM, so their times are shown in the workspace's time zone, not the viewer's.

const RESTORING_EVENT = "lite-crm:restoring";

export interface Backup {
  id: string;
  kind: "nightly" | "manual" | "before_restore";
  status: "running" | "done" | "failed";
  createdAt: string;
  byName: string | null;
  sizeBytes: number | null;
  records: number | null;
}

export interface RestoreDetail {
  records?: number;
  unassigned?: number;
  removed?: number;
  keptLeads?: number;
  erasedAgain?: number;
  /** Set once the data went back. */
  backupCreatedAt?: string;
  error?: string;
}

export interface LastRestore {
  status: "done" | "failed";
  finishedAt: string;
  backupCreatedAt: string | null;
  byName: string | null;
  detail: RestoreDetail;
}

export interface BackupsPage {
  backups: Backup[];
  keepDays: 7 | 30 | 90;
  timeZone: string;
  nightlyHour: number;
  busy: boolean;
  lastRestore: LastRestore | null;
}

export interface RunningRestore {
  startedAt: string;
  byName: string;
  backupCreatedAt: string;
}

export const KEEP_DAYS_CHOICES = [7, 30, 90] as const;

/**
 * Asks whether a restore is running. Plain fetch, not api(): every tab asks every minute, and that must not reset
 * this tab's idle clock (lib/api.ts msSinceServerContact) or the session's (the server reads it without touching it).
 */
export async function fetchRestoreStatus(): Promise<{ restoring: RunningRestore | null; timeZone: string } | null> {
  try {
    const res = await fetch("/api/backups/status", { headers: { "X-Requested-With": "lite-crm" }, credentials: "same-origin" });
    // Signed out: nothing to show. Any other failure: keep what is shown until the next answer.
    if (res.status === 401) return { restoring: null, timeZone: "UTC" };
    return res.ok ? ((await res.json()) as { restoring: RunningRestore | null; timeZone: string }) : null;
  } catch {
    return null;
  }
}

/** Called by api() on a 503 `restoring`, so the line above every screen shows at once instead of on its next poll. */
export function announceRestoring(): void {
  window.dispatchEvent(new Event(RESTORING_EVENT));
}

export function listenForRestoring(onRestoring: () => void): () => void {
  window.addEventListener(RESTORING_EVENT, onRestoring);
  return () => window.removeEventListener(RESTORING_EVENT, onRestoring);
}

const ymd = (d: Date, timeZone: string) => d.toLocaleDateString("en-CA", { timeZone });

/** "3:00 AM", as the mock writes backup times. */
export function clockTime(iso: string, timeZone: string): string {
  return new Date(iso).toLocaleTimeString("en-US", { timeZone, hour: "numeric", minute: "2-digit" });
}

/** "Today", "Yesterday" or "13 Dec 2026", by the workspace's calendar. */
export function backupDay(iso: string, timeZone: string, now = new Date()): string {
  const day = ymd(new Date(iso), timeZone);
  if (day === ymd(now, timeZone)) return "Today";
  if (day === ymd(new Date(now.getTime() - 86_400_000), timeZone)) return "Yesterday";
  return new Date(iso).toLocaleDateString("en-GB", { timeZone, day: "numeric", month: "short", year: "numeric" });
}

/** A backup's row title: "Today, 3:00 AM". */
export const backupWhen = (iso: string, timeZone: string, now = new Date()) => `${backupDay(iso, timeZone, now)}, ${clockTime(iso, timeZone)}`;

/** Inside a sentence: "the backup from yesterday, 3:00 AM" / "from 13 Dec 2026, 3:00 AM". */
export function backupWhenInSentence(iso: string, timeZone: string, now = new Date()): string {
  const day = backupDay(iso, timeZone, now);
  return `${day === "Today" || day === "Yesterday" ? day.toLowerCase() : day}, ${clockTime(iso, timeZone)}`;
}

/** The restore sheet's title: "Restore yesterday’s 3:00 AM backup?" or "Restore the 13 Dec 2026, 3:00 AM backup?". */
export function restoreTitle(iso: string, timeZone: string, now = new Date()): string {
  const day = backupDay(iso, timeZone, now);
  const time = clockTime(iso, timeZone);
  return day === "Today" || day === "Yesterday" ? `Restore ${day.toLowerCase()}’s ${time} backup?` : `Restore the ${day}, ${time} backup?`;
}

/** "4.2 MB", "860 KB". */
export function fileSize(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1000))} KB`;
}

const count = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** A row's second line: who or why, then the counts. */
export function backupLine(b: Backup): string {
  const why = b.kind === "nightly" ? "Nightly." : b.kind === "manual" ? `Made by ${b.byName ?? "someone no longer here"}.` : `Before restore, by ${b.byName ?? "someone no longer here"}.`;
  if (b.status === "running") return `${why} Backing up…`;
  if (b.status === "failed") return `${why} Didn't finish. Try again.`;
  return `${why} ${count(b.records ?? 0, "record", "records")}, ${fileSize(b.sizeBytes ?? 0)}.`;
}

/** The result line's second line after a restore (mock backups, frame 5). */
export function restoreResultLine(r: LastRestore, timeZone: string, now = new Date()): string {
  const day = backupDay(r.finishedAt, timeZone, now);
  const at = `By ${r.byName ?? "someone no longer here"}, ${day === "Today" || day === "Yesterday" ? day.toLowerCase() : day} at ${clockTime(r.finishedAt, timeZone)}.`;
  const d = r.detail;
  if (r.status === "failed") return `${at} ${d.error ?? "Nothing changed."}`;
  const parts = [at, `${count(d.records ?? 0, "record", "records")}.`];
  if (d.unassigned) parts.push(`${count(d.unassigned, "record", "records")} became unassigned.`);
  if (d.removed) parts.push(`${count(d.removed, "record", "records")} that pointed to someone or something no longer here ${d.removed === 1 ? "was" : "were"} left out.`);
  if (d.keptLeads) parts.push(`${count(d.keptLeads, "lead", "leads")} that arrived during the restore ${d.keptLeads === 1 ? "was" : "were"} kept.`);
  if (d.erasedAgain) parts.push(`${count(d.erasedAgain, "person", "people")} erased since the backup ${d.erasedAgain === 1 ? "was" : "were"} erased again.`);
  return parts.join(" ");
}

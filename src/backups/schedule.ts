import { getSetting, getTimeZone } from "../settings-repo";
import { DAY, iso } from "../lib/time";
import { claimBackup, writeBackup } from "./create";
import { failStaleRuns, finishRestored } from "./restore";
import { KEEP_DAYS_KEY } from "./tables";

export const KEEP_DAYS_CHOICES = [7, 30, 90] as const;
export const DEFAULT_KEEP_DAYS = 30;

/** The nightly backup's hour in the workspace's time zone (mock backups, frame 1). */
export const NIGHTLY_HOUR = 3;

/** R2 deletes at most 1000 keys per call. */
const R2_DELETE_BATCH = 1000;

export async function keepDays(db: D1Database): Promise<number> {
  const value = Number(await getSetting(db, KEEP_DAYS_KEY));
  return (KEEP_DAYS_CHOICES as readonly number[]).includes(value) ? value : DEFAULT_KEEP_DAYS;
}

/** The date and hour at `now` in the workspace's time zone. */
export function localDateAndHour(now: Date, timeZone: string): { date: string; hour: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(now).map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

/**
 * The cron step (every 15 minutes): during the nightly hour, make tonight's backup if there isn't one yet (a
 * running restore or backup makes it wait for the next run), then delete backups past their days.
 */
export async function runScheduledBackups(env: Pick<Env, "DB" | "FILES" | "AUTH_SECRET">, now = new Date()): Promise<{ made: boolean; deleted: number }> {
  await failStaleRuns(env.DB, now);
  await finishRestored(env, now);
  const local = localDateAndHour(now, await getTimeZone(env.DB));
  let made = false;
  if (local.hour === NIGHTLY_HOUR) {
    const id = await claimBackup(env.DB, "nightly", null, local.date, now);
    if (id) {
      await writeBackup(env, id);
      made = true;
    }
  }
  return { made, deleted: await deleteExpiredBackups(env, now) };
}

/** Backups older than the chosen days: the file first, then the row, so a failed R2 delete is tried again tomorrow. */
export async function deleteExpiredBackups(env: Pick<Env, "DB" | "FILES">, now = new Date()): Promise<number> {
  const cutoff = iso(new Date(now.getTime() - (await keepDays(env.DB)) * DAY));
  const expired = (await env.DB.prepare("SELECT id, r2_key FROM backups WHERE created_at < ? AND status != 'running'").bind(cutoff).all<{ id: string; r2_key: string | null }>()).results;
  const keys = expired.flatMap((b) => (b.r2_key ? [b.r2_key] : []));
  for (let i = 0; i < keys.length; i += R2_DELETE_BATCH) await env.FILES.delete(keys.slice(i, i + R2_DELETE_BATCH));
  if (expired.length > 0) await env.DB.batch(expired.map((b) => env.DB.prepare("DELETE FROM backups WHERE id = ?").bind(b.id)));
  return expired.length;
}

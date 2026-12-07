// Dates read the way the mock shows them ("4 Dec", "Tue", "11:20", "28 Jan 2027"), in the viewer's own time
// zone. The locale is pinned to en-GB so the order and wording never change with the browser's language.
export const LOCALE = "en-GB";

const DAY_MS = 86_400_000;

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

const time = (d: Date) => d.toLocaleTimeString(LOCALE, { hour: "numeric", minute: "2-digit" });

/** Short form for lists: "9:42", "Yesterday", "Tue", "27 Nov", "27 Nov 2025". The next six days read as weekdays too. */
export function shortWhen(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const days = Math.round((startOfDay(now) - startOfDay(d)) / DAY_MS);
  if (days === 0) return time(d);
  if (days === 1) return "Yesterday";
  if (days > 1 && days < 7) return d.toLocaleDateString(LOCALE, { weekday: "short" });
  if (days === -1) return "Tomorrow";
  if (days < -1 && days > -7) return d.toLocaleDateString(LOCALE, { weekday: "short" });
  if (d.getFullYear() === now.getFullYear()) return d.toLocaleDateString(LOCALE, { day: "numeric", month: "short" });
  return d.toLocaleDateString(LOCALE, { day: "numeric", month: "short", year: "numeric" });
}

/** Long form for timelines: "Today, 9:42", "Yesterday, 16:05", "27 Nov, 11:20". */
export function longWhen(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const days = Math.round((startOfDay(now) - startOfDay(d)) / DAY_MS);
  if (days === 0) return `Today, ${time(d)}`;
  if (days === 1) return `Yesterday, ${time(d)}`;
  const date = d.toLocaleDateString(LOCALE, { day: "numeric", month: "short", ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
  return `${date}, ${time(d)}`;
}

/** A signature's time as the mock's signature block writes it: "4 Dec 2026, 11:05 GST". */
export function signedWhen(iso: string): string {
  return new Date(iso).toLocaleString(LOCALE, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
}

/** A due date as the mock writes it: "Fri 4 Dec" (with the year when it isn't this year). */
export function dueDay(iso: string, now = new Date()): string {
  const d = new Date(iso);
  return d.toLocaleDateString(LOCALE, { weekday: "short", day: "numeric", month: "short", ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) }).replace(",", "");
}

/** "Overdue 2 days" for a past due date, else null. */
export function overdueText(iso: string, now = new Date()): string | null {
  const days = Math.round((startOfDay(now) - startOfDay(new Date(iso))) / DAY_MS);
  if (days < 1) return null;
  return `Overdue ${days} ${days === 1 ? "day" : "days"}`;
}

/** A timeline date for older entries, as the mock shows them: "Mon 30 Nov". */
export function dayOnly(iso: string, now = new Date()): string {
  return dueDay(iso, now);
}

/** A local datetime-local input value → UTC ISO string the API accepts. */
export function localInputToIso(value: string): string | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** "Jordan Lee", "Jordan Lee and Sam Rivera", "A, B and C". */
export const joinNames = (names: string[]) => (names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

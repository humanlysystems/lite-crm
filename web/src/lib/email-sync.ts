import { dueDay } from "./format";

// Gmail and Outlook sync (mock email-sync): the shapes /api/email-sync answers with, and the words the screens share.

export type MailProvider = "google" | "microsoft";
export type MailboxState = "on" | "paused" | "stopped";

export interface Mailbox {
  id: string;
  provider: MailProvider;
  address: string;
  state: MailboxState;
  stateChangedAt: string | null;
  lastSyncedAt: string | null;
  loggedCount: number;
  excluded: string[];
}

export const PROVIDER_LABEL: Record<MailProvider, string> = { google: "Gmail", microsoft: "Outlook" };
/** The letter on the provider's square mark. */
export const PROVIDER_MARK: Record<MailProvider, string> = { google: "G", microsoft: "O" };
const PROVIDER_COMPANY: Record<MailProvider, string> = { google: "Google", microsoft: "Microsoft" };

export const STATE_LABEL: Record<MailboxState, string> = { on: "On", paused: "Paused", stopped: "Stopped" };

/** "3 min ago", "2 h ago", or the day for anything older. */
function ago(iso: string, now = new Date()): string {
  const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} h ago`;
  return `on ${dueDay(iso, now)}`;
}

const emails = (n: number) => `${n} ${n === 1 ? "email" : "emails"}`;

/**
 * The line under a mailbox (frame 2): "Gmail. Last synced 3 min ago. 184 emails logged.", "Paused on Fri 11 Dec.",
 * or "Microsoft ended the access on Mon 14 Dec." `withCount` leaves the count out where the row is short (frame 5).
 */
export function mailboxLine(m: Mailbox, withCount = true): string {
  const count = withCount ? ` ${emails(m.loggedCount)} logged.` : "";
  const since = m.stateChangedAt ? dueDay(m.stateChangedAt) : "";
  if (m.state === "stopped") return `${PROVIDER_LABEL[m.provider]}. ${PROVIDER_COMPANY[m.provider]} ended the access on ${since}.`;
  if (m.state === "paused") return `${PROVIDER_LABEL[m.provider]}. Paused on ${since}.${count}`;
  const synced = m.lastSyncedAt ? `Last synced ${ago(m.lastSyncedAt)}.` : "Syncing for the first time.";
  return `${PROVIDER_LABEL[m.provider]}. ${synced}${count}`;
}

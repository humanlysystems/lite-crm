/**
 * After a sign-in link is sent, this browser waits 15 minutes before asking for another one for the same email
 * (the server sends nothing new in that time anyway: src/auth/login-tokens.ts). Another email is not held back.
 * Kept in localStorage under a hash of the email, so the address itself isn't left behind on a shared computer.
 */
const STORAGE_KEY = "lite-crm-link-sent";
export const LINK_COOLDOWN_MS = 15 * 60_000;

type SentAt = Record<string, number>;

function read(): SentAt {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? (parsed as SentAt) : {};
  } catch {
    return {};
  }
}

async function emailKey(email: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email.trim().toLowerCase()));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Remembers that a link was just sent to this email; old entries are dropped on the way. */
export async function rememberLinkSent(email: string): Promise<void> {
  const now = Date.now();
  const kept = Object.fromEntries(Object.entries(read()).filter(([, at]) => now - at < LINK_COOLDOWN_MS));
  kept[await emailKey(email)] = now;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(kept));
  } catch {
    // Storage off (private mode): the server's own limit still applies.
  }
}

/** When this browser may ask again for this email, or null if it may now. */
export async function linkAllowedAt(email: string): Promise<number | null> {
  if (!email.trim()) return null;
  const sentAt = read()[await emailKey(email)];
  if (!sentAt) return null;
  const allowedAt = sentAt + LINK_COOLDOWN_MS;
  return allowedAt > Date.now() ? allowedAt : null;
}

import { api } from "./api";
import { announceSignedOutToOtherTabs } from "./session-events";

/**
 * Ends the session (or every session), tells the other tabs, and reloads at /sign-in. The full reload drops all
 * in-memory state of the signed-in app. A failed logout call still signs this tab out: the server clears the
 * cookie even for a dead session, and a 401 here means it was already gone.
 */
export async function signOutAndGoToSignIn(everywhere = false): Promise<void> {
  await api("POST", everywhere ? "/api/auth/logout-all" : "/api/auth/logout").catch(() => undefined);
  announceSignedOutToOtherTabs();
  location.assign("/sign-in");
}

// How the app learns it is signed out, wherever that happens:
// - this tab: any API call answered 401 (session expired, revoked, or the user was deactivated);
// - other tabs: a "signed-out" message on the lite-crm-auth BroadcastChannel, posted on Sign out.
// App.tsx listens to both and switches to the sign-in screen, which unmounts every signed-in screen and its data.

const SIGNED_OUT_EVENT = "lite-crm:signed-out";
const AUTH_CHANNEL_NAME = "lite-crm-auth";
const SIGNED_OUT_MESSAGE = "signed-out";

/** Called by api() on a 401. Local to this tab: other tabs find out from their own next 401 or the channel. */
export function announceSignedOutInThisTab(): void {
  window.dispatchEvent(new Event(SIGNED_OUT_EVENT));
}

/** Tells every other open tab of the app that this browser signed out. */
export function announceSignedOutToOtherTabs(): void {
  // BroadcastChannel is missing only in very old browsers; those tabs still find out on their next 401.
  if (typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel(AUTH_CHANNEL_NAME);
  channel.postMessage(SIGNED_OUT_MESSAGE);
  channel.close();
}

const PASSKEY_REQUIRED_EVENT = "lite-crm:passkey-required";

/**
 * Called by api() on a 403 passkey_required: an Admin turned on the passkey requirement while this person was
 * signed in. App.tsx reloads /api/me, which then says to show the "add a passkey" screen.
 */
export function announcePasskeyRequired(): void {
  window.dispatchEvent(new Event(PASSKEY_REQUIRED_EVENT));
}

export function listenForPasskeyRequired(onRequired: () => void): () => void {
  window.addEventListener(PASSKEY_REQUIRED_EVENT, onRequired);
  return () => window.removeEventListener(PASSKEY_REQUIRED_EVENT, onRequired);
}

/** Runs `onSignedOut` when this tab gets a 401 or another tab signs out. Returns the unsubscribe function. */
export function listenForSignedOut(onSignedOut: () => void): () => void {
  window.addEventListener(SIGNED_OUT_EVENT, onSignedOut);
  const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(AUTH_CHANNEL_NAME);
  if (channel) {
    channel.onmessage = (event: MessageEvent) => {
      if (event.data === SIGNED_OUT_MESSAGE) onSignedOut();
    };
  }
  return () => {
    window.removeEventListener(SIGNED_OUT_EVENT, onSignedOut);
    channel?.close();
  };
}

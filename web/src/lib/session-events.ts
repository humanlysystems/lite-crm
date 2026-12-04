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

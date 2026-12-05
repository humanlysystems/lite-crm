import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { api } from "./api";

type RequestOptionsJSON = Parameters<typeof startAuthentication>[0]["optionsJSON"];
type CreationOptionsJSON = Parameters<typeof startRegistration>[0]["optionsJSON"];

export async function signInWithPasskey(email: string, turnstileToken: string): Promise<void> {
  const { challengeId, options } = await api<{ challengeId: string; options: RequestOptionsJSON }>("POST", "/api/auth/passkey/options", {
    email,
    turnstileToken,
  });
  const response = await startAuthentication({ optionsJSON: options });
  await api("POST", "/api/auth/passkey/verify", { challengeId, response });
}

/** Wraps the one request that stores something, e.g. a screen's Saving…/Saved tracker. */
type TrackSave = <T>(work: Promise<T>) => Promise<T>;
const untracked: TrackSave = (work) => work;

/**
 * Registers a passkey on this device. `trackSave` sees only the verification POST that stores the passkey: the
 * options request and the browser's own prompt save nothing, and a cancelled prompt must not show Saving….
 */
export async function addPasskey(name: string, trackSave: TrackSave = untracked): Promise<void> {
  const { challengeId, options } = await api<{ challengeId: string; options: CreationOptionsJSON }>("POST", "/api/passkeys/register/options");
  const response = await startRegistration({ optionsJSON: options });
  await trackSave(api("POST", "/api/passkeys/register/verify", { challengeId, response, name }));
}

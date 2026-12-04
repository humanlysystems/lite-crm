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

export async function addPasskey(name: string): Promise<void> {
  const { challengeId, options } = await api<{ challengeId: string; options: CreationOptionsJSON }>("POST", "/api/passkeys/register/options");
  const response = await startRegistration({ optionsJSON: options });
  await api("POST", "/api/passkeys/register/verify", { challengeId, response, name });
}

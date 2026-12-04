import { base64url, requireAuthSecret } from "./crypto";

const encoder = new TextEncoder();

function fromBase64url(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  return Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
}

/**
 * An AES-GCM key derived from AUTH_SECRET with HKDF. `purpose` keeps keys for different uses apart, so a
 * ciphertext made for one can never be opened as another.
 */
async function boxKey(authSecret: string, purpose: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", encoder.encode(requireAuthSecret(authSecret)), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: encoder.encode("lite-crm/secret-box/v1"), info: encoder.encode(purpose) },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** "v1.<iv>.<ciphertext>", both base64url. A fresh 96-bit IV each time, as AES-GCM requires. */
export async function sealSecret(authSecret: string, purpose: string, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await boxKey(authSecret, purpose), encoder.encode(plaintext));
  return `v1.${base64url(iv)}.${base64url(new Uint8Array(sealed))}`;
}

/** Throws if the value was tampered with, sealed for another purpose, or sealed under another AUTH_SECRET. */
export async function openSecret(authSecret: string, purpose: string, sealed: string): Promise<string> {
  const [version, iv, data] = sealed.split(".");
  if (version !== "v1" || !iv || !data) throw new Error("unknown sealed secret format");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64url(iv) }, await boxKey(authSecret, purpose), fromBase64url(data));
  return new TextDecoder().decode(plain);
}

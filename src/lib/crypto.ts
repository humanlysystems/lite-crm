import { AppError } from "./errors";

const encoder = new TextEncoder();

export function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Unguessable token for links and sessions. 32 bytes = 256 bits. */
export function randomToken(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Tokens are stored only as this hash, so a database leak does not leak usable tokens. */
export async function sha256Hex(value: string | ArrayBuffer): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", typeof value === "string" ? encoder.encode(value) : value));
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

/**
 * AUTH_SECRET keys signer links, sealed webhook secrets and the passkey hint/decoy MACs. A short one can be
 * guessed offline, so anything that would use it fails closed (500) instead of running with a weak key.
 */
export const MIN_AUTH_SECRET_LENGTH = 32;

export function requireAuthSecret(authSecret: string | undefined): string {
  if (typeof authSecret === "string" && authSecret.length >= MIN_AUTH_SECRET_LENGTH) return authSecret;
  // Logged for the operator; the visitor only sees the generic 500 envelope.
  console.error(JSON.stringify({ level: "error", message: "AUTH_SECRET is missing or shorter than 32 characters" }));
  throw new AppError(500, "internal", "Something went wrong. Try again.");
}

/** HMAC keyed by AUTH_SECRET, after checking it is strong enough. Keys that aren't AUTH_SECRET use hmacSha256Hex. */
export async function hmacWithAuthSecret(authSecret: string, message: string): Promise<string> {
  return hmacSha256Hex(requireAuthSecret(authSecret), message);
}

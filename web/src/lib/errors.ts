import { ApiError } from "./api";

/** One sentence the person can act on, for anything thrown by api(), WebAuthn or Turnstile. */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError") return "The passkey request was cancelled or timed out. Try again.";
    if (error.name === "InvalidStateError") return "This device already has a passkey for your account.";
  }
  if (error instanceof Error && error.message === "bot_check") {
    return "We couldn't confirm you're a person. Reload the page and try again.";
  }
  return "Something went wrong. Try again.";
}

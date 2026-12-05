import { ApiError } from "./api";

/**
 * Shown when the server answers `reauth_required` (adding a passkey, creating an API key or a webhook on a session
 * older than 15 minutes). The client owns this text, so ErrorNote can tell it apart and offer "Sign in again".
 */
export const REAUTH_REQUIRED_MESSAGE = "For security, sign in again to do this.";

/** One sentence the person can act on, for anything thrown by api(), WebAuthn or Turnstile. */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError && error.code === "reauth_required") return REAUTH_REQUIRED_MESSAGE;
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

/** True for the message errorMessage() gives a `reauth_required` answer. */
export function needsFreshSignIn(message: string): boolean {
  return message === REAUTH_REQUIRED_MESSAGE;
}

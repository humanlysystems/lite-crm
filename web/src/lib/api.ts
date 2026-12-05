import { announcePasskeyRequired, announceSignedOutInThisTab } from "./session-events";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly requestId?: string,
  ) {
    super(message);
  }
}

interface ErrorEnvelope {
  error?: { code?: string; message?: string; requestId?: string };
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * When this tab last reached the server. The server ends a session 15 minutes after its last request
 * (src/auth/sessions.ts), so App.tsx uses this to notice an expired session on an idle screen and hide it.
 */
let lastServerContactMs = Date.now();
export const msSinceServerContact = () => Date.now() - lastServerContactMs;

/**
 * Calls the Worker API. Every call carries X-Requested-With (the CSRF guard requires it on mutations);
 * the browser adds Origin itself. Errors come back as ApiError with the server's user-safe message.
 */
export async function api<T>(method: Method, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { "X-Requested-With": "lite-crm" };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  let res: Response;
  try {
    res = await fetch(path, { method, headers, credentials: "same-origin", body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new ApiError(0, "network", "Can't reach the server. Check your connection and try again.");
  }

  lastServerContactMs = Date.now();
  const data: unknown = await res.json().catch(() => null);
  // Any 401 means the session is gone, whichever screen asked: the whole app goes back to sign-in.
  if (res.status === 401) announceSignedOutInThisTab();
  if (!res.ok) {
    const envelope = (data ?? {}) as ErrorEnvelope;
    if (res.status === 403 && envelope.error?.code === "passkey_required") announcePasskeyRequired();
    throw new ApiError(
      res.status,
      envelope.error?.code ?? "internal",
      envelope.error?.message ?? "Something went wrong. Try again.",
      envelope.error?.requestId,
    );
  }
  return data as T;
}

import { announceRestoring } from "./backups";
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
 * When this tab last reached the server. The server ends a session once it has been idle past the Admin's limit
 * (src/auth/session-limits.ts), so App.tsx uses this to notice an expired session on an idle screen and hide it.
 */
let lastServerContactMs = Date.now();
export const msSinceServerContact = () => Date.now() - lastServerContactMs;

/**
 * Asks whether the session is still live without counting as use, and without resetting this tab's idle clock.
 * A 401 signs this tab out (other tabs find out from their own probe). Network errors are ignored: the next probe asks again.
 */
export async function probeSession(): Promise<void> {
  try {
    const res = await fetch("/api/auth/session", { headers: { "X-Requested-With": "lite-crm" }, credentials: "same-origin" });
    if (res.status === 401) announceSignedOutInThisTab();
  } catch {
    // Offline: nothing to decide yet.
  }
}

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
  if (!res.ok) throw failure(res, data);
  return data as T;
}

/** The ApiError for a refused answer, after telling the rest of the app what it means for everyone. */
function failure(res: Response, data: unknown): ApiError {
  // Any 401 means the session is gone, whichever screen asked: the whole app goes back to sign-in.
  if (res.status === 401) announceSignedOutInThisTab();
  const envelope = (data ?? {}) as ErrorEnvelope;
  if (res.status === 403 && envelope.error?.code === "passkey_required") announcePasskeyRequired();
  // A restore began since this screen last asked: show the line above every screen now.
  if (res.status === 503 && envelope.error?.code === "restoring") announceRestoring();
  return new ApiError(res.status, envelope.error?.code ?? "internal", envelope.error?.message ?? "Something went wrong. Try again.", envelope.error?.requestId);
}

/**
 * Downloads a file the server sends, under the name it gives, or throws ApiError with its user-safe message: a
 * refused download (such as one that needs a recent sign-in) shows on the page instead of saving the error as a file.
 */
export async function downloadFile(path: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(path, { headers: { "X-Requested-With": "lite-crm" }, credentials: "same-origin" });
  } catch {
    throw new ApiError(0, "network", "Can't reach the server. Check your connection and try again.");
  }
  lastServerContactMs = Date.now();
  if (!res.ok) throw failure(res, await res.json().catch(() => null));
  const name = res.headers.get("Content-Disposition")?.match(/filename="([^"]+)"/)?.[1] ?? "download";
  const url = URL.createObjectURL(await res.blob());
  Object.assign(document.createElement("a"), { href: url, download: name }).click();
  URL.revokeObjectURL(url);
}

/**
 * Sends a file as the raw request body (no JSON, no form encoding); the server reads its type from the bytes.
 * Answers with the server's JSON, or throws ApiError with its user-safe message.
 */
export async function uploadFile<T>(method: "PUT" | "POST", path: string, file: File, headers: Record<string, string> = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { method, headers: { ...headers, "X-Requested-With": "lite-crm" }, credentials: "same-origin", body: file });
  } catch {
    throw new ApiError(0, "network", "Can't reach the server. Check your connection and try again.");
  }
  const data = (await res.json().catch(() => null)) as ({ error?: { code?: string; message?: string } } & T) | null;
  if (res.status === 401) announceSignedOutInThisTab();
  if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? "internal", data?.error?.message ?? "Upload failed. Try again.");
  return data as T;
}

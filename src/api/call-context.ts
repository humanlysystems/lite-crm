import { AsyncLocalStorage } from "node:async_hooks";
import type { SessionUser } from "../types";

/**
 * A records API request running inside the app's own route handlers (src/api/records.ts). requireUser takes the
 * person from here instead of a session cookie, and audit rows name the key. Only server code can start one: there
 * is no header or field a caller can send to set it.
 */
export interface ApiCall {
  user: SessionUser;
  key: { id: string; name: string };
}

const storage = new AsyncLocalStorage<ApiCall>();

export const runAsApiCall = <T>(call: ApiCall, work: () => T): T => storage.run(call, work);

export const currentApiCall = (): ApiCall | undefined => storage.getStore();

import { z } from "zod";

/** The record types the records API reaches, as they appear in its paths (/v1/contacts). */
export const API_RECORD_TYPES = ["leads", "contacts", "companies", "deals"] as const;
export type ApiRecordType = (typeof API_RECORD_TYPES)[number];

/**
 * What a key may do with one record type. "create" exists for leads only: it is what every key could do before the
 * records API, and it never reads anything. "write" includes reading, and for leads it includes creating.
 */
export type AccessLevel = "create" | "read" | "write";
export type KeyAccess = Partial<Record<ApiRecordType, AccessLevel>>;

export const AccessBody = z
  .object({
    leads: z.enum(["create", "read", "write"]).optional(),
    contacts: z.enum(["read", "write"]).optional(),
    companies: z.enum(["read", "write"]).optional(),
    deals: z.enum(["read", "write"]).optional(),
  })
  .strict();

/** A stored `access` cell. Anything unreadable is no access at all, so a damaged row fails closed. */
export function parseAccess(json: string | null | undefined): KeyAccess {
  try {
    const parsed = AccessBody.safeParse(JSON.parse(json || "{}"));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

export function allows(access: KeyAccess, type: ApiRecordType, need: AccessLevel): boolean {
  const level = access[type];
  if (need === "create") return type === "leads" && (level === "create" || level === "write");
  if (need === "read") return level === "read" || level === "write";
  return level === "write";
}

/** Anything past creating leads reads or changes records as a person, so it needs one to act as. */
export const needsActor = (access: KeyAccess): boolean =>
  API_RECORD_TYPES.some((type) => allows(access, type, "read"));

export const hasAnyAccess = (access: KeyAccess): boolean => needsActor(access) || allows(access, "leads", "create");

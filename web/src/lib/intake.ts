// Shapes the Worker's intake admin routes return (src/routes/intake-admin.ts). Kept by hand.
import type { Owner } from "./crm";

export interface IntakeForm {
  id: string;
  siteId: string;
  name: string;
  redirectUrl: string;
  fieldMapping: Record<string, string>;
  defaultOwner: Owner | null;
  leadsThisMonth: number;
  actionUrl: string;
  embedUrl: string;
}

export interface Site {
  id: string;
  name: string;
  allowedOrigins: string[];
  turnstile: boolean;
  forms: IntakeForm[];
  leadsThisMonth: number;
}

/** What a key may do per record type (src/api/access.ts). "create" is for leads only. A missing type is no access. */
export type ApiRecordType = "leads" | "contacts" | "companies" | "deals";
export type AccessLevel = "create" | "read" | "write";
export type KeyAccess = Partial<Record<ApiRecordType, AccessLevel>>;

export const API_RECORD_TYPES: readonly ApiRecordType[] = ["leads", "contacts", "companies", "deals"];
export const API_RECORD_LABEL: Record<ApiRecordType, string> = { leads: "Leads", contacts: "Contacts", companies: "Companies", deals: "Deals" };
export const ACCESS_LABEL: Record<AccessLevel, string> = { create: "create only", read: "read", write: "read and write" };

export const canRead = (level: AccessLevel | undefined) => level === "read" || level === "write";
/** Anything past creating leads acts as a person, as the server requires. */
export const accessNeedsPerson = (access: KeyAccess) => API_RECORD_TYPES.some((type) => canRead(access[type]));
export const accessCreatesLeads = (access: KeyAccess) => access.leads === "create" || access.leads === "write";

/** "A", "A and B", "A, B and C". */
const joinNames = (names: string[]) => (names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** "Contacts and companies: read and write. Deals: read." Types sharing a level are named together, in type order. */
export function accessText(access: KeyAccess): string {
  const groups = new Map<AccessLevel, string[]>();
  for (const type of API_RECORD_TYPES) {
    const level = access[type];
    if (level) groups.set(level, [...(groups.get(level) ?? []), API_RECORD_LABEL[type].toLowerCase()]);
  }
  return [...groups]
    .map(([level, names]) => {
      const list = joinNames(names);
      return `${list.charAt(0).toUpperCase()}${list.slice(1)}: ${ACCESS_LABEL[level]}.`;
    })
    .join(" ");
}

export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  access: KeyAccess;
  actsAs: { id: string; name: string } | null;
  defaultOwner: Owner | null;
  lastUsedAt: string | null;
  createdAt: string;
  leadsThisMonth: number;
}

export type HookPreset = "generic" | "google_ads";
export const PRESET_LABEL: Record<HookPreset, string> = { generic: "Zapier, Make, n8n or any tool (JSON)", google_ads: "Google Ads lead form" };

export interface InboundHook {
  id: string;
  name: string;
  preset: HookPreset;
  defaultOwner: Owner | null;
  lastUsedAt: string | null;
  createdAt: string;
  url: string;
  leadsThisMonth: number;
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const leadsThisMonthText = (n: number) => `${plural(n, "lead")} this month`;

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

export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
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

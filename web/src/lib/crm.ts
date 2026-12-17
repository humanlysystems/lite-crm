import type { MailProvider } from "./email-sync";
// Shapes the Worker's CRM routes return (src/crm/*, src/routes/*). Kept by hand: small and stable.
import type { CustomValues } from "./custom-fields";
import type { Role } from "./types";

/** The API key an audited change came through (src/audit.ts), as " via Accounting sync"; "" for changes in the app. */
export function viaApiKey(detail: Record<string, unknown> | undefined): string {
  const key = detail?.apiKey;
  return key && typeof key === "object" && "name" in key && typeof key.name === "string" ? ` via ${key.name}` : "";
}

export interface Owner {
  id: string;
  name: string;
  email: string;
  /** From the directory only: may approve documents (Plan 10 route picker). */
  canApproveDocuments?: boolean;
  /** From the directory only: their main role's name ("Manager"). */
  role?: string;
  /** From the directory only: Admin, Manager or Sales among their roles, so they can join a deal's team. */
  worksDeals?: boolean;
}

export type LeadStatus = "new" | "working" | "qualified" | "disqualified" | "converted";

export const LEAD_STATUS_LABEL: Record<LeadStatus, string> = {
  new: "New",
  working: "Working",
  qualified: "Qualified",
  disqualified: "Disqualified",
  converted: "Converted",
};

/** The statuses a person can pick by hand; `converted` comes only from conversion. */
export const EDITABLE_STATUSES: LeadStatus[] = ["new", "working", "qualified", "disqualified"];

export interface LeadSource {
  site: string;
  form: string;
  channel: string;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string;
  utmTerm: string;
  utmContent: string;
  referrer: string;
  landingPage: string;
}

/** Someone on a deal's or lead's team, with their main role for the Team box's second line. */
export interface TeamMember {
  id: string;
  name: string;
  email: string;
  role: Role;
}

export interface Lead {
  id: string;
  name: string;
  email: string | null;
  phone: string;
  companyName: string;
  title: string;
  message: string;
  status: LeadStatus;
  owner: Owner | null;
  /** The owner's main role ("sales"), for the Team box. */
  ownerRole: Role | null;
  /** People who work the lead with its owner, oldest first. */
  team: TeamMember[];
  source: LeadSource;
  consent: string;
  /** Submitted fields no lead column took (forms, API, hooks). */
  extra: Record<string, string>;
  matchedContactId: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  /** Custom field values by field id (lib/custom-fields.ts). */
  custom: CustomValues;
  /** Files kept with the lead; only the list sends it, for the paperclip. */
  fileCount?: number;
}

/** A file kept with a lead (mock user-asks, frame 1). */
export interface LeadFile {
  id: string;
  name: string;
  size: number;
  /** Opens in a browser tab (PDF, image, text); the rest download. */
  viewable: boolean;
  createdAt: string;
  createdBy: { id: string; name: string } | null;
}

export interface Contact {
  id: string;
  firstName: string;
  lastName: string;
  email: string | null;
  phone: string;
  title: string;
  linkedinUrl: string;
  company: { id: string; name: string } | null;
  /** Linked to a company this reader may not see (another rep's): `company` is null but the link is kept. */
  companyHidden: boolean;
  owner: Owner | null;
  version: number;
  createdAt: string;
  archivedAt: string | null;
  /** Custom field values by field id (lib/custom-fields.ts). */
  custom: CustomValues;
}

export interface Company {
  id: string;
  name: string;
  domain: string | null;
  industry: string;
  size: string;
  country: string;
  owner: Owner | null;
  version: number;
  createdAt: string;
  archivedAt: string | null;
  /** Custom field values by field id (lib/custom-fields.ts). */
  custom: CustomValues;
  contactCount?: number;
}

export type ActivityType = "note" | "task" | "call" | "meeting" | "email";

export interface ActivityEntry {
  kind: "activity";
  id: string;
  at: string;
  actor: { id: string; name: string } | null;
  type: ActivityType;
  subject: string;
  body: string;
  dueAt: string | null;
  doneAt: string | null;
  /** Came in through the email intake: the timeline says "logged by email". */
  loggedByEmail?: boolean;
  /** Who an email sent from the CRM went to; absent or null for one logged by hand. */
  sentTo?: { name: string; email: string } | null;
  /** An email from a connected Gmail or Outlook (mock email-sync, frame 4). */
  synced?: { direction: "in" | "out"; provider: MailProvider; party: string; attachments: string[]; canRemove: boolean } | null;
}

export interface EventEntry {
  kind: "event";
  id: string;
  at: string;
  actor: { id: string; name: string } | null;
  action: string;
  detail: {
    via?: string;
    /** The form a received lead came through ("demo request"), recorded on lead.created. */
    form?: string;
    fields?: string[];
    status?: { from: LeadStatus; to: LeadStatus };
    owner?: { from: string | null; to: string | null; fromName?: string | null; toName?: string | null };
    stage?: { from: string; to: string };
    amount?: number;
    currency?: string;
    lostTo?: string;
    note?: string;
    from?: string;
    poc?: { from: string; to: string };
    /** A PoC fee set or changed (mock poc-invoice): minor units in the deal's currency, null for free. */
    fee?: { from: number | null; to: number | null; currency: string };
    dealId?: string | null;
    /** deal.team_added, lead.team_added and their team_removed: who joined or left, and their name as the timeline read it. */
    member?: string;
    memberName?: string;
    /** deal.product_added, product_changed and product_removed (mock products): the product, and for the first two its quantity and price. */
    product?: string;
    quantityMilli?: number;
    unitPriceMinor?: number;
    /** lead.file_added and lead.file_removed (mock user-asks): the file's name. */
    name?: string;
  };
}

export type TimelineEntry = ActivityEntry | EventEntry;

export type RecordKind = "lead" | "contact" | "company" | "deal";

export const contactName = (c: { firstName: string; lastName: string; email: string | null }) =>
  `${c.firstName} ${c.lastName}`.trim() || c.email || "Unnamed";

export const leadName = (l: { name: string; email: string | null }) => l.name || l.email || "Unnamed";

/** Tells the sidebar to refresh its lead counts after a change made elsewhere. */
export const LEADS_CHANGED = "crm:leads-changed";
export const announceLeadsChanged = () => window.dispatchEvent(new Event(LEADS_CHANGED));

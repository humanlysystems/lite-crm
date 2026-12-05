// Documents and e-sign (design §8): the shapes the Worker returns and small helpers the screens share.

export type DocumentStatus = "draft" | "sent" | "partially_signed" | "completed" | "declined" | "voided" | "expired";
export type RouteRole = "approve" | "sign" | "copy";
export type SubjectType = "lead" | "contact" | "deal";

export interface DocumentOptions {
  remindEveryDays: number;
  needsSeal: boolean;
  onComplete: { stageId?: string | null; createTask?: boolean; offerInvoice?: boolean };
}

/** One row of the route the sender sets on a draft. */
export interface RouteDraftRow {
  role: RouteRole;
  step: number;
  userId: string | null;
  email: string;
  name: string;
}

export interface DocumentItem {
  id: string;
  title: string;
  typeLabel: string;
  status: DocumentStatus;
  subject: { type: SubjectType; id: string; name: string | null };
  body: string;
  route: RouteDraftRow[];
  options: DocumentOptions;
  missing: string[];
  originalSha256: string | null;
  finalSha256: string | null;
  hasPdf: boolean;
  sender: string | null;
  sentAt: string | null;
  completedAt: string | null;
  expiresAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  /** List route only: who it waits for now and which step, while it's out for signing. */
  progress?: { waitingFor: string[]; step: number; steps: number } | null;
}

export interface TrackerRow {
  id: string;
  step: number;
  role: RouteRole;
  name: string;
  email: string;
  userId: string | null;
  status: "waiting" | "approved" | "returned" | "signed" | "declined" | "cancelled";
  note: string;
  actedAt: string | null;
  notifiedAt: string | null;
  viewedAt: string | null;
}

export interface DocumentDetail {
  document: DocumentItem;
  tracker: TrackerRow[];
  canApprove: boolean;
}

/** Who fills a default-route row: the record's client contact, its owner, any approver, or a named person. */
export type Who = "primary_contact" | "record_owner" | "any_approver" | `user:${string}`;

export interface DocTemplate {
  id: string;
  name: string;
  typeLabel: string;
  version: number;
  body: string;
  options: DocumentOptions;
  defaultRoute: { role: RouteRole; step: number; who: Who }[];
  archived: boolean;
  updatedAt: string;
}

export const DOCUMENT_STATUS_LABEL: Record<DocumentStatus, string> = {
  draft: "Draft",
  sent: "Out for signing",
  partially_signed: "Partly signed",
  completed: "Signed",
  declined: "Declined",
  voided: "Voided",
  expired: "Expired",
};

/** Reuses the invoice status dots: waiting looks like sent, signed like paid, the rest like void. */
export const documentStatusClass = (status: DocumentStatus) =>
  `status inv-${status === "completed" ? "paid" : status === "draft" ? "draft" : status === "sent" || status === "partially_signed" ? "sent" : "void"}`;

export const ROLE_LABEL: Record<RouteRole, string> = { approve: "Approves", sign: "Signs", copy: "Gets a copy" };

export const MERGE_FIELDS = [
  "company.legal_name",
  "company.address",
  "client.company",
  "client.contact_name",
  "client.address",
  "deal.name",
  "deal.amount",
  "poc.start",
  "poc.end",
  "today",
  "sender.name",
] as const;

/** In order: 1, 2, 3… by list position. All at once: everyone step 1. Copies sit with the last step. */
export function arrangeSteps<T extends { role: RouteRole; step: number }>(rows: T[], mode: "in_order" | "all_at_once"): T[] {
  let step = 0;
  const acting = rows.map((r) => (r.role === "copy" ? r : { ...r, step: mode === "all_at_once" ? 1 : ++step }));
  const last = Math.max(1, ...acting.filter((r) => r.role !== "copy").map((r) => r.step));
  return acting.map((r) => (r.role === "copy" ? { ...r, step: last } : r));
}

/** Which shortcut the current steps match, if any, so the toggle shows it. */
export function stepMode(rows: { role: RouteRole; step: number }[]): "in_order" | "all_at_once" | "custom" {
  const acting = rows.filter((r) => r.role !== "copy");
  if (acting.every((r) => r.step === 1)) return "all_at_once";
  if (acting.every((r, i) => r.step === i + 1)) return "in_order";
  return "custom";
}

// Documents and e-sign (design §8): the shapes the Worker returns and small helpers the screens share.

export type DocumentStatus = "draft" | "sent" | "partially_signed" | "completed" | "declined" | "voided" | "expired";
/** Where a live document is: an approve step is open, or a sign step. Null when not out for signing. */
export type DocumentPhase = "approval" | "signing" | null;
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
  phase: DocumentPhase;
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
  /** The name they typed when signing, shown in the paper's signature block. */
  typedName: string;
  /** Our people's role ("Manager"), for the card's "Manager, Acme Labs"; null for the client's people. */
  roleLabel: string | null;
  notifiedAt: string | null;
  viewedAt: string | null;
}

/** One line of "What happened next" on a completed document. */
export type AfterCompletionItem =
  | { kind: "emailed"; names: string[]; at: string }
  | { kind: "stage"; from: string | null; to: string; at: string }
  | { kind: "task"; owner: string | null; subject: string; at: string };

export interface DocumentDetail {
  document: DocumentItem;
  tracker: TrackerRow[];
  canApprove: boolean;
  /** The template this copy was made from, for the draft's Template picker. */
  templateId: string | null;
  /** The paper's body, server-rendered and escaped: title, then the text; a draft's fields as <mark class="f">. */
  bodyHtml: string;
  /** A draft's deal has products, so an unfilled {{deal.products}} sits inside a line rather than being empty. */
  dealHasProducts: boolean;
  /** A draft an approver sent back: who and why. */
  returned: { by: string; note: string } | null;
  /** On a declined document sent again: the signer who declined and their reason. */
  declined: { by: string; note: string } | null;
  /** The task "Create a task" would make, for the draft's checkbox label (deals only). */
  completionTask: { owner: string; subject: string } | null;
  /** The seal completion applied, as a data URL, for the paper's supplier signature. */
  sealImage: string | null;
  afterCompletion: AfterCompletionItem[];
  /** Signers' job titles by lowercase email ("Head of Risk"), printed after their name under the signature. */
  signerTitles: Record<string, string>;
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

/**
 * The mock's document statuses: Draft, Waiting for approval, Signing, Completed; plus the app's Declined,
 * Voided and Expired. A live document's label depends on its phase; without one it reads "Signing".
 */
export const DOCUMENT_STATUS_LABEL: Record<DocumentStatus, string> = {
  draft: "Draft",
  sent: "Signing",
  partially_signed: "Signing",
  completed: "Completed",
  declined: "Declined",
  voided: "Voided",
  expired: "Expired",
};

export const documentStatusLabel = (status: DocumentStatus, phase: DocumentPhase = null) => (phase === "approval" ? "Waiting for approval" : DOCUMENT_STATUS_LABEL[status]);

/** The mock's status dots (.status.draft grey, .wait amber, .done green, .declined red); voided and expired grey. */
const STATUS_DOT: Record<DocumentStatus, string> = {
  draft: "draft",
  sent: "wait",
  partially_signed: "wait",
  completed: "done",
  declined: "declined",
  voided: "void",
  expired: "void",
};

export const documentStatusClass = (status: DocumentStatus) => `status ${STATUS_DOT[status]}`;

export const ROLE_LABEL: Record<RouteRole, string> = { approve: "Approves", sign: "Signs", copy: "Gets a copy" };

/** The mock's role words on the Send document page: the route card's role picker and pills. */
export const ROUTE_ROLE_WORD: Record<RouteRole, string> = { approve: "Approve", sign: "Sign", copy: "Copy" };

export const MERGE_FIELDS = [
  "company.legal_name",
  "company.address",
  "client.company",
  "client.contact_name",
  "client.address",
  "deal.name",
  "deal.amount",
  "deal.products",
  "poc.start",
  "poc.end",
  "today",
  "valid_until",
  "sender.name",
] as const;

/** In order: 1, 2, 3… by list position. All at once: everyone step 1. Copies sit with the last step. */
export function arrangeSteps<T extends { role: RouteRole; step: number }>(rows: T[], mode: "in_order" | "all_at_once"): T[] {
  let step = 0;
  const acting = rows.map((r) => (r.role === "copy" ? r : { ...r, step: mode === "all_at_once" ? 1 : ++step }));
  const last = Math.max(1, ...acting.filter((r) => r.role !== "copy").map((r) => r.step));
  return acting.map((r) => (r.role === "copy" ? { ...r, step: last } : r));
}

/** The record a document is about, as a path and as the word the mock uses ("Deal" on the back button). */
export const subjectPath = (d: DocumentItem) => `/${d.subject.type === "deal" ? "deals" : d.subject.type === "contact" ? "contacts" : "leads"}/${d.subject.id}`;
export const SUBJECT_WORD: Record<SubjectType, string> = { deal: "deal", contact: "contact", lead: "lead" };

/** A route row's display name: "Any approver" for an approve row with nobody named. */
export const routeRowName = (r: { role: RouteRole; userId: string | null; name: string; email: string }) =>
  r.role === "approve" && !r.userId ? "Any approver" : r.name || r.email || "Someone outside";

export { joinNames } from "./format";

export type OrderMode = "in_order" | "all_at_once" | "custom";

/** After a step is typed in by hand (Custom), Copy rows move to the last step: they get the PDF at the end. */
export function copiesAtLastStep<T extends { role: RouteRole; step: number }>(rows: T[]): T[] {
  const last = Math.max(1, ...rows.filter((r) => r.role !== "copy").map((r) => r.step));
  return rows.map((r) => (r.role === "copy" ? { ...r, step: last } : r));
}

/** Which shortcut the current steps match, if any, so the toggle shows it. */
export function stepMode(rows: { role: RouteRole; step: number }[]): "in_order" | "all_at_once" | "custom" {
  const acting = rows.filter((r) => r.role !== "copy");
  // One after another is checked first: an empty or one-person route matches both shortcuts, and the mock
  // starts a new draft in "One after another". Checking "All at once" first gave every added card step 1.
  if (acting.every((r, i) => r.step === i + 1)) return "in_order";
  if (acting.every((r) => r.step === 1)) return "all_at_once";
  return "custom";
}

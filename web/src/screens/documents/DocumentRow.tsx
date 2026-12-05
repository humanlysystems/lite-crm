import type { DocumentItem, DocumentStatus } from "../../lib/documents";
import { Link } from "../../lib/router";

/** The deal page's document words and dots (mock): Completed, Signing, Draft; the rare endings say what happened. */
const DOCUMENT_STATE: Record<DocumentStatus, { label: string; dot: string }> = {
  draft: { label: "Draft", dot: "draft" },
  sent: { label: "Signing", dot: "wait" },
  partially_signed: { label: "Signing", dot: "wait" },
  completed: { label: "Completed", dot: "done" },
  declined: { label: "Declined", dot: "declined" },
  voided: { label: "Voided", dot: "draft" },
  expired: { label: "Expired", dot: "draft" },
};

/** "19 Nov", or "19 Nov 2025" outside this year, in the viewer's time zone. */
function shortDay(iso: string): string {
  const date = new Date(iso);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) });
}

/** "Hank Scorpio", "Hank Scorpio and Dana Director", "A, B and C". */
function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** The muted line under a document: "Signed by all, 19 Nov" / "Waiting for Hank Scorpio, step 2 of 3". */
function documentSubLine(doc: DocumentItem): string {
  switch (doc.status) {
    case "completed":
      return doc.completedAt ? `Signed by all, ${shortDay(doc.completedAt)}` : "Signed by all";
    case "sent":
    case "partially_signed": {
      const progress = doc.progress;
      if (!progress) return "Out for signing";
      // An "any approver" step has no name until someone acts.
      const who = progress.waitingFor.length ? joinNames(progress.waitingFor) : "approval";
      return `Waiting for ${who}, step ${progress.step} of ${progress.steps}`;
    }
    case "draft":
      return "Not sent yet";
    case "declined":
      return `Declined, ${shortDay(doc.updatedAt)}`;
    case "voided":
      return `Voided, ${shortDay(doc.updatedAt)}`;
    case "expired":
      return `Expired, ${shortDay(doc.updatedAt)}`;
  }
}

/**
 * One document as the mock's paperwork row (M:839-843): the title, a muted line, and its state. Shared by the
 * deal's "Documents and invoices" box and the Documents box on leads and contacts.
 */
export function DocumentRow({ doc }: { doc: DocumentItem }) {
  const state = DOCUMENT_STATE[doc.status];
  return (
    <div className="item2">
      <div>
        <b>
          <Link to={`/documents/${doc.id}`}>{doc.title}</Link>
        </b>
        <span className="muted">{documentSubLine(doc)}</span>
      </div>
      <span className={`status ${state.dot}`}>{state.label}</span>
    </div>
  );
}

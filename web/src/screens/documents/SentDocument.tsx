import { useState } from "react";
import { Icon } from "../../components/Icon";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import {
  type AfterCompletionItem,
  type DocumentDetail,
  ROUTE_ROLE_WORD,
  SUBJECT_WORD,
  type TrackerRow,
  documentStatusClass,
  documentStatusLabel,
  joinNames,
  routeRowName,
  subjectPath,
} from "../../lib/documents";
import { errorMessage } from "../../lib/errors";
import { longWhen, shortWhen } from "../../lib/format";
import { Link } from "../../lib/router";
import { type Me, canWriteInvoices } from "../../lib/types";
import { DocumentPaper } from "./DocumentPaper";

// A sent document on the Send document page (mock renderDoc/renderDocSide at stages 1-4): the frozen paper,
// and in the side panel the title, where it stands, the route with ticks, and once complete "What happened
// next". The toolbar's one action is Send reminder while it's out, Download signed PDF once complete.
// App-only pieces stay, in the mock's patterns: the approver's Approve/Return box (as on the invoice), Void,
// the sent PDF and the signed PDF's fingerprint.

const short = (hash: string) => `${hash.slice(0, 8)}…${hash.slice(-4)}`;

/** The step everyone still waiting is on, or null once nobody is. */
function openStep(rows: TrackerRow[]): number | null {
  const waiting = rows.filter((r) => r.role !== "copy" && r.status === "waiting");
  return waiting.length ? Math.min(...waiting.map((r) => r.step)) : null;
}

/** The company seal goes on with our first signer's signature when the document needs it (as the draft says). */
function sealSignerId(detail: DocumentDetail): string | null {
  if (!detail.document.options.needsSeal) return null;
  return detail.tracker.find((r) => r.role === "sign" && r.userId !== null)?.userId ?? null;
}
const sealIsMine = (detail: DocumentDetail, meId: string) => sealSignerId(detail) === meId;

/** The mock's progress line under the title ("Aisha Khan is checking it.", "Everyone has signed."). */
function progressLine(detail: DocumentDetail, meId: string): string {
  const doc = detail.document;
  const rows = detail.tracker;
  if (doc.status === "draft") return "Draft. Not sent yet.";
  if (doc.status === "completed") return doc.finalSha256 ? "Everyone has signed." : "Everyone has signed. The signed PDF is being made and will be emailed to everyone.";
  if (doc.status === "declined") {
    const decliner = rows.find((r) => r.status === "declined");
    return decliner ? `${routeRowName(decliner)} declined${decliner.note ? `: “${decliner.note}”` : "."}` : "Declined.";
  }
  if (doc.status === "voided") return "Voided. Signing links no longer work.";
  if (doc.status === "expired") return "Expired 30 days after it was sent. Signing links no longer work.";
  if (!doc.originalSha256) return "Preparing the PDF. Emails go out as soon as it's ready.";
  const step = openStep(rows);
  const open = rows.filter((r) => r.role !== "copy" && r.status === "waiting" && r.step === step);
  if (open.some((r) => r.role === "approve")) return `${joinNames(open.filter((r) => r.role === "approve").map(routeRowName))} ${open.length > 1 ? "are" : "is"} checking it.`;
  // The mock's words (M:1588). The countersigner signs through the link we email them, like everyone else.
  if (open.some((r) => r.userId === meId)) return sealIsMine(detail, meId) ? "Your turn: countersign and apply the seal." : "Your turn: countersign.";
  const opened = open.filter((r) => r.viewedAt).sort((a, b) => (b.viewedAt ?? "").localeCompare(a.viewedAt ?? ""))[0];
  if (opened?.viewedAt) return `${routeRowName(opened)} opened it at ${shortWhen(opened.viewedAt)}.`;
  return `Waiting for ${joinNames(open.map(routeRowName))} to sign.`;
}

/** When they were emailed, opened it or acted. The mock's cards don't show it, so it sits in the card's tooltip. */
function rowState(r: TrackerRow): string {
  if (r.status === "signed" && r.actedAt) return `signed ${shortWhen(r.actedAt)}`;
  if (r.status === "approved" && r.actedAt) return `approved ${shortWhen(r.actedAt)}`;
  if (r.status === "declined") return "declined";
  if (r.status === "returned") return "returned";
  if (r.status === "cancelled") return "cancelled";
  if (r.viewedAt) return `opened ${shortWhen(r.viewedAt)}`;
  if (r.notifiedAt) return `emailed ${shortWhen(r.notifiedAt)}`;
  return "";
}

/** The card's second line as the mock writes it (M:1536-1539): "You", "Manager, Acme Labs", or the client's email. */
function rowAbout(r: TrackerRow, meId: string, companyName: string, appliesSeal: boolean): string {
  if (r.userId === meId) return appliesSeal ? "You, applies company seal" : "You";
  if (r.role === "approve" && !r.userId) return "Anyone who can approve documents";
  if (r.userId) return [r.roleLabel, companyName].filter(Boolean).join(", ") || r.email;
  return r.email;
}

function TrackerCards({ rows, completed, meId, companyName, sealSigner }: { rows: TrackerRow[]; completed: boolean; meId: string; companyName: string; sealSigner: string | null }) {
  const step = openStep(rows);
  return (
    <ol className="route" aria-label="Route">
      {rows.map((r) => {
        const done = r.status === "approved" || r.status === "signed" || (r.role === "copy" && completed);
        const now = !done && r.role !== "copy" && r.status === "waiting" && r.step === step;
        const about = rowAbout(r, meId, companyName, r.role === "sign" && r.userId !== null && r.userId === sealSigner);
        const state = rowState(r);
        return (
          <li key={r.id} className={done ? "ok" : now ? "now" : ""} title={state ? `${state.charAt(0).toUpperCase()}${state.slice(1)}` : undefined}>
            <span className="step" title={r.role === "copy" ? "Gets the signed copy at the end" : undefined}>
              {done ? "✓" : r.role === "copy" ? "–" : r.step}
            </span>
            <span className="who2">
              <b>{routeRowName(r)}</b>
              <span>{about}</span>
            </span>
            <span className="pill">{ROUTE_ROLE_WORD[r.role]}</span>
          </li>
        );
      })}
    </ol>
  );
}

function afterCompletionLine(item: AfterCompletionItem): { icon: "mail" | "flag" | "check"; text: string } {
  if (item.kind === "emailed") return { icon: "mail", text: `Signed PDF and certificate emailed to ${joinNames(item.names)}` };
  if (item.kind === "stage") return { icon: "flag", text: item.from ? `Deal moved from ${item.from} to ${item.to}` : `Deal moved to ${item.to}` };
  return { icon: "check", text: `Task created${item.owner ? ` for ${item.owner}` : ""}: ${item.subject}` };
}

function WhatHappenedNext({ items }: { items: AfterCompletionItem[] }) {
  if (items.length === 0) return null;
  return (
    <>
      <p className="section-title">What happened next</p>
      <ol className="timeline" style={{ marginBottom: 18 }}>
        {items.map((item) => {
          const line = afterCompletionLine(item);
          return (
            <li key={`${item.kind}-${item.at}`}>
              <span className="dot">
                <Icon name={line.icon} />
              </span>
              <div>
                {line.text}
                <time>{longWhen(item.at)}</time>
              </div>
            </li>
          );
        })}
      </ol>
    </>
  );
}

type Dialog = null | "void" | "approve" | "return";

export function SentDocument({ me, detail, onChange }: { me: Me; detail: DocumentDetail; onChange: (next: DocumentDetail) => void }) {
  const doc = detail.document;
  const subjectWord = SUBJECT_WORD[doc.subject.type];
  const canSend = canWriteInvoices(me.user); // Admin, Manager, Sales and Accounts send documents.
  const live = doc.status === "sent" || doc.status === "partially_signed";
  const completed = doc.status === "completed";
  const [dialog, setDialog] = useState<Dialog>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function post(path: string, body: unknown = {}, done = "") {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      onChange(await api<DocumentDetail>("POST", `/api/documents/${doc.id}${path}`, body));
      setDialog(null);
      setNote("");
      if (done) setNotice(done);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const columns = detail.tracker
    .filter((r) => r.role === "sign")
    .map((r) => ({
      key: r.id,
      name: routeRowName(r),
      jobTitle: detail.signerTitles[r.email.toLowerCase()] ?? "",
      ours: r.userId !== null,
      typedName: r.typedName || null,
      signedAt: r.status === "signed" ? r.actedAt : null,
    }));
  const footer =
    completed && doc.originalSha256 ? (
      <div className="foot" style={{ borderTop: "1px solid var(--line)", paddingTop: 14 }}>
        Certificate of completion is attached as the last page. Document fingerprint (SHA-256){" "}
        <span className="hash" title={doc.originalSha256}>
          {short(doc.originalSha256)}
        </span>
      </div>
    ) : null;
  const sender = doc.sender ?? "the sender";

  return (
    <>
      <div className="toolbar">
        <Link to={subjectPath(doc)} className="btn quiet">
          {subjectWord.charAt(0).toUpperCase() + subjectWord.slice(1)}
        </Link>
        <h2 className="hide-m">Send document</h2>
        <span className={documentStatusClass(doc.status)}>{documentStatusLabel(doc.status, doc.phase)}</span>
        <div className="spacer" />
        {live && canSend && (
          <button className="btn primary" type="button" disabled={busy} onClick={() => void post("/remind", {}, "Reminder sent to everyone whose turn it is.")}>
            Send reminder
          </button>
        )}
        {completed &&
          (doc.finalSha256 ? (
            <a className="btn primary" href={`/api/documents/${doc.id}/pdf`} download>
              Download signed PDF
            </a>
          ) : (
            <button className="btn primary" type="button" disabled>
              Download signed PDF
            </button>
          ))}
      </div>
      <div className="content">
        <div className="docview">
          <div className="desk">
            <DocumentPaper bodyHtml={detail.bodyHtml} final columns={columns} sealImage={detail.sealImage} footer={footer} />
          </div>
          <aside className="side" aria-label="Progress">
            <h3>{doc.title}</h3>
            <p className="sub">{progressLine(detail, me.user.id)}</p>
            {notice && (
              <p className="notice" role="status" style={{ background: "color-mix(in srgb,var(--accent) 10%,transparent)" }}>
                {notice}
              </p>
            )}
            {error && !dialog && (
              <p className="err" role="alert">
                {error}
              </p>
            )}
            <p className="section-title">Who gets it, in what order</p>
            <TrackerCards rows={detail.tracker} completed={completed} meId={me.user.id} companyName={me.company.name ?? ""} sealSigner={sealSignerId(detail)} />
            {detail.canApprove && (
              <div className="box" style={{ borderStyle: "dashed" }}>
                <p className="section-title" style={{ marginBottom: 6 }}>
                  Your approval
                </p>
                <p className="muted" style={{ fontSize: ".8125rem", margin: "0 0 12px" }}>
                  Check the document. Approving sends it on to the next step.
                </p>
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="btn primary" type="button" onClick={() => setDialog("approve")}>
                    Approve
                  </button>
                  <button className="btn" type="button" onClick={() => setDialog("return")}>
                    Return
                  </button>
                </div>
              </div>
            )}
            <WhatHappenedNext items={detail.afterCompletion} />
            {completed && doc.finalSha256 && (
              <p className="hash" style={{ margin: "0 0 14px" }}>
                Signed PDF fingerprint (SHA-256)
                <br />
                <span data-hash="final">{doc.finalSha256}</span>
              </p>
            )}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {!completed && doc.hasPdf && (
                <a className="btn" href={`/api/documents/${doc.id}/pdf`} download>
                  Download sent PDF
                </a>
              )}
              {live && canSend && (
                <button className="btn quiet" type="button" style={{ color: "var(--bad)" }} onClick={() => setDialog("void")}>
                  Void
                </button>
              )}
            </div>
          </aside>
        </div>
      </div>

      <Sheet open={dialog === "void"} title="Void this document?" sub="Every signing link stops working. Signatures so far are kept in the record." onClose={() => setDialog(null)}>
        {error && <p className="err" role="alert">{error}</p>}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={() => setDialog(null)}>
            Cancel
          </button>
          <button className="btn danger" type="button" disabled={busy} onClick={() => void post("/void")}>
            Void
          </button>
        </div>
      </Sheet>
      {/* App-only: approving keeps its optional comment, in a sheet like the mock's other confirmations. */}
      <Sheet open={dialog === "approve"} title="Approve this document?" sub="The next step opens when everyone in this one has finished." onClose={() => setDialog(null)}>
        <label className="dlg-field">
          <span>
            Comment <span className="faint">Optional</span>
          </span>
          <input value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
        </label>
        {error && <p className="err" role="alert">{error}</p>}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={() => setDialog(null)}>
            Cancel
          </button>
          <button className="btn primary" type="button" disabled={busy} onClick={() => void post("/approve", { note })}>
            Approve
          </button>
        </div>
      </Sheet>
      <Sheet open={dialog === "return"} title={`Return to ${sender}`} sub={`It goes back to draft. ${sender} can edit and send it again.`} onClose={() => setDialog(null)}>
        <label className="dlg-field">
          What needs changing?
          <textarea rows={3} value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
        </label>
        {error && <p className="err" role="alert">{error}</p>}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={() => setDialog(null)}>
            Cancel
          </button>
          <button className="btn primary" type="button" disabled={busy || !note.trim()} onClick={() => void post("/return", { note })}>
            Return
          </button>
        </div>
      </Sheet>
    </>
  );
}

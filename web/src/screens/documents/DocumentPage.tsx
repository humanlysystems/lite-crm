import { useEffect, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { usePeople } from "../../lib/directory";
import {
  DOCUMENT_STATUS_LABEL,
  type DocumentDetail,
  type DocumentItem,
  ROLE_LABEL,
  type RouteDraftRow,
  type TrackerRow,
  arrangeSteps,
  documentStatusClass,
  stepMode,
} from "../../lib/documents";
import { errorMessage } from "../../lib/errors";
import { shortWhen } from "../../lib/format";
import { Link, navigate } from "../../lib/router";
import { canWriteInvoices, type Me } from "../../lib/types";
import { useLoad } from "../../lib/use-load";

type Dialog = null | "send" | "void" | "delete" | "approve" | "return";

const subjectPath = (d: DocumentItem) => `/${d.subject.type === "deal" ? "deals" : d.subject.type === "contact" ? "contacts" : "leads"}/${d.subject.id}`;

/**
 * One document (design §8). A draft is this copy's text and its route, with a preview; once sent it is frozen
 * and shows the route tracker and what can still be done (remind, void, download, approve).
 */
export function DocumentPage({ me, id }: { me: Me; id: string }) {
  const loaded = useLoad(() => api<DocumentDetail>("GET", `/api/documents/${id}`), [id]);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const canSend = canWriteInvoices(me.user.role); // Admin, Manager, Sales and Accounts send documents.
  const doc = loaded.data?.document ?? null;

  useEffect(() => {
    if (doc) document.title = doc.title;
  }, [doc]);

  async function act(run: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await run();
      setDialog(null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  const post = (path: string, body: unknown = {}) => act(async () => loaded.setData(await api<DocumentDetail>("POST", `/api/documents/${id}${path}`, body)));

  if (!doc || !loaded.data) {
    return (
      <>
        <div className="toolbar" />
        <div className="content">{loaded.error && <p className="err" role="alert" style={{ padding: 20 }}>{loaded.error}</p>}</div>
      </>
    );
  }
  const live = doc.status === "sent" || doc.status === "partially_signed";
  const isDraft = doc.status === "draft";

  return (
    <>
      <div className="toolbar">
        <Link to={subjectPath(doc)} className="btn quiet">
          {doc.subject.name || "Back"}
        </Link>
      </div>
      <div className="content">
        <div className="invoice-page">
          <div className="invoice-head">
            <h1>{doc.title}</h1>
            <span className={documentStatusClass(doc.status)}>{DOCUMENT_STATUS_LABEL[doc.status]}</span>
            <div className="invoice-actions">
              {isDraft && canSend && (
                <>
                  <button className="btn quiet" type="button" onClick={() => setDialog("delete")}>
                    Delete draft
                  </button>
                  <button className="btn primary" type="button" onClick={() => setDialog("send")}>
                    Send
                  </button>
                </>
              )}
              {loaded.data.canApprove && (
                <>
                  <button className="btn" type="button" onClick={() => setDialog("return")}>
                    Return
                  </button>
                  <button className="btn primary" type="button" onClick={() => setDialog("approve")}>
                    Approve
                  </button>
                </>
              )}
              {live && canSend && (
                <>
                  <button className="btn" type="button" disabled={busy} onClick={() => void post("/remind").then(() => setNotice("Reminder sent to everyone whose turn it is."))}>
                    Remind
                  </button>
                  <button className="btn" type="button" onClick={() => setDialog("void")}>
                    Void
                  </button>
                </>
              )}
              {doc.hasPdf && (
                <a className="btn" href={`/api/documents/${doc.id}/pdf`} download>
                  {doc.finalSha256 ? "Download signed PDF" : "Download PDF"}
                </a>
              )}
            </div>
          </div>
          {notice && <p className="muted" role="status">{notice}</p>}
          {error && !dialog && (
            <p className="err" role="alert">
              {error}
            </p>
          )}
          {doc.status === "completed" && !doc.finalSha256 && <p className="muted">Everyone has signed. The signed PDF is being made and will be emailed to everyone.</p>}
          {live && !doc.originalSha256 && <p className="muted">Preparing the PDF. Emails go out as soon as it's ready.</p>}

          {isDraft && canSend ? (
            <DraftEditor key={doc.version} doc={doc} onSaved={(next) => loaded.setData(next)} />
          ) : (
            <>
              {loaded.data.tracker.length > 0 && <Tracker rows={loaded.data.tracker} />}
              <HashLine label="Sent copy" hash={doc.originalSha256} />
              <HashLine label="Signed PDF" hash={doc.finalSha256} />
              <iframe className="invoice-frame" title="Document" sandbox="" src={`/api/documents/${doc.id}/preview?v=${doc.version}`} />
            </>
          )}
        </div>
      </div>

      <Sheet open={dialog === "send"} title="Send for signing?" sub="The text is frozen and saved as a PDF. Each person is emailed when their step opens." onClose={() => setDialog(null)}>
        {error && <p className="err">{error}</p>}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={() => setDialog(null)}>
            Cancel
          </button>
          <button className="btn primary" type="button" disabled={busy} onClick={() => void post("/send", { version: doc.version })}>
            Send
          </button>
        </div>
      </Sheet>
      <Sheet open={dialog === "void"} title="Void this document?" sub="Every signing link stops working. Signatures so far are kept in the record." onClose={() => setDialog(null)}>
        {error && <p className="err">{error}</p>}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={() => setDialog(null)}>
            Cancel
          </button>
          <button className="btn danger" type="button" disabled={busy} onClick={() => void post("/void")}>
            Void
          </button>
        </div>
      </Sheet>
      <Sheet open={dialog === "delete"} title="Delete this draft?" onClose={() => setDialog(null)}>
        {error && <p className="err">{error}</p>}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={() => setDialog(null)}>
            Cancel
          </button>
          <button
            className="btn danger"
            type="button"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                await api("DELETE", `/api/documents/${doc.id}`);
                navigate(subjectPath(doc));
              })
            }
          >
            Delete
          </button>
        </div>
      </Sheet>
      <Sheet open={dialog === "approve"} title="Approve this document?" sub="The next step opens when everyone in this one has finished." onClose={() => setDialog(null)}>
        <label className="dlg-field">
          Comment (optional)
          <input value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
        </label>
        {error && <p className="err">{error}</p>}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={() => setDialog(null)}>
            Cancel
          </button>
          <button className="btn primary" type="button" disabled={busy} onClick={() => void post("/approve", { note })}>
            Approve
          </button>
        </div>
      </Sheet>
      <Sheet open={dialog === "return"} title="Return this document?" sub="It goes back to a draft, and the sender gets your comment." onClose={() => setDialog(null)}>
        <label className="dlg-field">
          What needs changing
          <input value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
        </label>
        {error && <p className="err">{error}</p>}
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

function HashLine({ label, hash }: { label: string; hash: string | null }) {
  if (!hash) return null;
  return (
    <p className="muted hash-line">
      {label} SHA-256 <code>{hash}</code>
    </p>
  );
}

const STATUS_WORD: Record<TrackerRow["status"], string> = { waiting: "Waiting", approved: "Approved", returned: "Returned", signed: "Signed", declined: "Declined", cancelled: "Cancelled" };

/** Each step, who is in it, and where they are: emailed, opened, signed (design §8). */
function Tracker({ rows }: { rows: TrackerRow[] }) {
  return (
    <ol className="approval-track" aria-label="Route">
      {rows.map((r) => {
        const state = r.role === "copy" ? (r.status === "cancelled" ? "Cancelled" : "Gets the signed PDF") : STATUS_WORD[r.status];
        const when = r.actedAt ? shortWhen(r.actedAt) : r.viewedAt ? `opened ${shortWhen(r.viewedAt)}` : r.notifiedAt ? `emailed ${shortWhen(r.notifiedAt)}` : r.role === "copy" ? "" : "not yet emailed";
        return (
          <li key={r.id} className={r.status}>
            <span className="faint">Step {r.step}</span>
            <b>{r.name || r.email || "Any approver"}</b>
            <span className="faint">{ROLE_LABEL[r.role]}</span>
            <span>{state}</span>
            {when && <span className="muted">{when}</span>}
            {r.note && <span className="muted">“{r.note}”</span>}
          </li>
        );
      })}
    </ol>
  );
}

/** This copy's title, text and route. Merge fields still in {{ }} are listed: Send waits for them. */
function DraftEditor({ doc, onSaved }: { doc: DocumentItem; onSaved: (next: DocumentDetail) => void }) {
  const people = usePeople();
  const [title, setTitle] = useState(doc.title);
  const [body, setBody] = useState(doc.body);
  const [route, setRoute] = useState<RouteDraftRow[]>(doc.route);
  const [previewing, setPreviewing] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const dirty = title !== doc.title || body !== doc.body || JSON.stringify(route) !== JSON.stringify(doc.route);
  const mode = stepMode(route);

  async function save() {
    setSaving(true);
    setError("");
    try {
      onSaved(await api<DocumentDetail>("PUT", `/api/documents/${doc.id}`, { version: doc.version, title, body, route }));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  const update = (i: number, patch: Partial<RouteDraftRow>) => setRoute(route.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const pickPerson = (i: number, userId: string) => {
    const p = people.find((x) => x.id === userId);
    update(i, p ? { userId: p.id, email: p.email, name: p.name || p.email } : { userId: null });
  };
  const add = (role: RouteDraftRow["role"]) => setRoute(arrangeSteps([...route, { role, step: route.length + 1, userId: null, email: "", name: "" }], mode === "all_at_once" ? "all_at_once" : "in_order"));
  const approvers = people.filter((p) => p.canApproveDocuments);

  return (
    <form
      aria-label="Edit document"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {doc.missing.length > 0 && (
        <p className="err" role="alert">
          Fill in before sending: {doc.missing.map((m) => `{{${m}}}`).join(", ")}
        </p>
      )}
      <label className="dlg-field">
        Title
        <input value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <div className="row-between">
        <p className="section-title">This copy</p>
        <button className="btn quiet" type="button" aria-pressed={previewing} disabled={dirty && !previewing} title={dirty ? "Save first to preview" : undefined} onClick={() => setPreviewing(!previewing)}>
          {previewing ? "Edit text" : "Preview"}
        </button>
      </div>
      {previewing ? (
        <iframe className="invoice-frame doc-frame" title="Preview" sandbox="" src={`/api/documents/${doc.id}/preview?v=${doc.version}`} />
      ) : (
        <label className="dlg-field">
          <span className="sr-only">Text</span>
          <textarea className="doc-body" value={body} rows={18} onChange={(e) => setBody(e.target.value)} aria-label="Text" />
          <span className="muted" style={{ fontSize: ".75rem" }}>
            Changes here are for this copy only. ## for headings, - for lists, **bold**.
          </span>
        </label>
      )}

      <div className="row-between">
        <p className="section-title">Who approves, signs and gets a copy</p>
        <div className="seg" role="group" aria-label="Order">
          <button type="button" aria-pressed={mode === "in_order"} onClick={() => setRoute(arrangeSteps(route, "in_order"))}>
            In order
          </button>
          <button type="button" aria-pressed={mode === "all_at_once"} onClick={() => setRoute(arrangeSteps(route, "all_at_once"))}>
            All at once
          </button>
        </div>
      </div>
      <div className="route-rows" aria-label="Route">
        {route.map((r, i) => (
          <div className="route-row" key={i}>
            <label className="route-step">
              <span className="sr-only">Step for row {i + 1}</span>
              <input type="number" min={1} max={20} value={r.step} onChange={(e) => update(i, { step: Math.max(1, Math.min(20, Number(e.target.value) || 1)) })} aria-label={`Row ${i + 1} step`} />
            </label>
            <select value={r.role} aria-label={`Row ${i + 1} role`} onChange={(e) => update(i, { role: e.target.value as RouteDraftRow["role"] })}>
              <option value="approve">Approves</option>
              <option value="sign">Signs</option>
              <option value="copy">Gets a copy</option>
            </select>
            {r.role === "approve" ? (
              <select value={r.userId ?? ""} aria-label={`Row ${i + 1} approver`} onChange={(e) => pickPerson(i, e.target.value)}>
                <option value="">Any approver</option>
                {approvers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name || p.email}
                  </option>
                ))}
              </select>
            ) : (
              <>
                <select value={r.userId ?? ""} aria-label={`Row ${i + 1} person`} onChange={(e) => (e.target.value ? pickPerson(i, e.target.value) : update(i, { userId: null }))}>
                  <option value="">Someone outside</option>
                  {people.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name || p.email}
                    </option>
                  ))}
                </select>
                {!r.userId && (
                  <>
                    <input placeholder="Name" value={r.name} maxLength={120} aria-label={`Row ${i + 1} name`} onChange={(e) => update(i, { name: e.target.value })} />
                    <input placeholder="Email" type="email" value={r.email} maxLength={254} aria-label={`Row ${i + 1} email`} onChange={(e) => update(i, { email: e.target.value })} />
                  </>
                )}
              </>
            )}
            <button className="btn quiet" type="button" aria-label={`Remove row ${i + 1}`} onClick={() => setRoute(route.filter((_, j) => j !== i))}>
              Remove
            </button>
          </div>
        ))}
        <div className="row-actions">
          <button className="btn quiet" type="button" onClick={() => add("approve")}>
            Add approver
          </button>
          <button className="btn quiet" type="button" onClick={() => add("sign")}>
            Add signer
          </button>
          <button className="btn quiet" type="button" onClick={() => add("copy")}>
            Add copy
          </button>
        </div>
      </div>
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
      <button className="btn primary" type="submit" disabled={saving || !dirty}>
        Save draft
      </button>
    </form>
  );
}

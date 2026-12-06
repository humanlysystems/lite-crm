import { type CSSProperties, type FormEvent, useEffect, useState } from "react";
import { Icon } from "../../components/Icon";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import type { DocTemplate, DocumentDetail, DocumentItem, SubjectType } from "../../lib/documents";
import { errorMessage } from "../../lib/errors";
import { navigate } from "../../lib/router";
import { useLoad } from "../../lib/use-load";
import { DocumentRow } from "./DocumentRow";

const smallButton: CSSProperties = { height: 24, padding: "0 8px", fontSize: ".78rem" };

/**
 * A lead's or contact's documents with Send document (design §8). The deal page has its own combined
 * "Documents and invoices" box (deals/PaperworkBox); both share the template picker below.
 */
export function DocumentsBox({ subjectType, subjectId, canSend }: { subjectType: SubjectType; subjectId: string; canSend: boolean }) {
  const loaded = useLoad(
    () => api<{ documents: DocumentItem[] }>("GET", `/api/documents?subjectType=${subjectType}&subjectId=${encodeURIComponent(subjectId)}`),
    [subjectType, subjectId],
  );
  const [picking, setPicking] = useState(false);

  const docs = loaded.data?.documents ?? [];
  return (
    <>
      <p className="section-title">
        Documents
        <span style={{ flex: 1 }} />
        {canSend && (
          <button className="btn quiet" type="button" style={smallButton} onClick={() => setPicking(true)}>
            Send document
          </button>
        )}
      </p>
      <div className="box paperwork" aria-label="Documents">
        {loaded.data && docs.length === 0 && <div className="item2 faint">No documents yet.</div>}
        {docs.map((d) => (
          <DocumentRow key={d.id} doc={d} />
        ))}
        {loaded.error && <div className="item2 err">{loaded.error}</div>}
      </div>
      <SendDocumentSheet open={picking} subjectType={subjectType} subjectId={subjectId} onClose={() => setPicking(false)} />
    </>
  );
}

/** Send document: pick a template, and the draft opens filled in from the record, ready to check. */
export function SendDocumentSheet({ open, subjectType, subjectId, onClose }: { open: boolean; subjectType: SubjectType; subjectId: string; onClose: () => void }) {
  const [templates, setTemplates] = useState<DocTemplate[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [chosenId, setChosenId] = useState("");

  useEffect(() => {
    if (!open) return;
    setError("");
    setChosenId("");
    api<{ templates: DocTemplate[] }>("GET", "/api/doc-templates").then(
      (r) => setTemplates(r.templates),
      (e: unknown) => setError(errorMessage(e)),
    );
  }, [open]);

  async function create(event: FormEvent) {
    event.preventDefault();
    const templateId = chosenId;
    if (!templateId) return setError("Choose a template.");
    setBusy(true);
    setError("");
    try {
      const { document } = await api<DocumentDetail>("POST", "/api/documents", { templateId, subjectType, subjectId });
      navigate(`/documents/${document.id}`);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }

  return (
    <Sheet open={open} title="Send a document" sub="Pick a template. The draft opens filled in from this record, ready to check." onClose={onClose}>
      {/* The mock's sheet (M:1350-1353) around its Settings list rows (M:338-343): pick a row, then Cancel or
          the primary action at the right. */}
      <form onSubmit={create}>
        {templates && templates.length === 0 && <p className="muted">No templates yet. Add one under Settings, Document templates.</p>}
        <div className="list pick-list" role="radiogroup" aria-label="Templates">
          {(templates ?? []).map((t) => (
            <label className={chosenId === t.id ? "item selected" : "item"} key={t.id}>
              <input type="radio" name="template" value={t.id} checked={chosenId === t.id} onChange={() => setChosenId(t.id)} />
              <span className="grow">
                <b>{t.name}</b>
                <span>{t.typeLabel}</span>
              </span>
              {chosenId === t.id && <Icon name="check" />}
            </label>
          ))}
        </div>
        <p className="err" aria-live="polite" style={{ marginTop: 6 }}>
          {error}
        </p>
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit" disabled={busy || !chosenId}>
            Create draft
          </button>
        </div>
      </form>
    </Sheet>
  );
}

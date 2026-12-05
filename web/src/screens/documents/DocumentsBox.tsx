import { type CSSProperties, useEffect, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { DOCUMENT_STATUS_LABEL, type DocTemplate, type DocumentDetail, type DocumentItem, type SubjectType, documentStatusClass } from "../../lib/documents";
import { errorMessage } from "../../lib/errors";
import { Link, navigate } from "../../lib/router";
import { useLoad } from "../../lib/use-load";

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
      <div className="box costs" aria-label="Documents">
        {loaded.data && docs.length === 0 && <div className="cost faint">No documents yet.</div>}
        {docs.map((d) => (
          <div className="cost" key={d.id}>
            <Link to={`/documents/${d.id}`} style={{ flex: 1, minWidth: 0 }}>
              {d.title}
            </Link>
            <span className={documentStatusClass(d.status)}>{DOCUMENT_STATUS_LABEL[d.status]}</span>
          </div>
        ))}
        {loaded.error && <div className="cost err">{loaded.error}</div>}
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

  useEffect(() => {
    if (!open) return;
    setError("");
    api<{ templates: DocTemplate[] }>("GET", "/api/doc-templates").then(
      (r) => setTemplates(r.templates),
      (e: unknown) => setError(errorMessage(e)),
    );
  }, [open]);

  async function create(templateId: string) {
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
      {templates && templates.length === 0 && <p className="muted">No templates yet. Add one under Settings, Documents.</p>}
      <div className="list" aria-label="Templates">
        {(templates ?? []).map((t) => (
          <button className="item" type="button" key={t.id} disabled={busy} onClick={() => void create(t.id)}>
            <span className="grow">
              <b>{t.name}</b>
              <span>{t.typeLabel}</span>
            </span>
          </button>
        ))}
      </div>
      {error && <p className="err">{error}</p>}
    </Sheet>
  );
}

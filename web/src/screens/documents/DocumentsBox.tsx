import { type CSSProperties, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { DOCUMENT_STATUS_LABEL, type DocTemplate, type DocumentDetail, type DocumentItem, type SubjectType, documentStatusClass } from "../../lib/documents";
import { errorMessage } from "../../lib/errors";
import { Link, navigate } from "../../lib/router";
import { useLoad } from "../../lib/use-load";

const smallButton: CSSProperties = { height: 24, padding: "0 8px", fontSize: ".78rem" };

/**
 * A record's documents with Send document (design §8): pick a template, and the draft opens filled in from
 * the record. `onLoaded` lets the deal page learn whether a signed document offers Create invoice.
 */
export function DocumentsBox({ subjectType, subjectId, canSend, onLoaded }: { subjectType: SubjectType; subjectId: string; canSend: boolean; onLoaded?: (docs: DocumentItem[]) => void }) {
  const loaded = useLoad(async () => {
    const r = await api<{ documents: DocumentItem[] }>("GET", `/api/documents?subjectType=${subjectType}&subjectId=${encodeURIComponent(subjectId)}`);
    onLoaded?.(r.documents);
    return r;
  }, [subjectType, subjectId]);
  const [picking, setPicking] = useState(false);
  const [templates, setTemplates] = useState<DocTemplate[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function openPicker() {
    setPicking(true);
    setError("");
    try {
      setTemplates((await api<{ templates: DocTemplate[] }>("GET", "/api/doc-templates")).templates);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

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

  const docs = loaded.data?.documents ?? [];
  return (
    <>
      <p className="section-title">
        Documents
        <span style={{ flex: 1 }} />
        {canSend && (
          <button className="btn quiet" type="button" style={smallButton} onClick={() => void openPicker()}>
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
        {(loaded.error || (error && !picking)) && <div className="cost err">{loaded.error || error}</div>}
      </div>

      <Sheet open={picking} title="Send a document" sub="Pick a template. The draft opens filled in from this record, ready to check." onClose={() => setPicking(false)}>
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
    </>
  );
}

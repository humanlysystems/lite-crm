import { useEffect } from "react";
import { useSaveState } from "../../components/SaveStatus";
import { api } from "../../lib/api";
import type { DocumentDetail } from "../../lib/documents";
import { canWriteInvoices, type Me } from "../../lib/types";
import { useLoad } from "../../lib/use-load";
import { DraftDocument } from "./DraftDocument";
import { SentDocument } from "./SentDocument";

/**
 * One document, laid out as the mock's Send document page (design §8; mocks/app-logo.html v-doc). A draft is
 * edited in place by whoever may send documents; anything else (sent, finished, or a draft seen by a Viewer)
 * shows the frozen paper and where the route stands.
 */
export function DocumentPage({ me, id }: { me: Me; id: string }) {
  const loaded = useLoad(() => api<DocumentDetail>("GET", `/api/documents/${id}`), [id]);
  const detail = loaded.data;
  const title = detail?.document.title;
  // Kept here, above the draft editor that a template switch remounts, so that switch's Saved survives it.
  const saveState = useSaveState();

  useEffect(() => {
    if (title) document.title = title;
  }, [title]);

  if (!detail) {
    return (
      <>
        <div className="toolbar" />
        <div className="content">
          {loaded.error && (
            <p className="err" role="alert" style={{ padding: 20 }}>
              {loaded.error}
            </p>
          )}
        </div>
      </>
    );
  }
  const canSend = canWriteInvoices(me.user); // Admin, Manager, Sales and Accounts send documents.
  if (detail.document.status === "draft" && canSend) {
    // A template switch starts the draft over, so its editor starts fresh too.
    return <DraftDocument key={`${detail.document.id}:${detail.templateId ?? ""}`} me={me} detail={detail} onChange={loaded.setData} saveState={saveState} />;
  }
  return <SentDocument me={me} detail={detail} onChange={loaded.setData} />;
}

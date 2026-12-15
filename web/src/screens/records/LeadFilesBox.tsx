import { type CSSProperties, type ChangeEvent, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { api, uploadFile } from "../../lib/api";
import type { LeadFile } from "../../lib/crm";
import { errorMessage } from "../../lib/errors";
import { shortWhen } from "../../lib/format";
import { ConfirmSheet } from "../settings/pane-bits";

const smallButton: CSSProperties = { height: 24, padding: "0 8px", fontSize: ".78rem" };

/** "212 KB", "1.4 MB": the size line under a file's name. */
function fileSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * A lead's files (mock user-asks, frames 1 and 2): meeting minutes, proposals, spreadsheets. The name opens the file
 * in a new tab when a browser can show it (PDF, image, text) and downloads it otherwise; the download button always
 * saves it. Upload takes several files and sends them one by one, so one bad file doesn't stop the rest.
 */
export function LeadFilesBox({ leadId, leadLabel, files, canWrite, onChanged }: { leadId: string; leadLabel: string; files: LeadFile[]; canWrite: boolean; onChanged: () => void }) {
  const picker = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [removing, setRemoving] = useState<LeadFile | null>(null);
  const base = `/api/leads/${encodeURIComponent(leadId)}/files`;

  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const picked = [...(event.target.files ?? [])];
    event.target.value = "";
    if (picked.length === 0) return;
    setBusy(true);
    const failed: string[] = [];
    for (const file of picked) {
      try {
        await uploadFile("POST", base, file, { "X-File-Name": encodeURIComponent(file.name) });
      } catch (e) {
        failed.push(`${file.name}: ${errorMessage(e)}`);
      }
    }
    setErrors(failed);
    setBusy(false);
    onChanged();
  }

  async function remove(file: LeadFile) {
    try {
      await api("DELETE", `${base}/${file.id}`);
      setErrors([]);
    } catch (e) {
      setErrors([errorMessage(e)]);
    }
    onChanged();
  }

  if (files.length === 0 && !canWrite) return null;
  return (
    <>
      <p className="section-title">
        Files
        <span style={{ flex: 1 }} />
        {canWrite && (
          <button className="btn quiet" type="button" style={smallButton} disabled={busy} onClick={() => picker.current?.click()}>
            <Icon name="upload" />
            {busy ? "Uploading…" : "Upload"}
          </button>
        )}
      </p>
      <input ref={picker} type="file" multiple hidden onChange={(e) => void upload(e)} accept=".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.png,.jpg,.jpeg" />
      <div className="box">
        {files.length === 0 ? (
          <p className="faint" style={{ margin: 0, fontSize: ".8125rem" }}>
            No files yet. Upload meeting minutes, proposals or anything to keep with this lead.
          </p>
        ) : (
          <ul className="files">
            {files.map((file) => (
              <li key={file.id}>
                <Icon name="file" />
                <div className="name">
                  <a className="plain" href={`${base}/${file.id}`} {...(file.viewable ? { target: "_blank", rel: "noopener noreferrer", title: "Open in a new tab" } : { title: "Download" })}>
                    {file.name}
                  </a>
                  <div className="meta">{[fileSize(file.size), file.createdBy?.name, shortWhen(file.createdAt)].filter(Boolean).join(", ")}</div>
                </div>
                <a className="btn quiet icon-only" href={`${base}/${file.id}?download=1`} aria-label={`Download ${file.name}`} title="Download">
                  <Icon name="download" />
                </a>
                {canWrite && (
                  <button className="btn quiet remove" type="button" aria-label={`Remove ${file.name}`} onClick={() => setRemoving(file)}>
                    Remove
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        {errors.map((message) => (
          <p key={message} className="err" role="alert" style={{ margin: "8px 0 0" }}>
            {message}
          </p>
        ))}
      </div>
      <ConfirmSheet
        open={removing !== null}
        title="Remove this file?"
        sub={removing ? `${removing.name} is deleted from ${leadLabel}. This can't be undone.` : ""}
        confirmLabel="Remove file"
        onConfirm={() => removing && void remove(removing)}
        onClose={() => setRemoving(null)}
      />
    </>
  );
}

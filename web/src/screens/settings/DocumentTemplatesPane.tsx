import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { type Stage, loadStages } from "../../lib/deals";
import { usePeople } from "../../lib/directory";
import { type DocTemplate, type DocumentOptions, MERGE_FIELDS, ROLE_LABEL, type RouteRole, type Who } from "../../lib/documents";
import { errorMessage } from "../../lib/errors";

type Draft = Omit<DocTemplate, "id" | "version" | "archived" | "updatedAt"> & { id: string | null; version: number };

const BLANK: Draft = { id: null, version: 1, name: "", typeLabel: "", body: "", options: { remindEveryDays: 3, needsSeal: false, onComplete: {} }, defaultRoute: [] };

interface Skeleton {
  name: string;
  typeLabel: string;
  body: string;
}

/**
 * Admin, Manager and Sales: document templates (design §8). Editing the text saves a new version; documents
 * already made keep theirs. The limits of a simple electronic signature are stated here, once, plainly.
 */
export function DocumentTemplatesPane() {
  const [templates, setTemplates] = useState<DocTemplate[] | null>(null);
  const [skeletons, setSkeletons] = useState<Skeleton[]>([]);
  const [editing, setEditing] = useState<Draft | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  async function reload() {
    setTemplates((await api<{ templates: DocTemplate[] }>("GET", "/api/doc-templates")).templates);
  }
  useEffect(() => {
    reload().catch((e) => setError(errorMessage(e)));
    api<{ skeletons: Skeleton[] }>("GET", "/api/doc-templates/skeletons").then((r) => setSkeletons(r.skeletons), () => undefined);
  }, []);

  async function save(draft: Draft) {
    setError("");
    setStatus("");
    const body = { name: draft.name, typeLabel: draft.typeLabel, body: draft.body, options: draft.options, defaultRoute: draft.defaultRoute };
    try {
      if (draft.id) await api("PUT", `/api/doc-templates/${draft.id}`, { ...body, version: draft.version });
      else await api("POST", "/api/doc-templates", body);
      setEditing(null);
      setStatus("Saved.");
      await reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function archive(id: string) {
    setError("");
    try {
      await api("DELETE", `/api/doc-templates/${id}`);
      setEditing(null);
      await reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <div className="pane">
      <div className="pane-head">
        <h3>Documents</h3>
      </div>
      <p>Templates for NDAs, statements of work, proposals and anything else you send for signing. Merge fields fill in from the record when you send one.</p>
      <p className="muted" style={{ fontSize: ".8125rem" }}>
        Signing here is a simple electronic signature: each signer opens their own link and enters a code emailed to them, and every step is recorded. It suits typical commercial NDAs, statements of
        work and proposals in most countries, but not documents the law requires to be signed in ink, notarised, or with a qualified certificate. This is not legal advice, and no legal wording comes
        with the app.
      </p>

      {editing ? (
        <TemplateEditor draft={editing} onCancel={() => setEditing(null)} onSave={(d) => void save(d)} onArchive={editing.id ? () => void archive(editing.id!) : undefined} />
      ) : (
        <>
          <div className="list" aria-label="Templates" style={{ marginTop: 16 }}>
            {templates?.length === 0 && <div className="item faint">No templates yet.</div>}
            {(templates ?? []).map((t) => (
              <button className="item" type="button" key={t.id} onClick={() => setEditing({ ...t })}>
                <span className="grow">
                  <b>{t.name}</b>
                  <span>
                    {t.typeLabel ? `${t.typeLabel}, ` : ""}version {t.version}
                  </span>
                </span>
              </button>
            ))}
          </div>
          <div className="row-actions" style={{ marginTop: 12 }}>
            <button className="btn primary" type="button" onClick={() => setEditing({ ...BLANK })}>
              New template
            </button>
            {skeletons.map((k) => (
              <button className="btn quiet" type="button" key={k.name} onClick={() => setEditing({ ...BLANK, name: k.name.replace(/ \(example\)$/, ""), typeLabel: k.typeLabel, body: k.body })}>
                Start from {k.name.toLowerCase()}
              </button>
            ))}
          </div>
        </>
      )}
      {status && (
        <p className="muted" role="status" style={{ marginTop: 12 }}>
          {status}
        </p>
      )}
      {error && (
        <p className="err" role="alert" style={{ marginTop: 12 }}>
          {error}
        </p>
      )}
    </div>
  );
}

const WHO_LABEL: Record<string, string> = { primary_contact: "The client contact on the record", record_owner: "The record's owner", any_approver: "Any approver" };

function TemplateEditor({ draft, onCancel, onSave, onArchive }: { draft: Draft; onCancel: () => void; onSave: (d: Draft) => void; onArchive?: () => void }) {
  const [d, setD] = useState<Draft>(draft);
  const [stages, setStages] = useState<Stage[]>([]);
  const people = usePeople();
  useEffect(() => {
    loadStages().then(setStages, () => undefined);
  }, []);
  const setOptions = (patch: Partial<DocumentOptions>) => setD({ ...d, options: { ...d.options, ...patch } });
  const setOnComplete = (patch: Partial<DocumentOptions["onComplete"]>) => setOptions({ onComplete: { ...d.options.onComplete, ...patch } });
  const setRow = (i: number, patch: Partial<Draft["defaultRoute"][number]>) => setD({ ...d, defaultRoute: d.defaultRoute.map((r, j) => (j === i ? { ...r, ...patch } : r)) });

  return (
    <form
      aria-label="Edit template"
      style={{ marginTop: 16 }}
      onSubmit={(e) => {
        e.preventDefault();
        onSave(d);
      }}
    >
      <label className="dlg-field">
        Name
        <input value={d.name} maxLength={120} required onChange={(e) => setD({ ...d, name: e.target.value })} />
      </label>
      <label className="dlg-field">
        Type
        <input value={d.typeLabel} maxLength={40} placeholder="NDA, SOW, proposal…" onChange={(e) => setD({ ...d, typeLabel: e.target.value })} />
      </label>
      <label className="dlg-field">
        Text
        <textarea className="doc-body" rows={16} value={d.body} aria-label="Text" onChange={(e) => setD({ ...d, body: e.target.value })} />
        <span className="muted" style={{ fontSize: ".75rem" }}>
          ## for headings, - for lists, **bold**. Merge fields: {MERGE_FIELDS.map((f) => `{{${f}}}`).join(", ")}.
        </span>
      </label>

      <p className="section-title">Default route</p>
      <p className="muted" style={{ fontSize: ".8rem" }}>
        Filled in when a document is made from this template; the sender can change it on each one.
      </p>
      <div className="route-rows" aria-label="Default route">
        {d.defaultRoute.map((r, i) => (
          <div className="route-row template-route" key={i}>
            <input type="number" min={1} max={20} value={r.step} aria-label={`Row ${i + 1} step`} onChange={(e) => setRow(i, { step: Math.max(1, Number(e.target.value) || 1) })} />
            <select value={r.role} aria-label={`Row ${i + 1} role`} onChange={(e) => {
                const role = e.target.value as RouteRole;
                // Keep "who" valid for the new role: approvers are our people, signers can be the client.
                const who = role === "approve" ? (r.who.startsWith("user:") ? r.who : "any_approver") : r.who === "any_approver" ? "primary_contact" : r.who;
                setRow(i, { role, who });
              }}>
              {(Object.keys(ROLE_LABEL) as RouteRole[]).map((role) => (
                <option key={role} value={role}>
                  {ROLE_LABEL[role]}
                </option>
              ))}
            </select>
            <select value={r.who} aria-label={`Row ${i + 1} who`} onChange={(e) => setRow(i, { who: e.target.value as Who })}>
              {(r.role === "approve" ? ["any_approver"] : ["primary_contact", "record_owner"]).map((w) => (
                <option key={w} value={w}>
                  {WHO_LABEL[w]}
                </option>
              ))}
              {people
                .filter((p) => r.role !== "approve" || p.canApproveDocuments)
                .map((p) => (
                  <option key={p.id} value={`user:${p.id}`}>
                    {p.name || p.email}
                  </option>
                ))}
            </select>
            <button className="btn quiet" type="button" aria-label={`Remove row ${i + 1}`} onClick={() => setD({ ...d, defaultRoute: d.defaultRoute.filter((_, j) => j !== i) })}>
              Remove
            </button>
          </div>
        ))}
        <div className="row-actions">
          <button className="btn quiet" type="button" onClick={() => setD({ ...d, defaultRoute: [...d.defaultRoute, { role: "sign", step: d.defaultRoute.length + 1, who: "primary_contact" }] })}>
            Add a row
          </button>
        </div>
      </div>

      <p className="section-title">Reminders and after signing</p>
      <label className="dlg-field">
        Remind every (days, 0 for never)
        <input type="number" min={0} max={30} value={d.options.remindEveryDays} onChange={(e) => setOptions({ remindEveryDays: Math.max(0, Math.min(30, Number(e.target.value) || 0)) })} />
      </label>
      <label className="check-row">
        <input type="checkbox" checked={d.options.needsSeal} onChange={(e) => setOptions({ needsSeal: e.target.checked })} />
        Put the company seal on our countersignature (when the signer may apply it)
      </label>
      <label className="dlg-field">
        When everyone has signed a deal's document, move the deal to
        <select value={d.options.onComplete.stageId ?? ""} onChange={(e) => setOnComplete({ stageId: e.target.value || null })}>
          <option value="">Leave the stage as it is</option>
          {stages.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      <label className="check-row">
        <input type="checkbox" checked={d.options.onComplete.createTask === true} onChange={(e) => setOnComplete({ createTask: e.target.checked })} />
        Create a follow-up task for the deal owner
      </label>
      <label className="check-row">
        <input type="checkbox" checked={d.options.onComplete.offerInvoice === true} onChange={(e) => setOnComplete({ offerInvoice: e.target.checked })} />
        Offer Create invoice on the deal (for an SOW or order form)
      </label>

      <div className="row-actions" style={{ marginTop: 16 }}>
        <button className="btn primary" type="submit">
          Save template
        </button>
        <button className="btn" type="button" onClick={onCancel}>
          Cancel
        </button>
        {onArchive && (
          <button className="btn quiet" type="button" onClick={onArchive}>
            Archive
          </button>
        )}
      </div>
    </form>
  );
}

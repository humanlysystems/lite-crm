import { type FormEvent, useEffect, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import type { InvoiceTemplate } from "../../lib/invoices";

type Draft = Omit<InvoiceTemplate, "id" | "isDefault">;
const LAYOUTS: { layout: InvoiceTemplate["layout"]; label: string }[] = [
  { layout: "standard", label: "Standard" },
  { layout: "modern", label: "Modern" },
  { layout: "compact", label: "Compact" },
];
// Plan 9b: "Approver" and "Seal" switches appear once approvals and the seal are drawn on PDFs.
const SWITCHES: { key: "showTaxIds" | "showPaymentMethods" | "showNotes" | "useIcon"; label: string }[] = [
  { key: "showTaxIds", label: "Show tax registrations" },
  { key: "showPaymentMethods", label: "Show how to pay" },
  { key: "showNotes", label: "Show notes" },
  { key: "useIcon", label: "Use the square icon instead of the logo" },
];
const NEW_TEMPLATE: Draft = {
  name: "",
  layout: "standard",
  title: "Invoice",
  options: { showTaxIds: true, showPaymentMethods: true, showNotes: true, showApprover: false, showSeal: false, useIcon: false, accent: "#2F86FF", footer: "" },
};

/** Admin and Accounts: how invoices look. Each invoice picks a template; the default is picked for new ones. */
export function InvoiceTemplatesPane() {
  const [templates, setTemplates] = useState<InvoiceTemplate[] | null>(null);
  const [editing, setEditing] = useState<{ id: string | null; draft: Draft } | null>(null);
  const [error, setError] = useState("");

  const load = () => api<{ templates: InvoiceTemplate[] }>("GET", "/api/billing/templates").then((r) => setTemplates(r.templates));

  useEffect(() => {
    load().catch((e) => setError(errorMessage(e)));
  }, []);

  async function run(change: () => Promise<unknown>) {
    setError("");
    try {
      await change();
      await load();
      return true;
    } catch (e) {
      setError(errorMessage(e));
      return false;
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!editing) return;
    const ok = await run(() => (editing.id ? api("PATCH", `/api/billing/templates/${editing.id}`, editing.draft) : api("POST", "/api/billing/templates", editing.draft)));
    if (ok) setEditing(null);
  }

  if (!templates) return <div className="pane">{error && <p className="err">{error}</p>}</div>;
  const set = (patch: Partial<Draft>) => editing && setEditing({ ...editing, draft: { ...editing.draft, ...patch } });
  const setOption = (patch: Partial<Draft["options"]>) => editing && set({ options: { ...editing.draft.options, ...patch } });

  return (
    <div className="pane">
      <div className="pane-head">
        <h3>Invoice templates</h3>
        <button className="btn" type="button" onClick={() => setEditing({ id: null, draft: NEW_TEMPLATE })}>
          Add template
        </button>
      </div>
      <p>How invoices look. A sent invoice keeps the look it was sent with.</p>
      <div className="list" aria-label="Templates">
        {templates.map((t) => (
          <div className="item" key={t.id}>
            <span aria-hidden="true" style={{ width: 12, height: 12, borderRadius: 3, background: t.options.accent }} />
            <span className="grow">
              <b>{t.name}</b>
              <span>
                {LAYOUTS.find((l) => l.layout === t.layout)?.label} layout, titled “{t.title}”
              </span>
            </span>
            <label className="pill defpick">
              <input type="radio" name="default-template" checked={t.isDefault} onChange={() => void run(() => api("PATCH", `/api/billing/templates/${t.id}`, { isDefault: true }))} />
              Default
            </label>
            <button className="btn quiet" type="button" onClick={() => setEditing({ id: t.id, draft: { name: t.name, layout: t.layout, title: t.title, options: t.options } })}>
              Edit
            </button>
            {!t.isDefault && (
              <button className="btn quiet" type="button" aria-label={`Remove ${t.name}`} onClick={() => void run(() => api("DELETE", `/api/billing/templates/${t.id}`))}>
                Remove
              </button>
            )}
          </div>
        ))}
      </div>
      {error && !editing && (
        <p className="err" role="alert" style={{ marginTop: 14 }}>
          {error}
        </p>
      )}

      <Sheet open={editing !== null} title={editing?.id ? "Edit template" : "Add template"} onClose={() => setEditing(null)}>
        {editing && (
          <form onSubmit={save}>
            <label className="dlg-field">
              Name
              <input value={editing.draft.name} required maxLength={80} onChange={(e) => set({ name: e.target.value })} />
            </label>
            <label className="dlg-field">
              Title printed at the top
              <input value={editing.draft.title} required maxLength={60} onChange={(e) => set({ title: e.target.value })} />
            </label>
            <div className="dlg-field">
              <label htmlFor="template-layout">Layout</label>
              <select id="template-layout" value={editing.draft.layout} onChange={(e) => set({ layout: e.target.value as Draft["layout"] })}>
                {LAYOUTS.map((l) => (
                  <option key={l.layout} value={l.layout}>
                    {l.label}
                  </option>
                ))}
              </select>
            </div>
            <label className="dlg-field">
              Accent colour
              <input type="color" value={editing.draft.options.accent} onChange={(e) => setOption({ accent: e.target.value })} style={{ width: 64, padding: 2 }} />
            </label>
            {SWITCHES.map((s) => (
              <label key={s.key} className="check-row">
                <input type="checkbox" checked={editing.draft.options[s.key]} onChange={(e) => setOption({ [s.key]: e.target.checked })} />
                {s.label}
              </label>
            ))}
            <label className="dlg-field" style={{ marginTop: 10 }}>
              Footer
              <textarea value={editing.draft.options.footer} maxLength={500} placeholder="Company registration, thank-you note" onChange={(e) => setOption({ footer: e.target.value })} />
            </label>
            {error && <p className="err">{error}</p>}
            <div className="dlg-actions">
              <button className="btn" type="button" onClick={() => setEditing(null)}>
                Cancel
              </button>
              <button className="btn primary" type="submit">
                Save
              </button>
            </div>
          </form>
        )}
      </Sheet>
    </div>
  );
}

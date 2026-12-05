import { type FormEvent, useEffect, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import type { InvoiceTemplate } from "../../lib/invoices";
import { DefaultPick, SectionTitle, SheetActions } from "./pane-bits";

type Draft = Omit<InvoiceTemplate, "id" | "isDefault">;
// showSeal isn't offered: the PDF draws the seal from the seal rule and each invoice's choice, never from
// the template, so a switch here would do nothing.
type OptionSwitch = "showTaxIds" | "showPaymentMethods" | "showNotes" | "showApprover" | "useIcon";

const LAYOUTS: { layout: InvoiceTemplate["layout"]; label: string }[] = [
  { layout: "standard", label: "Standard" },
  { layout: "modern", label: "Modern" },
  { layout: "compact", label: "Compact" },
];
const SWITCHES: { key: OptionSwitch; label: string }[] = [
  { key: "showTaxIds", label: "Show tax registrations" },
  { key: "showPaymentMethods", label: "Show how to pay" },
  { key: "showNotes", label: "Show notes" },
  { key: "showApprover", label: "Show who approved it" },
  { key: "useIcon", label: "Use the square icon instead of the logo" },
];
const NEW_TEMPLATE: Draft = {
  name: "",
  layout: "standard",
  title: "Invoice",
  options: { showTaxIds: true, showPaymentMethods: true, showNotes: true, showApprover: false, showSeal: false, useIcon: false, accent: "#2F86FF", footer: "" },
};

/** The mock's row descriptions, word for word (M:1878): each layout says what makes it look the way it does. */
const LAYOUT_DESCRIPTION: Record<InvoiceTemplate["layout"], string> = {
  standard: "Full logo, tax details, seal and approver line",
  modern: "Dark header band with the logo in white, accent colour on totals",
  compact: "Icon instead of logo, smaller type, fits more lines on a page",
};

export function templateDescription(t: Pick<InvoiceTemplate, "layout">): string {
  return LAYOUT_DESCRIPTION[t.layout];
}

/** The mock's page thumbnail: a dark band for Modern, a short heading line for the others (M:405-408). */
function TemplateThumb({ layout }: { layout: InvoiceTemplate["layout"] }) {
  return (
    <span className="tpl-thumb" aria-hidden="true">
      {layout === "modern" ? <i className="band" /> : <i className="short" />}
      <i />
      <i />
      <i className="short" />
      <i />
      <i />
    </span>
  );
}

/** Settings › Invoices › Templates (M:1879-1884). Admin and Accounts (the server checks). */
export function InvoiceTemplatesSection({ templates, run }: { templates: InvoiceTemplate[]; run: (action: () => Promise<unknown>) => Promise<boolean> }) {
  const [editing, setEditing] = useState<{ id: string | null; draft: Draft } | null>(null);

  return (
    <>
      <SectionTitle addLabel="New template" onAdd={() => setEditing({ id: null, draft: NEW_TEMPLATE })}>
        Templates
      </SectionTitle>
      <div className="list gap" aria-label="Templates">
        {templates.map((t) => (
          <div className="item tall" key={t.id}>
            <TemplateThumb layout={t.layout} />
            <span className="grow">
              <b>{t.name}</b>
              <span>{templateDescription(t)}</span>
            </span>
            <DefaultPick group="default-template" checked={t.isDefault} onPick={() => void run(() => api("PATCH", `/api/billing/templates/${t.id}`, { isDefault: true }))} />
            <button className="btn quiet" type="button" aria-label={`Edit ${t.name}`} onClick={() => setEditing({ id: t.id, draft: { name: t.name, layout: t.layout, title: t.title, options: t.options } })}>
              Edit
            </button>
          </div>
        ))}
      </div>
      <TemplateSheet
        editing={editing}
        isDefault={templates.find((t) => t.id === editing?.id)?.isDefault ?? false}
        onClose={() => setEditing(null)}
        onSave={(id, draft) => run(() => (id ? api("PATCH", `/api/billing/templates/${id}`, draft) : api("POST", "/api/billing/templates", draft)))}
        onRemove={(id) => void run(() => api("DELETE", `/api/billing/templates/${id}`))}
      />
    </>
  );
}

function TemplateSheet({
  editing,
  isDefault,
  onClose,
  onSave,
  onRemove,
}: {
  editing: { id: string | null; draft: Draft } | null;
  isDefault: boolean;
  onClose: () => void;
  onSave: (id: string | null, draft: Draft) => Promise<boolean>;
  onRemove: (id: string) => void;
}) {
  const [draft, setDraft] = useState<Draft | null>(editing?.draft ?? null);
  useEffect(() => setDraft(editing?.draft ?? null), [editing]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (editing && draft && (await onSave(editing.id, draft))) onClose();
  }

  const set = (patch: Partial<Draft>) => draft && setDraft({ ...draft, ...patch });
  const setOption = (patch: Partial<Draft["options"]>) => draft && set({ options: { ...draft.options, ...patch } });

  return (
    <Sheet open={editing !== null} title={editing?.id ? "Edit template" : "New template"} sub="A sent invoice keeps the look it was sent with." onClose={onClose}>
      {draft && (
        <form onSubmit={submit}>
          <label className="dlg-field">
            Name
            <input value={draft.name} required maxLength={80} onChange={(e) => set({ name: e.target.value })} />
          </label>
          <label className="dlg-field">
            Title printed at the top
            <input value={draft.title} required maxLength={60} onChange={(e) => set({ title: e.target.value })} />
          </label>
          <div className="dlg-field">
            <label htmlFor="template-layout">Layout</label>
            <select id="template-layout" value={draft.layout} onChange={(e) => set({ layout: e.target.value as Draft["layout"] })}>
              {LAYOUTS.map((l) => (
                <option key={l.layout} value={l.layout}>
                  {l.label}
                </option>
              ))}
            </select>
          </div>
          <label className="dlg-field">
            Accent colour
            <input type="color" value={draft.options.accent} onChange={(e) => setOption({ accent: e.target.value })} style={{ width: 64, padding: 2 }} />
          </label>
          {SWITCHES.map((s) => (
            <label key={s.key} className="check-row">
              <input type="checkbox" checked={draft.options[s.key]} onChange={(e) => setOption({ [s.key]: e.target.checked })} />
              {s.label}
            </label>
          ))}
          <label className="dlg-field" style={{ marginTop: 10 }}>
            Footer
            <textarea value={draft.options.footer} maxLength={500} placeholder="Company registration, thank-you note" onChange={(e) => setOption({ footer: e.target.value })} />
          </label>
          {editing?.id && !isDefault && (
            <p className="sub" style={{ margin: "0 0 14px" }}>
              <button
                className="btn quiet"
                type="button"
                onClick={() => {
                  onRemove(editing.id!);
                  onClose();
                }}
              >
                Remove template
              </button>
            </p>
          )}
          <SheetActions submitLabel={editing?.id ? "Save template" : "Add template"} onCancel={onClose} />
        </form>
      )}
    </Sheet>
  );
}

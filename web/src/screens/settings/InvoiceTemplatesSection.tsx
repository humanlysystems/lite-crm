import { type CSSProperties, type FormEvent, useEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { type InvoiceTemplate, TEMPLATE_LAYOUTS } from "../../lib/invoices";
import { SheetActions } from "./pane-bits";

type Draft = Omit<InvoiceTemplate, "id" | "isDefault">;
// showSeal isn't offered: the PDF draws the seal from the seal rule and each invoice's choice, never from
// the template, so a switch here would do nothing.
type OptionSwitch = "showTaxIds" | "showPaymentMethods" | "showNotes" | "showApprover" | "useIcon";

const SWITCHES: { key: OptionSwitch; label: string }[] = [
  { key: "showTaxIds", label: "Show tax registrations" },
  { key: "showPaymentMethods", label: "Show how to pay" },
  { key: "showNotes", label: "Show notes" },
  { key: "showApprover", label: "Show who approved it" },
  { key: "useIcon", label: "Use the square icon instead of the logo" },
];
// The mock's Templates tab has no "New template" button: a new template starts as "Copy and edit" of the card
// that looks closest.

export function templateDescription(t: Pick<InvoiceTemplate, "layout">): string {
  return TEMPLATE_LAYOUTS.find((l) => l.layout === t.layout)?.description ?? "";
}

/** The built-in templates the migrations add have the id template-<layout>; the workspace's own get random ids. */
const isBuiltIn = (t: Pick<InvoiceTemplate, "id" | "layout">) => t.id === `template-${t.layout}`;

/** Built-ins in the mock's order, then the workspace's own templates by name (the server sends them by name). */
function cardOrder(templates: InvoiceTemplate[]): InvoiceTemplate[] {
  const rank = (t: InvoiceTemplate) => (isBuiltIn(t) ? TEMPLATE_LAYOUTS.findIndex((l) => l.layout === t.layout) : TEMPLATE_LAYOUTS.length);
  return [...templates].sort((a, b) => rank(a) - rank(b));
}

/**
 * The sample paper's address. The query changes whenever what the paper draws changes, so an edited template's
 * card loads again instead of showing the browser's earlier copy.
 */
function sampleUrl(t: InvoiceTemplate): string {
  const drawn = JSON.stringify([t.layout, t.title, t.options]);
  let hash = 5381;
  for (let i = 0; i < drawn.length; i++) hash = ((hash * 33) ^ drawn.charCodeAt(i)) >>> 0;
  return `/api/billing/templates/${encodeURIComponent(t.id)}/sample?v=${hash.toString(36)}`;
}

// The sample paper is laid out at A4's 794px (96dpi), as the mock's .inv, and scaled to fit.
const PAPER_WIDTH = 794;
const PAPER_HEIGHT = 1123;

/**
 * The server's sample paper in a frame, as tall as the paper itself: a layout that runs past A4 (Amount first,
 * Executive) would otherwise scroll inside the frame as well as in the sheet around it. sandbox="allow-same-origin"
 * lets the app read the paper's height; scripts stay off (no allow-scripts, and the server's CSP allows none), so
 * the paper can't act on the app. The frame takes no pointer or focus: the card around it is the control.
 */
function SamplePaper({ template, scaled }: { template: InvoiceTemplate; scaled: boolean }) {
  const [height, setHeight] = useState(PAPER_HEIGHT);
  const fitToPaper = (frame: HTMLIFrameElement) => {
    const paperHeight = frame.contentDocument?.documentElement.scrollHeight ?? 0;
    setHeight(Math.max(PAPER_HEIGHT, paperHeight));
  };
  return (
    <iframe
      className="tpl-paper"
      src={sampleUrl(template)}
      sandbox="allow-same-origin"
      title={scaled ? "" : `${template.name} preview`}
      aria-hidden={scaled || undefined}
      tabIndex={-1}
      loading="lazy"
      scrolling="no"
      width={PAPER_WIDTH}
      height={height}
      onLoad={(event) => fitToPaper(event.currentTarget)}
    />
  );
}

/** The card's thumbnail: the full-size paper, scaled to the card's width (the mock's fitThumbs). */
function TemplateThumb({ template }: { template: InvoiceTemplate }) {
  const wrap = useRef<HTMLSpanElement>(null);
  const [scale, setScale] = useState(0.25);
  useEffect(() => {
    const element = wrap.current;
    if (!element) return;
    const fit = () => setScale(element.clientWidth / PAPER_WIDTH);
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return (
    <span className="tpl-thumbwrap" ref={wrap} style={{ "--tpl-scale": scale } as CSSProperties}>
      <SamplePaper template={template} scaled />
    </span>
  );
}

/** Settings › Invoices › Templates: the mock's card grid (mocks/settings-regroup.html, tplGrid). Admin and Accounts (the server checks). */
export function InvoiceTemplatesSection({ templates, run }: { templates: InvoiceTemplate[]; run: (action: () => Promise<unknown>) => Promise<boolean> }) {
  const [editing, setEditing] = useState<{ id: string | null; draft: Draft } | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  // Looked up on every render, so the sheet follows a reload (the Default pill after "Use as default").
  const previewing = templates.find((t) => t.id === previewId) ?? null;

  return (
    <>
      <p>Pick how invoices look. Every template uses your logo, seal and payment details. The default is used for new invoices; you can change it on any draft.</p>
      <div className="tpl-grid" aria-label="Invoice templates">
        {cardOrder(templates).map((t) => (
          <button key={t.id} type="button" className={t.isDefault ? "tpl-card is-default" : "tpl-card"} aria-label={`Preview ${t.name}`} onClick={() => setPreviewId(t.id)}>
            <TemplateThumb template={t} />
            <span className="tpl-meta">
              <span className="grow">
                <b>{t.name}</b>
                <span className="d">{templateDescription(t)}</span>
              </span>
              {t.isDefault && <span className="pill">Default</span>}
            </span>
          </button>
        ))}
      </div>
      <TemplatePreviewSheet
        template={previewing}
        onClose={() => setPreviewId(null)}
        onUseAsDefault={(t) => void run(() => api("PATCH", `/api/billing/templates/${t.id}`, { isDefault: true })).then((ok) => ok && setPreviewId(null))}
        onCopy={(t) => {
          setPreviewId(null);
          setEditing({ id: null, draft: { name: `${t.name} copy`, layout: t.layout, title: t.title, options: t.options } });
        }}
        onEdit={(t) => {
          setPreviewId(null);
          setEditing({ id: t.id, draft: { name: t.name, layout: t.layout, title: t.title, options: t.options } });
        }}
      />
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

/**
 * The mock's wide sheet: the template's paper at full size, then Close | Copy and edit | Use as default.
 * A template the workspace made also has Edit, so it can still be changed or removed (built-ins are copied).
 */
function TemplatePreviewSheet({
  template,
  onClose,
  onCopy,
  onEdit,
  onUseAsDefault,
}: {
  template: InvoiceTemplate | null;
  onClose: () => void;
  onCopy: (t: InvoiceTemplate) => void;
  onEdit: (t: InvoiceTemplate) => void;
  onUseAsDefault: (t: InvoiceTemplate) => void;
}) {
  return (
    <Sheet open={template !== null} wide title={template?.name ?? ""} sub={template ? templateDescription(template) : undefined} onClose={onClose}>
      {template && (
        <>
          <div className="tpl-big">
            <SamplePaper template={template} scaled={false} />
          </div>
          <div className="dlg-actions">
            {!isBuiltIn(template) && (
              <button className="btn quiet" type="button" onClick={() => onEdit(template)}>
                Edit
              </button>
            )}
            <span className="grow" />
            <button className="btn" type="button" onClick={onClose}>
              Close
            </button>
            <button className="btn" type="button" onClick={() => onCopy(template)}>
              Copy and edit
            </button>
            {/* The mock keeps this one full primary "Use as default" button on every template (R:797). On the
                template that already is the default there is nothing to change, so pressing it just closes. */}
            <button className="btn primary" type="button" onClick={() => (template.isDefault ? onClose() : onUseAsDefault(template))}>
              Use as default
            </button>
          </div>
        </>
      )}
    </Sheet>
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
          <div className="field-row sheet-rows">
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
                {TEMPLATE_LAYOUTS.map((l) => (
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
          </div>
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

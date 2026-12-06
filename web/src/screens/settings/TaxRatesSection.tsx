import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { type TaxRate, printsAs, rateLabel, taxPartsOf } from "../../lib/invoices";
import { DefaultPick, FaintNote, PaneHead, type PaneRun, SectionTitle, SheetActions } from "./pane-bits";

/** Mirrors TAX_PRESETS in src/invoices/tax-presets.ts (labels only; the server writes the rates). */
const PRESETS = [
  { key: "uae", label: "UAE VAT" },
  { key: "india", label: "India GST" },
  { key: "uk", label: "UK VAT" },
  { key: "none", label: "No tax" },
] as const;
type PresetKey = (typeof PRESETS)[number]["key"];

const MAX_PARTS = 4;

interface PartDraft {
  name: string;
  percent: string;
}

interface RateDraft {
  /** null: a new rate. */
  rate: TaxRate | null;
  name: string;
  parts: PartDraft[];
}

const percentInput = (rateBp: number) => String(rateBp / 100);
const draftFor = (rate: TaxRate | null): RateDraft => ({
  rate,
  name: rate?.name ?? "",
  parts: rate ? taxPartsOf(rate).map((p) => ({ name: p.name, percent: percentInput(p.rateBp) })) : [{ name: "", percent: "" }],
});

/**
 * The body the tax-rate API takes. One part named like the rate (or unnamed) is a plain rate, printed as
 * "VAT 5%"; anything else is a rate made of parts, printed one line per part. null: a percent isn't a number.
 */
function rateBody(draft: RateDraft): Record<string, unknown> | null {
  const name = draft.name.trim();
  const parts = draft.parts.map((p) => ({ name: p.name.trim() || name, ratePercent: Number(p.percent.replace(",", ".")) }));
  if (parts.some((p) => !Number.isFinite(p.ratePercent) || p.ratePercent < 0 || p.ratePercent > 100)) return null;
  if (parts.length === 1 && parts[0]!.name === name) return { name, ratePercent: parts[0]!.ratePercent, parts: null };
  return { name, parts };
}

/**
 * Settings › Invoices › Tax rates (M:1886-1893): a "Start from" preset, then one row per rate with what it prints
 * as, a Default radio and Edit. Admin and Accounts (the server checks).
 */
export function TaxRatesSection({
  rates,
  preset,
  run,
  errorNote,
}: {
  rates: TaxRate[];
  preset: PresetKey | null;
  run: PaneRun;
  /** The pane's error line, shown under this tab's head. */
  errorNote?: ReactNode;
}) {
  const [editing, setEditing] = useState<RateDraft | null>(null);

  return (
    <>
      <PaneHead />
      {errorNote}
      {/* A:1882: the section heading carries a quiet Add rate, not a primary button in the page head. */}
      <SectionTitle addLabel="Add rate" onAdd={() => setEditing(draftFor(null))}>
        Tax rates
      </SectionTitle>
      <div className="list gap-xs">
        <div className="item">
          <span className="grow">
            <b>Start from</b>
            {/* The mock's line (M:1884) without its "Mock:" harness note. v3 differs: there is no invoice beside
                this pane to watch change, so "switch to see the invoice change" reads "switch to change the rates". */}
            <span>Switch to change the rates. You can rename, add or remove any rate afterwards.</span>
          </span>
          {/* As the mock: choosing a preset applies it at once (codex review 51). Sent invoices and drafts keep their rates. */}
          <select
            className="inline"
            aria-label="Start from"
            value={preset ?? ""}
            onChange={(e) => void run(() => api("POST", "/api/billing/tax-rates/preset", { preset: e.target.value as PresetKey }))}
          >
            {preset === null && <option value="">Choose…</option>}
            {PRESETS.map((p) => (
              <option key={p.key} value={p.key}>
                {p.label}
              </option>
            ))}
          </select>
        </div>
        {rates.length === 0 && (
          <div className="item empty-row">
            <span className="grow">No rates yet. Invoices print no tax line until you add one.</span>
          </div>
        )}
        {rates.map((r) => (
          <div className="item" key={r.id}>
            <span className="grow">
              <b>{rateLabel(r)}</b>
              <span>{printsAs(r)}</span>
            </span>
            <DefaultPick
              group="default-tax-rate"
              checked={r.isDefault}
              onPick={() => void run(() => api("PATCH", `/api/billing/tax-rates/${r.id}`, { isDefault: true }))}
            />
            <button className="btn quiet" type="button" aria-label={`Edit ${rateLabel(r)}`} onClick={() => setEditing(draftFor(r))}>
              Edit
            </button>
          </div>
        ))}
      </div>
      <FaintNote gap>
        Name each rate what your country calls it: VAT, GST, sales tax. A rate made of parts (CGST + SGST) prints each part on its own line.
      </FaintNote>

      <RateSheet
        draft={editing}
        onClose={() => setEditing(null)}
        onSave={(draft, body) =>
          run(() =>
            draft.rate
              ? api("PATCH", `/api/billing/tax-rates/${draft.rate.id}`, body)
              : api("POST", "/api/billing/tax-rates", { ...body, isDefault: rates.length === 0 }),
          )
        }
        onRemove={(rate) => void run(() => api("DELETE", `/api/billing/tax-rates/${rate.id}`))}
      />
    </>
  );
}

function RateSheet({
  draft,
  onClose,
  onSave,
  onRemove,
}: {
  draft: RateDraft | null;
  onClose: () => void;
  onSave: (draft: RateDraft, body: Record<string, unknown>) => Promise<boolean>;
  onRemove: (rate: TaxRate) => void;
}) {
  const [form, setForm] = useState<RateDraft | null>(draft);
  const [problem, setProblem] = useState("");
  useEffect(() => {
    setForm(draft);
    setProblem("");
  }, [draft]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!form) return;
    const body = rateBody(form);
    if (!body) return setProblem("Each percent is a number from 0 to 100.");
    if (await onSave(form, body)) onClose();
  }

  const setPart = (index: number, patch: Partial<PartDraft>) =>
    form && setForm({ ...form, parts: form.parts.map((p, i) => (i === index ? { ...p, ...patch } : p)) });

  return (
    <Sheet
      open={draft !== null}
      title={draft?.rate ? "Edit rate" : "Add rate"}
      sub="Name it what your country calls it. A rate made of parts prints each part on its own line; with no parts it prints no tax line."
      onClose={onClose}
    >
      {form && (
        <form onSubmit={submit}>
          <label className="dlg-field">
            Name
            <input
              value={form.name}
              maxLength={60}
              required
              autoFocus
              placeholder="VAT, or GST 18%"
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </label>
          <fieldset className="dlg-field plain">
            <legend>Prints as</legend>
            {form.parts.map((part, i) => (
              <div key={i} style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 6 }}>
                <input
                  aria-label={`Part ${i + 1} name`}
                  placeholder={i === 0 ? "Same as the name" : "SGST"}
                  value={part.name}
                  maxLength={40}
                  onChange={(e) => setPart(i, { name: e.target.value })}
                  style={{ flex: 1, height: 34, border: "1px solid var(--line-strong)", borderRadius: 8, padding: "0 10px" }}
                />
                <input
                  aria-label={`Part ${i + 1} percent`}
                  inputMode="decimal"
                  className="num"
                  required
                  value={part.percent}
                  onChange={(e) => setPart(i, { percent: e.target.value })}
                  style={{ width: 70, height: 34, border: "1px solid var(--line-strong)", borderRadius: 8, padding: "0 10px", textAlign: "right" }}
                />
                %
                <button
                  className="btn quiet"
                  type="button"
                  aria-label={`Remove part ${i + 1}`}
                  onClick={() => setForm({ ...form, parts: form.parts.filter((_, j) => j !== i) })}
                >
                  Remove
                </button>
              </div>
            ))}
            {form.parts.length < MAX_PARTS && (
              <button
                className="btn quiet"
                type="button"
                style={{ justifySelf: "start" }}
                onClick={() => setForm({ ...form, parts: [...form.parts, { name: "", percent: "" }] })}
              >
                Add part
              </button>
            )}
          </fieldset>
          {problem && <p className="err" role="alert">{problem}</p>}
          {form.rate && (
            <p className="sub" style={{ margin: "0 0 14px" }}>
              <button
                className="btn quiet"
                type="button"
                onClick={() => {
                  onRemove(form.rate!);
                  onClose();
                }}
              >
                Remove rate
              </button>{" "}
              <span className="faint">Invoices already sent keep their tax lines.</span>
            </p>
          )}
          <SheetActions submitLabel={form.rate ? "Save rate" : "Add rate"} onCancel={onClose} />
        </form>
      )}
    </Sheet>
  );
}

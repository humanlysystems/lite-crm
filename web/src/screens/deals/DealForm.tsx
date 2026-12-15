import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { CompanyPicker } from "../../components/CompanyPicker";
import { CustomFieldInputs } from "../../components/CustomFields";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { useCustomFieldForm } from "../../lib/custom-fields";
import { type Deal, type Stage, useCurrencies } from "../../lib/deals";
import { errorMessage } from "../../lib/errors";
import { parseMoney, toInputValue } from "../../lib/money";

interface DealFormProps {
  open: boolean;
  /** Absent: create a deal. Present: edit this one. */
  deal?: Deal;
  /** For a new deal: the stages to choose from, and which one to start in. */
  stages?: Stage[];
  initialStageId?: string;
  defaultCurrency: string;
  onClose: () => void;
  onSaved: (deal: Deal) => void;
}

interface Pick {
  id: string;
  name: string;
}

export function DealForm({ open, deal, stages, initialStageId, defaultCurrency, onClose, onSaved }: DealFormProps) {
  const currencies = useCurrencies();
  const [name, setName] = useState("");
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState(defaultCurrency);
  const [expectedClose, setExpectedClose] = useState("");
  const [nextStep, setNextStep] = useState("");
  const [stageId, setStageId] = useState("");
  const [company, setCompany] = useState<Pick | null>(null);
  const [contact, setContact] = useState<Pick | null>(null);
  const customForm = useCustomFieldForm("deals", deal?.custom);
  // The setter alone: stable across renders, so the refill below needs no new dependency.
  const resetCustom = () => customForm.setDraft(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // Fill the form each time it opens, from the deal being edited or blank. Only on opening (or a different
  // deal): the board behind the sheet reloads its stages and currency in the background, and refilling then
  // wiped what the person had typed.
  const filledFor = useRef<string | null>(null);
  // The version the fields were filled from. Saving sends this one, not a newer deal that arrived while the
  // sheet was open, so the server's version check still catches someone else's edit instead of overwriting it.
  const filledVersion = useRef<number | null>(null);
  useEffect(() => {
    if (!open) {
      filledFor.current = null;
      return;
    }
    const key = deal?.id ?? "new";
    if (filledFor.current === key) return;
    filledFor.current = key;
    filledVersion.current = deal?.version ?? null;
    setName(deal?.name ?? "");
    setCurrency(deal?.currency ?? defaultCurrency);
    setAmount(deal ? toInputValue(deal.amount, deal.currency) : "");
    setExpectedClose(deal?.expectedClose ?? "");
    setNextStep(deal?.nextStep ?? "");
    setStageId(initialStageId ?? stages?.[0]?.id ?? "");
    setCompany(deal?.company ?? null);
    setContact(deal?.primaryContact ?? null);
    resetCustom();
    setError("");
  }, [open, deal, defaultCurrency, initialStageId, stages]);
  // A new deal's starting currency can arrive after the sheet opened (it waits for the business profiles): it's
  // taken until the person picks a currency themselves.
  const currencyPicked = useRef(false);
  useEffect(() => {
    if (!open) currencyPicked.current = false;
    else if (!deal && !currencyPicked.current) setCurrency(defaultCurrency);
  }, [open, deal, defaultCurrency]);
  // Stages that arrive after the sheet opened still give it a starting stage, without touching typed fields.
  useEffect(() => {
    const firstStage = stages?.[0];
    if (open && !stageId && firstStage) setStageId(initialStageId ?? firstStage.id);
  }, [open, stageId, stages, initialStageId]);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) {
      setError("Give the deal a name.");
      return;
    }
    const minor = parseMoney(amount, currency);
    if (minor === null) {
      setError(`Enter the amount in ${currency}, like 48000 or 48,000.50.`);
      return;
    }
    const custom = customForm.changes();
    if ("error" in custom) {
      setError(custom.error);
      return;
    }
    setBusy(true);
    setError("");
    const fields = {
      name: name.trim(),
      // With products the amount and currency are theirs: not sent, so a stale form still saves its other fields.
      ...(fromProducts ? {} : { amount: minor, currency }),
      expectedClose: expectedClose || null,
      nextStep: nextStep.trim(),
      custom: custom.changes,
      // On an edit, a link is sent only when the person changed it: the deal may be linked to another rep's
      // company or contact that is hidden from them (shown as empty), which must not go back as "none".
      ...(linkChanged(deal?.company, deal?.companyHidden, company) ? { companyId: company?.id ?? null } : {}),
      ...(linkChanged(deal?.primaryContact, deal?.primaryContactHidden, contact) ? { primaryContactId: contact?.id ?? null } : {}),
    };
    try {
      const result = deal
        ? await api<{ deal: Deal }>("PATCH", `/api/deals/${deal.id}`, { ...fields, version: filledVersion.current ?? deal.version })
        : await api<{ deal: Deal }>("POST", "/api/deals", { ...fields, stageId: stageId || undefined });
      onSaved(result.deal);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  // A deal with products takes its amount from them, in their currency (mock products, frame 5).
  const productCount = deal?.productCount ?? 0;
  const fromProducts = productCount > 0;
  const productsHintId = useId();
  const enabled = currencies?.enabled ?? [currency];
  // A deal in a currency that has since been turned off still shows it, so the form reads correctly.
  const currencyOptions = enabled.includes(currency) ? enabled : [currency, ...enabled];

  return (
    <Sheet open={open} title={deal ? "Edit deal" : "New deal"} onClose={onClose}>
      <form onSubmit={save}>
        <div className="field-row sheet-rows">
          <label className="dlg-field">
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} autoFocus placeholder="What are you selling, to whom?" />
          </label>
          <label className="dlg-field">
            Amount
            <input className="num" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0" disabled={fromProducts} aria-describedby={fromProducts ? productsHintId : undefined} />
          </label>
          <label className="dlg-field">
            Currency
            <select
              disabled={fromProducts}
              aria-describedby={fromProducts ? productsHintId : undefined}
              value={currency}
              onChange={(e) => {
                currencyPicked.current = true;
                setCurrency(e.target.value);
              }}
            >
              {currencyOptions.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
          {!deal && stages && (
            <label className="dlg-field">
              Stage
              <select value={stageId} onChange={(e) => setStageId(e.target.value)}>
                {stages.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="dlg-field">
            Expected close
            <input type="date" value={expectedClose} onChange={(e) => setExpectedClose(e.target.value)} />
          </label>
          <div className="dlg-field">
            Company
            <CompanyPicker value={company} onChange={setCompany} label="Company" />
          </div>
          <div className="dlg-field">
            Primary contact
            <CompanyPicker kind="contacts" value={contact} onChange={setContact} label="Primary contact" />
          </div>
          <label className="dlg-field">
            Next step
            <input value={nextStep} onChange={(e) => setNextStep(e.target.value)} maxLength={500} placeholder="Optional" />
          </label>
        </div>
        {fromProducts && (
          <p className="hint" id={productsHintId} style={{ margin: "0 0 14px" }}>
            Amount is the total of this deal’s {productCount === 1 ? "product" : `${productCount} products`}. Remove {productCount === 1 ? "it" : "them"} to change the currency.
          </p>
        )}
        <CustomFieldInputs fields={customForm.fields} draft={customForm.draft} onChange={customForm.setDraft} />
        {error && (
          <p className="err" role="alert">
            {error}
          </p>
        )}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit" disabled={busy}>
            {deal ? "Save" : "Create deal"}
          </button>
        </div>
      </form>
    </Sheet>
  );
}

/** Whether the picked link differs from the deal's own. No deal yet (a new one): always send it. */
function linkChanged(original: { id: string } | null | undefined, hidden: boolean | undefined, picked: { id: string } | null): boolean {
  if (original === undefined) return true;
  if (hidden) return picked !== null;
  return (picked?.id ?? null) !== (original?.id ?? null);
}

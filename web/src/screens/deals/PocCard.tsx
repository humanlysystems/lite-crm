import { type FormEvent, useEffect, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { POC_LABEL, type Poc, type PocOutcome, calendarDate, todayYmd } from "../../lib/deals";
import { errorMessage } from "../../lib/errors";
import { type Invoice, invoiceMoney, statusClass, statusLabel } from "../../lib/invoices";
import { parseMoney, toInputValue } from "../../lib/money";
import { Link, navigate } from "../../lib/router";

const OUTCOMES: PocOutcome[] = ["running", "passed", "failed", "extended"];
const STATUS_CLASS: Record<PocOutcome, string> = { running: "working", passed: "passed", failed: "failed", extended: "extended" };

type PocBody = Pick<Poc, "startDate" | "plannedEnd" | "actualEnd" | "outcome" | "criteria" | "notes"> & Partial<Pick<Poc, "feeMinor" | "feeOffDealInvoice">>;

const bodyOf = (poc: Poc): PocBody => ({
  startDate: poc.startDate,
  plannedEnd: poc.plannedEnd,
  actualEnd: poc.actualEnd,
  outcome: poc.outcome,
  criteria: poc.criteria,
  notes: poc.notes,
});

interface PocCardProps {
  dealId: string;
  /** The deal's currency: the fee is charged in it. */
  currency: string;
  poc: Poc | null;
  /** Open and writable: the PoC can be started or changed. Closed deals show it read-only. */
  editable: boolean;
  /** May make invoices (canWriteInvoices) and the deal is open: Create PoC invoice shows, even without CRM write. */
  canInvoice: boolean;
  onSaved: () => void;
}

/** The proof-of-concept card (mock: "Proof of concept"). Each change saves the whole PoC. */
export function PocCard({ dealId, currency, poc, editable, canInvoice, onSaved }: PocCardProps) {
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");

  async function save(next: PocBody) {
    setError("");
    try {
      await api("PUT", `/api/deals/${dealId}/poc`, next);
      onSaved();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  if (!poc) {
    if (!editable) return null;
    return (
      <>
        <button className="btn" type="button" style={{ marginBottom: 24 }} onClick={() => setEditing(true)}>
          Start a proof of concept
        </button>
        <PocForm open={editing} currency={currency} onClose={() => setEditing(false)} onSave={async (b) => (await save(b), setEditing(false))} />
      </>
    );
  }

  const live = poc.outcome === "running" || poc.outcome === "extended";
  const percent = Math.min(100, Math.round((poc.day / Math.max(1, poc.plannedDays)) * 100));
  return (
    <section className="poc" aria-labelledby="poc-title">
      <header>
        <h3 id="poc-title">Proof of concept</h3>
        <span className={`status ${STATUS_CLASS[poc.outcome]}`}>{POC_LABEL[poc.outcome]}</span>
        <span style={{ flex: 1 }} />
        <span className={poc.overdue ? "num" : "muted num"} style={{ fontSize: ".8125rem", color: poc.overdue ? "var(--warn)" : undefined }}>
          {live ? `Day ${poc.day} of ${poc.plannedDays}${poc.overdue ? ", past planned end" : ""}` : `Ran ${poc.day} of ${poc.plannedDays} days`}
        </span>
        {editable && (
          <button className="btn quiet" type="button" onClick={() => setEditing(true)}>
            Edit
          </button>
        )}
      </header>
      <div className="meter" role="progressbar" aria-label="PoC progress" aria-valuemin={0} aria-valuemax={poc.plannedDays} aria-valuenow={poc.day}>
        <span style={{ width: `${percent}%` }} />
      </div>
      <dl className="props poc-dates">
        <dt>Started</dt>
        <dd>{calendarDate(poc.startDate)}</dd>
        <dt>{poc.actualEnd ? "Ended" : "Planned end"}</dt>
        <dd>{calendarDate(poc.actualEnd ?? poc.plannedEnd)}</dd>
        {poc.feeMinor !== null && (
          <>
            <dt>Fee</dt>
            <dd className="num">{invoiceMoney(poc.feeMinor, currency)}</dd>
          </>
        )}
      </dl>
      {poc.feeMinor !== null && <PocFeeLine dealId={dealId} poc={poc} canCreate={canInvoice} onError={setError} />}
      {poc.criteria.length > 0 && (
        <>
          <p className="section-title" style={{ marginBottom: 6 }}>
            Success criteria
          </p>
          <ul className="criteria">
            {poc.criteria.map((c, i) => (
              <li key={i}>
                <label>
                  <input
                    type="checkbox"
                    checked={c.met}
                    disabled={!editable}
                    onChange={() => void save({ ...bodyOf(poc), criteria: poc.criteria.map((x, j) => (j === i ? { ...x, met: !x.met } : x)) })}
                  />
                  {c.text}
                </label>
              </li>
            ))}
          </ul>
        </>
      )}
      {poc.notes && <p className="muted" style={{ fontSize: ".8125rem", whiteSpace: "pre-wrap" }}>{poc.notes}</p>}
      {editable && (
        <div className="poc-actions">
          <span className="muted" style={{ fontSize: ".8125rem" }}>
            Outcome
          </span>
          <div className="seg" role="group" aria-label="PoC outcome">
            {OUTCOMES.map((o) => (
              <button
                key={o}
                type="button"
                aria-pressed={poc.outcome === o}
                onClick={() => {
                  if (o === poc.outcome) return;
                  // Passed or failed ends the PoC today unless it already has an end date.
                  const ends = o === "passed" || o === "failed";
                  void save({ ...bodyOf(poc), outcome: o, actualEnd: ends ? (poc.actualEnd ?? todayYmd()) : null });
                }}
              >
                {POC_LABEL[o]}
              </button>
            ))}
          </div>
        </div>
      )}
      {error && (
        <p className="err" role="alert" style={{ marginTop: 10 }}>
          {error}
        </p>
      )}
      <PocForm open={editing} poc={poc} currency={currency} onClose={() => setEditing(false)} onSave={async (b) => (await save(b), setEditing(false))} />
    </section>
  );
}

/**
 * The fee's state under the PoC's dates (mock poc-invoice, frames 2 and 4): not invoiced yet with Create PoC invoice,
 * or the invoice, its status and Open PoC invoice.
 */
function PocFeeLine({ dealId, poc, canCreate, onError }: { dealId: string; poc: Poc; canCreate: boolean; onError: (message: string) => void }) {
  const [busy, setBusy] = useState(false);
  const offText = poc.feeOffDealInvoice ? " Taken off the deal's invoice when won." : "";
  async function create() {
    setBusy(true);
    onError("");
    try {
      const { invoice } = await api<{ invoice: Invoice }>("POST", "/api/invoices/poc", { dealId });
      navigate(`/invoices/${invoice.id}`);
    } catch (e) {
      onError(errorMessage(e));
      setBusy(false);
    }
  }
  const invoice = poc.invoice;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "0 0 14px" }}>
      <span className="muted" style={{ fontSize: ".8125rem" }}>
        {invoice ? `${invoiceState(invoice)}${offText}` : `Not invoiced yet.${offText}`}
      </span>
      <span style={{ flex: 1 }} />
      {invoice ? (
        <>
          <span className={statusClass({ status: invoice.status, overdue: false })}>{statusLabel({ status: invoice.status, overdue: false, kind: "invoice", deliveryStatus: null })}</span>
          <Link to={`/invoices/${invoice.id}`} className="btn">
            Open PoC invoice
          </Link>
        </>
      ) : (
        canCreate && (
          <button className="btn" type="button" disabled={busy} onClick={() => void create()}>
            Create PoC invoice
          </button>
        )
      )}
    </div>
  );
}

/** "Invoice INV-2026-0041, paid 22 Dec." */
function invoiceState(invoice: NonNullable<Poc["invoice"]>): string {
  if (invoice.status === "draft") return "Draft PoC invoice, not sent yet.";
  if (invoice.status === "awaiting_approval") return "PoC invoice waiting for approval.";
  if (invoice.status === "paid" && invoice.paidAt) return `Invoice ${invoice.number}, paid ${calendarDate(invoice.paidAt)}.`;
  return `Invoice ${invoice.number}, sent.`;
}

interface PocFormProps {
  open: boolean;
  poc?: Poc;
  currency: string;
  onClose: () => void;
  onSave: (body: PocBody) => Promise<void>;
}

function PocForm({ open, poc, currency, onClose, onSave }: PocFormProps) {
  const [paid, setPaid] = useState(false);
  const [fee, setFee] = useState("");
  const [feeOff, setFeeOff] = useState(true);
  const [startDate, setStartDate] = useState("");
  const [plannedEnd, setPlannedEnd] = useState("");
  const [criteria, setCriteria] = useState<{ text: string; met: boolean }[]>([]);
  const [notes, setNotes] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setStartDate(poc?.startDate ?? todayYmd());
    setPlannedEnd(poc?.plannedEnd ?? "");
    setCriteria(poc?.criteria.length ? poc.criteria : [{ text: "", met: false }]);
    setNotes(poc?.notes ?? "");
    setPaid(poc?.feeMinor != null);
    setFee(poc?.feeMinor != null ? toInputValue(poc.feeMinor, currency) : "");
    setFeeOff(poc?.feeOffDealInvoice ?? true);
    setError("");
  }, [open, poc, currency]);

  // Any live PoC invoice bills the fee it was made with, so the fee is fixed from the draft on; the server refuses too.
  const feeLocked = Boolean(poc?.invoice);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!startDate || !plannedEnd) return setError("Pick a start date and a planned end.");
    if (plannedEnd < startDate) return setError("The planned end can't be before the start.");
    const feeMinor = paid ? parseMoney(fee, currency) : null;
    if (paid && !feeMinor) return setError(`Enter the fee in ${currency}.`);
    await onSave({
      ...(feeLocked ? {} : { feeMinor }),
      feeOffDealInvoice: feeOff,
      startDate,
      plannedEnd,
      actualEnd: poc?.actualEnd ?? null,
      outcome: poc?.outcome ?? "running",
      criteria: criteria.filter((c) => c.text.trim()).map((c) => ({ text: c.text.trim(), met: c.met })),
      notes,
    });
  }

  return (
    <Sheet open={open} title={poc ? "Edit proof of concept" : "Start a proof of concept"} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="field-row sheet-rows">
          <label className="dlg-field">
            Start
            <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
          </label>
          <label className="dlg-field">
            Planned end
            <input type="date" value={plannedEnd} onChange={(e) => setPlannedEnd(e.target.value)} />
          </label>
        </div>
        {paid ? (
          <div style={{ marginBottom: 14 }}>
            <label className="check">
              <input type="checkbox" checked disabled={feeLocked} onChange={() => setPaid(false)} /> Paid proof of concept
            </label>
            <div className="field-row sheet-rows" style={{ marginTop: 10 }}>
              <label className="dlg-field">
                Fee in {currency}
                <input className="num" inputMode="decimal" value={fee} disabled={feeLocked} onChange={(e) => setFee(e.target.value)} />
              </label>
            </div>
            <label className="check">
              <input type="checkbox" checked={feeOff} onChange={(e) => setFeeOff(e.target.checked)} /> Take the fee off the deal's invoice
            </label>
            <p className="hint" style={{ margin: "6px 0 0" }}>
              {feeLocked ? "The fee is on its PoC invoice, so it can't change. Delete a draft invoice to change it." : "The fee is invoiced on its own, before the deal is won."}
              {feeOff && " When the deal is won, its invoice takes the fee off the total."}
            </p>
          </div>
        ) : (
          <label className="check" style={{ marginBottom: 14 }}>
            <input type="checkbox" checked={false} onChange={() => setPaid(true)} /> Paid proof of concept
          </label>
        )}
        <div className="dlg-field">
          Success criteria
          <ul className="criteria">
            {criteria.map((c, i) => (
              <li key={i} className="edit">
                <input
                  type="text"
                  aria-label={`Criterion ${i + 1}`}
                  value={c.text}
                  maxLength={300}
                  onChange={(e) => setCriteria(criteria.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))}
                />
                <button className="btn quiet" type="button" aria-label={`Remove criterion ${i + 1}`} onClick={() => setCriteria(criteria.filter((_, j) => j !== i))}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
          <button className="btn quiet" type="button" style={{ justifySelf: "start" }} onClick={() => setCriteria([...criteria, { text: "", met: false }])}>
            Add criterion
          </button>
        </div>
        <label className="dlg-field">
          Notes
          <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={5000} />
        </label>
        {error && (
          <p className="err" role="alert">
            {error}
          </p>
        )}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit">
            {poc ? "Save" : "Start"}
          </button>
        </div>
      </form>
    </Sheet>
  );
}

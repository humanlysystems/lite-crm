import { type FormEvent, useEffect, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { POC_LABEL, type Poc, type PocOutcome, calendarDate, todayYmd } from "../../lib/deals";
import { errorMessage } from "../../lib/errors";

const OUTCOMES: PocOutcome[] = ["running", "passed", "failed", "extended"];
const STATUS_CLASS: Record<PocOutcome, string> = { running: "working", passed: "passed", failed: "failed", extended: "extended" };

type PocBody = Pick<Poc, "startDate" | "plannedEnd" | "actualEnd" | "outcome" | "criteria" | "notes">;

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
  poc: Poc | null;
  /** Open and writable: the PoC can be started or changed. Closed deals show it read-only. */
  editable: boolean;
  onSaved: () => void;
}

/** The proof-of-concept card (mock: "Proof of concept"). Each change saves the whole PoC. */
export function PocCard({ dealId, poc, editable, onSaved }: PocCardProps) {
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
        <PocForm open={editing} onClose={() => setEditing(false)} onSave={async (b) => (await save(b), setEditing(false))} />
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
      </dl>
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
      <PocForm open={editing} poc={poc} onClose={() => setEditing(false)} onSave={async (b) => (await save(b), setEditing(false))} />
    </section>
  );
}

function PocForm({ open, poc, onClose, onSave }: { open: boolean; poc?: Poc; onClose: () => void; onSave: (body: PocBody) => Promise<void> }) {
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
    setError("");
  }, [open, poc]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!startDate || !plannedEnd) return setError("Pick a start date and a planned end.");
    if (plannedEnd < startDate) return setError("The planned end can't be before the start.");
    await onSave({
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

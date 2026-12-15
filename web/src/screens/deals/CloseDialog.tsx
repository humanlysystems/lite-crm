import { type FormEvent, useEffect, useState } from "react";
import { Icon } from "../../components/Icon";
import { Sheet } from "../../components/Sheet";
import { ApiError, api } from "../../lib/api";
import { type CloseReason, type Deal, loadCloseReasons } from "../../lib/deals";
import { errorMessage } from "../../lib/errors";
import { formatMoney, parseMoney } from "../../lib/money";

// The field hints are 12px as the mock writes them (M:968-969). The won legend's hint has no size of its own in the
// mock (M:978), so it takes the legend's 13px (M:279).
const OPTIONAL_HINT_STYLE = { fontSize: ".75rem" } as const;
const LEGEND_OPTIONAL_HINT_STYLE = { fontWeight: 400, fontSize: ".8125rem" } as const;

interface CloseDialogProps {
  deal: Deal;
  outcome: "won" | "lost" | null;
  /** True when the deal page knows a PoC is running or extended. The board learns it from the server's 409. */
  pocLive: boolean;
  onClose: () => void;
  onClosed: (deal: Deal) => void;
}

/**
 * Mark won / Mark lost. Lost needs a reason; won may set the signed value. A live PoC ends with the deal, so
 * the dialog asks how it went (defaulting to Failed for lost and Passed for won).
 */
export function CloseDialog({ deal, outcome, pocLive, onClose, onClosed }: CloseDialogProps) {
  const [reasons, setReasons] = useState<{ won: CloseReason[]; lost: CloseReason[] } | null>(null);
  const [reasonId, setReasonId] = useState("");
  const [note, setNote] = useState("");
  const [lostTo, setLostTo] = useState("");
  const [amount, setAmount] = useState("");
  const [askPoc, setAskPoc] = useState(pocLive);
  const [pocOutcome, setPocOutcome] = useState<"passed" | "failed">("passed");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The mock shows the missing-reason message right under the reasons, apart from other errors.
  const [reasonError, setReasonError] = useState("");

  useEffect(() => {
    if (!outcome) return;
    void loadCloseReasons().then(setReasons, () => setError("Couldn't load the reasons. Close and try again."));
    setReasonId("");
    setReasonError("");
    setNote("");
    setLostTo("");
    // The mock prefills the signed value as it reads elsewhere ("USD 780,000"); parseMoney accepts that form.
    setAmount(formatMoney(deal.amount, deal.currency));
    setAskPoc(pocLive);
    setPocOutcome(outcome === "lost" ? "failed" : "passed");
    setError("");
  }, [outcome, deal, pocLive]);

  if (!outcome) return null;
  const lost = outcome === "lost";
  const list = reasons?.[outcome] ?? [];

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (lost && !reasonId) {
      setReasonError("Choose a reason to mark this deal lost.");
      return;
    }
    setReasonError("");
    // A deal with products is signed at their total, which the server keeps; nothing to send.
    const signed = lost || deal.productCount > 0 ? undefined : parseMoney(amount, deal.currency);
    if (signed === null) {
      setError(`Enter the signed value in ${deal.currency}, like 780000 or 780,000.`);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const body = lost
        ? { version: deal.version, reasonId, note, lostTo, ...(askPoc ? { pocOutcome } : {}) }
        : { version: deal.version, reasonId: reasonId || null, note, amount: signed, ...(askPoc ? { pocOutcome } : {}) };
      const result = await api<{ deal: Deal }>("POST", `/api/deals/${deal.id}/${outcome}`, body);
      onClosed(result.deal);
    } catch (e) {
      if (e instanceof ApiError && e.code === "poc_running") {
        // The board doesn't load PoCs; now we know, ask and let them confirm again.
        setAskPoc(true);
        setError("This deal has a PoC still running. Say how it went, then confirm.");
      } else setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open title={lost ? "Mark as lost" : "Mark as won"} sub={`${deal.name}. ${formatMoney(deal.amount, deal.currency)}.`} onClose={onClose}>
      <form onSubmit={submit}>
        {askPoc && (
          <div className="dlg-warn">
            <Icon name="alert" />
            <div>
              {lost ? (
                <>
                  The PoC is still running. Marking the deal lost also sets the PoC to <b>{pocOutcome === "failed" ? "Failed" : "Passed"}</b>. Change it on the deal
                  first if it passed.
                </>
              ) : (
                // App-only: the mock has no PoC note on Mark won; a won deal's PoC usually passed, so that's the default.
                "The PoC is still running and ends with this deal. How did it go?"
              )}
              <div className="seg" role="group" aria-label="PoC outcome" style={{ marginTop: 8, display: "flex", width: "fit-content" }}>
                {(["passed", "failed"] as const).map((o) => (
                  <button key={o} type="button" aria-pressed={pocOutcome === o} onClick={() => setPocOutcome(o)}>
                    {o === "passed" ? "Passed" : "Failed"}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
        <fieldset className="reasons">
          <legend>
            {lost ? "Why was it lost?" : "Why did we win?"}
            {!lost && (
              <span className="faint" style={LEGEND_OPTIONAL_HINT_STYLE}>
                {" "}
                Optional
              </span>
            )}
          </legend>
          {list.map((r) => (
            <label key={r.id}>
              <input type="radio" name="reason" value={r.id} checked={reasonId === r.id} onChange={() => setReasonId(r.id)} />
              <span>{r.label}</span>
            </label>
          ))}
        </fieldset>
        {lost && (
          <p className="err" aria-live="polite">
            {reasonError}
          </p>
        )}
        {lost ? (
          <label className="dlg-field">
            <span>
              Lost to competitor{" "}
              <span className="faint" style={OPTIONAL_HINT_STYLE}>
                Optional
              </span>
            </span>
            <input value={lostTo} onChange={(e) => setLostTo(e.target.value)} maxLength={200} placeholder="Company name" />
          </label>
        ) : (
          <label className="dlg-field">
            Signed value
            {/* A deal with products is signed at their total; change the products to change it (mock products). */}
            <input className="num" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} disabled={deal.productCount > 0} title={deal.productCount > 0 ? "The total of this deal's products" : undefined} />
          </label>
        )}
        <label className="dlg-field">
          <span>
            Note{" "}
            <span className="faint" style={OPTIONAL_HINT_STYLE}>
              Optional
            </span>
          </span>
          <textarea
            rows={2}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={2000}
            placeholder={lost ? "What would have changed the outcome?" : "Anything worth remembering?"}
          />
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
          <button className={lost ? "btn danger" : "btn primary"} type="submit" disabled={busy}>
            {lost ? "Mark lost" : "Mark won"}
          </button>
        </div>
      </form>
    </Sheet>
  );
}

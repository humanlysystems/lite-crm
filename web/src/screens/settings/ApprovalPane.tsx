import { type FormEvent, useEffect, useState } from "react";
import { api } from "../../lib/api";
import { useCurrencies } from "../../lib/deals";
import { errorMessage } from "../../lib/errors";
import type { ApprovalRule, SealMode } from "../../lib/invoices";
import { parseMoney, toInputValue } from "../../lib/money";

interface Approver {
  id: string;
  name: string;
}

const SEAL_LABELS: Record<SealMode, string> = {
  never: "Never",
  always: "Always, when the person sending may apply it",
  choose: "Let the person sending choose, on each invoice",
};

/**
 * Admin and Accounts: when invoices need approval and who approves, in order (design §7). The seal rule is
 * Admin only, because the seal is part of the business identity.
 */
export function ApprovalPane({ isAdmin }: { isAdmin: boolean }) {
  const currencies = useCurrencies();
  const [rule, setRule] = useState<ApprovalRule | null>(null);
  // Thresholds are edited as text in major units and parsed on save, so half-typed values don't jump.
  const [thresholdText, setThresholdText] = useState<Record<string, string>>({});
  const [approvers, setApprovers] = useState<Approver[]>([]);
  const [seal, setSeal] = useState<{ mode: SealMode; hasSeal: boolean } | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  useEffect(() => {
    Promise.all([
      api<ApprovalRule>("GET", "/api/billing/approval"),
      api<{ approvers: Approver[] }>("GET", "/api/billing/approvers"),
      api<{ mode: SealMode; hasSeal: boolean }>("GET", "/api/billing/seal"),
    ]).then(
      ([r, a, s]) => {
        setRule(r);
        setThresholdText(Object.fromEntries(Object.entries(r.thresholds).map(([code, minor]) => [code, toInputValue(minor, code)])));
        setApprovers(a.approvers);
        setSeal(s);
      },
      (e) => setError(errorMessage(e)),
    );
  }, []);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!rule) return;
    setError("");
    setStatus("");
    const thresholds: Record<string, number> = {};
    for (const [code, text] of Object.entries(thresholdText)) {
      if (text.trim() === "") continue;
      const minor = parseMoney(text, code);
      if (minor === null) return setError(`The ${code} amount isn't a number.`);
      thresholds[code] = minor;
    }
    // Empty steps mean "any approver" on the server, so only steps with people are kept.
    const steps = rule.steps.filter((s) => s.length > 0);
    try {
      const saved = await api<ApprovalRule>("PUT", "/api/billing/approval", { ...rule, thresholds, steps });
      setRule(saved);
      setStatus("Saved.");
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function saveSeal(mode: SealMode) {
    setError("");
    setStatus("");
    try {
      await api("PUT", "/api/billing/seal", { mode });
      setSeal((s) => (s ? { ...s, mode } : s));
      setStatus("Saved.");
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  if (!rule || !seal) return <div className="pane">{error && <p className="err">{error}</p>}</div>;
  const toggle = (step: number, id: string) =>
    setRule({ ...rule, steps: rule.steps.map((s, i) => (i !== step ? s : s.includes(id) ? s.filter((x) => x !== id) : [...s, id])) });

  return (
    <div className="pane">
      <div className="pane-head">
        <h3>Approval and seal</h3>
      </div>
      <p>An invoice that needs approval gets its number and is emailed only when the last step approves. Nobody approves their own invoice.</p>
      <form onSubmit={save} style={{ maxWidth: 520 }}>
        <fieldset className="dlg-field" style={{ border: 0, padding: 0, margin: "0 0 16px" }}>
          <legend style={{ marginBottom: 6 }}>Which invoices need approval</legend>
          {(
            [
              ["off", "None"],
              ["all", "Every invoice and credit note"],
              ["above", "Those over an amount"],
            ] as const
          ).map(([value, label]) => (
            <label className="check-row" key={value}>
              <input type="radio" name="approval-mode" checked={rule.mode === value} onChange={() => setRule({ ...rule, mode: value })} />
              {label}
            </label>
          ))}
        </fieldset>
        {rule.mode === "above" && (
          <div style={{ marginBottom: 16 }}>
            <p className="muted" style={{ fontSize: ".8rem" }}>
              Leave a currency empty and its invoices never need approval.
            </p>
            {(currencies?.enabled ?? Object.keys(thresholdText)).map((code) => (
              <label className="dlg-field" key={code}>
                Over, in {code}
                <input inputMode="decimal" value={thresholdText[code] ?? ""} onChange={(e) => setThresholdText({ ...thresholdText, [code]: e.target.value })} />
              </label>
            ))}
          </div>
        )}
        {rule.mode !== "off" && (
          <div style={{ marginBottom: 16 }}>
            <p className="section-title">Who approves</p>
            {approvers.length === 0 ? (
              <p className="muted">Nobody can approve yet. Give someone the Can approve invoices permission in People.</p>
            ) : (
              <>
                <p className="muted" style={{ fontSize: ".8rem" }}>
                  With no steps, any one approver will do. In a step, everyone ticked must approve before the next step.
                </p>
                {rule.steps.map((step, i) => (
                  <fieldset key={i} aria-label={`Step ${i + 1}`} style={{ border: "1px solid var(--line)", borderRadius: 8, padding: "8px 12px", margin: "0 0 10px" }}>
                    <legend>Step {i + 1}</legend>
                    {approvers.map((a) => (
                      <label className="check-row" key={a.id}>
                        <input type="checkbox" checked={step.includes(a.id)} onChange={() => toggle(i, a.id)} />
                        {a.name}
                      </label>
                    ))}
                    <button className="btn quiet" type="button" onClick={() => setRule({ ...rule, steps: rule.steps.filter((_, j) => j !== i) })}>
                      Remove step
                    </button>
                  </fieldset>
                ))}
                {rule.steps.length < 5 && (
                  <button className="btn quiet" type="button" onClick={() => setRule({ ...rule, steps: [...rule.steps, []] })}>
                    Add a step
                  </button>
                )}
              </>
            )}
          </div>
        )}
        <button className="btn primary" type="submit">
          Save
        </button>
      </form>

      <p className="section-title" style={{ marginTop: 28 }}>
        Company seal on PDFs
      </p>
      {!seal.hasSeal && <p className="muted">Upload a seal image in Business details first.</p>}
      <fieldset style={{ border: 0, padding: 0, margin: 0 }} disabled={!isAdmin} aria-label="Company seal">
        {(Object.keys(SEAL_LABELS) as SealMode[]).map((mode) => (
          <label className="check-row" key={mode}>
            <input type="radio" name="seal-mode" checked={seal.mode === mode} onChange={() => void saveSeal(mode)} />
            {SEAL_LABELS[mode]}
          </label>
        ))}
      </fieldset>
      {!isAdmin && <p className="muted">Only an Admin can change this.</p>}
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

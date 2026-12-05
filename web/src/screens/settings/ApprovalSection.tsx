import { type FormEvent, useEffect, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { useCurrencies } from "../../lib/deals";
import type { ApprovalRule, SealMode } from "../../lib/invoices";
import { formatMoney, parseMoney, toInputValue } from "../../lib/money";
import { SectionTitle, SheetActions } from "./pane-bits";

export interface Approver {
  id: string;
  name: string;
  /** Their main role ("Accounts"), as the paper prints it. */
  role: string;
}

/** "Nadia Saleh (Accounts)", as the mock (M:1894). Admins read as their name alone, like its "Sriram". */
const withRole = (a: Approver) => (a.role && a.role !== "Admin" ? `${a.name} (${a.role})` : a.name);

const MODE_OPTIONS: { mode: ApprovalRule["mode"]; label: string }[] = [
  { mode: "above", label: "Above an amount" },
  { mode: "all", label: "Always" },
  { mode: "off", label: "Never" },
];
const SEAL_OPTIONS: { mode: SealMode; label: string }[] = [
  { mode: "choose", label: "Choose per invoice" },
  { mode: "always", label: "Always" },
  { mode: "never", label: "Never" },
];
const MAX_STEPS = 5;

/** "AED 50,000, USD 15,000", or what an empty list means. */
function thresholdSummary(thresholds: Record<string, number>): string {
  const entries = Object.entries(thresholds);
  return entries.length ? entries.map(([code, minor]) => formatMoney(minor, code)).join(", ") : "None set: no invoice needs approval yet";
}

/** "Nadia Saleh (Accounts), Sriram. Any one of them can approve." or the steps in order. */
function approverSummary(rule: ApprovalRule, approvers: Approver[]): string {
  const name = (id: string) => {
    const approver = approvers.find((a) => a.id === id);
    return approver ? withRole(approver) : "Someone";
  };
  const steps = rule.steps.filter((s) => s.length > 0);
  if (steps.length === 0) {
    if (approvers.length === 0) return "Nobody can approve yet. Give someone the Can approve invoices permission in People.";
    return `${approvers.map(withRole).join(", ")}. Any one of them can approve.`;
  }
  if (steps.length === 1) return `${steps[0]!.map(name).join(", ")}. All of them approve.`;
  return steps.map((s, i) => `Step ${i + 1}: ${s.map(name).join(", ")}`).join("; ");
}

/**
 * Settings › Invoices › "Approval before sending" and "Company seal on invoices" (M:1895-1903). Admin and
 * Manager; only an Admin changes the seal rule (the server checks both). Every control saves at once.
 */
export function ApprovalSection({
  rule,
  approvers,
  seal,
  isAdmin,
  run,
}: {
  rule: ApprovalRule;
  approvers: Approver[];
  seal: { mode: SealMode; hasSeal: boolean };
  isAdmin: boolean;
  run: (action: () => Promise<unknown>) => Promise<boolean>;
}) {
  const [sheet, setSheet] = useState<"amount" | "approvers" | null>(null);
  const saveRule = (patch: Partial<ApprovalRule>) => run(() => api("PUT", "/api/billing/approval", { ...rule, ...patch }));
  // The paper prints the approver's role after the name (render.ts approvalBlock): "Approved by Nadia Saleh, Accounts".
  const printSample = approvers[0] ? `"Approved by ${[approvers[0].name, approvers[0].role].filter(Boolean).join(", ")}"` : "Approved by, with the approver's name";

  return (
    <>
      <SectionTitle>Approval before sending</SectionTitle>
      <div className="list gap">
        <div className="item">
          <span className="grow">
            <b>Invoices need approval</b>
            <span>An approver checks the invoice before it reaches the customer</span>
          </span>
          <select className="inline" aria-label="Invoices need approval" value={rule.mode} onChange={(e) => void saveRule({ mode: e.target.value as ApprovalRule["mode"] })}>
            {MODE_OPTIONS.map((o) => (
              <option key={o.mode} value={o.mode}>
                {o.label}
              </option>
            ))}
          </select>
        </div>
        {rule.mode === "above" && (
          <div className="item">
            <span className="grow">
              <b>Amount</b>
              <span>Set per currency, never converted</span>
            </span>
            <span className="num muted" style={{ fontSize: ".8125rem" }}>
              {thresholdSummary(rule.thresholds)}
            </span>
            <button className="btn quiet" type="button" aria-label="Change amount" onClick={() => setSheet("amount")}>
              Change
            </button>
          </div>
        )}
        {rule.mode !== "off" && (
          <div className="item">
            <span className="grow">
              <b>Approvers</b>
              <span>{approverSummary(rule, approvers)}</span>
            </span>
            <button className="btn quiet" type="button" aria-label="Change approvers" onClick={() => setSheet("approvers")}>
              Change
            </button>
          </div>
        )}
        <label className="item">
          <span className="grow">
            <b>Print approver name on invoice</b>
            <span>{printSample}</span>
          </span>
          <input
            type="checkbox"
            className="switch"
            aria-label="Print approver name"
            checked={rule.printApproverName ?? true}
            onChange={(e) => void saveRule({ printApproverName: e.target.checked })}
          />
        </label>
      </div>

      <SectionTitle>Company seal on invoices</SectionTitle>
      <div className="list gap">
        <div className="item">
          <span className="grow">
            <b>When to apply it</b>
            <span>
              Added at approval, by someone allowed to apply it.
              {!seal.hasSeal && " Upload the company seal in Business profile first."}
              {!isAdmin && " Only an Admin can change this."}
            </span>
          </span>
          <select className="inline" aria-label="When to apply the seal" value={seal.mode} disabled={!isAdmin} onChange={(e) => void run(() => api("PUT", "/api/billing/seal", { mode: e.target.value }))}>
            {SEAL_OPTIONS.map((o) => (
              <option key={o.mode} value={o.mode}>
                {o.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <AmountSheet open={sheet === "amount"} thresholds={rule.thresholds} onClose={() => setSheet(null)} onSave={(thresholds) => saveRule({ thresholds })} />
      <ApproversSheet open={sheet === "approvers"} steps={rule.steps} approvers={approvers} onClose={() => setSheet(null)} onSave={(steps) => saveRule({ steps })} />
    </>
  );
}

function AmountSheet({
  open,
  thresholds,
  onClose,
  onSave,
}: {
  open: boolean;
  thresholds: Record<string, number>;
  onClose: () => void;
  onSave: (thresholds: Record<string, number>) => Promise<boolean>;
}) {
  const currencies = useCurrencies();
  // Edited as text in major units and parsed on save, so half-typed values don't jump.
  const [text, setText] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState("");
  useEffect(() => {
    if (!open) return;
    setText(Object.fromEntries(Object.entries(thresholds).map(([code, minor]) => [code, toInputValue(minor, code)])));
    setProblem("");
  }, [open, thresholds]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const parsed: Record<string, number> = {};
    for (const [code, value] of Object.entries(text)) {
      if (value.trim() === "") continue;
      const minor = parseMoney(value, code);
      if (minor === null) return setProblem(`The ${code} amount isn't a number.`);
      parsed[code] = minor;
    }
    if (await onSave(parsed)) onClose();
  }

  const codes = [...new Set([...(currencies?.enabled ?? []), ...Object.keys(thresholds)])];
  return (
    <Sheet open={open} title="Approval amount" sub="Invoices over the amount in their currency need approval. Leave a currency empty and its invoices never do." onClose={onClose}>
      <form onSubmit={submit}>
        {codes.map((code) => (
          <label className="dlg-field" key={code}>
            Over, in {code}
            <input inputMode="decimal" className="num" value={text[code] ?? ""} onChange={(e) => setText({ ...text, [code]: e.target.value })} />
          </label>
        ))}
        {problem && <p className="err">{problem}</p>}
        <SheetActions submitLabel="Save amount" onCancel={onClose} />
      </form>
    </Sheet>
  );
}

function ApproversSheet({
  open,
  steps,
  approvers,
  onClose,
  onSave,
}: {
  open: boolean;
  steps: string[][];
  approvers: Approver[];
  onClose: () => void;
  onSave: (steps: string[][]) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<string[][]>(steps);
  useEffect(() => {
    if (open) setDraft(steps);
  }, [open, steps]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    // Empty steps mean "any approver" on the server, so only steps with people are kept.
    if (await onSave(draft.filter((s) => s.length > 0))) onClose();
  }

  const toggle = (step: number, id: string) => setDraft(draft.map((s, i) => (i !== step ? s : s.includes(id) ? s.filter((x) => x !== id) : [...s, id])));

  return (
    <Sheet open={open} title="Approvers" sub="With no steps, any one approver will do. In a step, everyone ticked must approve before the next step. Nobody approves their own invoice." onClose={onClose}>
      <form onSubmit={submit}>
        {approvers.length === 0 && <p className="muted">Nobody can approve yet. Give someone the Can approve invoices permission in People.</p>}
        {approvers.length > 0 &&
          draft.map((step, i) => (
            <fieldset key={i} className="dlg-field plain" aria-label={`Step ${i + 1}`}>
              <legend>Step {i + 1}</legend>
              {approvers.map((a) => (
                <label className="check-row" key={a.id}>
                  <input type="checkbox" checked={step.includes(a.id)} onChange={() => toggle(i, a.id)} />
                  {a.name}
                </label>
              ))}
              <button className="btn quiet" type="button" style={{ justifySelf: "start" }} onClick={() => setDraft(draft.filter((_, j) => j !== i))}>
                Remove step
              </button>
            </fieldset>
          ))}
        {approvers.length > 0 && draft.length < MAX_STEPS && (
          <p style={{ margin: "0 0 14px" }}>
            <button className="btn quiet" type="button" onClick={() => setDraft([...draft, []])}>
              Add a step
            </button>
          </p>
        )}
        <SheetActions submitLabel="Save approvers" onCancel={onClose} />
      </form>
    </Sheet>
  );
}

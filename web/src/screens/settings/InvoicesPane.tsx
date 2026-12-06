import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api";
import type { ApprovalRule, InvoiceTemplate, SealMode, TaxRate } from "../../lib/invoices";
import { type Me, hasAnyRole } from "../../lib/types";
import { type Approver, ApprovalSection } from "./ApprovalSection";
import { InvoiceTemplatesSection } from "./InvoiceTemplatesSection";
import { TaxRatesSection } from "./TaxRatesSection";
import { PaneHead, type PaneRun, useLoadOnOpen, usePaneActions } from "./pane-bits";

interface Numbering {
  prefix: string;
  creditPrefix: string;
  termsDays: number;
  nextNumber: number;
  nextCreditNumber: number;
}

interface BillingSetup {
  numbering: Numbering;
  templates: InvoiceTemplate[];
  taxRates: TaxRate[];
  taxPreset: "uae" | "india" | "uk" | "none" | null;
}

interface ApprovalSetup {
  rule: ApprovalRule;
  approvers: Approver[];
  seal: { mode: SealMode; hasSeal: boolean };
}

/** "INV-" and 7 → "INV-0007", the same padding the Worker uses (formatNumber in src/invoices/billing-settings.ts). */
const formatNumber = (prefix: string, n: number) => `${prefix}${String(n).padStart(4, "0")}`;

/**
 * "INV-2026-0042" → prefix "INV-2026-" and 42. The trailing digits are the number; when the text still starts
 * with the current prefix, that prefix is kept, so a prefix that ends in a digit isn't eaten. null: no number.
 */
export function parseNumbered(text: string, currentPrefix: string): { prefix: string; next: number } | null {
  const trimmed = text.trim();
  if (currentPrefix && trimmed.startsWith(currentPrefix) && /^\d+$/.test(trimmed.slice(currentPrefix.length))) {
    return { prefix: currentPrefix, next: Number(trimmed.slice(currentPrefix.length)) };
  }
  const match = trimmed.match(/^(.*?)(\d+)$/);
  return match ? { prefix: match[1]!, next: Number(match[2]) } : null;
}

const termsText = (days: number) => `${days} ${days === 1 ? "day" : "days"} after issue`;

async function loadBillingSetup(): Promise<BillingSetup> {
  const [numbering, templates, rates] = await Promise.all([
    api<Numbering>("GET", "/api/billing/numbering"),
    api<{ templates: InvoiceTemplate[] }>("GET", "/api/billing/templates"),
    api<{ taxRates: TaxRate[]; preset?: BillingSetup["taxPreset"] }>("GET", "/api/billing/tax-rates"),
  ]);
  return { numbering, templates: templates.templates, taxRates: rates.taxRates, taxPreset: rates.preset ?? null };
}

async function loadApprovalSetup(): Promise<ApprovalSetup> {
  const [rule, approvers, seal] = await Promise.all([
    api<ApprovalRule>("GET", "/api/billing/approval"),
    api<{ approvers: Approver[] }>("GET", "/api/billing/approvers"),
    api<ApprovalSetup["seal"]>("GET", "/api/billing/seal"),
  ]);
  return { rule, approvers: approvers.approvers, seal };
}

export type InvoicesTab = "numbering" | "templates" | "tax-rates" | "approval";

/**
 * Settings › Invoices (M:1872-1903), one tab per section: Numbering, Templates and Tax rates for Admin and
 * Accounts; Approval (and the seal rule) for Admin and Manager. The shell only offers the tabs a person can
 * open; the server checks every call.
 */
export function InvoicesPane({ me, tab }: { me: Me; tab: InvoicesTab }) {
  const managesBilling = hasAnyRole(me.user, "admin", "accounts");
  const setsApproval = hasAnyRole(me.user, "admin", "manager");
  const [billing, setBilling] = useState<BillingSetup | null>(null);
  const [approval, setApproval] = useState<ApprovalSetup | null>(null);

  const load = useCallback(async () => {
    const [b, a] = await Promise.all([managesBilling ? loadBillingSetup() : null, setsApproval ? loadApprovalSetup() : null]);
    setBilling(b);
    setApproval(a);
  }, [managesBilling, setsApproval]);
  const { run, errorNote } = usePaneActions(load);
  useLoadOnOpen(run);

  const ready = (!managesBilling || billing) && (!setsApproval || approval);
  if (!ready) {
    return (
      <div className="pane">
        <PaneHead />
        {errorNote}
      </div>
    );
  }

  return (
    <div className="pane">
      {/* Tax rates draws its own head, with its Add rate beside the title. */}
      {tab !== "tax-rates" && <PaneHead />}
      {tab === "numbering" && (
        <p>Numbers are given when an invoice is sent, one after another with no gaps. A sent invoice can't be edited; issue a credit note instead.</p>
      )}
      {tab !== "tax-rates" && errorNote}
      {billing && tab === "numbering" && <NumberingRows numbering={billing.numbering} run={run} />}
      {billing && tab === "templates" && <InvoiceTemplatesSection templates={billing.templates} run={run} />}
      {billing && tab === "tax-rates" && <TaxRatesSection rates={billing.taxRates} preset={billing.taxPreset} run={run} errorNote={errorNote} />}
      {approval && tab === "approval" && (
        <ApprovalSection rule={approval.rule} approvers={approval.approvers} seal={approval.seal} isAdmin={hasAnyRole(me.user, "admin")} run={run} />
      )}
    </div>
  );
}

/** Three field rows that save when left (M:1874-1878). Numbers only go up; the server refuses going back. */
function NumberingRows({ numbering, run }: { numbering: Numbering; run: PaneRun }) {
  const [invoiceText, setInvoiceText] = useState("");
  const [creditText, setCreditText] = useState("");
  const [termsInput, setTermsInput] = useState("");
  const [problem, setProblem] = useState("");

  useEffect(() => {
    setInvoiceText(formatNumber(numbering.prefix, numbering.nextNumber));
    setCreditText(formatNumber(numbering.creditPrefix, numbering.nextCreditNumber));
    setTermsInput(termsText(numbering.termsDays));
  }, [numbering]);

  function saveIfChanged() {
    const invoice = parseNumbered(invoiceText, numbering.prefix);
    const credit = parseNumbered(creditText, numbering.creditPrefix);
    const days = Number(termsInput.match(/\d+/)?.[0] ?? Number.NaN);
    if (!invoice || !credit) return setProblem("End the number with digits, like INV-2026-0042.");
    if (!Number.isInteger(days) || days > 365) return setProblem("Payment due is a number of days, up to 365.");
    setProblem("");
    const next = { prefix: invoice.prefix, nextNumber: invoice.next, creditPrefix: credit.prefix, nextCreditNumber: credit.next, termsDays: days };
    const unchanged = (Object.keys(next) as (keyof Numbering)[]).every((k) => next[k] === numbering[k]);
    if (unchanged) {
      // Tidy what was typed ("30" → "30 days after issue") without a save.
      setTermsInput(termsText(days));
      return;
    }
    void run(() => api("PUT", "/api/billing/numbering", next));
  }

  const commitProps = { onBlur: saveIfChanged, onKeyDown: (e: { key: string }) => e.key === "Enter" && saveIfChanged() };
  return (
    <>
      <div className="field-row" style={problem ? { marginBottom: 8 } : undefined}>
        <label htmlFor="iv-next">Next invoice number</label>
        <input id="iv-next" className="num" value={invoiceText} maxLength={40} onChange={(e) => setInvoiceText(e.target.value)} {...commitProps} />
        <label htmlFor="iv-credit">Next credit note number</label>
        <input id="iv-credit" className="num" value={creditText} maxLength={40} onChange={(e) => setCreditText(e.target.value)} {...commitProps} />
        <label htmlFor="iv-terms">Payment due</label>
        <input id="iv-terms" value={termsInput} maxLength={40} onChange={(e) => setTermsInput(e.target.value)} {...commitProps} />
      </div>
      {problem && (
        <p className="err" role="alert" style={{ margin: "0 0 22px" }}>
          {problem}
        </p>
      )}
    </>
  );
}

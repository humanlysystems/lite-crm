import { useCallback, useState } from "react";
import { api } from "../../lib/api";
import type { ApprovalRule, InvoiceTemplate, SealMode, TaxRate } from "../../lib/invoices";
import { type Me, hasAnyRole } from "../../lib/types";
import { type Approver, ApprovalSection } from "./ApprovalSection";
import { InvoiceTemplatesSection } from "./InvoiceTemplatesSection";
import { TaxRatesSection } from "./TaxRatesSection";
import { PaneHead, useLoadOnOpen, usePaneActions } from "./pane-bits";

interface BillingSetup {
  templates: InvoiceTemplate[];
  taxRates: TaxRate[];
  taxPreset: "uae" | "india" | "uk" | "none" | null;
}

interface ApprovalSetup {
  rule: ApprovalRule;
  approvers: Approver[];
  seal: { mode: SealMode; hasSeal: boolean };
}

async function loadBillingSetup(): Promise<BillingSetup> {
  const [templates, rates] = await Promise.all([
    api<{ templates: InvoiceTemplate[] }>("GET", "/api/billing/templates"),
    api<{ taxRates: TaxRate[]; preset?: BillingSetup["taxPreset"] }>("GET", "/api/billing/tax-rates"),
  ]);
  return {
    templates: templates.templates,
    taxRates: rates.taxRates,
    taxPreset: rates.preset ?? null,
  };
}

async function loadApprovalSetup(): Promise<ApprovalSetup> {
  const [rule, approvers, seal] = await Promise.all([
    api<ApprovalRule>("GET", "/api/billing/approval"),
    api<{ approvers: Approver[] }>("GET", "/api/billing/approvers"),
    api<ApprovalSetup["seal"]>("GET", "/api/billing/seal"),
  ]);
  return { rule, approvers: approvers.approvers, seal };
}

export type InvoicesTab = "templates" | "tax-rates" | "approval";

/**
 * Settings › Invoices (M:1872-1903), one tab per section: Templates and Tax rates for Admin and Accounts;
 * Approval (and the seal rule) for Admin and Manager. Numbering is per business profile (its Invoice numbers tab). The shell only offers the tabs a person can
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
      {tab !== "tax-rates" && errorNote}
      {billing && tab === "templates" && <InvoiceTemplatesSection templates={billing.templates} run={run} />}
      {billing && tab === "tax-rates" && <TaxRatesSection rates={billing.taxRates} preset={billing.taxPreset} run={run} errorNote={errorNote} />}
      {approval && tab === "approval" && (
        <ApprovalSection rule={approval.rule} approvers={approval.approvers} seal={approval.seal} isAdmin={hasAnyRole(me.user, "admin")} myId={me.user.id} run={run} />
      )}
    </div>
  );
}

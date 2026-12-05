import { Fragment, useEffect } from "react";
import { Link, navigate } from "../../lib/router";
import type { Me, Role } from "../../lib/types";
import { ApiKeysPane } from "./ApiKeysPane";
import { BusinessPane } from "./BusinessPane";
import { InvoiceTemplatesPane } from "./InvoiceTemplatesPane";
import { NumberingPane } from "./NumberingPane";
import { ApprovalPane } from "./ApprovalPane";
import { DocumentTemplatesPane } from "./DocumentTemplatesPane";
import { PaymentDetailsPane } from "./PaymentDetailsPane";
import { TaxPane } from "./TaxPane";
import { AuditPane } from "./AuditPane";
import { CloseReasonsPane } from "./CloseReasonsPane";
import { DataPane } from "./DataPane";
import { GeneralPane } from "./GeneralPane";
import { LegalPane } from "./LegalPane";
import { CurrenciesPane } from "./CurrenciesPane";
import { EmailIntakePane } from "./EmailIntakePane";
import { PeoplePane } from "./PeoplePane";
import { ProfilePane } from "./ProfilePane";
import { SecurityPane } from "./SecurityPane";
import { SitesPane } from "./SitesPane";
import { StagesPane } from "./StagesPane";
import { WebhooksPane } from "./WebhooksPane";

interface PaneLink {
  path: string;
  label: string;
  /** Who sees the pane (design §4). The server checks the same roles on every call the pane makes. */
  roles: Role[] | "all";
  /** Heading the link sits under in the nav, as in the mock. */
  group: "Workspace" | "Lead capture" | "Billing" | "Documents" | "Data";
}

const ADMIN: Role[] = ["admin"];
const WRITERS: Role[] = ["admin", "manager", "sales"];
const BILLING: Role[] = ["admin", "accounts"];
/** Approval rules and document templates (which carry approval routes): kept from the people they apply to. */
const APPROVAL_SETUP: Role[] = ["admin", "manager"];

// Plan 10: Documents (templates) for the roles that edit them.
const PANES: PaneLink[] = [
  { path: "/settings/profile", label: "Your profile", roles: "all", group: "Workspace" },
  { path: "/settings/general", label: "General", roles: ADMIN, group: "Workspace" },
  { path: "/settings/security", label: "Security", roles: ADMIN, group: "Workspace" },
  { path: "/settings/currencies", label: "Currencies", roles: ADMIN, group: "Workspace" },
  { path: "/settings/stages", label: "Pipeline stages", roles: ADMIN, group: "Workspace" },
  { path: "/settings/close-reasons", label: "Close reasons", roles: ADMIN, group: "Workspace" },
  { path: "/settings/people", label: "People", roles: ADMIN, group: "Workspace" },
  { path: "/settings/legal", label: "Privacy and terms", roles: ADMIN, group: "Workspace" },
  { path: "/settings/sites", label: "Websites and forms", roles: ADMIN, group: "Lead capture" },
  { path: "/settings/api-keys", label: "API keys", roles: ADMIN, group: "Lead capture" },
  { path: "/settings/webhooks", label: "Webhooks", roles: ADMIN, group: "Lead capture" },
  { path: "/settings/email", label: "Email to lead", roles: ADMIN, group: "Lead capture" },
  { path: "/settings/business", label: "Business details", roles: ADMIN, group: "Billing" },
  { path: "/settings/tax", label: "Tax", roles: BILLING, group: "Billing" },
  { path: "/settings/payment-details", label: "Payment details", roles: BILLING, group: "Billing" },
  { path: "/settings/invoice-templates", label: "Invoice templates", roles: BILLING, group: "Billing" },
  { path: "/settings/numbering", label: "Invoice numbering", roles: BILLING, group: "Billing" },
  { path: "/settings/approval", label: "Approval and seal", roles: APPROVAL_SETUP, group: "Billing" },
  { path: "/settings/documents", label: "Document templates", roles: APPROVAL_SETUP, group: "Documents" },
  { path: "/settings/data", label: "Import and export", roles: WRITERS, group: "Data" },
  { path: "/settings/audit", label: "Audit log", roles: ADMIN, group: "Data" },
];

export function Settings({ me, path, onCompanySaved }: { me: Me; path: string; onCompanySaved?: (name: string) => void }) {
  const visible = PANES.filter((p) => p.roles === "all" || me.user.roles.some((r) => p.roles.includes(r)));
  const pane = visible.find((p) => p.path === path);
  const groups = new Set(visible.map((p) => p.group)).size;

  useEffect(() => {
    // /settings, or a pane this role can't open, goes to the first pane they can.
    if (!pane) navigate(visible[0]!.path, { replace: true });
  }, [pane, visible]);

  return (
    <>
      <div className="toolbar">
        <h2>Settings</h2>
      </div>
      <div className="content">
        <div className="settings">
          <nav aria-label="Settings">
            {visible.map((p, i) => (
              <Fragment key={p.path}>
                {/* A group heading only when there's more than one group to tell apart. */}
                {groups > 1 && p.group !== visible[i - 1]?.group && <div className="group">{p.group}</div>}
                <Link to={p.path} aria-current={p.path === path ? "page" : undefined}>
                  {p.label}
                </Link>
              </Fragment>
            ))}
          </nav>
          <div>
            {pane?.path === "/settings/profile" && <ProfilePane me={me} />}
            {pane?.path === "/settings/general" && <GeneralPane onCompanySaved={onCompanySaved} />}
            {pane?.path === "/settings/security" && <SecurityPane />}
            {pane?.path === "/settings/currencies" && <CurrenciesPane />}
            {pane?.path === "/settings/close-reasons" && <CloseReasonsPane />}
            {pane?.path === "/settings/legal" && <LegalPane />}
            {pane?.path === "/settings/business" && <BusinessPane />}
            {pane?.path === "/settings/tax" && <TaxPane />}
            {pane?.path === "/settings/payment-details" && <PaymentDetailsPane />}
            {pane?.path === "/settings/invoice-templates" && <InvoiceTemplatesPane />}
            {pane?.path === "/settings/numbering" && <NumberingPane />}
        {pane?.path === "/settings/approval" && <ApprovalPane isAdmin={me.user.role === "admin"} />}
        {pane?.path === "/settings/documents" && <DocumentTemplatesPane />}
            {pane?.path === "/settings/data" && <DataPane />}
            {pane?.path === "/settings/audit" && <AuditPane />}
            {pane?.path === "/settings/stages" && <StagesPane />}
            {pane?.path === "/settings/people" && <PeoplePane me={me} />}
            {pane?.path === "/settings/sites" && <SitesPane />}
            {pane?.path === "/settings/api-keys" && <ApiKeysPane />}
            {pane?.path === "/settings/webhooks" && <WebhooksPane />}
            {pane?.path === "/settings/email" && <EmailIntakePane />}
          </div>
        </div>
      </div>
    </>
  );
}

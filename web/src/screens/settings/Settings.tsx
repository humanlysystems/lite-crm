import { Fragment, useEffect } from "react";
import { Link, navigate } from "../../lib/router";
import type { Me, Role } from "../../lib/types";
import { ApiKeysPane } from "./ApiKeysPane";
import { AuditPane } from "./AuditPane";
import { BusinessPane } from "./BusinessPane";
import { CurrenciesPane } from "./CurrenciesPane";
import { DataPane } from "./DataPane";
import { DocumentTemplatesPane } from "./DocumentTemplatesPane";
import { EmailIntakePane } from "./EmailIntakePane";
import { GeneralPane } from "./GeneralPane";
import { InvoicesPane } from "./InvoicesPane";
import { PaymentMethodsPane } from "./PaymentMethodsPane";
import { PeoplePane } from "./PeoplePane";
import { ProfilePane } from "./ProfilePane";
import { SitesPane } from "./SitesPane";
import { StagesPane } from "./StagesPane";
import { WebhooksPane } from "./WebhooksPane";

type NavGroup = "Workspace" | "Lead capture" | "Billing and documents";

interface PaneRoute {
  path: string;
  label: string;
  /** Who can open the pane (design §4). The server checks the same roles on every call the pane makes. */
  roles: Role[] | "all";
  /** Heading the link sits under in the nav, as in the mock. Absent: the pane has a route but no nav link. */
  group?: NavGroup;
}

const ADMIN: Role[] = ["admin"];
const WRITERS: Role[] = ["admin", "manager", "sales"];
/** Business profile: Admins change it; Accounts open it for the tax and company IDs they manage. */
const BUSINESS_READERS: Role[] = ["admin", "accounts"];
const BILLING: Role[] = ["admin", "accounts"];
/** Invoices holds numbering, templates and tax (Admin, Accounts) and approval and the seal (Admin, Manager). */
const INVOICE_SETUP: Role[] = ["admin", "accounts", "manager"];
/** Document templates carry approval routes, so they're kept from the people those routes apply to. */
const APPROVAL_SETUP: Role[] = ["admin", "manager"];

// Nav exactly as the mock (M:869-885). The routes without a group are app-only pages the mock has no link
// for: Your profile opens from the sidebar, the audit log from General, import from Leads › Import CSV.
const PANES: PaneRoute[] = [
  { path: "/settings/general", label: "General", roles: ADMIN, group: "Workspace" },
  { path: "/settings/currencies", label: "Currencies", roles: ADMIN, group: "Workspace" },
  { path: "/settings/stages", label: "Pipeline stages", roles: ADMIN, group: "Workspace" },
  { path: "/settings/people", label: "People", roles: ADMIN, group: "Workspace" },
  { path: "/settings/sites", label: "Websites and forms", roles: ADMIN, group: "Lead capture" },
  { path: "/settings/api-keys", label: "API keys", roles: ADMIN, group: "Lead capture" },
  { path: "/settings/webhooks", label: "Webhooks", roles: ADMIN, group: "Lead capture" },
  { path: "/settings/email", label: "Email to lead", roles: ADMIN, group: "Lead capture" },
  { path: "/settings/business", label: "Business profile", roles: BUSINESS_READERS, group: "Billing and documents" },
  { path: "/settings/invoices", label: "Invoices", roles: INVOICE_SETUP, group: "Billing and documents" },
  { path: "/settings/payment-methods", label: "Payment methods", roles: BILLING, group: "Billing and documents" },
  { path: "/settings/documents", label: "Document templates", roles: APPROVAL_SETUP, group: "Billing and documents" },
  { path: "/settings/profile", label: "Your profile", roles: "all" },
  { path: "/settings/data", label: "Import and export", roles: WRITERS },
  { path: "/settings/audit", label: "Audit log", roles: ADMIN },
];

/** Panes that moved when Settings followed the mock. Old links and bookmarks land on the new home. */
const MOVED: Record<string, string> = {
  "/settings/security": "/settings/people",
  "/settings/close-reasons": "/settings/stages",
  "/settings/legal": "/settings/general",
  "/settings/tax": "/settings/invoices",
  "/settings/invoice-templates": "/settings/invoices",
  "/settings/numbering": "/settings/invoices",
  "/settings/approval": "/settings/invoices",
  "/settings/payment-details": "/settings/payment-methods",
};

const canOpen = (me: Me, pane: PaneRoute) => pane.roles === "all" || me.user.roles.some((r) => pane.roles.includes(r));

export function Settings({ me, path, onCompanySaved }: { me: Me; path: string; onCompanySaved?: (name: string) => void }) {
  const openable = PANES.filter((p) => canOpen(me, p));
  const nav = openable.filter((p) => p.group);
  const pane = openable.find((p) => p.path === path);
  const groupCount = new Set(nav.map((p) => p.group)).size;

  useEffect(() => {
    if (pane) return;
    // A moved pane goes to its new home; /settings, or a pane this role can't open, to the first one they can.
    const moved = MOVED[path];
    const fallback = (nav[0] ?? openable[0])!.path;
    navigate(moved && openable.some((p) => p.path === moved) ? moved : fallback, { replace: true });
  }, [pane, path, nav, openable]);

  return (
    <>
      <div className="toolbar">
        <h2>Settings</h2>
      </div>
      <div className="content">
        <div className={nav.length > 0 ? "settings" : "settings no-nav"}>
          {/* People with no settings of their own (Sales, Viewers) get their profile without an empty nav. */}
          {nav.length > 0 && (
            <nav aria-label="Settings">
              {nav.map((p, i) => (
                <Fragment key={p.path}>
                  {groupCount > 1 && p.group !== nav[i - 1]?.group && <div className="group">{p.group}</div>}
                  <Link to={p.path} aria-current={p.path === path ? "page" : undefined}>
                    {p.label}
                  </Link>
                </Fragment>
              ))}
            </nav>
          )}
          <div>
            <PaneFor path={pane?.path} me={me} onCompanySaved={onCompanySaved} />
          </div>
        </div>
      </div>
    </>
  );
}

function PaneFor({ path, me, onCompanySaved }: { path: string | undefined; me: Me; onCompanySaved?: (name: string) => void }) {
  switch (path) {
    case "/settings/general":
      return <GeneralPane onCompanySaved={onCompanySaved} />;
    case "/settings/currencies":
      return <CurrenciesPane />;
    case "/settings/stages":
      return <StagesPane />;
    case "/settings/people":
      return <PeoplePane me={me} />;
    case "/settings/sites":
      return <SitesPane />;
    case "/settings/api-keys":
      return <ApiKeysPane />;
    case "/settings/webhooks":
      return <WebhooksPane />;
    case "/settings/email":
      return <EmailIntakePane />;
    case "/settings/business":
      return <BusinessPane me={me} />;
    case "/settings/invoices":
      return <InvoicesPane me={me} />;
    case "/settings/payment-methods":
      return <PaymentMethodsPane />;
    case "/settings/documents":
      return <DocumentTemplatesPane />;
    case "/settings/profile":
      return <ProfilePane me={me} />;
    case "/settings/data":
      return <DataPane />;
    case "/settings/audit":
      return <AuditPane />;
    default:
      return null;
  }
}

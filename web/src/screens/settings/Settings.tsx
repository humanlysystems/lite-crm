import { Fragment, type ReactNode, useEffect, useLayoutEffect, useMemo } from "react";
import { SaveTrackerContext, useSaveState, useTrackerValue } from "../../components/SaveStatus";
import { Link, navigate } from "../../lib/router";
import type { Me, MeChange, Role } from "../../lib/types";
import { ApiKeysPane } from "./ApiKeysPane";
import { AuditPane } from "./AuditPane";
import { BusinessProfilesPane } from "./BusinessProfilesPane";
import { ProductsPane } from "./ProductsPane";
import { EmailSyncPane } from "./EmailSyncPane";
import { EmailTemplatesPane } from "./EmailTemplatesPane";
import { CurrenciesPane } from "./CurrenciesPane";
import { BackupsPane } from "./BackupsPane";
import { type DataTab, DataPane } from "./DataPane";
import { DocumentTemplatesPane } from "./DocumentTemplatesPane";
import { EmailIntakePane } from "./EmailIntakePane";
import { RegionalTab, VisibilityTab } from "./GeneralPane";
import { type InvoicesTab, InvoicesPane } from "./InvoicesPane";
import { PaymentMethodsPane } from "./PaymentMethodsPane";
import { type PeopleTab, PeoplePane } from "./PeoplePane";
import { type ProfileTab, ProfilePane } from "./ProfilePane";
import { LegalTab, SessionLimitsTab, SigningInTab } from "./SecurityPane";
import { type SitesTab, SitesPane } from "./SitesPane";
import { CustomFieldsPane } from "./CustomFieldsPane";
import { type StagesTab, StagesPane } from "./StagesPane";
import { type WebhooksTab, WebhooksPane } from "./WebhooksPane";
import { type SettingsPageInfo, SettingsPageContext } from "./pane-bits";

// Settings as the approved settings-regroup mock: a rail of groups and pages, and on each page a row of tabs,
// every tab with its own URL (/settings/security/sessions). Your profile is pinned under the rail's rule.

type NavGroup = "Workspace" | "Lead capture" | "Billing and documents" | "Data";

const ADMIN: Role[] = ["admin"];
const WRITERS: Role[] = ["admin", "manager", "sales"];
/** Business profile: Admins change it; Accounts open it for the tax and company IDs they manage. */
const BUSINESS_READERS: Role[] = ["admin", "accounts"];
/** Templates, tax rates and online payment: Admin and Accounts. */
const BILLING: Role[] = ["admin", "accounts"];
/** Document templates (they carry approval routes): Admin and Manager. Invoice approval and the seal rule: Admin only. */
const APPROVAL_SETUP: Role[] = ["admin", "manager"];

interface BodyProps {
  me: Me;
  /** The open tab's slug ("" on a page with one tab). */
  tab: string;
  /** On a page with pages under it (Business profiles): the rest of the URL, as ["<id>", "bank-accounts"]. */
  sub: string[];
  onCompanySaved?: (name: string) => void;
  onMeChanged?: MeChange;
}

interface TabDef {
  /** The last part of the URL. "" only on a page with a single tab, whose URL is the page's own. */
  slug: string;
  label: string;
  /** Who can open the tab, exactly as the pane or section it came from (design §4). The server checks too. */
  roles: Role[] | "all";
}

interface PageDef {
  slug: string;
  label: string;
  /** One tab, with pages of its own below it (/settings/business/<id>/<tab>): the pane reads them from `sub`. */
  nested?: boolean;
  /** Rail heading. null: Your profile, pinned at the foot of the rail. */
  group: NavGroup | null;
  tabs: TabDef[];
  /**
   * Draws the open tab. One element per page, so switching tabs keeps the page's state (the website picked,
   * a sheet's draft) and its loaded data.
   */
  body: (props: BodyProps) => ReactNode;
}

const PAGES: PageDef[] = [
  {
    slug: "general",
    label: "General",
    group: "Workspace",
    tabs: [
      { slug: "regional", label: "Regional", roles: ADMIN },
      { slug: "currencies", label: "Currencies", roles: ADMIN },
      { slug: "visibility", label: "Visibility", roles: ADMIN },
    ],
    body: ({ tab, onCompanySaved }) =>
      tab === "currencies" ? <CurrenciesPane /> : tab === "visibility" ? <VisibilityTab /> : <RegionalTab onCompanySaved={onCompanySaved} />,
  },
  {
    slug: "people",
    label: "People",
    group: "Workspace",
    tabs: [
      { slug: "people", label: "People", roles: ADMIN },
      { slug: "roles", label: "Roles", roles: ADMIN },
    ],
    body: ({ me, tab }) => <PeoplePane me={me} tab={tab as PeopleTab} />,
  },
  {
    slug: "security",
    label: "Security",
    group: "Workspace",
    tabs: [
      { slug: "sign-in", label: "Signing in", roles: ADMIN },
      { slug: "sessions", label: "Session limits", roles: ADMIN },
      { slug: "legal", label: "Legal", roles: ADMIN },
      { slug: "audit", label: "Audit log", roles: ADMIN },
    ],
    body: ({ me, tab }) =>
      tab === "sessions" ? <SessionLimitsTab /> : tab === "legal" ? <LegalTab /> : tab === "audit" ? <AuditPane /> : <SigningInTab me={me} />,
  },
  {
    slug: "crm",
    label: "CRM",
    group: "Workspace",
    tabs: [
      { slug: "stages", label: "Pipeline stages", roles: ADMIN },
      { slug: "close-reasons", label: "Close reasons", roles: ADMIN },
      { slug: "custom-fields", label: "Custom fields", roles: ADMIN },
    ],
    body: ({ tab }) => (tab === "custom-fields" ? <CustomFieldsPane /> : <StagesPane tab={tab as StagesTab} />),
  },
  { slug: "email-templates", label: "Email templates", group: "Workspace", tabs: [{ slug: "", label: "Email templates", roles: WRITERS }], body: () => <EmailTemplatesPane /> },
  // Mock email-sync, frame 5: after Email templates, Admin only.
  { slug: "email-sync", label: "Email sync", group: "Workspace", tabs: [{ slug: "", label: "Email sync", roles: ADMIN }], body: () => <EmailSyncPane /> },
  {
    slug: "sites",
    label: "Websites and forms",
    group: "Lead capture",
    tabs: [
      { slug: "websites", label: "Websites", roles: ADMIN },
      { slug: "forms", label: "Forms", roles: ADMIN },
    ],
    body: ({ tab }) => <SitesPane tab={tab as SitesTab} />,
  },
  { slug: "email", label: "Email to lead", group: "Lead capture", tabs: [{ slug: "", label: "Email to lead", roles: ADMIN }], body: () => <EmailIntakePane /> },
  {
    slug: "webhooks",
    label: "Webhooks",
    group: "Lead capture",
    tabs: [
      { slug: "incoming", label: "Incoming", roles: ADMIN },
      { slug: "outgoing", label: "Outgoing", roles: ADMIN },
    ],
    body: ({ tab }) => <WebhooksPane tab={tab as WebhooksTab} />,
  },
  {
    // One row per legal entity (business-entities mock); each opens its own page with its own tabs.
    slug: "business",
    label: "Business profiles",
    group: "Billing and documents",
    nested: true,
    tabs: [{ slug: "", label: "Business profiles", roles: BUSINESS_READERS }],
    body: ({ me, sub }) => <BusinessProfilesPane me={me} sub={sub} />,
  },
  {
    slug: "invoices",
    label: "Invoices",
    group: "Billing and documents",
    tabs: [
      // Numbering moved to each business profile's Invoice numbers tab.
      { slug: "templates", label: "Templates", roles: BILLING },
      { slug: "tax-rates", label: "Tax rates", roles: BILLING },
      { slug: "approval", label: "Approval", roles: ADMIN },
    ],
    body: ({ me, tab }) => <InvoicesPane me={me} tab={tab as InvoicesTab} />,
  },
  { slug: "products", label: "Products", group: "Billing and documents", tabs: [{ slug: "", label: "Products", roles: BILLING }], body: () => <ProductsPane /> },
  {
    slug: "payment-methods",
    label: "Payment methods",
    group: "Billing and documents",
    // Bank accounts moved to each business profile; online payment stays here, for every profile.
    tabs: [{ slug: "", label: "Payment methods", roles: BILLING }],
    body: () => <PaymentMethodsPane />,
  },
  {
    slug: "documents",
    label: "Document templates",
    group: "Billing and documents",
    tabs: [{ slug: "", label: "Document templates", roles: APPROVAL_SETUP }],
    body: () => <DocumentTemplatesPane />,
  },
  {
    slug: "data",
    label: "Import and export",
    group: "Data",
    tabs: [
      { slug: "import", label: "Import", roles: WRITERS },
      { slug: "export", label: "Export", roles: WRITERS },
      { slug: "privacy", label: "Privacy requests", roles: ADMIN },
    ],
    body: ({ tab }) => <DataPane tab={tab as DataTab} />,
  },
  // Between Import and export and API keys (mock backups, frame 1).
  { slug: "backups", label: "Backups", group: "Data", tabs: [{ slug: "", label: "Backups", roles: ADMIN }], body: () => <BackupsPane /> },
  // In Data, not Lead capture: a key reaches every kind of record, not only new leads (records-api mock).
  { slug: "api-keys", label: "API keys", group: "Data", tabs: [{ slug: "", label: "API keys", roles: ADMIN }], body: () => <ApiKeysPane /> },
  {
    slug: "profile",
    label: "Your profile",
    group: null,
    tabs: [
      { slug: "profile", label: "Profile", roles: "all" },
      { slug: "passkeys", label: "Passkeys", roles: "all" },
      { slug: "sessions", label: "Sessions", roles: "all" },
      // Mock email-sync, frame 1: each person who works records connects their own mailbox.
      { slug: "email", label: "Email", roles: WRITERS },
    ],
    body: ({ me, tab, onMeChanged }) => <ProfilePane me={me} tab={tab as ProfileTab} onMeChanged={onMeChanged} />,
  },
];

/**
 * Old Settings URLs whose page or tab now has another name. A page's old URL that is still a page
 * (/settings/general, /settings/people, /settings/invoices…) needs no entry: it opens its first tab.
 */
const MOVED: Record<string, string> = {
  "/settings/currencies": "/settings/general/currencies",
  "/settings/stages": "/settings/crm/stages",
  "/settings/close-reasons": "/settings/crm/close-reasons",
  "/settings/legal": "/settings/security/legal",
  "/settings/audit": "/settings/security/audit",
  "/settings/tax": "/settings/invoices/tax-rates",
  "/settings/invoice-templates": "/settings/invoices/templates",
  "/settings/numbering": "/settings/business",
  "/settings/invoices/numbering": "/settings/business",
  "/settings/payment-methods/bank-accounts": "/settings/business",
  "/settings/payment-methods/online": "/settings/payment-methods",
  "/settings/approval": "/settings/invoices/approval",
  "/settings/payment-details": "/settings/payment-methods",
};

const tabPath = (page: PageDef, tab: TabDef) => (tab.slug ? `/settings/${page.slug}/${tab.slug}` : `/settings/${page.slug}`);
const canOpenTab = (me: Me, tab: TabDef) => tab.roles === "all" || me.user.roles.some((r) => tab.roles.includes(r));

/** A page as one person sees it: only the tabs they can open. Pages with none are left out. */
interface OpenablePage {
  page: PageDef;
  tabs: TabDef[];
}

function openablePages(me: Me): OpenablePage[] {
  return PAGES.map((page) => ({ page, tabs: page.tabs.filter((t) => canOpenTab(me, t)) })).filter((p) => p.tabs.length > 0);
}

type Resolved = { kind: "show"; open: OpenablePage; tab: TabDef; sub: string[] } | { kind: "redirect"; to: string };

/**
 * What a Settings URL shows for this person, or where it should send them: an old URL to its new tab, a page
 * to its first tab they can open, and anything they can't open (or /settings itself) to the first page they can.
 */
export function resolveSettingsPath(rawPath: string, pages: OpenablePage[]): Resolved {
  const path = rawPath.replace(/\/+$/, "");
  const firstTabOf = (p: OpenablePage) => tabPath(p.page, p.tabs[0]!);
  // Your profile is open to every role, so there is always at least one page.
  const fallback: Resolved = { kind: "redirect", to: firstTabOf(pages[0]!) };

  const moved = MOVED[path];
  if (moved) {
    const next = resolveSettingsPath(moved, pages);
    return next.kind === "show" ? { kind: "redirect", to: tabPath(next.open.page, next.tab) } : next;
  }

  const [, , pageSlug = "", tabSlug = "", ...rest] = path.split("/");
  const open = pages.find((p) => p.page.slug === pageSlug);
  if (open?.page.nested) return { kind: "show", open, tab: open.tabs[0]!, sub: [tabSlug, ...rest].filter(Boolean) };
  if (!open || rest.length > 0) return fallback;
  const tab = open.tabs.find((t) => t.slug === tabSlug);
  if (tab) return { kind: "show", open, tab, sub: [] };
  return { kind: "redirect", to: firstTabOf(open) };
}

export function Settings({ me, path, onCompanySaved, onMeChanged }: { me: Me; path: string; onCompanySaved?: (name: string) => void; onMeChanged?: MeChange }) {
  const pages = useMemo(() => openablePages(me), [me]);
  const resolved = resolveSettingsPath(path, pages);
  const redirectTo = resolved.kind === "redirect" ? resolved.to : null;
  const save = useSaveState();
  const tracker = useTrackerValue(save.track);
  const { reset } = save;

  useEffect(() => {
    if (redirectTo) navigate(redirectTo, { replace: true });
  }, [redirectTo]);

  // Each tab starts with no "Saved" showing, as the mock redraws its head when you move. A layout effect, so the
  // reset lands before the new tab's own effects run: a part that tracks, on mount, a save still on its way (the
  // work emails switch, ProfilePane.tsx) then joins the new group rather than one this reset discards.
  useLayoutEffect(() => {
    if (path) reset();
  }, [path, reset]);

  const railPages = pages.filter((p) => p.page.group !== null);
  const pinnedPages = pages.filter((p) => p.page.group === null);
  const shown = resolved.kind === "show" ? resolved : null;

  const pageInfo: SettingsPageInfo | null = shown && {
    title: shown.open.page.label,
    tabs: shown.open.tabs.map((t) => ({ label: t.label, path: tabPath(shown.open.page, t) })),
    currentPath: tabPath(shown.open.page, shown.tab),
    saveState: save.state,
  };

  return (
    <>
      <div className="toolbar">
        <h2>Settings</h2>
      </div>
      <div className="content">
        <div className="settings">
          {/* The rail shows even when Your profile is the only page (Viewers): pinned at its foot, as R:814 draws it. */}
          {pages.length > 0 && (
            <nav aria-label="Settings">
              {railPages.map((p, i) => (
                <Fragment key={p.page.slug}>
                  {/* Every group keeps its heading, even when it is the only one this person can open (R:746, 813). */}
                  {p.page.group !== railPages[i - 1]?.page.group && <div className="group">{p.page.group}</div>}
                  <RailLink open={p} current={shown?.open.page.slug} />
                </Fragment>
              ))}
              <div className="spacer-v" />
              <div className="rail-foot">
                {pinnedPages.map((p) => (
                  <RailLink key={p.page.slug} open={p} current={shown?.open.page.slug} />
                ))}
              </div>
            </nav>
          )}
          <div>
            {shown && pageInfo && (
              <SettingsPageContext.Provider value={pageInfo}>
                <SaveTrackerContext.Provider value={tracker}>
                  <Fragment key={shown.open.page.slug}>{shown.open.page.body({ me, tab: shown.tab.slug, sub: shown.sub, onCompanySaved, onMeChanged })}</Fragment>
                </SaveTrackerContext.Provider>
              </SettingsPageContext.Provider>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

function RailLink({ open, current }: { open: OpenablePage; current: string | undefined }) {
  return (
    <Link to={tabPath(open.page, open.tabs[0]!)} aria-current={open.page.slug === current ? "page" : undefined}>
      {open.page.label}
    </Link>
  );
}

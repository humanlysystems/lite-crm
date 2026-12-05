import { type CSSProperties, Fragment, useEffect, useState } from "react";
import { Icon, type IconName } from "../components/Icon";
import { Sheet } from "../components/Sheet";
import { Link, usePath } from "../lib/router";
import { initials } from "../lib/initials";
import { type Me, canWriteInvoices, rolesLabel } from "../lib/types";
import { CompanyNameDialog } from "./CompanyNameDialog";
import { ReportsView } from "./ReportsView";
import { ApprovalsView } from "./invoices/ApprovalsView";
import { DocumentPage } from "./documents/DocumentPage";
import { InvoicePage } from "./invoices/InvoicePage";
import { api } from "../lib/api";
import { InvoicesView } from "./invoices/InvoicesView";
import { TasksView } from "./TasksView";
import { DealPage } from "./deals/DealPage";
import { PipelineView } from "./deals/PipelineView";
import { EmptyView } from "./EmptyView";
import { CompaniesView } from "./records/CompaniesView";
import { ContactsView } from "./records/ContactsView";
import { LeadsView } from "./records/LeadsView";
import { useLeadCounts } from "./records/lead-counts";
import { SearchDialog } from "./SearchDialog";
import { Settings } from "./settings/Settings";

interface NavItem {
  path: string;
  label: string;
  icon: IconName;
  empty: string;
}

// Groups and order as in the mock: work, then records, then Settings (drawn separately below).
// Approvals (approvers only) sits after Tasks as in the mock. Invoices and Reports are not in the mock;
// they join the records group so the mock's three groups stay as they are.
const NAV_GROUPS: NavItem[][] = [
  [
    { path: "/leads", label: "Leads", icon: "inbox", empty: "Leads from your website forms, API and email will show here." },
    { path: "/pipeline", label: "Pipeline", icon: "board", empty: "Deals and their stages will show here." },
    { path: "/tasks", label: "Tasks", icon: "check", empty: "Your follow-ups and reminders will show here." },
    { path: "/approvals", label: "Approvals", icon: "flag", empty: "Only people who can approve invoices or documents see this." },
  ],
  [
    { path: "/contacts", label: "Contacts", icon: "person", empty: "People at the companies you work with will show here." },
    { path: "/companies", label: "Companies", icon: "building", empty: "The companies you sell to will show here." },
    { path: "/invoices", label: "Invoices", icon: "receipt", empty: "" },
    { path: "/reports", label: "Reports", icon: "chart", empty: "" },
  ],
];
const ALL_ITEMS = NAV_GROUPS.flat();
const TAB_PATHS = ["/leads", "/pipeline", "/tasks", "/contacts"];

/** "/leads/01J…" → "01J…": the record open in a list's side panel. */
const recordId = (path: string) => path.split("/")[2] || null;

const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);
// A deal page belongs to the pipeline, so Pipeline stays lit in the sidebar and tab bar.
const current = (path: string, prefix: string) => (under(path, prefix) || (prefix === "/pipeline" && under(path, "/deals")) ? "page" : undefined);

export function Shell({ me, onCompanySaved }: { me: Me; onCompanySaved: (name: string) => void }) {
  const path = usePath();
  const [moreOpen, setMoreOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const counts = useLeadCounts();
  const navCounts = useNavCounts(path);
  const { user, company } = me;
  const item = ALL_ITEMS.find((i) => current(path, i.path));
  const approver = me.permissions.approveInvoices || me.permissions.approveDocuments;
  const approvals = useApprovalCount(approver, path);
  const navGroups = approver ? NAV_GROUPS : NAV_GROUPS.map((g) => g.filter((n) => n.path !== "/approvals"));

  // ⌘K / Ctrl+K opens search from anywhere in the app.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  let view;
  if (current(path, "/settings")) view = <Settings me={me} path={path} onCompanySaved={onCompanySaved} />;
  else if (current(path, "/tasks")) view = <TasksView me={user} />;
  else if (current(path, "/reports")) view = <ReportsView />;
  else if (under(path, "/documents") && recordId(path)) view = <DocumentPage key={recordId(path)} me={me} id={recordId(path)!} />;
  else if (under(path, "/invoices") && recordId(path)) view = <InvoicePage key={recordId(path)} me={me} id={recordId(path)!} />;
  else if (current(path, "/approvals") && approver) view = <ApprovalsView />;
  else if (current(path, "/invoices")) view = <InvoicesView canExport={canWriteInvoices(user)} />;
  else if (current(path, "/leads")) view = <LeadsView me={user} selectedId={recordId(path)} />;
  else if (current(path, "/contacts")) view = <ContactsView me={user} selectedId={recordId(path)} />;
  else if (current(path, "/companies")) view = <CompaniesView me={user} selectedId={recordId(path)} />;
  else if (under(path, "/deals") && recordId(path)) view = <DealPage key={recordId(path)} me={me} id={recordId(path)!} />;
  else if (under(path, "/pipeline")) view = <PipelineView me={me} />;
  else if (item) view = <EmptyView title={item.label}>{item.empty}</EmptyView>;
  else
    view = (
      <>
        <div className="toolbar">
          <h2>Page not found</h2>
        </div>
        <div className="content">
          <div className="empty">
            <span>There's nothing at this address.</span>
            <Link to="/leads" className="btn">
              Go to Leads
            </Link>
          </div>
        </div>
      </>
    );

  return (
    <div className="app">
      <aside className="sidebar" aria-label="Main">
        <div className="org">{company.name ?? "Lite CRM"}</div>
        <button className="search" type="button" onClick={() => setSearchOpen(true)}>
          <Icon name="search" />
          Search
          <kbd aria-hidden="true">⌘K</kbd>
        </button>
        <nav className="nav">
          {navGroups.map((group, i) => (
            <Fragment key={i}>
              {i > 0 && <div className="nav-gap" />}
              {group.map((n) => (
                <Link key={n.path} to={n.path} aria-current={current(path, n.path)}>
                  <Icon name={n.icon} />
                  {n.label}
                  {n.path === "/leads" && counts !== null && <span className="count">{counts.open}</span>}
                  {n.path === "/pipeline" && navCounts.openDeals !== null && <span className="count">{navCounts.openDeals}</span>}
                  {n.path === "/tasks" && navCounts.overdueTasks > 0 && <span className="count due">{navCounts.overdueTasks} overdue</span>}
                  {n.path === "/approvals" && approvals > 0 && <span className="count">{approvals}</span>}
                </Link>
              ))}
            </Fragment>
          ))}
          <div className="nav-gap" />
          <Link to="/settings" aria-current={current(path, "/settings")}>
            <Icon name="gear" />
            Settings
          </Link>
        </nav>
        <Link to="/settings/profile" className="me">
          <span className="avatar" style={{ "--bgc": "#2F86FF" } as CSSProperties}>
            {initials(user.name, user.email)}
          </span>
          <span style={{ minWidth: 0 }}>
            <b style={{ fontWeight: 550 }}>{user.name || user.email}</b>
            <span className="faint" style={{ fontSize: ".75rem" }}>
              {rolesLabel(user.roles)}
            </span>
          </span>
        </Link>
        <a className="credit logo-credit" href="https://litecrm.org" target="_blank" rel="noopener" aria-label="Lite CRM">
          <img src="/logo.svg" alt="Lite CRM" width={53} height={15} />
        </a>
      </aside>

      <main className="main">{view}</main>

      <nav className="tabbar" aria-label="Main">
        {TAB_PATHS.map((p) => {
          const n = ALL_ITEMS.find((i) => i.path === p)!;
          return (
            <Link key={p} to={p} aria-current={current(path, p)}>
              <Icon name={n.icon} />
              {n.label}
            </Link>
          );
        })}
        <button type="button" onClick={() => setMoreOpen(true)} aria-current={current(path, "/companies") ?? current(path, "/invoices") ?? current(path, "/approvals") ?? current(path, "/reports") ?? current(path, "/settings")}>
          <Icon name="dots" />
          More
        </button>
      </nav>

      <Sheet open={moreOpen} title="More" onClose={() => setMoreOpen(false)}>
        <div className="sheet-links">
          <a
            href="#"
            onClick={(e) => {
              e.preventDefault();
              setMoreOpen(false);
              setSearchOpen(true);
            }}
          >
            <Icon name="search" />
            Search
          </a>
          <Link to="/companies" onClick={() => setMoreOpen(false)}>
            <Icon name="building" />
            Companies
          </Link>
          <Link to="/invoices" onClick={() => setMoreOpen(false)}>
            <Icon name="receipt" />
            Invoices
          </Link>
          {approver && (
            <Link to="/approvals" onClick={() => setMoreOpen(false)}>
              <Icon name="flag" />
              Approvals{approvals > 0 ? ` (${approvals})` : ""}
            </Link>
          )}
          <Link to="/reports" onClick={() => setMoreOpen(false)}>
            <Icon name="chart" />
            Reports
          </Link>
          <Link to="/settings" onClick={() => setMoreOpen(false)}>
            <Icon name="gear" />
            Settings
          </Link>
        </div>
        <a className="more-credit" href="https://litecrm.org" target="_blank" rel="noopener">
          Lite CRM is free and open source.
        </a>
      </Sheet>

      <SearchDialog open={searchOpen} onClose={() => setSearchOpen(false)} />

      {user.role === "admin" && company.name === null && <CompanyNameDialog onSaved={onCompanySaved} />}
    </div>
  );
}

/** How many invoices wait for me, refreshed when I move around the app (cheap: one small query). */
function useApprovalCount(enabled: boolean, path: string): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    api<{ mine: unknown[]; documents: { mine: unknown[] } }>("GET", "/api/approvals").then(
      (r) => live && setCount(r.mine.length + r.documents.mine.length),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [enabled, path]);
  return count;
}

/** Open deals and my overdue tasks for the sidebar, refreshed as I move around (two small count queries). */
function useNavCounts(path: string): { openDeals: number | null; overdueTasks: number } {
  const [openDeals, setOpenDeals] = useState<number | null>(null);
  const [overdueTasks, setOverdueTasks] = useState(0);
  useEffect(() => {
    let live = true;
    // A badge is not worth an error message, so failures keep the last value.
    api<{ open: number }>("GET", "/api/deals/counts").then((r) => live && setOpenDeals(r.open), () => undefined);
    api<{ overdue: number }>("GET", "/api/tasks/counts").then((r) => live && setOverdueTasks(r.overdue), () => undefined);
    return () => {
      live = false;
    };
  }, [path]);
  return { openDeals, overdueTasks };
}

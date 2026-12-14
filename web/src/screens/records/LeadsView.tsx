import { useCallback, useEffect, useState } from "react";
import { Icon } from "../../components/Icon";
import { useBulk } from "../../components/BulkActions";
import { useListView, useViewControls } from "../../components/ListViews";
import { api } from "../../lib/api";
import { PeopleAvatars } from "../../components/PeopleAvatars";
import { type Column, RecordList } from "../../components/RecordList";
import { LEAD_STATUS_LABEL, type Lead, announceLeadsChanged } from "../../lib/crm";
import { shortWhen } from "../../lib/format";
import { Link, navigate } from "../../lib/router";
import { canWriteCrm, type SessionUser } from "../../lib/types";
import { usePaged } from "../../lib/use-paged";
import { hasFilters } from "../../lib/views";
import { LeadForm } from "./LeadForm";
import { LeadPanel } from "./LeadPanel";
import { useLeadCounts } from "./lead-counts";

type View = "open" | "unassigned" | "all";
const VIEWS: { view: View; label: string }[] = [
  { view: "open", label: "Open" },
  { view: "unassigned", label: "Unassigned" },
  { view: "all", label: "All" },
];

const COLUMNS: Column<Lead>[] = [
  {
    header: "Name",
    show: "mobile",
    cell: (l) => (
      <div className="who">
        <b>{l.name || l.email}</b>
        <span>{l.name ? l.email : ""}</span>
      </div>
    ),
  },
  { header: "Company", show: "wide", cell: (l) => l.companyName },
  {
    header: "Source",
    cell: (l) => (
      <span className="src">
        <b>{l.source.site || "Manual"}</b> {l.source.form}
      </span>
    ),
  },
  { header: "Status", show: "mobile", cell: (l) => <span className={`status ${l.status}`}>{LEAD_STATUS_LABEL[l.status]}</span> },
  { header: "Owner", show: "wide", cell: (l) => <PeopleAvatars owner={l.owner} team={l.team} /> },
  { header: "Received", show: "wide", align: "right", cell: (l) => <span className="num faint">{shortWhen(l.createdAt)}</span> },
];

export function LeadsView({ me, selectedId }: { me: SessionUser; selectedId: string | null }) {
  const saved = useListView("leads");
  const view = (saved.filters.seg ?? "open") as View;
  const setView = (seg: View) => saved.setFilters({ ...saved.filters, seg });
  const [sites, setSites] = useState<string[]>([]);
  useEffect(() => {
    api<{ sites: string[] }>("GET", "/api/leads/sources")
      .then((r) => setSites(r.sites))
      // Without the list, Source still offers Manual and keeps a saved choice.
      .catch(() => setSites([]));
  }, []);
  const controls = useViewControls(saved, me, { sites });
  const [creating, setCreating] = useState(false);
  const [flash, setFlash] = useState("");
  const list = usePaged<Lead>(saved.query === null ? null : `/api/leads?${saved.query}`, "leads");
  const bulk = useBulk({
    list: "leads",
    me,
    loadedIds: list.rows?.map((row) => row.id) ?? [],
    total: list.total,
    query: saved.query,
    onDone: () => {
      announceLeadsChanged();
          void list.reload();
    },
  });
  const counts = useLeadCounts();
  const close = useCallback(() => navigate("/leads"), []);
  const canWrite = canWriteCrm(me);

  return (
    <>
      <div className="toolbar">
        <h2>Leads</h2>
        {controls.viewsButton}
        <div className="seg" role="group" aria-label="Filter">
          {VIEWS.map((v) => (
            <button key={v.view} type="button" aria-pressed={view === v.view} className={v.view === "all" ? "hide-m" : undefined} onClick={() => setView(v.view)}>
              {v.label}
              {v.view === "unassigned" && counts && counts.unassigned > 0 && <span className="faint"> {counts.unassigned}</span>}
            </button>
          ))}
        </div>
        {controls.filterButton}
        <div className="spacer" />
        {canWrite && (
          <Link to="/settings/data/import" className="btn hide-m">
            Import CSV
          </Link>
        )}
        {canWrite && (
          <button className="btn primary" type="button" onClick={() => setCreating(true)} aria-label="New lead">
            <Icon name="plus" />
            <span className="hide-m">New lead</span>
          </button>
        )}
      </div>
      {bulk.line ?? controls.line}
      <div className="content">
        {list.error && <p className="err" role="alert" style={{ padding: "0 20px" }}>{list.error}</p>}
        {list.rows && (
          <RecordList
            label="Leads"
            rows={list.rows}
            columns={COLUMNS}
            selectedId={selectedId}
            onOpen={(id) => {
              setFlash("");
              navigate(`/leads/${id}`);
            }}
            onClose={close}
            more={list.more}
            total={list.total}
            selection={bulk.selection}
            rowLabel={(l) => l.name || l.email || "lead"}
            empty={
              hasFilters(saved.filters) ? (
                <span>No leads match these filters.</span>
              ) : view === "unassigned" ? (
                <span>Every open lead has an owner.</span>
              ) : (
                <>
                  <b>No leads yet</b>
                  <span>Leads from your website forms, API and email will show here.{canWrite ? " You can also add one by hand." : ""}</span>
                </>
              )
            }
            panel={
              selectedId && (
                <LeadPanel
                  key={selectedId}
                  id={selectedId}
                  me={me}
                  flash={flash}
                  onClose={close}
                  onChanged={(lead) => {
                    list.replace(lead);
                    // A status or owner change can move it out of this filter; refresh quietly.
                    if (view !== "all" || hasFilters(saved.filters)) void list.reload();
                  }}
                  onLeft={() => {
                    void list.reload();
                    close();
                  }}
                />
              )
            }
          />
        )}
      </div>
      {controls.sheets}
      {bulk.sheets}
      <LeadForm
        open={creating}
        onClose={() => setCreating(false)}
        onSaved={({ lead, deduped }) => {
          setCreating(false);
          setFlash(deduped ? "This person already sent something in the last 24 hours, so it was added to their open lead." : "");
          announceLeadsChanged();
          void list.reload();
          // No lead back: it was merged into a lead owned by someone this person can't see, so stay on the list.
          if (lead) navigate(`/leads/${lead.id}`);
        }}
      />
    </>
  );
}

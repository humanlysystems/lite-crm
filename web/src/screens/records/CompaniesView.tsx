import { useCallback, useState } from "react";
import { Icon } from "../../components/Icon";
import { useBulk } from "../../components/BulkActions";
import { useListView, useViewControls } from "../../components/ListViews";
import { OwnerAvatar } from "../../components/OwnerAvatar";
import { type Column, RecordList } from "../../components/RecordList";
import type { Company } from "../../lib/crm";
import { navigate } from "../../lib/router";
import { canWriteCrm, type SessionUser } from "../../lib/types";
import { usePaged } from "../../lib/use-paged";
import { hasFilters } from "../../lib/views";
import { CompanyForm } from "./CompanyForm";
import { CompanyPanel } from "./CompanyPanel";

const COLUMNS: Column<Company>[] = [
  {
    header: "Name",
    show: "mobile",
    cell: (c) => (
      <div className="who">
        <b>{c.name}</b>
        <span>{c.domain ?? ""}</span>
      </div>
    ),
  },
  { header: "Industry", show: "wide", cell: (c) => c.industry },
  { header: "Country", show: "wide", cell: (c) => c.country },
  {
    header: "Contacts",
    show: "mobile",
    cell: (c) => <span className="num muted">{c.contactCount === 1 ? "1 contact" : `${c.contactCount ?? 0} contacts`}</span>,
  },
  // Only the last column is right-aligned, as in the mock's lists.
  { header: "Owner", show: "wide", align: "right", cell: (c) => <OwnerAvatar owner={c.owner} /> },
];

export function CompaniesView({ me, selectedId }: { me: SessionUser; selectedId: string | null }) {
  const [creating, setCreating] = useState(false);
  const saved = useListView("companies");
  const controls = useViewControls(saved, me, {});
  const list = usePaged<Company>(saved.query === null ? null : `/api/companies?${saved.query}`, "companies");
  const bulk = useBulk({
    list: "companies",
    me,
    loadedIds: list.rows?.map((row) => row.id) ?? [],
    total: list.total,
    query: saved.query,
    onDone: () => {
      void list.reload();
    },
  });
  const close = useCallback(() => navigate("/companies"), []);
  const canWrite = canWriteCrm(me);

  return (
    <>
      <div className="toolbar">
        <h2>Companies</h2>
        {controls.viewsButton}
        {controls.filterButton}
        <div className="spacer" />
        {canWrite && (
          <button className="btn primary" type="button" onClick={() => setCreating(true)} aria-label="New company">
            <Icon name="plus" />
            <span className="hide-m">New company</span>
          </button>
        )}
      </div>
      {bulk.line ?? controls.line}
      <div className="content">
        {list.error && <p className="err" role="alert" style={{ padding: "0 20px" }}>{list.error}</p>}
        {list.rows && (
          <RecordList
            label="Companies"
            rows={list.rows}
            columns={COLUMNS}
            selectedId={selectedId}
            onOpen={(id) => navigate(`/companies/${id}`)}
            onClose={close}
            more={list.more}
            total={list.total}
            selection={bulk.selection}
            rowLabel={(c) => c.name}
            empty={
              hasFilters(saved.filters) ? (
                <span>No companies match these filters.</span>
              ) : (
              <>
                <b>No companies yet</b>
                <span>The companies you sell to will show here.</span>
              </>
              )
            }
            panel={
              selectedId && (
                <CompanyPanel
                  key={selectedId}
                  id={selectedId}
                  me={me}
                  onClose={close}
                  // The list row also shows the contact count, so refresh rather than patch.
                  onChanged={() => void list.reload()}
                />
              )
            }
          />
        )}
      </div>
      {controls.sheets}
      {bulk.sheets}
      <CompanyForm
        open={creating}
        onClose={() => setCreating(false)}
        onSaved={(company) => {
          setCreating(false);
          void list.reload();
          navigate(`/companies/${company.id}`);
        }}
      />
    </>
  );
}

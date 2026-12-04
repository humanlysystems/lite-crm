import { useCallback, useState } from "react";
import { Icon } from "../../components/Icon";
import { type Column, RecordList } from "../../components/RecordList";
import type { Company } from "../../lib/crm";
import { personLabel } from "../../lib/directory";
import { navigate } from "../../lib/router";
import { canWriteCrm, type SessionUser } from "../../lib/types";
import { usePaged } from "../../lib/use-paged";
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
    align: "right",
    cell: (c) => <span className="num muted">{c.contactCount === 1 ? "1 contact" : `${c.contactCount ?? 0} contacts`}</span>,
  },
  { header: "Owner", show: "wide", cell: (c) => (c.owner ? personLabel(c.owner) : <span className="faint">Unassigned</span>) },
];

export function CompaniesView({ me, selectedId }: { me: SessionUser; selectedId: string | null }) {
  const [creating, setCreating] = useState(false);
  const list = usePaged<Company>("/api/companies", "companies");
  const close = useCallback(() => navigate("/companies"), []);
  const canWrite = canWriteCrm(me.role);

  return (
    <>
      <div className="toolbar">
        <h2>Companies</h2>
        <div className="spacer" />
        {canWrite && (
          <button className="btn primary" type="button" onClick={() => setCreating(true)} aria-label="New company">
            <Icon name="plus" />
            <span className="hide-m">New company</span>
          </button>
        )}
      </div>
      <div className="content">
        {list.error && <p className="err" style={{ padding: "0 20px" }}>{list.error}</p>}
        {list.rows && (
          <RecordList
            label="Companies"
            rows={list.rows}
            columns={COLUMNS}
            selectedId={selectedId}
            onOpen={(id) => navigate(`/companies/${id}`)}
            onClose={close}
            more={list.more}
            empty={
              <>
                <b>No companies yet</b>
                <span>The companies you sell to will show here.</span>
              </>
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

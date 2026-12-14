import { useCallback, useState } from "react";
import { Icon } from "../../components/Icon";
import { useBulk } from "../../components/BulkActions";
import { useListView, useViewControls } from "../../components/ListViews";
import { OwnerAvatar } from "../../components/OwnerAvatar";
import { type Column, RecordList } from "../../components/RecordList";
import { type Contact, contactName } from "../../lib/crm";
import { navigate } from "../../lib/router";
import { canWriteCrm, type SessionUser } from "../../lib/types";
import { usePaged } from "../../lib/use-paged";
import { hasFilters } from "../../lib/views";
import { ContactForm } from "./ContactForm";
import { ContactPanel } from "./ContactPanel";

const COLUMNS: Column<Contact>[] = [
  {
    header: "Name",
    show: "mobile",
    cell: (p) => (
      <div className="who">
        <b>{contactName(p)}</b>
        <span>{p.title}</span>
      </div>
    ),
  },
  { header: "Company", show: "mobile", cell: (p) => p.company?.name ?? <span className="faint">No company</span> },
  { header: "Email", show: "wide", cell: (p) => p.email ?? "" },
  // Only the last column is right-aligned, as in the mock's lists.
  { header: "Owner", show: "wide", align: "right", cell: (p) => <OwnerAvatar owner={p.owner} /> },
];

export function ContactsView({ me, selectedId }: { me: SessionUser; selectedId: string | null }) {
  const [creating, setCreating] = useState(false);
  const saved = useListView("contacts");
  const controls = useViewControls(saved, me, {});
  const list = usePaged<Contact>(saved.query === null ? null : `/api/contacts?${saved.query}`, "contacts");
  const bulk = useBulk({
    list: "contacts",
    me,
    loadedIds: list.rows?.map((row) => row.id) ?? [],
    total: list.total,
    query: saved.query,
    onDone: () => {
      void list.reload();
    },
  });
  const close = useCallback(() => navigate("/contacts"), []);
  const canWrite = canWriteCrm(me);

  return (
    <>
      <div className="toolbar">
        <h2>Contacts</h2>
        {controls.viewsButton}
        {controls.filterButton}
        <div className="spacer" />
        {canWrite && (
          <button className="btn primary" type="button" onClick={() => setCreating(true)} aria-label="New contact">
            <Icon name="plus" />
            <span className="hide-m">New contact</span>
          </button>
        )}
      </div>
      {bulk.line ?? controls.line}
      <div className="content">
        {list.error && <p className="err" role="alert" style={{ padding: "0 20px" }}>{list.error}</p>}
        {list.rows && (
          <RecordList
            label="Contacts"
            rows={list.rows}
            columns={COLUMNS}
            selectedId={selectedId}
            onOpen={(id) => navigate(`/contacts/${id}`)}
            onClose={close}
            more={list.more}
            total={list.total}
            selection={bulk.selection}
            rowLabel={contactName}
            empty={
              hasFilters(saved.filters) ? (
                <span>No contacts match these filters.</span>
              ) : (
              <>
                <b>No contacts yet</b>
                <span>People at the companies you work with will show here.</span>
              </>
              )
            }
            panel={selectedId && <ContactPanel key={selectedId} id={selectedId} me={me} onClose={close} onChanged={list.replace} />}
          />
        )}
      </div>
      {controls.sheets}
      {bulk.sheets}
      <ContactForm
        open={creating}
        onClose={() => setCreating(false)}
        onSaved={(contact) => {
          setCreating(false);
          void list.reload();
          navigate(`/contacts/${contact.id}`);
        }}
      />
    </>
  );
}

import { useState } from "react";
import { CustomFieldProps } from "../../components/CustomFields";
import { useCustomFields } from "../../lib/custom-fields";
import { Composer } from "../../components/Composer";
import { Icon } from "../../components/Icon";
import { OwnerSelect } from "../../components/OwnerSelect";
import { PanelHeader, RECORD_AVATAR_STYLE } from "../../components/RecordList";
import { Timeline } from "../../components/Timeline";
import { api } from "../../lib/api";
import { type Company, type TimelineEntry, contactName } from "../../lib/crm";
import { initials } from "../../lib/initials";
import { Link } from "../../lib/router";
import { canWriteCrm, type SessionUser } from "../../lib/types";
import { useLoad } from "../../lib/use-load";
import { CompanyForm } from "./CompanyForm";
import { ContactForm } from "./ContactForm";
import { ActionError, useRecordActions } from "./record-actions";

interface CompanyDetail {
  company: Company;
  contacts: { id: string; firstName: string; lastName: string; email: string | null; title: string; canOpen: boolean }[];
  timeline: TimelineEntry[];
}

export function CompanyPanel({ id, me, onClose, onChanged }: { id: string; me: SessionUser; onClose: () => void; onChanged: (c: Company) => void }) {
  const customFields = useCustomFields("companies");
  const detail = useLoad(() => api<CompanyDetail>("GET", `/api/companies/${id}`), [id]);
  const actions = useRecordActions<Company>("company", detail.reload, onChanged);
  const [editing, setEditing] = useState(false);
  const [addingContact, setAddingContact] = useState(false);

  if (detail.error) return <p className="err" role="alert">{detail.error}</p>;
  if (!detail.data) return null;
  const { company, contacts, timeline } = detail.data;
  const canWrite = canWriteCrm(me);
  const editable = canWrite && company.archivedAt === null;
  const facts: [string, string][] = (
    [
      ["Industry", company.industry],
      ["Size", company.size],
      ["Country", company.country],
    ] as [string, string][]
  ).filter(([, v]) => v);

  return (
    <>
      <PanelHeader title={company.name} sub={company.domain ?? undefined} avatar={<span className="avatar lg" style={RECORD_AVATAR_STYLE}>{initials(company.name, "")}</span>} onClose={onClose} />
      {company.archivedAt && (
        <div className="notice">
          <Icon name="alert" />
          <div>This company is archived. Restore it to work on it again.</div>
        </div>
      )}
      <div className="actions">
        <OwnerSelect me={me} owner={company.owner} disabled={!editable} onChange={(ownerId) => void actions.setOwner(company, ownerId)} />
        {editable && (
          <button className="btn" type="button" onClick={() => setEditing(true)}>
            Edit
          </button>
        )}
      </div>
      <ActionError error={actions.error} />

      {(company.domain || facts.length > 0) && (
        <dl className="props">
          {company.domain && (
            <>
              <dt>Website</dt>
              <dd>
                <a href={`https://${company.domain}`} target="_blank" rel="noopener noreferrer">
                  {company.domain}
                </a>
              </dd>
            </>
          )}
          {facts.map(([k, v]) => (
            <div key={k} style={{ display: "contents" }}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}
      <CustomFieldProps fields={customFields} values={company.custom} />

      <p className="section-title">
        <span className="grow">People</span>
        {editable && (
          <button className="btn quiet" type="button" onClick={() => setAddingContact(true)}>
            <Icon name="plus" />
            Add contact
          </button>
        )}
      </p>
      {contacts.length === 0 ? (
        <p className="faint" style={{ marginTop: 0 }}>
          No contacts yet.
        </p>
      ) : (
        <ul className="related">
          {contacts.map((p) => (
            <li key={p.id}>
              {p.canOpen ? (
                <Link to={`/contacts/${p.id}`}>
                  {contactName(p)} {p.title && <span>{p.title}</span>}
                </Link>
              ) : (
                <span className="related-locked">
                  {contactName(p)} <span>{p.title ? `${p.title}, another rep's` : "another rep's"}</span>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}

      <p className="section-title">Activity</p>
      {editable && <Composer kind="company" id={company.id} onSaved={() => void detail.reload()} />}
      <Timeline entries={timeline} canWrite={editable} onChanged={() => void detail.reload()} />

      {canWrite && (
        <div className="panel-foot">
          {company.archivedAt ? (
            <button className="btn" type="button" onClick={() => void actions.restore(company)}>
              Restore
            </button>
          ) : (
            <button className="btn quiet" type="button" onClick={() => void actions.archive(company)}>
              Archive company
            </button>
          )}
        </div>
      )}

      {editing && (
        <CompanyForm
          open
          company={company}
          onClose={() => setEditing(false)}
          onSaved={(saved) => {
            setEditing(false);
            onChanged(saved);
            void detail.reload();
          }}
        />
      )}
      {addingContact && (
        <ContactForm
          open
          company={{ id: company.id, name: company.name }}
          onClose={() => setAddingContact(false)}
          onSaved={() => {
            setAddingContact(false);
            void detail.reload();
          }}
        />
      )}
    </>
  );
}

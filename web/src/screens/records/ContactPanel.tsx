import { useState } from "react";
import { CustomFieldProps } from "../../components/CustomFields";
import { useCustomFields } from "../../lib/custom-fields";
import { Composer } from "../../components/Composer";
import { Icon } from "../../components/Icon";
import { OwnerSelect } from "../../components/OwnerSelect";
import { PanelHeader, RECORD_AVATAR_STYLE } from "../../components/RecordList";
import { Timeline } from "../../components/Timeline";
import { api } from "../../lib/api";
import { type Contact, LEAD_STATUS_LABEL, type LeadStatus, type TimelineEntry, contactName } from "../../lib/crm";
import { initials } from "../../lib/initials";
import { Link } from "../../lib/router";
import { canWriteCrm, canWriteInvoices, type SessionUser } from "../../lib/types";
import { DocumentsBox } from "../documents/DocumentsBox";
import { useLoad } from "../../lib/use-load";
import { ContactForm } from "./ContactForm";
import { ActionError, useRecordActions } from "./record-actions";

interface ContactDetail {
  contact: Contact;
  leads: { id: string; name: string; status: LeadStatus; createdAt: string; canOpen: boolean }[];
  timeline: TimelineEntry[];
}

export function ContactPanel({ id, me, onClose, onChanged }: { id: string; me: SessionUser; onClose: () => void; onChanged: (c: Contact) => void }) {
  const customFields = useCustomFields("contacts");
  const detail = useLoad(() => api<ContactDetail>("GET", `/api/contacts/${id}`), [id]);
  const actions = useRecordActions<Contact>("contact", detail.reload, onChanged);
  const [editing, setEditing] = useState(false);

  if (detail.error) return <p className="err" role="alert">{detail.error}</p>;
  if (!detail.data) return null;
  const { contact, leads, timeline } = detail.data;
  const canWrite = canWriteCrm(me);
  const editable = canWrite && contact.archivedAt === null;

  return (
    <>
      <PanelHeader
        title={contactName(contact)}
        sub={
          contact.title || contact.company ? (
            <>
              {contact.title}
              {contact.title && contact.company ? ", " : ""}
              {contact.company && <Link to={`/companies/${contact.company.id}`}>{contact.company.name}</Link>}
            </>
          ) : undefined
        }
        avatar={<span className="avatar lg" style={RECORD_AVATAR_STYLE}>{initials(`${contact.firstName} ${contact.lastName}`.trim(), contact.email ?? "")}</span>}
        onClose={onClose}
      />
      {contact.archivedAt && (
        <div className="notice">
          <Icon name="alert" />
          <div>This contact is archived. Restore it to work on it again.</div>
        </div>
      )}
      <div className="actions">
        <OwnerSelect me={me} owner={contact.owner} disabled={!editable} onChange={(ownerId) => void actions.setOwner(contact, ownerId)} />
        {editable && (
          <button className="btn" type="button" onClick={() => setEditing(true)}>
            Edit
          </button>
        )}
      </div>
      <ActionError error={actions.error} />

      <dl className="props">
        <dt>Email</dt>
        <dd>{contact.email ? <a className="plain" href={`mailto:${contact.email}`}>{contact.email}</a> : <span className="faint">None</span>}</dd>
        {contact.phone && (
          <>
            <dt>Phone</dt>
            <dd>
              <a className="plain" href={`tel:${contact.phone.replace(/[^+\d]/g, "")}`}>{contact.phone}</a>
            </dd>
          </>
        )}
        {contact.linkedinUrl && (
          <>
            <dt>LinkedIn</dt>
            <dd>
              <a href={contact.linkedinUrl} target="_blank" rel="noopener noreferrer">
                Profile
              </a>
            </dd>
          </>
        )}
      </dl>
      <CustomFieldProps fields={customFields} values={contact.custom} />

      {leads.length > 0 && (
        <>
          <p className="section-title">Leads with this email</p>
          <ul className="related">
            {leads.map((l) => (
              <li key={l.id}>
                {l.canOpen ? (
                  <Link to={`/leads/${l.id}`}>
                    {l.name || "Lead"} <span>{LEAD_STATUS_LABEL[l.status]}</span>
                  </Link>
                ) : (
                  <span className="related-locked">
                    {l.name || "Lead"} <span>{LEAD_STATUS_LABEL[l.status]}, another rep's</span>
                  </span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}

      <DocumentsBox subjectType="contact" subjectId={contact.id} canSend={canWriteInvoices(me) && contact.archivedAt === null} />

      <p className="section-title">Activity</p>
      {editable && <Composer kind="contact" id={contact.id} onSaved={() => void detail.reload()} />}
      <Timeline entries={timeline} canWrite={editable} onChanged={() => void detail.reload()} />

      {canWrite && (
        <div className="panel-foot">
          {contact.archivedAt ? (
            <button className="btn" type="button" onClick={() => void actions.restore(contact)}>
              Restore
            </button>
          ) : (
            <button className="btn quiet" type="button" onClick={() => void actions.archive(contact)}>
              Archive contact
            </button>
          )}
        </div>
      )}

      {editing && (
        <ContactForm
          open
          contact={contact}
          onClose={() => setEditing(false)}
          onSaved={(saved) => {
            setEditing(false);
            onChanged(saved);
            void detail.reload();
          }}
        />
      )}
    </>
  );
}

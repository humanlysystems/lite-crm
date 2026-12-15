import { useState } from "react";
import { CustomFieldProps } from "../../components/CustomFields";
import { useCustomFields } from "../../lib/custom-fields";
import { Composer } from "../../components/Composer";
import { Icon } from "../../components/Icon";
import { OwnerSelect } from "../../components/OwnerSelect";
import { PanelHeader, RECORD_AVATAR_STYLE } from "../../components/RecordList";
import { TeamBox } from "../../components/TeamBox";
import { Timeline } from "../../components/Timeline";
import { ApiError, api } from "../../lib/api";
import { EDITABLE_STATUSES, LEAD_STATUS_LABEL, type Lead, type LeadFile, type LeadStatus, type TimelineEntry, announceLeadsChanged, leadName } from "../../lib/crm";
import { errorMessage } from "../../lib/errors";
import { initials } from "../../lib/initials";
import { Link } from "../../lib/router";
import { canWriteCrm, canWriteInvoices, type SessionUser } from "../../lib/types";
import { DocumentsBox } from "../documents/DocumentsBox";
import { useLoad } from "../../lib/use-load";
import { ConvertSheet } from "./ConvertSheet";
import { LeadFilesBox } from "./LeadFilesBox";
import { LeadForm } from "./LeadForm";

interface LeadDetail {
  lead: Lead;
  matchedContact: { id: string; name: string; companyName: string | null; canOpen: boolean } | null;
  suggestedCompany: { id: string; name: string } | null;
  timeline: TimelineEntry[];
  files: LeadFile[];
}

interface LeadPanelProps {
  id: string;
  me: SessionUser;
  onClose: () => void;
  onChanged: (lead: Lead) => void;
  /** A file was added or removed: the list's paperclip count changed. */
  onFilesChanged: () => void;
  /** The reader took themself off a lead they could only see through its team. */
  onLeft: () => void;
}

/** Where it came from, without empty rows. A lead typed in by hand has no source. */
function sourceRows(lead: Lead): [string, string][] {
  const s = lead.source;
  const rows: [string, string][] = [];
  const via = [s.site, s.form].filter(Boolean).join(" ");
  rows.push(["Received via", via || "Added by hand"]);
  if (s.channel) rows.push(["Channel", s.channel]);
  if (s.utmCampaign) rows.push(["Campaign", s.utmCampaign]);
  if (s.utmSource || s.utmMedium) rows.push(["UTM", [s.utmSource, s.utmMedium].filter(Boolean).join(" / ")]);
  if (s.referrer) rows.push(["Referrer", s.referrer]);
  if (s.landingPage) rows.push(["Landing page", s.landingPage]);
  if (lead.consent) rows.push(["Consent", lead.consent]);
  return rows;
}

type MatchedContact = NonNullable<LeadDetail["matchedContact"]>;

/**
 * The mock's duplicate notice. A contact the reader can't open can't be linked on conversion (ConvertSheet gets
 * no match then), so that case keeps its own wording instead of promising a link.
 */
function DuplicateNotice({ contact }: { contact: MatchedContact }) {
  const at = contact.companyName ? ` at ${contact.companyName}` : "";
  return (
    <div className="notice">
      <Icon name="alert" />
      {contact.canOpen ? (
        <div>
          {/* The mock bolds the name; it is also a link so the reader can check the contact before converting,
              as the company suggestion below links to its company. */}
          A contact with this email already exists. Converting will link to{" "}
          <b>
            <Link to={`/contacts/${contact.id}`}>{contact.name || "that contact"}</Link>
          </b>
          {at} instead of creating a new one.
        </div>
      ) : (
        <div>
          A contact with this email already exists: {contact.name || "a contact"}, owned by someone else{at}.
        </div>
      )}
    </div>
  );
}

export function LeadPanel({ id, me, onClose, onChanged, onFilesChanged, onLeft }: LeadPanelProps) {
  const customFields = useCustomFields("leads");
  const detail = useLoad(() => api<LeadDetail>("GET", `/api/leads/${id}`), [id]);
  const [editing, setEditing] = useState(false);
  const [converting, setConverting] = useState(false);
  const [error, setError] = useState("");

  if (detail.error) return <p className="err" role="alert">{detail.error}</p>;
  if (!detail.data) return null;
  const { lead, matchedContact, suggestedCompany, timeline, files } = detail.data;
  const canWrite = canWriteCrm(me);
  const editable = canWrite && lead.status !== "converted" && lead.archivedAt === null;

  async function afterWrite(write: () => Promise<{ lead?: Lead } | unknown>) {
    setError("");
    try {
      const result = (await write()) as { lead?: Lead };
      if (result?.lead) onChanged(result.lead);
      announceLeadsChanged();
    } catch (e) {
      setError(errorMessage(e));
      // A stale version means someone else saved first: show their version under the message.
      if (!(e instanceof ApiError && e.status === 409)) return;
    }
    await detail.reload();
  }

  const patch = (fields: Record<string, unknown>) => afterWrite(() => api<{ lead: Lead }>("PATCH", `/api/leads/${lead.id}`, { ...fields, version: lead.version }));

  return (
    <>
      <PanelHeader
        title={leadName(lead)}
        sub={[lead.title, lead.companyName].filter(Boolean).join(", ") || undefined}
        avatar={
          <span className="avatar lg" style={RECORD_AVATAR_STYLE}>
            {initials(lead.name, lead.email ?? "")}
          </span>
        }
        onClose={onClose}
      />
      {lead.archivedAt && (
        <div className="notice">
          <Icon name="alert" />
          <div>This lead is archived. Restore it to work on it again.</div>
        </div>
      )}
      {matchedContact && <DuplicateNotice contact={matchedContact} />}
      {!matchedContact && suggestedCompany && (
        <div className="notice">
          <Icon name="building" />
          <div>
            The email domain matches <Link to={`/companies/${suggestedCompany.id}`}>{suggestedCompany.name}</Link>.
          </div>
        </div>
      )}

      <div className="actions">
        {editable && (
          <button className="btn primary" type="button" onClick={() => setConverting(true)}>
            <Icon name="convert" />
            Convert to deal
          </button>
        )}
        {lead.status === "converted" ? (
          <span className={`status ${lead.status}`}>{LEAD_STATUS_LABEL[lead.status]}</span>
        ) : (
          <select
            className="inline"
            aria-label="Status"
            value={lead.status}
            disabled={!editable}
            onChange={(e) => void patch({ status: e.target.value as LeadStatus })}
          >
            {EDITABLE_STATUSES.map((s) => (
              <option key={s} value={s}>
                {LEAD_STATUS_LABEL[s]}
              </option>
            ))}
          </select>
        )}
        <OwnerSelect me={me} owner={lead.owner} disabled={!editable} onChange={(ownerId) => void patch({ ownerId })} />
        {editable && (
          <button className="btn" type="button" onClick={() => setEditing(true)}>
            Edit
          </button>
        )}
      </div>
      {error && (
        <p className="err" role="alert" style={{ marginTop: -10, marginBottom: 14 }}>
          {error}
        </p>
      )}

      <dl className="props">
        <dt>Email</dt>
        <dd>{lead.email ? <a className="plain" href={`mailto:${lead.email}`}>{lead.email}</a> : <span className="faint">None</span>}</dd>
        {lead.phone && (
          <>
            <dt>Phone</dt>
            <dd>
              <a className="plain" href={`tel:${lead.phone.replace(/[^+\d]/g, "")}`}>{lead.phone}</a>
            </dd>
          </>
        )}
        {lead.message && (
          <>
            <dt>Message</dt>
            <dd className="typed-text">{lead.message}</dd>
          </>
        )}
      </dl>
      <CustomFieldProps fields={customFields} values={lead.custom} />

      <p className="section-title">Where it came from</p>
      <div className="box">
        <dl className="props" style={{ margin: 0 }}>
          {sourceRows(lead).map(([k, v]) => (
            <div key={k} style={{ display: "contents" }}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </div>

      <LeadFilesBox
        leadId={lead.id}
        leadLabel={`${leadName(lead)}'s lead`}
        files={files}
        canWrite={editable}
        onChanged={() => {
          void detail.reload();
          onFilesChanged();
        }}
      />

      <TeamBox
        record={{ kind: "lead", id: lead.id, owner: lead.owner, ownerRole: lead.ownerRole, team: lead.team, label: `${leadName(lead)}'s lead` }}
        canWrite={editable}
        // The list's avatars show the team too, so the fresh lead goes back to the list.
        onChanged={() => void afterWrite(() => api<{ lead: Lead }>("GET", `/api/leads/${lead.id}`))}
        onLeft={onLeft}
      />

      {Object.keys(lead.extra ?? {}).length > 0 && (
        <>
          <p className="section-title">Other answers</p>
          <div className="box">
            <dl className="props extra-fields" style={{ margin: 0 }}>
              {Object.entries(lead.extra).map(([k, v]) => (
                <div key={k} style={{ display: "contents" }}>
                  <dt>{k}</dt>
                  <dd className="typed-text">{v}</dd>
                </div>
              ))}
            </dl>
          </div>
        </>
      )}

      <DocumentsBox subjectType="lead" subjectId={lead.id} canSend={canWriteInvoices(me) && lead.archivedAt === null} />

      <p className="section-title">Activity</p>
      {editable && <Composer kind="lead" id={lead.id} onSaved={() => void detail.reload()} />}
      <Timeline entries={timeline} canWrite={editable} onChanged={() => void detail.reload()} />

      {canWrite && lead.status !== "converted" && (
        <div className="panel-foot">
          {lead.archivedAt ? (
            <button className="btn" type="button" onClick={() => void afterWrite(() => api("POST", `/api/leads/${lead.id}/restore`, { version: lead.version }))}>
              Restore
            </button>
          ) : (
            <button className="btn quiet" type="button" onClick={() => void afterWrite(() => api("POST", `/api/leads/${lead.id}/archive`, { version: lead.version }))}>
              Archive lead
            </button>
          )}
        </div>
      )}

      {editable && (
        <ConvertSheet
          open={converting}
          lead={lead}
          // A contact the rep can't open can't be attached on conversion; they convert to a new contact instead.
          matchedContact={matchedContact?.canOpen ? matchedContact : null}
          suggestedCompany={suggestedCompany}
          // The deal goes to the lead's owner, or to whoever converts an unowned lead (src/crm/convert.ts).
          dealOwner={lead.owner ?? me}
          onClose={() => setConverting(false)}
        />
      )}

      {editing && (
        <LeadForm
          open
          lead={lead}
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

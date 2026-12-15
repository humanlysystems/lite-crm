import { type FormEvent, useState } from "react";
import { api } from "../lib/api";
import type { ActivityType, RecordKind } from "../lib/crm";
import { errorMessage } from "../lib/errors";
import { localInputToIso } from "../lib/format";
import { SendEmailForm } from "./SendEmailForm";

/**
 * The mock's tabs and Save labels: Note, Task, Call, Meeting, Email. The Email tab writes and sends (SendEmailForm);
 * the label here is for logging one sent elsewhere. The note placeholder names the record ("Add a note about this deal").
 */
const TABS: { type: ActivityType; label: string; placeholder: (kind: RecordKind) => string; saveLabel: string }[] = [
  { type: "note", label: "Note", placeholder: (kind) => `Add a note about this ${kind}`, saveLabel: "Save note" },
  { type: "task", label: "Task", placeholder: () => "What needs doing?", saveLabel: "Add task" },
  { type: "call", label: "Call", placeholder: () => "What was said?", saveLabel: "Save call" },
  { type: "meeting", label: "Meeting", placeholder: () => "Who was there, what was agreed?", saveLabel: "Save meeting" },
  { type: "email", label: "Email", placeholder: () => "Paste or sum up the email", saveLabel: "Save email" },
];

const LINK_FIELD: Record<RecordKind, "leadId" | "contactId" | "companyId" | "dealId"> = {
  lead: "leadId",
  contact: "contactId",
  company: "companyId",
  deal: "dealId",
};

/** Logs a note, call, meeting or email, adds a task, or writes and sends an email, on one record. */
export function Composer({ kind, id, onSaved }: { kind: RecordKind; id: string; onSaved: () => void }) {
  const [type, setType] = useState<ActivityType>("note");
  // The Email tab opens on writing and sending (mock email-templates, frame 1); logging is one click away (frame 3).
  const [logEmail, setLogEmail] = useState(false);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [due, setDue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const tab = TABS.find((t) => t.type === type)!;
  const isTask = type === "task";
  const empty = isTask ? subject.trim() === "" : body.trim() === "" && subject.trim() === "";

  async function save(event: FormEvent) {
    event.preventDefault();
    if (empty) return;
    setBusy(true);
    setError("");
    try {
      await api("POST", "/api/activities", {
        type,
        subject: subject.trim(),
        body: body.trim(),
        ...(isTask ? { dueAt: localInputToIso(due) } : {}),
        [LINK_FIELD[kind]]: id,
      });
      setSubject("");
      setBody("");
      setDue("");
      onSaved();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const tabs = (
    <div className="tabs" role="group" aria-label="Kind">
      {TABS.map((t) => (
        <button
          key={t.type}
          type="button"
          aria-pressed={t.type === type}
          onClick={() => {
            setType(t.type);
            // The Email tab always opens on writing and sending; logging stays one click away.
            setLogEmail(false);
          }}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
  // Keyed by record: text written for one record never carries over to the next one opened.
  if (type === "email" && !logEmail) return <SendEmailForm key={`${kind}:${id}`} kind={kind} id={id} tabs={tabs} onSaved={onSaved} onLogInstead={() => setLogEmail(true)} />;

  return (
    <form className="composer" onSubmit={save} aria-label="Add to timeline">
      {tabs}
      {(isTask || type === "call" || type === "meeting" || type === "email") && (
        <input
          className="subject"
          aria-label={isTask ? "Task" : "Subject"}
          placeholder={isTask ? tab.placeholder(kind) : "Subject (optional)"}
          value={subject}
          maxLength={200}
          onChange={(e) => setSubject(e.target.value)}
        />
      )}
      <textarea
        aria-label={isTask ? "Details" : tab.label}
        placeholder={isTask ? "Details (optional)" : tab.placeholder(kind)}
        value={body}
        maxLength={10_000}
        onChange={(e) => setBody(e.target.value)}
      />
      <div className="foot">
        {isTask && (
          <label className="muted" style={{ display: "flex", alignItems: "center", gap: 6, fontSize: ".8125rem" }}>
            Due
            <input type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} />
          </label>
        )}
        {!isTask && <span className="faint visibility">Visible to everyone with access</span>}
        <span className="grow">
          {error && (
            <span className="err" role="alert" style={{ margin: 0 }}>
              {error}
            </span>
          )}
        </span>
        <button className="btn primary" type="submit" disabled={busy || empty}>
          {tab.saveLabel}
        </button>
      </div>
      {type === "email" && (
        <div className="mail-switch">
          <button className="link" type="button" onClick={() => setLogEmail(false)}>
            Write and send an email instead
          </button>
        </div>
      )}
    </form>
  );
}

import { type FormEvent, useState } from "react";
import { api } from "../lib/api";
import type { ActivityType, RecordKind } from "../lib/crm";
import { errorMessage } from "../lib/errors";
import { localInputToIso } from "../lib/format";

const TABS: { type: ActivityType; label: string; placeholder: string }[] = [
  { type: "note", label: "Note", placeholder: "Write a note" },
  { type: "call", label: "Call", placeholder: "What was said?" },
  { type: "meeting", label: "Meeting", placeholder: "Who was there, what was agreed?" },
  { type: "email", label: "Email", placeholder: "Paste or sum up the email" },
  { type: "task", label: "Task", placeholder: "What needs doing?" },
];

const LINK_FIELD: Record<RecordKind, "leadId" | "contactId" | "companyId" | "dealId"> = {
  lead: "leadId",
  contact: "contactId",
  company: "companyId",
  deal: "dealId",
};

/** Logs a note, call, meeting or email, or adds a task, on one record. */
export function Composer({ kind, id, onSaved }: { kind: RecordKind; id: string; onSaved: () => void }) {
  const [type, setType] = useState<ActivityType>("note");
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

  return (
    <form className="composer" onSubmit={save} aria-label="Add to timeline">
      <div className="tabs" role="group" aria-label="Kind">
        {TABS.map((t) => (
          <button key={t.type} type="button" aria-pressed={t.type === type} onClick={() => setType(t.type)}>
            {t.label}
          </button>
        ))}
      </div>
      {(isTask || type === "call" || type === "meeting" || type === "email") && (
        <input
          className="subject"
          aria-label={isTask ? "Task" : "Subject"}
          placeholder={isTask ? tab.placeholder : "Subject (optional)"}
          value={subject}
          maxLength={200}
          onChange={(e) => setSubject(e.target.value)}
        />
      )}
      <textarea
        aria-label={isTask ? "Details" : tab.label}
        placeholder={isTask ? "Details (optional)" : tab.placeholder}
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
        <span className="grow">
          {error && (
            <span className="err" role="alert" style={{ margin: 0 }}>
              {error}
            </span>
          )}
        </span>
        <button className="btn primary" type="submit" disabled={busy || empty}>
          {isTask ? "Add task" : "Save"}
        </button>
      </div>
    </form>
  );
}

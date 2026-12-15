import { type FormEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import type { RecordKind } from "../lib/crm";
import { type EmailRecipient, type EmailTemplate, fetchEmailTemplates, leftToFill } from "../lib/emails";
import { errorMessage } from "../lib/errors";

interface Setup {
  recipients: EmailRecipient[];
  from: string;
  replyTo: string;
  templates: EmailTemplate[];
}

const NOBODY: Record<RecordKind, string> = {
  lead: "This lead has no email address.",
  contact: "This contact has no email address.",
  company: "No one at this company has an email address.",
  deal: "None of this deal's contacts has an email address.",
};

/**
 * The Email tab when it writes and sends (mock email-templates, frames 1 and 2): To, Template, subject and text, and
 * a foot that says who it is from and where replies go. Anything still in {{ }} is highlighted and blocks Send.
 * `tabs` is the composer's tab row, drawn inside this form so the box looks the same on every tab.
 */
export function SendEmailForm({ kind, id, tabs, onSaved, onLogInstead }: { kind: RecordKind; id: string; tabs: ReactNode; onSaved: () => void; onLogInstead: () => void }) {
  const [setup, setSetup] = useState<Setup | null>(null);
  const [to, setTo] = useState("");
  const [templateId, setTemplateId] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const [who, templates] = await Promise.all([
          api<Omit<Setup, "templates">>("GET", `/api/emails/recipients?kind=${kind}&id=${encodeURIComponent(id)}`),
          fetchEmailTemplates(),
        ]);
        if (!live) return;
        setSetup({ ...who, templates });
        setTo(who.recipients[0]?.id ?? "");
      } catch (e) {
        if (live) setError(errorMessage(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [kind, id]);

  // Only the latest fill lands: picking templates or people quickly can't leave an older answer in the form.
  const latestFill = useRef(0);

  /** Fills the template for this person; "No template" leaves what is typed. */
  async function fill(nextTemplate: string, person: string) {
    const request = ++latestFill.current;
    if (!nextTemplate || !person) return;
    try {
      const filled = await api<{ subject: string; body: string }>("POST", "/api/emails/fill", { kind, id, to: person, templateId: nextTemplate });
      if (request !== latestFill.current) return;
      setSubject(filled.subject);
      setBody(filled.body);
      setError("");
    } catch (e) {
      if (request === latestFill.current) setError(errorMessage(e));
    }
  }

  function pickTemplate(next: string) {
    setTemplateId(next);
    void fill(next, to);
  }

  // A template filled for one person names them, so picking someone else fills it again for that person.
  function pickRecipient(next: string) {
    setTo(next);
    void fill(templateId, next);
  }

  const left = leftToFill(`${subject}\n${body}`);
  const blocked = left.length > 0;
  const canSend = !busy && !blocked && to !== "" && subject.trim() !== "" && body.trim() !== "";

  async function send(event: FormEvent) {
    event.preventDefault();
    if (!canSend) return;
    setBusy(true);
    setError("");
    try {
      await api("POST", "/api/emails", { kind, id, to, subject: subject.trim(), body: body.trim() });
      setSubject("");
      setBody("");
      setTemplateId("");
      onSaved();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const recipients = setup?.recipients ?? [];
  return (
    <form className="composer" onSubmit={send} aria-label="Add to timeline">
      {tabs}
      <div className="mail-row">
        <span>To</span>
        {setup && recipients.length === 0 ? (
          <span className="faint">{NOBODY[kind]}</span>
        ) : recipients.length > 1 ? (
          <select aria-label="To" value={to} onChange={(e) => pickRecipient(e.target.value)}>
            {recipients.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name ? `${r.name} <${r.email}>` : r.email}
              </option>
            ))}
          </select>
        ) : (
          <span className="who">{recipients[0] ? (recipients[0].name ? `${recipients[0].name} <${recipients[0].email}>` : recipients[0].email) : ""}</span>
        )}
      </div>
      <label className="mail-row">
        <span>Template</span>
        <select aria-label="Template" value={templateId} disabled={!to} onChange={(e) => pickTemplate(e.target.value)}>
          <option value="">No template</option>
          {setup?.templates.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
      </label>
      <input className="subject" aria-label="Subject" placeholder="Subject" value={subject} maxLength={200} onChange={(e) => setSubject(e.target.value)} />
      <MarkedTextarea label="Email" placeholder="Write your email" value={body} onChange={setBody} />
      {(blocked || error) && (
        <p className="left" role="alert">
          {error || `Fill in ${left.map((name) => `{{${name}}}`).join(", ")} before sending.`}
        </p>
      )}
      <div className="foot">
        <span className="sent-as grow">
          {setup && (
            <>
              From <b>{setup.from}</b>. Replies go to {setup.replyTo}.
            </>
          )}
        </span>
        <button className="btn primary" type="submit" disabled={!canSend}>
          Send email
        </button>
      </div>
      <div className="mail-switch">
        <button className="link" type="button" onClick={onLogInstead}>
          Log an email sent from elsewhere
        </button>
      </div>
    </form>
  );
}

const FIELD = /(\{\{\s*[A-Za-z0-9_.]+\s*\}\})/g;

/**
 * A textarea whose {{…}} show highlighted: a copy of the text with the fields marked sits behind it, in the same
 * font and padding, and scrolls with it. The textarea stays the real control for typing, selection and screen readers.
 */
function MarkedTextarea({ label, placeholder, value, onChange }: { label: string; placeholder: string; value: string; onChange: (value: string) => void }) {
  const backdrop = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  // The box grows with the text, as the mock shows a whole email; the stylesheet's min-height is the smallest it gets.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);
  // A trailing line break needs a character after it, or the copy is one line short of the textarea.
  const parts = `${value}\n`.split(FIELD);
  return (
    <div className="marked">
      <div className="marked-back" ref={backdrop} aria-hidden="true">
        {parts.map((part, i) => (i % 2 === 1 ? <mark key={i}>{part}</mark> : part))}
      </div>
      <textarea
        ref={area}
        className="tall"
        aria-label={label}
        placeholder={placeholder}
        value={value}
        maxLength={10_000}
        onChange={(e) => onChange(e.target.value)}
        onScroll={(e) => {
          if (backdrop.current) backdrop.current.scrollTop = e.currentTarget.scrollTop;
        }}
      />
    </div>
  );
}

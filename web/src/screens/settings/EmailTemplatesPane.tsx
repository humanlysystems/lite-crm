import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { EMAIL_FIELD_BUTTONS, type EmailTemplate, fetchEmailTemplates } from "../../lib/emails";
import { EmptyRow, PaneHead, PrimaryAdd, useLoadOnOpen, usePaneActions } from "./pane-bits";

/**
 * Settings › Email templates (mock email-templates, frames 5 and 6). Shared with everyone who can work records;
 * the author or an Admin edits a template, everyone else opens it read-only with View.
 */
export function EmailTemplatesPane() {
  const [templates, setTemplates] = useState<EmailTemplate[] | null>(null);
  // undefined: no sheet; null: a new template.
  const [open, setOpen] = useState<EmailTemplate | null | undefined>(undefined);

  const load = useCallback(async () => setTemplates(await fetchEmailTemplates()), []);
  const { run, errorNote } = usePaneActions(load);
  useLoadOnOpen(run);

  const save = (template: EmailTemplate | null, body: Record<string, unknown>) =>
    run(async () => {
      await (template ? api("PATCH", `/api/email-templates/${template.id}`, body) : api("POST", "/api/email-templates", body));
      setOpen(undefined);
    });
  const remove = (template: EmailTemplate) =>
    run(async () => {
      await api("DELETE", `/api/email-templates/${template.id}`);
      setOpen(undefined);
    });

  return (
    <div className="pane">
      <PaneHead>
        <PrimaryAdd label="New template" onClick={() => setOpen(null)} />
      </PaneHead>
      <p>Emails your team sends often. Pick one in the Email tab of a lead, contact, company or deal; its fields fill in with that record’s details. Everyone on the team can use every template.</p>
      {errorNote}
      {templates && (
        <div className="list">
          {templates.length === 0 && <EmptyRow>No templates yet. Add the emails your team sends often.</EmptyRow>}
          {templates.map((t) => (
            <div className="item" key={t.id}>
              <span className="grow">
                <b>{t.name}</b>
                <span>
                  {t.subject || "No subject"}.{t.author ? ` By ${t.author.name}.` : ""}
                </span>
              </span>
              <button className="btn quiet" type="button" aria-label={`${t.canEdit ? "Edit" : "View"} ${t.name}`} onClick={() => setOpen(t)}>
                {t.canEdit ? "Edit" : "View"}
              </button>
            </div>
          ))}
        </div>
      )}
      <TemplateSheet template={open} onClose={() => setOpen(undefined)} onSave={save} onDelete={remove} />
    </div>
  );
}

/** New template / Edit template (frame 6), or the same sheet read-only for someone else's template. */
function TemplateSheet({
  template,
  onClose,
  onSave,
  onDelete,
}: {
  template: EmailTemplate | null | undefined;
  onClose: () => void;
  onSave: (template: EmailTemplate | null, body: Record<string, unknown>) => Promise<boolean>;
  onDelete: (template: EmailTemplate) => Promise<boolean>;
}) {
  const [name, setName] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const textRef = useRef<HTMLTextAreaElement>(null);
  const readOnly = template ? !template.canEdit : false;

  useEffect(() => {
    if (template === undefined) return;
    setName(template?.name ?? "");
    setSubject(template?.subject ?? "");
    setBody(template?.body ?? "");
  }, [template]);

  /** Puts {{field}} where the cursor is in the text, and leaves the cursor after it. */
  function insertField(field: string) {
    const area = textRef.current;
    const token = `{{${field}}}`;
    const start = area?.selectionStart ?? body.length;
    const end = area?.selectionEnd ?? body.length;
    setBody(body.slice(0, start) + token + body.slice(end));
    requestAnimationFrame(() => {
      area?.focus();
      area?.setSelectionRange(start + token.length, start + token.length);
    });
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void onSave(template ?? null, { name: name.trim(), subject: subject.trim(), body: body.trim() });
  }

  const title = readOnly ? template!.name : template ? "Edit template" : "New template";
  return (
    <Sheet open={template !== undefined} title={title} onClose={onClose}>
      <form onSubmit={submit}>
        <label className="dlg-field">
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required readOnly={readOnly} autoFocus={!readOnly} placeholder="What the picker shows" />
        </label>
        <label className="dlg-field">
          Subject
          <input value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={200} readOnly={readOnly} />
        </label>
        <label className="dlg-field">
          Text
          <textarea ref={textRef} className="tpl-body" value={body} onChange={(e) => setBody(e.target.value)} maxLength={10_000} readOnly={readOnly} />
        </label>
        {!readOnly && (
          <div className="chips" role="group" aria-label="Insert a field">
            <span className="lbl">Insert</span>
            {EMAIL_FIELD_BUTTONS.map((b) => (
              <button key={b.field} type="button" onClick={() => insertField(b.field)}>
                {b.label}
              </button>
            ))}
          </div>
        )}
        <div className="dlg-actions">
          {readOnly ? (
            <button className="btn" type="button" onClick={onClose}>
              Close
            </button>
          ) : (
            <>
              {template && (
                <button className="btn" type="button" style={{ marginRight: "auto" }} onClick={() => void onDelete(template)}>
                  Delete template
                </button>
              )}
              <button className="btn" type="button" onClick={onClose}>
                Cancel
              </button>
              <button className="btn primary" type="submit">
                {template ? "Save template" : "Add template"}
              </button>
            </>
          )}
        </div>
      </form>
    </Sheet>
  );
}

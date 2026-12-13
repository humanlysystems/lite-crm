import { type FormEvent, useCallback, useEffect, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import {
  type CustomField,
  type CustomFieldLists,
  FIELD_TYPE_LABEL,
  type FieldType,
  type RecordType,
  forgetCustomFields,
  choiceEdit,
} from "../../lib/custom-fields";
import { ConfirmSheet, EmptyRow, PaneHead, SectionTitle, SheetActions, useLoadOnOpen, usePaneActions } from "./pane-bits";

const RECORD_TYPES: RecordType[] = ["leads", "contacts", "companies", "deals"];
const HEADING: Record<RecordType, string> = { leads: "Leads", contacts: "Contacts", companies: "Companies", deals: "Deals" };
const NOUN: Record<RecordType, [string, string]> = { leads: ["lead", "leads"], contacts: ["contact", "contacts"], companies: ["company", "companies"], deals: ["deal", "deals"] };
const MAX_FIELDS = 30;
const FIELD_TYPES = Object.keys(FIELD_TYPE_LABEL) as FieldType[];

const count = (n: number, recordType: RecordType) => `${n} ${NOUN[recordType][n === 1 ? 0 : 1]}`;
const choiceLines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);

/** The row's second line: "Dropdown · 4 choices", else the type. */
const typeLine = (f: CustomField) => (f.type === "dropdown" ? `${FIELD_TYPE_LABEL.dropdown} · ${f.choices.length} ${f.choices.length === 1 ? "choice" : "choices"}` : FIELD_TYPE_LABEL[f.type]);

/** What the field sheet edits. `field` null: a new field of `recordType`. */
interface FieldDraft {
  recordType: RecordType;
  field: CustomField | null;
  name: string;
  type: FieldType;
  choices: string;
}

/**
 * Settings › CRM › Custom fields (Admin; mock custom-fields, frame 1). One section per record type, built like
 * Close reasons. Every change saves at once and the list comes back from the server.
 */
export function CustomFieldsPane() {
  const [lists, setLists] = useState<CustomFieldLists | null>(null);
  const [draft, setDraft] = useState<FieldDraft | null>(null);
  const [removing, setRemoving] = useState<{ recordType: RecordType; field: CustomField } | null>(null);

  const load = useCallback(async () => setLists(await api<CustomFieldLists>("GET", "/api/custom-fields")), []);
  const { run, errorNote, setError } = usePaneActions(load);
  useLoadOnOpen(run);

  const change = (action: () => Promise<unknown>) =>
    run(async () => {
      await action();
      forgetCustomFields();
    });

  function move(recordType: RecordType, index: number, by: -1 | 1) {
    const ids = lists![recordType].map((f) => f.id);
    [ids[index], ids[index + by]] = [ids[index + by]!, ids[index]!];
    void change(() => api("PUT", `/api/custom-fields/${recordType}/order`, { ids }));
  }

  function submit(form: FieldDraft) {
    const name = form.name.trim();
    if (!name) return setError("Give the field a name.");
    const choices = choiceLines(form.choices);
    if (form.type === "dropdown" && choices.length === 0) return setError("Add at least one choice, one per line.");
    setDraft(null);
    void change(() =>
      form.field
        ? api("PATCH", `/api/custom-fields/${form.field.id}`, {
            name,
            ...(form.type === "dropdown" ? { choices, renames: choiceEdit(form.field.choices, choices).renames } : {}),
          })
        : api("POST", `/api/custom-fields/${form.recordType}`, { name, type: form.type, ...(form.type === "dropdown" ? { choices } : {}) }),
    );
  }

  if (!lists) {
    return (
      <div className="pane">
        <PaneHead />
        {errorNote}
      </div>
    );
  }

  return (
    <div className="pane">
      <PaneHead />
      <p>Your own fields on leads, contacts, companies and deals. They show on the record and in its form, and in CSV import and export, the lead API and webhooks.</p>
      {errorNote}
      {RECORD_TYPES.map((recordType) => {
        const fields = lists[recordType];
        return (
          <section key={recordType} aria-label={HEADING[recordType]}>
            <SectionTitle
              addLabel="Add field"
              onAdd={fields.length >= MAX_FIELDS ? undefined : () => setDraft({ recordType, field: null, name: "", type: "text", choices: "" })}
            >
              {HEADING[recordType]}
            </SectionTitle>
            <div className="list gap">
              {fields.length === 0 && <EmptyRow>No {NOUN[recordType][0]} fields yet</EmptyRow>}
              {fields.map((f, i) => (
                <div className="item" key={f.id}>
                  <span className="grow">
                    <b>{f.name}</b>
                    <span>{typeLine(f)}</span>
                  </span>
                  <button className="btn quiet" type="button" aria-label={`Move ${f.name} up`} disabled={i === 0} onClick={() => move(recordType, i, -1)}>
                    Up
                  </button>
                  <button className="btn quiet" type="button" aria-label={`Move ${f.name} down`} disabled={i === fields.length - 1} onClick={() => move(recordType, i, 1)}>
                    Down
                  </button>
                  <button
                    className="btn quiet"
                    type="button"
                    aria-label={`Edit ${f.name}`}
                    onClick={() => setDraft({ recordType, field: f, name: f.name, type: f.type, choices: f.choices.join("\n") })}
                  >
                    Edit
                  </button>
                </div>
              ))}
            </div>
          </section>
        );
      })}
      <p className="note">Removing a field deletes its values from every record. Export first if you want to keep them.</p>

      <FieldSheet
        draft={draft}
        onClose={() => setDraft(null)}
        onSubmit={submit}
        onRemove={(recordType, field) => {
          setDraft(null);
          setRemoving({ recordType, field });
        }}
      />
      <ConfirmSheet
        open={removing !== null}
        title={`Remove ${removing?.field.name ?? ""}?`}
        sub={removing ? removeSub(removing.recordType, removing.field) : ""}
        confirmLabel="Remove field"
        onClose={() => setRemoving(null)}
        onConfirm={() => {
          const id = removing!.field.id;
          void change(() => api("DELETE", `/api/custom-fields/${id}`));
        }}
      />
    </div>
  );
}

function removeSub(recordType: RecordType, field: CustomField): string {
  const used = field.used ?? 0;
  if (used === 0) return `No ${NOUN[recordType][1]} have a value in it. This can't be undone.`;
  const plural = NOUN[recordType][1];
  return `${count(used, recordType)} ${used === 1 ? "has" : "have"} a value in it. Those values are deleted, and this can't be undone. Export your ${plural} first if you want to keep them.`;
}

/** "Dropdown. Set on 37 leads." under the edit sheet's title. */
function editSub(recordType: RecordType, field: CustomField): string {
  const used = field.used ?? 0;
  return `${FIELD_TYPE_LABEL[field.type]}. ${used === 0 ? `Not set on any ${NOUN[recordType][0]} yet.` : `Set on ${count(used, recordType)}.`}`;
}

function FieldSheet({
  draft,
  onClose,
  onSubmit,
  onRemove,
}: {
  draft: FieldDraft | null;
  onClose: () => void;
  onSubmit: (draft: FieldDraft) => void;
  onRemove: (recordType: RecordType, field: CustomField) => void;
}) {
  const [form, setForm] = useState<FieldDraft | null>(draft);
  useEffect(() => setForm(draft), [draft]);
  const adding = draft?.field === null;
  const noun = draft ? NOUN[draft.recordType][0] : "";
  // An edit that takes choices away clears them from the records that hold them: the sheet says how many.
  const dropped = form?.field ? choiceEdit(form.field.choices, choiceLines(form.choices)).removed : [];
  const clearing = dropped.reduce((sum, choice) => sum + (form?.field?.choiceCounts?.[choice] ?? 0), 0);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (form) onSubmit(form);
  }

  return (
    <Sheet
      open={draft !== null}
      title={adding ? `Add ${noun} field` : `Edit ${noun} field`}
      sub={draft?.field ? editSub(draft.recordType, draft.field) : `It shows on every ${noun}, after the built-in details.`}
      onClose={onClose}
    >
      {form && (
        <form onSubmit={submit}>
          <label className="dlg-field">
            Name
            <input value={form.name} maxLength={60} required autoFocus onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </label>
          {adding && (
            <>
              <label className="dlg-field">
                Type
                <select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value as FieldType })}>
                  {FIELD_TYPES.map((type) => (
                    <option key={type} value={type}>
                      {FIELD_TYPE_LABEL[type]}
                    </option>
                  ))}
                </select>
              </label>
              <p className="faint" style={{ fontSize: ".8125rem", margin: "-6px 0 12px" }}>
                The type can't be changed after the field is added.
              </p>
            </>
          )}
          {form.type === "dropdown" && (
            <label className="dlg-field">
              Choices, one per line
              <textarea rows={5} value={form.choices} onChange={(e) => setForm({ ...form, choices: e.target.value })} />
            </label>
          )}
          {clearing > 0 && (
            <p className="faint" style={{ fontSize: ".8125rem", margin: "-6px 0 12px" }}>
              {count(clearing, form.recordType)} {clearing === 1 ? "has" : "have"} a removed choice. It is cleared from {clearing === 1 ? "it" : "them"}.
            </p>
          )}
          {form.field && (
            <p className="sub" style={{ margin: "0 0 14px" }}>
              <button className="btn quiet" type="button" onClick={() => onRemove(form.recordType, form.field!)}>
                Remove field
              </button>
            </p>
          )}
          <SheetActions submitLabel={adding ? "Add field" : "Save field"} onCancel={onClose} />
        </form>
      )}
    </Sheet>
  );
}

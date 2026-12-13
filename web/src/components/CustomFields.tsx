import { Fragment } from "react";
import { type CustomDraft, type CustomField, type CustomValues, displayValue } from "../lib/custom-fields";

/**
 * A record's custom fields under its built-in details (mock custom-fields, frame 5), in their set order. A field
 * with no value isn't shown, and with none set the list isn't drawn at all.
 */
export function CustomFieldProps({ fields, values }: { fields: CustomField[]; values: CustomValues }) {
  const shown = fields.filter((f) => values[f.id] !== undefined);
  if (shown.length === 0) return null;
  return (
    <dl className="props">
      {shown.map((field) => {
        const value = values[field.id]!;
        const text = displayValue(field, value);
        return (
          <Fragment key={field.id}>
            <dt>{field.name}</dt>
            <dd className={field.type === "long_text" ? "typed-text" : undefined}>
              {field.type === "link" && typeof value === "string" ? (
                <a className="plain" href={value} target="_blank" rel="noopener noreferrer">
                  {text}
                </a>
              ) : (
                text
              )}
            </dd>
          </Fragment>
        );
      })}
    </dl>
  );
}

/**
 * The custom fields of a record's form (mock custom-fields, frame 6): one input per field, drawn as its type,
 * after the built-in fields. All optional.
 */
export function CustomFieldInputs({ fields, draft, onChange }: { fields: CustomField[]; draft: CustomDraft; onChange: (draft: CustomDraft) => void }) {
  if (fields.length === 0) return null;
  const set = (id: string, value: string | boolean) => onChange({ ...draft, [id]: value });
  const text = (id: string) => String(draft[id] ?? "");
  return (
    <div className="field-row sheet-rows">
      {fields.map((field) =>
        field.type === "checkbox" ? (
          <label className="check-row" key={field.id}>
            <input type="checkbox" checked={draft[field.id] === true} onChange={(e) => set(field.id, e.target.checked)} />
            {field.name}
          </label>
        ) : (
          <label className="dlg-field" key={field.id}>
            {field.name}
            {field.type === "long_text" ? (
              <textarea value={text(field.id)} maxLength={5000} onChange={(e) => set(field.id, e.target.value)} />
            ) : field.type === "dropdown" ? (
              <select value={text(field.id)} onChange={(e) => set(field.id, e.target.value)}>
                <option value="" />
                {field.choices.map((choice) => (
                  <option key={choice}>{choice}</option>
                ))}
              </select>
            ) : field.type === "number" ? (
              <input className="num" inputMode="decimal" value={text(field.id)} onChange={(e) => set(field.id, e.target.value)} />
            ) : field.type === "date" ? (
              <input type="date" value={text(field.id)} onChange={(e) => set(field.id, e.target.value)} />
            ) : field.type === "link" ? (
              <input type="url" value={text(field.id)} maxLength={1000} placeholder="https://" onChange={(e) => set(field.id, e.target.value)} />
            ) : (
              <input value={text(field.id)} maxLength={500} onChange={(e) => set(field.id, e.target.value)} />
            )}
          </label>
        ),
      )}
    </div>
  );
}

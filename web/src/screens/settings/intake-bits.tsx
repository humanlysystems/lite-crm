import { useState } from "react";
import { personLabel, usePeople } from "../../lib/directory";

/** Who new leads from a source go to. Empty = the Unassigned list. */
export function DefaultOwnerField({ value, onChange }: { value: string; onChange: (ownerId: string) => void }) {
  const people = usePeople();
  return (
    <label className="dlg-field">
      New leads go to
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Unassigned</option>
        {people.map((p) => (
          <option key={p.id} value={p.id}>
            {personLabel(p)}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Copies text and says so for a moment. The clipboard can be refused (no permission, insecure page): say that too. */
export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState("done");
    } catch {
      setState("failed");
    }
    setTimeout(() => setState("idle"), 1600);
  }
  return (
    <button className="btn" type="button" onClick={() => void copy()}>
      {state === "done" ? "Copied" : state === "failed" ? "Select and copy it" : label}
    </button>
  );
}

/** A key or secret, shown once right after it's made. */
export function ShowOnce({ label, value }: { label: string; value: string }) {
  return (
    <>
      <p className="sub" style={{ margin: "0 0 8px" }}>
        {label} It's shown only now: copy it somewhere safe. If it's lost, make a new one.
      </p>
      <div className="secret">
        <code aria-label={label}>{value}</code>
        <CopyButton text={value} />
      </div>
    </>
  );
}

export const whenUsed = (iso: string | null) =>
  iso ? `Last used ${new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}` : "Not used yet";

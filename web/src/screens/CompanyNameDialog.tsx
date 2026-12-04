import { type FormEvent, useState } from "react";
import { Sheet } from "../components/Sheet";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";

/** Asked once, of an Admin, while no company name is set (design §1). "Not now" asks again next sign-in. */
export function CompanyNameDialog({ onSaved }: { onSaved: (name: string) => void }) {
  const [open, setOpen] = useState(true);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const { company } = await api<{ company: { name: string } }>("PUT", "/api/settings/company", { name });
      onSaved(company.name);
      setOpen(false);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open={open} title="What's your company called?" sub="Shown in the sidebar and in email footers. You can change it later in Settings." onClose={() => setOpen(false)}>
      <form onSubmit={save}>
        <label className="dlg-field">
          Company name
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} required autoFocus />
        </label>
        {error && (
          <p className="err" role="alert">
            {error}
          </p>
        )}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={() => setOpen(false)}>
            Not now
          </button>
          <button className="btn primary" type="submit" disabled={busy}>
            Save
          </button>
        </div>
      </form>
    </Sheet>
  );
}

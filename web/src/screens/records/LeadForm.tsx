import { type FormEvent, useState } from "react";
import { CustomFieldInputs } from "../../components/CustomFields";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import type { Lead } from "../../lib/crm";
import { useCustomFieldForm } from "../../lib/custom-fields";
import { errorMessage } from "../../lib/errors";

interface LeadFormProps {
  open: boolean;
  /** Absent: create a new lead. Present: edit this one. */
  lead?: Lead;
  onClose: () => void;
  /**
   * `lead` is absent only when a new lead was deduped into another rep's lead that this person can't see
   * ("Sales see only their own records"): the server confirms the merge but doesn't return that lead.
   */
  onSaved: (result: { lead?: Lead; deduped?: boolean }) => void;
}

const blank = { name: "", email: "", phone: "", companyName: "", title: "", message: "" };

export function LeadForm({ open, lead, onClose, onSaved }: LeadFormProps) {
  const [form, setForm] = useState(() =>
    lead ? { name: lead.name, email: lead.email ?? "", phone: lead.phone, companyName: lead.companyName, title: lead.title, message: lead.message } : blank,
  );
  const customForm = useCustomFieldForm("leads", lead?.custom);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = (key: keyof typeof blank) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!form.name.trim() && !form.email.trim()) {
      setError("Add a name or an email.");
      return;
    }
    const custom = customForm.changes();
    if ("error" in custom) {
      setError(custom.error);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const body = { ...form, custom: custom.changes };
      const result = lead
        ? await api<{ lead: Lead }>("PATCH", `/api/leads/${lead.id}`, { ...body, version: lead.version })
        : await api<{ lead?: Lead; deduped: boolean }>("POST", "/api/leads", body);
      if (!lead) setForm(blank);
      customForm.reset();
      onSaved(result);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open={open} title={lead ? "Edit lead" : "New lead"} onClose={onClose}>
      <form onSubmit={save}>
        <div className="field-row sheet-rows">
          <label className="dlg-field">
            Name
            <input value={form.name} onChange={set("name")} maxLength={200} autoFocus />
          </label>
          <label className="dlg-field">
            Email
            <input type="email" value={form.email} onChange={set("email")} maxLength={254} />
          </label>
          <label className="dlg-field">
            Company
            <input value={form.companyName} onChange={set("companyName")} maxLength={200} />
          </label>
          <label className="dlg-field">
            Job title
            <input value={form.title} onChange={set("title")} maxLength={120} />
          </label>
          <label className="dlg-field">
            Phone
            <input type="tel" value={form.phone} onChange={set("phone")} maxLength={40} />
          </label>
          <label className="dlg-field">
            Message
            <textarea value={form.message} onChange={set("message")} maxLength={5000} />
          </label>
        </div>
        <CustomFieldInputs fields={customForm.fields} draft={customForm.draft} onChange={customForm.setDraft} />
        {error && (
          <p className="err" role="alert">
            {error}
          </p>
        )}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit" disabled={busy}>
            {lead ? "Save" : "Add lead"}
          </button>
        </div>
      </form>
    </Sheet>
  );
}

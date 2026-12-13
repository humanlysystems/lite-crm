import { type FormEvent, useState } from "react";
import { CustomFieldInputs } from "../../components/CustomFields";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import type { Company } from "../../lib/crm";
import { useCustomFieldForm } from "../../lib/custom-fields";
import { errorMessage } from "../../lib/errors";

interface CompanyFormProps {
  open: boolean;
  company?: Company;
  onClose: () => void;
  onSaved: (company: Company) => void;
}

const blank = { name: "", domain: "", industry: "", size: "", country: "" };

export function CompanyForm({ open, company, onClose, onSaved }: CompanyFormProps) {
  const [form, setForm] = useState(() =>
    company ? { name: company.name, domain: company.domain ?? "", industry: company.industry, size: company.size, country: company.country } : blank,
  );
  const customForm = useCustomFieldForm("companies", company?.custom);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = (key: keyof typeof blank) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });

  async function save(event: FormEvent) {
    event.preventDefault();
    const custom = customForm.changes();
    if ("error" in custom) {
      setError(custom.error);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const { company: saved } = company
        ? await api<{ company: Company }>("PATCH", `/api/companies/${company.id}`, { ...form, custom: custom.changes, version: company.version })
        : await api<{ company: Company }>("POST", "/api/companies", { ...form, custom: custom.changes });
      if (!company) setForm(blank);
      customForm.reset();
      onSaved(saved);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open={open} title={company ? "Edit company" : "New company"} onClose={onClose}>
      <form onSubmit={save}>
        <div className="field-row sheet-rows">
          <label className="dlg-field">
            Name
            <input value={form.name} onChange={set("name")} maxLength={200} required autoFocus />
          </label>
          <label className="dlg-field">
            Website domain
            <input placeholder="acme.example" value={form.domain} onChange={set("domain")} maxLength={253} />
          </label>
          <label className="dlg-field">
            Industry
            <input value={form.industry} onChange={set("industry")} maxLength={120} />
          </label>
          <label className="dlg-field">
            Size
            <input placeholder="e.g. 50–200" value={form.size} onChange={set("size")} maxLength={40} />
          </label>
          <label className="dlg-field">
            Country
            <input value={form.country} onChange={set("country")} maxLength={80} />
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
            {company ? "Save" : "Add company"}
          </button>
        </div>
      </form>
    </Sheet>
  );
}

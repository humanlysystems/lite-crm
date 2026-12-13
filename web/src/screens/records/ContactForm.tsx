import { type FormEvent, useState } from "react";
import { CompanyPicker } from "../../components/CompanyPicker";
import { CustomFieldInputs } from "../../components/CustomFields";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import type { Contact } from "../../lib/crm";
import { useCustomFieldForm } from "../../lib/custom-fields";
import { errorMessage } from "../../lib/errors";

interface ContactFormProps {
  open: boolean;
  contact?: Contact;
  /** Pre-fills the company when adding a contact from a company's panel. */
  company?: { id: string; name: string };
  onClose: () => void;
  onSaved: (contact: Contact) => void;
}

const blank = { firstName: "", lastName: "", email: "", phone: "", title: "", linkedinUrl: "" };

export function ContactForm({ open, contact, company, onClose, onSaved }: ContactFormProps) {
  const [form, setForm] = useState(() =>
    contact
      ? { firstName: contact.firstName, lastName: contact.lastName, email: contact.email ?? "", phone: contact.phone, title: contact.title, linkedinUrl: contact.linkedinUrl }
      : blank,
  );
  const [pick, setPick] = useState(contact?.company ?? company ?? null);
  const customForm = useCustomFieldForm("contacts", contact?.custom);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = (key: keyof typeof blank) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!form.firstName.trim() && !form.lastName.trim() && !form.email.trim()) {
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
    // On an edit, the company is sent only when the person changed it. The current link may be to a company they
    // can't open (another rep's, hidden or shown read-only), which the server refuses to (re)assign; an unchanged
    // link must not be sent back as a new choice, nor a hidden one as "no company".
    const originalCompanyId = contact ? (contact.companyHidden ? undefined : (contact.company?.id ?? null)) : undefined;
    const pickedCompanyId = pick?.id ?? null;
    const companyChanged = !contact || (contact.companyHidden ? pick !== null : pickedCompanyId !== originalCompanyId);
    const body = { ...form, custom: custom.changes, ...(companyChanged ? { companyId: pickedCompanyId } : {}) };
    try {
      const { contact: saved } = contact
        ? await api<{ contact: Contact }>("PATCH", `/api/contacts/${contact.id}`, { ...body, version: contact.version })
        : await api<{ contact: Contact }>("POST", "/api/contacts", body);
      if (!contact) {
        setForm(blank);
        setPick(company ?? null);
      }
      customForm.reset();
      onSaved(saved);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open={open} title={contact ? "Edit contact" : "New contact"} onClose={onClose}>
      <form onSubmit={save}>
        <div className="field-row sheet-rows">
          <label className="dlg-field">
            First name
            <input value={form.firstName} onChange={set("firstName")} maxLength={100} autoFocus />
          </label>
          <label className="dlg-field">
            Last name
            <input value={form.lastName} onChange={set("lastName")} maxLength={100} />
          </label>
          <label className="dlg-field">
            Email
            <input type="email" value={form.email} onChange={set("email")} maxLength={254} />
          </label>
          <label className="dlg-field">
            Phone
            <input type="tel" value={form.phone} onChange={set("phone")} maxLength={40} />
          </label>
          <label className="dlg-field">
            Job title
            <input value={form.title} onChange={set("title")} maxLength={120} />
          </label>
          <div className="dlg-field">
            <span>Company</span>
            <CompanyPicker value={pick} onChange={setPick} />
          </div>
          <label className="dlg-field">
            LinkedIn
            <input type="url" placeholder="https://www.linkedin.com/in/…" value={form.linkedinUrl} onChange={set("linkedinUrl")} maxLength={300} />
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
            {contact ? "Save" : "Add contact"}
          </button>
        </div>
      </form>
    </Sheet>
  );
}

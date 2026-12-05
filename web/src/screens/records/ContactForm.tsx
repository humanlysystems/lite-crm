import { type FormEvent, useState } from "react";
import { CompanyPicker } from "../../components/CompanyPicker";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import type { Contact } from "../../lib/crm";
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = (key: keyof typeof blank) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!form.firstName.trim() && !form.lastName.trim() && !form.email.trim()) {
      setError("Add a name or an email.");
      return;
    }
    setBusy(true);
    setError("");
    // A company hidden from this reader (another rep's) is left as it is unless they pick a new one.
    const keepHiddenCompany = contact?.companyHidden && pick === null;
    const body = keepHiddenCompany ? form : { ...form, companyId: pick?.id ?? null };
    try {
      const { contact: saved } = contact
        ? await api<{ contact: Contact }>("PATCH", `/api/contacts/${contact.id}`, { ...body, version: contact.version })
        : await api<{ contact: Contact }>("POST", "/api/contacts", body);
      if (!contact) {
        setForm(blank);
        setPick(company ?? null);
      }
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
        <div className="field-row">
          <label className="dlg-field">
            First name
            <input value={form.firstName} onChange={set("firstName")} maxLength={100} autoFocus />
          </label>
          <label className="dlg-field">
            Last name
            <input value={form.lastName} onChange={set("lastName")} maxLength={100} />
          </label>
        </div>
        <div className="field-row">
          <label className="dlg-field">
            Email
            <input type="email" value={form.email} onChange={set("email")} maxLength={254} />
          </label>
          <label className="dlg-field">
            Phone
            <input type="tel" value={form.phone} onChange={set("phone")} maxLength={40} />
          </label>
        </div>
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

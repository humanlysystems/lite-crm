import { type ChangeEvent, type FormEvent, useCallback, useEffect, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { ApiError, api } from "../../lib/api";
import type { TaxId } from "../../lib/invoices";
import { type Me, hasAnyRole } from "../../lib/types";
import type { Person } from "./PeoplePane";
import { FaintNote, PaneHead, PrimaryAdd, SheetActions, useLoadOnOpen, usePaneActions } from "./pane-bits";

interface Profile {
  legalName: string;
  tradingName: string;
  address: string;
  country: string;
  billingEmail: string;
  phone: string;
  website: string;
  hasLogo: boolean;
  hasIcon: boolean;
  hasSeal: boolean;
}
type Fields = Omit<Profile, "hasLogo" | "hasIcon" | "hasSeal">;
type Slot = "logo" | "icon" | "seal";

// Mock order and labels (M:1857-1863). Country and Website are app-only: invoices print them.
const FIELDS: { key: keyof Fields; label: string; type?: string; placeholder?: string }[] = [
  { key: "legalName", label: "Legal name" },
  { key: "tradingName", label: "Trading name" },
  { key: "address", label: "Address" },
  { key: "country", label: "Country" },
  { key: "billingEmail", label: "Billing email", type: "email" },
  { key: "phone", label: "Phone" },
  { key: "website", label: "Website", type: "url", placeholder: "https://" },
];

// Mock copy (M:1854-1857), word for word.
const SLOTS: { slot: Slot; label: string; help: string }[] = [
  { slot: "logo", label: "Logo", help: "Your full logo, any shape: wide, tall or square. Shown up to 200 × 64 on invoices and documents." },
  {
    slot: "icon",
    label: "Icon",
    help: "Square, at least 256 × 256. Used where the full logo doesn't fit: browser tab, email headers, the signing page, compact invoices.",
  },
  { slot: "seal", label: "Company seal", help: "Transparent PNG. Never shown as a link, only drawn into PDFs. Each use is logged." },
];

/** Uploads the raw file; the server reads its type from the bytes, not the name. */
async function uploadImage(slot: Slot, file: File): Promise<void> {
  const res = await fetch(`/api/billing/profile/${slot}`, {
    method: "PUT",
    headers: { "X-Requested-With": "lite-crm" },
    credentials: "same-origin",
    body: file,
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    throw new ApiError(res.status, data?.error?.code ?? "internal", data?.error?.message ?? "Upload failed. Try again.");
  }
}

const fieldsOf = ({ hasLogo: _logo, hasIcon: _icon, hasSeal: _seal, ...fields }: Profile): Fields => fields;
const personName = (p: Pick<Person, "name" | "email">) => p.name || p.email;

export type BusinessTab = "details" | "tax-ids" | "branding";

/**
 * Settings › Business profile: Details, Tax IDs, and Branding (logo, icon, seal and who can apply it).
 * Admin changes it; Accounts open it for the tax and company IDs they manage (the server checks both).
 * Sent invoices keep the details they were sent with.
 */
export function BusinessPane({ me, tab }: { me: Me; tab: BusinessTab }) {
  const isAdmin = hasAnyRole(me.user, "admin");
  const [profile, setProfile] = useState<Profile | null>(null);
  const [fields, setFields] = useState<Fields | null>(null);
  const [taxIds, setTaxIds] = useState<TaxId[] | null>(null);
  // People are Admin-only data; Accounts don't see who can apply the seal.
  const [team, setTeam] = useState<Person[] | null>(null);
  const [imageVersion, setImageVersion] = useState(0);
  const [editingId, setEditingId] = useState<TaxId | "new" | null>(null);
  const [choosingSealers, setChoosingSealers] = useState(false);

  const load = useCallback(async () => {
    const [p, t, u] = await Promise.all([
      api<Profile>("GET", "/api/billing/profile"),
      api<{ taxIds: TaxId[] }>("GET", "/api/billing/tax-ids"),
      isAdmin ? api<{ users: Person[] }>("GET", "/api/users") : Promise.resolve(null),
    ]);
    setProfile(p);
    setFields(fieldsOf(p));
    setTaxIds(t.taxIds);
    setTeam(u?.users ?? null);
  }, [isAdmin]);
  const { run, errorNote } = usePaneActions(load);
  useLoadOnOpen(run);

  if (!profile || !fields || !taxIds) {
    return (
      <div className="pane">
        <PaneHead />
        {errorNote}
      </div>
    );
  }

  /** Saves the profile when a field is left changed: the mock has no Save button. */
  function saveFieldsIfChanged() {
    const saved = fieldsOf(profile!);
    if (FIELDS.every((f) => fields![f.key] === saved[f.key])) return;
    void run(() => api("PUT", "/api/billing/profile", fields));
  }

  function pick(slot: Slot, event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    void run(async () => {
      await uploadImage(slot, file);
      setImageVersion((v) => v + 1);
    });
  }

  const has: Record<Slot, boolean> = { logo: profile.hasLogo, icon: profile.hasIcon, seal: profile.hasSeal };
  const sealers = team?.filter((p) => p.active === 1 && p.canApplySeal === 1) ?? [];

  return (
    <div className="pane">
      <PaneHead>{tab === "tax-ids" && <PrimaryAdd label="Add ID" onClick={() => setEditingId("new")} />}</PaneHead>
      {tab === "details" && <p>Printed on invoices and filled into documents. Only Admins can change it, and every change is logged.</p>}
      {tab === "tax-ids" && <p>Tax and company registrations, such as TRN, GSTIN, VAT number or trade licence. Switch on the ones invoices should print.</p>}
      {tab === "branding" && <p>Your logo, icon and company seal, and who may apply the seal.</p>}
      {errorNote}
      {tab === "details" && (
        <div className="field-row">
          {FIELDS.map((f) => (
            <FieldRow
              key={f.key}
              id={`bp-${f.key}`}
              label={f.label}
              type={f.type}
              placeholder={f.placeholder}
              value={fields[f.key]}
              disabled={!isAdmin}
              onChange={(value) => setFields({ ...fields, [f.key]: value })}
              onCommit={saveFieldsIfChanged}
            />
          ))}
        </div>
      )}

      {tab === "branding" && (
        <div className="list">
          {SLOTS.map((s) => (
            <div className="item media" key={s.slot}>
              <ImagePreview slot={s.slot} present={has[s.slot]} version={imageVersion} />
              <span className="grow">
                <b>{s.label}</b>
                <span>{s.help}</span>
              </span>
              {isAdmin && (
                <>
                  <label className="btn">
                    {has[s.slot] ? "Replace" : "Upload"}
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      className="sr-only"
                      aria-label={`${s.label} file`}
                      onChange={(e) => pick(s.slot, e)}
                    />
                  </label>
                  {has[s.slot] && (
                    <button
                      className="btn quiet"
                      type="button"
                      aria-label={`Remove ${s.label.toLowerCase()}`}
                      onClick={() => void run(() => api("DELETE", `/api/billing/profile/${s.slot}`))}
                    >
                      Remove
                    </button>
                  )}
                </>
              )}
            </div>
          ))}
          {team && (
            <div className="item">
              <span className="grow">
                <b>Who can apply the seal</b>
                <span>{sealers.length ? sealers.map(personName).join(", ") : "Nobody yet"}</span>
              </span>
              <button className="btn quiet" type="button" onClick={() => setChoosingSealers(true)}>
                Change
              </button>
            </div>
          )}
        </div>
      )}

      {tab === "tax-ids" && (
        <>
          <div className="list">
            {taxIds.length === 0 && (
              <div className="item empty-row">
                <span className="grow">None yet. Add your VAT, GST or TRN number to print it on invoices.</span>
              </div>
            )}
            {taxIds.map((t) => (
              <div className="item" key={t.id}>
                <span className="grow">
                  <b>{t.label}</b>
                  <span className="num">{t.value}</span>
                </span>
                <label className="switch-note">
                  On invoices
                  <input
                    type="checkbox"
                    className="switch"
                    checked={t.showOnInvoice}
                    aria-label={`Show ${t.label} on invoices`}
                    onChange={(e) => void run(() => api("PATCH", `/api/billing/tax-ids/${t.id}`, { showOnInvoice: e.target.checked }))}
                  />
                </label>
                <button className="btn quiet" type="button" aria-label={`Edit ${t.label}`} onClick={() => setEditingId(t)}>
                  Edit
                </button>
                <button
                  className="btn quiet"
                  type="button"
                  aria-label={`Remove ${t.label}`}
                  onClick={() => void run(() => api("DELETE", `/api/billing/tax-ids/${t.id}`))}
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
          <FaintNote>Removing an ID doesn't change invoices already sent.</FaintNote>
        </>
      )}

      <TaxIdSheet
        target={editingId}
        onClose={() => setEditingId(null)}
        onSave={(target, body) =>
          run(() => (target === "new" ? api("POST", "/api/billing/tax-ids", body) : api("PATCH", `/api/billing/tax-ids/${target.id}`, body)))
        }
      />
      {team && (
        <SealersSheet
          open={choosingSealers}
          team={team}
          onClose={() => setChoosingSealers(false)}
          onSwitch={(person, on) => void run(() => api("PATCH", `/api/users/${person.id}`, { canApplySeal: on }))}
        />
      )}
    </div>
  );
}

function FieldRow(props: {
  id: string;
  label: string;
  type?: string;
  placeholder?: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
  onCommit: () => void;
}) {
  return (
    <>
      <label htmlFor={props.id}>{props.label}</label>
      <input
        id={props.id}
        type={props.type ?? "text"}
        value={props.value}
        placeholder={props.placeholder}
        maxLength={props.id === "bp-address" ? 1000 : 254}
        disabled={props.disabled}
        onChange={(e) => props.onChange(e.target.value)}
        onBlur={props.onCommit}
        onKeyDown={(e) => e.key === "Enter" && props.onCommit()}
      />
    </>
  );
}

/** The seal as a data URL from the Admin-only preview (the seal has no URL of its own), or null. */
function useSealPreview(present: boolean, version: number): string | null {
  const [image, setImage] = useState<string | null>(null);
  useEffect(() => {
    if (!present) {
      setImage(null);
      return;
    }
    let live = true;
    api<{ image: string }>("GET", "/api/billing/profile/seal-preview").then(
      (r) => live && setImage(r.image),
      () => live && setImage(null),
    );
    return () => {
      live = false;
    };
  }, [present, version]);
  return image;
}

/** The logo in its 200 × 64 dashed box, icon and seal in 64 × 64 ones, each showing the image as in the mock. */
function ImagePreview({ slot, present, version }: { slot: Slot; present: boolean; version: number }) {
  const sealImage = useSealPreview(slot === "seal" && present, version);
  const source = slot === "seal" ? sealImage : present ? `/api/billing/profile/${slot}?v=${version}` : null;
  const content = source ? (
    <img src={source} alt="" />
  ) : (
    <span className="faint" style={{ fontSize: ".72rem" }}>
      {present ? "Seal" : "None"}
    </span>
  );
  return slot === "logo" ? (
    <span className="logo-box">{content}</span>
  ) : (
    <span className="upload">
      <span className="thumb">{content}</span>
    </span>
  );
}

interface TaxIdBody {
  label: string;
  value: string;
  showOnInvoice: boolean;
}

function TaxIdSheet({
  target,
  onClose,
  onSave,
}: {
  target: TaxId | "new" | null;
  onClose: () => void;
  onSave: (target: TaxId | "new", body: TaxIdBody) => Promise<boolean>;
}) {
  const [form, setForm] = useState<TaxIdBody>({ label: "", value: "", showOnInvoice: true });
  useEffect(() => {
    if (target)
      setForm(
        target === "new" ? { label: "", value: "", showOnInvoice: true } : { label: target.label, value: target.value, showOnInvoice: target.showOnInvoice },
      );
  }, [target]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (target && (await onSave(target, { ...form, label: form.label.trim(), value: form.value.trim() }))) onClose();
  }

  return (
    <Sheet
      open={target !== null}
      title={target === "new" ? "Add ID" : "Edit ID"}
      sub="A tax or company registration: TRN, GSTIN, VAT number, D-U-N-S, trade licence."
      onClose={onClose}
    >
      <form onSubmit={submit}>
        <label className="dlg-field">
          Label
          <input value={form.label} maxLength={60} required autoFocus placeholder="TRN (VAT)" onChange={(e) => setForm({ ...form, label: e.target.value })} />
        </label>
        <label className="dlg-field">
          Number
          <input value={form.value} maxLength={80} required className="num" onChange={(e) => setForm({ ...form, value: e.target.value })} />
        </label>
        <label className="check-row" style={{ marginBottom: 14 }}>
          <input type="checkbox" checked={form.showOnInvoice} onChange={(e) => setForm({ ...form, showOnInvoice: e.target.checked })} />
          Print on invoices
        </label>
        <SheetActions submitLabel={target === "new" ? "Add ID" : "Save ID"} onCancel={onClose} />
      </form>
    </Sheet>
  );
}

/** "Who can apply the seal" › Change: the Can apply company seal permission, one switch per active person. */
function SealersSheet({
  open,
  team,
  onClose,
  onSwitch,
}: {
  open: boolean;
  team: Person[];
  onClose: () => void;
  onSwitch: (person: Person, on: boolean) => void;
}) {
  return (
    <Sheet open={open} title="Who can apply the seal" sub="The same permission as in People. Every use of the seal is in the audit log." onClose={onClose}>
      <div className="list">
        {team
          .filter((p) => p.active === 1)
          .map((p) => (
            <label className="item" key={p.id}>
              <span className="grow">
                <b>{personName(p)}</b>
                <span>{p.email}</span>
              </span>
              <input
                type="checkbox"
                className="switch"
                aria-label={`${personName(p)} can apply the seal`}
                checked={p.canApplySeal === 1}
                onChange={(e) => onSwitch(p, e.target.checked)}
              />
            </label>
          ))}
      </div>
      <div className="dlg-actions" style={{ marginTop: 14 }}>
        <button className="btn primary" type="button" onClick={onClose}>
          Done
        </button>
      </div>
    </Sheet>
  );
}

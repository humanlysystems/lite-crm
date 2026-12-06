import { type ChangeEvent, type FormEvent, useCallback, useContext, useEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { SaveStatus } from "../../components/SaveStatus";
import { Sheet } from "../../components/Sheet";
import { ApiError, api } from "../../lib/api";
import { type BusinessProfile, type BusinessProfileSummary, formatNumber, loadProfiles, profileCode, profileName } from "../../lib/business-profiles";
import { useCurrencies } from "../../lib/deals";
import type { TaxId } from "../../lib/invoices";
import { Link, navigate } from "../../lib/router";
import { type Me, hasAnyRole } from "../../lib/types";
import type { Person } from "./PeoplePane";
import { ProfileBankAccounts } from "./ProfileBankAccounts";
import { ProfileNumbering } from "./ProfileNumbering";
import {
  ConfirmSheet,
  DefaultPick,
  FaintNote,
  PaneHead,
  PrimaryAdd,
  SectionTitle,
  SettingsPageContext,
  SheetActions,
  useLoadOnOpen,
  usePaneActions,
} from "./pane-bits";

// Settings › Business profiles (business-entities mock): one row per legal entity we invoice from. Add business
// profile opens the new profile's own page (frame 2a); the pencil opens an existing one (frame 2b) with its
// Details, Tax IDs, Branding, Bank accounts and Invoice numbers tabs. Admin changes identity and the default;
// Accounts open it for the tax IDs, bank accounts and numbering they manage (the server checks every call).

type Fields = Pick<BusinessProfile, "legalName" | "tradingName" | "address" | "country" | "defaultCurrency" | "billingEmail" | "phone" | "website">;
type TextField = Exclude<keyof Fields, "defaultCurrency">;
type Slot = "logo" | "icon" | "seal";

const EMPTY_FIELDS: Fields = {
  legalName: "",
  tradingName: "",
  address: "",
  country: "",
  defaultCurrency: "",
  billingEmail: "",
  phone: "",
  website: "",
};

// Mock order and labels (frame 2a): Default currency sits after Country.
const FIELDS_BEFORE_CURRENCY: { key: TextField; label: string; type?: string; placeholder?: string }[] = [
  { key: "legalName", label: "Legal name" },
  { key: "tradingName", label: "Trading name" },
  { key: "address", label: "Address" },
  { key: "country", label: "Country" },
];
const FIELDS_AFTER_CURRENCY: { key: TextField; label: string; type?: string; placeholder?: string }[] = [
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

const PROFILE_TABS = [
  { slug: "details", label: "Details" },
  { slug: "tax-ids", label: "Tax IDs" },
  { slug: "branding", label: "Branding" },
  { slug: "bank-accounts", label: "Bank accounts" },
  { slug: "invoice-numbers", label: "Invoice numbers" },
] as const;
type ProfileTab = (typeof PROFILE_TABS)[number]["slug"];
const isProfileTab = (slug: string | undefined): slug is ProfileTab => PROFILE_TABS.some((t) => t.slug === slug);

const LIST_PATH = "/settings/business";
const profilePath = (id: string, tab: ProfileTab = "details") => `${LIST_PATH}/${id}/${tab}`;

/** Uploads the raw file; the server reads its type from the bytes, not the name. */
async function uploadImage(profileId: string, slot: Slot, file: File): Promise<void> {
  const res = await fetch(`/api/billing/profiles/${encodeURIComponent(profileId)}/${slot}`, {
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

const fieldsOf = (p: BusinessProfile): Fields => ({
  legalName: p.legalName,
  tradingName: p.tradingName,
  address: p.address,
  country: p.country,
  defaultCurrency: p.defaultCurrency,
  billingEmail: p.billingEmail,
  phone: p.phone,
  website: p.website,
});
const personName = (p: Pick<Person, "name" | "email">) => p.name || p.email;

/** /settings/business, /settings/business/new or /settings/business/<id>/<tab>. */
export function BusinessProfilesPane({ me, sub }: { me: Me; sub: string[] }) {
  const [first, second] = sub;
  // Before profiles, the single profile's tabs had these URLs: they open the default profile's same tab.
  const oldTab = first === "details" || first === "tax-ids" || first === "branding" ? first : null;
  useEffect(() => {
    if (!oldTab) return;
    void loadProfiles().then(
      (list) => {
        const fallback = list.find((p) => p.isDefault) ?? list[0];
        navigate(fallback ? profilePath(fallback.id, oldTab) : LIST_PATH, { replace: true });
      },
      () => navigate(LIST_PATH, { replace: true }),
    );
  }, [oldTab]);

  if (oldTab) return null;
  if (!first) return <ProfileList me={me} />;
  if (first === "new") return <NewProfile me={me} />;
  return <ProfilePage key={first} me={me} id={first} tab={isProfileTab(second) ? second : "details"} />;
}

// --- 1. The list --------------------------------------------------------------------------------------------

function listLine(p: BusinessProfileSummary): string {
  const banks =
    p.bankCount === 0
      ? "No bank accounts yet"
      : `${p.bankCount} ${p.bankCount === 1 ? "bank account" : "bank accounts"} (${p.bankCurrencies.join(", ")})`;
  // The series this profile numbers in, as the mock prints it: "Invoices AE-0001".
  const invoices = p.sentCount === 0 ? "No invoices yet" : `Invoices ${formatNumber(p.invoicePrefix, 1)}`;
  return [p.country, banks, invoices].filter(Boolean).join(". ");
}

function ProfileList({ me }: { me: Me }) {
  const isAdmin = hasAnyRole(me.user, "admin");
  const [profiles, setProfiles] = useState<BusinessProfileSummary[] | null>(null);
  const [deleting, setDeleting] = useState<BusinessProfileSummary | null>(null);
  const load = useCallback(async () => setProfiles(await loadProfiles()), []);
  const { run, errorNote } = usePaneActions(load);
  useLoadOnOpen(run);

  return (
    <div className="pane">
      <PaneHead>{isAdmin && <PrimaryAdd label="Add business profile" onClick={() => navigate(`${LIST_PATH}/new`)} />}</PaneHead>
      <p>
        Each legal entity you invoice from, with its own details, tax IDs, branding, bank accounts and invoice numbers. A deal picks one; its PoC,
        invoices and documents follow it.
      </p>
      {errorNote}
      {profiles && (
        <>
          <div className="list">
            {profiles.map((p) => {
              const name = profileName(p);
              const lockedBecause = p.isDefault
                ? "The default can't be deleted. Make another the default first."
                : p.sentCount > 0
                  ? "It has sent invoices. Those keep its details, so it stays."
                  : null;
              return (
                <div className="item" key={p.id}>
                  <span className="code">{profileCode(p)}</span>
                  <span className="grow">
                    <b>{name}</b>
                    <span>{listLine(p)}</span>
                  </span>
                  <DefaultPick
                    group="default-business"
                    checked={p.isDefault}
                    disabled={!isAdmin}
                    onPick={() => void run(() => api("PUT", `/api/billing/profiles/${p.id}/default`))}
                  />
                  <button
                    className="btn quiet icon"
                    type="button"
                    aria-label={`Edit ${name}`}
                    title="Edit"
                    onClick={() => navigate(profilePath(p.id))}
                  >
                    <Icon name="pencil" />
                  </button>
                  {isAdmin && (
                    <button
                      className="btn quiet icon del"
                      type="button"
                      aria-label={`Delete ${name}`}
                      title={lockedBecause ?? "Delete"}
                      disabled={lockedBecause !== null}
                      onClick={() => setDeleting(p)}
                    >
                      <Icon name="trash" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          <FaintNote gap>Delete is off for the default, and for a profile with sent invoices: those keep the details they went out with.</FaintNote>
        </>
      )}
      <ConfirmSheet
        open={deleting !== null}
        title={`Delete ${deleting ? profileName(deleting) : ""}?`}
        sub="Its deals and draft invoices move to the default profile, and its bank accounts are removed."
        confirmLabel="Delete profile"
        onClose={() => setDeleting(null)}
        onConfirm={() => deleting && void run(() => api("DELETE", `/api/billing/profiles/${deleting.id}`))}
      />
    </div>
  );
}

// --- The head every profile page draws (frames 2a and 2b) ---------------------------------------------------

function ProfileHead({ title, aside, tabs }: { title: string; aside?: React.ReactNode; tabs: React.ReactNode }) {
  const page = useContext(SettingsPageContext);
  return (
    <>
      <p className="crumb">
        <Link to={LIST_PATH}>Business profiles</Link> ›
      </p>
      <div className="pane-head">
        <h3>{title}</h3>
        {page && <SaveStatus state={page.saveState} />}
        {aside}
      </div>
      <nav className="tabs-inline" aria-label={`${title} tabs`}>
        {tabs}
      </nav>
    </>
  );
}

// --- 2a. A new profile: Details only, until it has a legal name ---------------------------------------------

function NewProfile({ me }: { me: Me }) {
  const isAdmin = hasAnyRole(me.user, "admin");
  const currencies = useCurrencies();
  const [fields, setFields] = useState<Fields>(EMPTY_FIELDS);
  const { run, errorNote } = usePaneActions(useCallback(async () => undefined, []));
  const currency = fields.defaultCurrency || currencies?.default || "";

  // Saved as you type, like the rest of Settings: the first commit with a legal name creates it, and the page
  // becomes that profile's own page.
  // One create at a time: Enter then Tab (or two quick blurs) would otherwise post twice and make two profiles.
  const creating = useRef(false);
  function createIfNamed(next: Fields = fields) {
    if (!next.legalName.trim() || !isAdmin || creating.current) return;
    creating.current = true;
    void run(async () => {
      try {
        const { id } = await api<{ id: string }>("POST", "/api/billing/profiles", { ...next, defaultCurrency: next.defaultCurrency || currency });
        navigate(profilePath(id), { replace: true });
      } finally {
        creating.current = false;
      }
    });
  }

  return (
    <div className="pane">
      <ProfileHead
        title="New business profile"
        tabs={PROFILE_TABS.map((t) =>
          t.slug === "details" ? (
            <a key={t.slug} aria-current="page">
              {t.label}
            </a>
          ) : (
            <a key={t.slug} aria-disabled="true" style={{ opacity: 0.4 }}>
              {t.label}
            </a>
          ),
        )}
      />
      <p>Printed on this entity's invoices and filled into its documents. Only Admins can change it, and every change is logged.</p>
      {errorNote}
      <DetailsRows
        fields={{ ...fields, defaultCurrency: currency }}
        currencies={currencies?.enabled ?? []}
        disabled={!isAdmin}
        autoFocusLegal
        onChange={setFields}
        onCommit={createIfNamed}
      />
    </div>
  );
}

/** The Details tab's field rows, new or existing. Text saves when left; the currency select saves when picked. */
function DetailsRows({
  fields,
  currencies,
  disabled,
  autoFocusLegal,
  onChange,
  onCommit,
}: {
  fields: Fields;
  currencies: string[];
  disabled: boolean;
  autoFocusLegal?: boolean;
  onChange: (next: Fields) => void;
  onCommit: (next?: Fields) => void;
}) {
  const row = (f: { key: TextField; label: string; type?: string; placeholder?: string }) => (
    <FieldRow
      key={f.key}
      id={`bp-${f.key}`}
      label={f.label}
      type={f.type}
      placeholder={f.placeholder}
      value={fields[f.key]}
      disabled={disabled}
      autoFocus={autoFocusLegal && f.key === "legalName"}
      onChange={(value) => onChange({ ...fields, [f.key]: value })}
      onCommit={() => onCommit()}
    />
  );
  return (
    <div className="field-row">
      {FIELDS_BEFORE_CURRENCY.map(row)}
      <label htmlFor="bp-defaultCurrency">Default currency</label>
      <select
        id="bp-defaultCurrency"
        value={fields.defaultCurrency}
        disabled={disabled}
        onChange={(e) => {
          const next = { ...fields, defaultCurrency: e.target.value };
          onChange(next);
          onCommit(next);
        }}
      >
        {/* Only turned-on currencies; the saved one stays listed if it was turned off since. */}
        {[...new Set([fields.defaultCurrency, ...currencies])].filter(Boolean).map((code) => (
          <option key={code} value={code}>
            {code}
          </option>
        ))}
      </select>
      {FIELDS_AFTER_CURRENCY.map(row)}
    </div>
  );
}

// --- 2b. An existing profile ----------------------------------------------------------------------------------

function ProfilePage({ me, id, tab }: { me: Me; id: string; tab: ProfileTab }) {
  const isAdmin = hasAnyRole(me.user, "admin");
  const currencies = useCurrencies();
  const [profile, setProfile] = useState<BusinessProfile | null>(null);
  const [fields, setFields] = useState<Fields | null>(null);
  const [taxIds, setTaxIds] = useState<TaxId[] | null>(null);
  // People are Admin-only data; Accounts don't see who can apply the seal.
  const [team, setTeam] = useState<Person[] | null>(null);
  const [imageVersion, setImageVersion] = useState(0);
  const [editingId, setEditingId] = useState<TaxId | "new" | null>(null);
  const [choosingSealers, setChoosingSealers] = useState(false);

  const load = useCallback(async () => {
    const [p, t, u] = await Promise.all([
      api<{ profile: BusinessProfile }>("GET", `/api/billing/profiles/${encodeURIComponent(id)}`),
      api<{ taxIds: TaxId[] }>("GET", `/api/billing/tax-ids?business=${encodeURIComponent(id)}`),
      isAdmin ? api<{ users: Person[] }>("GET", "/api/users") : Promise.resolve(null),
    ]);
    setProfile(p.profile);
    setFields(fieldsOf(p.profile));
    setTaxIds(t.taxIds);
    setTeam(u?.users ?? null);
  }, [id, isAdmin]);
  const { run, errorNote } = usePaneActions(load);
  useLoadOnOpen(run);

  const title = profile ? profileName(profile) : "Business profile";
  const head = (
    <ProfileHead
      title={title}
      aside={
        profile && (
          <DefaultPick
            group="default-business"
            checked={profile.isDefault}
            disabled={!isAdmin || profile.isDefault}
            onPick={() => void run(() => api("PUT", `/api/billing/profiles/${id}/default`))}
          />
        )
      }
      tabs={PROFILE_TABS.map((t) => (
        <Link key={t.slug} to={profilePath(id, t.slug)} aria-current={t.slug === tab ? "page" : undefined}>
          {t.label}
        </Link>
      ))}
    />
  );

  if (!profile || !fields || !taxIds) {
    return (
      <div className="pane">
        {head}
        {errorNote}
      </div>
    );
  }

  /** Saves the profile when a field is left changed: the mock has no Save button. */
  function saveFieldsIfChanged(next: Fields = fields!) {
    const saved = fieldsOf(profile!);
    if ((Object.keys(saved) as (keyof Fields)[]).every((k) => next[k] === saved[k])) return;
    void run(() => api("PUT", `/api/billing/profiles/${id}`, next));
  }

  function pick(slot: Slot, event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    void run(async () => {
      await uploadImage(id, slot, file);
      setImageVersion((v) => v + 1);
    });
  }

  const has: Record<Slot, boolean> = { logo: profile.hasLogo, icon: profile.hasIcon, seal: profile.hasSeal };
  const sealers = team?.filter((p) => p.active === 1 && p.canApplySeal === 1) ?? [];

  return (
    <div className="pane">
      {head}
      {tab === "details" && (
        <p>Printed on this entity's invoices and filled into its documents. Only Admins can change it, and every change is logged.</p>
      )}
      {errorNote}
      {tab === "details" && (
        <DetailsRows fields={fields} currencies={currencies?.enabled ?? []} disabled={!isAdmin} onChange={setFields} onCommit={saveFieldsIfChanged} />
      )}

      {tab === "branding" && (
        <div className="list">
          {SLOTS.map((s) => (
            <div className="item media" key={s.slot}>
              <ImagePreview profileId={id} slot={s.slot} present={has[s.slot]} version={imageVersion} />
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
                      onClick={() => void run(() => api("DELETE", `/api/billing/profiles/${id}/${s.slot}`))}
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
          {/* A:1861: the section heading with its quiet Add ID, as in the mock's Business profile. */}
          <SectionTitle addLabel="Add ID" onAdd={() => setEditingId("new")}>
            Tax and company IDs
          </SectionTitle>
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

      {tab === "bank-accounts" && <ProfileBankAccounts profile={profile} currencies={currencies?.enabled ?? []} run={run} />}
      {tab === "invoice-numbers" && <ProfileNumbering profileId={id} run={run} />}

      <TaxIdSheet
        target={editingId}
        onClose={() => setEditingId(null)}
        onSave={(target, body) =>
          run(() =>
            target === "new"
              ? api("POST", `/api/billing/tax-ids?business=${encodeURIComponent(id)}`, body)
              : api("PATCH", `/api/billing/tax-ids/${target.id}`, body),
          )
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
  autoFocus?: boolean;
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
        autoFocus={props.autoFocus}
        onChange={(e) => props.onChange(e.target.value)}
        onBlur={props.onCommit}
        onKeyDown={(e) => e.key === "Enter" && props.onCommit()}
      />
    </>
  );
}

/** The seal as a data URL from the Admin-only preview (the seal has no URL of its own), or null. */
function useSealPreview(profileId: string, present: boolean, version: number): string | null {
  const [image, setImage] = useState<string | null>(null);
  useEffect(() => {
    if (!present) {
      setImage(null);
      return;
    }
    let live = true;
    api<{ image: string }>("GET", `/api/billing/profiles/${encodeURIComponent(profileId)}/seal-preview`).then(
      (r) => live && setImage(r.image),
      () => live && setImage(null),
    );
    return () => {
      live = false;
    };
  }, [profileId, present, version]);
  return image;
}

/** The logo in its 200 × 64 dashed box, icon and seal in 64 × 64 ones, each showing the image as in the mock. */
function ImagePreview({ profileId, slot, present, version }: { profileId: string; slot: Slot; present: boolean; version: number }) {
  const sealImage = useSealPreview(profileId, slot === "seal" && present, version);
  const source = slot === "seal" ? sealImage : present ? `/api/billing/profiles/${encodeURIComponent(profileId)}/${slot}?v=${version}` : null;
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
        target === "new"
          ? { label: "", value: "", showOnInvoice: true }
          : { label: target.label, value: target.value, showOnInvoice: target.showOnInvoice },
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
          <input
            value={form.label}
            maxLength={60}
            required
            autoFocus
            placeholder="TRN (VAT)"
            onChange={(e) => setForm({ ...form, label: e.target.value })}
          />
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
    <Sheet
      open={open}
      title="Who can apply the seal"
      sub="The same permission as in People. Every use of the seal is in the audit log."
      onClose={onClose}
    >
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

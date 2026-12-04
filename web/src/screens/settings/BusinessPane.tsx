import { type ChangeEvent, type FormEvent, useEffect, useState } from "react";
import { ApiError, api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";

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

const FIELDS: { key: keyof Fields; label: string; multiline?: boolean; type?: string; help?: string }[] = [
  { key: "legalName", label: "Legal name", help: "Printed as the seller on every invoice." },
  { key: "tradingName", label: "Trading name", help: "Optional. Shown above the legal name when different." },
  { key: "address", label: "Address", multiline: true },
  { key: "country", label: "Country" },
  { key: "billingEmail", label: "Billing email", type: "email", help: "Customers reply to this address." },
  { key: "phone", label: "Phone" },
  { key: "website", label: "Website", type: "url", help: "Starts with https://" },
];

const SLOTS: { slot: Slot; label: string; help: string }[] = [
  { slot: "logo", label: "Logo", help: "PNG, JPEG or WebP, up to 512 KB. Wide logos print best." },
  { slot: "icon", label: "Square icon", help: "Square, at least 256 pixels. Used by templates set to the icon." },
  { slot: "seal", label: "Company seal", help: "PNG with a transparent background. Only ever drawn onto approved PDFs." },
];

/** Uploads the raw file; the server reads its type from the bytes, not the name. */
async function uploadImage(slot: Slot, file: File): Promise<void> {
  const res = await fetch(`/api/billing/profile/${slot}`, { method: "PUT", headers: { "X-Requested-With": "lite-crm" }, credentials: "same-origin", body: file });
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    throw new ApiError(res.status, data?.error?.code ?? "internal", data?.error?.message ?? "Upload failed. Try again.");
  }
}

/** Admin: who the invoices come from. Sent invoices keep the details they were sent with. */
export function BusinessPane() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [fields, setFields] = useState<Fields | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [imageVersion, setImageVersion] = useState(0);

  const load = () =>
    api<Profile>("GET", "/api/billing/profile").then(
      (p) => {
        setProfile(p);
        const { hasLogo: _l, hasIcon: _i, hasSeal: _s, ...rest } = p;
        setFields(rest);
      },
      (e) => setError(errorMessage(e)),
    );

  useEffect(() => {
    void load();
  }, []);

  async function run(change: () => Promise<void>, done: string) {
    setError("");
    setStatus("");
    try {
      await change();
      setStatus(done);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    void run(() => api("PUT", "/api/billing/profile", fields), "Saved. New invoices use these details.");
  }

  function pick(slot: Slot, event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    void run(async () => {
      await uploadImage(slot, file);
      setImageVersion((v) => v + 1);
      await load();
    }, "Image saved.");
  }

  if (!profile || !fields) return <div className="pane">{error && <p className="err">{error}</p>}</div>;
  const has = { logo: profile.hasLogo, icon: profile.hasIcon, seal: profile.hasSeal };

  return (
    <div className="pane">
      <div className="pane-head">
        <h3>Business details</h3>
      </div>
      <p>Who your invoices come from. An invoice keeps the details it was sent with, so changes here only affect invoices sent from now on.</p>
      <form onSubmit={save} style={{ maxWidth: 460 }}>
        {FIELDS.map((f) => (
          <label className="dlg-field" key={f.key}>
            {f.label}
            {f.multiline ? (
              <textarea value={fields[f.key]} maxLength={1000} onChange={(e) => setFields({ ...fields, [f.key]: e.target.value })} />
            ) : (
              <input type={f.type ?? "text"} value={fields[f.key]} maxLength={254} onChange={(e) => setFields({ ...fields, [f.key]: e.target.value })} />
            )}
            {f.help && (
              <span className="muted" style={{ fontSize: ".75rem" }}>
                {f.help}
              </span>
            )}
          </label>
        ))}
        <button className="btn primary" type="submit">
          Save details
        </button>
      </form>

      <p className="section-title" style={{ marginTop: 28 }}>
        Images
      </p>
      <div className="list">
        {SLOTS.map((s) => (
          <div className="item" key={s.slot}>
            {s.slot !== "seal" && has[s.slot] && <img src={`/api/billing/profile/${s.slot}?v=${imageVersion}`} alt="" style={{ height: 32, maxWidth: 96, objectFit: "contain" }} />}
            <span className="grow">
              <b>
                {s.label}
                {has[s.slot] ? "" : " (none)"}
              </b>
              <span>{s.help}</span>
            </span>
            <label className="btn">
              {has[s.slot] ? "Replace" : "Upload"}
              <input type="file" accept="image/png,image/jpeg,image/webp" className="sr-only" aria-label={`${s.label} file`} onChange={(e) => pick(s.slot, e)} />
            </label>
            {has[s.slot] && (
              <button className="btn quiet" type="button" onClick={() => void run(async () => { await api("DELETE", `/api/billing/profile/${s.slot}`); await load(); }, "Removed.")}>
                Remove
              </button>
            )}
          </div>
        ))}
      </div>
      {status && (
        <p className="muted" role="status" style={{ marginTop: 12 }}>
          {status}
        </p>
      )}
      {error && (
        <p className="err" role="alert" style={{ marginTop: 12 }}>
          {error}
        </p>
      )}
    </div>
  );
}

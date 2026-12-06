import { type FormEvent, useEffect, useState } from "react";
import { useSaveTracker } from "../../components/SaveStatus";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import { type IntakeForm, type Site, leadsThisMonthText, plural } from "../../lib/intake";
import { navigate } from "../../lib/router";
import { CopyButton, DefaultOwnerField } from "./intake-bits";
import { ConfirmSheet, EmptyRow, PaneHead, PrimaryAdd, SectionTitle } from "./pane-bits";
import { SnippetCode } from "./SnippetCode";

type Snippet = "html" | "embed" | "api";
const SNIPPET_LABEL: Record<Snippet, string> = { html: "HTML form", embed: "Embed script", api: "Server API" };

function htmlSnippet(form: IntakeForm, turnstileKey: string | null): string {
  return [
    `<form action="${form.actionUrl}" method="post">`,
    `  <input name="name" required>`,
    `  <input name="email" type="email" required>`,
    `  <textarea name="message"></textarea>`,
    `  <!-- Leave empty: catches bots that fill every field -->`,
    `  <input name="_hp" tabindex="-1" autocomplete="off" style="position:absolute;left:-9999px">`,
    ...(turnstileKey
      ? [
          `  <div class="cf-turnstile" data-sitekey="${turnstileKey}"></div>`,
          `  <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`,
        ]
      : []),
    `  <button>Send</button>`,
    `</form>`,
  ].join("\n");
}

const embedSnippet = (form: IntakeForm) => [`<div data-lite-crm-form></div>`, `<script src="${form.embedUrl}" async></script>`].join("\n");

// `site` and `form` label the lead as this site and form ("Received via {site} {form}"). JSON.stringify keeps a
// name with quotes valid JSON; a single quote would still end the shell string, so it is spelled out.
const apiSnippet = (site: Site, form: IntakeForm) =>
  [
    `# Server to server: make an API key in Settings, API keys.`,
    `curl ${form.actionUrl.replace(/\/f\/.*$/, "/v1/leads")} \\`,
    `  -H "Authorization: Bearer $LITE_CRM_KEY" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -H "Idempotency-Key: $(uuidgen)" \\`,
    `  -d '${JSON.stringify({ name: "Ada Lovelace", email: "ada@example.com", site: site.name, form: form.name }).replaceAll("'", "'\\''")}'`,
  ].join("\n");

export type SitesTab = "websites" | "forms";

/**
 * Settings › Websites and forms (Admin). Websites: the sites leads come from. Forms: one site's forms and the
 * code to connect each. The page keeps the chosen website while you switch tabs.
 */
export function SitesPane({ tab }: { tab: SitesTab }) {
  const [sites, setSites] = useState<Site[] | null>(null);
  const [turnstileKey, setTurnstileKey] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [editingSite, setEditingSite] = useState<Site | "new" | null>(null);
  const [editingForm, setEditingForm] = useState<{ site: Site; form?: IntakeForm } | null>(null);
  const [error, setError] = useState("");
  const { track } = useSaveTracker();

  async function reload() {
    try {
      const data = await api<{ sites: Site[]; turnstileSiteKey: string }>("GET", "/api/intake/sites");
      setSites(data.sites);
      setTurnstileKey(data.turnstileSiteKey);
      setSelected((current) => current ?? data.sites[0]?.id ?? null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  useEffect(() => {
    void reload();
  }, []);

  async function run(action: () => Promise<unknown>) {
    setError("");
    try {
      // Every website and form change drives the page head's Saving… / Saved.
      await track(action());
      await reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  const site = sites?.find((s) => s.id === selected) ?? null;

  return (
    <div className="pane">
      <PaneHead>{tab === "websites" && <PrimaryAdd label="Add website" onClick={() => setEditingSite("new")} />}</PaneHead>
      {tab === "websites" && <p>Add any website, then connect a form. Leads arrive with the page, campaign and referrer they came from.</p>}
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
      {tab === "websites" && sites && (
        <div className="list" role="list" aria-label="Websites">
          {sites.length === 0 && <EmptyRow>No websites yet. Leads can still come in by API, webhook or email.</EmptyRow>}
          {sites.map((s) => (
            // The mock's website rows carry no selected shade (M:1314-1317); the Forms title below names the site.
            <div key={s.id} role="listitem" className="item">
              {/* App-only: choosing a row opens its forms on the Forms tab. */}
              <button
                className="grow row-open"
                type="button"
                aria-current={s.id === selected ? "true" : undefined}
                onClick={() => {
                  setSelected(s.id);
                  navigate("/settings/sites/forms");
                }}
              >
                <b>{s.name}</b>
                <span>
                  {plural(s.forms.length, "form")}, {leadsThisMonthText(s.leadsThisMonth)}
                </span>
              </button>
              <span className="pill">{s.turnstile ? "Bot check on" : "Bot check off"}</span>
              <button className="btn quiet" type="button" aria-label={`Edit ${s.name}`} onClick={() => setEditingSite(s)}>
                Edit
              </button>
            </div>
          ))}
        </div>
      )}

      {tab === "forms" && sites?.length === 0 && (
        <div className="list">
          <EmptyRow>No websites yet. Add one on Websites, then connect a form here.</EmptyRow>
        </div>
      )}
      {tab === "forms" && site && sites && (
        <SiteDetail
          site={site}
          sites={sites}
          onPickSite={setSelected}
          turnstileKey={site.turnstile ? turnstileKey : null}
          onAddForm={() => setEditingForm({ site })}
          onEditForm={(form) => setEditingForm({ site, form })}
          onArchiveForm={(form) => void run(() => api("POST", `/api/intake/forms/${form.id}/archive`))}
          onTest={(form) => run(() => api("POST", `/api/intake/forms/${form.id}/test`))}
        />
      )}

      <SiteSheet
        site={editingSite}
        onClose={() => setEditingSite(null)}
        onSaved={(id) => (setEditingSite(null), setSelected(id), void reload())}
        onArchive={(target) => {
          setEditingSite(null);
          void run(() => api("POST", `/api/intake/sites/${target.id}/archive`)).then(() => setSelected(null));
        }}
      />
      <FormSheet target={editingForm} onClose={() => setEditingForm(null)} onSaved={() => (setEditingForm(null), void reload())} />
    </div>
  );
}

interface SiteDetailProps {
  site: Site;
  /** Every website, for the picker shown when there is more than one. */
  sites: Site[];
  onPickSite: (id: string) => void;
  turnstileKey: string | null;
  onAddForm: () => void;
  onEditForm: (form: IntakeForm) => void;
  onArchiveForm: (form: IntakeForm) => void;
  onTest: (form: IntakeForm) => Promise<void>;
}

function SiteDetail({ site, sites, onPickSite, turnstileKey, onAddForm, onEditForm, onArchiveForm, onTest }: SiteDetailProps) {
  const [formId, setFormId] = useState<string | null>(null);
  const [snippet, setSnippet] = useState<Snippet>("html");
  const [tested, setTested] = useState("");
  const form = site.forms.find((f) => f.id === formId) ?? site.forms[0] ?? null;

  const code = form ? (snippet === "html" ? htmlSnippet(form, turnstileKey) : snippet === "embed" ? embedSnippet(form) : apiSnippet(site, form)) : "";

  return (
    <section aria-label={`${site.name} forms`}>
      <SectionTitle addLabel="Add form" onAdd={onAddForm}>
        Forms on{" "}
        {sites.length > 1 ? (
          // App-only: with more than one website, the forms shown are the picked site's.
          <select className="inline site-pick" aria-label="Website" value={site.id} onChange={(e) => onPickSite(e.target.value)}>
            {sites.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        ) : (
          site.name
        )}
      </SectionTitle>
      <p className="muted" style={{ margin: "0 0 10px" }}>
        Accepts submissions from {site.allowedOrigins.join(", ") || "no address yet: edit the website to add one"}.
        {site.turnstile && " Add these hostnames to your Turnstile widget in the Cloudflare dashboard."}
      </p>
      <div className="list" role="list" aria-label="Forms">
        {site.forms.length === 0 && <EmptyRow>No forms on {site.name} yet</EmptyRow>}
        {site.forms.map((f) => (
          <div key={f.id} role="listitem" className={`item${f.id === form?.id ? " selected" : ""}`}>
            <span className="grow">
              <b>
                <button className="link" type="button" onClick={() => setFormId(f.id)} aria-pressed={f.id === form?.id}>
                  {f.name}
                </button>
              </b>
              <span>
                {leadsThisMonthText(f.leadsThisMonth)}. New leads go to {f.defaultOwner ? f.defaultOwner.name || f.defaultOwner.email : "Unassigned"}.
              </span>
            </span>
            <button className="btn quiet" type="button" onClick={() => onEditForm(f)}>
              Edit
            </button>
            <button className="btn quiet" type="button" aria-label={`Archive ${f.name}`} onClick={() => onArchiveForm(f)}>
              Archive
            </button>
          </div>
        ))}
      </div>
      {form && (
        <>
          <div className="tabs-inline" role="group" aria-label="Connect a form">
            {(Object.keys(SNIPPET_LABEL) as Snippet[]).map((s) => (
              <button key={s} type="button" aria-pressed={snippet === s} onClick={() => setSnippet(s)}>
                {SNIPPET_LABEL[s]}
              </button>
            ))}
          </div>
          <p className="muted" style={{ margin: "0 0 10px" }}>
            {snippet === "html" && `Point any form on ${site.name} at this address. Field names are matched automatically.`}
            {snippet === "embed" && "Paste where the form should appear. It brings its own fields, the bot check, and the page's campaign and referrer."}
            {snippet === "api" && "For your own server or a tool without a browser. Retries with the same Idempotency-Key never make a second lead."}
          </p>
          <pre className="snippet" aria-label={`${SNIPPET_LABEL[snippet]} code`}>
            <SnippetCode code={code} />
          </pre>
          <div className="row-actions" style={{ marginTop: 12 }}>
            <CopyButton text={code} label="Copy code" />
            <button className="btn quiet" type="button" onClick={() => void onTest(form).then(() => setTested(`A test lead from ${form.name} is in Leads.`))}>
              Send a test lead
            </button>
          </div>
          {tested && (
            <p className="muted" role="status" style={{ fontSize: ".8125rem" }}>
              {tested}
            </p>
          )}
        </>
      )}
    </section>
  );
}

function SiteSheet({
  site,
  onClose,
  onSaved,
  onArchive,
}: {
  site: Site | "new" | null;
  onClose: () => void;
  onSaved: (id: string) => void;
  onArchive: (site: Site) => void;
}) {
  const [confirmingArchive, setConfirmingArchive] = useState(false);
  const [name, setName] = useState("");
  const [origins, setOrigins] = useState("");
  const [turnstile, setTurnstile] = useState(true);
  const [error, setError] = useState("");
  const { track } = useSaveTracker();

  useEffect(() => {
    if (!site) return;
    setName(site === "new" ? "" : site.name);
    setOrigins(site === "new" ? "" : site.allowedOrigins.join("\n"));
    setTurnstile(site === "new" ? true : site.turnstile);
    setError("");
  }, [site]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const allowedOrigins = origins
      .split(/[\n,\s]+/)
      .map((o) => o.trim())
      .filter(Boolean)
      .map((o) => (/^https?:\/\//i.test(o) ? o : `https://${o}`));
    if (!name.trim()) return setError("Give the website a name.");
    if (allowedOrigins.length === 0) return setError("Add the address the form is on.");
    try {
      const body = { name: name.trim(), allowedOrigins, turnstile };
      if (site === "new") onSaved((await track(api<{ site: { id: string } }>("POST", "/api/intake/sites", body))).site.id);
      else if (site) {
        await track(api("PATCH", `/api/intake/sites/${site.id}`, body));
        onSaved(site.id);
      }
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <Sheet open={site !== null} title={site === "new" ? "Add website" : "Edit website"} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="field-row sheet-rows">
          <label className="dlg-field">
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder="acme.example" autoFocus />
          </label>
          <label className="dlg-field">
            Addresses forms are sent from
            <textarea rows={3} value={origins} onChange={(e) => setOrigins(e.target.value)} placeholder={"https://acme.example\nhttps://www.acme.example"} />
          </label>
        </div>
        <label className="dlg-field" style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <input type="checkbox" className="switch" checked={turnstile} onChange={(e) => setTurnstile(e.target.checked)} />
          Bot check (Cloudflare Turnstile)
        </label>
        {error && (
          <p className="err" role="alert">
            {error}
          </p>
        )}
        {site && site !== "new" && (
          <p className="sub" style={{ margin: "0 0 14px" }}>
            <button className="btn quiet" type="button" onClick={() => setConfirmingArchive(true)}>
              Archive website
            </button>
          </p>
        )}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit">
            {site === "new" ? "Add website" : "Save"}
          </button>
        </div>
      </form>
      <ConfirmSheet
        open={confirmingArchive}
        title={`Archive ${site && site !== "new" ? site.name : ""}?`}
        sub="Its forms stop taking leads. Leads already in stay."
        confirmLabel="Archive website"
        onClose={() => setConfirmingArchive(false)}
        onConfirm={() => site && site !== "new" && onArchive(site)}
      />
    </Sheet>
  );
}

function FormSheet({ target, onClose, onSaved }: { target: { site: Site; form?: IntakeForm } | null; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState("");
  const [redirectUrl, setRedirectUrl] = useState("");
  const [ownerId, setOwnerId] = useState("");
  const [error, setError] = useState("");
  const { track } = useSaveTracker();

  useEffect(() => {
    if (!target) return;
    setName(target.form?.name ?? "");
    setRedirectUrl(target.form?.redirectUrl ?? "");
    setOwnerId(target.form?.defaultOwner?.id ?? "");
    setError("");
  }, [target]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!target) return;
    if (!name.trim()) return setError("Give the form a name, like “demo request”.");
    const body = { name: name.trim(), redirectUrl: redirectUrl.trim(), defaultOwnerId: ownerId || null };
    try {
      if (target.form) await track(api("PATCH", `/api/intake/forms/${target.form.id}`, body));
      else await track(api("POST", "/api/intake/forms", { ...body, siteId: target.site.id }));
      onSaved();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <Sheet open={target !== null} title={target?.form ? "Edit form" : "Add form"} sub={target ? `On ${target.site.name}` : undefined} onClose={onClose}>
      <form onSubmit={submit}>
        <label className="dlg-field">
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder="demo request" autoFocus />
        </label>
        <label className="dlg-field">
          After sending, go to (optional)
          <input type="url" value={redirectUrl} onChange={(e) => setRedirectUrl(e.target.value)} placeholder="https://acme.example/thanks" />
        </label>
        <DefaultOwnerField value={ownerId} onChange={setOwnerId} />
        {error && (
          <p className="err" role="alert">
            {error}
          </p>
        )}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit">
            {target?.form ? "Save" : "Add form"}
          </button>
        </div>
      </form>
    </Sheet>
  );
}

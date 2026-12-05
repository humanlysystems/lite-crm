import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { Link } from "../../lib/router";
import { FaintNote, PaneHead, SectionTitle, SheetActions, useLoadOnOpen, usePaneActions } from "./pane-bits";

interface General {
  companyName: string;
  timeZone: string;
}

interface SessionLimits {
  idleMinutes: number;
  maxHours: number;
  choices: { idleMinutes: number[]; maxHours: number[] };
}

interface Legal {
  privacy: string;
  terms: string;
}

type LegalPage = keyof Legal;

/** Matches DEFAULT_IDLE_MINUTES / DEFAULT_MAX_HOURS in src/auth/session-limits.ts. */
const DEFAULT_IDLE = 15;
const DEFAULT_MAX = 24;
/** NIST SP 800-63B-4 at AAL2: no more than 1 hour idle, sign in again at least every 24 hours. */
const AAL2_IDLE = 60;
const AAL2_MAX = 24;

const EXPORTS = [
  { kind: "leads", label: "Leads" },
  { kind: "contacts", label: "Contacts" },
  { kind: "companies", label: "Companies" },
  { kind: "deals", label: "Deals" },
] as const;

const LEGAL_PAGES: { page: LegalPage; label: string }[] = [
  { page: "privacy", label: "Privacy page" },
  { page: "terms", label: "Terms page" },
];

/** Every IANA zone the browser knows, with the saved one kept even if this browser doesn't list it. */
function zoneList(saved: string): string[] {
  const zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  return [...new Set(["UTC", saved, ...zones])];
}

const minutesLabel = (n: number) => (n < 60 ? `${n} minutes` : n === 60 ? "1 hour" : `${n / 60} hours`);
const hoursLabel = (n: number) => (n < 48 ? `${n} hours` : `${n / 24} days`);

/**
 * Admin. The mock's General is a company name and time zone (field rows that save as you leave them). The
 * app-only settings that have no pane of their own in the mock sit below in its list style: session limits
 * (from Security), privacy and terms, export, and a way into the audit log.
 */
export function GeneralPane({ onCompanySaved }: { onCompanySaved?: (name: string) => void }) {
  const [general, setGeneral] = useState<General | null>(null);
  const [limits, setLimits] = useState<SessionLimits | null>(null);
  const [legal, setLegal] = useState<Legal | null>(null);
  const [name, setName] = useState("");
  const [editingPage, setEditingPage] = useState<LegalPage | null>(null);

  const load = useCallback(async () => {
    const [g, l, t] = await Promise.all([
      api<General>("GET", "/api/settings/general"),
      api<SessionLimits>("GET", "/api/settings/session-limits"),
      api<Legal>("GET", "/api/settings/legal"),
    ]);
    setGeneral(g);
    setName(g.companyName);
    setLimits(l);
    setLegal(t);
  }, []);
  const { run, errorNote, setError } = usePaneActions(load);

  useLoadOnOpen(run);

  const zones = useMemo(() => zoneList(general?.timeZone ?? "UTC"), [general?.timeZone]);

  function saveName() {
    const trimmed = name.trim();
    if (!general || trimmed === general.companyName) return;
    if (!trimmed) return setError("Enter your company's name.");
    void run(async () => {
      await api("PUT", "/api/settings/company", { name: trimmed });
      onCompanySaved?.(trimmed);
    });
  }

  if (!general || !limits || !legal) return <div className="pane">{errorNote}</div>;

  const pastAal2 = limits.idleMinutes > AAL2_IDLE || limits.maxHours > AAL2_MAX;

  return (
    <div className="pane">
      <PaneHead title="General" />
      <div className="field-row" style={{ marginTop: 18 }}>
        <label htmlFor="company-name">Company name</label>
        <input
          id="company-name"
          value={name}
          maxLength={120}
          onChange={(e) => setName(e.target.value)}
          onBlur={saveName}
          onKeyDown={(e) => e.key === "Enter" && saveName()}
        />
        <label htmlFor="time-zone">Time zone</label>
        <select id="time-zone" value={general.timeZone} onChange={(e) => void run(() => api("PUT", "/api/settings/general", { timeZone: e.target.value }))}>
          {zones.map((z) => (
            <option key={z} value={z}>
              {z.replace(/_/g, " ")}
            </option>
          ))}
        </select>
      </div>
      {errorNote}

      {/* App-only (from Security): the mock has no session settings. */}
      <SectionTitle>Session limits</SectionTitle>
      <div className="list gap-s">
        <div className="item">
          <span className="grow">
            <b>Sign out after no use for</b>
            <span>Counts from the last thing someone did in the app. A shorter limit applies to everyone at once.</span>
          </span>
          <select
            className="inline"
            aria-label="Sign out after no use for"
            value={limits.idleMinutes}
            onChange={(e) => void run(() => api("PUT", "/api/settings/session-limits", { idleMinutes: Number(e.target.value) }))}
          >
            {limits.choices.idleMinutes.map((n) => (
              <option key={n} value={n}>
                {minutesLabel(n)}
                {n === DEFAULT_IDLE ? " (default)" : ""}
              </option>
            ))}
          </select>
        </div>
        <div className="item">
          <span className="grow">
            <b>Sign out in any case after</b>
            <span>A shorter limit applies to everyone at once. A longer one applies from each person's next sign-in.</span>
          </span>
          <select
            className="inline"
            aria-label="Sign out in any case after"
            value={limits.maxHours}
            onChange={(e) => void run(() => api("PUT", "/api/settings/session-limits", { maxHours: Number(e.target.value) }))}
          >
            {limits.choices.maxHours.map((n) => (
              <option key={n} value={n}>
                {hoursLabel(n)}
                {n === DEFAULT_MAX ? " (default)" : ""}
              </option>
            ))}
          </select>
        </div>
      </div>
      <FaintNote gap>
        {pastAal2
          ? "These limits are longer than NIST recommends for business apps that hold personal data (AAL2: at most 1 hour without use, 24 hours in all). That is your call and your risk. "
          : "The defaults follow NIST SP 800-63B-4: 15 minutes without use, and signing in again every 24 hours. Signing back in with a passkey is one touch. "}
        Each change is in the audit log, and changing a limit asks you to have signed in recently.
      </FaintNote>

      {/* App-only (was its own pane): the pages linked under the sign-in form. */}
      <SectionTitle>Privacy and terms</SectionTitle>
      <div className="list gap-s">
        {LEGAL_PAGES.map(({ page, label }) => (
          <div className="item" key={page}>
            <span className="grow">
              <b>{label}</b>
              <span>{legal[page].trim() ? "Your own text" : "The default text, naming your company"}</span>
            </span>
            <a className="btn quiet" href={`/${page}`} target="_blank" rel="noopener">
              Open
            </a>
            <button className="btn quiet" type="button" aria-label={`Edit ${label.toLowerCase()}`} onClick={() => setEditingPage(page)}>
              Edit
            </button>
          </div>
        ))}
      </div>
      <FaintNote gap>Linked under the sign-in form. The defaults are a starting point, not legal advice.</FaintNote>

      {/* App-only (from Import and export): what the mock's General has no room for. */}
      <SectionTitle>Export</SectionTitle>
      <div className="list gap-s">
        {EXPORTS.map((e) => (
          <div className="item" key={e.kind}>
            <span className="grow">
              <b>{e.label}</b>
            </span>
            <a className="btn quiet" href={`/api/export/${e.kind}.csv`} download>
              Download CSV
            </a>
          </div>
        ))}
      </div>
      <FaintNote gap>
        Every live record, newest first; archived records are left out. To bring records in, use <Link to="/settings/data">Import CSV</Link> on Leads.
      </FaintNote>

      <div className="list">
        <div className="item">
          <span className="grow">
            <b>Audit log</b>
            <span>Sign-ins, changes to records and settings, imports and exports</span>
          </span>
          <Link className="btn quiet" to="/settings/audit">
            Open
          </Link>
        </div>
      </div>

      <LegalSheet
        page={editingPage}
        text={editingPage ? legal[editingPage] : ""}
        onClose={() => setEditingPage(null)}
        onSave={(page, text) => run(() => api("PUT", "/api/settings/legal", { ...legal, [page]: text }))}
      />
    </div>
  );
}

/** One legal page's Markdown in a sheet: the pane itself has no Save buttons, as in the mock. */
function LegalSheet({
  page,
  text,
  onClose,
  onSave,
}: {
  page: LegalPage | null;
  text: string;
  onClose: () => void;
  onSave: (page: LegalPage, text: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState(text);
  useEffect(() => setDraft(text), [text]);
  const label = LEGAL_PAGES.find((p) => p.page === page)?.label ?? "";

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (page && (await onSave(page, draft))) onClose();
  }

  return (
    <Sheet open={page !== null} title={label} sub="Markdown: ## Heading, a blank line between paragraphs, - item for lists, **bold**, [link](https://…). Leave it empty to use the default." onClose={onClose}>
      <form onSubmit={submit}>
        <label className="dlg-field">
          Text
          <textarea value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={20_000} rows={14} placeholder="Empty: the default text is shown." />
        </label>
        <SheetActions submitLabel="Save page" onCancel={onClose} />
      </form>
    </Sheet>
  );
}

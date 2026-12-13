import { type ChangeEvent, useEffect, useState } from "react";
import { useSaveTracker } from "../../components/SaveStatus";
import { api } from "../../lib/api";
import { announceLeadsChanged } from "../../lib/crm";
import { errorMessage } from "../../lib/errors";
import { plural } from "../../lib/intake";
import { PaneHead } from "./pane-bits";
import { PrivacyPane } from "./PrivacyPane";

type Kind = "companies" | "contacts" | "leads" | "deals";
const KINDS: { kind: Kind; label: string }[] = [
  { kind: "leads", label: "Leads" },
  { kind: "contacts", label: "Contacts" },
  { kind: "companies", label: "Companies" },
  { kind: "deals", label: "Deals" },
];
const ONE: Record<Kind, string> = { leads: "lead", contacts: "contact", companies: "company", deals: "deal" };
const MANY: Record<Kind, string> = { leads: "leads", contacts: "contacts", companies: "companies", deals: "deals" };

interface Field {
  key: string;
  label: string;
}

interface Preview {
  headers: string[];
  mapping: Record<string, string>;
  preset: "pipedrive" | "hubspot" | "generic";
  counts: { create: number; skip: number; error: number; companiesCreated: number };
  issues: { line: number; outcome: "skip" | "error"; message: string }[];
}

interface Result {
  created: number;
  skipped: number;
  failed: number;
  companiesCreated: number;
}

const PRESET_NOTE: Record<Preview["preset"], string> = {
  pipedrive: "This looks like a Pipedrive export. Its columns were matched for you.",
  hubspot: "This looks like a HubSpot export. Its columns were matched for you.",
  generic: "Columns were matched by name. Check them below.",
};

const MAX_BYTES = 5 * 1024 * 1024;

export type DataTab = "import" | "export" | "privacy";

/**
 * Settings › Import and export (Admin, Manager, Sales), a tab each; Privacy requests is for Admins. Import is upload → check → import;
 * nothing is written before the last step.
 */
export function DataPane({ tab }: { tab: DataTab }) {
  return (
    <div className="pane">
      <PaneHead />
      {tab === "import" ? <ImportSection /> : tab === "privacy" ? <PrivacyPane /> : <ExportList />}
    </div>
  );
}

function ExportList() {
  return (
    <>
      <p>Every live record you can see, newest first. Archived records are left out. Each export is in the audit log.</p>
      {/* The mock's Settings list rows, each with its action at the end (M:338-343). */}
      <div className="list" aria-label="Export">
        {KINDS.map((k) => (
          <div className="item" key={k.kind}>
            <span className="grow">
              <b>{k.label}</b>
              <span>A CSV of every live {ONE[k.kind]} you can see, newest first. Archived ones are left out.</span>
            </span>
            <a className="btn" href={`/api/export/${k.kind}.csv`} download aria-label={`Download ${k.label.toLowerCase()}`}>
              Download
            </a>
          </div>
        ))}
      </div>
    </>
  );
}

function ImportSection() {
  const [kind, setKind] = useState<Kind>("leads");
  const [fields, setFields] = useState<Record<Kind, Field[]> | null>(null);
  const [file, setFile] = useState<{ name: string; csv: string } | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [mapping, setMapping] = useState<Record<string, string> | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { track } = useSaveTracker();

  useEffect(() => {
    api<Record<Kind, Field[]>>("GET", "/api/import/fields").then(setFields, (e) => setError(errorMessage(e)));
  }, []);

  function reset() {
    setFile(null);
    setPreview(null);
    setMapping(null);
    setResult(null);
    setError("");
  }

  async function check(next: { name: string; csv: string }, nextKind: Kind, nextMapping: Record<string, string> | null) {
    setBusy(true);
    setError("");
    setResult(null);
    try {
      const p = await api<Preview>("POST", `/api/import/${nextKind}/preview`, {
        csv: next.csv,
        fileName: next.name,
        ...(nextMapping ? { mapping: nextMapping } : {}),
      });
      setPreview(p);
      setMapping(p.mapping);
    } catch (e) {
      setPreview(null);
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function choose(event: ChangeEvent<HTMLInputElement>) {
    const chosen = event.target.files?.[0];
    event.target.value = "";
    if (!chosen) return;
    reset();
    if (chosen.size > MAX_BYTES) return setError("The file is over 5 MB. Split it and import each part.");
    const next = { name: chosen.name, csv: await chosen.text() };
    setFile(next);
    await check(next, kind, null);
  }

  async function run() {
    if (!file || !mapping) return;
    setBusy(true);
    setError("");
    try {
      // The import is the write (the preview above only reads), so only it drives Saving… / Saved.
      setResult(await track(api<Result>("POST", `/api/import/${kind}`, { csv: file.csv, fileName: file.name, mapping })));
      setPreview(null);
      setFile(null);
      if (kind === "leads") announceLeadsChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const kindFields = fields?.[kind] ?? [];

  return (
    <>
      <p>
        Bring records in from a CSV, such as an export from HubSpot, Pipedrive or a spreadsheet. You'll see what will happen before anything is added.
        Duplicates are skipped, never merged.
      </p>
      <div className="list gap">
        <div className="item">
          <span className="grow">
            <b>What's in the file</b>
            <span>One kind of record per file</span>
          </span>
          <select
            className="inline"
            aria-label="What's in the file"
            value={kind}
            onChange={(e) => {
              const next = e.target.value as Kind;
              setKind(next);
              if (file) void check(file, next, null);
            }}
          >
            {KINDS.map((k) => (
              <option key={k.kind} value={k.kind}>
                {k.label}
              </option>
            ))}
          </select>
        </div>
        <div className="item">
          <span className="grow">
            <b>CSV file</b>
            <span>{file ? file.name : "Up to 5 MB"}</span>
          </span>
          <label className="btn">
            {file ? "Choose another file" : "Choose CSV file"}
            <input type="file" accept=".csv,text/csv" onChange={(e) => void choose(e)} style={{ display: "none" }} aria-label="CSV file" />
          </label>
        </div>
      </div>

      {preview && mapping && file && (
        <div aria-label="Import check">
          <p className="muted" style={{ fontSize: ".8125rem" }}>
            {PRESET_NOTE[preview.preset]}
          </p>
          <div className="list gap" aria-label="Columns">
            {preview.headers.map((h) => (
              <div className="item" key={h}>
                <span className="grow">
                  <b>{h}</b>
                </span>
                <select
                  className="inline"
                  aria-label={`Column ${h}`}
                  value={mapping[h] ?? ""}
                  onChange={(e) => {
                    const next = { ...mapping, [h]: e.target.value };
                    setMapping(next);
                    void check(file, kind, next);
                  }}
                >
                  <option value="">Don't import</option>
                  {kindFields.map((f) => (
                    <option key={f.key} value={f.key}>
                      {f.label}
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </div>
          <p role="status" style={{ margin: "14px 0 8px" }}>
            <b>{plural(preview.counts.create, ONE[kind], MANY[kind])} will be added.</b>{" "}
            {preview.counts.skip > 0 && `${plural(preview.counts.skip, "row")} already in the CRM will be skipped. `}
            {preview.counts.error > 0 && `${plural(preview.counts.error, "row")} can't be imported. `}
            {preview.counts.companiesCreated > 0 && `${plural(preview.counts.companiesCreated, "new company", "new companies")} will be added for them.`}
          </p>
          {preview.issues.length > 0 && (
            <ul className="criteria" aria-label="Rows that won't be imported" style={{ fontSize: ".8125rem" }}>
              {preview.issues.map((i) => (
                <li key={i.line}>
                  <span className={i.outcome === "error" ? "err" : "muted"}>
                    Row {i.line}: {i.message}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <div className="row-actions">
            <button className="btn primary" type="button" disabled={busy || preview.counts.create === 0} onClick={() => void run()}>
              Import {plural(preview.counts.create, ONE[kind], MANY[kind])}
            </button>
            <button className="btn" type="button" disabled={busy} onClick={reset}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {result && (
        <p role="status" className="muted">
          Imported {plural(result.created, ONE[kind], MANY[kind])}.{result.skipped > 0 && ` Skipped ${plural(result.skipped, "duplicate")}.`}
          {result.failed > 0 && ` Left out ${plural(result.failed, "row")} with a problem.`}
          {result.companiesCreated > 0 && ` Added ${plural(result.companiesCreated, "company", "companies")}.`}
        </p>
      )}
      {busy && !preview && <p className="muted">Checking the file…</p>}
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

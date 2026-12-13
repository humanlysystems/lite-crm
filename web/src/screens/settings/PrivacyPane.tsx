import { type FormEvent, useState } from "react";
import { ErrorNote } from "../../components/ErrorNote";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { LEAD_STATUS_LABEL, type LeadStatus } from "../../lib/crm";
import { errorMessage } from "../../lib/errors";
import { plural } from "../../lib/intake";
import { paperDate } from "../../lib/invoices";
import { EmptyRow } from "./pane-bits";

/** What the CRM holds about one address (src/privacy/subject.ts SubjectSummary). */
interface Found {
  email: string;
  leads: { id: string; name: string; status: LeadStatus; createdAt: string }[];
  contacts: { id: string; name: string; title: string; companyName: string }[];
  activities: number;
  intakeEmails: number;
  deals: { id: string; name: string }[];
  invoices: { id: string; number: string | null; status: string; sentAt: string | null }[];
  documents: { id: string; title: string; status: string; completedAt: string | null }[];
}

type Erased = { leads: number; contacts: number; activities: number; intakeEmails: number; deals: number; invoices: number; documents: number };

interface Row {
  key: string;
  title: string;
  detail: string;
  kept?: boolean;
}

/** The result rows, one per kind of record, in the mock's order (privacy-requests frame 2). */
function rowsOf(found: Found): Row[] {
  const rows: Row[] = [
    ...found.leads.map((l) => ({ key: l.id, title: "Lead", detail: `${l.name || found.email} · ${LEAD_STATUS_LABEL[l.status]} · created ${paperDate(l.createdAt)}` })),
    ...found.contacts.map((c) => ({ key: c.id, title: "Contact", detail: [c.name || found.email, [c.title, c.companyName].filter(Boolean).join(" at ")].filter(Boolean).join(", ") })),
  ];
  if (found.activities > 0) rows.push({ key: "activities", title: plural(found.activities, "note, task or call", "notes, tasks and calls"), detail: "On the lead and the contact" });
  if (found.intakeEmails > 0) rows.push({ key: "mail", title: `${plural(found.intakeEmails, "email")} to the intake address`, detail: "The original messages, as received" });
  if (found.deals.length > 0) {
    rows.push({ key: "deals", title: `Contact on ${plural(found.deals.length, "deal")}`, detail: `${found.deals.map((d) => d.name).join(", ")}. ${found.deals.length === 1 ? "The deal stays; the contact is taken off it." : "The deals stay; the contact is taken off them."}` });
  }
  for (const i of found.invoices) {
    const sent = i.sentAt ? `Sent ${paperDate(i.sentAt)}, billed to this address` : "Draft, billed to this address";
    rows.push({ key: i.id, title: i.number ? `Invoice ${i.number}` : "Draft invoice", detail: sent, kept: true });
  }
  for (const d of found.documents) {
    rows.push({ key: d.id, title: d.title, detail: d.completedAt ? `Signed with this address on ${paperDate(d.completedAt)}` : "Sent to this address", kept: true });
  }
  return rows;
}

const keptNames = (found: Found) => [...found.invoices.map((i) => (i.number ? `Invoice ${i.number}` : "a draft invoice")), ...found.documents.map((d) => `the ${d.title}`)];

/** "The lead, contact, 6 notes, tasks and calls, and 2 intake emails are deleted…" (frame 3). */
function eraseSub(found: Found): string {
  const parts = [
    found.leads.length === 1 ? "The lead" : found.leads.length > 1 ? `${found.leads.length} leads` : "",
    found.contacts.length === 1 ? "contact" : found.contacts.length > 1 ? `${found.contacts.length} contacts` : "",
    found.activities > 0 ? plural(found.activities, "note, task or call", "notes, tasks and calls") : "",
    found.intakeEmails > 0 ? plural(found.intakeEmails, "intake email") : "",
  ].filter(Boolean);
  const listed = parts.length > 2 ? `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}` : parts.length === 2 ? `${parts[0]} and ${parts[1]}` : (parts[0] ?? "Nothing");
  const deleted = `${listed[0]!.toUpperCase()}${listed.slice(1)} ${parts.length === 1 && !/^\d/.test(listed) ? "is" : "are"} deleted`;
  const deals = found.deals.length > 0 ? `, and the contact is taken off ${plural(found.deals.length, "deal")}` : "";
  const kept = keptNames(found);
  const keptList = kept.join(" and ");
  const keptText = kept.length > 0 ? ` ${keptList[0]!.toUpperCase()}${keptList.slice(1)} ${kept.length === 1 ? "is" : "are"} kept: ${kept.length === 1 ? "it is a record" : "they are records"} you have to keep.` : "";
  return `${deleted}${deals}. This can't be undone.${keptText}`;
}

/** "1 lead, 1 contact, 6 notes, tasks and calls and 2 intake emails deleted. Taken off 1 deal. 1 invoice and 1 document kept." (frame 4). */
function erasedText(e: Erased): string {
  const gone = [
    e.leads > 0 && plural(e.leads, "lead"),
    e.contacts > 0 && plural(e.contacts, "contact"),
    e.activities > 0 && plural(e.activities, "note, task or call", "notes, tasks and calls"),
    e.intakeEmails > 0 && plural(e.intakeEmails, "intake email"),
  ].filter((p): p is string => Boolean(p));
  const kept = [e.invoices > 0 && plural(e.invoices, "invoice"), e.documents > 0 && plural(e.documents, "document")].filter((p): p is string => Boolean(p));
  const join = (list: string[]) => (list.length > 1 ? `${list.slice(0, -1).join(", ")} and ${list.at(-1)}` : (list[0] ?? ""));
  return [gone.length > 0 ? `${join(gone)} deleted.` : "Nothing deleted.", e.deals > 0 ? `Taken off ${plural(e.deals, "deal")}.` : "", kept.length > 0 ? `${join(kept)} kept.` : ""]
    .filter(Boolean)
    .join(" ");
}

/** Same name the server gives the file (src/routes/privacy.ts). */
const fileName = (email: string) => `${email.replace("@", "-").replace(/[^a-z0-9._-]/g, "_")}-${new Date().toISOString().slice(0, 10)}.json`;

function saveJson(name: string, data: unknown): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const link = Object.assign(document.createElement("a"), { href: url, download: name });
  link.click();
  URL.revokeObjectURL(url);
}

/**
 * Settings › Import and export › Privacy requests (Admins). Find what the CRM holds about an address, download
 * it as one JSON file, or erase it. Erasing needs a recent sign-in and the address typed again.
 */
export function PrivacyPane() {
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<Found | null>(null);
  const [erased, setErased] = useState<{ email: string; counts: Erased } | null>(null);
  const [erasing, setErasing] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const find = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    // Results for the previous address go at once, so Download and Erase never act on an address that isn't shown.
    setFound(null);
    setErased(null);
    setBusy(true);
    try {
      setFound(await api<Found>("POST", "/api/privacy/find", { email: query }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const download = async () => {
    if (!found) return;
    setError("");
    try {
      saveJson(fileName(found.email), await api<unknown>("POST", "/api/privacy/download", { email: found.email }));
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const rows = found ? rowsOf(found) : [];
  const erasable = found ? found.leads.length + found.contacts.length + found.activities + found.intakeEmails + found.deals.length > 0 : false;

  return (
    <>
      <p>When someone asks what you hold about them, or asks you to delete it. Find them by email address, then download everything or erase it. Each search, download and erasure is in the audit log.</p>
      <form className="find-row" onSubmit={(e) => void find(e)}>
        <label className="dlg-field">
          Email address
          <input type="email" required maxLength={254} placeholder="name@company.example" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <button className="btn primary" type="submit" disabled={busy}>
          Find
        </button>
      </form>
      <ErrorNote message={error} />

      {erased && (
        <>
          <p className="section-title">{erased.email}</p>
          <div className="list gap">
            <div className="item">
              <span className="grow">
                <b>Erased</b>
                <span>{erasedText(erased.counts)}</span>
              </span>
            </div>
          </div>
        </>
      )}

      {found && !erased && (
        <>
          <p className="section-title">
            {found.email}
            {rows.length > 0 && (
              <>
                <span className="grow" />
                <button className="btn" type="button" onClick={() => void download()}>
                  Download
                </button>
                {erasable && (
                  <button className="btn quiet" type="button" onClick={() => setErasing(true)}>
                    Erase
                  </button>
                )}
              </>
            )}
          </p>
          <div className="list gap" aria-label="Records for this address">
            {rows.length === 0 && <EmptyRow>Nothing in the CRM uses this address.</EmptyRow>}
            {rows.map((row) => (
              <div className="item" key={row.key}>
                <span className="grow">
                  <b>{row.title}</b>
                  <span>{row.detail}</span>
                </span>
                {row.kept && <span className="faint">Kept</span>}
              </div>
            ))}
          </div>
        </>
      )}

      {found && (
        <EraseSheet
          open={erasing}
          found={found}
          onClose={() => setErasing(false)}
          onErased={(counts) => {
            setErasing(false);
            setErased({ email: found.email, counts });
          }}
        />
      )}
    </>
  );
}

function EraseSheet({ open, found, onClose, onErased }: { open: boolean; found: Found; onClose: () => void; onErased: (counts: Erased) => void }) {
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const matches = confirm.trim().toLowerCase() === found.email;

  const close = () => {
    setConfirm("");
    setError("");
    onClose();
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!matches || busy) return;
    setError("");
    setBusy(true);
    try {
      const counts = await api<Erased>("POST", "/api/privacy/erase", { email: found.email, confirm });
      setConfirm("");
      onErased(counts);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open={open} title={`Erase ${found.email}?`} sub={eraseSub(found)} onClose={close}>
      <form onSubmit={(e) => void submit(e)}>
        <label className="dlg-field">
          Type the email address to confirm
          <input type="email" autoComplete="off" placeholder={found.email} value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        </label>
        <ErrorNote message={error} />
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={close}>
            Cancel
          </button>
          <button className="btn danger" type="submit" disabled={!matches || busy}>
            Erase
          </button>
        </div>
      </form>
    </Sheet>
  );
}

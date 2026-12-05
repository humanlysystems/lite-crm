import { useEffect, useState } from "react";
import { Icon } from "../../components/Icon";
import { useSaveTracker } from "../../components/SaveStatus";
import { api } from "../../lib/api";
import type { Owner } from "../../lib/crm";
import { type Stage, loadStages } from "../../lib/deals";
import { usePeople } from "../../lib/directory";
import { type DocTemplate, type DocumentOptions, MERGE_FIELDS, ROUTE_ROLE_WORD, type RouteRole, type Who } from "../../lib/documents";
import { errorMessage } from "../../lib/errors";
import { EmptyRow, FaintNote, PaneHead, PrimaryAdd } from "./pane-bits";

type Draft = Omit<DocTemplate, "id" | "version" | "archived" | "updatedAt"> & { id: string | null; version: number };

const BLANK: Draft = { id: null, version: 1, name: "", typeLabel: "", body: "", options: { remindEveryDays: 3, needsSeal: false, onComplete: {} }, defaultRoute: [] };

interface Skeleton {
  name: string;
  typeLabel: string;
  body: string;
}

/**
 * Admin, Manager and Sales: document templates (design §8). Editing the text saves a new version; documents
 * already made keep theirs. The limits of a simple electronic signature are stated here, once, plainly.
 */
export function DocumentTemplatesPane() {
  const [templates, setTemplates] = useState<DocTemplate[] | null>(null);
  const [skeletons, setSkeletons] = useState<Skeleton[]>([]);
  const [editing, setEditing] = useState<Draft | null>(null);
  const [error, setError] = useState("");
  const people = usePeople();
  const { track } = useSaveTracker();
  const nameOf = (userId: string) => {
    const person = people.find((p) => p.id === userId);
    return person ? person.name || person.email : "Someone";
  };

  async function reload() {
    setTemplates((await api<{ templates: DocTemplate[] }>("GET", "/api/doc-templates")).templates);
  }
  useEffect(() => {
    reload().catch((e) => setError(errorMessage(e)));
    api<{ skeletons: Skeleton[] }>("GET", "/api/doc-templates/skeletons").then((r) => setSkeletons(r.skeletons), () => undefined);
  }, []);

  async function save(draft: Draft) {
    setError("");
    const body = { name: draft.name, typeLabel: draft.typeLabel, body: draft.body, options: draft.options, defaultRoute: draft.defaultRoute };
    try {
      if (draft.id) await track(api("PUT", `/api/doc-templates/${draft.id}`, { ...body, version: draft.version }));
      else await track(api("POST", "/api/doc-templates", body));
      setEditing(null);
      await reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function archive(id: string) {
    setError("");
    try {
      await track(api("DELETE", `/api/doc-templates/${id}`));
      setEditing(null);
      await reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <div className="pane">
      <PaneHead>
        {!editing && <PrimaryAdd label="New template" onClick={() => setEditing({ ...BLANK })} />}
      </PaneHead>
      <p>Write each template once, with fields like {"{{client.company}}"} filled from the deal. Editing a template saves a new version; documents already sent keep theirs.</p>
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}

      {/* App-only: the template is edited in the pane rather than a sheet, because its text needs the room. */}
      {editing ? (
        <TemplateEditor
          draft={editing}
          skeletons={editing.id ? [] : skeletons}
          onCancel={() => setEditing(null)}
          onSave={(d) => void save(d)}
          onArchive={editing.id ? () => void archive(editing.id!) : undefined}
        />
      ) : (
        <div className="list" aria-label="Templates">
          {templates?.length === 0 && <EmptyRow>No templates yet</EmptyRow>}
          {(templates ?? []).map((t) => (
            <div className="item" key={t.id}>
              <span className="grow">
                <b>{t.name}</b>
                <span>{templateSummary(t, nameOf, approverRoleName(people))}</span>
              </span>
              {t.options.needsSeal && <span className="pill">Needs seal</span>}
              <button className="btn quiet" type="button" aria-label={`Edit ${t.name}`} onClick={() => setEditing({ ...t })}>
                Edit
              </button>
            </div>
          ))}
        </div>
      )}
      <FaintNote>
        Lite CRM doesn't include legal wording. Start from text your lawyer has approved. Signatures here are simple electronic signatures: fine for most
        business agreements, not for documents the law requires on paper, notarised, or with a qualified certificate.
      </FaintNote>
    </div>
  );
}

const WHO_SHORT: Record<string, string> = { primary_contact: "client", record_owner: "the owner" };

/**
 * Who "any approver" is, by role, for "Legal approves" (mock M:1745): the one main role all document approvers
 * share ("Manager"), or plain "an approver" when they differ or nobody may approve yet.
 */
export function approverRoleName(people: Owner[]): string {
  const roles = new Set(people.filter((p) => p.canApproveDocuments).map((p) => p.role ?? ""));
  const [only] = [...roles];
  return roles.size === 1 && only ? only : "an approver";
}
const ROLE_VERB: Record<RouteRole, string> = { approve: "approves", sign: "signs", copy: "gets a copy" };

/**
 * "v3. Client signs, then Sriram countersigns. Shows Create invoice when signed" (M:1745). One of our people
 * signing after the client is a countersignature.
 */
export function templateSummary(t: Pick<DocTemplate, "version" | "defaultRoute" | "options">, nameOf: (userId: string) => string, approverName = "an approver"): string {
  const steps = [...new Set(t.defaultRoute.map((r) => r.step))].sort((a, b) => a - b);
  let clientHasSigned = false;
  const phrases = steps.map((step) => {
    const rows = t.defaultRoute.filter((r) => r.step === step);
    const phrase = rows
      .map((r) => {
        const who = r.who.startsWith("user:") ? nameOf(r.who.slice(5)) : r.who === "any_approver" ? approverName : (WHO_SHORT[r.who] ?? r.who);
        const verb = r.role === "sign" && clientHasSigned && r.who !== "primary_contact" ? "countersigns" : ROLE_VERB[r.role];
        return `${who} ${verb}`;
      })
      .join(" and ");
    if (rows.some((r) => r.role === "sign" && r.who === "primary_contact")) clientHasSigned = true;
    return phrase;
  });
  const route = phrases.length === 0 ? "No default route" : phrases.length === 2 ? `${phrases[0]}, then ${phrases[1]}` : phrases.join(", ");
  const sentence = route.charAt(0).toUpperCase() + route.slice(1);
  return `v${t.version}. ${sentence}${t.options.onComplete.offerInvoice ? ". Shows Create invoice when signed" : ""}`;
}

const WHO_LABEL: Record<string, string> = { primary_contact: "The client contact on the record", record_owner: "The record's owner", any_approver: "Any approver" };

/** The card's second line, as the mock's route subtitles: what the choice means when a document is made. */
function whoLine(who: Who, people: Owner[]): string {
  if (who === "primary_contact") return "Filled from the record";
  if (who === "record_owner") return "Whoever owns the record";
  if (who === "any_approver") return "Anyone who can approve documents";
  const person = people.find((p) => p.id === who.slice(5));
  return person ? [person.role, person.email].filter(Boolean).join(", ") : "";
}

function TemplateEditor({
  draft,
  skeletons,
  onCancel,
  onSave,
  onArchive,
}: {
  draft: Draft;
  /** Examples to start a new template from; empty when editing one. */
  skeletons: Skeleton[];
  onCancel: () => void;
  onSave: (d: Draft) => void;
  onArchive?: () => void;
}) {
  const [d, setD] = useState<Draft>(draft);
  const startFrom = (name: string) => {
    const skeleton = skeletons.find((k) => k.name === name);
    setD(skeleton ? { ...d, name: skeleton.name.replace(/ \(example\)$/, ""), typeLabel: skeleton.typeLabel, body: skeleton.body } : { ...d, name: "", typeLabel: "", body: "" });
  };
  const [stages, setStages] = useState<Stage[]>([]);
  const people = usePeople();
  useEffect(() => {
    loadStages().then(setStages, () => undefined);
  }, []);
  const setOptions = (patch: Partial<DocumentOptions>) => setD({ ...d, options: { ...d.options, ...patch } });
  const setOnComplete = (patch: Partial<DocumentOptions["onComplete"]>) => setOptions({ onComplete: { ...d.options.onComplete, ...patch } });
  const setRow = (i: number, patch: Partial<Draft["defaultRoute"][number]>) => setD({ ...d, defaultRoute: d.defaultRoute.map((r, j) => (j === i ? { ...r, ...patch } : r)) });

  return (
    <form
      aria-label="Edit template"
      style={{ marginTop: 16 }}
      onSubmit={(e) => {
        e.preventDefault();
        onSave(d);
      }}
    >
      {skeletons.length > 0 && (
        <label className="dlg-field">
          Start from
          <select defaultValue="" onChange={(e) => startFrom(e.target.value)}>
            <option value="">A blank page</option>
            {skeletons.map((k) => (
              <option key={k.name} value={k.name}>
                {k.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="dlg-field">
        Name
        <input value={d.name} maxLength={120} required onChange={(e) => setD({ ...d, name: e.target.value })} />
      </label>
      <label className="dlg-field">
        Type
        <input value={d.typeLabel} maxLength={40} placeholder="NDA, SOW, proposal…" onChange={(e) => setD({ ...d, typeLabel: e.target.value })} />
      </label>
      <label className="dlg-field">
        Text
        <textarea className="doc-body" rows={16} value={d.body} aria-label="Text" onChange={(e) => setD({ ...d, body: e.target.value })} />
        <span className="muted" style={{ fontSize: ".75rem" }}>
          ## for headings, - for lists, **bold**. Merge fields: {MERGE_FIELDS.map((f) => `{{${f}}}`).join(", ")}.
        </span>
      </label>

      <p className="section-title">Default route</p>
      <p className="muted" style={{ fontSize: ".8rem" }}>
        Filled in when a document is made from this template; the sender can change it on each one.
      </p>
      {/* The mock's route cards (M:421-430, 1596): step, who (with a line saying what that means), role. */}
      <ol className="route" aria-label="Default route">
        {d.defaultRoute.map((r, i) => (
          <li key={i}>
            <input
              className="stepin"
              inputMode="numeric"
              value={r.step}
              aria-label={`Row ${i + 1} step`}
              onChange={(e) => setRow(i, { step: Math.max(1, Math.min(20, Number(e.target.value.replace(/\D/g, "")) || 1)) })}
            />
            <span className="who2">
              <select className="who-pick" value={r.who} aria-label={`Row ${i + 1} who`} onChange={(e) => setRow(i, { who: e.target.value as Who })}>
                {(r.role === "approve" ? ["any_approver"] : ["primary_contact", "record_owner"]).map((w) => (
                  <option key={w} value={w}>
                    {WHO_LABEL[w]}
                  </option>
                ))}
                {people
                  .filter((p) => r.role !== "approve" || p.canApproveDocuments)
                  .map((p) => (
                    <option key={p.id} value={`user:${p.id}`}>
                      {p.name || p.email}
                    </option>
                  ))}
              </select>
              <span>{whoLine(r.who, people)}</span>
            </span>
            <span className="route-end">
              <select
                className="inline"
                value={r.role}
                aria-label={`Row ${i + 1} role`}
                onChange={(e) => {
                  const role = e.target.value as RouteRole;
                  // Keep "who" valid for the new role: approvers are our people, signers can be the client.
                  const who = role === "approve" ? (r.who.startsWith("user:") ? r.who : "any_approver") : r.who === "any_approver" ? "primary_contact" : r.who;
                  setRow(i, { role, who });
                }}
              >
                {(Object.keys(ROUTE_ROLE_WORD) as RouteRole[]).map((role) => (
                  <option key={role} value={role}>
                    {ROUTE_ROLE_WORD[role]}
                  </option>
                ))}
              </select>
              <button className="btn quiet" type="button" aria-label={`Remove row ${i + 1}`} onClick={() => setD({ ...d, defaultRoute: d.defaultRoute.filter((_, j) => j !== i) })}>
                <Icon name="close" />
              </button>
            </span>
          </li>
        ))}
      </ol>
      <button
        className="btn quiet"
        type="button"
        style={{ margin: "-4px 0 14px" }}
        onClick={() => setD({ ...d, defaultRoute: [...d.defaultRoute, { role: "sign", step: d.defaultRoute.length + 1, who: "primary_contact" }] })}
      >
        <Icon name="plus" />
        Add person
      </button>

      <p className="section-title">Reminders and after signing</p>
      <label className="dlg-field">
        Remind every (days, 0 for never)
        <input type="number" min={0} max={30} value={d.options.remindEveryDays} onChange={(e) => setOptions({ remindEveryDays: Math.max(0, Math.min(30, Number(e.target.value) || 0)) })} />
      </label>
      <label className="check-row">
        <input type="checkbox" checked={d.options.needsSeal} onChange={(e) => setOptions({ needsSeal: e.target.checked })} />
        Put the company seal on our countersignature (when the signer may apply it)
      </label>
      <label className="dlg-field">
        When everyone has signed a deal's document, move the deal to
        <select value={d.options.onComplete.stageId ?? ""} onChange={(e) => setOnComplete({ stageId: e.target.value || null })}>
          <option value="">Leave the stage as it is</option>
          {stages.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      <label className="check-row">
        <input type="checkbox" checked={d.options.onComplete.createTask === true} onChange={(e) => setOnComplete({ createTask: e.target.checked })} />
        Create a follow-up task for the deal owner
      </label>
      <label className="check-row">
        <input type="checkbox" checked={d.options.onComplete.offerInvoice === true} onChange={(e) => setOnComplete({ offerInvoice: e.target.checked })} />
        Offer Create invoice on the deal (for an SOW or order form)
      </label>

      {/* The mock's sheet actions (M:286, 1353): Cancel, then the primary action, at the right. Archive is app-only. */}
      <div className="dlg-actions" style={{ marginTop: 16 }}>
        {onArchive && (
          <button className="btn quiet" type="button" style={{ marginRight: "auto" }} onClick={onArchive}>
            Archive
          </button>
        )}
        <button className="btn" type="button" onClick={onCancel}>
          Cancel
        </button>
        <button className="btn primary" type="submit">
          Save template
        </button>
      </div>
    </form>
  );
}

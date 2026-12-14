import { type FormEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BULK_LIMIT, type BulkAction, type BulkList, SINGULAR, countOf, matchingIds, outcomeText, runBulk } from "../lib/bulk";
import { LEAD_STATUS_LABEL } from "../lib/crm";
import { type CustomField, customChanges, useCustomFields } from "../lib/custom-fields";
import { personLabel, usePeople } from "../lib/directory";
import { errorMessage } from "../lib/errors";
import { type SessionUser, canWriteCrm, hasAnyRole } from "../lib/types";
import { ErrorNote } from "./ErrorNote";
import type { RowSelection } from "./RecordList";
import { Sheet } from "./Sheet";

type SheetKind = "owner" | "status" | "stage" | "field" | "archive";

/** The bar's actions per list, in the mock's order (frames 1 and 7). */
const ACTIONS: Record<BulkList, { kind: SheetKind; label: string }[]> = {
  leads: [
    { kind: "owner", label: "Change owner" },
    { kind: "status", label: "Change status" },
    { kind: "field", label: "Set field" },
    { kind: "archive", label: "Archive" },
  ],
  contacts: [
    { kind: "owner", label: "Change owner" },
    { kind: "field", label: "Set field" },
    { kind: "archive", label: "Archive" },
  ],
  companies: [
    { kind: "owner", label: "Change owner" },
    { kind: "field", label: "Set field" },
    { kind: "archive", label: "Archive" },
  ],
  deals: [
    { kind: "owner", label: "Change owner" },
    { kind: "stage", label: "Move to stage" },
    { kind: "field", label: "Set field" },
    { kind: "archive", label: "Archive" },
  ],
};

const EDITABLE_STATUSES = ["new", "working", "qualified", "disqualified"] as const;

interface BulkOptions {
  list: BulkList;
  me: SessionUser;
  /** The ids loaded on screen, for the header box. */
  loadedIds: string[];
  /** How many records the filters match in all; null where the list can't say (the board). */
  total: number | null;
  /** The list's filter query, for "Select all that match"; null where there is none (the board). */
  query: string | null;
  /** Reloads the list after an action. */
  onDone: () => void;
  stages?: { id: string; name: string }[];
}

interface Outcome {
  text: string;
  /** After Archive: the records to restore on Undo. */
  undo: string[] | null;
}

/**
 * Bulk actions for one list (mock bulk-actions): the tick-box selection, the selection bar or the result line
 * that takes the filter line's place, and the sheets the bar opens. Viewers and Accounts get none of it.
 */
export function useBulk({ list, me, loadedIds, total, query, onDone, stages }: BulkOptions) {
  const canWrite = canWriteCrm(me);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  // "Select all that match": every id the filters match, taken from the server. Null while only ticks count.
  const [everyMatch, setEveryMatch] = useState<string[] | null>(null);
  const [tooMany, setTooMany] = useState(false);
  const [sheet, setSheet] = useState<SheetKind | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  // The query now, for an answer to "Select all that match" that arrives after the filters changed.
  const currentQuery = useRef(query);
  currentQuery.current = query;
  // A ticked row that left the list (a save moved it out of the filter, a reload dropped it) is unticked, so the
  // count always matches what can be seen.
  const loadedKey = loadedIds.join(",");
  useEffect(() => {
    const loaded = new Set(loadedKey.split(","));
    setPicked((now) => ([...now].every((id) => loaded.has(id)) ? now : new Set([...now].filter((id) => loaded.has(id)))));
  }, [loadedKey]);

  const clear = useCallback(() => {
    setPicked(new Set());
    setEveryMatch(null);
    setTooMany(false);
  }, []);
  // Changing the filters, the Open/Unassigned/All choice or the view clears the selection and the last result.
  useEffect(() => {
    clear();
    setOutcome(null);
  }, [query, clear]);

  const ids = everyMatch ?? [...picked];
  const tickedSet = useMemo(() => (everyMatch ? new Set(everyMatch) : picked), [everyMatch, picked]);

  // Ticking a row after "Select all that match" goes back to ticks, starting from everything that matched.
  const selection: RowSelection | null = canWrite
    ? {
        picked: tickedSet,
        toggle: (id) => {
          const next = new Set(tickedSet);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          setEveryMatch(null);
          setTooMany(false);
          setPicked(next);
        },
        setPage: (pageIds, ticked) => {
          setEveryMatch(null);
          setTooMany(false);
          setPicked(ticked ? new Set([...picked, ...pageIds]) : new Set([...picked].filter((id) => !pageIds.includes(id))));
        },
      }
    : null;

  async function selectEveryMatch() {
    if (query === null || list === "deals") return;
    const askedQuery = query;
    try {
      const found = await matchingIds(list, askedQuery);
      if (currentQuery.current !== askedQuery) return;
      if (found.tooMany) setTooMany(true);
      else setEveryMatch(found.ids);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function run(action: BulkAction, done: string, targets = ids) {
    setBusy(true);
    try {
      const result = await runBulk(list, targets, action);
      clear();
      setSheet(null);
      setError("");
      setOutcome({ text: outcomeText(list, done, result), undo: action.type === "archive" && result.changed > 0 ? result.changedIds : null });
      onDone();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  function openSheet(kind: SheetKind) {
    setError("");
    setSheet(kind);
  }

  const count = ids.length;
  const pageTicked = loadedIds.length > 0 && loadedIds.every((id) => picked.has(id));
  let allLine: ReactNode = null;
  if (everyMatch) allLine = <p className="all">All {countOf(list, everyMatch.length)} that match are selected.</p>;
  else if (tooMany || count > BULK_LIMIT)
    allLine = <p className="all">More than {BULK_LIMIT.toLocaleString()} {list} match. Narrow the filters to change them all at once.</p>;
  else if (pageTicked && total !== null && total > loadedIds.length && query !== null)
    allLine = (
      <p className="all">
        All {countOf(list, loadedIds.length)} on this page are selected.{" "}
        <button type="button" onClick={() => void selectEveryMatch()}>
          Select all {total.toLocaleString()} that match
        </button>
      </p>
    );

  const bar =
    count > 0 ? (
      <div className="select-bar" role="region" aria-label={`Selected ${list}`}>
        <b>{count.toLocaleString()} selected</b>
        {ACTIONS[list].map((a) => (
          <button key={a.kind} className="btn" type="button" disabled={count > BULK_LIMIT} onClick={() => openSheet(a.kind)}>
            {a.label}
          </button>
        ))}
        <div className="spacer" />
        <button className="btn quiet" type="button" onClick={clear}>
          Clear
        </button>
        {allLine}
        {error && !sheet && (
          <div style={{ flexBasis: "100%" }}>
            <ErrorNote message={error} />
          </div>
        )}
      </div>
    ) : outcome ? (
      <div className="filter-row" role="status">
        <span className="outcome muted">{outcome.text}</span>
        <div className="spacer" />
        {outcome.undo && (
          <button className="btn" type="button" disabled={busy} onClick={() => void run({ type: "restore" }, "Restored {n}", outcome.undo!)}>
            Undo
          </button>
        )}
        <button className="btn quiet" type="button" onClick={() => setOutcome(null)}>
          Dismiss
        </button>
      </div>
    ) : null;

  const shared = { list, count, busy, error, onClose: () => setSheet(null), run };
  const sheets = canWrite ? (
    <>
      <OwnerSheet open={sheet === "owner"} me={me} {...shared} />
      {list === "leads" && <StatusSheet open={sheet === "status"} {...shared} />}
      {list === "deals" && <StageSheet open={sheet === "stage"} stages={stages ?? []} {...shared} />}
      <FieldSheet open={sheet === "field"} {...shared} />
      <ArchiveSheet open={sheet === "archive"} {...shared} />
    </>
  ) : null;

  return { selection, line: bar, sheets, count, clear };
}

interface SheetProps {
  open: boolean;
  list: BulkList;
  count: number;
  busy: boolean;
  error: string;
  onClose: () => void;
  run: (action: BulkAction, done: string) => Promise<void>;
}

/** A bulk sheet's frame: the form, the error, Cancel and the action's own button. */
function BulkSheet({ open, title, onClose, onSubmit, submit, busy, error, disabled, children }: { open: boolean; title: string; onClose: () => void; onSubmit: () => void; submit: string; busy: boolean; error: string; disabled?: boolean; children?: ReactNode }) {
  const submitForm = (e: FormEvent) => {
    e.preventDefault();
    onSubmit();
  };
  return (
    <Sheet open={open} title={title} onClose={onClose}>
      <form onSubmit={submitForm}>
        {children}
        <ErrorNote message={error} />
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit" disabled={busy || disabled}>
            {submit}
          </button>
        </div>
      </form>
    </Sheet>
  );
}

/**
 * Mock frame 3. The same owner rule as one record (src/crm/owners.ts): an Admin or Manager picks anyone; Sales can
 * only take records for themselves or hand them back, so they are offered Me and No owner.
 */
function OwnerSheet({ open, me, list, count, busy, error, onClose, run }: SheetProps & { me: SessionUser }) {
  const people = usePeople();
  const anyone = hasAnyRole(me, "admin", "manager");
  const [ownerId, setOwnerId] = useState("");
  useEffect(() => {
    if (open) setOwnerId(anyone ? "" : me.id);
  }, [open, anyone, me.id]);
  const others = anyone ? people.filter((p) => p.id !== me.id) : [];
  const chosen = people.find((p) => p.id === ownerId);
  const teamNote = list === "leads" || list === "deals" ? `The previous owner joins each ${SINGULAR[list]}'s team, as when you change one ${SINGULAR[list]}.` : "";
  const emailNote = list === "leads" && chosen && ownerId !== me.id ? ` ${personLabel(chosen)} gets one email listing the leads.` : "";
  return (
    <BulkSheet open={open} title={`Change owner of ${countOf(list, count)}`} onClose={onClose} busy={busy} error={error} submit="Change owner" onSubmit={() => void run({ type: "owner", ownerId: ownerId || null }, "Changed the owner of {n}")}>
      <div className="dlg-field">
        <label htmlFor="bulk-owner">New owner</label>
        <select id="bulk-owner" value={ownerId} onChange={(e) => setOwnerId(e.target.value)} aria-describedby="bulk-owner-hint">
          <option value="">No owner</option>
          <option value={me.id}>Me</option>
          {others.map((p) => (
            <option key={p.id} value={p.id}>
              {personLabel(p)}
            </option>
          ))}
        </select>
        {(teamNote || emailNote) && (
          <p className="hint" id="bulk-owner-hint">
            {teamNote}
            {emailNote}
          </p>
        )}
      </div>
    </BulkSheet>
  );
}

/** Change status on Leads: the owner sheet's shape with a Status list. Converted is set only by converting. */
function StatusSheet({ open, list, count, busy, error, onClose, run }: SheetProps) {
  const [status, setStatus] = useState<string>("working");
  return (
    <BulkSheet open={open} title={`Change status of ${countOf(list, count)}`} onClose={onClose} busy={busy} error={error} submit="Change status" onSubmit={() => void run({ type: "status", status }, "Changed the status of {n}")}>
      <div className="dlg-field">
        <label htmlFor="bulk-status">New status</label>
        <select id="bulk-status" value={status} onChange={(e) => setStatus(e.target.value)}>
          {EDITABLE_STATUSES.map((s) => (
            <option key={s} value={s}>
              {LEAD_STATUS_LABEL[s]}
            </option>
          ))}
        </select>
      </div>
    </BulkSheet>
  );
}

/** Move to stage on the Pipeline. Won and lost deals stay where they are and are counted as skipped. */
function StageSheet({ open, list, count, busy, error, onClose, run, stages }: SheetProps & { stages: { id: string; name: string }[] }) {
  const [stageId, setStageId] = useState("");
  useEffect(() => {
    if (open && !stages.some((s) => s.id === stageId)) setStageId(stages[0]?.id ?? "");
  }, [open, stages, stageId]);
  const name = stages.find((s) => s.id === stageId)?.name ?? "";
  return (
    <BulkSheet open={open} title={`Move ${countOf(list, count)} to a stage`} onClose={onClose} busy={busy} error={error} disabled={!stageId} submit="Move to stage" onSubmit={() => void run({ type: "stage", stageId }, `Moved {n} to ${name}`)}>
      <div className="dlg-field">
        <label htmlFor="bulk-stage">Stage</label>
        <select id="bulk-stage" value={stageId} onChange={(e) => setStageId(e.target.value)}>
          {stages.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </div>
    </BulkSheet>
  );
}

/** Mock frame 4: a field, then its value. Every custom field type can be set; an empty value clears the field. */
function FieldSheet({ open, list, count, busy, error, onClose, run }: SheetProps) {
  const fields = useCustomFields(list);
  const [fieldId, setFieldId] = useState("");
  const [raw, setRaw] = useState<string | boolean>("");
  const [problem, setProblem] = useState("");
  const field = fields.find((f) => f.id === fieldId) ?? fields[0];
  useEffect(() => {
    if (!open) return;
    setRaw("");
    setProblem("");
  }, [open, field?.id]);

  function submit() {
    if (!field) return;
    const result = customChanges([field], { [field.id]: raw });
    if ("error" in result) {
      setProblem(result.error);
      return;
    }
    void run({ type: "field", fieldId: field.id, value: result.changes[field.id] ?? null }, `Set ${field.name} on {n}`);
  }

  return (
    <BulkSheet open={open} title={`Set a field on ${countOf(list, count)}`} onClose={onClose} busy={busy} error={problem || error} disabled={!field} submit="Set field" onSubmit={submit}>
      {field ? (
        <div className="field-row sheet-rows">
          <label htmlFor="bulk-field">Field</label>
          <select id="bulk-field" value={field.id} onChange={(e) => setFieldId(e.target.value)}>
            {fields.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
          <label htmlFor="bulk-value">Value</label>
          <FieldValue field={field} value={raw} onChange={setRaw} />
        </div>
      ) : (
        <p className="muted">There are no custom fields on {list} yet. An Admin adds them in Settings.</p>
      )}
    </BulkSheet>
  );
}

/** One input for the chosen field, drawn as its type. Dropdown and checkbox are lists, with Empty to clear. */
function FieldValue({ field, value, onChange }: { field: CustomField; value: string | boolean; onChange: (value: string | boolean) => void }) {
  const text = typeof value === "string" ? value : "";
  if (field.type === "checkbox")
    return (
      <select id="bulk-value" value={value === true ? "checked" : ""} onChange={(e) => onChange(e.target.value === "checked")}>
        <option value="checked">Checked</option>
        <option value="">Not checked</option>
      </select>
    );
  if (field.type === "dropdown")
    return (
      <select id="bulk-value" value={text} onChange={(e) => onChange(e.target.value)}>
        <option value="">Empty</option>
        {field.choices.map((choice) => (
          <option key={choice}>{choice}</option>
        ))}
      </select>
    );
  if (field.type === "long_text") return <textarea id="bulk-value" value={text} maxLength={5000} onChange={(e) => onChange(e.target.value)} />;
  if (field.type === "number") return <input id="bulk-value" className="num" inputMode="decimal" value={text} onChange={(e) => onChange(e.target.value)} />;
  if (field.type === "date") return <input id="bulk-value" type="date" value={text} onChange={(e) => onChange(e.target.value)} />;
  if (field.type === "link") return <input id="bulk-value" type="url" value={text} maxLength={1000} placeholder="https://" onChange={(e) => onChange(e.target.value)} />;
  return <input id="bulk-value" value={text} maxLength={500} onChange={(e) => onChange(e.target.value)} />;
}

/** Mock frame 5: always asks first and names the count. */
function ArchiveSheet({ open, list, count, busy, error, onClose, run }: SheetProps) {
  return (
    <BulkSheet open={open} title={`Archive ${countOf(list, count)}?`} onClose={onClose} busy={busy} error={error} submit={`Archive ${countOf(list, count)}`} onSubmit={() => void run({ type: "archive" }, "Archived {n}")}>
      <p className="muted" style={{ margin: "0 0 18px" }}>
        They leave your lists and search. You can undo this right after, or restore each one from its page.
      </p>
    </BulkSheet>
  );
}

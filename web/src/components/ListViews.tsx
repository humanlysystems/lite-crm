import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { type CustomField, type RecordType, loadCustomFields } from "../lib/custom-fields";
import { usePeople, personLabel } from "../lib/directory";
import { errorMessage } from "../lib/errors";
import { usePath } from "../lib/router";
import { type SessionUser, hasAnyRole } from "../lib/types";
import {
  CREATED_CHOICES,
  type Choice,
  DATE_CHOICES,
  FILTERABLE_TYPES,
  type Filters,
  LIST_NOUN,
  NUMBER_CHOICES,
  STATUS_CHOICES,
  type SavedView,
  type ViewList,
  cleanFilters,
  createView,
  customChoices,
  decodeFilters,
  deleteView,
  encodeFilters,
  filterQuery,
  hasFilters,
  loadViews,
  rememberView,
  rememberedView,
  sameFilters,
  updateView,
} from "../lib/views";
import { api } from "../lib/api";
import { CompanyPicker } from "./CompanyPicker";
import { ErrorNote } from "./ErrorNote";
import { Icon } from "./Icon";
import { Sheet } from "./Sheet";

const RECORD_TYPE: Record<ViewList, RecordType> = { leads: "leads", contacts: "contacts", companies: "companies", pipeline: "deals" };

/** The filters the address asked for on first load: `?v=<view>&f=<filters>`, or a Reports link's `?view=` on Leads. */
function filtersFromAddress(list: ViewList): { viewId: string | null; filters: Filters | null } {
  const params = new URLSearchParams(location.search);
  const encoded = params.get("f");
  const filters = encoded ? decodeFilters(encoded) : null;
  const seg = params.get("view");
  if (!filters && list === "leads" && seg && ["open", "unassigned", "all"].includes(seg)) return { viewId: null, filters: { seg } };
  return { viewId: params.get("v") ?? (filters ? null : rememberedView(list)), filters };
}

/** A list's saved views and filters, kept in the address so a copied link opens the same list. */
export function useListView(list: ViewList) {
  const path = usePath();
  const start = useMemo(() => filtersFromAddress(list), [list]);
  const [fields, setFields] = useState<CustomField[] | null>(null);
  // The field list failed to load: custom filters are kept as they are, just not applied, until the page reloads.
  const [fieldsFailed, setFieldsFailed] = useState(false);
  const [views, setViews] = useState<SavedView[] | null>(null);
  const [activeId, setActiveId] = useState<string | null>(start.viewId);
  const [filters, setFilters] = useState<Filters>(start.filters ?? {});
  // True until the saved view named in the address (or remembered) has been found and applied.
  const [waitingForView, setWaitingForView] = useState(start.viewId !== null && start.filters === null);
  const [note, setNote] = useState("");

  useEffect(() => {
    let live = true;
    loadCustomFields()
      .then((lists) => live && setFields(lists[RECORD_TYPE[list]]))
      .catch(() => {
        if (!live) return;
        setFieldsFailed(true);
        setFields([]);
      });
    loadViews(list)
      .then((loaded) => live && setViews(loaded))
      // Not reached is not deleted: the open view is let go for now but stays remembered for next time.
      .catch(() => {
        if (!live) return;
        setViews([]);
        setActiveId(null);
        setWaitingForView(false);
      });
    return () => {
      live = false;
    };
  }, [list]);

  // The view from the address opens once the list of views arrives; one that's gone (deleted, unshared) is forgotten.
  useEffect(() => {
    if (!views || !waitingForView) return;
    const view = views.find((v) => v.id === activeId);
    if (view) setFilters(view.filters);
    else {
      setActiveId(null);
      rememberView(list, null);
    }
    setWaitingForView(false);
  }, [views, waitingForView, activeId, list]);

  // A filter on a custom field that has since been deleted is dropped, and the line under the toolbar says so once.
  useEffect(() => {
    if (!fields || fieldsFailed || waitingForView) return;
    const gone = Object.keys(filters.custom ?? {}).filter((id) => !fields.some((f) => f.id === id));
    if (gone.length === 0) return;
    setFilters((now) => cleanFilters(now, fields));
    setNote(gone.length === 1 ? "A filter on a field that was deleted was removed." : "Filters on fields that were deleted were removed.");
  }, [fields, fieldsFailed, filters.custom, waitingForView]);

  // The company's name for the pill and the sheet, looked up as this person; a company they can't see stays unnamed.
  useEffect(() => {
    if (!filters.company || filters.companyName !== undefined) return;
    let live = true;
    const id = filters.company;
    api<{ company: { name: string } }>("GET", `/api/companies/${encodeURIComponent(id)}`)
      .then((r) => r.company.name)
      .catch(() => "")
      .then((name) => live && setFilters((now) => (now.company === id ? { ...now, companyName: name } : now)));
    return () => {
      live = false;
    };
  }, [filters.company, filters.companyName]);

  const known = fieldsFailed ? null : fields;
  const clean = useMemo(() => cleanFilters(filters, known), [filters, known]);
  const active = views?.find((v) => v.id === activeId) ?? null;

  // Keep the address in step, on the list and on an open record alike.
  useEffect(() => {
    if (waitingForView) return;
    const q = new URLSearchParams();
    if (activeId) q.set("v", activeId);
    if (Object.keys(clean).length) q.set("f", encodeFilters(clean));
    const search = q.size ? `?${q}` : "";
    if (location.search !== search) history.replaceState(null, "", `${location.pathname}${search}`);
  }, [path, activeId, clean, waitingForView]);

  const ready = fields !== null && !waitingForView;
  return {
    list,
    fields: fields ?? [],
    views,
    active,
    filters: clean,
    note: note || (fieldsFailed && clean.custom ? "Filters on custom fields are off: the field list didn't load. Reload the page to try again." : ""),
    /** The list API's query, or null while a saved view or the field list is still loading. */
    query: ready ? filterQuery(list, clean, fields).toString() : null,
    dirty: active !== null && !sameFilters(clean, cleanFilters(active.filters, known)),
    setFilters: (next: Filters) => {
      setNote("");
      setFilters(next);
    },
    openView: (view: SavedView | null) => {
      setNote("");
      setActiveId(view?.id ?? null);
      // "All" keeps the Leads buttons where they were; everything else is cleared.
      setFilters(view ? view.filters : filters.seg ? { seg: filters.seg } : {});
      rememberView(list, view?.id ?? null);
    },
    viewSaved: (view: SavedView) => {
      setViews((now) => [...(now ?? []).filter((v) => v.id !== view.id), view].sort(viewOrder));
      setActiveId(view.id);
      setFilters(view.filters);
      rememberView(list, view.id);
    },
    viewDeleted: (id: string) => {
      setViews((now) => (now ?? []).filter((v) => v.id !== id));
      setActiveId(null);
      setFilters(filters.seg ? { seg: filters.seg } : {});
      rememberView(list, null);
    },
  };
}

export type ListView = ReturnType<typeof useListView>;

/** The menu's order: the person's own views, then shared ones, each by name. */
const viewOrder = (a: SavedView, b: SavedView) => Number(b.mine) - Number(a.mine) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

/** Moves focus through a menu's buttons with the arrow keys; Escape closes it. */
function onMenuKey(event: KeyboardEvent<HTMLDivElement>, close: () => void) {
  const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
  const i = items.indexOf(document.activeElement as HTMLButtonElement);
  if (event.key === "ArrowDown") {
    event.preventDefault();
    items[(i + 1) % items.length]?.focus();
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    items[(i - 1 + items.length) % items.length]?.focus();
  } else if (event.key === "Escape") close();
}

/** The toolbar's Views button: shows the open view's name and opens the list of views (mock frame 2). */
export function ViewsButton({ view }: { view: ListView }) {
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = () => {
    setPlace(null);
    trigger.current?.focus();
  };

  useEffect(() => {
    if (!place) return;
    menu.current?.querySelector<HTMLButtonElement>('[aria-checked="true"], button')?.focus();
    const onPress = (e: PointerEvent) => {
      const target = e.target as Element;
      if (!menu.current?.contains(target) && !trigger.current?.contains(target)) setPlace(null);
    };
    window.addEventListener("pointerdown", onPress);
    return () => window.removeEventListener("pointerdown", onPress);
  }, [place]);

  const pick = (saved: SavedView | null) => {
    view.openView(saved);
    close();
  };
  const own = (view.views ?? []).filter((v) => v.mine);
  const shared = (view.views ?? []).filter((v) => !v.mine);
  const item = (saved: SavedView) => (
    <button key={saved.id} type="button" role="menuitemradio" aria-checked={view.active?.id === saved.id} onClick={() => pick(saved)}>
      {view.active?.id === saved.id ? <Icon name="tick" /> : <span style={{ width: 16, flex: "none" }} />}
      {saved.name}
    </button>
  );

  return (
    <>
      <button
        ref={trigger}
        className="btn views-btn"
        type="button"
        aria-haspopup="menu"
        aria-expanded={place !== null}
        onClick={(e) => {
          if (place) return setPlace(null);
          const box = e.currentTarget.getBoundingClientRect();
          setPlace({ top: box.bottom + 4, left: box.left });
        }}
      >
        <span>{view.active?.name ?? "Views"}</span>
        <Icon name="down" />
      </button>
      {place && (
        <div ref={menu} className="menu" role="menu" aria-label="Views" style={{ top: place.top, left: place.left, transformOrigin: "top left" }} onKeyDown={(e) => onMenuKey(e, close)}>
          <button type="button" role="menuitemradio" aria-checked={view.active === null} onClick={() => pick(null)}>
            All {LIST_NOUN[view.list]}
          </button>
          {own.length > 0 && <div className="label">Your views</div>}
          {own.map(item)}
          {shared.length > 0 && <div className="label">Shared with everyone</div>}
          {shared.map(item)}
          {own.length + shared.length === 0 && <div className="label">No saved views yet</div>}
        </div>
      )}
    </>
  );
}

export interface FilterContext {
  /** Leads: the sites leads came from, for Source. */
  sites?: string[];
  /** Pipeline: the stages, for Stage. */
  stages?: { id: string; name: string }[];
}

interface FilterRowDef {
  key: string;
  label: string;
  any: string;
  choices: Choice[];
}

const OWNER_LABEL: Record<string, string> = { me: "Me", none: "No owner" };

/** The sheet's built-in rows for one list, in the mock's order (frame 3). Company and custom fields are added apart. */
function builtInRows(list: ViewList, people: { id: string; name: string; email: string }[], context: FilterContext): FilterRowDef[] {
  const owner: FilterRowDef = {
    key: "owner",
    label: "Owner",
    any: "Anyone",
    choices: [
      { value: "me", label: "Me" },
      { value: "none", label: "No owner" },
      ...people.map((p) => ({ value: p.id, label: personLabel(p) })),
    ],
  };
  if (list === "leads") {
    return [
      owner,
      { key: "status", label: "Status", any: "Any status", choices: STATUS_CHOICES },
      { key: "source", label: "Source", any: "Any source", choices: [{ value: "manual", label: "Manual" }, ...(context.sites ?? []).map((s) => ({ value: `site:${s}`, label: s }))] },
      { key: "created", label: "Received", any: "Any time", choices: CREATED_CHOICES },
    ];
  }
  if (list === "pipeline") {
    return [
      owner,
      { key: "stage", label: "Stage", any: "Any stage", choices: (context.stages ?? []).map((s) => ({ value: s.id, label: s.name })) },
      { key: "amount", label: "Amount", any: "Any", choices: NUMBER_CHOICES },
      { key: "close", label: "Expected close", any: "Any time", choices: [...DATE_CHOICES, { value: "empty", label: "No date" }] },
    ];
  }
  return [owner, { key: "created", label: "Added", any: "Any time", choices: CREATED_CHOICES }];
}

const customRows = (fields: CustomField[]): (FilterRowDef & { field: CustomField })[] =>
  fields.filter((f) => FILTERABLE_TYPES.has(f.type)).map((f) => ({ key: f.id, label: f.name, any: "Any", choices: customChoices(f), field: f }));

// Times and amounts read as part of a sentence in a pill: "Received: last 7 days", "Amount: over 25k".
const LOWER_KEYS = new Set(["created", "amount", "close"]);
const pillText = (row: FilterRowDef, value: string, lower: boolean) => {
  const label = row.choices.find((c) => c.value === value)?.label ?? OWNER_LABEL[value] ?? value;
  return `${row.label}: ${lower && /^[A-Z][a-z]/.test(label) ? label.charAt(0).toLowerCase() + label.slice(1) : label}`;
};

/** The pills for the filters in use, in the sheet's order. */
function filterPills(view: ListView, people: { id: string; name: string; email: string }[], context: FilterContext): string[] {
  const f = view.filters as Record<string, string | undefined>;
  const pills = builtInRows(view.list, people, context)
    .filter((row) => f[row.key])
    .map((row) => (row.key === "source" && f.source?.startsWith("site:") ? `Source: ${f.source.slice(5)}` : pillText(row, f[row.key]!, LOWER_KEYS.has(row.key))));
  if (view.filters.company) pills.splice(1, 0, `Company: ${view.filters.companyName === undefined ? "…" : view.filters.companyName || "one you can't see"}`);
  for (const row of customRows(view.fields)) {
    const value = view.filters.custom?.[row.key];
    if (value) pills.push(pillText(row, value, row.field.type === "number" || row.field.type === "date"));
  }
  return pills;
}

/** The Filter sheet (mock frame 3): one choice per row. Apply changes the list at once; nothing is saved. */
export function FilterSheet({ view, open, onClose, context }: { view: ListView; open: boolean; onClose: () => void; context: FilterContext }) {
  const people = usePeople();
  const [draft, setDraft] = useState<Filters>(view.filters);
  useEffect(() => {
    if (open) setDraft(view.filters);
  }, [open, view.filters]);

  const set = (key: string, value: string) => setDraft((d) => ({ ...d, [key]: value }));
  const setCustom = (id: string, value: string) => setDraft((d) => ({ ...d, custom: { ...d.custom, [id]: value } }));
  const select = (row: FilterRowDef, value: string, onChange: (value: string) => void) => (
    <div className="dlg-field" key={row.key}>
      <label htmlFor={`filter-${row.key}`}>{row.label}</label>
      <select id={`filter-${row.key}`} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{row.any}</option>
        {row.choices.map((c) => (
          <option key={c.value} value={c.value}>
            {c.label}
          </option>
        ))}
        {/* A saved choice no longer offered (a person removed, a choice renamed) still shows, so the sheet matches the list. */}
        {value && !row.choices.some((c) => c.value === value) && <option value={value}>{value.replace(/^(is|site):/, "")}</option>}
      </select>
    </div>
  );
  const builtIn = builtInRows(view.list, people, context);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    view.setFilters(cleanFilters({ ...draft, seg: view.filters.seg }, view.fields));
    onClose();
  };

  return (
    <Sheet open={open} title={`Filter ${LIST_NOUN[view.list]}`} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="field-row sheet-rows">
          {builtIn.map((row, i) => (
            <FilterRowWithCompany key={row.key} list={view.list} first={i === 0} draft={draft} onCompany={(company) => setDraft((d) => ({ ...d, company: company?.id ?? "", companyName: company?.name ?? "" }))}>
              {select(row, (draft as Record<string, string | undefined>)[row.key] ?? "", (value) => set(row.key, value))}
            </FilterRowWithCompany>
          ))}
          {customRows(view.fields).map((row) => select(row, draft.custom?.[row.key] ?? "", (value) => setCustom(row.key, value)))}
        </div>
        <div className="dlg-actions">
          <button className="btn quiet" type="button" style={{ marginRight: "auto" }} onClick={() => setDraft({})}>
            Clear
          </button>
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit">
            Apply
          </button>
        </div>
      </form>
    </Sheet>
  );
}

/** Contacts put Company straight after Owner. It is found by typing, as everywhere else a company is chosen. */
function FilterRowWithCompany({ list, first, draft, onCompany, children }: { list: ViewList; first: boolean; draft: Filters; onCompany: (c: { id: string; name: string } | null) => void; children: ReactNode }) {
  if (list !== "contacts" || !first) return <>{children}</>;
  return (
    <>
      {children}
      <div className="dlg-field">
        <span>Company</span>
        <CompanyPicker value={draft.company ? { id: draft.company, name: draft.companyName ?? "" } : null} onChange={onCompany} label="Company" />
      </div>
    </>
  );
}

/** The line under the toolbar (mock frame 1): the filters in use, and the view's actions. */
export function FilterLine({ view, context, onSave, onEdit }: { view: ListView; context: FilterContext; onSave: () => void; onEdit: () => void }) {
  const people = usePeople();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const active = view.active;
  if (!active && !hasFilters(view.filters) && !view.note) return null;

  async function saveChanges() {
    if (!active) return;
    setBusy(true);
    try {
      view.viewSaved(await updateView(active.id, { filters: view.filters }));
      setError("");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const ownable = active?.canEdit ?? false;
  return (
    <div className="filter-row" aria-label="Filters in use">
      {filterPills(view, people, context).map((text) => (
        <span key={text} className="pill">
          {text}
        </span>
      ))}
      <div className="spacer" />
      {active && ownable && view.dirty && (
        <button className="btn" type="button" disabled={busy} onClick={() => void saveChanges()}>
          Save changes
        </button>
      )}
      {active && ownable && (
        <button className="btn quiet" type="button" onClick={onEdit}>
          Edit view
        </button>
      )}
      {!active && hasFilters(view.filters) && (
        <button className="btn quiet" type="button" onClick={() => view.setFilters(view.filters.seg ? { seg: view.filters.seg } : {})}>
          Clear
        </button>
      )}
      {(!active || (!ownable && view.dirty)) && hasFilters(view.filters) && (
        <button className="btn" type="button" onClick={onSave}>
          Save view
        </button>
      )}
      {view.note && <p className="note muted">{view.note}</p>}
      {error && (
        <div style={{ flexBasis: "100%" }}>
          <ErrorNote message={error} />
        </div>
      )}
    </div>
  );
}

/** Save view and Edit view (mock frames 4 and 5): a name and who sees it; Edit view can also delete. */
export function SaveViewSheet({ view, mode, me, onClose }: { view: ListView; mode: "save" | "edit" | null; me: SessionUser; onClose: () => void }) {
  const editing = mode === "edit" ? view.active : null;
  const [name, setName] = useState("");
  const [shared, setShared] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!mode) return;
    setName(editing?.name ?? "");
    setShared(editing?.shared ?? false);
    setError("");
  }, [mode, editing]);
  const canShare = hasAnyRole(me, "admin", "manager") || (editing?.shared ?? false);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const trimmed = name.trim();
      view.viewSaved(editing ? await updateView(editing.id, { name: trimmed, shared }) : await createView({ list: view.list, name: trimmed, filters: view.filters, shared }));
    });
  };

  return (
    <Sheet open={mode !== null} title={editing ? "Edit view" : "Save view"} onClose={onClose}>
      <form onSubmit={submit}>
        <label className="dlg-field">
          Name
          <input value={name} maxLength={60} required onChange={(e) => setName(e.target.value)} />
        </label>
        <div className="dlg-field">
          <label htmlFor="view-who">Who sees it</label>
          <select id="view-who" value={shared ? "everyone" : "me"} onChange={(e) => setShared(e.target.value === "everyone")} aria-describedby="view-who-hint">
            <option value="me">Only me</option>
            {canShare && <option value="everyone">Everyone</option>}
          </select>
          <p className="hint" id="view-who-hint">
            Everyone sees only the {LIST_NOUN[view.list]} they can already see.
          </p>
        </div>
        <ErrorNote message={error} />
        <div className="dlg-actions">
          {editing && (
            <button
              className="btn quiet"
              type="button"
              style={{ marginRight: "auto" }}
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await deleteView(editing.id);
                  view.viewDeleted(editing.id);
                })
              }
            >
              Delete view
            </button>
          )}
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit" disabled={busy || name.trim() === ""}>
            {editing ? "Save" : "Save view"}
          </button>
        </div>
      </form>
    </Sheet>
  );
}

/** The toolbar's Views and Filter buttons, plus the sheets they open. The filter line is placed by the screen. */
export function useViewControls(view: ListView, me: SessionUser, context: FilterContext) {
  const [filtering, setFiltering] = useState(false);
  const [saving, setSaving] = useState<"save" | "edit" | null>(null);
  return {
    // The Leads buttons sit between Views and Filter in the mock, so each screen places the two buttons itself.
    viewsButton: <ViewsButton view={view} />,
    filterButton: (
      <button className="btn" type="button" onClick={() => setFiltering(true)}>
        Filter
      </button>
    ),
    line: <FilterLine view={view} context={context} onSave={() => setSaving("save")} onEdit={() => setSaving("edit")} />,
    sheets: (
      <>
        <FilterSheet view={view} open={filtering} onClose={() => setFiltering(false)} context={context} />
        <SaveViewSheet view={view} mode={saving} me={me} onClose={() => setSaving(null)} />
      </>
    ),
  };
}


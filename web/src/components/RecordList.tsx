import { type CSSProperties, type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";
import { Icon } from "./Icon";
import { ListFoot } from "./ListFoot";

export interface Column<T> {
  header: string;
  cell: (row: T) => ReactNode;
  /** "wide": hidden while the panel is open. "mobile": one of the two cells shown on phones. */
  show?: "wide" | "mobile";
  /** The last column, as in the mock: header and cell right-aligned with the row's 20px end padding. */
  align?: "right";
}

interface RecordListProps<T extends { id: string }> {
  label: string;
  rows: T[];
  columns: Column<T>[];
  selectedId: string | null;
  onOpen: (id: string) => void;
  onClose: () => void;
  empty: ReactNode;
  more?: { onMore: () => void; busy: boolean } | null;
  /** How many rows the list's filter matches in all, for the count beside Show more. */
  total?: number | null;
  panel: ReactNode;
  /** Tick boxes for bulk actions (mock bulk-actions), for people who can change records. */
  selection?: RowSelection | null;
  /** The row's name for its tick box's label ("Select Jordan Blake"). */
  rowLabel?: (row: T) => string;
}

export interface RowSelection {
  picked: ReadonlySet<string>;
  toggle: (id: string) => void;
  /** Ticks or unticks every loaded row. */
  setPage: (ids: string[], ticked: boolean) => void;
}

/** The header box: ticked when every loaded row is, half-ticked when some are. */
function PageTick({ label, ids, selection }: { label: string; ids: string[]; selection: RowSelection }) {
  const ticked = ids.filter((id) => selection.picked.has(id)).length;
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = ticked > 0 && ticked < ids.length;
  }, [ticked, ids.length]);
  return <input ref={ref} type="checkbox" aria-label={`Select all ${label.toLowerCase()} on this page`} checked={ticked > 0 && ticked === ids.length} onChange={(e) => selection.setPage(ids, e.target.checked)} />;
}

/** The mock's list + inspector: a table on the left, the open record on the right (a sheet on phones). */
export function RecordList<T extends { id: string }>({ label, rows, columns, selectedId, onOpen, onClose, empty, more, total, panel, selection, rowLabel }: RecordListProps<T>) {
  const open = selectedId !== null;

  // Escape closes the panel from anywhere in the view, not only from a focused row.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector("dialog[open]")) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  function onKeyDown(event: KeyboardEvent<HTMLTableRowElement>, id: string) {
    const row = event.currentTarget;
    if (event.key === "Enter") onOpen(id);
    if (event.key === "ArrowDown") (row.nextElementSibling as HTMLElement | null)?.focus();
    if (event.key === "ArrowUp") (row.previousElementSibling as HTMLElement | null)?.focus();
  }

  const columnClass = (c: Column<T>) =>
    [c.show === "wide" ? "wide" : "", c.show === "mobile" ? "m-show" : "", c.align === "right" ? "right" : ""].join(" ").trim() || undefined;

  return (
    <div className={open ? "split open" : "split"}>
      <div className="list-pane">
        {rows.length === 0 ? (
          <div className="empty">{empty}</div>
        ) : (
          <table className="grid" aria-label={label}>
            <thead>
              <tr>
                {selection && (
                  <th className="pick">
                    <PageTick label={label} ids={rows.map((r) => r.id)} selection={selection} />
                  </th>
                )}
                {columns.map((c) => (
                  <th key={c.header} className={columnClass(c)}>
                    {c.header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr
                  key={row.id}
                  className="row"
                  tabIndex={0}
                  aria-selected={row.id === selectedId || (selection?.picked.has(row.id) ?? false)}
                  onClick={() => onOpen(row.id)}
                  onKeyDown={(e) => onKeyDown(e, row.id)}
                >
                  {selection && (
                    // The box changes the selection only; the rest of the row still opens the record.
                    <td className="pick" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                      <input type="checkbox" aria-label={`Select ${rowLabel?.(row) ?? "row"}`} checked={selection.picked.has(row.id)} onChange={() => selection.toggle(row.id)} />
                    </td>
                  )}
                  {columns.map((c) => (
                    <td key={c.header} className={columnClass(c)}>
                      {c.cell(row)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {rows.length > 0 && <ListFoot className="more-row" loaded={rows.length} total={total ?? null} more={more ?? null} />}
      </div>
      <aside className="inspector" aria-label={`${label}: details`} aria-hidden={!open}>
        <div className="inspector-inner">{open && panel}</div>
      </aside>
    </div>
  );
}

/**
 * The large avatar in a record panel's header. The mock draws the lead's in #5B6577 (--ink-2): a lead, contact or
 * company isn't a person on the team, so it never takes a palette colour from lib/avatar.
 */
export const RECORD_AVATAR_STYLE = { "--bgc": "#5B6577" } as CSSProperties;

export function PanelHeader({ title, sub, avatar, onClose }: { title: string; sub?: ReactNode; avatar: ReactNode; onClose: () => void }) {
  return (
    <header>
      {avatar}
      <div style={{ flex: 1, minWidth: 0 }}>
        <h3>{title}</h3>
        {sub && (
          <div className="muted" style={{ fontSize: ".8125rem" }}>
            {sub}
          </div>
        )}
      </div>
      <button className="btn panel-close" type="button" aria-label="Close" onClick={onClose}>
        <Icon name="close" />
      </button>
    </header>
  );
}

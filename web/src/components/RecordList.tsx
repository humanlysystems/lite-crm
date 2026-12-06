import { type CSSProperties, type KeyboardEvent, type ReactNode, useEffect } from "react";
import { Icon } from "./Icon";

export interface Column<T> {
  header: string;
  cell: (row: T) => ReactNode;
  /** "wide": hidden while the panel is open. "mobile": one of the two cells shown on phones. */
  show?: "wide" | "mobile";
  /** The last column, as in the mock: header and cell right-aligned with the row's 20px end padding. */
  align?: "right";
  /** Only the cell right-aligned, the header left (the mock's Leads Status column). */
  cellAlign?: "right";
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
  panel: ReactNode;
}

/** The mock's list + inspector: a table on the left, the open record on the right (a sheet on phones). */
export function RecordList<T extends { id: string }>({ label, rows, columns, selectedId, onOpen, onClose, empty, more, panel }: RecordListProps<T>) {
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

  const headerClass = (c: Column<T>) =>
    [c.show === "wide" ? "wide" : "", c.show === "mobile" ? "m-show" : "", c.align === "right" ? "right" : ""].join(" ").trim() || undefined;
  const cellClass = (c: Column<T>) => [headerClass(c) ?? "", c.cellAlign === "right" ? "cell-right" : ""].join(" ").trim() || undefined;

  return (
    <div className={open ? "split open" : "split"}>
      <div className="list-pane">
        {rows.length === 0 ? (
          <div className="empty">{empty}</div>
        ) : (
          <table className="grid" aria-label={label}>
            <thead>
              <tr>
                {columns.map((c) => (
                  <th key={c.header} className={headerClass(c)}>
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
                  aria-selected={row.id === selectedId}
                  onClick={() => onOpen(row.id)}
                  onKeyDown={(e) => onKeyDown(e, row.id)}
                >
                  {columns.map((c) => (
                    <td key={c.header} className={cellClass(c)}>
                      {c.cell(row)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {more && (
          <div className="more-row">
            <button className="btn" type="button" onClick={more.onMore} disabled={more.busy}>
              Show more
            </button>
          </div>
        )}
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
      <button className="btn quiet" type="button" aria-label="Close" onClick={onClose}>
        <Icon name="close" />
      </button>
    </header>
  );
}

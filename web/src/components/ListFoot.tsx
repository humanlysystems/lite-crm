import type { CSSProperties } from "react";
import { LOCALE } from "../lib/format";

/** The server's page size (PAGE_SIZE in src/crm/common.ts): a list that fits in one page needs no count. */
const PAGE_SIZE = 50;

/**
 * The foot of a paged list (mock external-and-paging, frame 3): Show more while there is more, beside how many of
 * how many are loaded ("50 of 1,284"). Once everything is in, the button goes and the line reads "All 1,284".
 * `total` is null until the first page has answered; until then only the button shows.
 */
export function ListFoot({
  loaded,
  total,
  more,
  className,
  style,
}: {
  loaded: number;
  total: number | null;
  more: { onMore: () => void; busy: boolean } | null;
  /** The caller's own spacing class ("more-row" under a record table). */
  className?: string;
  style?: CSSProperties;
}) {
  const counted = total !== null && total > PAGE_SIZE;
  if (!more && !counted) return null;
  // Rows can be added while paging, so what is loaded may pass the first page's count.
  const all = Math.max(total ?? 0, loaded).toLocaleString(LOCALE);
  return (
    <div className={className ? `list-foot ${className}` : "list-foot"} style={style}>
      {more && (
        <button className="btn" type="button" onClick={more.onMore} disabled={more.busy}>
          Show more
        </button>
      )}
      {counted && <span className="faint num">{more ? `${loaded.toLocaleString(LOCALE)} of ${all}` : `All ${all}`}</span>}
    </div>
  );
}

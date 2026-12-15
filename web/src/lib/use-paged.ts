import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { errorMessage } from "./errors";

/**
 * A list endpoint that pages by cursor ({ [key]: T[], nextCursor, total }). `url` changes (a filter) start over;
 * `more()` appends the next page. `replace` patches one row in place after an edit in the panel, keeping list-only keys the edit didn't send. `total` is how many
 * rows the filter matches in all, which the server counts on the first page only.
 */
/** `url` null waits: nothing loads until the caller knows what to ask for (a saved view still loading). */
export function usePaged<T extends { id: string }>(url: string | null, key: string) {
  const [rows, setRows] = useState<T[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);

  const fetchPage = useCallback(
    async (after: string | null) => {
      if (url === null) return;
      const ticket = generation.current;
      setBusy(true);
      try {
        const sep = url.includes("?") ? "&" : "?";
        const page = await api<Record<string, unknown>>("GET", after ? `${url}${sep}cursor=${encodeURIComponent(after)}` : url);
        if (ticket !== generation.current) return;
        const items = page[key] as T[];
        setRows((prev) => (after && prev ? [...prev, ...items] : items));
        setCursor(page.nextCursor as string | null);
        if (!after) setTotal(typeof page.total === "number" ? page.total : null);
        setError("");
      } catch (e) {
        if (ticket === generation.current) setError(errorMessage(e));
      } finally {
        if (ticket === generation.current) setBusy(false);
      }
    },
    [url, key],
  );

  const reload = useCallback(() => {
    generation.current += 1;
    return fetchPage(null);
  }, [fetchPage]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return {
    rows,
    total,
    error,
    reload,
    more: cursor ? { onMore: () => void fetchPage(cursor), busy } : null,
    replace: (row: T) => setRows((prev) => prev?.map((r) => (r.id === row.id ? { ...r, ...row } : r)) ?? prev),
  };
}

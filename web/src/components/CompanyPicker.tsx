import { useEffect, useId, useState } from "react";
import { api } from "../lib/api";

interface Pick {
  id: string;
  name: string;
}

/**
 * Finds a company by typing (uses /api/search, so it works with any number of companies).
 * Shows the chosen company as a chip-like line with "Change".
 */
export function CompanyPicker({ value, onChange }: { value: Pick | null; onChange: (next: Pick | null) => void }) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Pick[]>([]);
  const listId = useId();

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setHits([]);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      void api<{ companies: Pick[] }>("GET", `/api/search?q=${encodeURIComponent(q)}`)
        .then((r) => live && setHits(r.companies))
        .catch(() => undefined);
    }, 150);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query]);

  if (value) {
    return (
      <div style={{ display: "flex", alignItems: "center", gap: 8, height: 34 }}>
        <b style={{ fontWeight: 550 }}>{value.name}</b>
        <button className="btn quiet" type="button" onClick={() => onChange(null)}>
          Change
        </button>
      </div>
    );
  }
  return (
    <div>
      <input
        placeholder="Type to find a company"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        aria-controls={listId}
        style={{ width: "100%" }}
      />
      {hits.length > 0 && (
        <ul id={listId} className="related" style={{ marginTop: 6, marginBottom: 0 }}>
          {hits.map((h) => (
            <li key={h.id}>
              <a
                href="#"
                onClick={(e) => {
                  e.preventDefault();
                  onChange({ id: h.id, name: h.name });
                  setQuery("");
                }}
              >
                {h.name}
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

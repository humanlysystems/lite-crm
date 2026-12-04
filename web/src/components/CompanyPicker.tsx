import { useEffect, useId, useState } from "react";
import { api } from "../lib/api";

interface Pick {
  id: string;
  name: string;
}

interface PickerProps {
  value: Pick | null;
  onChange: (next: Pick | null) => void;
  /** Which search group to pick from. */
  kind?: "companies" | "contacts";
  label?: string;
}

/**
 * Finds a company (or a contact) by typing (uses /api/search, so it works with any number of records).
 * Shows the chosen one as a chip-like line with "Change".
 */
export function CompanyPicker({ value, onChange, kind = "companies", label }: PickerProps) {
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
      void api<Record<"companies" | "contacts", Pick[]>>("GET", `/api/search?q=${encodeURIComponent(q)}`)
        .then((r) => live && setHits(r[kind]))
        .catch(() => undefined);
    }, 150);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query, kind]);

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
        placeholder={kind === "companies" ? "Type to find a company" : "Type to find a contact"}
        aria-label={label}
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

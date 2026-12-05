import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { Icon } from "../components/Icon";
import { api } from "../lib/api";
import { navigate } from "../lib/router";

interface Hit {
  id: string;
  name: string;
  detail: string;
}
interface Results {
  leads: Hit[];
  contacts: Hit[];
  companies: Hit[];
}

const GROUPS: { key: keyof Results; label: string; path: string }[] = [
  { key: "leads", label: "Leads", path: "/leads" },
  { key: "contacts", label: "Contacts", path: "/contacts" },
  { key: "companies", label: "Companies", path: "/companies" },
];

/** ⌘K search. Arrow keys move, Enter opens, Escape closes (the native dialog handles Escape). */
export function SearchDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const pressStartedOnBackdrop = useRef(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Results | null>(null);
  const [active, setActive] = useState(0);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setQuery("");
      setResults(null);
      dialog.showModal();
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setResults(null);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      void api<Results>("GET", `/api/search?q=${encodeURIComponent(q)}`)
        .then((r) => {
          if (!live) return;
          setResults(r);
          setActive(0);
        })
        .catch(() => undefined);
    }, 120);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query]);

  const flat = results ? GROUPS.flatMap((g) => results[g.key].map((hit) => ({ ...hit, path: `${g.path}/${hit.id}` }))) : [];

  function go(path: string) {
    onClose();
    navigate(path);
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.min(i + 1, flat.length - 1));
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    }
    if (e.key === "Enter" && flat[active]) go(flat[active].path);
  }

  let index = -1;
  return (
    <dialog
      ref={ref}
      className="sheet search-dlg"
      aria-label="Search"
      onClose={onClose}
      // A native dialog ignores backdrop clicks; the dialog element itself is the target only on the backdrop.
      onPointerDown={(e) => (pressStartedOnBackdrop.current = e.target === e.currentTarget)}
      onClick={(e) => {
        if (e.target === e.currentTarget && pressStartedOnBackdrop.current) ref.current?.close();
        pressStartedOnBackdrop.current = false;
      }}
    >
      {open && (
        <div className="sheet-body">
          {/* Not in the mock: the field reads like the sidebar's Search, with its icon. */}
          <div className="search-field">
            <Icon name="search" />
            <input
              autoFocus
              type="search"
              placeholder="Search leads, contacts and companies"
              aria-label="Search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onKeyDown}
            />
          </div>
          {results && (
            <div className="results" role="listbox" aria-label="Results">
              {flat.length === 0 && <div className="none">Nothing matches "{query.trim()}".</div>}
              {GROUPS.map((g) =>
                results[g.key].length === 0 ? null : (
                  <div key={g.key}>
                    <div className="group">{g.label}</div>
                    {results[g.key].map((hit) => {
                      index += 1;
                      const mine = index;
                      return (
                        <a
                          key={hit.id}
                          role="option"
                          aria-selected={mine === active}
                          href={`${g.path}/${hit.id}`}
                          onMouseEnter={() => setActive(mine)}
                          onClick={(e) => {
                            e.preventDefault();
                            go(`${g.path}/${hit.id}`);
                          }}
                        >
                          {hit.name}
                          {hit.detail && <span>{hit.detail}</span>}
                        </a>
                      );
                    })}
                  </div>
                ),
              )}
            </div>
          )}
        </div>
      )}
    </dialog>
  );
}

import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { type CloseReason, forgetDealSettings } from "../../lib/deals";
import { errorMessage } from "../../lib/errors";

type Kind = "won" | "lost";
interface Row {
  /** Absent for a reason added here and not saved yet. */
  id?: string;
  key: string;
  label: string;
}
type Lists = Record<Kind, Row[]>;

let tempKey = 0;
const toLists = (r: { won: CloseReason[]; lost: CloseReason[] }): Lists => ({
  won: r.won.map((x) => ({ id: x.id, key: x.id, label: x.label })),
  lost: r.lost.map((x) => ({ id: x.id, key: x.id, label: x.label })),
});

const HEADING: Record<Kind, string> = { won: "Won reasons", lost: "Lost reasons" };

/**
 * Admin: the reasons offered when a deal is marked won or lost. Removing one keeps it on deals already closed
 * with it. Both lists save together, like stages.
 */
export function CloseReasonsPane() {
  const [lists, setLists] = useState<Lists | null>(null);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    api<{ won: CloseReason[]; lost: CloseReason[] }>("GET", "/api/close-reasons").then((r) => setLists(toLists(r)), (e) => setError(errorMessage(e)));
  }, []);

  if (!lists) return <div className="pane">{error && <p className="err">{error}</p>}</div>;

  const update = (kind: Kind, rows: Row[]) => {
    setLists({ ...lists, [kind]: rows });
    setDirty(true);
    setSaved(false);
  };
  const move = (kind: Kind, i: number, by: -1 | 1) => {
    const next = [...lists[kind]];
    [next[i], next[i + by]] = [next[i + by]!, next[i]!];
    update(kind, next);
  };

  async function save() {
    const body = {
      won: lists!.won.map((r) => ({ ...(r.id ? { id: r.id } : {}), label: r.label.trim() })),
      lost: lists!.lost.map((r) => ({ ...(r.id ? { id: r.id } : {}), label: r.label.trim() })),
    };
    if ([...body.won, ...body.lost].some((r) => !r.label)) return setError("Every reason needs a name.");
    setError("");
    try {
      setLists(toLists(await api<{ won: CloseReason[]; lost: CloseReason[] }>("PUT", "/api/close-reasons", body)));
      setDirty(false);
      setSaved(true);
      forgetDealSettings();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <div className="pane">
      <div className="pane-head">
        <h3>Close reasons</h3>
        <button className="btn primary" type="button" disabled={!dirty} onClick={() => void save()}>
          Save reasons
        </button>
      </div>
      <p>What people choose when they mark a deal won or lost. A reason you remove stays on the deals already closed with it.</p>
      {(["won", "lost"] as const).map((kind) => (
        <section key={kind} aria-label={HEADING[kind]}>
          <p className="section-title">{HEADING[kind]}</p>
          <div className="list">
            {lists[kind].map((r, i) => (
              <div className="item" key={r.key}>
                <span className="grow">
                  <input
                    aria-label={`${HEADING[kind]} ${i + 1}`}
                    value={r.label}
                    maxLength={60}
                    onChange={(e) => update(kind, lists[kind].map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))}
                    style={{ width: "100%", height: 30, border: "1px solid var(--line-strong)", borderRadius: 6, padding: "0 8px" }}
                  />
                </span>
                <button className="btn quiet" type="button" aria-label={`Move ${r.label} up`} disabled={i === 0} onClick={() => move(kind, i, -1)}>
                  Up
                </button>
                <button className="btn quiet" type="button" aria-label={`Move ${r.label} down`} disabled={i === lists[kind].length - 1} onClick={() => move(kind, i, 1)}>
                  Down
                </button>
                <button
                  className="btn quiet"
                  type="button"
                  aria-label={`Remove ${r.label}`}
                  disabled={kind === "lost" && lists.lost.length === 1}
                  title={kind === "lost" && lists.lost.length === 1 ? "Mark lost needs at least one reason" : undefined}
                  onClick={() => update(kind, lists[kind].filter((_, j) => j !== i))}
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
          <button
            className="btn"
            type="button"
            style={{ margin: "12px 0 18px" }}
            disabled={lists[kind].length >= 30}
            onClick={() => update(kind, [...lists[kind], { key: `new-${++tempKey}`, label: "" }])}
          >
            Add {kind} reason
          </button>
        </section>
      ))}
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
      {saved && (
        <p className="muted" role="status" style={{ fontSize: ".8125rem" }}>
          Reasons saved.
        </p>
      )}
    </div>
  );
}

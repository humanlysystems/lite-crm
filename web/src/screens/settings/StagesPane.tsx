import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { type Stage, forgetDealSettings } from "../../lib/deals";
import { errorMessage } from "../../lib/errors";

interface Row {
  /** Absent for a stage added here and not saved yet. */
  id?: string;
  key: string;
  name: string;
  probability: string;
  openDeals: number;
}

const toRows = (stages: Stage[]): Row[] =>
  stages.map((s) => ({ id: s.id, key: s.id, name: s.name, probability: String(s.probability), openDeals: s.openDeals ?? 0 }));

let tempKey = 0;

/**
 * Admin: the ordered list of open stages. Won and lost aren't stages; they're how a deal closes. Edits are
 * made here and saved together, so a reorder and a rename land as one change.
 */
export function StagesPane() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    api<{ stages: Stage[] }>("GET", "/api/stages").then((r) => setRows(toRows(r.stages)), (e) => setError(errorMessage(e)));
  }, []);

  if (!rows) return <div className="pane">{error && <p className="err">{error}</p>}</div>;

  const update = (next: Row[]) => {
    setRows(next);
    setDirty(true);
    setSaved(false);
  };
  const edit = (i: number, patch: Partial<Row>) => update(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const move = (i: number, by: -1 | 1) => {
    const next = [...rows];
    [next[i], next[i + by]] = [next[i + by]!, next[i]!];
    update(next);
  };

  async function save() {
    const stages = rows!.map((r) => ({ ...(r.id ? { id: r.id } : {}), name: r.name.trim(), probability: Number(r.probability) }));
    if (stages.some((s) => !s.name)) return setError("Every stage needs a name.");
    if (stages.some((s) => !Number.isInteger(s.probability) || s.probability < 0 || s.probability > 100)) {
      return setError("Probability is a whole number from 0 to 100.");
    }
    setError("");
    try {
      const result = await api<{ stages: Stage[] }>("PUT", "/api/stages", { stages });
      setRows(toRows(result.stages));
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
        <h3>Pipeline stages</h3>
        <button className="btn primary" type="button" disabled={!dirty} onClick={() => void save()}>
          Save stages
        </button>
      </div>
      <p>The columns of the pipeline, in order. Won and lost aren't stages: a deal is marked won or lost from any stage.</p>
      <div className="list">
        {rows.map((r, i) => (
          <div className="item" key={r.key}>
            <span className="grow" style={{ display: "flex", gap: 10, alignItems: "center" }}>
              <input
                aria-label={`Stage ${i + 1} name`}
                value={r.name}
                maxLength={60}
                onChange={(e) => edit(i, { name: e.target.value })}
                style={{ flex: 1, height: 30, border: "1px solid var(--line-strong)", borderRadius: 6, padding: "0 8px" }}
              />
              <label className="muted" style={{ display: "flex", gap: 6, alignItems: "center", fontSize: ".8125rem" }}>
                <input
                  aria-label={`Stage ${i + 1} probability`}
                  className="num"
                  inputMode="numeric"
                  value={r.probability}
                  onChange={(e) => edit(i, { probability: e.target.value })}
                  style={{ width: 52, height: 30, border: "1px solid var(--line-strong)", borderRadius: 6, padding: "0 8px", textAlign: "right" }}
                />
                %
              </label>
            </span>
            <span className="faint hide-m" style={{ fontSize: ".75rem", width: 92 }}>
              {r.openDeals ? `${r.openDeals} open ${r.openDeals === 1 ? "deal" : "deals"}` : ""}
            </span>
            <button className="btn quiet" type="button" aria-label={`Move ${r.name} up`} disabled={i === 0} onClick={() => move(i, -1)}>
              Up
            </button>
            <button className="btn quiet" type="button" aria-label={`Move ${r.name} down`} disabled={i === rows.length - 1} onClick={() => move(i, 1)}>
              Down
            </button>
            <button
              className="btn quiet"
              type="button"
              aria-label={`Remove ${r.name}`}
              disabled={rows.length === 1}
              title={r.openDeals ? "Move its open deals to another stage first" : undefined}
              onClick={() => update(rows.filter((_, j) => j !== i))}
            >
              Remove
            </button>
          </div>
        ))}
      </div>
      <button
        className="btn"
        type="button"
        style={{ marginTop: 12 }}
        disabled={rows.length >= 20}
        onClick={() => update([...rows, { key: `new-${++tempKey}`, name: "", probability: "50", openDeals: 0 }])}
      >
        Add stage
      </button>
      {error && (
        <p className="err" role="alert" style={{ marginTop: 14 }}>
          {error}
        </p>
      )}
      {saved && (
        <p className="muted" role="status" style={{ marginTop: 14, fontSize: ".8125rem" }}>
          Stages saved.
        </p>
      )}
    </div>
  );
}

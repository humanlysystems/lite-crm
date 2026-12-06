import { type FormEvent, useCallback, useEffect, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { type CloseReason, type Stage, forgetDealSettings } from "../../lib/deals";
import { EmptyRow, PaneHead, PrimaryAdd, SectionTitle, SheetActions, useLoadOnOpen, usePaneActions } from "./pane-bits";

type ReasonKind = "won" | "lost";
type Reasons = Record<ReasonKind, CloseReason[]>;

const REASON_HEADING: Record<ReasonKind, string> = { won: "Won reasons", lost: "Lost reasons" };
const MAX_STAGES = 20;
const MAX_REASONS = 30;

/** What the stage sheet edits. `index` null: a new stage at the end. */
interface StageDraft {
  index: number | null;
  name: string;
  probability: string;
}

/** What the reason sheet edits. `index` null: a new reason. */
interface ReasonDraft {
  kind: ReasonKind;
  index: number | null;
  label: string;
}

const openDealsText = (n: number | undefined) => (n ? `${n} open ${n === 1 ? "deal" : "deals"}` : "No open deals");

function swapped<T>(list: T[], i: number, by: -1 | 1): T[] {
  const next = [...list];
  [next[i], next[i + by]] = [next[i + by]!, next[i]!];
  return next;
}

const stageBody = (stages: { id?: string; name: string; probability: number }[]) => ({
  stages: stages.map((s) => ({ ...(s.id ? { id: s.id } : {}), name: s.name, probability: s.probability })),
});
const reasonsBody = (reasons: Reasons) => ({
  won: reasons.won.map((r) => ({ id: r.id, label: r.label })),
  lost: reasons.lost.map((r) => ({ id: r.id, label: r.label })),
});

export type StagesTab = "stages" | "close-reasons";

/**
 * Settings › CRM (Admin). Pipeline stages: the pipeline's open stages, in order, as read-only rows with Edit
 * (M: stages). Close reasons: what a deal is marked won or lost with. Every change saves at once: the API
 * takes the whole list, so each edit sends the list as it should now be.
 */
export function StagesPane({ tab }: { tab: StagesTab }) {
  const [stages, setStages] = useState<Stage[] | null>(null);
  const [reasons, setReasons] = useState<Reasons | null>(null);
  const [stageDraft, setStageDraft] = useState<StageDraft | null>(null);
  const [reasonDraft, setReasonDraft] = useState<ReasonDraft | null>(null);

  const load = useCallback(async () => {
    const [s, r] = await Promise.all([api<{ stages: Stage[] }>("GET", "/api/stages"), api<Reasons>("GET", "/api/close-reasons")]);
    setStages(s.stages);
    setReasons({ won: r.won, lost: r.lost });
  }, []);
  const { run, errorNote, setError } = usePaneActions(load);
  useLoadOnOpen(run);

  const saveStages = (next: { id?: string; name: string; probability: number }[]) =>
    run(async () => {
      await api("PUT", "/api/stages", stageBody(next));
      forgetDealSettings();
    });
  const saveReasons = (next: { won: { id?: string; label: string }[]; lost: { id?: string; label: string }[] }) =>
    run(async () => {
      await api("PUT", "/api/close-reasons", next);
      forgetDealSettings();
    });

  if (!stages || !reasons) {
    return (
      <div className="pane">
        <PaneHead />
        {errorNote}
      </div>
    );
  }

  function submitStage(draft: StageDraft) {
    const name = draft.name.trim();
    const probability = Number(draft.probability);
    if (!name) return setError("Every stage needs a name.");
    if (!Number.isInteger(probability) || probability < 0 || probability > 100) return setError("Probability is a whole number from 0 to 100.");
    const next = draft.index === null ? [...stages!, { name, probability }] : stages!.map((s, i) => (i === draft.index ? { ...s, name, probability } : s));
    setStageDraft(null);
    void saveStages(next);
  }

  function removeStage(index: number) {
    setStageDraft(null);
    void saveStages(stages!.filter((_, i) => i !== index));
  }

  function submitReason(draft: ReasonDraft) {
    const label = draft.label.trim();
    if (!label) return setError("Every reason needs a name.");
    const list: { id?: string; label: string }[] = reasons![draft.kind];
    const nextList = draft.index === null ? [...list, { label }] : list.map((r, i) => (i === draft.index ? { ...r, label } : r));
    setReasonDraft(null);
    void saveReasons({ ...reasonsBody(reasons!), [draft.kind]: nextList });
  }

  function removeReason(kind: ReasonKind, index: number) {
    setReasonDraft(null);
    void saveReasons({ ...reasonsBody(reasons!), [kind]: reasons![kind].filter((_, i) => i !== index) });
  }

  return (
    <div className="pane">
      <PaneHead>
        {tab === "stages" && (
          <PrimaryAdd label="Add stage" disabled={stages.length >= MAX_STAGES} onClick={() => setStageDraft({ index: null, name: "", probability: "50" })} />
        )}
      </PaneHead>
      {tab === "stages" ? (
        <p>The columns of the pipeline, in order. Won and lost aren't stages: a deal is marked won or lost from any stage.</p>
      ) : (
        <p>What people choose from when they mark a deal won or lost.</p>
      )}
      {errorNote}
      {tab === "stages" && (
        <div className="list">
          {stages.map((s, i) => (
            <div className="item" key={s.id}>
              <span className="grow">
                <b>{s.name}</b>
                <span>
                  {s.probability}% · {openDealsText(s.openDeals)}
                </span>
              </span>
              {/* App-only: the mock has no reordering, but the pipeline's order is set here. */}
              <button
                className="btn quiet"
                type="button"
                aria-label={`Move ${s.name} up`}
                disabled={i === 0}
                onClick={() => void saveStages(swapped(stages, i, -1))}
              >
                Up
              </button>
              <button
                className="btn quiet"
                type="button"
                aria-label={`Move ${s.name} down`}
                disabled={i === stages.length - 1}
                onClick={() => void saveStages(swapped(stages, i, 1))}
              >
                Down
              </button>
              <button
                className="btn quiet"
                type="button"
                aria-label={`Edit ${s.name}`}
                onClick={() => setStageDraft({ index: i, name: s.name, probability: String(s.probability) })}
              >
                Edit
              </button>
            </div>
          ))}
        </div>
      )}

      {tab === "close-reasons" && (
        <>
          {(["won", "lost"] as const).map((kind) => (
            <section key={kind} aria-label={REASON_HEADING[kind]}>
              <SectionTitle
                addLabel={`Add ${kind} reason`}
                onAdd={reasons[kind].length >= MAX_REASONS ? undefined : () => setReasonDraft({ kind, index: null, label: "" })}
              >
                {REASON_HEADING[kind]}
              </SectionTitle>
              <div className="list gap">
                {reasons[kind].length === 0 && <EmptyRow>No {kind} reasons yet</EmptyRow>}
                {reasons[kind].map((r, i) => (
                  <div className="item" key={r.id}>
                    <span className="grow">
                      <b>{r.label}</b>
                    </span>
                    <button
                      className="btn quiet"
                      type="button"
                      aria-label={`Move ${r.label} up`}
                      disabled={i === 0}
                      onClick={() => void saveReasons({ ...reasonsBody(reasons), [kind]: swapped(reasons[kind], i, -1) })}
                    >
                      Up
                    </button>
                    <button
                      className="btn quiet"
                      type="button"
                      aria-label={`Move ${r.label} down`}
                      disabled={i === reasons[kind].length - 1}
                      onClick={() => void saveReasons({ ...reasonsBody(reasons), [kind]: swapped(reasons[kind], i, 1) })}
                    >
                      Down
                    </button>
                    <button
                      className="btn quiet"
                      type="button"
                      aria-label={`Edit ${r.label}`}
                      onClick={() => setReasonDraft({ kind, index: i, label: r.label })}
                    >
                      Edit
                    </button>
                  </div>
                ))}
              </div>
            </section>
          ))}
          <p className="note">A reason you remove stays on the deals already closed with it.</p>
        </>
      )}

      <StageSheet
        draft={stageDraft}
        canRemove={stages.length > 1}
        openDeals={stageDraft?.index != null ? (stages[stageDraft.index]?.openDeals ?? 0) : 0}
        onClose={() => setStageDraft(null)}
        onSubmit={submitStage}
        onRemove={removeStage}
      />
      <ReasonSheet
        draft={reasonDraft}
        // Mark lost needs at least one reason to choose from.
        canRemove={reasonDraft ? reasonDraft.kind === "won" || reasons.lost.length > 1 : false}
        onClose={() => setReasonDraft(null)}
        onSubmit={submitReason}
        onRemove={removeReason}
      />
    </div>
  );
}

function StageSheet({
  draft,
  canRemove,
  openDeals,
  onClose,
  onSubmit,
  onRemove,
}: {
  draft: StageDraft | null;
  canRemove: boolean;
  openDeals: number;
  onClose: () => void;
  onSubmit: (draft: StageDraft) => void;
  onRemove: (index: number) => void;
}) {
  const [form, setForm] = useState<StageDraft | null>(draft);
  useEffect(() => setForm(draft), [draft]);
  const adding = draft?.index === null;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (form) onSubmit(form);
  }

  return (
    <Sheet
      open={draft !== null}
      title={adding ? "Add stage" : "Edit stage"}
      sub="Probability weighs open deals in this stage in the forecast."
      onClose={onClose}
    >
      {form && (
        <form onSubmit={submit}>
          <label className="dlg-field">
            Name
            <input value={form.name} maxLength={60} required autoFocus onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </label>
          <label className="dlg-field">
            Probability (%)
            <input className="num" inputMode="numeric" value={form.probability} onChange={(e) => setForm({ ...form, probability: e.target.value })} />
          </label>
          {!adding && form.index !== null && (
            <p className="sub" style={{ margin: "0 0 14px" }}>
              <button className="btn quiet" type="button" disabled={!canRemove || openDeals > 0} onClick={() => onRemove(form.index!)}>
                Remove stage
              </button>{" "}
              {openDeals > 0 && <span className="faint">Move its open deals to another stage first.</span>}
            </p>
          )}
          <SheetActions submitLabel={adding ? "Add stage" : "Save stage"} onCancel={onClose} />
        </form>
      )}
    </Sheet>
  );
}

function ReasonSheet({
  draft,
  canRemove,
  onClose,
  onSubmit,
  onRemove,
}: {
  draft: ReasonDraft | null;
  canRemove: boolean;
  onClose: () => void;
  onSubmit: (draft: ReasonDraft) => void;
  onRemove: (kind: ReasonKind, index: number) => void;
}) {
  const [form, setForm] = useState<ReasonDraft | null>(draft);
  useEffect(() => setForm(draft), [draft]);
  const adding = draft?.index === null;
  const noun = draft?.kind === "won" ? "won reason" : "lost reason";

  function submit(event: FormEvent) {
    event.preventDefault();
    if (form) onSubmit(form);
  }

  return (
    <Sheet open={draft !== null} title={adding ? `Add ${noun}` : `Edit ${noun}`} sub="Offered when someone marks a deal won or lost." onClose={onClose}>
      {form && (
        <form onSubmit={submit}>
          <label className="dlg-field">
            Reason
            <input value={form.label} maxLength={60} required autoFocus onChange={(e) => setForm({ ...form, label: e.target.value })} />
          </label>
          {!adding && form.index !== null && (
            <p className="sub" style={{ margin: "0 0 14px" }}>
              <button className="btn quiet" type="button" disabled={!canRemove} onClick={() => onRemove(form.kind, form.index!)}>
                Remove reason
              </button>
            </p>
          )}
          <SheetActions submitLabel={adding ? "Add reason" : "Save reason"} onCancel={onClose} />
        </form>
      )}
    </Sheet>
  );
}

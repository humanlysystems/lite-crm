import { useState } from "react";
import { Icon } from "../../components/Icon";
import { Sheet } from "../../components/Sheet";
import type { Owner } from "../../lib/crm";
import { personLabel } from "../../lib/directory";
import { type OrderMode, ROUTE_ROLE_WORD, type RouteDraftRow, type RouteRole, arrangeSteps, copiesAtLastStep, routeRowName } from "../../lib/documents";

// "Who gets it, in what order" on a draft (mock renderDocSide ~1593-1598): the order switch, one card per
// person with a role picker, one "+ Add person", and the line explaining the chosen order. Choosing who a
// card is (one of us, any approver, or someone outside with name and email) happens in a sheet, opened from
// "+ Add person" or by clicking the person: the mock's cards have no room for those fields.

const ORDER_EXPLAINER: Record<OrderMode, string> = {
  in_order: "Each step starts when the one before is done. Copy recipients get the signed PDF at the end.",
  all_at_once: "Everyone gets it at the same time. Copy recipients get the signed PDF at the end.",
  custom: "Same number = at the same time. The next number starts when everyone before has finished.",
};

/** Puts the steps in the order the switch says; Custom keeps the typed numbers and only moves the copies. */
export function arrangeForMode(rows: RouteDraftRow[], mode: OrderMode): RouteDraftRow[] {
  return mode === "custom" ? copiesAtLastStep(rows) : arrangeSteps(rows, mode);
}

interface RouteEditorProps {
  route: RouteDraftRow[];
  orderMode: OrderMode;
  meId: string;
  people: Owner[];
  /** Says "applies company seal" under our first countersigner when the seal box is ticked. */
  sealSignerIndex: number | null;
  /** The workspace's name, for a named approver's "Manager, Acme" (mock route sub, M:1536). */
  workspaceName: string | null;
  onChange: (route: RouteDraftRow[], orderMode: OrderMode) => void;
}

interface RowSubContext {
  meId: string;
  appliesSeal: boolean;
  people: Owner[];
  workspaceName: string | null;
}

/** The line under a card's name. A named approver is one of us, so the mock gives their role and workspace (M:1536). */
function rowSub(r: RouteDraftRow, { meId, appliesSeal, people, workspaceName }: RowSubContext): string {
  if (r.userId === meId) return appliesSeal ? "You, applies company seal" : "You";
  if (r.role === "approve" && !r.userId) return "Anyone who can approve documents";
  // Anyone else of ours reads as on the sent page's cards (SentDocument rowAbout): "Manager, Acme".
  if (r.userId) {
    const role = people.find((p) => p.id === r.userId)?.role;
    const roleAndWorkspace = [role, workspaceName].filter(Boolean).join(", ");
    if (roleAndWorkspace) return roleAndWorkspace;
  }
  return r.email || "Add an email";
}

function StepCell({ row, orderMode, onStep }: { row: RouteDraftRow; orderMode: OrderMode; onStep: (step: number) => void }) {
  if (row.role === "copy") {
    return (
      <span className="step" title="Gets the signed copy at the end">
        –
      </span>
    );
  }
  if (orderMode === "custom") {
    return (
      <input
        className="stepin"
        inputMode="numeric"
        value={row.step}
        aria-label={`Step for ${routeRowName(row)}`}
        onChange={(e) => onStep(Math.max(1, Math.min(20, Number(e.target.value.replace(/\D/g, "")) || 1)))}
      />
    );
  }
  return <span className="step">{row.step}</span>;
}

export function RouteEditor({ route, orderMode, meId, people, sealSignerIndex, workspaceName, onChange }: RouteEditorProps) {
  // null: closed; -1: adding; otherwise the index of the card being edited.
  const [editing, setEditing] = useState<number | null>(null);
  const update = (rows: RouteDraftRow[], mode = orderMode) => onChange(arrangeForMode(rows, mode), mode);
  const approverIds = new Set(people.filter((p) => p.canApproveDocuments).map((p) => p.id));

  function changeRole(index: number, role: RouteRole) {
    const before = route[index]!;
    let row: RouteDraftRow = { ...before, role };
    // An approver must be one of us who may approve; anyone else becomes "Any approver".
    if (role === "approve" && (!row.userId || !approverIds.has(row.userId))) row = { ...row, userId: null, email: "", name: "" };
    // Out of Copy, the card joins the end of the route as its own step (mock: max + 1).
    if (before.role === "copy" && role !== "copy") row.step = Math.max(0, ...route.filter((r) => r.role !== "copy").map((r) => r.step)) + 1;
    update(route.map((r, i) => (i === index ? row : r)));
    // "Any approver" turned into a signer has nobody to email yet: ask who.
    if (role !== "approve" && !row.userId && !row.email) setEditing(index);
  }

  function setOrder(mode: OrderMode) {
    update(route, mode);
  }

  return (
    <>
      <div className="seg" role="group" aria-label="Order" style={{ marginBottom: 10 }}>
        <button type="button" aria-pressed={orderMode === "in_order"} onClick={() => setOrder("in_order")}>
          One after another
        </button>
        <button type="button" aria-pressed={orderMode === "all_at_once"} onClick={() => setOrder("all_at_once")}>
          All at once
        </button>
        <button type="button" aria-pressed={orderMode === "custom"} onClick={() => setOrder("custom")}>
          Custom
        </button>
      </div>
      <ol className="route" aria-label="Route">
        {route.map((r, i) => (
          // Cards have no id of their own; position is their identity until the draft is sent.
          // biome-ignore lint/suspicious/noArrayIndexKey: the route draft's rows carry no id.
          <li key={i}>
            <StepCell row={r} orderMode={orderMode} onStep={(step) => update(route.map((x, j) => (j === i ? { ...x, step } : x)))} />
            <button type="button" className="who2" onClick={() => setEditing(i)} aria-label={`Change ${routeRowName(r)}`}>
              <b>{routeRowName(r)}</b>
              <span>{rowSub(r, { meId, appliesSeal: sealSignerIndex === i, people, workspaceName })}</span>
            </button>
            <select className="inline" value={r.role} aria-label={`Role for ${routeRowName(r)}`} onChange={(e) => changeRole(i, e.target.value as RouteRole)}>
              {(Object.keys(ROUTE_ROLE_WORD) as RouteRole[]).map((role) => (
                <option key={role} value={role}>
                  {ROUTE_ROLE_WORD[role]}
                </option>
              ))}
            </select>
          </li>
        ))}
      </ol>
      <button className="btn quiet" type="button" style={{ margin: "-4px 0 14px" }} onClick={() => setEditing(-1)}>
        <Icon name="plus" />
        Add person
      </button>
      <p className="faint" style={{ fontSize: ".75rem", margin: "0 0 18px" }}>
        {ORDER_EXPLAINER[orderMode]}
      </p>
      {editing !== null && (
        <PersonSheet
          key={editing}
          initial={editing >= 0 ? route[editing]! : null}
          people={people}
          onClose={() => setEditing(null)}
          onSave={(row) => {
            const next = editing >= 0 ? route.map((r, j) => (j === editing ? { ...row, step: r.step } : r)) : [...route, { ...row, step: route.length + 1 }];
            update(next);
            setEditing(null);
          }}
          onRemove={
            editing >= 0
              ? () => {
                  update(route.filter((_, j) => j !== editing));
                  setEditing(null);
                }
              : undefined
          }
        />
      )}
    </>
  );
}

interface PersonSheetProps {
  initial: RouteDraftRow | null;
  people: Owner[];
  onClose: () => void;
  onSave: (row: RouteDraftRow) => void;
  onRemove?: () => void;
}

/** Who a card is: its role, then one of us (or any approver), or someone outside with a name and email. */
function PersonSheet({ initial, people, onClose, onSave, onRemove }: PersonSheetProps) {
  const [row, setRow] = useState<RouteDraftRow>(initial ?? { role: "sign", step: 1, userId: null, email: "", name: "" });
  const approvers = people.filter((p) => p.canApproveDocuments);
  const choices = row.role === "approve" ? approvers : people;
  const outside = row.role !== "approve" && !row.userId;
  const ready = row.role === "approve" || Boolean(row.userId) || (row.name.trim() !== "" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email.trim()));

  function pick(userId: string) {
    const person = people.find((p) => p.id === userId);
    setRow(person ? { ...row, userId: person.id, email: person.email, name: personLabel(person) } : { ...row, userId: null, email: "", name: "" });
  }

  return (
    <Sheet open title={initial ? "Change person" : "Add person"} onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) onSave({ ...row, email: row.email.trim(), name: row.name.trim() });
        }}
      >
        <div className="field-row sheet-rows">
          <label className="dlg-field">
            Role
            <select value={row.role} onChange={(e) => setRow({ ...row, role: e.target.value as RouteRole, ...(e.target.value === "approve" ? { userId: null, email: "", name: "" } : {}) })}>
              {(Object.keys(ROUTE_ROLE_WORD) as RouteRole[]).map((role) => (
                <option key={role} value={role}>
                  {ROUTE_ROLE_WORD[role]}
                </option>
              ))}
            </select>
          </label>
          <label className="dlg-field">
            Person
            <select value={row.userId ?? ""} onChange={(e) => pick(e.target.value)}>
              <option value="">{row.role === "approve" ? "Any approver" : "Someone outside"}</option>
              {choices.map((p) => (
                <option key={p.id} value={p.id}>
                  {personLabel(p)}
                </option>
              ))}
            </select>
          </label>
          {outside && (
            <>
              <label className="dlg-field">
                Name
                <input value={row.name} maxLength={120} autoComplete="off" onChange={(e) => setRow({ ...row, name: e.target.value })} />
              </label>
              <label className="dlg-field">
                Email
                <input type="email" value={row.email} maxLength={254} autoComplete="off" onChange={(e) => setRow({ ...row, email: e.target.value })} />
              </label>
            </>
          )}
        </div>
        <div className="dlg-actions">
          {onRemove && (
            <button className="btn quiet" type="button" style={{ marginRight: "auto", color: "var(--bad)" }} onClick={onRemove}>
              Remove
            </button>
          )}
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit" disabled={!ready}>
            {initial ? "Save" : "Add"}
          </button>
        </div>
      </form>
    </Sheet>
  );
}

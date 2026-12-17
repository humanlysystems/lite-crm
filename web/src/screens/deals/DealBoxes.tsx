import { type CSSProperties, type FormEvent, useEffect, useState } from "react";
import { CompanyPicker } from "../../components/CompanyPicker";
import { Icon } from "../../components/Icon";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { avatarStyle } from "../../lib/avatar";
import type { ActivityEntry, TimelineEntry } from "../../lib/crm";
import { COST_LABEL, type CostCategory, DEAL_ROLE_LABEL, type DealDetail, type DealRole, calendarDate, todayYmd, useCurrencies } from "../../lib/deals";
import { errorMessage } from "../../lib/errors";
import { dueDay, overdueText } from "../../lib/format";
import { initials } from "../../lib/initials";
import { formatMoney, parseMoney } from "../../lib/money";
import { invoiceMoney } from "../../lib/invoices";
import { type DealProduct, dealLineText } from "../../lib/products";
import { ProductSheet } from "../../components/ProductPicker";
import { Link } from "../../lib/router";

const sectionHead: CSSProperties = { display: "flex", alignItems: "center" };
const smallButton: CSSProperties = { height: 24, padding: "0 8px", fontSize: ".78rem" };

/** Open tasks on the deal, soonest first: the mock's "Next step" box. */
export function NextStepBox({ timeline, nextStep, canWrite, onChanged }: { timeline: TimelineEntry[]; nextStep: string; canWrite: boolean; onChanged: () => void }) {
  const [ticked, setTicked] = useState<Record<string, boolean>>({});
  const tasks = timeline
    .filter((e): e is ActivityEntry => e.kind === "activity" && e.type === "task" && e.doneAt === null)
    .sort((a, b) => (a.dueAt ?? "9999").localeCompare(b.dueAt ?? "9999"));

  async function done(task: ActivityEntry) {
    setTicked((t) => ({ ...t, [task.id]: true }));
    try {
      await api("PATCH", `/api/activities/${task.id}`, { done: true });
    } finally {
      onChanged();
    }
  }

  return (
    <>
      <p className="section-title">Next step</p>
      <div className="box">
        {nextStep && <div className="task">{nextStep}</div>}
        {tasks.map((t) => (
          <div className="task" key={t.id}>
            <input type="checkbox" aria-label={`Done: ${t.subject || t.body}`} checked={ticked[t.id] ?? false} disabled={!canWrite} onChange={() => void done(t)} />
            <div>{t.subject || t.body}</div>
            {t.dueAt && <TaskDueLabel dueAt={t.dueAt} />}
          </div>
        ))}
        {!nextStep && tasks.length === 0 && <div className="task faint">No next step</div>}
      </div>
    </>
  );
}

/** "Fri 4 Dec", or "Overdue 2 days" in red once the day has passed (mock). */
function TaskDueLabel({ dueAt }: { dueAt: string }) {
  const overdue = overdueText(dueAt);
  return <span className={overdue ? "due late" : "due"}>{overdue ?? dueDay(dueAt)}</span>;
}

/**
 * Products on the deal (mock products, frame 3): one line per product with how many at what price and the line's
 * amount, then the total. Add product and a click on a line open the product sheet (frame 4). Only on an open deal.
 */
export function ProductsBox({ dealId, currency, products, canWrite, onChanged }: { dealId: string; currency: string; products: DealProduct[]; canWrite: boolean; onChanged: () => void }) {
  // undefined: no sheet; null: adding; a line: changing it.
  const [line, setLine] = useState<DealProduct | null | undefined>(undefined);
  if (products.length === 0 && !canWrite) return null;
  const total = products.reduce((sum, p) => sum + p.amountMinor, 0);
  const discounts = products.reduce((sum, p) => sum + p.discountOffMinor, 0);
  const done = () => (setLine(undefined), onChanged());

  return (
    <>
      <p className="section-title" style={sectionHead}>
        Products
        <span style={{ flex: 1 }} />
        {canWrite && (
          <button className="btn quiet" type="button" style={smallButton} onClick={() => setLine(null)}>
            Add product
          </button>
        )}
      </p>
      <div className="box costs">
        {products.length === 0 && <div className="cost faint">No products added.</div>}
        {products.map((p) =>
          canWrite ? (
            <button className="cost line-button" type="button" key={p.id} aria-label={`Change ${p.name}`} onClick={() => setLine(p)}>
              <ProductLine product={p} currency={currency} />
            </button>
          ) : (
            <div className="cost" key={p.id}>
              <ProductLine product={p} currency={currency} />
            </div>
          ),
        )}
        {/* With a discount, the list price and the discounts come before the total (mock discounts, frame 2). */}
        {discounts !== 0 && (
          <>
            <div className="cost">
              <div>
                <span>List price</span>
              </div>
              <span className="num">{invoiceMoney(total + discounts, currency)}</span>
            </div>
            <div className="cost">
              <div>
                <span>Discounts</span>
              </div>
              <span className="num">{invoiceMoney(-discounts, currency)}</span>
            </div>
          </>
        )}
        {products.length > 0 && (
          <div className="cost total">
            <div>
              <b>Total</b>
            </div>
            <span className="num" style={{ textAlign: "right" }}>
              {invoiceMoney(total, currency)}
            </span>
          </div>
        )}
      </div>
      <ProductSheet
        open={line !== undefined}
        currency={currency}
        line={line ?? null}
        submitLabel={line ? "Save" : "Add to deal"}
        onClose={() => setLine(undefined)}
        onPick={async ({ product, quantityMilli, unitPriceMinor, discountBp, discountMinor }) => {
          const priced = { quantityMilli, unitPriceMinor, discountBp, discountMinor };
          if (line) await api("PATCH", `/api/deals/${dealId}/products/${line.id}`, priced);
          else await api("POST", `/api/deals/${dealId}/products`, { productId: product!.id, ...priced });
          done();
        }}
        onRemove={
          line
            ? async () => {
                await api("DELETE", `/api/deals/${dealId}/products/${line.id}`);
                done();
              }
            : undefined
        }
      />
    </>
  );
}

function ProductLine({ product, currency }: { product: DealProduct; currency: string }) {
  return (
    <>
      <div>
        <b>{product.name}</b>
        <span>{dealLineText(product, currency)}</span>
      </div>
      <span className="num">{invoiceMoney(product.amountMinor, currency)}</span>
    </>
  );
}

export function CostsBox({ dealId, costs, canWrite, onChanged }: { dealId: string; costs: DealDetail["costs"]; canWrite: boolean; onChanged: () => void }) {
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");

  async function remove(id: string) {
    setError("");
    try {
      await api("DELETE", `/api/deals/${dealId}/costs/${id}`);
      onChanged();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  const totals = Object.entries(costs.totals);
  return (
    <>
      <p className="section-title" style={sectionHead}>
        Costs
        <span style={{ flex: 1 }} />
        {canWrite && (
          <button className="btn quiet" type="button" style={smallButton} onClick={() => setAdding(true)}>
            Add cost
          </button>
        )}
      </p>
      <div className="box costs">
        {costs.items.length === 0 && <div className="cost faint">No costs logged.</div>}
        {costs.items.map((c) => (
          <div className="cost" key={c.id}>
            <div>
              <b>{c.note || COST_LABEL[c.category]}</b>
              <span>
                {COST_LABEL[c.category]}, {calendarDate(c.date, true)}
              </span>
            </div>
            <span className="amount-and-remove">
              {canWrite && (
                <button className="btn quiet remove" type="button" aria-label={`Remove cost ${c.note || COST_LABEL[c.category]}`} onClick={() => void remove(c.id)}>
                  Remove
                </button>
              )}
              <span className="num">{formatMoney(c.amount, c.currency)}</span>
            </span>
          </div>
        ))}
        {totals.length > 0 && (
          <div className="cost total">
            <div>
              <b>Total</b>
            </div>
            <span className="num" style={{ textAlign: "right" }}>
              {totals.map(([code, sum]) => (
                <span key={code} style={{ display: "block" }}>
                  {formatMoney(sum, code)}
                </span>
              ))}
            </span>
          </div>
        )}
      </div>
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
      <CostForm dealId={dealId} open={adding} onClose={() => setAdding(false)} onSaved={() => (setAdding(false), onChanged())} />
    </>
  );
}

function CostForm({ dealId, open, onClose, onSaved }: { dealId: string; open: boolean; onClose: () => void; onSaved: () => void }) {
  const currencies = useCurrencies();
  const [date, setDate] = useState(todayYmd());
  const [category, setCategory] = useState<CostCategory>("travel");
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setDate(todayYmd());
    setAmount("");
    setNote("");
    setError("");
    setCurrency((c) => c || currencies?.default || "USD");
  }, [open, currencies]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const minor = parseMoney(amount, currency);
    if (!minor) return setError(`Enter an amount above zero in ${currency}.`);
    try {
      await api("POST", `/api/deals/${dealId}/costs`, { date, category, amount: minor, currency, note: note.trim() });
      onSaved();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <Sheet open={open} title="Add cost" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="field-row sheet-rows">
          <label className="dlg-field">
            What was it for?
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder="Cloud sandbox for the PoC" autoFocus />
          </label>
          <label className="dlg-field">
            Category
            <select value={category} onChange={(e) => setCategory(e.target.value as CostCategory)}>
              {(Object.keys(COST_LABEL) as CostCategory[]).map((k) => (
                <option key={k} value={k}>
                  {COST_LABEL[k]}
                </option>
              ))}
            </select>
          </label>
          <label className="dlg-field">
            Date
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          <label className="dlg-field">
            Amount
            <input className="num" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          <label className="dlg-field">
            Currency
            <select value={currency} onChange={(e) => setCurrency(e.target.value)}>
              {(currencies?.enabled ?? [currency]).map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
        </div>
        {error && (
          <p className="err" role="alert">
            {error}
          </p>
        )}
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit">
            Add cost
          </button>
        </div>
      </form>
    </Sheet>
  );
}

export function PeopleBox({ dealId, people, canWrite, onChanged }: { dealId: string; people: DealDetail["contacts"]; canWrite: boolean; onChanged: () => void }) {
  const [adding, setAdding] = useState(false);
  const [pick, setPick] = useState<{ id: string; name: string } | null>(null);
  const [role, setRole] = useState<DealRole>("other");
  const [error, setError] = useState("");

  async function write(run: () => Promise<unknown>) {
    setError("");
    try {
      await run();
      onChanged();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function add(event: FormEvent) {
    event.preventDefault();
    if (!pick) return setError("Find a contact first.");
    await write(() => api("PUT", `/api/deals/${dealId}/contacts/${pick.id}`, { role }));
    setAdding(false);
    setPick(null);
    setRole("other");
  }

  return (
    <>
      <p className="section-title">People</p>
      <div className="box">
        {people.length === 0 && <p className="faint" style={{ margin: 0, fontSize: ".8125rem" }}>No one yet.</p>}
        <ul className="people">
          {people.map((p) => (
            <li key={p.id}>
              <span className="avatar" style={avatarStyle(p.id)}>
                {initials(p.name, p.email ?? "")}
              </span>
              <div style={{ minWidth: 0 }}>
                {p.canOpen ? (
                  <Link to={`/contacts/${p.id}`} style={{ color: "inherit", textDecoration: "none" }}>
                    {p.name}
                  </Link>
                ) : (
                  <span>{p.name}</span>
                )}
                {/* The mock's sub-line is the job title; the primary contact without one still says so. */}
                <div className="faint" style={{ fontSize: ".75rem" }}>
                  {p.title || (p.primary ? "Primary contact" : "")}
                </div>
              </div>
              {canWrite ? (
                <select
                  className="inline role"
                  aria-label={`Role of ${p.name}`}
                  value={p.role}
                  onChange={(e) => void write(() => api("PUT", `/api/deals/${dealId}/contacts/${p.id}`, { role: e.target.value }))}
                >
                  {(Object.keys(DEAL_ROLE_LABEL) as DealRole[]).map((r) => (
                    <option key={r} value={r}>
                      {DEAL_ROLE_LABEL[r]}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="role">{DEAL_ROLE_LABEL[p.role]}</span>
              )}
              {canWrite && !p.primary && (
                <button className="btn quiet remove" type="button" aria-label={`Remove ${p.name}`} onClick={() => void write(() => api("DELETE", `/api/deals/${dealId}/contacts/${p.id}`))}>
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
        {/* App-only: the mock's People box has no add control; a quiet one sits under the list. */}
        {canWrite && (
          <button className="btn quiet add-person" type="button" onClick={() => setAdding(true)}>
            <Icon name="plus" />
            Add person
          </button>
        )}
      </div>
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
      <Sheet open={adding} title="Add person" onClose={() => setAdding(false)}>
        <form onSubmit={add}>
          <div className="dlg-field">
            Contact
            <CompanyPicker kind="contacts" value={pick} onChange={setPick} label="Contact" />
          </div>
          <label className="dlg-field">
            Role
            <select value={role} onChange={(e) => setRole(e.target.value as DealRole)}>
              {(Object.keys(DEAL_ROLE_LABEL) as DealRole[]).map((r) => (
                <option key={r} value={r}>
                  {DEAL_ROLE_LABEL[r]}
                </option>
              ))}
            </select>
          </label>
          <div className="dlg-actions">
            <button className="btn" type="button" onClick={() => setAdding(false)}>
              Cancel
            </button>
            <button className="btn primary" type="submit">
              Add
            </button>
          </div>
        </form>
      </Sheet>
    </>
  );
}

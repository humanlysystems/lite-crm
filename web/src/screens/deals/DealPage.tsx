import { type FormEvent, useEffect, useState } from "react";
import { CustomFieldProps } from "../../components/CustomFields";
import { useCustomFields } from "../../lib/custom-fields";
import { Composer } from "../../components/Composer";
import { Icon } from "../../components/Icon";
import { OwnerSelect } from "../../components/OwnerSelect";
import { Sheet } from "../../components/Sheet";
import { TeamBox } from "../../components/TeamBox";
import { Timeline } from "../../components/Timeline";
import { ApiError, api } from "../../lib/api";
import { profileName, useProfiles } from "../../lib/business-profiles";
import { type Deal, type DealDetail, type Stage, calendarDate, days, loadStages, useCurrencies } from "../../lib/deals";
import { personLabel } from "../../lib/directory";
import { errorMessage } from "../../lib/errors";
import { joinNames } from "../../lib/format";
import { formatMoney } from "../../lib/money";
import { Link, navigate } from "../../lib/router";
import { canWriteCrm, canWriteInvoices, type Me } from "../../lib/types";
import { useLoad } from "../../lib/use-load";
import { CloseDialog } from "./CloseDialog";
import { ClosedBanner } from "./ClosedBanner";
import { CostsBox, NextStepBox, PeopleBox, ProductsBox } from "./DealBoxes";
import { DealForm } from "./DealForm";
import { PaperworkBox } from "./PaperworkBox";
import { PocCard } from "./PocCard";

/** "Owned by Sriram, with Jordan Lee and Maya Chen." (mock deal-teams, frame 1). */
function ownershipLine(deal: Deal): string {
  const team = deal.team.map(personLabel);
  if (!deal.owner) return team.length ? `No owner yet. Worked by ${joinNames(team)}.` : "No owner yet.";
  return team.length ? `Owned by ${personLabel(deal.owner)}, with ${joinNames(team)}.` : `Owned by ${personLabel(deal.owner)}.`;
}

export function DealPage({ me, id }: { me: Me; id: string }) {
  const customFields = useCustomFields("deals");
  const detail = useLoad(() => api<DealDetail>("GET", `/api/deals/${id}`), [id]);
  const [stages, setStages] = useState<Stage[]>([]);
  const [closing, setClosing] = useState<"won" | "lost" | null>(null);
  const [reopening, setReopening] = useState(false);
  const [invoiceOffered, setInvoiceOffered] = useState(false);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");
  const canWrite = canWriteCrm(me.user);

  useEffect(() => {
    void loadStages().then(setStages, () => undefined);
  }, []);

  useEffect(() => {
    if (detail.data) document.title = detail.data.deal.name;
  }, [detail.data]);

  if (detail.error && !detail.data) {
    return (
      <>
        <div className="toolbar">
          <Link to="/pipeline" className="btn quiet">
            Pipeline
          </Link>
        </div>
        <div className="content">
          <div className="empty">
            <b>{detail.error}</b>
          </div>
        </div>
      </>
    );
  }
  if (!detail.data) return null;

  const { deal, cycle, costs } = detail.data;
  const open = deal.outcome === "open" && !deal.archivedAt;
  const editable = canWrite && open;
  const reload = () => void detail.reload();

  /** Every versioned write on this page: show the server's message, and reload on 409 so the page is current. */
  async function write(run: () => Promise<unknown>) {
    setError("");
    try {
      await run();
    } catch (e) {
      setError(errorMessage(e));
      if (!(e instanceof ApiError && e.status === 409)) return;
    }
    await detail.reload();
  }

  const moveTo = (stageId: string) => write(() => api("POST", `/api/deals/${deal.id}/stage`, { version: deal.version, stageId }));
  const setOwner = (ownerId: string | null) => write(() => api("PATCH", `/api/deals/${deal.id}`, { version: deal.version, ownerId }));
  const setIssuer = (change: { businessId: string } | { currency: string }) => write(() => api("PATCH", `/api/deals/${deal.id}`, { version: deal.version, ...change }));

  // A stage that's since been removed from the pipeline still shows, so a deal sitting in it reads right.
  const bar = stages.some((s) => s.id === deal.stage.id) ? stages : [...stages, { ...deal.stage }];
  const currentIndex = bar.findIndex((s) => s.id === deal.stage.id);
  const spent = Object.entries(costs.totals);
  const source = [deal.source.site, deal.source.form].filter(Boolean).join(" ");

  return (
    <>
      <div className="toolbar">
        <Link to="/pipeline" className="btn quiet">
          Pipeline
        </Link>
        <div className="spacer" />
        {editable && (
          <>
            <button className="btn quiet hide-m" type="button" onClick={() => setEditing(true)}>
              Edit
            </button>
            <button className="btn" type="button" onClick={() => setClosing("lost")}>
              Mark lost
            </button>
            <button className="btn primary" type="button" onClick={() => setClosing("won")}>
              Mark won
            </button>
          </>
        )}
        {canWrite && deal.archivedAt && (
          <button className="btn" type="button" onClick={() => void write(() => api("POST", `/api/deals/${deal.id}/restore`, { version: deal.version }))}>
            Restore
          </button>
        )}
      </div>
      <div className="content">
        <div className="deal">
          <div>
            {deal.outcome !== "open" && (
              <ClosedBanner
                detail={detail.data}
                canCreateInvoice={canWriteInvoices(me.user) && !deal.archivedAt}
                canReopen={canWrite && !deal.archivedAt}
                onReopen={() => setReopening(true)}
              />
            )}
            {deal.archivedAt && (
              <div className="notice" role="status">
                <Icon name="alert" />
                <div>This deal is archived. Restore it to change it.</div>
              </div>
            )}
            {deal.company && (
              <div className="crumb">
                <Link to={`/companies/${deal.company.id}`}>{deal.company.name}</Link>
              </div>
            )}
            <h1>{deal.name}</h1>
            <div className="amount num">
              <small>{deal.currency}</small>
              {formatMoney(deal.amount, deal.currency).slice(deal.currency.length + 1)}
            </div>
            <div className="muted">
              {deal.expectedClose ? `Expected to close ${calendarDate(deal.expectedClose)}. ` : ""}
              {ownershipLine(deal)}
              {detail.data.products.length > 0 && ` Amount from ${detail.data.products.length} ${detail.data.products.length === 1 ? "product" : "products"}.`}
            </div>
            <dl className="cycle" aria-label="Time so far">
              {cycle.leadToDealDays !== null && (
                <div>
                  <dt>Lead to deal</dt>
                  <dd className="num">{days(cycle.leadToDealDays)}</dd>
                </div>
              )}
              <div>
                <dt>{open ? "Deal open" : "Was open"}</dt>
                <dd className="num">{days(cycle.daysOpen)}</dd>
              </div>
              <div>
                <dt>In {deal.stage.name}</dt>
                <dd className="num">{days(cycle.daysInStage[deal.stage.id] ?? 0)}</dd>
              </div>
              <div>
                <dt>Spent so far</dt>
                <dd className="num">{spent.length ? spent.map(([code, sum]) => formatMoney(sum, code)).join(", ") : "Nothing"}</dd>
              </div>
            </dl>
            <ol className="stages" aria-label="Stage">
              {bar.map((s, i) => (
                <li key={s.id} className={i < currentIndex ? "done" : i === currentIndex ? "now" : undefined}>
                  <button
                    type="button"
                    aria-current={i === currentIndex ? "step" : undefined}
                    disabled={!editable || i === currentIndex}
                    title={editable && i !== currentIndex ? `Move to ${s.name}` : undefined}
                    onClick={() => void moveTo(s.id)}
                  >
                    {s.name}
                  </button>
                </li>
              ))}
            </ol>
            {error && (
              <p className="err" role="alert">
                {error}
              </p>
            )}
            <PocCard dealId={deal.id} currency={deal.currency} poc={detail.data.poc} editable={editable} canInvoice={canWriteInvoices(me.user) && open} onSaved={reload} />
            {canWrite && !deal.archivedAt && <Composer kind="deal" id={deal.id} onSaved={reload} />}
            <p className="section-title">Activity</p>
            <Timeline entries={detail.data.timeline} canWrite={canWrite} onChanged={reload} dealOrigin={{ leadName: detail.data.sourceLead?.name ?? null, source }} />
          </div>

          <div>
            {/* Mock order: Next step, Products (mock products), Costs, Documents and invoices, Team, People, Details; then the app-only sections. */}
            <NextStepBox timeline={detail.data.timeline} nextStep={deal.nextStep} canWrite={canWrite} onChanged={reload} />
            <ProductsBox dealId={deal.id} currency={deal.currency} products={detail.data.products} canWrite={editable} onChanged={reload} />
            <CostsBox dealId={deal.id} costs={costs} canWrite={canWrite && !deal.archivedAt} onChanged={reload} />
            <PaperworkBox
              dealId={deal.id}
              canSendDocuments={canWriteInvoices(me.user) && !deal.archivedAt}
              // A signed document whose template offers it (an SOW, an order form) opens invoicing before the deal is won.
              offerCreateInvoice={invoiceOffered && deal.outcome !== "won" && canWriteInvoices(me.user) && !deal.archivedAt}
              onDocumentsLoaded={(docs) => setInvoiceOffered(docs.some((d) => d.status === "completed" && d.options.onComplete.offerInvoice === true))}
            />
            {/* Our side first, then theirs (mock deal-teams, frame 1). */}
            <TeamBox record={{ kind: "deal", id: deal.id, owner: deal.owner, ownerRole: deal.ownerRole, team: deal.team, label: deal.name }} canWrite={canWrite && !deal.archivedAt} onChanged={reload} onLeft={() => navigate("/pipeline", { replace: true })} />
            <PeopleBox dealId={deal.id} people={detail.data.contacts} canWrite={canWrite && !deal.archivedAt} onChanged={reload} />
            <p className="section-title">Details</p>
            <dl className="props">
              {source && (
                <>
                  <dt>Source</dt>
                  <dd>{source}</dd>
                </>
              )}
              {deal.source.utmCampaign && (
                <>
                  <dt>Campaign</dt>
                  <dd>{deal.source.utmCampaign}</dd>
                </>
              )}
              <dt>Probability</dt>
              <dd className="num">{deal.stage.probability}%</dd>
              <dt>Created</dt>
              <dd>{calendarDate(deal.createdAt.slice(0, 10))}</dd>
              {/* App-only rows, after the mock's four. */}
              <dt>Owner</dt>
              <dd>
                <OwnerSelect me={me.user} owner={deal.owner} disabled={!editable} onChange={(ownerId) => void setOwner(ownerId)} />
              </dd>
              <DealIssuerRows deal={deal} disabled={!editable} onChange={(change) => void setIssuer(change)} />
              {deal.sourceLeadId && (
                <>
                  <dt>From lead</dt>
                  <dd>
                    <Link to={`/leads/${deal.sourceLeadId}`}>Open the lead</Link>
                  </dd>
                </>
              )}
            </dl>
            <CustomFieldProps fields={customFields} values={deal.custom} />
            {detail.data.closures.length > 0 && (
              <>
                <p className="section-title">Close history</p>
                <ul className="closures box">
                  {detail.data.closures.map((c) => (
                    <li key={c.id}>
                      <b>
                        {c.outcome === "won" ? "Won" : "Lost"} {calendarDate(c.closedAt.slice(0, 10))}
                      </b>
                      {c.reason ? `, ${c.reason}` : ""}. {formatMoney(c.amount, c.currency)}
                      {c.closedByName ? `, by ${c.closedByName}` : ""}.
                      {c.reopenedAt && (
                        <div className="muted">
                          Reopened {calendarDate(c.reopenedAt.slice(0, 10))}
                          {c.reopenedByName ? ` by ${c.reopenedByName}` : ""}: {c.reopenNote}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {editable && (
              <button className="btn quiet" type="button" onClick={() => void write(() => api("POST", `/api/deals/${deal.id}/archive`, { version: deal.version }))}>
                Archive deal
              </button>
            )}
          </div>
        </div>
      </div>

      <CloseDialog
        deal={deal}
        outcome={closing}
        pocLive={detail.data.poc?.outcome === "running" || detail.data.poc?.outcome === "extended"}
        onClose={() => setClosing(null)}
        onClosed={() => {
          setClosing(null);
          reload();
        }}
      />
      <ReopenDialog deal={deal} open={reopening} onClose={() => setReopening(false)} onDone={() => (setReopening(false), reload())} />
      <DealForm open={editing} deal={deal} defaultCurrency={deal.currency} onClose={() => setEditing(false)} onSaved={() => (setEditing(false), reload())} />
    </>
  );
}

function ReopenDialog({ deal, open, onClose, onDone }: { deal: Deal; open: boolean; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState("");
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!note.trim()) return setError("Say why it's being reopened.");
    try {
      await api("POST", `/api/deals/${deal.id}/reopen`, { version: deal.version, note: note.trim() });
      setNote("");
      onDone();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    // App-only dialog (the mock reopens at once), built like the mock's close sheets (M:959-981): the deal and
    // its value as the sub, what happens in a warning block, one field, the message line, then Cancel and primary.
    <Sheet open={open} title="Reopen deal" sub={`${deal.name}. ${formatMoney(deal.amount, deal.currency)}.`} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="dlg-warn">
          <Icon name="alert" />
          <div>The deal goes back to the pipeline. Its close stays on record with your note.</div>
        </div>
        <label className="dlg-field">
          <span>Why reopen it?</span>
          <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} placeholder="What changed?" autoFocus />
        </label>
        <p className="err" aria-live="polite">
          {error}
        </p>
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit">
            Reopen
          </button>
        </div>
      </form>
    </Sheet>
  );
}

/**
 * Business and Currency (business-entities mock, frame 3): which entity the deal's invoices and documents come
 * from, and in what currency. Both offer only what's live: profiles not deleted, currencies turned on. A value
 * that is no longer offered (a currency turned off since) still shows as the selected option.
 */
function DealIssuerRows({ deal, disabled, onChange }: { deal: Deal; disabled: boolean; onChange: (change: { businessId: string } | { currency: string }) => void }) {
  const profiles = useProfiles();
  const currencies = useCurrencies();
  const codes = [...new Set([deal.currency, ...(currencies?.enabled ?? [])])].sort();
  return (
    <>
      {profiles && profiles.length > 0 && (
        <>
          <dt>Business</dt>
          <dd>
            <select className="inline" aria-label="Business" value={deal.businessId} disabled={disabled} onChange={(e) => onChange({ businessId: e.target.value })}>
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {profileName(p)}
                </option>
              ))}
            </select>
          </dd>
        </>
      )}
      <dt>Currency</dt>
      <dd>
        <select className="inline" aria-label="Currency" value={deal.currency} disabled={disabled} onChange={(e) => onChange({ currency: e.target.value })}>
          {codes.map((code) => (
            <option key={code} value={code}>
              {code}
            </option>
          ))}
        </select>
      </dd>
    </>
  );
}

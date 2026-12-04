import { type FormEvent, useEffect, useState } from "react";
import { Composer } from "../../components/Composer";
import { OwnerSelect } from "../../components/OwnerSelect";
import { Sheet } from "../../components/Sheet";
import { Timeline } from "../../components/Timeline";
import { ApiError, api } from "../../lib/api";
import { type Deal, type DealDetail, type Stage, calendarDate, days, loadStages } from "../../lib/deals";
import { personLabel } from "../../lib/directory";
import { errorMessage } from "../../lib/errors";
import { formatMoney } from "../../lib/money";
import { Link } from "../../lib/router";
import { canWriteCrm, canWriteInvoices, type Me } from "../../lib/types";
import { useLoad } from "../../lib/use-load";
import { CloseDialog } from "./CloseDialog";
import { CostsBox, NextStepBox, PeopleBox } from "./DealBoxes";
import { DealForm } from "./DealForm";
import { DealInvoicesBox } from "../invoices/DealInvoicesBox";
import { DocumentsBox } from "../documents/DocumentsBox";
import { PocCard } from "./PocCard";

export function DealPage({ me, id }: { me: Me; id: string }) {
  const detail = useLoad(() => api<DealDetail>("GET", `/api/deals/${id}`), [id]);
  const [stages, setStages] = useState<Stage[]>([]);
  const [closing, setClosing] = useState<"won" | "lost" | null>(null);
  const [reopening, setReopening] = useState(false);
  const [invoiceOffered, setInvoiceOffered] = useState(false);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");
  const canWrite = canWriteCrm(me.user.role);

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
              <div className={`closed-banner ${deal.outcome}`} role="status">
                <div>
                  <b>
                    {deal.outcome === "won" ? "Won" : "Lost"}
                    {deal.closedAt ? ` on ${calendarDate(deal.closedAt.slice(0, 10))}` : ""}
                  </b>
                  {[deal.closeReason?.label, deal.lostTo && `Lost to ${deal.lostTo}`, deal.closeNote].filter(Boolean).join(". ")}
                </div>
                {canWrite && !deal.archivedAt && (
                  <button className="btn" type="button" onClick={() => setReopening(true)}>
                    Reopen
                  </button>
                )}
              </div>
            )}
            {deal.archivedAt && (
              <div className="notice" role="status">
                This deal is archived. Restore it to change it.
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
              {deal.owner ? `Owned by ${personLabel(deal.owner)}.` : "No owner yet."}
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
            <PocCard dealId={deal.id} poc={detail.data.poc} editable={editable} onSaved={reload} />
            {canWrite && !deal.archivedAt && <Composer kind="deal" id={deal.id} onSaved={reload} />}
            <p className="section-title">Activity</p>
            <Timeline entries={detail.data.timeline} canWrite={canWrite} onChanged={reload} />
          </div>

          <div>
            <NextStepBox timeline={detail.data.timeline} nextStep={deal.nextStep} canWrite={canWrite} onChanged={reload} />
            <DocumentsBox
              subjectType="deal"
              subjectId={deal.id}
              canSend={canWriteInvoices(me.user.role) && !deal.archivedAt}
              onLoaded={(docs) => setInvoiceOffered(docs.some((d) => d.status === "completed" && d.options.onComplete.offerInvoice === true))}
            />
            {/* Plan 10: a signed document whose template offers it (an SOW, an order form) opens invoicing early. */}
            {(deal.outcome === "won" || invoiceOffered) && <DealInvoicesBox dealId={deal.id} canCreate={canWriteInvoices(me.user.role) && !deal.archivedAt} />}
            <CostsBox dealId={deal.id} costs={costs} canWrite={canWrite && !deal.archivedAt} onChanged={reload} />
            <PeopleBox dealId={deal.id} people={detail.data.contacts} canWrite={canWrite && !deal.archivedAt} onChanged={reload} />
            <p className="section-title">Details</p>
            <dl className="props">
              <dt>Owner</dt>
              <dd>
                <OwnerSelect me={me.user} owner={deal.owner} disabled={!editable} onChange={(ownerId) => void setOwner(ownerId)} />
              </dd>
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
              {deal.sourceLeadId && (
                <>
                  <dt>From lead</dt>
                  <dd>
                    <Link to={`/leads/${deal.sourceLeadId}`}>Open the lead</Link>
                  </dd>
                </>
              )}
              <dt>Probability</dt>
              <dd className="num">{deal.stage.probability}%</dd>
              <dt>Created</dt>
              <dd>{calendarDate(deal.createdAt.slice(0, 10))}</dd>
            </dl>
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
    <Sheet open={open} title="Reopen deal" sub="The close stays on record with your note." onClose={onClose}>
      <form onSubmit={submit}>
        <label className="dlg-field">
          Why reopen it?
          <textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} autoFocus />
        </label>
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
            Reopen
          </button>
        </div>
      </form>
    </Sheet>
  );
}

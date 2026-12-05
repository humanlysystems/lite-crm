import { useState } from "react";
import { type DealDetail, calendarDate, days } from "../../lib/deals";
import { errorMessage } from "../../lib/errors";
import { formatMoney } from "../../lib/money";
import { createInvoiceForDeal } from "./PaperworkBox";

/** "Won on 3 Dec 2026: Product fit." / "Lost on 3 Dec 2026: Price, to Rival Systems." (mock) */
export function closedHeadline(deal: DealDetail["deal"]): string {
  const outcome = deal.outcome === "won" ? "Won" : "Lost";
  const date = deal.closedAt ? ` on ${calendarDate(deal.closedAt.slice(0, 10))}` : "";
  const reason = deal.closeReason ? `: ${deal.closeReason.label}` : "";
  const lostTo = deal.outcome === "lost" && deal.lostTo ? `, to ${deal.lostTo}` : "";
  return `${outcome}${date}${reason}${lostTo}.`;
}

/**
 * The mock's cycle summary: "16 days from lead to close. PoC ran 3 days. Spent AED 18,400 to win AED 780,000."
 * A deal made by hand counts from the deal instead (mock departure: the mock's deal always came from a lead).
 * The PoC and Spent sentences drop out when there was no PoC or no cost.
 */
export function closedSummary({ deal, cycle, poc, costs }: Pick<DealDetail, "deal" | "cycle" | "poc" | "costs">): string {
  const sentences: string[] = [];
  if (cycle.leadToDealDays !== null) sentences.push(`${days(cycle.leadToDealDays + cycle.daysOpen)} from lead to close.`);
  else sentences.push(`${days(cycle.daysOpen)} from deal to close.`);
  if (poc) sentences.push(`PoC ran ${days(poc.day)}.`);
  const spent = Object.entries(costs.totals).map(([code, sum]) => formatMoney(sum, code));
  if (spent.length) {
    const verb = deal.outcome === "won" ? "win" : "lose";
    sentences.push(`Spent ${spent.join(" and ")} to ${verb} ${formatMoney(deal.amount, deal.currency)}.`);
  }
  return sentences.join(" ");
}

interface ClosedBannerProps {
  detail: DealDetail;
  /** Won deals offer Create invoice to people who write invoices (mock: primary button in the banner). */
  canCreateInvoice: boolean;
  canReopen: boolean;
  onReopen: () => void;
}

export function ClosedBanner({ detail, canCreateInvoice, canReopen, onReopen }: ClosedBannerProps) {
  const { deal } = detail;
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const won = deal.outcome === "won";

  async function createInvoice() {
    setCreating(true);
    setError("");
    try {
      await createInvoiceForDeal(deal.id);
    } catch (e) {
      setError(errorMessage(e));
      setCreating(false);
    }
  }

  return (
    <div className={`closed-banner ${deal.outcome}`} role="status">
      <div>
        <b>{closedHeadline(deal)}</b>
        {closedSummary(detail)}
        {/* App-only: the close note, under the mock's two lines. */}
        {deal.closeNote && <div className="muted">{deal.closeNote}</div>}
        {error && (
          <p className="err" role="alert">
            {error}
          </p>
        )}
      </div>
      {won && canCreateInvoice && (
        <button className="btn primary" type="button" disabled={creating} onClick={() => void createInvoice()}>
          Create invoice
        </button>
      )}
      {canReopen && (
        <button className="btn" type="button" onClick={onReopen}>
          Reopen
        </button>
      )}
    </div>
  );
}

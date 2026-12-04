import { api } from "../../lib/api";
import { shortWhen } from "../../lib/format";
import { type Invoice, invoiceTitle } from "../../lib/invoices";
import { formatMoney } from "../../lib/money";
import { Link } from "../../lib/router";
import { useLoad } from "../../lib/use-load";

type Waiting = Invoice & { submittedBy: string | null; waitingSince: string };

/** What waits for my approval, then what waits for other approvers (read-only), oldest first (design §7). */
export function ApprovalsView() {
  const loaded = useLoad(() => api<{ mine: Waiting[]; others: Waiting[] }>("GET", "/api/approvals"), []);
  const data = loaded.data;
  return (
    <>
      <div className="toolbar">
        <h2>Approvals</h2>
      </div>
      <div className="content" style={{ padding: "0 20px 20px" }}>
        {loaded.error && (
          <p className="err" role="alert">
            {loaded.error}
          </p>
        )}
        {data && data.mine.length === 0 && (
          <div className="empty">
            <b>Nothing waiting for you</b>
            <span>Invoices that need your approval show here.</span>
          </div>
        )}
        {data && data.mine.length > 0 && <WaitingList label="Waiting for you" items={data.mine} />}
        {data && data.others.length > 0 && (
          <>
            <p className="section-title" style={{ marginTop: 24 }}>
              Waiting for others
            </p>
            <WaitingList label="Waiting for others" items={data.others} />
          </>
        )}
      </div>
    </>
  );
}

function WaitingList({ label, items }: { label: string; items: Waiting[] }) {
  return (
    <div className="list" aria-label={label}>
      {items.map((inv) => (
        <Link className="item" key={inv.id} to={`/invoices/${inv.id}`}>
          <span className="grow">
            <b>
              {inv.billTo.name || "No customer"}, {invoiceTitle(inv).toLowerCase()}
            </b>
            <span>
              {inv.submittedBy ? `From ${inv.submittedBy}` : ""}
              {inv.deal?.name ? `, ${inv.deal.name}` : ""}
            </span>
          </span>
          <span className="num" style={{ textAlign: "right" }}>
            {formatMoney(inv.totalMinor, inv.currency)}
            <span className="faint" style={{ display: "block", fontSize: ".75rem" }}>
              Since {shortWhen(inv.waitingSince)}
            </span>
          </span>
        </Link>
      ))}
    </div>
  );
}

import { api } from "../../lib/api";
import { shortWhen } from "../../lib/format";
import type { DocumentItem } from "../../lib/documents";
import { type Invoice, invoiceTitle } from "../../lib/invoices";
import { formatMoney } from "../../lib/money";
import { Link } from "../../lib/router";
import { useLoad } from "../../lib/use-load";

type Waiting = Invoice & { submittedBy: string | null; waitingSince: string };
type WaitingDocument = DocumentItem & { submittedBy: string | null; waitingSince: string };
interface ApprovalsList {
  mine: Waiting[];
  others: Waiting[];
  documents: { mine: WaitingDocument[]; others: WaitingDocument[] };
}

/** What waits for my approval, then what waits for other approvers (read-only), oldest first (design §7, §8). */
export function ApprovalsView() {
  const loaded = useLoad(() => api<ApprovalsList>("GET", "/api/approvals"), []);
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
        {data && data.mine.length === 0 && data.documents.mine.length === 0 && (
          <div className="empty">
            <b>Nothing waiting for you</b>
            <span>Invoices and documents that need your approval show here.</span>
          </div>
        )}
        {data && data.mine.length > 0 && <WaitingList label="Waiting for you" items={data.mine} />}
        {data && data.documents.mine.length > 0 && <DocumentList label="Documents waiting for you" items={data.documents.mine} />}
        {data && data.others.length > 0 && (
          <>
            <p className="section-title" style={{ marginTop: 24 }}>
              Waiting for others
            </p>
            <WaitingList label="Waiting for others" items={data.others} />
          </>
        )}
        {data && data.documents.others.length > 0 && (
          <>
            <p className="section-title" style={{ marginTop: 24 }}>
              Documents waiting for others
            </p>
            <DocumentList label="Documents waiting for others" items={data.documents.others} />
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

function DocumentList({ label, items }: { label: string; items: WaitingDocument[] }) {
  return (
    <div className="list" aria-label={label} style={{ marginTop: 12 }}>
      {items.map((d) => (
        <Link className="item" key={d.id} to={`/documents/${d.id}`}>
          <span className="grow">
            <b>{d.title}</b>
            <span>{d.submittedBy ? `From ${d.submittedBy}` : d.typeLabel}</span>
          </span>
          <span className="faint" style={{ fontSize: ".75rem" }}>
            Since {shortWhen(d.waitingSince)}
          </span>
        </Link>
      ))}
    </div>
  );
}

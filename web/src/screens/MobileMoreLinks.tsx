import { Icon, type IconName } from "../components/Icon";
import { Link } from "../lib/router";

interface MobileMoreLinksProps {
  /** Only people who can approve invoices or documents get the Approvals row. */
  approver: boolean;
  approvalCount: number;
  onSearch: () => void;
}

interface MoreLink {
  path: string;
  label: string;
  icon: IconName;
}

// The sidebar pages that aren't in the phone tab bar (owner decision 2026-12-05: the tab bar is exactly the
// mock's five tabs, and these sit at the top of Settings on a phone). Approvals is added between Invoices and
// Reports for approvers only.
const BEFORE_APPROVALS: MoreLink[] = [
  { path: "/companies", label: "Companies", icon: "building" },
  { path: "/invoices", label: "Invoices", icon: "receipt" },
];
const AFTER_APPROVALS: MoreLink[] = [{ path: "/reports", label: "Reports", icon: "chart" }];

function MoreRow({ link, count }: { link: MoreLink; count?: number }) {
  return (
    <Link to={link.path} className="item">
      <Icon name={link.icon} />
      <span className="grow">
        <b>{link.label}</b>
      </span>
      {count !== undefined && count > 0 && <span className="num faint">{count}</span>}
    </Link>
  );
}

/** Phones only (hidden by CSS above 760px): a short `.list` of the pages the tab bar leaves out, plus Search. */
export function MobileMoreLinks({ approver, approvalCount, onSearch }: MobileMoreLinksProps) {
  return (
    <nav className="mobile-more" aria-label="More">
      <div className="list">
        <button type="button" className="item" onClick={onSearch}>
          <Icon name="search" />
          <span className="grow">
            <b>Search</b>
          </span>
        </button>
        {BEFORE_APPROVALS.map((link) => (
          <MoreRow key={link.path} link={link} />
        ))}
        {approver && <MoreRow link={{ path: "/approvals", label: "Approvals", icon: "flag" }} count={approvalCount} />}
        {AFTER_APPROVALS.map((link) => (
          <MoreRow key={link.path} link={link} />
        ))}
      </div>
    </nav>
  );
}

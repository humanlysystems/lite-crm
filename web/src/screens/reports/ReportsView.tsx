import { useEffect, useRef, useState } from "react";
import { navigate, usePath } from "../../lib/router";
import type { Me } from "../../lib/types";
import { BillingTab } from "./BillingTab";
import { DocumentsTab } from "./DocumentsTab";
import { LeadFlowTab } from "./LeadFlowTab";
import { OverviewTab } from "./OverviewTab";
import { PipelineTab } from "./PipelineTab";
import { SalesTab } from "./SalesTab";
import { TeamTab } from "./TeamTab";

export type Period = "30" | "90" | "365" | "all";
export type DocumentDays = "14" | "30";

type TabKey = "overview" | "sales" | "pipeline" | "leads" | "team" | "billing" | "documents";

/**
 * The tabs in the mock's order. `periods` says which period list the toolbar shows: the shared one, the documents'
 * own shorter one, or Billing's fixed year. `money` tabs also show the currency.
 */
const TABS: { key: TabKey; label: string; periods: "shared" | "documents" | "year" | "none"; money: boolean }[] = [
  { key: "overview", label: "Overview", periods: "shared", money: true },
  { key: "sales", label: "Sales", periods: "shared", money: true },
  { key: "pipeline", label: "Pipeline", periods: "shared", money: true },
  { key: "leads", label: "Lead flow", periods: "shared", money: false },
  { key: "team", label: "Team", periods: "shared", money: false },
  { key: "billing", label: "Billing", periods: "year", money: true },
  { key: "documents", label: "Documents", periods: "documents", money: false },
];

export const PERIOD_LABEL: Record<Period, string> = { "30": "Last 30 days", "90": "Last 90 days", "365": "Last 12 months", all: "All time" };
const DOCUMENT_DAYS_LABEL: Record<DocumentDays, string> = { "14": "Last 14 days", "30": "Last 30 days" };

const tabPath = (key: TabKey) => (key === "overview" ? "/reports" : `/reports/${key}`);

/** Reports: a dashboard per tab, under one toolbar with the period and the currency amounts are shown in. */
export function ReportsView({ me }: { me: Me }) {
  const path = usePath();
  const tab = TABS.find((t) => path === tabPath(t.key)) ?? TABS[0]!;
  const [period, setPeriod] = useState<Period>("30");
  const [documentDays, setDocumentDays] = useState<DocumentDays>("14");
  const [currency, setCurrency] = useState(me.viewCurrency);
  const tabsRef = useRef<HTMLDivElement>(null);
  // On a phone the tab row scrolls; keep the open tab in view (opened by a link, or the last ones in the row).
  // A block body on purpose: newer browsers return a promise from scrollIntoView, and React would call it as a cleanup.
  useEffect(() => {
    tabsRef.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [tab.key]);

  return (
    <>
      <div className="toolbar report-toolbar">
        <h2>Reports</h2>
        <div ref={tabsRef} className="seg report-tabs" role="group" aria-label="Report">
          {TABS.map((t) => (
            <button key={t.key} type="button" aria-pressed={t.key === tab.key} onClick={() => navigate(tabPath(t.key))}>
              {t.label}
            </button>
          ))}
        </div>
        <div className="spacer" />
        {tab.periods === "shared" && (
          <select className="inline" aria-label="Period" value={period} onChange={(e) => setPeriod(e.target.value as Period)}>
            {(Object.keys(PERIOD_LABEL) as Period[]).map((p) => (
              <option key={p} value={p}>
                {PERIOD_LABEL[p]}
              </option>
            ))}
          </select>
        )}
        {tab.periods === "documents" && (
          <select className="inline" aria-label="Period" value={documentDays} onChange={(e) => setDocumentDays(e.target.value as DocumentDays)}>
            {(Object.keys(DOCUMENT_DAYS_LABEL) as DocumentDays[]).map((d) => (
              <option key={d} value={d}>
                {DOCUMENT_DAYS_LABEL[d]}
              </option>
            ))}
          </select>
        )}
        {tab.periods === "year" && (
          <select className="inline" aria-label="Period" defaultValue="365">
            <option value="365">{PERIOD_LABEL["365"]}</option>
          </select>
        )}
        {tab.money && (
          <select className="inline" aria-label="Currency" value={currency} onChange={(e) => setCurrency(e.target.value)}>
            {me.currencies.enabled.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        )}
      </div>
      {/* The tab scrolls under the toolbar, like every other screen, so the sidebar stays put. */}
      <div className="content">
        {tab.key === "overview" && <OverviewTab period={period} currency={currency} />}
        {tab.key === "sales" && <SalesTab period={period} currency={currency} />}
        {tab.key === "pipeline" && <PipelineTab period={period} currency={currency} />}
        {tab.key === "leads" && <LeadFlowTab period={period} />}
        {tab.key === "team" && <TeamTab period={period} />}
        {tab.key === "billing" && <BillingTab currency={currency} />}
        {tab.key === "documents" && <DocumentsTab days={documentDays} me={me} />}
      </div>
    </>
  );
}

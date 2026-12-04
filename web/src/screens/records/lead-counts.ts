import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { LEADS_CHANGED } from "../../lib/crm";

export interface LeadCounts {
  open: number;
  unassigned: number;
}

/** Open and unassigned counts, refreshed whenever a screen announces a lead change. */
export function useLeadCounts(): LeadCounts | null {
  const [counts, setCounts] = useState<LeadCounts | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      api<LeadCounts>("GET", "/api/leads/counts")
        .then((c) => live && setCounts(c))
        .catch(() => undefined); // a badge is not worth an error message
    void load();
    window.addEventListener(LEADS_CHANGED, load);
    return () => {
      live = false;
      window.removeEventListener(LEADS_CHANGED, load);
    };
  }, []);
  return counts;
}

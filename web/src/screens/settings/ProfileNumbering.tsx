import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api";
import { formatNumber } from "../../lib/business-profiles";
import type { PaneRun } from "./pane-bits";

// A business profile's Invoice numbers tab (business-entities mock, frame 2b). Each profile numbers its own
// invoices and credit notes; the rows are the ones Settings › Invoices › Numbering had before profiles.

interface Numbering {
  prefix: string;
  creditPrefix: string;
  termsDays: number;
  nextNumber: number;
  nextCreditNumber: number;
}

const numberingUrl = (profileId: string) => `/api/billing/profiles/${encodeURIComponent(profileId)}/numbering`;

/**
 * "INV-2026-0042" → prefix "INV-2026-" and 42. The trailing digits are the number; when the text still starts
 * with the current prefix, that prefix is kept, so a prefix that ends in a digit isn't eaten. null: no number.
 */
export function parseNumbered(text: string, currentPrefix: string): { prefix: string; next: number } | null {
  const trimmed = text.trim();
  if (currentPrefix && trimmed.startsWith(currentPrefix) && /^\d+$/.test(trimmed.slice(currentPrefix.length))) {
    return {
      prefix: currentPrefix,
      next: Number(trimmed.slice(currentPrefix.length)),
    };
  }
  const match = trimmed.match(/^(.*?)(\d+)$/);
  return match ? { prefix: match[1]!, next: Number(match[2]) } : null;
}

const termsText = (days: number) => `${days} ${days === 1 ? "day" : "days"} after issue`;

export function ProfileNumbering({ profileId, run }: { profileId: string; run: PaneRun }) {
  const [numbering, setNumbering] = useState<Numbering | null>(null);
  const load = useCallback(async () => setNumbering(await api<Numbering>("GET", numberingUrl(profileId))), [profileId]);
  useEffect(() => {
    void run(load, { quiet: true });
  }, [run, load]);

  // A save reloads, so a number the server tidied (or refused) shows as stored.
  const saving: PaneRun = useCallback(
    (action, options) =>
      run(async () => {
        try {
          return await action();
        } finally {
          await load();
        }
      }, options),
    [run, load],
  );

  return (
    <>
      <p>Numbers are given when an invoice is sent, one after another with no gaps. A sent invoice can't be edited; issue a credit note instead.</p>
      {numbering && <NumberingRows profileId={profileId} numbering={numbering} run={saving} />}
    </>
  );
}

/** Three field rows that save when left (M:1874-1878). Numbers only go up; the server refuses going back. */
function NumberingRows({ profileId, numbering, run }: { profileId: string; numbering: Numbering; run: PaneRun }) {
  const [invoiceText, setInvoiceText] = useState("");
  const [creditText, setCreditText] = useState("");
  const [termsInput, setTermsInput] = useState("");
  const [problem, setProblem] = useState("");

  useEffect(() => {
    setInvoiceText(formatNumber(numbering.prefix, numbering.nextNumber));
    setCreditText(formatNumber(numbering.creditPrefix, numbering.nextCreditNumber));
    setTermsInput(termsText(numbering.termsDays));
  }, [numbering]);

  function saveIfChanged() {
    const invoice = parseNumbered(invoiceText, numbering.prefix);
    const credit = parseNumbered(creditText, numbering.creditPrefix);
    const days = Number(termsInput.match(/\d+/)?.[0] ?? Number.NaN);
    if (!invoice || !credit) return setProblem("End the number with digits, like INV-2026-0042.");
    if (!Number.isInteger(days) || days > 365) return setProblem("Payment due is a number of days, up to 365.");
    setProblem("");
    const next = {
      prefix: invoice.prefix,
      nextNumber: invoice.next,
      creditPrefix: credit.prefix,
      nextCreditNumber: credit.next,
      termsDays: days,
    };
    const unchanged = (Object.keys(next) as (keyof Numbering)[]).every((k) => next[k] === numbering[k]);
    if (unchanged) {
      // Tidy what was typed ("30" → "30 days after issue") without a save.
      setTermsInput(termsText(days));
      return;
    }
    void run(() => api("PUT", numberingUrl(profileId), next));
  }

  const commitProps = {
    onBlur: saveIfChanged,
    onKeyDown: (e: { key: string }) => e.key === "Enter" && saveIfChanged(),
  };
  return (
    <>
      <div className="field-row" style={problem ? { marginBottom: 8 } : undefined}>
        <label htmlFor="iv-next">Next invoice number</label>
        <input id="iv-next" className="num" value={invoiceText} maxLength={40} onChange={(e) => setInvoiceText(e.target.value)} {...commitProps} />
        <label htmlFor="iv-credit">Next credit note number</label>
        <input id="iv-credit" className="num" value={creditText} maxLength={40} onChange={(e) => setCreditText(e.target.value)} {...commitProps} />
        <label htmlFor="iv-terms">Payment due</label>
        <input id="iv-terms" value={termsInput} maxLength={40} onChange={(e) => setTermsInput(e.target.value)} {...commitProps} />
      </div>
      {problem && (
        <p className="err" role="alert" style={{ margin: "0 0 22px" }}>
          {problem}
        </p>
      )}
    </>
  );
}

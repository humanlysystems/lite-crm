// The invoice page's Approve. Kept free of the browser-only api module (it is passed in), so the Worker tests can
// run it: tests/invoice-approve-refresh.test.ts.

/**
 * The error code when the last approval's Send was refused and the invoice went back to draft (the server's
 * RETURNED_TO_DRAFT in src/invoices/approvals.ts). Its status and version changed, so the page must reload it.
 */
export const RETURNED_TO_DRAFT = "returned_to_draft";

/** The slice of web/src/lib/api.ts's api() this needs. */
export type InvoiceCall = <T>(method: "GET" | "POST", path: string, body?: unknown) => Promise<T>;

const isReturnedToDraft = (error: unknown) => typeof error === "object" && error !== null && (error as { code?: unknown }).code === RETURNED_TO_DRAFT;

/**
 * Approves the invoice and hands the result to `replace`. When the server put it back in draft instead, the
 * invoice is reloaded and handed over before the error is rethrown for the page to show: without that the page
 * would keep showing it as waiting for approval, with Edit hidden and Approve and Return failing.
 */
export async function approveAndRefresh<I>(invoiceId: string, replace: (invoice: I) => void, call: InvoiceCall): Promise<void> {
  try {
    replace((await call<{ invoice: I }>("POST", `/api/invoices/${invoiceId}/approve`, { note: "" })).invoice);
  } catch (error) {
    if (isReturnedToDraft(error)) {
      try {
        replace((await call<{ invoice: I }>("GET", `/api/invoices/${invoiceId}`)).invoice);
      } catch {
        // The refusal is the message worth showing; a failed reload leaves the page as it was.
      }
    }
    throw error;
  }
}

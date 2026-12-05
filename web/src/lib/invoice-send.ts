// The invoice page's Send. Kept free of the browser-only api module (it is passed in), so the Worker tests can
// run it: tests/invoice-send-refresh.test.ts.

import type { InvoiceCall } from "./invoice-approve";

/**
 * The error codes of a Send (or a last approval) that numbered and sent the invoice but could not finish the
 * reply: the email could not be queued or recorded (the server's SENT_NOT_QUEUED), or the invoice could not be
 * read back ("sent_not_shown"), both in src/invoices/send.ts. The invoice is sent either way, so the page must
 * reload it rather than keep offering Send on a draft that no longer exists.
 */
export const SENT_NOT_QUEUED = "sent_not_queued";
export const SENT_NOT_SHOWN = "sent_not_shown";

/** True for an error whose invoice was sent even though the request answered with an error. */
export const sentDespiteError = (error: unknown) => {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return code === SENT_NOT_QUEUED || code === SENT_NOT_SHOWN;
};

/**
 * Reloads the invoice and hands it to `replace`, for an error after which the invoice changed under the page.
 * A failed reload is ignored: the original error is the message worth showing.
 */
export async function reloadInvoice<I>(invoiceId: string, replace: (invoice: I) => void, call: InvoiceCall): Promise<void> {
  try {
    replace((await call<{ invoice: I }>("GET", `/api/invoices/${invoiceId}`)).invoice);
  } catch {
    // Left as it was; the error the caller rethrows explains what happened.
  }
}

/**
 * Sends the invoice (or submits it for approval) and hands the result to `replace`. When the invoice was sent
 * but the reply is an error, the invoice is reloaded and handed over before the error is rethrown for the page
 * to show.
 */
export async function sendAndRefresh<I>(invoiceId: string, version: number, replace: (invoice: I) => void, call: InvoiceCall): Promise<void> {
  try {
    replace((await call<{ invoice: I }>("POST", `/api/invoices/${invoiceId}/send`, { version })).invoice);
  } catch (error) {
    if (sentDespiteError(error)) await reloadInvoice(invoiceId, replace, call);
    throw error;
  }
}

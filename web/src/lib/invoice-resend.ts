// The invoice page's Email again. Kept free of the browser-only api module (it is passed in), so the Worker tests
// can run it: tests/invoice-resend-refresh.test.ts.

import type { InvoiceCall } from "./invoice-approve";

/**
 * The error code when Email again could not queue its job (the server's EMAIL_NOT_QUEUED in src/invoices/send.ts).
 * The server has already marked the delivery failed, so the page must reload the invoice to show it.
 */
export const EMAIL_NOT_QUEUED = "email_not_queued";

const isEmailNotQueued = (error: unknown) => typeof error === "object" && error !== null && (error as { code?: unknown }).code === EMAIL_NOT_QUEUED;

/**
 * Asks the server to email the invoice again and hands the result to `replace`. When the job could not be
 * queued, the invoice is reloaded and handed over (it now shows "Email not delivered" with Email again) before
 * the error is rethrown for the page to show instead of the success notice.
 */
export async function emailAgainAndRefresh<I>(invoiceId: string, replace: (invoice: I) => void, call: InvoiceCall): Promise<void> {
  try {
    replace((await call<{ invoice: I }>("POST", `/api/invoices/${invoiceId}/resend`)).invoice);
  } catch (error) {
    if (isEmailNotQueued(error)) {
      try {
        replace((await call<{ invoice: I }>("GET", `/api/invoices/${invoiceId}`)).invoice);
      } catch {
        // The queue failure is the message worth showing; a failed reload leaves the page as it was.
      }
    }
    throw error;
  }
}

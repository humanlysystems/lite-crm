import { describe, expect, it } from "vitest";
import { EMAIL_NOT_QUEUED as SERVER_CODE } from "../src/invoices/send";
import type { InvoiceCall } from "../web/src/lib/invoice-approve";
import { EMAIL_NOT_QUEUED, emailAgainAndRefresh } from "../web/src/lib/invoice-resend";

interface Invoice {
  id: string;
  deliveryStatus: string;
}

// Shaped as web/src/lib/api.ts's ApiError, which needs the browser to import.
class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// The invoice page's Email again (web/src/screens/invoices/InvoicePage.tsx): when the job could not be queued,
// the page shows the error instead of "Sent again", and reloads the invoice so it shows the failed delivery.

const invoice = (deliveryStatus: string): Invoice => ({ id: "inv-1", deliveryStatus });

describe("email again and refresh", () => {
  it("uses the same error code as the server", () => {
    expect(EMAIL_NOT_QUEUED).toBe(SERVER_CODE);
  });

  it("replaces the invoice with the queued result", async () => {
    const shown: Invoice[] = [];
    const call = (async () => ({ invoice: invoice("pending") })) as unknown as InvoiceCall;
    await emailAgainAndRefresh<Invoice>("inv-1", (i) => shown.push(i), call);
    expect(shown).toEqual([invoice("pending")]);
  });

  it("reloads the invoice, then rethrows, when the email could not be queued", async () => {
    const shown: Invoice[] = [];
    const calls: string[] = [];
    const notQueued = new ApiError(503, EMAIL_NOT_QUEUED, "The email could not be queued. Try Email again.");
    const call = (async (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      if (method === "POST") throw notQueued;
      return { invoice: invoice("failed") };
    }) as unknown as InvoiceCall;
    await expect(emailAgainAndRefresh<Invoice>("inv-1", (i) => shown.push(i), call)).rejects.toBe(notQueued);
    expect(calls).toEqual(["POST /api/invoices/inv-1/resend", "GET /api/invoices/inv-1"]);
    expect(shown).toEqual([invoice("failed")]);
  });

  it("does not reload on other errors, and keeps the queue failure when the reload fails", async () => {
    const other = new ApiError(409, "not_sent", "Send the invoice first.");
    let gets = 0;
    const call = (async (method: string) => {
      if (method === "GET") gets++;
      throw other;
    }) as unknown as InvoiceCall;
    await expect(emailAgainAndRefresh<Invoice>("inv-1", () => undefined, call)).rejects.toBe(other);
    expect(gets).toBe(0);

    const notQueued = new ApiError(503, EMAIL_NOT_QUEUED, "Not queued.");
    const failingReload = (async (method: string) => {
      throw method === "POST" ? notQueued : new Error("offline");
    }) as unknown as InvoiceCall;
    await expect(emailAgainAndRefresh<Invoice>("inv-1", () => undefined, failingReload)).rejects.toBe(notQueued);
  });
});

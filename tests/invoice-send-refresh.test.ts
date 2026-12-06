import { describe, expect, it } from "vitest";
import { SENT_NOT_QUEUED as SERVER_CODE, SENT_NOT_SHOWN as SERVER_NOT_SHOWN } from "../src/invoices/send";
import { type InvoiceCall, approveAndRefresh } from "../web/src/lib/invoice-approve";
import { SENT_NOT_QUEUED, SENT_NOT_SHOWN, sendAndRefresh } from "../web/src/lib/invoice-send";

interface Invoice {
  id: string;
  status: string;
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

// The invoice page's Send and Approve (web/src/screens/invoices/InvoicePage.tsx): when the invoice was sent but
// the reply is an error, the page reloads it so it stops offering Send on a draft that is already numbered.

/** A server whose POST fails with `error` and whose GET answers the sent invoice. */
function server(error: Error) {
  const calls: string[] = [];
  const call = (async (method: string, path: string) => {
    calls.push(`${method} ${path}`);
    if (method === "POST") throw error;
    return { invoice: { id: "inv-1", status: "sent" } };
  }) as unknown as InvoiceCall;
  return { calls, call };
}

describe("send and refresh", () => {
  it("uses the same error code as the server", () => {
    expect(SENT_NOT_QUEUED).toBe(SERVER_CODE);
    expect(SENT_NOT_SHOWN).toBe(SERVER_NOT_SHOWN);
  });

  it("replaces the invoice with the send's result", async () => {
    const shown: Invoice[] = [];
    const call = (async () => ({ invoice: { id: "inv-1", status: "sent" } })) as unknown as InvoiceCall;
    await sendAndRefresh<Invoice>("inv-1", 2, (i) => shown.push(i), call);
    expect(shown.map((i) => i.status)).toEqual(["sent"]);
  });

  it.each([SENT_NOT_QUEUED, SENT_NOT_SHOWN])("reloads the sent invoice, then rethrows, on %s", async (code) => {
    const shown: Invoice[] = [];
    const failure = new ApiError(503, code, "The invoice was sent, but …");
    const { calls, call } = server(failure);
    await expect(sendAndRefresh<Invoice>("inv-1", 2, (i) => shown.push(i), call)).rejects.toBe(failure);
    expect(calls).toEqual(["POST /api/invoices/inv-1/send", "GET /api/invoices/inv-1"]);
    expect(shown).toEqual([{ id: "inv-1", status: "sent" }]);
  });

  it("does not reload on a refused Send", async () => {
    const { calls, call } = server(new ApiError(409, "stale", "Changed."));
    await expect(sendAndRefresh<Invoice>("inv-1", 2, () => undefined, call)).rejects.toMatchObject({ code: "stale" });
    expect(calls).toEqual(["POST /api/invoices/inv-1/send"]);
  });

  it("reloads after an approval that sent the invoice but answered an error", async () => {
    const shown: Invoice[] = [];
    const { calls, call } = server(new ApiError(503, SENT_NOT_QUEUED, "Sent, not queued."));
    await expect(approveAndRefresh<Invoice>("inv-1", (i) => shown.push(i), call)).rejects.toMatchObject({ code: SENT_NOT_QUEUED });
    expect(calls).toEqual(["POST /api/invoices/inv-1/approve", "GET /api/invoices/inv-1"]);
    expect(shown).toEqual([{ id: "inv-1", status: "sent" }]);
  });
});

import { describe, expect, it } from "vitest";
import { RETURNED_TO_DRAFT as SERVER_CODE } from "../src/invoices/approvals";
import { type InvoiceCall, RETURNED_TO_DRAFT, approveAndRefresh } from "../web/src/lib/invoice-approve";

interface Invoice {
  id: string;
  status: string;
  version: number;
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

// The invoice page's Approve (web/src/screens/invoices/InvoicePage.tsx): when the server returned the invoice to
// draft instead of sending it, the page reloads it so it stops showing "waiting for approval".

const invoice = (status: string, version: number): Invoice => ({ id: "inv-1", status, version });

describe("approve and refresh", () => {
  it("uses the same error code as the server", () => {
    expect(RETURNED_TO_DRAFT).toBe(SERVER_CODE);
  });

  it("replaces the invoice with the approval's result", async () => {
    const shown: Invoice[] = [];
    const call = (async () => ({ invoice: invoice("sent", 3) })) as unknown as InvoiceCall;
    await approveAndRefresh<Invoice>("inv-1", (i) => shown.push(i), call);
    expect(shown.map((i) => i.status)).toEqual(["sent"]);
  });

  it("reloads the invoice, then rethrows, when it went back to draft", async () => {
    const shown: Invoice[] = [];
    const calls: string[] = [];
    const refused = new ApiError(409, RETURNED_TO_DRAFT, "Approved, but it could not be sent.");
    const call = (async (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      if (method === "POST") throw refused;
      return { invoice: invoice("draft", 4) };
    }) as unknown as InvoiceCall;
    await expect(approveAndRefresh<Invoice>("inv-1", (i) => shown.push(i), call)).rejects.toBe(refused);
    expect(calls).toEqual(["POST /api/invoices/inv-1/approve", "GET /api/invoices/inv-1"]);
    expect(shown).toEqual([expect.objectContaining({ status: "draft", version: 4 })]);
  });

  it("does not reload on other errors, and keeps the refusal when the reload fails", async () => {
    const other = new ApiError(403, "not_your_step", "Not yours.");
    let gets = 0;
    const call = (async (method: string) => {
      if (method === "GET") gets++;
      throw other;
    }) as unknown as InvoiceCall;
    await expect(approveAndRefresh<Invoice>("inv-1", () => undefined, call)).rejects.toBe(other);
    expect(gets).toBe(0);

    const refused = new ApiError(409, RETURNED_TO_DRAFT, "Back in draft.");
    const failingReload = (async (method: string) => {
      throw method === "POST" ? refused : new Error("offline");
    }) as unknown as InvoiceCall;
    await expect(approveAndRefresh<Invoice>("inv-1", () => undefined, failingReload)).rejects.toBe(refused);
  });
});

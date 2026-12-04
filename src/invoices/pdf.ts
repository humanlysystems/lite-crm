import { sha256Hex } from "../lib/crypto";
import { PdfError, embeddedFontCss, htmlToPdf } from "../pdf/browser";
import { getBusinessProfile } from "./billing-settings";
import { dataUrl } from "./images";
import { renderInvoiceHtml } from "./render";
import { type InvoiceRow, type InvoiceSnapshot, invoiceView, loadLines } from "./repo";

// Invoice PDFs (design §9): rendered once, inside the delivery job, from the same HTML as the preview and the
// public view, then stored in R2 with their SHA-256. Downloads read R2 and never render again.

// Plan 10: rendering moved to src/pdf/browser.ts, shared with documents. PdfError is re-exported for callers.
export { PdfError };

async function sealDataUrl(env: Env): Promise<string | null> {
  const { sealKey } = await getBusinessProfile(env.DB);
  const object = sealKey ? await env.FILES.get(sealKey) : null;
  return object ? dataUrl("image/png", await object.arrayBuffer()) : null;
}

/** R2 key for an invoice's PDF. The number is in the name so a downloaded file explains itself. */
export const pdfKey = (invoice: Pick<InvoiceRow, "id" | "number">) => `invoices/${invoice.id}/${invoice.number ?? "draft"}.pdf`;

/** Renders the PDF of a sent invoice, stores it, and records key and hash on the row. Returns the bytes. */
export async function renderInvoicePdf(env: Env, invoice: InvoiceRow): Promise<ArrayBuffer> {
  if (!invoice.number || !invoice.snapshot) throw new PdfError("Only a sent invoice has a PDF.");
  const snapshot = JSON.parse(invoice.snapshot) as InvoiceSnapshot;
  const [view, fontCss, seal] = await Promise.all([
    invoiceView(env, invoice, await loadLines(env.DB, invoice.id)),
    embeddedFontCss(env),
    snapshot.sealed ? sealDataUrl(env) : Promise.resolve(null),
  ]);
  const html = renderInvoiceHtml({ ...view, seal }, { fontCss });

  const bytes = await htmlToPdf(env, html);
  const key = pdfKey(invoice);
  const hash = await sha256Hex(bytes);
  await env.FILES.put(key, bytes, { httpMetadata: { contentType: "application/pdf" }, customMetadata: { sha256: hash } });
  // Only the first render counts: a sent PDF never changes (design §7).
  await env.DB.prepare("UPDATE invoices SET pdf_key = ?, pdf_sha256 = ? WHERE id = ? AND pdf_key IS NULL").bind(key, hash, invoice.id).run();
  return bytes;
}

/** The stored PDF as a download response, or null when it hasn't been made yet. */
export async function storedPdfResponse(env: Env, invoice: Pick<InvoiceRow, "pdf_key" | "number" | "kind">): Promise<Response | null> {
  const object = invoice.pdf_key ? await env.FILES.get(invoice.pdf_key) : null;
  if (!object) return null;
  const name = `${invoice.kind === "credit_note" ? "credit-note" : "invoice"}-${invoice.number}.pdf`.replace(/[^A-Za-z0-9._-]/g, "_");
  return new Response(object.body, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${name}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

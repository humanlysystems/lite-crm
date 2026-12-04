import { sha256Hex } from "../lib/crypto";
import { getBusinessProfile } from "./billing-settings";
import { dataUrl } from "./images";
import { renderInvoiceHtml } from "./render";
import { type InvoiceRow, type InvoiceSnapshot, invoiceView, loadLines } from "./repo";

// Invoice PDFs (design §9): rendered once, inside the delivery job, from the same HTML as the preview and the
// public view, then stored in R2 with their SHA-256. Downloads read R2 and never render again.

const FONT_WEIGHTS = [400, 600] as const;

/** Thrown when Browser Run can't make the PDF; the delivery job records the message for the app to show. */
export class PdfError extends Error {}

/**
 * @font-face rules with the fonts inlined as data URLs. The page is loaded from an HTML string, so it has no
 * origin to fetch /fonts/ from; inlining also means the browser makes no network call at all. If the assets
 * aren't reachable (tests), the PDF falls back to the system sans-serif rather than failing.
 */
async function embeddedFontCss(env: Env): Promise<string | undefined> {
  try {
    const faces = await Promise.all(
      FONT_WEIGHTS.map(async (weight) => {
        const res = await env.ASSETS.fetch(new Request(`${env.APP_ORIGIN}/fonts/ibm-plex-sans-latin-${weight}-normal.woff2`));
        if (!res.ok) throw new Error(`font ${weight}: ${res.status}`);
        const url = dataUrl("font/woff2", await res.arrayBuffer());
        return `@font-face{font-family:"IBM Plex Sans";font-weight:${weight};src:url("${url}") format("woff2")}`;
      }),
    );
    return faces.join("");
  } catch {
    return undefined;
  }
}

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

  let res: Response;
  try {
    res = await env.BROWSER.quickAction("pdf", {
      html,
      pdfOptions: { format: "a4", printBackground: true, margin: { top: "12mm", bottom: "12mm", left: "0", right: "0" } },
    });
  } catch (error) {
    throw new PdfError(`The PDF couldn't be made: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!res.ok || !(res.headers.get("Content-Type") ?? "").includes("application/pdf")) {
    const detail = (await res.text().catch(() => "")).slice(0, 200);
    throw new PdfError(`The PDF couldn't be made (Browser Run ${res.status}${detail ? `: ${detail}` : ""}).`);
  }
  const bytes = await res.arrayBuffer();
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

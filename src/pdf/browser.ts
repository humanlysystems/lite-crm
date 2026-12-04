import { dataUrl } from "../invoices/images";

// PDF rendering shared by invoices and documents (design §9): one Browser Run call per PDF, fonts inlined.

const FONT_WEIGHTS = [400, 600] as const;

/** Thrown when Browser Run can't make the PDF; callers record the message or retry the job. */
export class PdfError extends Error {}

/**
 * @font-face rules with the fonts inlined as data URLs. The page is loaded from an HTML string, so it has no
 * origin to fetch /fonts/ from; inlining also means the browser makes no network call at all. If the assets
 * aren't reachable (tests), the PDF falls back to the system sans-serif rather than failing.
 */
export async function embeddedFontCss(env: Env): Promise<string | undefined> {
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

/** HTML in, PDF bytes out. A4; the page's own CSS sets the margins it needs. */
export async function htmlToPdf(env: Env, html: string, margin = { top: "12mm", bottom: "12mm", left: "0", right: "0" }): Promise<ArrayBuffer> {
  let res: Response;
  try {
    res = await env.BROWSER.quickAction("pdf", { html, pdfOptions: { format: "a4", printBackground: true, margin } });
  } catch (error) {
    throw new PdfError(`The PDF couldn't be made: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!res.ok || !(res.headers.get("Content-Type") ?? "").includes("application/pdf")) {
    const detail = (await res.text().catch(() => "")).slice(0, 200);
    throw new PdfError(`The PDF couldn't be made (Browser Run ${res.status}${detail ? `: ${detail}` : ""}).`);
  }
  return res.arrayBuffer();
}

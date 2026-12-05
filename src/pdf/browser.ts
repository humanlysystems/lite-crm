import { dataUrl } from "../invoices/images";

// PDF rendering shared by invoices and documents (design §9): one Browser Run call per PDF, fonts inlined.

// 500: the paper's table heads, as the mock loads a real 500 face (M:12, M:383), so the PDF matches the preview.
// 700: the paper's bold (seller and customer names), as the mock's default bold.
const FONT_WEIGHTS = [400, 500, 600, 700] as const;
const MONO_WEIGHTS = [400, 500] as const;

/** Thrown when Browser Run can't make the PDF; callers record the message or retry the job. */
export class PdfError extends Error {}

/**
 * @font-face rules with the fonts inlined as data URLs. The page is loaded from an HTML string, so it has no
 * origin to fetch /fonts/ from; inlining also means the browser makes no network call at all. If the assets
 * aren't reachable (tests), the PDF falls back to the system sans-serif rather than failing.
 */
export async function embeddedFontCss(env: Env, options: { withMono?: boolean; withLight?: boolean } = {}): Promise<string | undefined> {
  // Mono and the light 300 only when the page draws them (the invoice Ledger layout's figures, the Executive
  // layout's title), so other PDFs stay as small as before.
  const sansWeights = options.withLight ? [300, ...FONT_WEIGHTS] : FONT_WEIGHTS;
  const wanted = [
    ...sansWeights.map((weight) => ({ family: "IBM Plex Sans", file: "ibm-plex-sans", weight })),
    ...(options.withMono ? MONO_WEIGHTS.map((weight) => ({ family: "IBM Plex Mono", file: "ibm-plex-mono", weight })) : []),
  ];
  try {
    const faces = await Promise.all(
      wanted.map(async ({ family, file, weight }) => {
        const res = await env.ASSETS.fetch(new Request(`${env.APP_ORIGIN}/fonts/${file}-latin-${weight}-normal.woff2`));
        if (!res.ok) throw new Error(`font ${file} ${weight}: ${res.status}`);
        const url = dataUrl("font/woff2", await res.arrayBuffer());
        return `@font-face{font-family:"${family}";font-weight:${weight};src:url("${url}") format("woff2")}`;
      }),
    );
    return faces.join("");
  } catch {
    return undefined;
  }
}

/**
 * The printed HTML includes user-written text (document bodies, invoice lines). It is escaped, but as a second
 * line of defence the headless browser runs no script and fetches nothing: fonts and images are already
 * inlined as data: URLs, so a stray <img src="https://..."> can't leak data or probe the network.
 */
const LOCKED_DOWN_PAGE: { setJavaScriptEnabled: boolean; allowRequestPattern: string[] } = { setJavaScriptEnabled: false, allowRequestPattern: ["^data:"] };

/** HTML in, PDF bytes out. A4; the page's own CSS sets the margins it needs. */
export async function htmlToPdf(env: Env, html: string, margin = { top: "12mm", bottom: "12mm", left: "0", right: "0" }): Promise<ArrayBuffer> {
  let res: Response;
  try {
    res = await env.BROWSER.quickAction("pdf", { html, ...LOCKED_DOWN_PAGE, pdfOptions: { format: "a4", printBackground: true, margin } });
  } catch (error) {
    throw new PdfError(`The PDF couldn't be made: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!res.ok || !(res.headers.get("Content-Type") ?? "").includes("application/pdf")) {
    const detail = (await res.text().catch(() => "")).slice(0, 200);
    throw new PdfError(`The PDF couldn't be made (Browser Run ${res.status}${detail ? `: ${detail}` : ""}).`);
  }
  return res.arrayBuffer();
}

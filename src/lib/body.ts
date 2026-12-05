import { AppError } from "./errors";

// Request bodies are read through here so no route buffers an unbounded body into Worker memory.
// Content-Length is only a hint: a chunked body has none, and a client can lie. The real check is the
// running byte count while streaming; the header only lets us refuse an honest oversized request early.

export const DEFAULT_JSON_BODY_BYTES = 64 * 1024;

export const bodyTooLarge = () => new AppError(413, "too_large", "This request is too large.");

function declaredLengthExceeds(request: Request, maxBytes: number): boolean {
  const declared = Number(request.headers.get("content-length") ?? "");
  return Number.isFinite(declared) && declared > maxBytes;
}

function concatChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Reads the whole body, or throws 413 as soon as more than `maxBytes` have arrived. */
export async function readBodyCapped(request: Request, maxBytes: number): Promise<Uint8Array> {
  if (declaredLengthExceeds(request, maxBytes)) throw bodyTooLarge();
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      // Stop pulling: the rest of the body is never read into memory.
      await reader.cancel().catch(() => undefined);
      throw bodyTooLarge();
    }
    chunks.push(value);
  }
  return concatChunks(chunks, totalBytes);
}

/** The capped body as UTF-8 text. */
export async function readTextCapped(request: Request, maxBytes: number): Promise<string> {
  return new TextDecoder().decode(await readBodyCapped(request, maxBytes));
}

/**
 * A capped application/x-www-form-urlencoded body as a flat record (last value wins). Our own HTML forms
 * never set enctype, so they always post urlencoded; multipart is not accepted here.
 */
export async function readFormCapped(request: Request, maxBytes: number): Promise<Record<string, string>> {
  return Object.fromEntries(new URLSearchParams(await readTextCapped(request, maxBytes)));
}

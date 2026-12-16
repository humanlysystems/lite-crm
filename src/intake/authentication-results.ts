/**
 * Reads Cloudflare's Authentication-Results field from an inbound message, as Cloudflare's Email Workers docs describe:
 * Email Routing prepends its own field before it runs the Worker, so only the topmost field of the raw message is
 * read, and anything below it may be the sender's. message.headers.get() joins repeated fields, so it isn't used.
 */

/** The authserv-id Cloudflare Email Routing writes at the start of the Authentication-Results field it adds. */
export const CLOUDFLARE_AUTHSERV_ID = "mx.cloudflare.net";

/** The most header bytes read from the raw message to find Cloudflare's field. */
export const MAX_HEADER_BLOCK_BYTES = 256 * 1024;

const CR = 13;
const LF = 10;

/**
 * Where the header block in `bytes` ends: the index of the line break before the first empty line, or 0 when the
 * message starts with an empty line. Null when no empty line starts before `to`. Searching starts at `from`.
 */
function headerBlockEnd(bytes: Uint8Array, from: number, to: number): number | null {
  if (from === 0 && (bytes[0] === LF || (bytes[0] === CR && bytes[1] === LF && to >= 2))) return 0;
  for (let i = from; i + 1 < to; i++) {
    if (bytes[i] !== LF) continue;
    const blankLine = bytes[i + 1] === LF || (bytes[i + 1] === CR && i + 2 < to && bytes[i + 2] === LF);
    if (blankLine) return i > 0 && bytes[i - 1] === CR ? i - 1 : i;
  }
  return null;
}

/**
 * Reads a raw message's header block: everything before the first empty line, or the whole message when it has no
 * body. Null when the block is longer than MAX_HEADER_BLOCK_BYTES, since a cut-off field can't be trusted.
 */
export async function readHeaderBlock(raw: ReadableStream<Uint8Array>): Promise<string | null> {
  const reader = raw.getReader();
  // Room for the cap plus the longest blank-line break ("\r\n\r\n"), so a break that starts within the cap is found.
  const buffer = new Uint8Array(MAX_HEADER_BLOCK_BYTES + 4);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return length <= MAX_HEADER_BLOCK_BYTES ? new TextDecoder().decode(buffer.subarray(0, length)) : null;
      const searchFrom = Math.max(0, length - 2);
      const taken = value.subarray(0, buffer.length - length);
      buffer.set(taken, length);
      length += taken.length;
      const end = headerBlockEnd(buffer, searchFrom, length);
      if (end !== null) return end <= MAX_HEADER_BLOCK_BYTES ? new TextDecoder().decode(buffer.subarray(0, end)) : null;
      if (length === buffer.length) return null;
    }
  } finally {
    // Only this copy of the stream is cancelled; the copy stored in R2 reads on. Not awaited: with a standard tee,
    // cancelling one branch can wait until the other branch is read, which happens only after this returns.
    void reader.cancel().catch(() => undefined);
  }
}

/** The value of the topmost header field called `name` in a raw header block, unfolded; null when there is none. */
export function firstHeaderField(headerBlock: string, name: string): string | null {
  const prefix = `${name.toLowerCase()}:`;
  const line = headerBlock.replace(/\r?\n(?=[ \t])/g, "").split(/\r?\n/).find((field) => field.toLowerCase().startsWith(prefix));
  return line === undefined ? null : line.slice(prefix.length).trim();
}

/** One result in an Authentication-Results field: its method, result and properties ("header.from" and so on). */
interface AuthResult {
  method: string;
  result: string;
  properties: Map<string, string>;
}

/** Characters RFC 2045 leaves out of a token. */
const TOKEN_SPECIALS = new Set([..."()<>@,;:\\\"/[]?="]);

/**
 * A reader for one Authentication-Results value, following the RFC 8601 grammar. Every read method returns null
 * when the text at the cursor doesn't match, and the caller then treats the whole field as unreadable.
 */
class FieldReader {
  private position = 0;

  constructor(private readonly text: string) {}

  atEnd(): boolean {
    return this.position >= this.text.length;
  }

  peek(): string | undefined {
    return this.text[this.position];
  }

  /** Skips whitespace and (nested) comments. False when a comment is left open or a stray ")" appears. */
  skipSpaceAndComments(): boolean {
    let depth = 0;
    while (this.position < this.text.length) {
      const char = this.text[this.position]!;
      if (depth > 0 && char === "\\") this.position += 2;
      else if (char === "(") { depth++; this.position++; }
      else if (char === ")") { if (depth === 0) return false; depth--; this.position++; }
      else if (depth > 0 || char === " " || char === "\t") this.position++;
      else break;
    }
    return depth === 0;
  }

  /** Consumes `char` and the space after it. */
  expect(char: string): boolean {
    if (this.peek() !== char) return false;
    this.position++;
    return this.skipSpaceAndComments();
  }

  /** A keyword (letters, digits and inner hyphens), with the space after it. */
  keyword(): string | null {
    const match = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?/.exec(this.text.slice(this.position));
    if (!match) return null;
    this.position += match[0].length;
    return this.skipSpaceAndComments() ? match[0] : null;
  }

  /** A run of digits, with the space after it. */
  digits(): string | null {
    const match = /^[0-9]+/.exec(this.text.slice(this.position));
    if (!match) return null;
    this.position += match[0].length;
    return this.skipSpaceAndComments() ? match[0] : null;
  }

  /** A quoted string at the cursor, unescaped; null when it isn't closed. */
  private quoted(): string | null {
    let out = "";
    for (let i = this.position + 1; i < this.text.length; i++) {
      const char = this.text[i]!;
      if (char === "\\") out += this.text[++i] ?? "";
      else if (char === '"') { this.position = i + 1; return out; }
      else out += char;
    }
    return null;
  }

  /** An RFC 2045 value (a token or a quoted string), with the space after it. */
  value(): string | null {
    let out: string | null;
    if (this.peek() === '"') out = this.quoted();
    else {
      const start = this.position;
      while (this.position < this.text.length && !/[\s]/.test(this.peek()!) && !TOKEN_SPECIALS.has(this.peek()!)) this.position++;
      out = this.position > start ? this.text.slice(start, this.position) : null;
    }
    return out !== null && this.skipSpaceAndComments() ? out : null;
  }

  /**
   * A property value: a value, or an address or domain such as "sam"@acme.example. Taken as written up to the next
   * space, comment or ";", with quoted parts unescaped, so it stays readable whatever characters Cloudflare puts in it.
   */
  propertyValue(): string | null {
    let out = "";
    while (this.position < this.text.length && !/[\s;(]/.test(this.peek()!)) {
      if (this.peek() === '"') {
        const part = this.quoted();
        if (part === null) return null;
        out += part;
      } else out += this.text[this.position++];
    }
    return out && this.skipSpaceAndComments() ? out : null;
  }
}

/** One resinfo after its ";": method[/version]=result, an optional reason and any properties. */
function readResult(field: FieldReader): AuthResult | null {
  const method = field.keyword();
  if (method === null) return null;
  // The no-result form, "; none", has no "=" after the method.
  if (method === "none" && field.atEnd()) return { method, result: "", properties: new Map() };
  if (field.peek() === "/" && (!field.expect("/") || field.digits() === null)) return null;
  if (!field.expect("=")) return null;
  const result = field.keyword();
  if (result === null) return null;
  const properties = new Map<string, string>();
  while (!field.atEnd() && field.peek() !== ";") {
    const name = field.keyword();
    if (name === null) return null;
    if (name === "reason" && field.peek() === "=") {
      if (!field.expect("=") || field.value() === null) return null;
      continue;
    }
    if (!field.expect(".")) return null;
    const property = field.keyword();
    if (property === null || !field.expect("=")) return null;
    const value = field.propertyValue();
    if (value === null) return null;
    properties.set(`${name}.${property}`, value);
  }
  return { method, result, properties };
}

/**
 * The authserv-id and results of one Authentication-Results value, or null when it doesn't follow RFC 8601.
 * A trailing ";" is accepted. "none" alone (no results) gives an empty list.
 */
export function parseAuthenticationResults(value: string): { authservId: string; results: AuthResult[] } | null {
  const field = new FieldReader(value.toLowerCase());
  if (!field.skipSpaceAndComments()) return null;
  const authservId = field.value();
  if (authservId === null) return null;
  if (field.peek() !== undefined && /[0-9]/.test(field.peek()!) && field.digits() === null) return null;
  if (field.atEnd()) return null;
  const results: AuthResult[] = [];
  while (!field.atEnd()) {
    if (!field.expect(";")) return null;
    if (field.atEnd()) break;
    const result = readResult(field);
    if (result === null) return null;
    results.push(result);
  }
  const noResult = results.length === 1 && results[0]!.method === "none";
  return { authservId, results: noResult ? [] : results };
}

/**
 * True only when Cloudflare's Authentication-Results field reports DMARC pass for exactly `domain`.
 *
 * `topmostField` must be the first Authentication-Results field of the raw message (see firstHeaderField). When it
 * is missing, doesn't parse, or names another authserv-id, Cloudflare's result counts as unavailable. Every DMARC
 * result in it, whatever its method version, must pass for `domain`.
 */
export function dmarcPassedFor(topmostField: string | null, domain: string): boolean {
  if (!topmostField || !domain) return false;
  const parsed = parseAuthenticationResults(topmostField);
  if (!parsed || parsed.authservId !== CLOUDFLARE_AUTHSERV_ID) return false;
  const expectedDomain = domain.toLowerCase();
  const dmarc = parsed.results.filter((result) => result.method === "dmarc");
  return dmarc.length > 0 && dmarc.every((result) => result.result === "pass" && result.properties.get("header.from") === expectedDomain);
}

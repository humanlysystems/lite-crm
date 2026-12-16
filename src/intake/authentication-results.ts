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
  // RFC 5322's obsolete syntax allows space before the colon, so "Name :" counts as the same field.
  const fieldName = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \t]*:`, "i");
  for (const line of headerBlock.replace(/\r?\n(?=[ \t])/g, "").split(/\r?\n/)) {
    const found = fieldName.exec(line);
    if (found) return line.slice(found[0].length).trim();
  }
  return null;
}

/** One result in an Authentication-Results field: its method, result and properties ("header.from" and so on). */
interface AuthResult {
  method: string;
  result: string;
  properties: Map<string, string>;
}

/** Characters RFC 2045 leaves out of a token. */
const TOKEN_SPECIALS = new Set([..."()<>@,;:\\\"/[]?="]);

/** RFC 5322 atext, the characters of a dot-atom local part. */
const ATEXT = /[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]/;

/**
 * Characters of an unquoted property value that is neither a token nor an address. Cloudflare writes signature
 * fragments (header.b=Ab+c/D=) and IPv6 addresses (smtp.remote-ip=2001:db8::1) this way.
 */
const LOOSE_VALUE = /[A-Za-z0-9!#$%&'*+/=?^_`{|}~.:[\]-]/;

/** The domain of an address: two or more dot-separated labels of letters, digits and inner hyphens (RFC 6376 3.5). */
const ADDRESS_DOMAIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

/**
 * A reader for one Authentication-Results value, following the RFC 8601 grammar. Read methods return null when the
 * text at the cursor doesn't match, and the caller then treats the whole field as unreadable. After each read the
 * reader skips space and comments, and `spaced` says whether it skipped any, since the grammar requires a separator
 * before a version, a reason and each property.
 */
class FieldReader {
  private position = 0;
  spaced = false;

  constructor(private readonly text: string) {}

  atEnd(): boolean {
    return this.position >= this.text.length;
  }

  peek(): string | undefined {
    return this.text[this.position];
  }

  mark(): { position: number; spaced: boolean } {
    return { position: this.position, spaced: this.spaced };
  }

  reset(mark: { position: number; spaced: boolean }): void {
    this.position = mark.position;
    this.spaced = mark.spaced;
  }

  /** Skips whitespace and (nested) comments. False when a comment is left open or a stray ")" appears. */
  skipSpaceAndComments(): boolean {
    const start = this.position;
    let depth = 0;
    while (this.position < this.text.length) {
      const char = this.text[this.position]!;
      if (depth > 0 && char === "\\") this.position += 2;
      else if (char === "(") { depth++; this.position++; }
      else if (char === ")") { if (depth === 0) return false; depth--; this.position++; }
      else if (depth > 0 || char === " " || char === "\t") this.position++;
      else break;
    }
    this.spaced = this.position > start;
    return depth === 0;
  }

  /** Consumes `char` and the space after it. */
  expect(char: string): boolean {
    if (this.peek() !== char) return false;
    this.position++;
    return this.skipSpaceAndComments();
  }

  /** Text matching `pattern` (anchored at the cursor), with the space after it. */
  private match(pattern: RegExp): string | null {
    const found = pattern.exec(this.text.slice(this.position));
    if (!found) return null;
    this.position += found[0].length;
    return this.skipSpaceAndComments() ? found[0] : null;
  }

  /** An RFC 5321 Ldh-str keyword (letters, digits and hyphens, ending in a letter or digit), lowercased. */
  keyword(): string | null {
    return this.match(/^[A-Za-z0-9-]*[A-Za-z0-9]/)?.toLowerCase() ?? null;
  }

  digits(): string | null {
    return this.match(/^[0-9]+/);
  }

  /** A quoted string at the cursor, unescaped, without the space after it; null when it isn't closed. */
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

  /** A run of characters matching `allowed`, possibly empty, without the space after it. */
  private run(allowed: (char: string) => boolean): string {
    const start = this.position;
    while (this.position < this.text.length && allowed(this.text[this.position]!)) this.position++;
    return this.text.slice(start, this.position);
  }

  /** An RFC 2045 value (a token or a quoted string, which may be empty), with the space after it. */
  value(): string | null {
    const out = this.peek() === '"' ? this.quoted() : this.run((char) => char > " " && char !== "\x7f" && !TOKEN_SPECIALS.has(char)) || null;
    return out !== null && this.skipSpaceAndComments() ? out : null;
  }

  /**
   * An RFC 5322 local part: words (atoms, which may hold UTF-8 as RFC 6532 allows, or quoted strings) joined by
   * dots, with space or comments allowed around each word. Empty when "@" comes first; null when there is none.
   */
  private localPart(): string | null {
    const words: string[] = [];
    for (;;) {
      const word = this.peek() === '"' ? this.quoted() : this.run((char) => ATEXT.test(char) || char > "\x7f") || null;
      if (word === null) return words.length === 0 && this.peek() === "@" ? "" : null;
      words.push(word);
      if (!this.skipSpaceAndComments()) return null;
      if (this.peek() !== ".") return words.join(".");
      this.position++;
      if (!this.skipSpaceAndComments()) return null;
    }
  }

  /**
   * An RFC 8601 pvalue: an address or domain ([[local-part] "@"] domain-name, with space or comments allowed around
   * the local part but not after the "@"), or a value. An unquoted value may also hold the characters in LOOSE_VALUE.
   * Quoted local parts keep their text, so "sam"@acme.example reads as sam@acme.example.
   */
  propertyValue(): string | null {
    const start = this.mark();
    const local = this.localPart();
    if (local !== null && this.peek() === "@") {
      this.position++;
      const domain = this.run((char) => /[A-Za-z0-9.-]/.test(char));
      return ADDRESS_DOMAIN.test(domain) && this.skipSpaceAndComments() ? `${local}@${domain}` : null;
    }
    this.reset(start);
    const value = this.peek() === '"' ? this.quoted() : this.run((char) => LOOSE_VALUE.test(char) && char !== "@") || null;
    return value !== null && this.skipSpaceAndComments() ? value : null;
  }
}

/** One resinfo after its ";": method[/version]=result, an optional reason, then any properties. */
function readResult(field: FieldReader): AuthResult | null {
  const method = field.keyword();
  if (method === null) return null;
  if (field.peek() === "/" && (!field.expect("/") || field.digits() === null)) return null;
  if (!field.expect("=")) return null;
  const result = field.keyword();
  if (result === null) return null;
  const properties = new Map<string, string>();
  let first = true;
  while (!field.atEnd() && field.peek() !== ";") {
    if (!field.spaced) return null;
    const name = field.keyword();
    if (name === null) return null;
    if (first && name === "reason" && field.peek() === "=") {
      if (!field.expect("=") || field.value() === null) return null;
      first = false;
      continue;
    }
    first = false;
    if (!field.expect(".")) return null;
    const property = field.keyword();
    if (property === null || !field.expect("=")) return null;
    const value = field.propertyValue();
    const key = `${name}.${property}`;
    // A repeated property could make two readings of one result; neither is trusted.
    if (value === null || properties.has(key)) return null;
    properties.set(key, value);
  }
  return { method, result, properties };
}

/**
 * The authserv-id and results of one Authentication-Results value, or null when it doesn't follow RFC 8601.
 * The no-result form ("; none") gives an empty list. Values keep their case; identifiers are lowercased.
 */
export function parseAuthenticationResults(value: string): { authservId: string; results: AuthResult[] } | null {
  const field = new FieldReader(value);
  if (!field.skipSpaceAndComments()) return null;
  const authservId = field.value()?.toLowerCase();
  if (authservId === undefined) return null;
  if (field.peek() !== undefined && /[0-9]/.test(field.peek()!) && (!field.spaced || field.digits() === null)) return null;
  const noResult = field.mark();
  if (field.expect(";") && field.keyword() === "none" && field.atEnd()) return { authservId, results: [] };
  field.reset(noResult);
  const results: AuthResult[] = [];
  do {
    if (!field.expect(";")) return null;
    const result = readResult(field);
    if (result === null) return null;
    results.push(result);
  } while (!field.atEnd());
  return { authservId, results };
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
  return dmarc.length > 0 && dmarc.every((result) => result.result === "pass" && result.properties.get("header.from")?.toLowerCase() === expectedDomain);
}

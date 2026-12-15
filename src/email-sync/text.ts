import { htmlToText } from "../intake/email-intake";

/** One person in a From, To or Cc header. The address is lowercase. */
export interface MailPerson {
  address: string;
  name: string;
}

/** The most text kept from one email, as for email to lead. */
export const MAX_SYNCED_TEXT = 20_000;

const ADDRESS = /[^\s<>"',;()]+@[^\s<>"',;()]+\.[^\s<>"',;()]+/;

/**
 * Splits a header such as `"Hunt, Nora" <nora@riverbendauto.example>, owen@riverbendauto.example` into people.
 * Commas inside quotes belong to a name, not between people.
 */
export function parseAddressList(header: string): MailPerson[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  for (const ch of header) {
    if (ch === '"') quoted = !quoted;
    if (ch === "," && !quoted) {
      parts.push(current);
      current = "";
    } else current += ch;
  }
  parts.push(current);
  return parts.flatMap((part) => {
    const address = part.match(ADDRESS)?.[0]?.toLowerCase();
    if (!address) return [];
    const name = part.replace(/<[^>]*>/, "").replace(ADDRESS, "").replace(/["']/g, "").trim();
    return [{ address, name }];
  });
}

// Lines that start the quoted earlier message in a reply: "On Mon, 14 Dec 2026, Nora Hunt <…> wrote:", Outlook's
// "-----Original Message-----", and Outlook's header block that starts with "From:" after a rule or a blank line.
const QUOTE_STARTS = [/^On .{4,200} wrote:\s*$/, /^-{2,}\s*Original Message\s*-{2,}/i, /^_{10,}\s*$/, /^From: .+$/];

/**
 * The new part of a reply: everything before the quoted earlier message, with ">" lines dropped. Falls back to the
 * whole text when trimming would leave nothing, so a forwarded email still has its content.
 */
export function trimQuoted(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    // "From:" only counts as a quote start after a blank line, so a first line that says "From: …" stays.
    if (QUOTE_STARTS.some((start) => start.test(trimmed)) && (!trimmed.startsWith("From:") || lines[index - 1]?.trim() === "")) break;
    if (trimmed.startsWith(">")) continue;
    kept.push(line);
  }
  const result = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return (result || text.trim()).slice(0, MAX_SYNCED_TEXT);
}

/** Plain text when the email has it, else its HTML made readable; then quotes trimmed. */
export function syncedText(plain: string | null, html: string | null): string {
  return trimQuoted(plain?.trim() ? plain : htmlToText(html ?? ""));
}

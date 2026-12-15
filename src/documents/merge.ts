// Merge fields for document templates (design §8). Exactly the design's list: anything else in {{ }} is
// "unknown" and, like an empty field, stays in the draft as {{…}} for the sender to fill by hand. Send is
// blocked while any is left, and the preview highlights them.

export const MERGE_FIELDS = [
  "company.legal_name",
  "company.address",
  "client.company",
  "client.contact_name",
  "client.address",
  "deal.name",
  "deal.amount",
  "deal.products",
  "poc.start",
  "poc.end",
  "today",
  "valid_until",
  "sender.name",
] as const;

export type MergeField = (typeof MERGE_FIELDS)[number];
export type MergeValues = Partial<Record<MergeField, string>>;

/** `{{ name }}`, spaces allowed inside the braces. The name is letters, digits, dots and underscores. */
export const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g;

export const isMergeField = (name: string): name is MergeField => (MERGE_FIELDS as readonly string[]).includes(name);

/**
 * Fields whose value is a block of Markdown we build ourselves (the price table, src/documents/price-table.ts),
 * not a line of text. One fills only when it sits on a line of its own; anywhere else it stays, blocking Send.
 */
const BLOCK_FIELDS: readonly MergeField[] = ["deal.products"];
export const isBlockField = (name: string) => (BLOCK_FIELDS as readonly string[]).includes(name);

/** A line holding nothing but one {{field}}. */
const PLACEHOLDER_LINE = /^[ \t]*\{\{\s*([A-Za-z0-9_.]+)\s*\}\}[ \t\r]*$/gm;

/**
 * Backslash-escapes the characters our Markdown subset treats as syntax (src/legal/markdown.ts), so a value
 * such as a company name can never turn into bold text, a heading or a link in the signed document. Braces too:
 * a value like "{{deal.name}}" must not read as a field still to fill (it would block Send) or be marked as one;
 * the renderer shows them as plain braces.
 */
export function escapeMarkdownValue(value: string): string {
  return value.replace(/[\\*[\]#_`{}-]/g, (ch) => `\\${ch}`).replace(/\r?\n/g, " ");
}

/**
 * Fills every known field that has a value. Unknown and empty fields are left as they are. A block field's value
 * goes in as it is: its cells were escaped when the table was built, and its line breaks are the table's rows.
 */
export function fillMergeFields(body: string, values: MergeValues): string {
  const withBlocks = body.replace(PLACEHOLDER_LINE, (whole, name: string) => (isBlockField(name) && values[name as MergeField]?.trim()) || whole);
  return withBlocks.replace(PLACEHOLDER, (whole, name: string) => {
    const value = isMergeField(name) && !isBlockField(name) ? values[name]?.trim() : undefined;
    return value ? escapeMarkdownValue(value) : whole;
  });
}

/** Every {{…}} still in the text, once each, in order: these block Send. */
export function remainingPlaceholders(body: string): string[] {
  return [...new Set([...body.matchAll(PLACEHOLDER)].map((m) => m[1]!))];
}

/** Wraps each {{…}} in already-rendered, already-escaped HTML in <mark>, for the preview. */
export function markPlaceholders(html: string): string {
  return html.replace(PLACEHOLDER, (whole) => `<mark>${whole}</mark>`);
}

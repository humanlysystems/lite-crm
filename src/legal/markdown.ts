/**
 * A deliberately small Markdown subset for the Admin's own legal text: "## " / "### " headings, paragraphs,
 * "- " or "* " lists, **bold**, *italic*, and [links](https://… or mailto:…). Everything is HTML-escaped
 * first, so nothing the Admin types can become markup beyond this list: no raw HTML, no images, no scripts.
 */
function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** Characters a backslash makes literal. Merge values (src/documents/merge.ts) are escaped with these. */
const ESCAPABLE = /\\([\\*[\]#_`{}-])/g;
/**
 * An escaped brace comes back as an HTML entity, not "{": the document preview marks every "{{field}}" left in the
 * rendered HTML (merge.ts markPlaceholders), and a filled-in value that only looks like one must not be marked.
 */
const LITERAL_HTML: Record<string, string> = { "{": "&#123;", "}": "&#125;" };
const LITERAL = (n: number) => `\u0000${n}\u0000`;

function inline(escaped: string): string {
  // Escaped characters step aside as placeholders, so no rule below can see them, and come back as text.
  const literals: string[] = [];
  const shielded = escaped.replace(ESCAPABLE, (_, ch: string) => LITERAL(literals.push(ch) - 1));
  return shielded
    .replace(/\[([^\]]+)\]\(((?:https:\/\/|mailto:)[^\s)]+)\)/g, '<a href="$2" rel="noopener">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
    .replace(/\u0000(\d+)\u0000/g, (_, i: string) => {
      const ch = literals[Number(i)]!;
      return LITERAL_HTML[ch] ?? ch;
    });
}

const LIST_ITEM = /^\s*[-*]\s+/;

/** "## Terms" → <h2>; null when the line isn't a heading. "\# x" stays text: the backslash stops the pattern. */
function headingHtml(line: string): string | null {
  const heading = line.trim().match(/^(#{1,3})\s+(.+)$/);
  if (!heading) return null;
  // The page title is the only h1; Admin headings start at h2.
  const level = Math.max(2, heading[1]!.length);
  return `<h${level}>${inline(escapeHtml(heading[2]!.trim()))}</h${level}>`;
}

export interface MarkdownOptions {
  /**
   * Documents: every nonempty ordinary line is its own paragraph, as the mock's docBody renders it (M:1545-1546),
   * so lines written one under another keep the paper's paragraph spacing. Legal pages join such lines with <br>.
   */
  eachLineAParagraph?: boolean;
}

/**
 * One blank-line-delimited block. A heading line is a heading wherever it sits, even with body text right under
 * it (M:1546); consecutive "- " lines are one list; other lines form paragraphs.
 */
function renderBlock(lines: string[], options: MarkdownOptions): string[] {
  const html: string[] = [];
  let paragraph: string[] = [];
  let listItems: string[] = [];
  const flushParagraph = () => {
    if (paragraph.length > 0) html.push(`<p>${paragraph.map((l) => inline(escapeHtml(l))).join("<br>")}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (listItems.length > 0) html.push(`<ul>${listItems.map((l) => `<li>${inline(escapeHtml(l.replace(LIST_ITEM, "")))}</li>`).join("")}</ul>`);
    listItems = [];
  };
  for (const line of lines) {
    if (!line.trim()) continue;
    const heading = headingHtml(line);
    if (heading) {
      flushParagraph();
      flushList();
      html.push(heading);
    } else if (LIST_ITEM.test(line)) {
      flushParagraph();
      listItems.push(line);
    } else {
      flushList();
      paragraph.push(line.trim());
      if (options.eachLineAParagraph) flushParagraph();
    }
  }
  flushParagraph();
  flushList();
  return html;
}

export function renderMarkdown(source: string, options: MarkdownOptions = {}): string {
  // NUL is the placeholder marker in inline(); it has no business in text anyway.
  const blocks = source.replace(/\u0000/g, "").replace(/\r\n?/g, "\n").split(/\n{2,}/);
  return blocks
    .map((block) => block.trim())
    .filter(Boolean)
    .flatMap((block) => renderBlock(block.split("\n"), options))
    .join("\n");
}

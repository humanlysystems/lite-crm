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
  /** Documents: lines starting with "|" are a price table (priceTableHtml). Legal pages have no tables. */
  tables?: boolean;
}

const TABLE_LINE = /^\s*\|/;
const DELIMITER_CELL = /^:?-{3,}:?$/;

/** A row's cells: split on "|" that no backslash escapes, without the outer pipes. */
function tableCells(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  const text = line.trim().replace(/^\|/, "");
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) cell += ch + text[++i];
    else if (ch === "|") {
      cells.push(cell.trim());
      cell = "";
    } else cell += ch;
  }
  if (cell.trim()) cells.push(cell.trim());
  return cells;
}

const isDelimiterRow = (cells: string[]) => cells.length > 0 && cells.every((c) => DELIMITER_CELL.test(c));
/** "\\|" keeps a pipe inside a cell; outside tables a pipe is plain text and needs no escape. */
const cellHtml = (cell: string) => inline(escapeHtml(cell.replace(/\\\|/g, "|")));

/**
 * The price table that {{deal.products}} fills in (src/documents/price-table.ts), drawn like the invoice paper's
 * table and sums. A header row, a delimiter row ("---:" right-aligns the column), the lines, then optionally a
 * second delimiter row and the totals as label | amount pairs, the last one being the total. Returns null when
 * the lines aren't a table, so they render as ordinary text.
 */
function priceTableHtml(lines: string[]): string | null {
  const rows = lines.map(tableCells);
  const [header, delimiter, ...rest] = rows;
  if (!header || !delimiter || !isDelimiterRow(delimiter)) return null;
  const align = (i: number) => (delimiter[i]?.endsWith(":") ? ' class="r"' : "");
  const split = rest.findIndex(isDelimiterRow);
  const body = split === -1 ? rest : rest.slice(0, split);
  const sums = split === -1 ? [] : rest.slice(split + 1);
  const row = (cells: string[], tag: "th" | "td") => `<tr>${header.map((_, i) => `<${tag}${align(i)}>${cellHtml(cells[i] ?? "")}</${tag}>`).join("")}</tr>`;
  const table = `<table><thead>${row(header, "th")}</thead><tbody>${body.map((cells) => row(cells, "td")).join("")}</tbody></table>`;
  const sumCells = sums
    .map(([label = "", amount = ""], i) => {
      const total = i === sums.length - 1 ? "tot" : "";
      return `<span class="${total || "muted"}">${cellHtml(label)}</span><span class="${total ? "tot r" : "r"}">${cellHtml(amount)}</span>`;
    })
    .join("");
  const sumsHtml = sums.length ? `<div class="sums" aria-label="Totals">${sumCells}</div>` : "";
  return `<div class="price-table" role="group" aria-label="Price table">${table}${sumsHtml}</div>`;
}

/**
 * One blank-line-delimited block. A heading line is a heading wherever it sits, even with body text right under
 * it (M:1546); consecutive "- " lines are one list; other lines form paragraphs.
 */
function renderBlock(lines: string[], options: MarkdownOptions): string[] {
  const html: string[] = [];
  let paragraph: string[] = [];
  let listItems: string[] = [];
  let tableLines: string[] = [];
  const flushParagraph = () => {
    if (paragraph.length > 0) html.push(`<p>${paragraph.map((l) => inline(escapeHtml(l))).join("<br>")}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (listItems.length > 0) html.push(`<ul>${listItems.map((l) => `<li>${inline(escapeHtml(l.replace(LIST_ITEM, "")))}</li>`).join("")}</ul>`);
    listItems = [];
  };
  const flushTable = () => {
    if (tableLines.length === 0) return;
    const table = priceTableHtml(tableLines);
    if (table) html.push(table);
    else for (const l of tableLines) html.push(`<p>${inline(escapeHtml(l.trim()))}</p>`);
    tableLines = [];
  };
  for (const line of lines) {
    if (!line.trim()) continue;
    if (options.tables && TABLE_LINE.test(line)) {
      flushParagraph();
      flushList();
      tableLines.push(line);
      continue;
    }
    flushTable();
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
  flushTable();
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

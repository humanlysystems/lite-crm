/**
 * RFC 4180 CSV: comma-separated, fields optionally in double quotes, "" for a quote inside quotes, CRLF or LF
 * line ends, a UTF-8 BOM at the start ignored. Also accepts semicolons when the header row has more of them
 * than commas (European Excel exports).
 */
/** Thrown by parseCsv when a row has more cells than `maxColumns`. */
export class CsvTooWideError extends Error {}

export function parseCsv(input: string, options: { keepBlankRows?: boolean; maxColumns?: number } = {}): string[][] {
  const maxColumns = options.maxColumns ?? Number.POSITIVE_INFINITY;
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const lineEnd = text.search(/\r?\n/);
  const firstLine = lineEnd === -1 ? text : text.slice(0, lineEnd);
  const delimiter = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === delimiter) {
      row.push(field);
      field = "";
      // Checked as cells arrive: a line of nothing but commas would otherwise be millions of empty cells.
      if (row.length >= maxColumns) throw new CsvTooWideError();
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  // Blank lines (often a trailing one) aren't rows. The importer keeps them so its line numbers match the file.
  return options.keepBlankRows ? rows : rows.filter((r) => r.some((cell) => cell.trim() !== ""));
}

/**
 * A cell a spreadsheet would run as a formula (=, +, -, @, or a leading tab or carriage return) gets a leading
 * apostrophe, so an exported "=HYPERLINK(...)" typed into a lead form stays text (OWASP CSV injection).
 */
export function safeCell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  const guarded = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded;
}

/** CRLF lines with a UTF-8 BOM, so Excel opens accents and non-Latin names correctly. */
export function toCsv(header: string[], rows: unknown[][]): string {
  return `﻿${[header, ...rows].map((r) => r.map(safeCell).join(",")).join("\r\n")}\r\n`;
}

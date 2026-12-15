import { AppError } from "../lib/errors";

/** Files on a lead (mock user-asks, frames 1 and 1b): the types accepted, how each is served, and the limits. */

export const LEAD_FILE_MAX_BYTES = 10 * 1024 * 1024;
export const LEAD_FILES_PER_LEAD = 100;
const NAME_MAX_CHARS = 180;

interface FileKind {
  /** The extensions a file of this kind may carry, lower case, with the dot. */
  extensions: string[];
  contentType: string;
  /** Opens in a browser tab. The rest download, since a browser can't show them. */
  viewable: boolean;
  /** The bytes a real file of this kind starts with; null for text, which is checked by decoding instead. */
  magic: number[] | null;
}

const ZIP = [0x50, 0x4b, 0x03, 0x04];
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

export const LEAD_FILE_KINDS = {
  pdf: { extensions: [".pdf"], contentType: "application/pdf", viewable: true, magic: [0x25, 0x50, 0x44, 0x46, 0x2d] },
  png: { extensions: [".png"], contentType: "image/png", viewable: true, magic: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  jpeg: { extensions: [".jpg", ".jpeg"], contentType: "image/jpeg", viewable: true, magic: [0xff, 0xd8, 0xff] },
  txt: { extensions: [".txt"], contentType: "text/plain; charset=utf-8", viewable: true, magic: null },
  csv: { extensions: [".csv"], contentType: "text/csv; charset=utf-8", viewable: false, magic: null },
  docx: { extensions: [".docx"], contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", viewable: false, magic: ZIP },
  xlsx: { extensions: [".xlsx"], contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", viewable: false, magic: ZIP },
  pptx: { extensions: [".pptx"], contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", viewable: false, magic: ZIP },
  doc: { extensions: [".doc"], contentType: "application/msword", viewable: false, magic: OLE },
  xls: { extensions: [".xls"], contentType: "application/vnd.ms-excel", viewable: false, magic: OLE },
  ppt: { extensions: [".ppt"], contentType: "application/vnd.ms-powerpoint", viewable: false, magic: OLE },
} satisfies Record<string, FileKind>;

export type LeadFileKind = keyof typeof LEAD_FILE_KINDS;

const UNSUPPORTED = "Upload a PDF, Word, Excel, PowerPoint, text, CSV, PNG or JPEG file.";

export const fileTooLarge = () => new AppError(413, "file_too_large", "Files can be up to 10 MB.");

/**
 * A file name as stored and shown: no path, no control characters, at most 180 characters with its extension kept.
 * Throws when nothing is left.
 */
export function cleanFileName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  const name = base.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
  if (name === "" || name === "." || name === "..") throw new AppError(400, "bad_file_name", "This file has no name.");
  if (name.length <= NAME_MAX_CHARS) return name;
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 && name.length - dot <= 6 ? name.slice(dot) : "";
  return name.slice(0, NAME_MAX_CHARS - extension.length) + extension;
}

const startsWith = (bytes: Uint8Array, magic: number[]) => bytes.length >= magic.length && magic.every((b, i) => bytes[i] === b);

function isPlainText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * The kind of an uploaded file, from its extension and checked against its bytes, so a renamed page or script is
 * refused rather than served back under a type it isn't. Office files are only checked as ZIP or OLE containers:
 * they are always served as downloads, never opened in the app's origin.
 */
export function leadFileKind(name: string, bytes: Uint8Array): LeadFileKind {
  const extension = name.slice(name.lastIndexOf(".")).toLowerCase();
  const entry = (Object.entries(LEAD_FILE_KINDS) as [LeadFileKind, FileKind][]).find(([, kind]) => kind.extensions.includes(extension));
  if (!entry) throw new AppError(400, "bad_file_type", UNSUPPORTED);
  const [id, kind] = entry;
  const matches = kind.magic ? startsWith(bytes, kind.magic) : isPlainText(bytes);
  if (!matches) throw new AppError(400, "bad_file_type", `This file isn't a real ${extension.slice(1).toUpperCase()} file. ${UNSUPPORTED}`);
  return id;
}

/** Content-Disposition with an ASCII fallback name and the real one in UTF-8 (RFC 6266). */
function disposition(type: "inline" | "attachment", name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * Response headers for a file. Viewing opens it in a tab only for kinds a browser shows; everything else, and every
 * download, is an attachment. Images and text are sandboxed with no script or framing; a PDF gets no CSP, because
 * Chrome's PDF viewer refuses to load under `sandbox`, and a PDF's own scripts don't run with the app's origin.
 */
export function leadFileHeaders(kind: LeadFileKind, name: string, size: number, download: boolean): Record<string, string> {
  const spec = LEAD_FILE_KINDS[kind];
  const inline = spec.viewable && !download;
  const headers: Record<string, string> = {
    "Content-Type": spec.contentType,
    "Content-Length": String(size),
    "Content-Disposition": disposition(inline ? "inline" : "attachment", name),
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  };
  if (kind !== "pdf") headers["Content-Security-Policy"] = "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'";
  return headers;
}

export interface LeadFileRow {
  id: string;
  lead_id: string;
  name: string;
  kind: LeadFileKind;
  size: number;
  r2_key: string;
  created_at: string;
  created_by: string | null;
  created_by_name: string | null;
}

export const LEAD_FILE_SELECT = `SELECT f.*, u.name AS created_by_name FROM lead_files f LEFT JOIN users u ON u.id = f.created_by`;

export function leadFileJson(row: LeadFileRow) {
  return {
    id: row.id,
    name: row.name,
    size: row.size,
    viewable: LEAD_FILE_KINDS[row.kind]?.viewable ?? false,
    createdAt: row.created_at,
    createdBy: row.created_by ? { id: row.created_by, name: row.created_by_name ?? "" } : null,
  };
}

export async function listLeadFiles(db: D1Database, leadId: string) {
  const { results } = await db.prepare(`${LEAD_FILE_SELECT} WHERE f.lead_id = ? ORDER BY f.created_at DESC`).bind(leadId).all<LeadFileRow>();
  return results.map(leadFileJson);
}

import type { ReactNode } from "react";
import { signedWhen } from "../../lib/format";

// The document as the mock's .paper shows it (mocks/app-logo.html renderDoc ~1565-1569 and sigBlock ~1549):
// the text the Worker rendered, then one signature column per signer. Sent copies use `.final`, which drops
// the field highlights: they are only a sender's preview aid.

/** One signer's column under the text. */
export interface SignatureColumn {
  key: string;
  name: string;
  /** Printed after the name, as the mock's "Halima Rahman, Head of Risk". Empty when unknown. */
  jobTitle: string;
  /** Ours (a user who countersigns) prints "For the Supplier"; the client's people "For the Customer". */
  ours: boolean;
  typedName: string | null;
  signedAt: string | null;
}

function SignatureLine({ typedName }: { typedName: string | null }) {
  if (typedName) {
    return (
      <div className="typed" style={{ margin: "0 0 4px" }}>
        {typedName}
      </div>
    );
  }
  return <div style={{ height: 44, borderBottom: "1px solid var(--line-strong)", marginBottom: 4 }} />;
}

/** Mock sigBlock: two columns For the Customer / For the Supplier, the seal beside the supplier once applied. */
export function SignatureBlock({ columns, sealImage }: { columns: SignatureColumn[]; sealImage: string | null }) {
  if (columns.length === 0) return null;
  const sealColumn = sealImage ? columns.find((c) => c.ours && c.signedAt) : undefined;
  return (
    <div className="parties" style={{ marginTop: 32, alignItems: "end" }}>
      {columns.map((c) => (
        <div key={c.key} style={c === sealColumn ? { position: "relative" } : undefined}>
          <div className="lbl">{c.ours ? "For the Supplier" : "For the Customer"}</div>
          <SignatureLine typedName={c.signedAt ? c.typedName || c.name : null} />
          <b>{c.name}</b>
          {c.jobTitle ? `, ${c.jobTitle}` : ""}
          <br />
          <span className="faint">{c.signedAt ? `Signed ${signedWhen(c.signedAt)}` : "Not signed yet"}</span>
          {c === sealColumn && sealImage && <img className="seal" src={sealImage} alt="Company seal" style={{ position: "absolute", right: -6, top: -34, width: 96, height: 96 }} />}
        </div>
      ))}
    </div>
  );
}

interface PaperProps {
  /** Escaped HTML from the Worker (src/documents/render.ts paperBodyHtml): headings, paragraphs, lists, marks. */
  bodyHtml: string;
  final: boolean;
  watermark?: string;
  columns: SignatureColumn[];
  sealImage: string | null;
  footer?: ReactNode;
}

export function DocumentPaper({ bodyHtml, final, watermark, columns, sealImage, footer }: PaperProps) {
  return (
    <article className={`paper${final ? " final" : ""}`} aria-label="Document">
      {watermark && <div className="watermark">{watermark}</div>}
      {/* biome-ignore lint/security/noDangerouslySetInnerHtml: rendered by the Worker's Markdown subset, which escapes everything first; the only added markup is <mark>. */}
      <div className="doc-body" dangerouslySetInnerHTML={{ __html: bodyHtml }} />
      <SignatureBlock columns={columns} sealImage={sealImage} />
      {footer}
    </article>
  );
}

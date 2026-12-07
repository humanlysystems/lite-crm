import { useState } from "react";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import { Link, navigate } from "../../lib/router";
import { canWriteInvoices, type Me } from "../../lib/types";
import { useLoad } from "../../lib/use-load";
import { seriesColor, shortDay, tint } from "./charts/common";
import { DocLine, EVENT_KINDS, EVENT_LABEL, EVENT_SHAPE, type EventKind, Lollipop } from "./charts/DocumentCharts";
import type { DocumentDays } from "./ReportsView";
import { ReportState } from "./ReportState";
import { SideScroll } from "./charts/SideScroll";

interface LatestDocument {
  id: string;
  title: string;
  status: string;
  subjectName: string;
  sentAt: string;
  completedAt: string | null;
  declinedAt: string | null;
  lastRemindedAt: string | null;
  signers: number;
  signed: number;
}
interface Documents {
  perDay: ({ day: string } & Record<EventKind, number>)[];
  summary: { sent: number; signed: number; waiting: number; medianDaysToSign: number | null };
  latest: LatestDocument[];
}

const DAY_MS = 86_400_000;
const day = (iso: string) => shortDay(iso.slice(0, 10));
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const dayCount = (ms: number) => {
  const days = Math.round((ms / DAY_MS) * 10) / 10;
  return `${days} ${days === 1 ? "day" : "days"}`;
};

/** Reports › Documents: signing events per day, then the latest documents with their state and next action. */
export function DocumentsTab({ days, me }: { days: DocumentDays; me: Me }) {
  const { data, error, reload } = useLoad(() => api<Documents>("GET", `/api/reports/documents?days=${days}`), [days]);
  if (!data || error) return <ReportState error={error} />;
  const s = data.summary;
  const summary = [`${s.sent} sent`, `${s.signed} signed`, `${s.waiting} waiting`, s.medianDaysToSign === null ? "" : `median ${s.medianDaysToSign} days to sign`].filter(Boolean).join(" · ");
  const now = Date.now();
  // All cards share one axis: from the day before the oldest was sent, to today.
  const axisStart = Math.min(now, ...data.latest.map((d) => Date.parse(d.sentAt))) - DAY_MS;
  const fraction = (t: number) => (t - axisStart) / Math.max(now - axisStart, 1);
  return (
    <div className="dash">
      <div className="tile s12">
        <h4>
          Signing timeline
          <span className="right legend shapes">
            {EVENT_KINDS.map((k, i) => (
              <span key={k} style={tint(seriesColor(i))}>
                {EVENT_SHAPE[k]} <b>{EVENT_LABEL[k]}</b>
              </span>
            ))}
          </span>
        </h4>
        <p className="sub">{summary}.</p>
        <SideScroll label="Signing timeline" minWidth={720} startAtEnd>
          <Lollipop days={data.perDay} />
        </SideScroll>
      </div>
      {data.latest.map((d) => (
        <DocumentCard key={d.id} doc={d} canSend={canWriteInvoices(me.user)} onReminded={reload} axis={{ fraction, start: day(new Date(axisStart).toISOString()), end: day(new Date(now).toISOString()) }} />
      ))}
    </div>
  );
}

/** A card's state: its label, color, the time it took or has waited, and what the second line says. */
function cardState(doc: LatestDocument, now: number) {
  const sent = `sent ${day(doc.sentAt)}`;
  if (doc.status === "completed" && doc.completedAt)
    return { label: "Signed", color: "var(--c3)", end: Date.parse(doc.completedAt), took: dayCount(Date.parse(doc.completedAt) - Date.parse(doc.sentAt)), line: `${sent}, signed ${day(doc.completedAt)}` };
  if (doc.status === "declined" && doc.declinedAt)
    return { label: "Declined", color: "var(--bad)", end: Date.parse(doc.declinedAt), took: dayCount(Date.parse(doc.declinedAt) - Date.parse(doc.sentAt)), line: `${sent}, declined ${day(doc.declinedAt)}` };
  if (doc.status === "sent" || doc.status === "partially_signed") {
    const waited = Math.max(0, Math.floor((now - Date.parse(doc.sentAt)) / DAY_MS));
    return { label: `Waiting ${plural(waited, "day")}`, color: "var(--warn)", end: now, took: plural(waited, "day"), line: doc.lastRemindedAt ? `${sent}, reminded ${day(doc.lastRemindedAt)}` : sent };
  }
  const label = doc.status === "draft" ? "Draft" : doc.status === "voided" ? "Voided" : doc.status === "expired" ? "Expired" : "Closed";
  return { label, color: "var(--ink-3)", end: now, took: "–", line: sent };
}

function DocumentCard({ doc, canSend, onReminded, axis }: { doc: LatestDocument; canSend: boolean; onReminded: () => Promise<void>; axis: { fraction: (t: number) => number; start: string; end: string } }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const state = cardState(doc, Date.now());
  const waiting = doc.status === "sent" || doc.status === "partially_signed";
  const remind = async () => {
    setBusy(true);
    setNote("");
    try {
      await api("POST", `/api/documents/${doc.id}/remind`, {});
      setNote("Reminder sent.");
      await onReminded();
    } catch (e) {
      setNote(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  // A declined document becomes a draft again; the editor opens so the sender can change it before sending.
  const sendAgain = async () => {
    setBusy(true);
    setNote("");
    try {
      await api("POST", `/api/documents/${doc.id}/send-again`, {});
      navigate(`/documents/${doc.id}`);
    } catch (e) {
      setNote(errorMessage(e));
      setBusy(false);
    }
  };
  return (
    <div className="s4 doc" style={tint(state.color)}>
      <div className="top">
        <span className="state">{state.label}</span>
        <b title={doc.title}>{doc.title}</b>
        <span>
          {doc.subjectName ? `${doc.subjectName} · ` : ""}
          {plural(doc.signers, "signer")}
        </span>
      </div>
      <div className="mid">
        <div>
          <b>{state.took}</b>
          {state.line}
        </div>
        <div style={{ textAlign: "right" }}>
          <b>
            {doc.signed} of {doc.signers}
          </b>
          signed
        </div>
      </div>
      <DocLine from={axis.fraction(Date.parse(doc.sentAt))} to={axis.fraction(state.end)} color={state.color} startLabel={axis.start} endLabel={axis.end} />
      <div className="acts">
        <Link to={`/documents/${doc.id}`} className="btn">
          Open
        </Link>
        {doc.status === "completed" && (
          <a className="btn" href={`/api/documents/${doc.id}/pdf`} download>
            Download PDF
          </a>
        )}
        {waiting && canSend && (
          <button className="btn" type="button" disabled={busy} onClick={() => void remind()}>
            Send reminder
          </button>
        )}
        {doc.status === "declined" && canSend && (
          <button className="btn" type="button" disabled={busy} onClick={() => void sendAgain()}>
            Send again
          </button>
        )}
      </div>
      {note && (
        <p className="faint" role="status" style={{ margin: "0 16px 12px", fontSize: ".75rem" }}>
          {note}
        </p>
      )}
    </div>
  );
}

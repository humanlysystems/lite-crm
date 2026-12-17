import { type ReactNode, useState } from "react";
import { api } from "../lib/api";
import { type ActivityEntry, type EventEntry, LEAD_STATUS_LABEL, type TimelineEntry, viaApiKey } from "../lib/crm";
import { POC_LABEL, type PocOutcome } from "../lib/deals";
import { dayOnly, dueDay, longWhen, overdueText } from "../lib/format";
import { formatMoney } from "../lib/money";
import { invoiceMoney } from "../lib/invoices";
import { Icon, type IconName } from "./Icon";
import { dealLineText } from "../lib/products";
import { PROVIDER_LABEL } from "../lib/email-sync";

const ACTIVITY_ICON: Record<ActivityEntry["type"], IconName> = { note: "note", task: "check", call: "phone", meeting: "calendar", email: "mail" };
const ACTIVITY_VERB: Record<ActivityEntry["type"], string> = { note: "Note", task: "Task", call: "Call", meeting: "Meeting", email: "Email" };

const by = (e: { actor: { name: string } | null; detail?: Record<string, unknown> }) => (e.actor?.name ? ` by ${e.actor.name}${viaApiKey(e.detail)}` : "");

const DAY_MS = 86_400_000;

/** A product event's discount as its audit row records it: the percentage, or the amount it took off. */
const discountFromAudit = (d: Record<string, unknown>) => ({
  discountBp: typeof d.discountBp === "number" ? d.discountBp : null,
  discountMinor: typeof d.discountBp !== "number" && typeof d.discountOffMinor === "number" ? d.discountOffMinor : null,
});

/**
 * The mock's timeline dates: today and yesterday with the time ("Today, 11:20"), anything older as the day
 * only ("Mon 30 Nov").
 */
function timelineWhen(iso: string, now = new Date()): string {
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return Date.parse(iso) >= startOfToday - DAY_MS ? longWhen(iso, now) : dayOnly(iso, now);
}

const FIELD_LABEL: Record<string, string> = {
  name: "name",
  email: "email",
  phone: "phone",
  company_name: "company",
  title: "title",
  message: "message",
  first_name: "first name",
  last_name: "last name",
  linkedin_url: "LinkedIn",
  company_id: "company",
  domain: "domain",
  industry: "industry",
  size: "size",
  country: "country",
  primary_contact_id: "primary contact",
  expected_close: "expected close",
  next_step: "next step",
};

const THING: Record<string, string> = { company: "Company", contact: "Contact", lead: "Lead", deal: "Deal" };

/** Money in audit detail is minor units; shown with the currency code, as on the deal. */
const money = (amount: number | undefined, currency: string | undefined) => (amount !== undefined && currency ? ` for ${formatMoney(amount, currency)}` : "");

/** What the deal page knows about where the deal came from, for the "Created from lead" line. */
export interface DealOrigin {
  leadName: string | null;
  /** Site and form, as the deal's Source detail shows them ("acmelabs.example demo request"). */
  source: string;
}

interface DealEventLine {
  icon: IconName;
  content: ReactNode;
}

/**
 * Deal events in the mock's words: stage moves read "Moved from **A** to **B**" with a flag, the first entry
 * "Created from lead **Name**, source" with a globe. Who did it goes on the time line ("Mon 30 Nov by Sam").
 * Null when the action isn't a deal-specific one; owner changes and edits use the shared wording below.
 */
function dealEventLine(e: EventEntry, origin: DealOrigin | undefined): DealEventLine | null {
  const d = e.detail;
  switch (e.action) {
    case "deal.created":
      if (d.via !== "conversion") return null;
      return {
        icon: "globe",
        content: origin?.leadName ? (
          <>
            Created from lead <b>{origin.leadName}</b>
            {origin.source ? `, ${origin.source}` : ""}
          </>
        ) : (
          "Created from a lead"
        ),
      };
    case "deal.stage_changed":
      return {
        icon: "flag",
        content: (
          <>
            Moved from <b>{d.stage?.from ?? "?"}</b> to <b>{d.stage?.to ?? "?"}</b>
          </>
        ),
      };
    case "deal.won":
      return { icon: "check", content: `Marked won${money(d.amount, d.currency)}` };
    case "deal.lost":
      return { icon: "flag", content: `Marked lost${d.lostTo ? ` to ${d.lostTo}` : ""}` };
    case "deal.reopened":
      return { icon: "flag", content: `Reopened${d.note ? `: ${d.note}` : ""}` };
    case "deal.team_added":
    case "lead.team_added":
      return {
        icon: "users",
        content: (
          <>
            Added <b>{d.memberName || "someone"}</b> to the team
          </>
        ),
      };
    case "deal.team_removed":
    case "lead.team_removed":
      return {
        icon: "users",
        content: (
          <>
            Removed <b>{d.memberName || "someone"}</b> from the team
          </>
        ),
      };
    case "deal.product_added":
    case "deal.product_changed":
      return {
        icon: "plus",
        content: (
          <>
            {e.action === "deal.product_added" ? "Added" : "Changed"} <b>{d.product ?? "a product"}</b>
            {typeof d.quantityMilli === "number" && typeof d.unitPriceMinor === "number" && typeof d.currency === "string"
              ? `, ${dealLineText({ quantityMilli: d.quantityMilli, unitPriceMinor: d.unitPriceMinor, ...discountFromAudit(d) }, d.currency)}`
              : ""}
          </>
        ),
      };
    case "deal.product_removed":
      return {
        icon: "close",
        content: (
          <>
            Removed <b>{d.product ?? "a product"}</b>
          </>
        ),
      };
    case "lead.file_added":
    case "lead.file_removed":
      return {
        icon: "file",
        content: (
          <>
            {e.action === "lead.file_added" ? "Uploaded" : "Removed"} <b>{d.name ?? "a file"}</b>
          </>
        ),
      };
    case "deal.poc_started":
      return { icon: "flag", content: d.fee?.to ? `Started a paid proof of concept, ${invoiceMoney(d.fee.to, d.fee.currency)}` : "PoC started" };
    case "deal.poc_updated":
      if (d.fee) return { icon: "flag", content: d.fee.to ? `PoC fee set to ${invoiceMoney(d.fee.to, d.fee.currency)}` : "PoC made free" };
      return { icon: "flag", content: d.poc ? `PoC set to ${POC_LABEL[d.poc.to as PocOutcome] ?? d.poc.to}` : "PoC updated" };
    default:
      return null;
  }
}

/** One line of plain language per audit event. Unknown actions fall back to a neutral "Updated". */
function eventText(e: EventEntry): string {
  const [object = "", verb = ""] = e.action.split(".");
  const thing = THING[object] ?? "Record";
  if (verb === "created") {
    if (e.detail.via === "conversion") return `${thing} created from a lead${by(e)}`;
    return receivedFromOutside(e) ? submittedText(e) : `${thing} added${by(e)}`;
  }
  if (verb === ASSIGNED_BY_RULE) return `Assigned to ${e.detail.owner?.toName || "someone"} by form rule`;
  if (verb === "converted") return `Converted${e.detail.dealId ? " to a contact and a deal" : " to a contact"}${by(e)}`;
  if (verb === "archived") return `Archived${by(e)}`;
  if (verb === "restored") return `Restored${by(e)}`;
  const parts: string[] = [];
  if (e.detail.status) parts.push(`Status changed to ${LEAD_STATUS_LABEL[e.detail.status.to] ?? e.detail.status.to}`);
  if (e.detail.via === PERSON_DELETED && e.detail.owner) return personDeletedText(e.detail.owner, e);
  if (e.detail.owner) parts.push(e.detail.owner.to ? `Assigned to ${e.detail.owner.toName || "someone"}` : "Unassigned");
  const fields = (e.detail.fields ?? []).filter((f) => f !== "matched_contact_id").map((f) => FIELD_LABEL[f] ?? f.replace(/_/g, " "));
  if (fields.length) parts.push(`Edited ${[...new Set(fields)].join(", ")}`);
  return `${parts.join(". ") || "Updated"}${by(e)}`;
}

/** Owner changes made by deleting the old owner in Settings › People (src/people/delete-person.ts). */
const PERSON_DELETED = "person_deleted";
function personDeletedText(owner: { fromName?: string | null; toName?: string | null }, e: EventEntry): string {
  const from = owner.fromName || "the previous owner";
  return `Owner changed from ${from} to ${owner.toName || "someone"} when ${from} was deleted${by(e)}`;
}

/** A record that came in from a form, the API, a hook or email (not typed in, imported or converted). */
const receivedFromOutside = (e: EventEntry) => Boolean(e.detail.via) && e.detail.via !== "manual" && e.detail.via !== "conversion";

/** The mock's "Submitted demo request on acmelabs.example". Events saved before the form was recorded keep the old wording. */
function submittedText(e: EventEntry): string {
  return e.detail.form ? `Submitted ${e.detail.form} on ${e.detail.via}` : `Received via ${e.detail.via}`;
}

/** Display-only verb for the second line of a received lead that came with an owner. Never stored. */
const ASSIGNED_BY_RULE = "assigned_by_rule";

/**
 * A lead that arrives with an owner already set got it from its source's default owner. The mock shows that as
 * its own line under the submission ("Assigned to Name by form rule"), so the one created event becomes two rows.
 */
function withRuleAssignments(entries: TimelineEntry[]): TimelineEntry[] {
  return entries.flatMap((e) => {
    if (e.kind !== "event" || !e.action.endsWith(".created") || !receivedFromOutside(e) || !e.detail.owner?.to) return [e];
    const object = e.action.split(".")[0];
    return [e, { ...e, id: `${e.id}-${ASSIGNED_BY_RULE}`, action: `${object}.${ASSIGNED_BY_RULE}` }];
  });
}

function eventIcon(e: EventEntry): IconName {
  if (e.action.endsWith(".created")) return receivedFromOutside(e) ? "globe" : "plus";
  if (e.detail.owner) return "person";
  return "flag";
}

/** The time line under an activity: "Today, 11:20 by Sam", or "Thu 26 Nov, logged by email" for intake. */
function activityByline(entry: ActivityEntry): string {
  if (entry.loggedByEmail) return `${timelineWhen(entry.at)}, logged by email`;
  return `${timelineWhen(entry.at)}${by(entry)}`;
}

/** "Due Fri 4 Dec. " or, once past and not done, "Overdue 2 days. " in red. */
function TaskDue({ task, done }: { task: ActivityEntry; done: boolean }) {
  if (!task.dueAt) return null;
  const overdue = done ? null : overdueText(task.dueAt);
  if (overdue) return <span className="late">{overdue}. </span>;
  return <>Due {dueDay(task.dueAt)}. </>;
}

interface TimelineProps {
  entries: TimelineEntry[];
  canWrite: boolean;
  onChanged: () => void;
  /** Deal pages only: lets the first entry say which lead the deal came from. */
  dealOrigin?: DealOrigin;
}

export function Timeline({ entries, canWrite, onChanged, dealOrigin }: TimelineProps) {
  // Ticks show at once; the reload after the save brings the server's done time.
  const [ticked, setTicked] = useState<Record<string, boolean>>({});
  // A sent email shows its subject; clicking it opens the full text it went out with.
  const [openEmail, setOpenEmail] = useState<string | null>(null);
  if (entries.length === 0)
    return (
      <p className="faint" style={{ fontSize: ".8125rem" }}>
        Nothing yet.
      </p>
    );
  const isDone = (task: ActivityEntry) => ticked[task.id] ?? task.doneAt !== null;

  async function toggle(task: ActivityEntry) {
    const done = !isDone(task);
    setTicked((t) => ({ ...t, [task.id]: done }));
    try {
      await api("PATCH", `/api/activities/${task.id}`, { done });
    } finally {
      onChanged();
    }
  }

  async function removeSynced(id: string) {
    try {
      await api("DELETE", `/api/email-sync/emails/${id}`);
    } finally {
      onChanged();
    }
  }

  function entryRow(e: TimelineEntry): { icon: IconName; body: ReactNode } {
    if (e.kind === "event") {
      const dealLine = dealEventLine(e, dealOrigin);
      if (dealLine) {
        return {
          icon: dealLine.icon,
          body: (
            <div>
              {dealLine.content}
              <time dateTime={e.at}>
                {timelineWhen(e.at)}
                {by(e)}
              </time>
            </div>
          ),
        };
      }
      return {
        icon: eventIcon(e),
        body: (
          <div>
            {eventText(e)}
            <time dateTime={e.at}>{timelineWhen(e.at)}</time>
          </div>
        ),
      };
    }
    if (e.type === "task") {
      return {
        icon: ACTIVITY_ICON.task,
        body: (
          <div>
            <label>
              <input type="checkbox" checked={isDone(e)} disabled={!canWrite} onChange={() => void toggle(e)} />
              <span className={isDone(e) ? "done" : undefined}>{e.subject || e.body}</span>
            </label>
            {e.subject && e.body && <div className="body">{e.body}</div>}
            <time dateTime={e.at}>
              <TaskDue task={e} done={isDone(e)} />
              {activityByline(e)}
            </time>
          </div>
        ),
      };
    }
    if (e.synced) {
      const synced = e.synced;
      const open = openEmail === e.id;
      const mailbox = `${e.actor?.name ? `${e.actor.name}'s ` : ""}${PROVIDER_LABEL[synced.provider]}`;
      return {
        // A received one gets the arrow-in mark (mock email-sync, frame 4).
        icon: synced.direction === "in" ? "inbox" : ACTIVITY_ICON.email,
        body: (
          <div>
            <button className="plain sent-email" type="button" aria-expanded={open} onClick={() => setOpenEmail(open ? null : e.id)}>
              <b>
                Email {synced.direction === "in" ? "from" : "to"} {synced.party}
              </b>{" "}
              <span className="muted">{e.subject}</span>
            </button>
            {/* The mock puts the time under the title and the opened text below both. */}
            <time dateTime={e.at}>
              {timelineWhen(e.at)}, in {mailbox}
            </time>
            {open && (
              <div className="body synced-body">
                {e.body}
                {synced.attachments.length > 0 && <div className="files">Attached: {synced.attachments.join(", ")}</div>}
                {synced.canRemove && (
                  <div className="remove">
                    <button className="link" type="button" onClick={() => void removeSynced(e.id)}>
                      Remove from timeline
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        ),
      };
    }
    if (e.sentTo) {
      const open = openEmail === e.id;
      return {
        icon: ACTIVITY_ICON.email,
        body: (
          <div>
            <button className="plain sent-email" type="button" aria-expanded={open} onClick={() => setOpenEmail(open ? null : e.id)}>
              <b>Email to {e.sentTo.name || e.sentTo.email}</b> <span className="muted">{e.subject}</span>
            </button>
            {open && <div className="body">{e.body}</div>}
            <time dateTime={e.at}>{activityByline(e)}, sent from Lite CRM</time>
          </div>
        ),
      };
    }
    // The mock's one line: bold subject, then the body in muted text.
    return {
      icon: ACTIVITY_ICON[e.type],
      body: (
        <div>
          <b>{e.subject || ACTIVITY_VERB[e.type]}</b>
          {e.body && (
            <>
              {" "}
              <span className="muted inline-body">{e.body}</span>
            </>
          )}
          <time dateTime={e.at}>{activityByline(e)}</time>
        </div>
      ),
    };
  }

  return (
    <ol className="timeline" aria-label="Activity">
      {withRuleAssignments(entries).map((e) => {
        const row = entryRow(e);
        return (
          <li key={`${e.kind}-${e.id}`}>
            <span className="dot">
              <Icon name={row.icon} />
            </span>
            {row.body}
          </li>
        );
      })}
    </ol>
  );
}

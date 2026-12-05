import { useState } from "react";
import { api } from "../lib/api";
import { type ActivityEntry, type EventEntry, LEAD_STATUS_LABEL, type TimelineEntry } from "../lib/crm";
import { POC_LABEL, type PocOutcome } from "../lib/deals";
import { longWhen } from "../lib/format";
import { formatMoney } from "../lib/money";
import { Icon, type IconName } from "./Icon";

const ACTIVITY_ICON: Record<ActivityEntry["type"], IconName> = { note: "note", task: "check", call: "phone", meeting: "calendar", email: "mail" };
const ACTIVITY_VERB: Record<ActivityEntry["type"], string> = { note: "Note", task: "Task", call: "Call", meeting: "Meeting", email: "Email" };

const by = (e: { actor: { name: string } | null }) => (e.actor?.name ? ` by ${e.actor.name}` : "");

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

/** Deal-only events: stage moves, closes, reopens and the PoC. Null when the action isn't one of these. */
function dealEventText(e: EventEntry, verb: string): string | null {
  const d = e.detail;
  switch (verb) {
    case "stage_changed":
      return `Moved from ${d.stage?.from ?? "?"} to ${d.stage?.to ?? "?"}${by(e)}`;
    case "won":
      return `Marked won${money(d.amount, d.currency)}${by(e)}`;
    case "lost":
      return `Marked lost${d.lostTo ? ` to ${d.lostTo}` : ""}${by(e)}`;
    case "reopened":
      return `Reopened${by(e)}${d.note ? `: ${d.note}` : ""}`;
    case "poc_started":
      return `PoC started${by(e)}`;
    case "poc_updated":
      return d.poc ? `PoC set to ${POC_LABEL[d.poc.to as PocOutcome] ?? d.poc.to}${by(e)}` : `PoC updated${by(e)}`;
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
  const dealText = object === "deal" ? dealEventText(e, verb) : null;
  if (dealText) return dealText;
  const parts: string[] = [];
  if (e.detail.status) parts.push(`Status changed to ${LEAD_STATUS_LABEL[e.detail.status.to] ?? e.detail.status.to}`);
  if (e.detail.owner) parts.push(e.detail.owner.to ? `Assigned to ${e.detail.owner.toName || "someone"}` : "Unassigned");
  const fields = (e.detail.fields ?? []).filter((f) => f !== "matched_contact_id").map((f) => FIELD_LABEL[f] ?? f.replace(/_/g, " "));
  if (fields.length) parts.push(`Edited ${[...new Set(fields)].join(", ")}`);
  return `${parts.join(". ") || "Updated"}${by(e)}`;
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
  if (e.action === "deal.won") return "check";
  if (e.action === "deal.stage_changed") return "arrow";
  if (e.detail.owner) return "person";
  return "flag";
}

interface TimelineProps {
  entries: TimelineEntry[];
  canWrite: boolean;
  onChanged: () => void;
}

export function Timeline({ entries, canWrite, onChanged }: TimelineProps) {
  // Ticks show at once; the reload after the save brings the server's done time.
  const [ticked, setTicked] = useState<Record<string, boolean>>({});
  if (entries.length === 0) return <p className="faint">Nothing yet.</p>;
  const now = Date.now();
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

  return (
    <ol className="timeline" aria-label="Activity">
      {withRuleAssignments(entries).map((e) => (
        <li key={`${e.kind}-${e.id}`}>
          <span className="dot">
            <Icon name={e.kind === "activity" ? ACTIVITY_ICON[e.type] : eventIcon(e)} />
          </span>
          {e.kind === "event" ? (
            <div>
              {eventText(e)}
              <time dateTime={e.at}>{longWhen(e.at)}</time>
            </div>
          ) : e.type === "task" ? (
            <div>
              <label>
                <input type="checkbox" checked={isDone(e)} disabled={!canWrite} onChange={() => void toggle(e)} />
                <span className={isDone(e) ? "done" : undefined}>{e.subject || e.body}</span>
              </label>
              {e.subject && e.body && <div className="body">{e.body}</div>}
              <time dateTime={e.at}>
                {e.dueAt && (
                  <span className={!isDone(e) && Date.parse(e.dueAt) < now ? "late" : undefined}>Due {longWhen(e.dueAt)}. </span>
                )}
                Added{by(e)}, {longWhen(e.at)}
              </time>
            </div>
          ) : (
            <div>
              <b style={{ fontWeight: 550 }}>{e.subject || ACTIVITY_VERB[e.type]}</b>
              {e.body && <div className="body">{e.body}</div>}
              <time dateTime={e.at}>
                {e.subject ? `${ACTIVITY_VERB[e.type]}${by(e)}` : (e.actor?.name ?? "")}
                {e.subject || e.actor?.name ? ", " : ""}
                {longWhen(e.at)}
              </time>
            </div>
          )}
        </li>
      ))}
    </ol>
  );
}

import { useState } from "react";
import { api } from "../lib/api";
import { type ActivityEntry, type EventEntry, LEAD_STATUS_LABEL, type TimelineEntry } from "../lib/crm";
import { longWhen } from "../lib/format";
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
};

/** One line of plain language per audit event. Unknown actions fall back to a neutral "Updated". */
function eventText(e: EventEntry): string {
  const [object, verb] = e.action.split(".");
  const thing = object === "company" ? "Company" : object === "contact" ? "Contact" : "Lead";
  if (verb === "created") {
    return e.detail.via && e.detail.via !== "manual" ? `Received via ${e.detail.via}` : `${thing} added${by(e)}`;
  }
  if (verb === "archived") return `Archived${by(e)}`;
  if (verb === "restored") return `Restored${by(e)}`;
  const parts: string[] = [];
  if (e.detail.status) parts.push(`Status changed to ${LEAD_STATUS_LABEL[e.detail.status.to] ?? e.detail.status.to}`);
  if (e.detail.owner) parts.push(e.detail.owner.to ? `Assigned to ${e.detail.owner.toName || "someone"}` : "Unassigned");
  const fields = (e.detail.fields ?? []).filter((f) => f !== "matched_contact_id").map((f) => FIELD_LABEL[f] ?? f);
  if (fields.length) parts.push(`Edited ${[...new Set(fields)].join(", ")}`);
  return `${parts.join(". ") || "Updated"}${by(e)}`;
}

function eventIcon(e: EventEntry): IconName {
  if (e.action.endsWith(".created")) return e.detail.via && e.detail.via !== "manual" ? "globe" : "plus";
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
      {entries.map((e) => (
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

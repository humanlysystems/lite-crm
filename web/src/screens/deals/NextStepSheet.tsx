import { type FormEvent, useState } from "react";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import type { Deal } from "../../lib/deals";
import { errorMessage } from "../../lib/errors";

/**
 * A step with a date but no time is due at the end of that day, so it turns overdue only once the day has passed.
 * 23:59 local reads back as "no time" when the sheet opens again.
 */
const END_OF_DAY = "23:59";

const pad = (n: number) => String(n).padStart(2, "0");

/** The sheet's Date and Time fields from a due instant, in the viewer's time zone. */
function dateAndTime(dueAt: string | null): { date: string; time: string } {
  if (!dueAt) return { date: "", time: "" };
  const d = new Date(dueAt);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return { date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, time: time === END_OF_DAY ? "" : time };
}

function dueAtOf(date: string, time: string): string | null {
  if (!date) return null;
  const d = new Date(`${date}T${time || END_OF_DAY}`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Next step on a pipeline card (mock user-asks, frame 4). The step is the deal's soonest open task, so it also shows
 * in the deal's Next step box, in Tasks and in reminders. A deal with only a typed next-step line gets a task in its
 * place; the line is cleared so the deal page doesn't show the step twice.
 */
export function NextStepSheet({ deal, onClose, onSaved }: { deal: Deal; onClose: () => void; onSaved: () => void }) {
  const task = deal.nextTask ?? null;
  const start = dateAndTime(task?.dueAt ?? null);
  const [what, setWhat] = useState(task?.subject ?? deal.nextStep);
  const [date, setDate] = useState(start.date);
  const [time, setTime] = useState(start.time);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const hasStep = task !== null || deal.nextStep.trim() !== "";

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await action();
      onSaved();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }

  const clearTypedStep = () => (deal.nextStep ? api("PATCH", `/api/deals/${deal.id}`, { nextStep: "", version: deal.version }) : Promise.resolve());

  function save(event: FormEvent) {
    event.preventDefault();
    const subject = what.trim();
    if (!subject) return setError("Say what the next step is.");
    const dueAt = dueAtOf(date, time);
    void run(async () => {
      if (task) {
        // Only a changed wording is sent: anyone may move the date, only the task's author or an Admin may reword it.
        await api("PATCH", `/api/activities/${task.id}`, { dueAt, ...(subject !== task.subject ? { subject } : {}) });
      } else {
        await api("POST", "/api/activities", { type: "task", subject, dueAt, dealId: deal.id });
        // The task is saved, so the sheet closes even if clearing the typed line fails (say, someone edited the deal
        // meanwhile): a retry here would add the task twice, and a leftover line only repeats the step on the deal page.
        await clearTypedStep().catch(() => undefined);
      }
    });
  }

  const markDone = () => void run(() => (task ? api("PATCH", `/api/activities/${task.id}`, { done: true }) : clearTypedStep()));

  return (
    <Sheet open title="Next step" sub={deal.company ? `${deal.name}, ${deal.company.name}` : deal.name} onClose={onClose}>
      <form onSubmit={save}>
        <label className="dlg-field">
          What
          <input value={what} onChange={(e) => setWhat(e.target.value)} maxLength={200} autoFocus />
        </label>
        <div className="field-row">
          <label className="dlg-field">
            Date
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          <label className="dlg-field">
            Time (optional)
            <input type="time" value={time} disabled={!date} onChange={(e) => setTime(e.target.value)} />
          </label>
        </div>
        {error && (
          <p className="err" role="alert">
            {error}
          </p>
        )}
        <div className="dlg-actions">
          {hasStep && (
            <button className="btn" type="button" style={{ marginRight: "auto" }} disabled={busy} onClick={markDone}>
              Mark done
            </button>
          )}
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit" disabled={busy}>
            Save
          </button>
        </div>
      </form>
    </Sheet>
  );
}

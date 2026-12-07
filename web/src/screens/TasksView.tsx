import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";
import { dueDay, overdueText } from "../lib/format";
import { ListFoot } from "../components/ListFoot";
import { Link, queryChoice } from "../lib/router";
import { canWriteCrm, type SessionUser } from "../lib/types";

type View = "open" | "overdue" | "done";
const VIEWS: { view: View; label: string }[] = [
  { view: "open", label: "To do" },
  { view: "overdue", label: "Overdue" },
  { view: "done", label: "Done" },
];

interface Task {
  id: string;
  subject: string;
  dueAt: string | null;
  doneAt: string | null;
  owner: { id: string; name: string } | null;
  record: { type: "lead" | "contact" | "company" | "deal"; id: string; name: string };
}

const RECORD_PATH = { lead: "/leads", contact: "/contacts", company: "/companies", deal: "/deals" } as const;

/** The due line as the mock's deal tasks write it: "Fri 4 Dec", or "Overdue 2 days" in red. */
function dueLabel(task: Task): { text: string; late: boolean } {
  if (task.doneAt) return { text: `Done ${dueDay(task.doneAt)}`, late: false };
  if (!task.dueAt) return { text: "No date", late: false };
  const overdue = overdueText(task.dueAt);
  return overdue ? { text: overdue, late: true } : { text: dueDay(task.dueAt), late: false };
}

/** The Tasks tab: follow-ups across every record, soonest due first. Ticking one off marks it done. */
export function TasksView({ me }: { me: SessionUser }) {
  const [view, setView] = useState<View>(() => queryChoice("view", VIEWS.map((v) => v.view), "open"));
  const [everyone, setEveryone] = useState(() => queryChoice("owner", ["all", "me"], "me") === "all");
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [error, setError] = useState("");
  const canWrite = canWriteCrm(me);

  const load = useCallback(
    async (offset: number) => {
      setError("");
      try {
        const page = await api<{ tasks: Task[]; nextOffset: number | null; total: number | null }>("GET", `/api/tasks?view=${view}&owner=${everyone ? "all" : "me"}&offset=${offset}`);
        setTasks((current) => (offset && current ? [...current, ...page.tasks] : page.tasks));
        setNextOffset(page.nextOffset);
        if (!offset) setTotal(page.total);
      } catch (e) {
        setError(errorMessage(e));
      }
    },
    [view, everyone],
  );

  useEffect(() => {
    void load(0);
  }, [load]);

  async function toggle(task: Task, done: boolean) {
    setError("");
    try {
      await api("PATCH", `/api/activities/${task.id}`, { done });
      // It leaves this view, and this view's count; the others pick it up on their next load.
      setTasks((current) => current?.filter((t) => t.id !== task.id) ?? null);
      setTotal((current) => (current === null ? null : Math.max(0, current - 1)));
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <>
      <div className="toolbar">
        <h2>Tasks</h2>
        <div className="seg" role="group" aria-label="Filter">
          {VIEWS.map((v) => (
            <button key={v.view} type="button" aria-pressed={view === v.view} onClick={() => setView(v.view)}>
              {v.label}
            </button>
          ))}
        </div>
        <div className="spacer" />
        <label className="muted" style={{ display: "flex", gap: 8, alignItems: "center", fontSize: ".8125rem" }}>
          <input type="checkbox" className="switch" checked={everyone} onChange={(e) => setEveryone(e.target.checked)} />
          <span className="hide-m">Everyone's</span>
          <span className="sr-only">Show everyone's tasks</span>
        </label>
      </div>
      <div className="content" style={{ padding: "16px 20px 20px" }}>
        {error && (
          <p className="err" role="alert">
            {error}
          </p>
        )}
        {tasks?.length === 0 && (
          <div className="empty">
            <b>{view === "done" ? "Nothing done yet" : view === "overdue" ? "Nothing overdue" : "Nothing to do"}</b>
            <span>Add a task from a lead, contact, company or deal and it shows here.</span>
          </div>
        )}
        {tasks && tasks.length > 0 && (
          <div className="list" aria-label="Tasks">
            {tasks.map((t) => {
              const due = dueLabel(t);
              return (
                <div className="item" key={t.id}>
                  <input
                    type="checkbox"
                    checked={t.doneAt !== null}
                    disabled={!canWrite}
                    aria-label={`${t.doneAt ? "Reopen" : "Mark done"}: ${t.subject || "Task"}`}
                    onChange={(e) => void toggle(t, e.target.checked)}
                  />
                  <span className="grow">
                    <b>{t.subject || "Task"}</b>
                    <span>
                      <Link to={`${RECORD_PATH[t.record.type]}/${t.record.id}`}>{t.record.name || "Open record"}</Link>
                      {everyone && t.owner ? `, ${t.owner.name}` : ""}
                    </span>
                  </span>
                  <span className={due.late ? "due late" : "due"}>{due.text}</span>
                </div>
              );
            })}
          </div>
        )}
        {tasks && tasks.length > 0 && (
          <ListFoot
            loaded={tasks.length}
            total={total}
            more={nextOffset !== null ? { onMore: () => void load(nextOffset), busy: false } : null}
            style={{ marginTop: 12 }}
          />
        )}
      </div>
    </>
  );
}

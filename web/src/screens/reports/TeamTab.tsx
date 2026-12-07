import { type CSSProperties, useState } from "react";
import { api } from "../../lib/api";
import { initials } from "../../lib/initials";
import { Link } from "../../lib/router";
import { useLoad } from "../../lib/use-load";
import { NEUTRAL, seriesAvatarColor, seriesColor, tint } from "./charts/common";
import { Radar } from "./charts/Radar";
import type { Period } from "./ReportsView";
import { ReportState } from "./ReportState";
import { SideScroll } from "./charts/SideScroll";

interface Person {
  id: string;
  name: string;
  calls: number;
  meetings: number;
  emails: number;
  notes: number;
  tasksDone: number;
  tasksOnTime: number | null;
  won: number;
  lost: number;
}

interface CalendarEntry {
  id: string;
  type: "meeting" | "task";
  subject: string;
  dueAt: string;
  owner: { id: string; name: string } | null;
  record: { type: "deal" | "lead" | "contact" | "company"; id: string; name: string } | null;
}

const RADAR_PEOPLE = 4;
const RADAR_AXES = ["Calls", "Meetings", "Emails", "Notes", "Tasks done", "Deals won"];
/** Tasks done on time at or above this share read as healthy (green); below it, amber. */
const ON_TIME_GOOD = 0.8;
const busyness = (p: Person) => p.calls + p.meetings + p.emails + p.notes + p.tasksDone;
// A person's avatar wears their series hue, darkened so the initials read; their calendar entries keep the series color.
const avatar = (color: string) => ({ "--bgc": seriesAvatarColor(color) }) as CSSProperties;

/** Reports › Team: each person's mix of work, a table of counts, and everyone's week. */
export function TeamTab({ period }: { period: Period }) {
  const { data, error } = useLoad(() => api<{ people: Person[] }>("GET", `/api/reports/team?period=${period}`), [period]);
  if (!data || error) return <ReportState error={error} />;
  // Color follows the person: the busiest four get the series colors, everyone else the neutral ink.
  const people = [...data.people].sort((a, b) => busyness(b) - busyness(a) || a.name.localeCompare(b.name));
  const colorOf = new Map(people.map((p, i) => [p.id, seriesColor(i)]));
  const charted = people.filter((p) => busyness(p) + p.won > 0).slice(0, RADAR_PEOPLE);
  return (
    <div className="dash">
      <div className="tile s5">
        <h4>Mix of work</h4>
        <p className="sub">Each axis is scaled to the team's highest.</p>
        {charted.length === 0 ? (
          <p className="none">Nothing logged in this period.</p>
        ) : (
          <>
            <Radar axes={RADAR_AXES} people={charted.map((p) => ({ name: p.name, color: colorOf.get(p.id)!, values: [p.calls, p.meetings, p.emails, p.notes, p.tasksDone, p.won] }))} />
            <div className="legend" style={{ justifyContent: "center" }}>
              {charted.map((p) => (
                <span key={p.id} style={tint(colorOf.get(p.id)!)}>
                  {p.name}
                </span>
              ))}
            </div>
          </>
        )}
      </div>
      <PeopleTable people={people} colorOf={colorOf} />
      <Calendar colorOf={colorOf} />
    </div>
  );
}

function OnTime({ share }: { share: number | null }) {
  if (share === null) return <span className="faint">–</span>;
  const on = Math.round(share * 10);
  return (
    <>
      <span className="stripes" style={tint(share >= ON_TIME_GOOD ? "var(--ok)" : "var(--warn)")} aria-hidden="true">
        {Array.from({ length: 10 }, (_, i) => (
          <i key={i} className={i < on ? "on" : undefined} />
        ))}
      </span>{" "}
      <span className="num">{Math.round(share * 100)}%</span>
    </>
  );
}

function PeopleTable({ people, colorOf }: { people: Person[]; colorOf: Map<string, string> }) {
  return (
    <div className="tile s7" style={{ padding: 0 }}>
      <div style={{ padding: "16px 18px 6px" }}>
        <h4>People</h4>
      </div>
      <div style={{ overflowX: "auto" }}>
        <SideScroll label="People">
          <table className="report-table" style={{ margin: 0 }}>
            <thead>
              <tr>
                <th>Person</th>
                <th className="num">Calls</th>
                <th className="num">Meetings</th>
                <th className="num">Emails</th>
                <th>Tasks on time</th>
                <th className="num">Won</th>
                <th className="num">Win rate</th>
              </tr>
            </thead>
            <tbody>
              {people.map((p) => (
                <tr key={p.id}>
                  <td style={{ whiteSpace: "nowrap" }}>
                    <span className="avatar" style={{ ...avatar(colorOf.get(p.id) ?? NEUTRAL), marginRight: 8 }}>
                      {initials(p.name, "")}
                    </span>
                    {p.name}
                  </td>
                  <td className="num">{p.calls}</td>
                  <td className="num">{p.meetings}</td>
                  <td className="num">{p.emails}</td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    <OnTime share={p.tasksOnTime} />
                  </td>
                  <td className="num">{p.won}</td>
                  <td className="num">{p.won + p.lost ? `${Math.round((p.won / (p.won + p.lost)) * 100)}%` : "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </SideScroll>
      </div>
    </div>
  );
}

const DAY_MS = 86_400_000;
const localYmd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const mondayOf = (d: Date) => addDays(d, -((d.getDay() + 6) % 7));
const timeOf = (iso: string) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hourCycle: "h23" });
const RECORD_PATH = { deal: "/deals", lead: "/leads", contact: "/contacts", company: "/companies" } as const;

/** The days a view covers: Monday to Monday for a week; whole Monday-start weeks around the month for a month. */
function viewRange(view: "week" | "month", today: Date) {
  if (view === "week") {
    const from = mondayOf(today);
    return { from, days: 7 };
  }
  const first = new Date(today.getFullYear(), today.getMonth(), 1);
  const last = new Date(today.getFullYear(), today.getMonth() + 1, 0);
  const from = mondayOf(first);
  return { from, days: Math.ceil((Math.round((last.getTime() - from.getTime()) / DAY_MS) + 1) / 7) * 7 };
}

function Calendar({ colorOf }: { colorOf: Map<string, string> }) {
  const [view, setView] = useState<"week" | "month">("week");
  const today = new Date();
  const { from, days } = viewRange(view, today);
  // Local midnights as instants, so the server's range matches the days this grid draws in the reader's time zone.
  const fromAt = from.toISOString();
  const toAt = addDays(from, days).toISOString();
  const { data, error } = useLoad(() => api<{ entries: CalendarEntry[] }>("GET", `/api/reports/team/calendar?from=${encodeURIComponent(fromAt)}&to=${encodeURIComponent(toAt)}`), [fromAt, toAt]);
  const dates = Array.from({ length: days }, (_, i) => addDays(from, i));
  const onDay = (d: Date) => (data?.entries ?? []).filter((e) => localYmd(new Date(e.dueAt)) === localYmd(d));
  const range =
    view === "week"
      ? `${from.toLocaleDateString("en-US", { month: "short", day: "numeric" })} – ${addDays(from, 4).toLocaleDateString("en-US", from.getMonth() === addDays(from, 4).getMonth() ? { day: "numeric" } : { month: "short", day: "numeric" })}`
      : today.toLocaleDateString("en-US", { month: "long", year: "numeric" });
  return (
    <div className="tile s12">
      <h4>
        {view === "week" ? "This week" : "This month"}
        <span className="right">
          <span className="seg">
            <button type="button" aria-pressed={view === "week"} onClick={() => setView("week")}>
              Week
            </button>
            <button type="button" aria-pressed={view === "month"} onClick={() => setView("month")}>
              Month
            </button>
          </span>{" "}
          {range}
        </span>
      </h4>
      <p className="sub">Meetings and tasks with a time. Each entry opens its record.</p>
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
      {data && !error && (
        <SideScroll label="Calendar" minWidth={640}>
          {view === "week" ? <WeekGrid dates={dates} onDay={onDay} colorOf={colorOf} today={today} /> : <MonthGrid dates={dates} onDay={onDay} colorOf={colorOf} today={today} />}
        </SideScroll>
      )}
    </div>
  );
}

function Entry({ entry, colorOf, compact = false }: { entry: CalendarEntry; colorOf: Map<string, string>; compact?: boolean }) {
  const color = (entry.owner && colorOf.get(entry.owner.id)) || NEUTRAL;
  const body = (
    <>
      <b>{compact ? `${timeOf(entry.dueAt)} ${entry.subject}` : entry.subject}</b>
      {!compact && <span>{entry.record?.name ?? ""}</span>}
      {!compact && entry.owner && (
        <span className="avatar" style={avatar(color)} title={entry.owner.name}>
          {initials(entry.owner.name, "")}
        </span>
      )}
    </>
  );
  const label = `${entry.subject}${entry.record ? `, ${entry.record.name}` : ""}${entry.owner ? `, ${entry.owner.name}` : ""}, ${timeOf(entry.dueAt)}`;
  return entry.record ? (
    <Link to={`${RECORD_PATH[entry.record.type]}/${entry.record.id}`} className="ev" style={tint(color)} aria-label={label}>
      {body}
    </Link>
  ) : (
    <div className="ev" style={tint(color)} aria-label={label}>
      {body}
    </div>
  );
}

type GridProps = { dates: Date[]; onDay: (d: Date) => CalendarEntry[]; colorOf: Map<string, string>; today: Date };

/** Weekdays as columns (weekend days too when something falls on them), one row per time something starts. */
function WeekGrid({ dates, onDay, colorOf, today }: GridProps) {
  const shown = dates.filter((d, i) => i < 5 || onDay(d).length > 0);
  const times = [...new Set(shown.flatMap((d) => onDay(d).map((e) => timeOf(e.dueAt))))].sort();
  if (times.length === 0) return <p className="none">No meetings or tasks with a time this week.</p>;
  return (
    <div className="week" style={{ gridTemplateColumns: `repeat(${shown.length}, minmax(0, 1fr)) 56px` }}>
      {shown.map((d) => (
        <div key={localYmd(d)} className={localYmd(d) === localYmd(today) ? "h today" : "h"}>
          {d.toLocaleDateString("en-US", { weekday: "short" })}
          <b>{d.getDate()}</b>
        </div>
      ))}
      <div />
      {times.map((time) => [
        ...shown.map((d) => {
          const entries = onDay(d).filter((e) => timeOf(e.dueAt) === time);
          return (
            <div key={`${localYmd(d)}-${time}`} className={entries.length ? "slot busy" : "slot"}>
              {entries.map((e) => (
                <Entry key={e.id} entry={e} colorOf={colorOf} />
              ))}
            </div>
          );
        }),
        <div key={`t-${time}`} className="time">
          {time}
        </div>,
      ])}
    </div>
  );
}

/** Monday-start weeks of the month; days from the months either side are faded. */
function MonthGrid({ dates, onDay, colorOf, today }: GridProps) {
  const month = today.getMonth();
  return (
    <div className="week month">
      {dates.slice(0, 7).map((d) => (
        <div key={`h${d.getDay()}`} className="h">
          {d.toLocaleDateString("en-US", { weekday: "short" })}
        </div>
      ))}
      {dates.map((d) => {
        const entries = onDay(d);
        const classes = ["slot", entries.length ? "busy" : "", d.getMonth() !== month ? "out" : ""].filter(Boolean).join(" ");
        return (
          <div key={localYmd(d)} className={classes}>
            <span className="d" style={localYmd(d) === localYmd(today) ? { color: "var(--accent)", fontWeight: 600 } : undefined}>
              {d.getDate()}
            </span>
            {entries.map((e) => (
              <Entry key={e.id} entry={e} colorOf={colorOf} compact />
            ))}
          </div>
        );
      })}
    </div>
  );
}

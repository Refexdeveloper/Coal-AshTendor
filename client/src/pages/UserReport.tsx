import { useState, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import { useApi } from "@client/api/client";
import { LoadFailed, Loading } from "@client/components/base/loading";
import { roleTitle, STAGE, TASK } from "@client/lib/labels";
import { downloadXlsx } from "@client/utils/xlsx";

type Task = { id: string; tenderId: string; recordId: string; project: string; client: string; stage: string; title: string; status: string; dueAt: string | Date | null; overdue: boolean };
type Person = {
  id: string;
  name: string;
  email: string;
  role: string;
  designation: string;
  loggedIn: boolean;
  firstSeenAt: string | Date | null;
  lastSeenAt: string | Date | null;
  requests: number;
  signIns: number;
  method: string;
  lastSeenEver: string | Date | null;
  week: { day: string; active: boolean }[];
  weeks: { start: string; end: string; signIns: number; activeDays: number }[];
  calendar: { day: number; logged: boolean }[];
  counts: { assignedTotal: number; open: number; overdue: number; dueOnDay: number; assignedOnDay: number; doneOnDay: number; completedTotal: number };
  tasks: Task[];
};
type Report = {
  day: string;
  today: string;
  month: string | null;
  timeZone: string;
  week: string[];
  trackingSince: string | null;
  totals: { users: number; loggedIn: number; notLoggedIn: number; openTasks: number; overdue: number; doneOnDay: number; dueOnDay: number; signIns: number };
  people: Person[];
};

const FILTERS = [
  ["ALL", "Everyone"],
  ["IN", "Used the app"],
  ["OUT", "Not used"],
  ["OPEN", "Has open tasks"],
  ["LATE", "Has overdue tasks"],
] as const;

const thisMonth = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
};

const monthChoices = (today: string) => {
  const [year, month] = today.split("-").map(Number);
  return Array.from({ length: 6 }, (_, index) => {
    const date = new Date(Date.UTC(year, month - 1 - index, 1));
    const key = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
    const label = date.toLocaleDateString("en-IN", { month: "short", year: "numeric", timeZone: "UTC" });
    return { key, label };
  });
};

/** Calendar cells for one month: leading blanks, then day 1 through the last day. */
function monthGrid(month: string, today: string, days: { day: number; logged: boolean }[]) {
  const [year, mon] = month.split("-").map(Number);
  const pad = new Date(Date.UTC(year, mon - 1, 1)).getUTCDay();
  const logged = new Set(days.filter((item) => item.logged).map((item) => item.day));
  const last = days.length || new Date(Date.UTC(year, mon, 0)).getUTCDate();
  const todayDay = today.startsWith(month) ? Number(today.slice(8, 10)) : last;
  const cells: ({ day: number; logged: boolean; future: boolean } | null)[] = Array.from({ length: pad }, () => null);
  for (let day = 1; day <= last; day += 1) cells.push({ day, logged: logged.has(day), future: day > todayDay });
  return cells;
}

const spanLabel = (start: string, end: string) => {
  const part = (key: string) => {
    const day = Number(key.slice(8, 10));
    const name = new Date(`${key}T12:00:00Z`).toLocaleDateString("en-IN", { month: "short", timeZone: "UTC" });
    return { day, name };
  };
  const from = part(start);
  const to = part(end);
  return from.name === to.name ? `${from.day}–${to.day} ${to.name}` : `${from.day} ${from.name}–${to.day} ${to.name}`;
};

export default function UserReportPage() {
  const [view, setView] = useState<"day" | "month">("day");
  const [day, setDay] = useState("");
  const [month, setMonth] = useState(thisMonth);
  const [filter, setFilter] = useState<(typeof FILTERS)[number][0]>("ALL");
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState("");
  const reportPath = view === "month" ? `/reports/users?month=${encodeURIComponent(month)}` : `/reports/users${day ? `?day=${encodeURIComponent(day)}` : ""}`;
  const { data, error, reload } = useApi<Report>(reportPath);
  if (!data) return error ? <LoadFailed error={error} retry={reload} /> : <Loading />;

  const tz = data.timeZone;
  const time = (value: string | Date | null) => (value ? new Date(value).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", timeZone: tz }) : "—");
  const when = (value: string | Date | null) =>
    value ? new Date(value).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", timeZone: tz }) : "Never in this report";
  const dayLabel = (key: string) => new Date(`${key}T12:00:00Z`).toLocaleDateString("en-IN", { weekday: "short", day: "2-digit", month: "short", timeZone: "UTC" });
  const isToday = data.day === data.today;
  const needle = query.trim().toLowerCase();
  const people = data.people
    .filter((person) =>
      filter === "IN" ? person.loggedIn : filter === "OUT" ? !person.loggedIn : filter === "OPEN" ? person.counts.open > 0 : filter === "LATE" ? person.counts.overdue > 0 : true,
    )
    .filter((person) => !needle || [person.name, person.email, person.designation, roleTitle(person)].join(" ").toLowerCase().includes(needle))
    .sort((a, b) => b.counts.overdue - a.counts.overdue || b.counts.open - a.counts.open || Number(b.loggedIn) - Number(a.loggedIn) || a.name.localeCompare(b.name));
  const count = (key: (typeof FILTERS)[number][0]) =>
    data.people.filter((person) =>
      key === "IN" ? person.loggedIn : key === "OUT" ? !person.loggedIn : key === "OPEN" ? person.counts.open > 0 : key === "LATE" ? person.counts.overdue > 0 : true,
    ).length;

  const download = () => {
    const header = ["#", "Name", "Role", "Designation", "Email", data.month ? `Used the app in ${data.month}` : `Used the app on ${data.day}`, "First seen", "Last seen", "Sign-ins", "Requests", "Last seen ever", "Open tasks", "Overdue", data.month ? "Due that month" : "Due that day", data.month ? "Assigned that month" : "Assigned that day", data.month ? "Done that month" : "Done that day", "Completed (all time)", "Assigned (all time)", ...(data.month ? (data.people[0]?.weeks ?? []).map((item) => spanLabel(item.start, item.end)) : data.week.map((key) => dayLabel(key)))];
    const userRows = data.people.map((person, index) => [
      index + 1,
      person.name,
      roleTitle(person),
      person.designation,
      person.email,
      person.loggedIn ? "Yes" : "No",
      person.loggedIn ? time(person.firstSeenAt) : "",
      person.loggedIn ? time(person.lastSeenAt) : "",
      person.signIns,
      person.requests,
      person.lastSeenEver ? when(person.lastSeenEver) : "Not seen",
      person.counts.open,
      person.counts.overdue,
      person.counts.dueOnDay,
      person.counts.assignedOnDay,
      person.counts.doneOnDay,
      person.counts.completedTotal,
      person.counts.assignedTotal,
      ...(data.month ? person.weeks.map((item) => item.signIns) : person.week.map((item) => (item.active ? "Used" : "—"))),
    ]);
    const taskRows = data.people.flatMap((person) =>
      person.tasks.map((task) => [person.name, roleTitle(person), task.recordId, task.project, task.client, STAGE[task.stage] ?? task.title, TASK[task.status]?.label ?? task.status, task.dueAt ? when(task.dueAt) : "Portal deadline", task.overdue ? "Overdue" : ""]),
    );
    const t = data.totals;
    downloadXlsx(`user-usage-report-${data.day}.xlsx`, [
      {
        name: "Summary",
        rows: [
          [`User usage and task report · ${dayLabel(data.day)}`],
          [`Time zone ${tz} · usage recorded since ${data.trackingSince ? dayLabel(data.trackingSince) : "today"}`],
          [],
          ["Count", "People"],
          ["Active users", t.users],
          ["Used the app", t.loggedIn],
          ["Did not use the app", t.notLoggedIn],
          ["People with open tasks", count("OPEN")],
          ["People with overdue tasks", count("LATE")],
          [],
          ["Tasks", "Count"],
          ["Open tasks (all people)", t.openTasks],
          ["Overdue", t.overdue],
          ["Due that day", t.dueOnDay],
          ["Done that day", t.doneOnDay],
        ],
        styles: ["t", "", "", "h", "", "", "", "", "", "", "h"],
      },
      { name: "Users", rows: [header, ...userRows], styles: ["h"], freezeHeader: true },
      { name: "Not used the app", rows: [header, ...userRows.filter((row) => row[5] === "No")], styles: ["h"], freezeHeader: true },
      { name: "Open tasks", rows: [["Person", "Role", "Tender", "Project", "Client", "Step", "Status", "Due", "Overdue"], ...taskRows], styles: ["h"], freezeHeader: true },
    ]);
  };

  const cards = [
    { key: "ALL", icon: "👥", tone: "blue", value: data.totals.users, label: "Active users", sub: `${count("OPEN")} have open tasks` },
    { key: "IN", icon: "✅", tone: "green", value: data.month ? data.totals.signIns : data.totals.loggedIn, label: data.month ? "Sign-ins this month" : isToday ? "Used the app today" : "Used the app that day", sub: data.month ? `${data.totals.loggedIn} people signed in` : `${data.totals.users ? Math.round((data.totals.loggedIn / data.totals.users) * 100) : 0}% of users` },
    { key: "OUT", icon: "💤", tone: "slate", value: data.totals.notLoggedIn, label: data.month ? "Did not sign in" : isToday ? "Not used today" : "Did not use the app", sub: "no sign-in or activity" },
    { key: "OPEN", icon: "📋", tone: "violet", value: data.totals.openTasks, label: "Open tasks", sub: `${data.totals.dueOnDay} due ${data.month ? "this month" : isToday ? "today" : "that day"}` },
    { key: "LATE", icon: "⏰", tone: "red", value: data.totals.overdue, label: "Overdue tasks", sub: `${count("LATE")} people behind` },
    { key: "DONE", icon: "🏁", tone: "ember", value: data.totals.doneOnDay, label: data.month ? "Done this month" : isToday ? "Done today" : "Done that day", sub: "tasks completed" },
  ] as const;

  return (
    <>
      <header className="page-head">
        <div>
          <h1>User usage report</h1>
          <p>
            {data.month
              ? `Sign-ins in ${monthChoices(data.today).find((item) => item.key === data.month)?.label ?? data.month}, with each week listed on the person. Usage is recorded from ${data.trackingSince ? dayLabel(data.trackingSince) : "today"}.`
              : `Who used the app on the day and each person's tender tasks. A sign-in lasts a week, so "used the app" means they opened it that day. Usage is recorded from ${data.trackingSince ? dayLabel(data.trackingSince) : "today"}; days before that show as not used.`}
          </p>
        </div>
        <div className="ur-tools">
          <div className="tabs gem-tabs ur-view" role="tablist" aria-label="Report period">
            <button type="button" role="tab" aria-selected={view === "day"} className={`tab ${view === "day" ? "active" : ""}`} onClick={() => setView("day")}>
              Day
            </button>
            <button type="button" role="tab" aria-selected={view === "month"} className={`tab ${view === "month" ? "active" : ""}`} onClick={() => setView("month")}>
              Month
            </button>
          </div>
          {view === "day" ? (
            <label className="ur-day">
              <span>Day</span>
              <input type="date" value={day || data.day} max={data.today} onChange={(event) => setDay(event.target.value)} />
            </label>
          ) : (
            <div className="ur-months" role="tablist" aria-label="Month">
              {monthChoices(data.today).map((item) => (
                <button key={item.key} type="button" role="tab" aria-selected={data.month === item.key} className={data.month === item.key ? "is-on" : ""} onClick={() => setMonth(item.key)}>
                  {item.label}
                </button>
              ))}
            </div>
          )}
          {view === "day" && !isToday ? (
            <button type="button" className="btn ghost" onClick={() => setDay("")}>
              Today
            </button>
          ) : null}
          <button type="button" className="sk-download" onClick={download} title="Excel: summary, every user, people who did not use the app, and all open tasks">
            <span aria-hidden>⬇</span>
            <span>
              <b>Download Excel</b>
              <small>Summary + users + open tasks</small>
            </span>
          </button>
        </div>
      </header>

      <div className="sk-grid ur-cards">
        {cards.map((card) => {
          const active = card.key !== "DONE" && filter === card.key;
          return (
            <div
              key={card.key}
              role="button"
              tabIndex={0}
              className={`sk-card tone-${card.tone}${active ? " is-active" : ""}`}
              aria-pressed={active}
              onClick={() => card.key !== "DONE" && setFilter(card.key)}
              onKeyDown={(event) => {
                if ((event.key === "Enter" || event.key === " ") && card.key !== "DONE") {
                  event.preventDefault();
                  setFilter(card.key);
                }
              }}
            >
              <span className="sk-icon" aria-hidden>
                {card.icon}
              </span>
              <b className="sk-value">{card.value}</b>
              <span className="sk-label">{card.label}</span>
              <small className="sk-sub">{card.sub}</small>
              {card.key !== "DONE" ? <span className="sk-go">Show people →</span> : null}
            </div>
          );
        })}
      </div>

      <div className="ur-bar">
        <div className="tabs gem-tabs" role="tablist" aria-label="People">
          {FILTERS.map(([key, label]) => (
            <button key={key} type="button" role="tab" aria-selected={filter === key} className={`tab ${filter === key ? "active" : ""}`} onClick={() => setFilter(key)}>
              {label}
              <span className="cnt">{count(key)}</span>
            </button>
          ))}
        </div>
        <input type="search" placeholder="Search name, email or role…" value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Search people" />
      </div>

      {people.length === 0 ? <p className="panel empty">Nobody matches this filter.</p> : null}
      <ul className="ur-grid">
        {people.map((person, index) => {
          const tone = person.counts.overdue ? "red" : person.loggedIn ? "green" : "gray";
          const expanded = open === person.id;
          const initials = person.name
            .split(/\s+/)
            .filter(Boolean)
            .slice(0, 2)
            .map((word) => word[0]?.toUpperCase())
            .join("");
          return (
            <li key={person.id} className={`ur-card tone-${tone}${expanded ? " is-open" : ""}`} style={{ "--r": Math.min(index, 14) } as CSSProperties}>
              <div className="ur-top">
                <span className={`ur-avatar${person.loggedIn ? " on" : ""}`} aria-hidden>
                  {initials || "?"}
                </span>
                <span className="ur-who">
                  <b>{person.name}</b>
                  {person.designation ? <small>{person.designation}</small> : null}
                  {person.role !== "GROUP_CEO" && roleTitle(person) !== person.designation ? <small>{roleTitle(person)}</small> : null}
                  <small className="ur-mail">{person.email}</small>
                </span>
                <span className={`ur-state ${person.loggedIn ? "on" : "off"}`}>{person.loggedIn ? (data.month ? "● Signed in" : "● Used the app") : data.month ? "○ No sign-in" : "○ Not used"}</span>
              </div>
              {data.month ? (
                <>
                  <p className="ur-seen">
                    <b>{person.signIns}</b> sign-in{person.signIns === 1 ? "" : "s"} this month
                  </p>
                  <div className="ur-cal" aria-label="Days 1 to the end of the month">
                    {["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].map((name) => (
                      <span key={name} className="ur-cal-h">
                        {name}
                      </span>
                    ))}
                    {monthGrid(data.month, data.today, person.calendar).map((cell, index) =>
                      cell ? (
                        <span key={cell.day} className={`ur-cal-d${cell.future ? " later" : cell.logged ? " yes" : " no"}`} title={cell.future ? `${cell.day}: not yet` : `${cell.day}: ${cell.logged ? "logged in" : "not logged in"}`}>
                          <b>{cell.day}</b>
                          {cell.future ? null : <em>{cell.logged ? "✓" : "✗"}</em>}
                        </span>
                      ) : (
                        <span key={`blank-${index}`} className="ur-cal-d blank" />
                      ),
                    )}
                  </div>
                </>
              ) : (
                <>
                  <p className="ur-seen">
                    {person.loggedIn ? (
                      <>
                        {time(person.firstSeenAt)} – {time(person.lastSeenAt)}
                        {person.signIns ? ` · ${person.signIns} sign-in${person.signIns === 1 ? "" : "s"}${person.method ? ` (${person.method === "REFEXONE" ? "Refex One" : "password"})` : ""}` : " · already signed in"}
                      </>
                    ) : (
                      <>Last seen: {person.lastSeenEver ? when(person.lastSeenEver) : "not since usage recording began"}</>
                    )}
                  </p>
                  <span className="ur-week" aria-label="Last 7 days">
                    {person.week.map((item) => (
                      <i key={item.day} className={item.active ? "yes" : "no"} title={`${dayLabel(item.day)}: ${item.active ? "logged in" : "not logged in"}`}>
                        {dayLabel(item.day).slice(0, 2)}
                        <em>{item.active ? "✓" : "✗"}</em>
                      </i>
                    ))}
                  </span>
                </>
              )}
              <span className="ur-stats">
                <span className={person.counts.open ? "warm" : ""}>
                  <b>{person.counts.open}</b>
                  <small>Open</small>
                </span>
                <span className={person.counts.overdue ? "hot" : ""}>
                  <b>{person.counts.overdue}</b>
                  <small>Overdue</small>
                </span>
                <span>
                  <b>{person.counts.dueOnDay}</b>
                  <small>Due {data.month ? "in month" : isToday ? "today" : "that day"}</small>
                </span>
                <span className={person.counts.doneOnDay ? "good" : ""}>
                  <b>{person.counts.doneOnDay}</b>
                  <small>Done</small>
                </span>
              </span>
              <span className="ur-total">
                {person.counts.assignedTotal} assigned in all · {person.counts.completedTotal} completed
              </span>
              {person.tasks.length ? (
                <button type="button" className="ws-btn primary ur-toggle" onClick={() => setOpen(expanded ? "" : person.id)} aria-expanded={expanded}>
                  {expanded ? "Hide tasks" : `Show ${person.tasks.length} open task${person.tasks.length === 1 ? "" : "s"}`}
                </button>
              ) : (
                <span className="ur-none">No open tasks</span>
              )}
              {expanded ? (
                <ul className="ur-tasks">
                  {person.tasks.map((task) => (
                    <li key={task.id} className={task.overdue ? "late" : ""}>
                      <Link to={`/tenders/${task.tenderId}?tab=overview&task=${task.id}`}>
                        <b>{task.recordId}</b> · {STAGE[task.stage] ?? task.title}
                      </Link>
                      <small>{task.project || task.client || "Untitled"}</small>
                      <small className={task.overdue ? "text-bad" : "muted"}>{task.dueAt ? `${task.overdue ? "Overdue since" : "Due"} ${when(task.dueAt)}` : "Uses the portal deadline"}</small>
                    </li>
                  ))}
                </ul>
              ) : null}
            </li>
          );
        })}
      </ul>
    </>
  );
}

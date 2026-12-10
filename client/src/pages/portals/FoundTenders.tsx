import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useApi } from "@client/api/client";
import type { CalendarJson } from "@client/lib/types";
import { LoadFailed, Loading } from "@client/components/base/loading";
import { formatDay, formatWhen } from "@client/utils/calendar";
import { inr } from "@client/utils/money";

type Source = "WEBSITE" | "GEM";
type Row = {
  id: string;
  source: Source;
  title: string;
  organisation: string;
  refNo: string;
  site: string;
  link: string;
  keyword: string;
  value: number | null;
  closingAt: Date | null;
  status: string;
  tenderId: string;
  recordId: string;
  firstSeenAt: Date;
  lastSeenAt: Date;
};
type Run = { startedAt: Date; finishedAt: Date | null; status: string } | null;
type Data = { calendar: CalendarJson; lastRun: Record<Source, Run>; rows: Row[] };

/** What counts as "new": found in each source's latest search, found today, or found in the last 7 days. */
const SINCE = [
  ["run", "Latest search"],
  ["today", "Today"],
  ["week", "Last 7 days"],
] as const;
type Since = (typeof SINCE)[number][0];
type View = "new" | "old" | "all";

const STATUS: Record<string, { label: string; tone: string }> = {
  NEW: { label: "To review", tone: "warn" },
  IMPORTED: { label: "Added", tone: "good" },
  IGNORED: { label: "Ignored", tone: "neutral" },
  FAILED: { label: "Failed", tone: "bad" },
};

function dayKey(date: Date, timeZone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

export default function FoundTendersPage({ embedded = false }: { embedded?: boolean } = {}) {
  const { data, error, reload } = useApi<Data>("/found-tenders");
  const [view, setView] = useState<View>("new");
  const [since, setSince] = useState<Since>("run");
  const [source, setSource] = useState<"" | Source>("");
  const [text, setText] = useState("");

  const isNew = useMemo(() => {
    if (!data) return () => false;
    const zone = data.calendar.timeZone;
    const today = dayKey(new Date(), zone);
    const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    return (row: Row) => {
      const seen = new Date(row.firstSeenAt);
      if (since === "today") return dayKey(seen, zone) === today;
      if (since === "week") return seen.getTime() >= weekAgo;
      const run = data.lastRun[row.source];
      return run ? seen.getTime() >= new Date(run.startedAt).getTime() : dayKey(seen, zone) === today;
    };
  }, [data, since]);

  if (!data) return error ? <LoadFailed error={error} retry={reload} /> : <Loading />;
  const zone = data.calendar.timeZone;
  const needle = text.trim().toLowerCase();
  const filtered = data.rows.filter(
    (row) =>
      (!source || row.source === source) &&
      (!needle || [row.title, row.organisation, row.refNo, row.site, row.keyword].some((part) => part.toLowerCase().includes(needle))),
  );
  const fresh = filtered.filter(isNew);
  const counts: Record<View, number> = { new: fresh.length, old: filtered.length - fresh.length, all: filtered.length };
  const shown = view === "all" ? filtered : view === "new" ? fresh : filtered.filter((row) => !isNew(row));
  const runLine = (["WEBSITE", "GEM"] as const)
    .map((key) => {
      const run = data.lastRun[key];
      const name = key === "GEM" ? "GeM" : "Websites";
      return run ? `${name}: latest search ${formatWhen(run.startedAt, zone)}${run.finishedAt ? "" : " (running)"}` : `${name}: not searched yet`;
    })
    .join(" · ");

  return (
    <section className={embedded ? "aid-list" : undefined}>
      {embedded ? (
        <header className="panel-head aid-list-head">
          <h2>
            Tenders <small className="muted">new and already found · {runLine}</small>
          </h2>
          <button className="btn ghost" type="button" onClick={() => void reload()}>
            Refresh
          </button>
        </header>
      ) : (
      <header className="page-head">
        <div>
          <h1>Found tenders</h1>
          <p>
            Every tender the website and GeM searches have found. <strong>New</strong> tenders were found for the first time in the period you pick; <strong>Already found</strong> tenders were
            found earlier. {runLine}
          </p>
        </div>
        <button className="btn ghost" type="button" onClick={() => void reload()}>
          Refresh
        </button>
      </header>
      )}

      <div className="tabs" role="tablist" aria-label="New or already found">
        {(
          [
            ["new", "New"],
            ["old", "Already found"],
            ["all", "All"],
          ] as const
        ).map(([key, label]) => (
          <button key={key} type="button" role="tab" aria-selected={view === key} className={`tab ${view === key ? "active" : ""}`} onClick={() => setView(key)}>
            {label}
            <span className="cnt">{counts[key]}</span>
          </button>
        ))}
      </div>

      <div className="filters panel">
        <input type="search" placeholder="Search title, organisation, number, site or keyword" value={text} onChange={(event) => setText(event.target.value)} />
        <select value={since} onChange={(event) => setSince(event.target.value as Since)} aria-label="New means found in">
          {SINCE.map(([key, label]) => (
            <option key={key} value={key}>
              New = found in: {label}
            </option>
          ))}
        </select>
        <select value={source} onChange={(event) => setSource(event.target.value as "" | Source)} aria-label="Source">
          <option value="">Websites and GeM</option>
          <option value="WEBSITE">Websites only</option>
          <option value="GEM">GeM only</option>
        </select>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Tender</th>
              <th>Site</th>
              <th>Keyword</th>
              <th>Value</th>
              <th>Closes</th>
              <th>First found</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 ? (
              <tr>
                <td colSpan={7} className="empty">
                  {view === "new" ? "No new tenders in this period." : "No tenders here."}
                </td>
              </tr>
            ) : null}
            {shown.map((row) => {
              const status = STATUS[row.status] ?? { label: row.status.toLowerCase(), tone: "neutral" };
              return (
                <tr key={`${row.source}-${row.id}`}>
                  <td>
                    {isNew(row) ? <span className="pill info">New</span> : null}{" "}
                    {row.link ? (
                      <a href={row.link} target="_blank" rel="noreferrer">
                        {row.title || "(no title)"}
                      </a>
                    ) : (
                      row.title || "(no title)"
                    )}
                    <div className="muted">{[row.organisation, row.refNo].filter(Boolean).join(" · ")}</div>
                  </td>
                  <td>{row.site || "—"}</td>
                  <td>{row.keyword || "—"}</td>
                  <td>{row.value == null ? <span className="muted">Not given</span> : inr(row.value)}</td>
                  <td>{formatDay(row.closingAt, zone)}</td>
                  <td>{formatWhen(row.firstSeenAt, zone)}</td>
                  <td>
                    <span className={`pill ${status.tone}`}>{status.label}</span>
                    {row.tenderId && row.recordId ? (
                      <div>
                        <Link to={`/tenders/${row.tenderId}`}>{row.recordId}</Link>
                      </div>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

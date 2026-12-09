import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { apiGet, apiJson, apiUrl } from "@client/api/client";
import { useActor } from "@client/api/session";
import { LoadFailed, Loading } from "@client/components/base/loading";
import { GemResults } from "@client/components/feature/gem-results";
import { OVERALL } from "@client/lib/labels";

type Row = {
  tenderId: string;
  recordId: string;
  projectName: string;
  clientName: string;
  overallStatus: string;
  bidSubmissionEnd: string | Date | null;
  bidNumber: string;
  status: string;
  published: boolean;
  stage: "none" | "technical" | "financial";
  blocked: boolean;
  source: string;
  checkedAt: string | Date;
  sellers: number;
  qualified: number;
  l1: string;
};
type Watch = { lastRunAt: string | Date; checked: number; updated: number; blocked: boolean; running: boolean };
type Data = { rows: Row[]; watch: Watch };

type Filter = "all" | "financial" | "technical" | "waiting" | "blocked";
const FILTERS: { key: Filter; label: string; tone: string; test: (row: Row) => boolean }[] = [
  { key: "all", label: "All GeM tenders", tone: "", test: () => true },
  { key: "financial", label: "Price results", tone: "good", test: (row) => row.stage === "financial" },
  { key: "technical", label: "Technical only", tone: "info", test: (row) => row.stage === "technical" },
  { key: "waiting", label: "Waiting", tone: "warn", test: (row) => row.stage === "none" && !row.blocked },
  { key: "blocked", label: "GeM blocked", tone: "bad", test: (row) => row.stage === "none" && row.blocked },
];

const when = (value: string | Date | null) =>
  value ? new Date(value).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";

const stagePill = (row: Row) => {
  if (row.stage === "financial") return <span className="pill good">Price results published</span>;
  if (row.stage === "technical") return <span className="pill info">Technical results published</span>;
  if (row.blocked) return <span className="pill bad">GeM blocked the check</span>;
  return <span className="pill neutral">{row.status}</span>;
};

/** Administrator: GeM bid results of every tender in the pipeline, in one place. */
export default function GemResultsAdminPage() {
  const actor = useActor();
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState("");
  const [running, setRunning] = useState(false);

  const reload = useCallback(() => {
    apiGet<Data>("/gem-results")
      .then((next) => {
        setData(next);
        setError(null);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err : new Error(String(err))));
  }, []);
  useEffect(() => reload(), [reload]);

  // The 15-minute GeM check pushes here when any tender's results change.
  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const stream = new EventSource(apiUrl("/gem-results/stream"), { withCredentials: true });
    stream.addEventListener("result", () => reload());
    return () => stream.close();
  }, [reload]);

  const runNow = async () => {
    setRunning(true);
    try {
      await apiJson("/gem-results/watch", "POST");
    } catch {
      /* the list shows what happened */
    }
    setRunning(false);
    reload();
  };

  const rows = useMemo(() => {
    const test = FILTERS.find((item) => item.key === filter)!.test;
    const text = search.trim().toLowerCase();
    return (data?.rows ?? []).filter(
      (row) => test(row) && (!text || [row.recordId, row.projectName, row.clientName, row.bidNumber, row.l1].some((value) => value.toLowerCase().includes(text))),
    );
  }, [data, filter, search]);

  if (actor.role !== "ADMIN") return <p className="panel">GeM results are limited to the system administrator.</p>;
  if (error && !data) return <LoadFailed error={error} retry={reload} />;
  if (!data) return <Loading />;

  const watch = data.watch;
  return (
    <>
      <header className="page-head">
        <div>
          <h1>GeM bid results</h1>
          <p>
            Results GeM published for every tender in the pipeline that has a GEM/… bid number. GeM is checked automatically every 15 minutes; this page
            updates on its own when new results come in.
          </p>
        </div>
        <div className="actions">
          <button type="button" className="btn ghost" onClick={() => reload()}>
            Refresh
          </button>
          <button type="button" className="btn" onClick={() => void runNow()} disabled={running || watch.running}>
            {running || watch.running ? "Checking GeM…" : "Check GeM now"}
          </button>
        </div>
      </header>

      <p className={`banner ${watch.blocked ? "warn" : "neutral"}`}>
        {watch.lastRunAt ? (
          <>
            Last automatic check {when(watch.lastRunAt)}: {watch.checked} tender(s) checked, {watch.updated} updated.
            {watch.blocked ? " GeM blocked the check, so it will try again in 15 minutes. You can still open a tender and upload the result page saved from GeM." : ""}
          </>
        ) : (
          "The automatic check has not run since the server started. It runs a minute after start-up, then every 15 minutes."
        )}
      </p>

      <div className="mail-counts">
        {FILTERS.map((item) => (
          <button key={item.key} type="button" className={`mail-count ${item.tone} ${filter === item.key ? "on" : ""}`} onClick={() => setFilter(item.key)}>
            <span>{item.label}</span>
            <b>{data.rows.filter(item.test).length}</b>
          </button>
        ))}
      </div>

      <section className="panel mail-filters">
        <input type="search" placeholder="Search record, tender, client, GeM number or L1 seller" value={search} onChange={(event) => setSearch(event.target.value)} />
      </section>

      <section className="panel">
        <div className="table-wrap flat">
          <table className="mail-table">
            <thead>
              <tr>
                <th>Tender</th>
                <th>GeM bid</th>
                <th>Bid deadline</th>
                <th>Result</th>
                <th>Sellers</th>
                <th>L1</th>
                <th>Last checked</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.length ? null : (
                <tr>
                  <td colSpan={8} className="muted">
                    No tenders here.
                  </td>
                </tr>
              )}
              {rows.map((row) => (
                <Fragment key={row.tenderId}>
                  <tr>
                    <td>
                      <Link to={`/tenders/${row.tenderId}`}>
                        <b>{row.recordId}</b>
                      </Link>
                      <div className="muted">{row.projectName.length > 90 ? `${row.projectName.slice(0, 90)}…` : row.projectName}</div>
                      <div className="muted">
                        {row.clientName}
                        {OVERALL[row.overallStatus] ? ` · ${OVERALL[row.overallStatus].label}` : ""}
                      </div>
                    </td>
                    <td>{row.bidNumber}</td>
                    <td>{when(row.bidSubmissionEnd)}</td>
                    <td>{stagePill(row)}</td>
                    <td>{row.sellers ? `${row.sellers}${row.qualified ? ` (${row.qualified} qualified)` : ""}` : "—"}</td>
                    <td>{row.l1 || "—"}</td>
                    <td>
                      {when(row.checkedAt || null)}
                      {row.source === "saved" ? <div className="muted">uploaded by hand</div> : null}
                    </td>
                    <td>
                      <button type="button" className="btn ghost" onClick={() => setOpen(open === row.tenderId ? "" : row.tenderId)}>
                        {open === row.tenderId ? "Hide" : "Details"}
                      </button>
                    </td>
                  </tr>
                  {open === row.tenderId ? (
                    <tr>
                      <td colSpan={8}>
                        <GemResults tenderId={row.tenderId} onSummary={() => reload()} />
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

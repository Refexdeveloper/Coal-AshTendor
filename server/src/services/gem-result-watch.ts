import { EventEmitter } from "events";
import { db } from "../db";
import { GEM_NUMBER, gemNumberOf, gemResultForNumber, knownResult, savedResult, type GemResult } from "./gem-result";

/**
 * Every 15 minutes, checks GeM for the results of tenders in the pipeline whose bid deadline has passed, and tells
 * open tender pages (over /api/gem-results/stream) when a tender's GeM results change, so they update without a reload.
 *
 * GeM limits automatic requests from servers. When it blocks a check the round stops at once (no hammering) and the
 * next round tries again; the tender page keeps offering "Upload result page from GeM" meanwhile.
 */

const EVERY_MS = 15 * 60 * 1000;
/** Results usually come within weeks of the deadline; older tenders are not checked again. */
const LOOK_BACK_DAYS = 120;
/** A pause between GeM requests, so a round is gentle on GeM. */
const GAP_MS = 4000;

export type GemResultEvent = { tenderId: string; bidNumber: string; status: string; published: boolean; checkedAt: string };

export const gemResultEvents = new EventEmitter();
gemResultEvents.setMaxListeners(0);

export type WatchState = { lastRunAt: string; checked: number; updated: number; blocked: boolean; running: boolean };
const state: WatchState = { lastRunAt: "", checked: 0, updated: 0, blocked: false, running: false };
export const gemWatchState = () => ({ ...state });

/** What a tender page cares about: the stage and how many rows GeM published. */
const fingerprint = (result: GemResult) =>
  `${result.status}|${result.pages.map((page) => page.sections.map((section) => section.tables.map((table) => table.rows.length).join(",")).join(";")).join("/")}`;

const last = new Map<string, string>();

async function candidates() {
  const now = new Date();
  const since = new Date(now.getTime() - LOOK_BACK_DAYS * 24 * 60 * 60 * 1000);
  const rows = (await db.$queryRaw`SELECT id FROM \`Tender\` WHERE bidSubmissionEnd IS NOT NULL AND bidSubmissionEnd < ${now} AND bidSubmissionEnd > ${since} ORDER BY bidSubmissionEnd DESC`) as {
    id: string;
  }[];
  const list: { tenderId: string; bidNumber: string }[] = [];
  for (const row of rows) {
    const bidNumber = await gemNumberOf(row.id).catch(() => "");
    if (bidNumber) list.push({ tenderId: row.id, bidNumber });
  }
  return list;
}

export async function checkGemResults() {
  if (state.running) return gemWatchState();
  state.running = true;
  let checked = 0;
  let updated = 0;
  let blocked = false;
  try {
    for (const { tenderId, bidNumber } of await candidates()) {
      const kept = await savedResult(bidNumber);
      // Final results (prices and ranks) do not change again.
      if (kept?.published && /financial/i.test(kept.status)) {
        last.set(tenderId, fingerprint(kept));
        continue;
      }
      let result: GemResult;
      try {
        result = await gemResultForNumber(bidNumber, true);
      } catch (error) {
        console.warn("[gem-results]", bidNumber, error instanceof Error ? error.message : error);
        continue;
      }
      checked += 1;
      if (result.blocked && !result.pages.length) {
        blocked = true;
        break;
      }
      const print = fingerprint(result);
      if (last.get(tenderId) !== print) {
        if (last.has(tenderId) || result.published) updated += 1;
        last.set(tenderId, print);
        const event: GemResultEvent = { tenderId, bidNumber, status: result.status, published: result.published, checkedAt: result.checkedAt };
        gemResultEvents.emit("result", event);
      }
      await new Promise((resolve) => setTimeout(resolve, GAP_MS));
    }
  } finally {
    Object.assign(state, { lastRunAt: new Date().toISOString(), checked, updated, blocked, running: false });
  }
  console.log(`[gem-results] checked ${checked} tender(s), ${updated} updated${blocked ? "; GeM blocked the check, trying again next round" : ""}`);
  return gemWatchState();
}

export function startGemResultWatch() {
  if (process.env.GEM_RESULT_WATCH === "false") return;
  const run = () => void checkGemResults().catch((error) => console.error("[gem-results] Check failed", error));
  setTimeout(run, 60 * 1000).unref();
  setInterval(run, EVERY_MS).unref();
}

export type GemResultRow = {
  tenderId: string;
  recordId: string;
  projectName: string;
  clientName: string;
  overallStatus: string;
  bidSubmissionEnd: string | null;
  bidNumber: string;
  status: string;
  published: boolean;
  stage: "none" | "technical" | "financial";
  blocked: boolean;
  source: string;
  checkedAt: string;
  sellers: number;
  qualified: number;
  l1: string;
};

const tablesIn = (result: GemResult, pattern: RegExp) =>
  result.pages.flatMap((page) => page.sections.filter((section) => pattern.test(section.title)).flatMap((section) => section.tables.filter((table) => table.rows.length)));

/** The L1 seller and price of a financial table, when GeM printed one. */
function l1Of(result: GemResult) {
  for (const table of tablesIn(result, /financial/i)) {
    const rankCol = table.columns.findIndex((column) => /rank/i.test(column));
    const row = rankCol >= 0 ? table.rows.find((cells) => /^l1$/i.test(cells[rankCol] ?? "")) : table.rows[0];
    if (!row) continue;
    const seller = row.find((cell, index) => index !== rankCol && /[a-z]{3}/i.test(cell) && !cell.startsWith("₹")) ?? "";
    const price = row.find((cell) => cell.startsWith("₹")) ?? "";
    return [seller, price].filter(Boolean).join(" · ");
  }
  return "";
}

/** Every tender in the pipeline that carries a GeM bid number, with what is known of its GeM results (GeM is not asked). */
export async function gemResultRows(): Promise<GemResultRow[]> {
  const tenders = (await db.$queryRaw`SELECT id, recordId, projectName, clientName, overallStatus, bidSubmissionEnd FROM \`Tender\` ORDER BY bidSubmissionEnd DESC`) as {
    id: string;
    recordId: string;
    projectName: string;
    clientName: string;
    overallStatus: string;
    bidSubmissionEnd: Date | null;
  }[];
  const gemTenders = new Set<string>();
  for (const row of (await db.$queryRaw`SELECT DISTINCT tenderId FROM \`GemBid\` WHERE tenderId <> ''`) as { tenderId: string }[]) gemTenders.add(row.tenderId);
  for (const row of (await db.$queryRaw`SELECT DISTINCT tenderId FROM \`TenderField\` WHERE UPPER(CONCAT(COALESCE(correctedValue, ''), ' ', COALESCE(extractedValue, ''))) LIKE '%GEM/%'`) as {
    tenderId: string;
  }[])
    gemTenders.add(row.tenderId);
  const rows: GemResultRow[] = [];
  for (const tender of tenders) {
    if (!gemTenders.has(tender.id) && !GEM_NUMBER.test(tender.projectName ?? "")) continue;
    const bidNumber = await gemNumberOf(tender.id).catch(() => "");
    if (!bidNumber) continue;
    const result = await knownResult(bidNumber).catch(() => null);
    const technical = result ? tablesIn(result, /technical/i) : [];
    const financial = result ? tablesIn(result, /financial/i) : [];
    const statusCol = (columns: string[]) => columns.findIndex((column) => /^status$/i.test(column));
    rows.push({
      tenderId: tender.id,
      recordId: tender.recordId,
      projectName: tender.projectName,
      clientName: tender.clientName,
      overallStatus: tender.overallStatus,
      bidSubmissionEnd: tender.bidSubmissionEnd ? new Date(tender.bidSubmissionEnd).toISOString() : null,
      bidNumber,
      status: result?.status || "Not checked yet",
      published: Boolean(result?.published),
      stage: financial.length ? "financial" : technical.length ? "technical" : "none",
      blocked: Boolean(result?.blocked),
      source: result?.source ?? "",
      checkedAt: result?.checkedAt ?? "",
      sellers: technical.reduce((sum, table) => sum + table.rows.length, 0),
      qualified: technical.reduce((sum, table) => {
        const col = statusCol(table.columns);
        return sum + (col < 0 ? 0 : table.rows.filter((row) => /qualified$/i.test(row[col] ?? "") && !/not qualified|disqualified/i.test(row[col] ?? "")).length);
      }, 0),
      l1: result ? l1Of(result) : "",
    });
  }
  return rows;
}

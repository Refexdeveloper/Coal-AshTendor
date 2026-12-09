import { EventEmitter } from "events";
import { db } from "../db";
import { gemNumberOf, gemResultForNumber, savedResult, type GemResult } from "./gem-result";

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

import { db } from "../db";
import { CLOSED_OVERALL } from "../utils/labels";
import { applyPortalDeadline, attachSourceDocuments, notifyPortalDocuments } from "./domain";
import { sha256 } from "./files";
import { bidLinks, downloadBidDocument, downloadLinked, gemField, gemTime, liveGemBid, openGemSession, type GemLink } from "./gem";

/**
 * GeM bid updates. Every tender in the register that came from GeM is looked up on GeM again:
 *  - the bid closing date moved (an extension): the tender takes the new date, its bid submission task moves, a
 *    tender the old deadline closed opens again, and everyone on it is mailed old → new date;
 *  - new documents were linked from the bid (a corrigendum, a revised BOQ…): they are attached to the tender, with the
 *    updated bid document, and everyone is told.
 * What GeM showed last is kept on the tender (portalWatch), so each change is applied and mailed once.
 */

const EVERY_MS = 2 * 3600_000;
const PAUSE_MS = 800;
/** A tender closed by its deadline is still checked this long after it, in case GeM extends it late. */
const MISSED_WINDOW_MS = 30 * 864e5;
const GEM_NUMBER = /GEM\/\d{4}\/[A-Z]\/\d+/i;

type Watch = { end?: string; links?: string[]; checkedAt?: string };
type TenderRow = {
  id: string;
  recordId: string;
  tenderRef: string;
  externalTenderId: string;
  sourceUrl: string;
  portalName: string;
  overallStatus: string;
  bidStatus: string;
  bidSubmissionEnd: Date | null;
  portalWatch: string | null;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let running: Promise<unknown> | null = null;
let lastRun = 0;

/** Called as people use the app; checks at most every two hours, one pass at a time. */
export function maybeCheckGemUpdates() {
  if (running || Date.now() - lastRun < EVERY_MS) return;
  lastRun = Date.now();
  running = checkGemUpdates()
    .then((summary) => console.log(`[gem-updates] ${JSON.stringify(summary)}`))
    .catch((error) => {
      lastRun = Date.now() - EVERY_MS + 15 * 60_000; // GeM did not answer: try again in 15 minutes
      console.error("[gem-updates] failed", error);
    })
    .finally(() => {
      running = null;
    });
}

/** The GeM bid number of a tender, from its reference, ID or the bid it was imported from. */
async function bidNumberOf(tender: TenderRow) {
  const written = [tender.tenderRef, tender.externalTenderId].map((value) => GEM_NUMBER.exec(String(value || ""))?.[0]).find(Boolean);
  if (written) return written.toUpperCase();
  const bid = await db.gemBid.findFirst({ where: { tenderId: tender.id } });
  return bid?.bidNumber ? String(bid.bidNumber).toUpperCase() : "";
}

export async function checkGemUpdates(only?: string) {
  const actor = await db.user.findFirst({ where: { role: "ADMIN", active: true } });
  if (!actor) throw new Error("No active administrator to record GeM updates.");
  const open = CLOSED_OVERALL.filter((status) => status !== "NOT_BID_DEADLINE_MISSED");
  const all = (await db.tender.findMany({ where: { overallStatus: { notIn: open } } })) as TenderRow[];
  const tenders = all.filter((tender) => {
    if (only && tender.id !== only && tender.recordId !== only) return false;
    if (["BID_SUBMITTED_EVIDENCE_PENDING", "BID_SUBMITTED_EVIDENCE_RECORDED"].includes(tender.bidStatus)) return false;
    if (tender.overallStatus === "NOT_BID_DEADLINE_MISSED") return Boolean(tender.bidSubmissionEnd && Date.now() - new Date(tender.bidSubmissionEnd).getTime() < MISSED_WINDOW_MS);
    return /gem/i.test(tender.portalName) || /gem\.gov\.in/i.test(tender.sourceUrl) || GEM_NUMBER.test(`${tender.tenderRef} ${tender.externalTenderId}`);
  });
  const summary = { checked: 0, extended: 0, reopened: 0, documents: 0, notOnGem: 0, errors: 0 };
  // GeM often drops the first connection: a few tries before the pass gives up.
  let session: { token: string; cookies: string } | null = null;
  for (let attempt = 1; !session; attempt += 1) {
    try {
      session = await openGemSession();
    } catch (error) {
      if (attempt >= 3) throw error;
      await sleep(3000 * attempt);
    }
  }
  for (const tender of tenders) {
    const number = await bidNumberOf(tender);
    if (!number) continue;
    try {
      const result = await checkOne(actor, tender, number, session);
      summary.checked += 1;
      if (result === "missing") summary.notOnGem += 1;
      else {
        if (result.extended) summary.extended += 1;
        if (result.reopened) summary.reopened += 1;
        summary.documents += result.documents;
      }
    } catch (error) {
      summary.errors += 1;
      console.error(`[gem-updates] ${tender.recordId} ${number}`, error);
    }
    await sleep(PAUSE_MS);
  }
  return summary;
}

async function checkOne(actor: { id: string; name: string; role: string }, tender: TenderRow, number: string, session: { token: string; cookies: string }) {
  const doc = await liveGemBid(number, session);
  if (!doc) return "missing" as const;
  let watch: Watch = {};
  try {
    watch = JSON.parse(tender.portalWatch || "{}") as Watch;
  } catch {
    watch = {};
  }
  const end = gemTime(gemField(doc, "final_end_date_sort"));
  const current = tender.bidSubmissionEnd ? new Date(tender.bidSubmissionEnd).getTime() : null;
  const moved = Boolean(end.date && current && Math.abs(end.date.getTime() - current) >= 60_000 && end.text !== watch.end);

  // The bid document carries the links to its files; a new link is a new document.
  let pdf: Buffer | null = null;
  let links: GemLink[] = [];
  try {
    const file = await downloadBidDocument(doc);
    pdf = file.buffer;
    links = await bidLinks(pdf);
  } catch {
    /* GeM did not give the PDF this time: the date is still applied, documents are checked next pass */
  }
  const firstLook = !watch.links;
  const known = new Set(watch.links ?? []);
  // The first look only notes the links (they came with the import), unless the date moved: then every file is
  // fetched and only the ones not already on the tender are added.
  const wanted = moved ? links : firstLook ? [] : links.filter((link) => !known.has(link.url));

  const added: string[] = [];
  const files: { name: string; type: string; buffer: Buffer }[] = [];
  if (moved && pdf) {
    const day = end.text.slice(0, 10).replace(/\//g, "-");
    files.push({ name: `${number.replace(/[^A-Za-z0-9-]+/g, "-")}-updated-${day}.pdf`, type: "application/pdf", buffer: pdf });
  }
  for (const link of wanted) {
    await sleep(400);
    try {
      files.push(await downloadLinked(link, number));
    } catch {
      /* tried again when it is still new next pass */
      links = links.filter((item) => item.url !== link.url);
    }
  }
  for (const file of files) {
    if (await db.tenderDocument.findFirst({ where: { tenderId: tender.id, sha256: sha256(file.buffer) } })) continue;
    added.push(file.name);
  }
  if (added.length) {
    const actorRow = actor as Parameters<typeof attachSourceDocuments>[0];
    const fresh = files.filter((file) => added.includes(file.name));
    await attachSourceDocuments(actorRow, tender.id, fresh.filter((file) => file.name.includes("-updated-")), "NOTICE");
    await attachSourceDocuments(actorRow, tender.id, fresh.filter((file) => !file.name.includes("-updated-")), "GEM_LINKED");
  }

  let reopened = false;
  if (moved) {
    const note = added.length ? `Documents added from GeM: ${added.join(", ")}` : "";
    reopened = (await applyPortalDeadline(actor as Parameters<typeof applyPortalDeadline>[0], tender.id, end.text, note)).reopened;
  } else if (added.length) {
    await notifyPortalDocuments(actor as Parameters<typeof notifyPortalDocuments>[0], tender.id, added);
  }

  const next: Watch = { end: end.text || watch.end, links: pdf ? links.map((link) => link.url) : watch.links, checkedAt: new Date().toISOString() };
  await db.tender.update({ where: { id: tender.id }, data: { portalWatch: JSON.stringify(next) } });
  return { extended: moved, reopened, documents: added.length };
}

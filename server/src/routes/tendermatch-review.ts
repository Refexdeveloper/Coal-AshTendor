import { readFileSync } from "fs";
import path from "path";
import { Router } from "express";
import { db } from "../db";
import { repoRoot } from "../utils/root";
import { tenderMatchTendersList } from "../services/tendermatch-embed";
import { IGNORE_REASONS } from "../services/actions";
import { listingFingerprints, normId, normText } from "../services/listing-fingerprint";

/**
 * Portal review for TenderMatch's "Matching tenders": each TenderMatch tender a person opens becomes a row of the
 * portal's website search results (SiteTender, key "tm:<TenderMatch key>"), so the portal's own documents, Import as
 * tender and Ignore work on it, and the table shows whether it is to review, ignored or already added.
 */
export const KEY_PREFIX = "tm:";
export const tenderMatchReview = Router();

tenderMatchReview.use((req, res, next) => {
  if (req.actor?.role === "SALES") {
    res.status(403).json({ error: "The AI tender dashboard is not available on a Sales Team login." });
    return;
  }
  next();
});

/** The script added to TenderMatch's dashboard page as it passes through the portal. */
let script = "";
export function reviewScript() {
  if (!script || process.env.NODE_ENV !== "production") script = readFileSync(path.join(repoRoot(), "src", "routes", "tendermatch-review.client.js"), "utf8");
  return script;
}

type TmTender = {
  key: string;
  title: string;
  organization: string;
  portal: string;
  keyword: string;
  reference_no: string | null;
  tender_id: string | null;
  amountInr: number | null;
  closing_date: string | null;
  closingDay: string | null;
  published_date?: string | null;
  link: string | null;
  source?: string | null;
  portal_url?: string | null;
};

/** TenderMatch's closing date ("10-12-2026 6:00 pm", "14-Dec-2026 03:30 PM") as a moment in India time. */
function closingAt(t: TmTender): Date | null {
  if (!t.closingDay || !/^\d{4}-\d{2}-\d{2}$/.test(t.closingDay)) return null;
  const time = /(\d{1,2}):(\d{2})\s*(am|pm)?/i.exec(String(t.closing_date || ""));
  let hour = 23;
  let minute = 59;
  if (time) {
    hour = Number(time[1]) % 12 + (/pm/i.test(time[3] || "") ? 12 : 0);
    if (!time[3]) hour = Number(time[1]);
    minute = Number(time[2]);
  }
  const date = new Date(`${t.closingDay}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00+05:30`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function hostOf(url: string | null | undefined) {
  try {
    return url ? new URL(url).host.toLowerCase().replace(/^www\./, "") : "";
  } catch {
    return "";
  }
}

/** TenderMatch's tender list, kept for half a minute so the status poll does not re-read it every time. */
let cached: { at: number; tenders: TmTender[] } | null = null;
async function tenderMatchTenders(fresh = false): Promise<TmTender[]> {
  if (!fresh && cached && Date.now() - cached.at < 30_000) return cached.tenders;
  const tenders = (await tenderMatchTendersList()) as TmTender[];
  cached = { at: Date.now(), tenders: tenders ?? [] };
  return cached.tenders;
}

/** A tender number compared without spaces, slashes or case: "GEM/2026/B/8338490" → "GEM2026B8338490". */
const numberKey = (value: unknown) => String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const gemNumber = (t: TmTender) => [t.tender_id, t.reference_no].map((v) => String(v ?? "").trim().toUpperCase()).find((v) => /^GEM\/\d{4}\/[A-Z]\/\d+$/.test(v)) ?? "";
const numbersOf = (t: TmTender) => [t.tender_id, t.reference_no].map(numberKey).filter((v) => v.length >= 5);

/**
 * What the portal already knows about a tender: a GeM bid, a website search result, or a tender in the register.
 * Decisions anywhere in the portal count, so a tender already ignored or added never comes back to review.
 */
type Review = {
  kind: "site" | "gem" | "tender";
  id: string;
  status: string;
  tenderId: string;
  recordId: string;
  note: string;
  ignoreReason: string;
  ignoreComment: string;
  ignoredBy: string;
  ignoredAt: Date | null;
  hasSite: boolean;
  bidNumber: string;
};
type Decided = { id: string; status: string; tenderId: string; error: string; ignoreReason: string; ignoreComment: string | null; ignoredByName: string; ignoredAt: Date | null };
type SiteRow = Decided & { tenderKey: string; siteId: string; portalTenderId: string; refNo: string; title: string; organisation: string };
type GemRow = Decided & { bidNumber: string; title: string };

/** Fingerprints used to recognise a TenderMatch row that was already ignored or imported in the portal. */
function fingerprintsOf(title: string, refNo: string, portalId: string, organisation = "") {
  const keys = listingFingerprints(title, refNo, portalId);
  const id = normId(portalId);
  if (id.length >= 5) keys.push(`id:${id}`);
  const ref = normId(refNo);
  if (ref.length >= 5) keys.push(`ref:${ref}`);
  const t = normText(title);
  if (t) {
    keys.push(`title:${t}`);
    const org = normText(organisation);
    if (org) keys.push(`title:${t}|${org}`);
  }
  return [...new Set(keys.filter(Boolean))];
}

function rememberDecided<T extends Decided>(map: Map<string, T>, keys: string[], row: T) {
  if (row.status !== "IGNORED" && row.status !== "IMPORTED") return;
  for (const key of keys) {
    const cur = map.get(key);
    if (!cur || (cur.status !== "IMPORTED" && row.status === "IMPORTED")) map.set(key, row);
  }
}

async function portalIndex() {
  const decided = { id: true, status: true, tenderId: true, error: true, ignoreReason: true, ignoreComment: true, ignoredByName: true, ignoredAt: true };
  const [siteRaw, bidRaw, tenderRaw] = await Promise.all([
    db.siteTender.findMany({ select: { ...decided, tenderKey: true, siteId: true, portalTenderId: true, refNo: true, title: true, organisation: true } }),
    db.gemBid.findMany({ select: { ...decided, bidNumber: true, title: true } }),
    db.tender.findMany({ select: { id: true, recordId: true, externalTenderId: true, tenderRef: true, projectName: true } }),
  ]);
  const sites = siteRaw as SiteRow[];
  const bids = bidRaw as GemRow[];
  const tenders = tenderRaw as { id: string; recordId: string; externalTenderId: string | null; tenderRef: string | null; projectName: string }[];
  const recordOf = new Map(tenders.map((tender) => [tender.id, tender.recordId]));
  const tm = new Map<string, SiteRow>();
  const siteBy = new Map<string, SiteRow[]>();
  const decidedSiteBy = new Map<string, SiteRow>();
  const decidedGemBy = new Map<string, GemRow>();
  for (const row of sites) {
    if (row.tenderKey.startsWith(KEY_PREFIX)) tm.set(row.tenderKey.slice(KEY_PREFIX.length), row);
    for (const n of [numberKey(row.portalTenderId), numberKey(row.refNo)]) if (n.length >= 5) siteBy.set(n, [...(siteBy.get(n) ?? []), row]);
    rememberDecided(decidedSiteBy, fingerprintsOf(row.title, row.refNo, row.portalTenderId, row.organisation), row);
  }
  const gemBy = new Map(bids.map((bid) => [numberKey(bid.bidNumber), bid]));
  for (const bid of bids) rememberDecided(decidedGemBy, fingerprintsOf(bid.title, bid.bidNumber, bid.bidNumber), bid);
  const registerBy = new Map<string, { id: string; recordId: string }>();
  for (const tender of tenders) {
    for (const n of [numberKey(tender.externalTenderId), numberKey(tender.tenderRef)]) if (n.length >= 5) registerBy.set(n, tender);
    for (const fp of fingerprintsOf(tender.projectName || "", tender.tenderRef || "", tender.externalTenderId || "")) {
      if (!registerBy.has(fp)) registerBy.set(fp, tender);
    }
  }
  return { recordOf, tm, siteBy, gemBy, registerBy, decidedSiteBy, decidedGemBy };
}
type Index = Awaited<ReturnType<typeof portalIndex>>;

function fromRow(kind: "site" | "gem", row: Decided, index: Index, extra: Partial<Review> = {}): Review {
  const alive = index.recordOf.has(row.tenderId);
  return {
    kind,
    id: row.id,
    // TenderMatch decides which tenders are live, so a row the portal's closed-tender sweep excluded is still to
    // review here; so is a row pointing at a tender that was deleted.
    status: row.status === "EXCLUDED" || (row.status === "IMPORTED" && !alive) ? "NEW" : row.status,
    tenderId: alive ? row.tenderId : "",
    recordId: index.recordOf.get(row.tenderId) ?? "",
    note: row.error,
    ignoreReason: row.ignoreReason,
    ignoreComment: row.ignoreComment ?? "",
    ignoredBy: row.ignoredByName,
    ignoredAt: row.ignoredAt,
    hasSite: false,
    bidNumber: "",
    ...extra,
  };
}

const rank = (review: Review | null) => (!review ? -1 : review.status === "IMPORTED" ? 3 : review.status === "IGNORED" ? 2 : 1);

/** The portal's view of one TenderMatch tender: the most decided of its TenderMatch row, GeM bid, website rows and register tender. */
function resolve(t: TmTender, index: Index): Review | null {
  const found: Review[] = [];
  const own = index.tm.get(t.key);
  if (own) found.push(fromRow("site", own, index, { hasSite: Boolean(own.siteId) }));
  const gem = gemNumber(t);
  const bid = gem ? index.gemBy.get(numberKey(gem)) : undefined;
  if (bid) found.push(fromRow("gem", bid, index, { bidNumber: bid.bidNumber }));
  for (const n of numbersOf(t)) {
    for (const row of index.siteBy.get(n) ?? []) if (row !== own) found.push(fromRow("site", row, index, { hasSite: Boolean(row.siteId) }));
    const tender = index.registerBy.get(n);
    if (tender) found.push({ kind: "tender", id: tender.id, status: "IMPORTED", tenderId: tender.id, recordId: tender.recordId, note: "", ignoreReason: "", ignoreComment: "", ignoredBy: "", ignoredAt: null, hasSite: false, bidNumber: "" });
  }
  // Same tender ignored/imported in Portals (or under another TenderMatch key) → do not show again as To review.
  for (const fp of fingerprintsOf(String(t.title || ""), String(t.reference_no || ""), String(t.tender_id || ""), String(t.organization || ""))) {
    const site = index.decidedSiteBy.get(fp);
    if (site && site !== own) found.push(fromRow("site", site, index, { hasSite: Boolean(site.siteId) }));
    const gemRow = index.decidedGemBy.get(fp);
    if (gemRow && gemRow !== bid) found.push(fromRow("gem", gemRow, index, { bidNumber: gemRow.bidNumber }));
    const registered = index.registerBy.get(fp);
    if (registered) found.push({ kind: "tender", id: registered.id, status: "IMPORTED", tenderId: registered.id, recordId: registered.recordId, note: "", ignoreReason: "", ignoreComment: "", ignoredBy: "", ignoredAt: null, hasSite: false, bidNumber: "" });
  }
  if (!found.length) return null;
  // Most decided first; among equals a GeM bid (it has the bid documents), then this tender's own row.
  const order = (review: Review) => rank(review) * 10 + (review.kind === "gem" ? 2 : review.kind === "site" ? 1 : 0);
  return found.sort((a, b) => order(b) - order(a))[0];
}

/** Review state of every TenderMatch tender the portal knows anything about, by TenderMatch key. */
tenderMatchReview.get("/status", async (_req, res) => {
  try {
    const [tenders, index] = await Promise.all([tenderMatchTenders(), portalIndex()]);
    const rows: Record<string, Review> = {};
    for (const t of tenders) {
      const review = resolve(t, index);
      if (review) rows[t.key] = review;
    }
    res.json({ rows, reasons: IGNORE_REASONS });
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : String(error), reasons: IGNORE_REASONS });
  }
});

/**
 * Opens a TenderMatch tender for review in the portal and returns its review row: what the portal already has for it,
 * else the GeM bid (so its documents can be read), else a new website search result.
 */
tenderMatchReview.post("/link", async (req, res) => {
  const key = String(req.body?.key || "").trim();
  if (!key) {
    res.status(400).json({ error: "Which tender?" });
    return;
  }
  try {
    let t = (await tenderMatchTenders()).find((item) => item.key === key);
    if (!t) t = (await tenderMatchTenders(true)).find((item) => item.key === key);
    if (!t) throw new Error("TenderMatch no longer lists this tender. Refresh the dashboard.");
    let index = await portalIndex();
    const known = resolve(t, index);
    if (known && (known.kind !== "site" || known.status !== "NEW" || !gemNumber(t))) {
      res.json(known);
      return;
    }
    const gem = gemNumber(t);
    if (gem && !index.gemBy.has(numberKey(gem))) {
      try {
        const { addGemBidByNumber } = await import("../services/gem");
        await addGemBidByNumber(gem, "Coal", `TenderMatch: ${t.keyword || ""}`.slice(0, 190), { keepLine: true });
        // Added for review only: not sent to the Ash or Coal team.
        await db.gemBid.updateMany({ where: { bidNumber: gem, tenderId: "" }, data: { sentLine: "" } });
      } catch (error) {
        console.error("TenderMatch: GeM bid not found", gem, error);
      }
    }
    if (!gem || !(index = await portalIndex()).gemBy.has(numberKey(gem))) {
      if (!index.tm.has(key)) {
        const hosts = [hostOf(t.link), hostOf(t.portal_url), hostOf(t.source)].filter(Boolean);
        const sites = (await db.watchSite.findMany({ select: { id: true, host: true } })) as { id: string; host: string }[];
        const site = sites.find((item) => hosts.includes(item.host.toLowerCase().replace(/^www\./, "")));
        const value = t.amountInr != null && Number(t.amountInr) > 0 ? Number(t.amountInr) : null;
        await db.siteTender.create({
          data: {
            siteId: site?.id ?? "",
            tenderKey: `${KEY_PREFIX}${key}`.slice(0, 250),
            portalTenderId: String(t.tender_id || "").slice(0, 190),
            refNo: String(t.reference_no || t.tender_id || "").slice(0, 2000),
            title: String(t.title || "").slice(0, 4000),
            organisation: String(t.organization || t.portal || "").slice(0, 2000),
            link: String(t.link || t.source || "").slice(0, 1024),
            closingAt: closingAt(t),
            keyword: `TenderMatch: ${t.keyword || ""}`.slice(0, 190),
            status: "NEW",
            error: "",
            ...(value !== null ? { tenderValue: value } : {}),
          },
        });
      }
      index = await portalIndex();
    }
    const review = resolve(t, index);
    if (!review) throw new Error("The tender could not be added to the portal's review list.");
    res.json(review);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
  }
});

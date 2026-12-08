import { createHash } from "node:crypto";
import { db } from "../../db";
import { mailNewSearchTenders, type FreshTender } from "../notify";
import type { KeywordHeading } from "../site-keywords";
import { listingFingerprints } from "../listing-fingerprint";
import { aiConfigured, classifyTitles, extractFromPage, type PageTender } from "./ai";
import { AI_KEYWORD_HEADINGS, AI_WEBSITES } from "./sources";

/**
 * AI tender scraper. Runs right after each website search pass and adds what the keywords missed to the same search
 * results (SiteTender), so the Portals page shows it like any other result: the Coal / Ash split comes from the AI's
 * answer (sentLine) and the keyword column reads "AI: <reason>".
 *
 *  1. Titles the keyword pass read but no keyword matched: OpenAI picks the coal / ash ones.
 *  2. Websites with no list the code can read ("check by hand"): OpenAI reads the tender page and lists the open
 *     coal / ash tenders on it.
 *
 * Nothing is added twice and nothing a person already handled comes back: a tender whose key is already in the
 * search results (new, approved, ignored, excluded or failed) is skipped, and every title or page the AI has read is
 * remembered in AiCheckedTender, so it is never sent (or paid for) again. A company page is read again only when its
 * text has changed.
 */

const BATCH = 120;
/** Title batches and MANUAL page reads in parallel (Cloud Run has CPU always on now). */
const AT_ONCE = 4;
const PAGE_AT_ONCE = 3;
const PAGE_TEXT_LIMIT = 40_000;
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

/** ₹ / Rs / crore / lakh in free text → INR, or null when the amount is not given. */
function findAmountINR(text: string) {
  const t = text.replace(/,/g, "");
  let m = t.match(/([\d.]+)\s*(crores?|cr\b)/i);
  if (m) return parseFloat(m[1]) * 1e7;
  m = t.match(/([\d.]+)\s*(lakhs?|lacs?)\b/i);
  if (m) return parseFloat(m[1]) * 1e5;
  m = t.match(/(?:₹|rs\.?|inr)\s*([\d.]{5,})/i) || t.match(/(?:tender value|estimated cost|ecv|contract value|value)[^\d]{0,30}([\d.]{5,})/i);
  if (m) return parseFloat(m[1]);
  return null;
}

/** Minimum rupees from the matched keyword heading, else the lowest min for Coal / Ash (same as Ai Tender Scraper). */
function minRupeesFor(headings: KeywordHeading[], title: string, line: "Coal" | "Ash") {
  const lower = title.toLowerCase();
  const matched = headings
    .filter((group) => group.keywords.some((word) => lower.includes(word.toLowerCase())))
    .map((group) => group.minCrore);
  if (matched.length) return Math.min(...matched) * 1e7;
  const byLine = headings.filter((group) => group.type === line).map((group) => group.minCrore);
  return byLine.length ? Math.min(...byLine) * 1e7 : 0;
}

const croreLabel = (rupees: number) => `₹${(rupees / 1e7).toLocaleString("en-IN", { maximumFractionDigits: 2 })} Cr`;

export type UnmatchedRow = {
  siteId: string;
  siteName: string;
  key: string;
  tenderId: string;
  refNo: string;
  title: string;
  organisation: string;
  link: string;
  publishedAt: Date | null;
  closingAt: Date | null;
  openingAt: Date | null;
};

let running: Promise<unknown> | null = null;
export const aiScraperRunning = () => Boolean(running);
export { aiConfigured };

export type AiScrapeSummary = {
  titlesSent: number;
  titlesAdded: number;
  pagesTried: number;
  pagesRead: number;
  pagesAdded: number;
  pagesExcluded: number;
  errors: number;
};

export type AiScrapeOptions = {
  /** Limit MANUAL page reads to one WatchSite id (single-site re-run). */
  onlySiteId?: string;
  /** Re-read MANUAL pages even when the HTML digest is unchanged (Search all sites). */
  recheck?: boolean;
  /** Called after each MANUAL site is attempted (for Search-all progress). */
  onSite?: (info: { host: string; name: string; done: number; total: number }) => void;
};

/** Starts a pass in the background (one at a time). Does nothing when no AI key is set. */
export function startAiTenderScraper(unmatched: UnmatchedRow[], options?: AiScrapeOptions) {
  void runAiTenderScraper(unmatched, options);
}

/** Runs the AI pass and waits for it (used by Search all sites so all ~147 websites are covered). */
export function runAiTenderScraper(unmatched: UnmatchedRow[], options?: AiScrapeOptions): Promise<AiScrapeSummary | null> {
  if (!aiConfigured()) {
    console.warn("[ai-tender-scraper] skipped: aiConfigured() is false");
    return Promise.resolve(null);
  }
  if (running) return running as Promise<AiScrapeSummary | null>;
  console.log(`[ai-tender-scraper] starting · unmatched titles ${unmatched.length} · recheck=${Boolean(options?.recheck)}`);
  running = scrape(unmatched, options)
    .then((summary) => {
      console.log(`[ai-tender-scraper] done ${JSON.stringify(summary)}`);
      return summary;
    })
    .catch((error) => {
      console.error("[ai-tender-scraper] failed", error);
      return null;
    })
    .finally(() => {
      running = null;
    });
  return running as Promise<AiScrapeSummary | null>;
}

const sha = (text: string) => createHash("sha1").update(text).digest("hex").slice(0, 20);
const when = (date: Date | null) =>
  date ? new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(date) : "";
const keywordOf = (reason: string) => `AI: ${reason}`.slice(0, 180);

const normId = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
const normText = (value: string) => value.toLowerCase().replace(/\s+/g, " ").trim();

/** Every key already in the search results, whatever its status, and every key the AI has already read. */
async function knownKeys() {
  const results = (await db.siteTender.findMany({
    select: { tenderKey: true, portalTenderId: true, refNo: true, title: true, organisation: true, status: true },
  })) as { tenderKey: string; portalTenderId: string; refNo: string; title: string; organisation: string; status: string }[];
  const checked = (await db.aiCheckedTender.findMany({ select: { tenderKey: true, reason: true, relevant: true } })) as {
    tenderKey: string;
    reason: string;
    relevant: boolean;
  }[];
  const handled = new Set<string>();
  const seenTitles = new Set<string>();
  const seenFingerprints = new Set<string>();
  for (const row of results) {
    const title = normText(row.title);
    const fps = listingFingerprints(row.title, row.refNo, row.portalTenderId);
    if (title) seenTitles.add(title);
    for (const fp of fps) seenFingerprints.add(fp);
    // Imported / ignored (Rejected) must never re-enter To review under a new AI or keyword key.
    if (row.status !== "IMPORTED" && row.status !== "IGNORED") continue;
    if (row.portalTenderId) handled.add(`id:${normId(row.portalTenderId)}`);
    if (row.refNo) handled.add(`ref:${normId(row.refNo)}`);
    if (title) {
      handled.add(`title:${title}|${normText(row.organisation)}`);
      handled.add(`title:${title}`);
    }
    for (const fp of fps) handled.add(fp);
  }
  return {
    results: new Set(results.map((row) => row.tenderKey)),
    /** Title keys → reason; page keys (`page:host`) → HTML digest in `reason`. */
    checked: new Map(checked.map((row) => [row.tenderKey, row.reason])),
    /** Whether the last AI read of this key found anything (false ⇒ allow re-read after code upgrades). */
    relevant: new Map(checked.map((row) => [row.tenderKey, row.relevant])),
    handled,
    seenTitles,
    seenFingerprints,
  };
}

/** True when Import / Ignore already handled this tender under another key (stops AI duplicates). */
function alreadyHandled(
  handled: Set<string>,
  row: { tenderId?: string; refNo?: string; title?: string; organisation?: string },
) {
  if (row.tenderId && handled.has(`id:${normId(row.tenderId)}`)) return true;
  if (row.refNo && handled.has(`ref:${normId(row.refNo)}`)) return true;
  if (listingFingerprints(row.title || "", row.refNo || "", row.tenderId || "").some((fp) => handled.has(fp))) return true;
  const title = normText(row.title || "");
  if (!title) return false;
  if (handled.has(`title:${title}|${normText(row.organisation || "")}`)) return true;
  return handled.has(`title:${title}`);
}

async function remember(tenderKey: string, relevant: boolean, line = "", reason = "") {
  const data = { relevant, line, reason: reason.slice(0, 500), checkedAt: new Date() };
  await db.aiCheckedTender.upsert({ where: { tenderKey }, create: { tenderKey: tenderKey.slice(0, 250), ...data }, update: data }).catch(() => undefined);
}

async function inBatches<T>(items: T[], size: number, work: (batch: T[]) => Promise<void>, workers = AT_ONCE) {
  const batches: T[][] = [];
  for (let at = 0; at < items.length; at += size) batches.push(items.slice(at, at + size));
  await Promise.all(
    Array.from({ length: Math.min(workers, batches.length) }, async () => {
      while (batches.length) await work(batches.shift()!);
    }),
  );
}

async function scrape(unmatched: UnmatchedRow[], options?: AiScrapeOptions): Promise<AiScrapeSummary> {
  // Only the AI search's own sheet data (data/keywords.xlsx → sources.ts): its headings, keywords and amounts.
  const headings: KeywordHeading[] = AI_KEYWORD_HEADINGS.map((group) => ({ ...group, keywords: [...group.keywords] }));
  const headingNames = headings.map((group) => group.heading);
  const keywords = headings.map((group) => `${group.heading} (>${group.minCrore} Cr): ${group.keywords.join(", ")}`).join("\n");
  const known = await knownKeys();
  const fresh: FreshTender[] = [];
  const summary: AiScrapeSummary = { titlesSent: 0, titlesAdded: 0, pagesRead: 0, pagesTried: 0, pagesAdded: 0, pagesExcluded: 0, errors: 0 };

  // 1. Titles no keyword matched, still open, never in the results and never read by the AI.
  const seen = new Set<string>();
  const todo = unmatched.filter((row) => {
    if (seen.has(row.key) || known.results.has(row.key) || known.checked.has(row.key)) return false;
    if (alreadyHandled(known.handled, { tenderId: row.tenderId, refNo: row.refNo, title: row.title, organisation: row.organisation })) return false;
    const title = normText(row.title);
    const fps = listingFingerprints(row.title, row.refNo, row.tenderId);
    if (title && known.seenTitles.has(title)) return false;
    if (fps.some((fp) => known.seenFingerprints.has(fp))) return false;
    seen.add(row.key);
    return !row.closingAt || row.closingAt.getTime() >= Date.now();
  });
  await inBatches(todo, BATCH, async (batch) => {
    let verdicts;
    try {
      verdicts = await classifyTitles(keywords, batch);
    } catch (error) {
      summary.errors += 1;
      console.error("[ai-tender-scraper] title batch failed", error);
      return; // not remembered, so the next pass tries these titles again
    }
    summary.titlesSent += batch.length;
    const hits = new Map(verdicts.map((verdict) => [verdict.i, verdict]));
    for (const [index, row] of batch.entries()) {
      const verdict = hits.get(index);
      await remember(row.key, Boolean(verdict), verdict?.line, verdict?.reason);
      if (!verdict) continue;
      const created = await db.siteTender
        .create({
          data: {
            siteId: row.siteId,
            tenderKey: row.key.slice(0, 250),
            portalTenderId: row.tenderId.slice(0, 190),
            refNo: row.refNo.slice(0, 2000),
            title: row.title.slice(0, 4000),
            organisation: row.organisation.slice(0, 2000),
            link: row.link.slice(0, 1000),
            publishedAt: row.publishedAt,
            closingAt: row.closingAt,
            openingAt: row.openingAt,
            keyword: keywordOf(verdict.reason),
            sentLine: verdict.line,
            status: "NEW",
            error: "",
          },
        })
        .catch(() => null); // the key is unique: a row the keyword pass just added stays as it is
      if (!created) continue;
      known.results.add(row.key);
      if (row.tenderId) known.handled.add(`id:${normId(row.tenderId)}`);
      if (row.refNo) known.handled.add(`ref:${normId(row.refNo)}`);
      const createdTitle = normText(row.title);
      const createdFps = listingFingerprints(row.title, row.refNo, row.tenderId);
      if (createdTitle) {
        known.handled.add(`title:${createdTitle}|${normText(row.organisation)}`);
        known.handled.add(`title:${createdTitle}`);
        known.seenTitles.add(createdTitle);
      }
      for (const createdFp of createdFps) {
        known.handled.add(createdFp);
        known.seenFingerprints.add(createdFp);
      }
      summary.titlesAdded += 1;
      fresh.push({ source: row.siteName, number: row.tenderId, title: row.title, organisation: row.organisation, keyword: keywordOf(verdict.reason), closes: when(row.closingAt) });
    }
  });

  // 2. The AI search's own website list (data/websites.xlsx → sources.ts). Sites the keyword search reads itself
  // (NIC / plain lists) are left to it; every other site's page is read by the AI. A site new to the list is added to
  // the Portals website list (checked by hand) so its results show there.
  const watched = (await db.watchSite.findMany({})) as { id: string; host: string; name: string; url: string; method: string }[];
  const byHost = new Map(watched.map((site) => [site.host.toLowerCase().replace(/^www\./, ""), site]));
  const manual: { id: string; host: string; name: string; url: string }[] = [];
  for (const website of AI_WEBSITES) {
    const bare = website.host.replace(/^www\./, "");
    let site = byHost.get(bare);
    if (!site) {
      const created = (await db.watchSite
        .create({ data: { host: website.host, name: website.name, url: website.url, category: website.classification || "Other", method: "MANUAL", note: "From the AI search website list.", enabled: false } })
        .catch(() => null)) as typeof site | null;
      if (!created) continue;
      site = created;
      byHost.set(bare, created);
    }
    if (site.method !== "MANUAL") continue;
    if (options?.onlySiteId && site.id !== options.onlySiteId) continue;
    manual.push({ id: site.id, host: site.host, name: website.name || site.name, url: website.url });
  }
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  let manualDone = 0;
  console.log(`[ai-tender-scraper] MANUAL pages to read: ${manual.length}`);
  await inBatches(
    manual,
    1,
    async ([site]) => {
    summary.pagesTried += 1;
    let siteStatus: "SUCCESS" | "PARTIAL" | "FAILED" = "SUCCESS";
    let siteError = "";
    let siteMatched = 0;
    try {
      let text: string;
      try {
        text = await pageText(site.url);
      } catch (error) {
        summary.errors += 1;
        siteStatus = "FAILED";
        siteError = error instanceof Error ? error.message : String(error);
        console.error(`[ai-tender-scraper] ${site.host} fetch failed`, siteError);
        return;
      }
      if (text.length < 80) {
        siteStatus = "PARTIAL";
        siteError = "Page text too short for AI read (often a script-only list).";
        return;
      }
      const pageKey = `page:${site.host}`;
      const digest = sha(text);
      const prevDigest = known.checked.get(pageKey);
      const prevRelevant = known.relevant.get(pageKey);
      // Search-all always rechecks. Otherwise skip only when unchanged AND last read already found hits.
      if (!options?.recheck && prevDigest === digest && prevRelevant === true) return;
      let found: PageTender[] = [];
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          found = await extractFromPage(keywords, site.name.split(" / ")[0], site.url, text, today, headingNames);
          break;
        } catch (error) {
          siteError = error instanceof Error ? error.message : String(error);
          if (attempt >= 3) {
            summary.errors += 1;
            siteStatus = "FAILED";
            console.error(`[ai-tender-scraper] ${site.host} page failed`, siteError);
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
        }
      }
      summary.pagesRead += 1;
      await remember(pageKey, found.length > 0, "", digest);
      known.checked.set(pageKey, digest);
      known.relevant.set(pageKey, found.length > 0);
      for (const tender of found) {
        const key = `${site.host}:ai-${sha(`${tender.refNo}|${tender.title}`.toLowerCase())}`;
        if (known.results.has(key)) continue;
        const organisation = site.name.split(" / ").find((part) => !/^[\w-]+(\.[\w-]+)+$/.test(part.trim()))?.trim() ?? site.host;
        if (alreadyHandled(known.handled, { refNo: tender.refNo, title: tender.title, organisation })) continue;
        const pageTitle = normText(tender.title);
        const pageFps = listingFingerprints(tender.title, tender.refNo, "");
        if (pageTitle && known.seenTitles.has(pageTitle)) continue;
        if (pageFps.some((pageFp) => known.seenFingerprints.has(pageFp))) continue;
        const closingAt = dateOf(tender.closing, true);
        // Keep tenders with no closing date (Value/date not given); only drop when the date is known and past.
        if (closingAt && closingAt.getTime() < Date.now()) continue;
        let link = "";
        try {
          link = tender.link ? new URL(tender.link, site.url).toString() : "";
        } catch {
          /* no usable link */
        }
        const amount =
          (typeof tender.amountInr === "number" && tender.amountInr > 0 ? tender.amountInr : null) ??
          findAmountINR(`${tender.title} ${tender.refNo} ${tender.reason}`) ??
          findAmountINR(text);
        // The minimum of the heading the AI matched (the sheet's amount column), else from the title's keywords.
        const matchedHeading = headings.find((group) => group.heading === tender.heading);
        const minimum = matchedHeading ? matchedHeading.minCrore * 1e7 : minRupeesFor(headings, tender.title, tender.line);
        const below = minimum > 0 && amount !== null && amount <= minimum;
        const excludeNote = below ? `Tender value ${croreLabel(amount!)} is not above the ${croreLabel(minimum)} the sheet asks for.` : "";
        if (below) summary.pagesExcluded += 1;
        const created = await db.siteTender
          .create({
            data: {
              siteId: site.id,
              tenderKey: key,
              portalTenderId: "",
              refNo: tender.refNo.slice(0, 2000),
              title: tender.title.slice(0, 4000),
              organisation,
              link: /^https?:/.test(link) ? link.slice(0, 1000) : "",
              publishedAt: dateOf(tender.published, false),
              closingAt,
              keyword: keywordOf(`${tender.heading}: ${tender.reason}`),
              sentLine: tender.line,
              status: below ? "EXCLUDED" : "NEW",
              error: excludeNote,
              ...(amount !== null ? { tenderValue: amount } : {}),
            },
          })
          .catch(() => null);
        if (!created) continue;
        known.results.add(key);
        if (tender.refNo) known.handled.add(`ref:${normId(tender.refNo)}`);
        if (pageTitle) {
          known.handled.add(`title:${pageTitle}|${normText(organisation)}`);
          known.handled.add(`title:${pageTitle}`);
          known.seenTitles.add(pageTitle);
        }
        for (const pageFp of pageFps) {
          known.handled.add(pageFp);
          known.seenFingerprints.add(pageFp);
        }
        if (below) continue;
        siteMatched += 1;
        summary.pagesAdded += 1;
        fresh.push({
          source: site.name,
          number: tender.refNo,
          title: tender.title,
          organisation: site.host,
          keyword: keywordOf(`${tender.heading}: ${tender.reason}`),
          closes: when(closingAt),
        });
      }
    } finally {
      await db.watchSite
        .update({
          where: { id: site.id },
          data: {
            lastStatus: siteStatus,
            lastScanAt: new Date(),
            lastError: siteError.slice(0, 2000),
            matched: siteMatched,
            checked: siteMatched,
          },
        })
        .catch(() => undefined);
      manualDone += 1;
      options?.onSite?.({ host: site.host, name: site.name, done: manualDone, total: manual.length });
    }
  },
    PAGE_AT_ONCE,
  );

  if (fresh.length) await mailNewSearchTenders(fresh).catch(() => undefined);
  return summary;
}

/** "2026-12-05" → that day in India time; the closing date counts to the end of the day. */
function dateOf(value: string, endOfDay: boolean) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const date = new Date(`${match[1]}-${match[2]}-${match[3]}T${endOfDay ? "23:59:00" : "00:00:00"}+05:30`);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** The visible text of a page with its links kept as [text](address), for the AI to read. */
export async function pageText(url: string, hops = 0): Promise<string> {
  const response = await fetch(url, {
    headers: {
      "User-Agent": UA,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-IN,en;q=0.9",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(45_000),
  });
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}.`);
  const html = await response.text();
  // Follow tiny meta / JS redirects (many NIC / PSU tender pages do this), same idea as Ai Tender Scraper.
  if (hops < 3 && html.length < 3000) {
    const redir =
      html.match(/http-equiv=["']?refresh["']?[^>]*url=([^"'\s>]+)/i) ||
      html.match(/(?:window\.)?location(?:\.href)?\s*=\s*["']([^"']+)["']/i);
    if (redir?.[1]) {
      try {
        const next = new URL(redir[1].replace(/&amp;/g, "&"), response.url || url).toString();
        if (next !== url) return pageText(next, hops + 1);
      } catch {
        /* keep this page */
      }
    }
  }
  return htmlToText(html);
}

/** HTML → its visible text, links kept as [text](address). */
export function htmlToText(html: string) {
  return html
    .replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<a\s[^>]*href\s*=\s*["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, text: string) => ` [${text.replace(/<[^>]*>/g, " ").trim()}](${href.replace(/&amp;/g, "&")}) `)
    .replace(/<\/(tr|li|p|div|h\d|br)>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim()
    .slice(0, PAGE_TEXT_LIMIT);
}

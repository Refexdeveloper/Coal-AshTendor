import { createHash } from "node:crypto";
import { db } from "../../db";
import { mailNewSearchTenders, type FreshTender } from "../notify";
import { parseKeywordHeadings } from "../site-keywords";
import { aiConfigured, classifyTitles, extractFromPage, type PageTender } from "./ai";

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
const AT_ONCE = 3;
const PAGE_TEXT_LIMIT = 40_000;
const UA = "Mozilla/5.0 (compatible; CoalAshTenderWatch/1.0; +https://refex.co.in)";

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

/** Starts a pass in the background (one at a time). Does nothing when no AI key is set. */
export function startAiTenderScraper(unmatched: UnmatchedRow[]) {
  if (!aiConfigured() || running) return;
  running = scrape(unmatched)
    .then((summary) => console.log(`[ai-tender-scraper] ${JSON.stringify(summary)}`))
    .catch((error) => console.error("[ai-tender-scraper] failed", error))
    .finally(() => {
      running = null;
    });
}

const sha = (text: string) => createHash("sha1").update(text).digest("hex").slice(0, 20);
const when = (date: Date | null) =>
  date ? new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(date) : "";
const keywordOf = (reason: string) => `AI: ${reason}`.slice(0, 180);

/** Every key already in the search results, whatever its status, and every key the AI has already read. */
async function knownKeys() {
  const results = (await db.siteTender.findMany({ select: { tenderKey: true } })) as { tenderKey: string }[];
  const checked = (await db.aiCheckedTender.findMany({ select: { tenderKey: true, reason: true } })) as { tenderKey: string; reason: string }[];
  return { results: new Set(results.map((row) => row.tenderKey)), checked: new Map(checked.map((row) => [row.tenderKey, row.reason])) };
}

async function remember(tenderKey: string, relevant: boolean, line = "", reason = "") {
  const data = { relevant, line, reason: reason.slice(0, 500), checkedAt: new Date() };
  await db.aiCheckedTender.upsert({ where: { tenderKey }, create: { tenderKey: tenderKey.slice(0, 250), ...data }, update: data }).catch(() => undefined);
}

async function inBatches<T>(items: T[], size: number, work: (batch: T[]) => Promise<void>) {
  const batches: T[][] = [];
  for (let at = 0; at < items.length; at += size) batches.push(items.slice(at, at + size));
  await Promise.all(
    Array.from({ length: Math.min(AT_ONCE, batches.length) }, async () => {
      while (batches.length) await work(batches.shift()!);
    }),
  );
}

async function scrape(unmatched: UnmatchedRow[]) {
  const portal = await db.portal.findFirst({ where: { accessMethod: "SITE_WATCH" } });
  const keywords = parseKeywordHeadings(String(portal?.keywords || ""))
    .map((group) => `${group.heading}: ${group.keywords.join(", ")}`)
    .join("\n");
  const known = await knownKeys();
  const fresh: FreshTender[] = [];
  const summary = { titlesSent: 0, titlesAdded: 0, pagesRead: 0, pagesAdded: 0, errors: 0 };

  // 1. Titles no keyword matched, still open, never in the results and never read by the AI.
  const seen = new Set<string>();
  const todo = unmatched.filter((row) => {
    if (seen.has(row.key) || known.results.has(row.key) || known.checked.has(row.key)) return false;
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
      summary.titlesAdded += 1;
      fresh.push({ source: row.siteName, number: row.tenderId, title: row.title, organisation: row.organisation, keyword: keywordOf(verdict.reason), closes: when(row.closingAt) });
    }
  });

  // 2. Websites checked by hand: the AI reads their tender page.
  const manual = (await db.watchSite.findMany({ where: { method: "MANUAL" }, orderBy: { host: "asc" } })) as { id: string; host: string; name: string; url: string }[];
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  await inBatches(manual.filter((site) => /^https?:\/\//.test(site.url)), 1, async ([site]) => {
    let text: string;
    try {
      text = await pageText(site.url);
    } catch {
      return; // the site did not answer; tried again next pass
    }
    if (text.length < 200) return; // the list loads by script: nothing to read
    const pageKey = `page:${site.host}`;
    const digest = sha(text);
    if (known.checked.get(pageKey) === digest) return; // unchanged since the AI last read it
    let found: PageTender[];
    try {
      found = await extractFromPage(keywords, site.name.split(" / ")[0], site.url, text, today);
    } catch (error) {
      summary.errors += 1;
      console.error(`[ai-tender-scraper] ${site.host} page failed`, error);
      return;
    }
    summary.pagesRead += 1;
    await remember(pageKey, found.length > 0, "", digest);
    for (const tender of found) {
      const key = `${site.host}:ai-${sha(`${tender.refNo}|${tender.title}`.toLowerCase())}`;
      if (known.results.has(key)) continue;
      const closingAt = dateOf(tender.closing, true);
      if (!closingAt || closingAt.getTime() < Date.now()) continue; // live tenders only
      let link = "";
      try {
        link = tender.link ? new URL(tender.link, site.url).toString() : "";
      } catch {
        /* no usable link */
      }
      const created = await db.siteTender
        .create({
          data: {
            siteId: site.id,
            tenderKey: key,
            portalTenderId: "",
            refNo: tender.refNo.slice(0, 2000),
            title: tender.title.slice(0, 4000),
            organisation: site.name.split(" / ").find((part) => !/^[\w-]+(\.[\w-]+)+$/.test(part.trim()))?.trim() ?? site.host,
            link: /^https?:/.test(link) ? link.slice(0, 1000) : "",
            publishedAt: dateOf(tender.published, false),
            closingAt,
            keyword: keywordOf(tender.reason),
            sentLine: tender.line,
            status: "NEW",
            error: "",
          },
        })
        .catch(() => null);
      if (!created) continue;
      known.results.add(key);
      summary.pagesAdded += 1;
      fresh.push({ source: site.name, number: tender.refNo, title: tender.title, organisation: site.host, keyword: keywordOf(tender.reason), closes: when(closingAt) });
    }
  });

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
export async function pageText(url: string) {
  const response = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml", "Accept-Language": "en-IN,en;q=0.9" },
    redirect: "follow",
    signal: AbortSignal.timeout(45_000),
  });
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}.`);
  return htmlToText(await response.text());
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

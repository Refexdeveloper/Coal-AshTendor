import { db } from "../../db";
import { parseKeywordHeadings } from "../site-keywords";
import { aiConfigured, readTenderDetails } from "./ai";
import { htmlToText } from "./index";

/**
 * Details and documents for a website result that has no NIC detail page (company sites, tender notice sites, and
 * what the AI scraper found). Opens the tender's own link: a PDF is the tender document itself; a notice page gives
 * its file links. With the AI key set, OpenAI reads the page (or the PDF's text) for the value, EMD, dates, scope and
 * the document links of this one tender.
 */

const UA = "Mozilla/5.0 (compatible; CoalAshTenderWatch/1.0; +https://refex.co.in)";
const TEXT_LIMIT = 40_000;
const FILE = /\.(pdf|docx?|xlsx?|zip|rar)(\?|#|$)/i;

/** User-facing note when OpenAI fails — never echo the API key. */
function aiReadNote(error: unknown) {
  const raw = error instanceof Error ? error.message : String(error);
  if (/401|incorrect api key|invalid.?api.?key|authentication|Paste a fresh key/i.test(raw)) {
    return "AI reading is unavailable — paste a fresh OpenAI key in ai-tender-scraper/ai.ts and redeploy. Dates and links from the page are shown below.";
  }
  const safe = raw.replace(/sk-[a-zA-Z0-9_-]{8,}/g, "sk-…").slice(0, 220);
  return `The AI could not read this tender (${safe}).`;
}

export type PageDocument = { name: string; description: string; sizeKb: string; type: string; href: string };
export type PageDetails = { fields: [string, string][]; documents: { section: string; items: PageDocument[] }[]; note: string };

type Row = { title: string; refNo: string; link: string; closingAt: Date | string | null; publishedAt: Date | string | null };

const fileNameOf = (href: string) => decodeURIComponent(new URL(href).pathname.split("/").pop() || "document");
const day = (value: Date | string | null) =>
  value ? new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(value)) : "";

/** The link's own words, or the file's name when the words are only "Download", "Click here" and the like. */
const labelOf = (text: string, href: string) => {
  const name = text.replace(/[\[\]]/g, "").replace(/\s+/g, " ").trim();
  return !name || /^(download|click here|view|attachment|link|here)\b/i.test(name) || /download.*link/i.test(name) ? fileNameOf(href) : name;
};

/** Every link to a file on the page, by anchor text. */
function fileLinks(html: string, base: string) {
  const out: { name: string; href: string }[] = [];
  for (const match of html.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<a\s[^>]*href\s*=\s*["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    let href: string;
    try {
      href = new URL(match[1].replace(/&amp;/g, "&"), base).toString();
    } catch {
      continue;
    }
    const name = match[2].replace(/<[^>]*>/g, " ").replace(/&nbsp;|\s+/g, " ").trim();
    if (FILE.test(href) || /download|tender document|\bnit\b|corrigend/i.test(name)) out.push({ name: labelOf(name, href), href });
  }
  return out;
}

async function keywords() {
  const portal = await db.portal.findFirst({ where: { accessMethod: "SITE_WATCH" } });
  return parseKeywordHeadings(String(portal?.keywords || ""))
    .map((group) => `${group.heading}: ${group.keywords.join(", ")}`)
    .join("\n");
}

export async function pageTenderDetails(row: Row, site: { url: string }): Promise<PageDetails> {
  const url = String(row.link || site.url);
  const ownPage = Boolean(row.link) && row.link.replace(/\/$/, "") !== String(site.url).replace(/\/$/, "");
  const response = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "text/html,application/pdf,*/*", "Accept-Language": "en-IN,en;q=0.9" },
    redirect: "follow",
    signal: AbortSignal.timeout(45_000),
  });
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}. Open the tender on the website.`);
  const body = Buffer.from(await response.arrayBuffer());
  const isPdf = /pdf/i.test(response.headers.get("content-type") || "") || body.subarray(0, 5).toString() === "%PDF-";

  let text = "";
  let found: { name: string; href: string; type: string }[] = [];
  if (isPdf) {
    found = [{ name: fileNameOf(response.url || url), href: response.url || url, type: "Tender document" }];
    try {
      const { extractText } = await import("unpdf");
      const result = await extractText(new Uint8Array(body), { mergePages: true });
      text = String(result.text || "").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim().slice(0, TEXT_LIMIT);
    } catch {
      /* a scanned PDF: the file is still listed */
    }
  } else {
    const html = body.toString("utf8");
    text = htmlToText(html).slice(0, TEXT_LIMIT);
    // On the tender's own page every file belongs to it; on a list page the AI picks this tender's files.
    if (ownPage) found = fileLinks(html, response.url || url).map((item) => ({ ...item, type: "" }));
  }

  // The facts the list row already gives, so the panel is never empty.
  const fields: [string, string][] = [];
  if (row.refNo) fields.push(["Tender Reference", row.refNo]);
  if (row.publishedAt) fields.push(["Published Date", day(row.publishedAt)]);
  if (row.closingAt) fields.push(["Bid Submission End Date", day(row.closingAt)]);
  let note = "";

  if (aiConfigured() && text.length > 100) {
    try {
      const reading = await readTenderDetails(await keywords(), row, url, text);
      for (const { label, value } of reading.fields) {
        if (/^(not (available|mentioned|given|specified)|n\.?a\.?|nil|-+)$/i.test(value.trim())) continue;
        const at = fields.findIndex(([key]) => key === label);
        if (at >= 0) fields[at] = [label, value];
        else fields.push([label, value]);
      }
      for (const doc of reading.documents) {
        let href: string;
        try {
          href = new URL(doc.link, response.url || url).toString();
        } catch {
          continue;
        }
        if (!/^https?:/.test(href) || href === (response.url || url) || found.some((item) => item.href === href)) continue; // not the page itself
        found.push({ name: labelOf(doc.name, href), href, type: "" });
      }
    } catch (error) {
      note = aiReadNote(error);
    }
  } else if (!text && !isPdf) {
    note = "The website gave no text to read. Open the tender on the website for its documents.";
  }

  const items = found.map((item) => {
    const named = FILE.test(item.name) ? item.name : `${item.name}${FILE.exec(item.href)?.[0].replace(/[?#].*$/, "") ?? ".pdf"}`;
    return { name: named, description: item.name === named ? "" : item.name, sizeKb: "", type: item.type, href: item.href };
  });
  if (isPdf && body.length) items[0].sizeKb = String(Math.round(body.length / 1024));
  if (!items.length && !note) note = "No document links were found for this tender. Open it on the website.";
  return { fields, documents: items.length ? [{ section: "Tender documents", items }] : [], note };
}

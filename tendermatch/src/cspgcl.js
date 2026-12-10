/**
 * CSPGCL (Chhattisgarh State Power Generation) live tenders.
 * Homepage cspgcl.co.in / cspc.co.in is a JS shell; tenders come from ESC API:
 *   https://escapi.cspdcl.co.in/api/api/urjainet/tender-transmission/all-tenders-transmission?company=CSPGCL
 */
const cheerio = require("cheerio");
const { fetch, Agent } = require("undici");
const cfg = require("./config");
const { amountStatus } = require("./criteria");
const { norm, matchKeywords, matchBroad, findAmountINR, findDates } = require("./extract");
const { newContext } = require("./browser");

const LIST_URL = "https://cspc.co.in/cspc/tender-generation/";
const API_URL =
  "https://escapi.cspdcl.co.in/api/api/urjainet/tender-transmission/all-tenders-transmission?company=CSPGCL";

const dispatcher = new Agent({
  connect: { rejectUnauthorized: !cfg.allowInsecureTls },
  headersTimeout: cfg.timeoutMs,
  bodyTimeout: cfg.timeoutMs,
});

function isCspgclSite(site) {
  const s = `${site.name || ""} ${site.url || ""}`.toLowerCase();
  return (
    /\bcspgcl\b/.test(s) ||
    /cspgcl\.co\.in/.test(s) ||
    /cspc\.co\.in/.test(s) ||
    /tender-generation/.test(s)
  );
}

function parseCostINR(v) {
  if (v == null || v === "") return null;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const s = String(v).replace(/,/g, "").replace(/\/-/g, "").trim();
  if (!s || s === "—" || s === "-") return null;
  if (/lakh|lac|crore|\bcr\b|₹|rs\.?|inr/i.test(s)) return findAmountINR(s);
  const m = s.match(/([\d.]+)/);
  if (!m) return findAmountINR(s);
  const n = parseFloat(m[1]);
  return Number.isFinite(n) ? n : null;
}

function formatClosing(v) {
  if (!v) return null;
  const s = String(v).trim();
  // "2026-12-21 15:00" -> readable
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  if (!m) return s;
  const h = Number(m[4]);
  const ampm = h >= 12 ? "pm" : "am";
  const h12 = ((h + 11) % 12) + 1;
  return `${m[3]} ${["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][Number(m[2]) - 1]} ${m[1]} ${h12}:${m[5]} ${ampm}`;
}

function tenderLink(row) {
  // Public listing page; documents need separate API — keep list URL with notice no. for searchability
  const notice = encodeURIComponent(row.tenderNoticeNo || row.id || "");
  return `${LIST_URL}?notice=${notice}`;
}

/** Match only the tender scope/notice — never the office name ("Coal & Transport") or dummy ash/coal text. */
function scopeText(rowOrTender) {
  return [
    rowOrTender.scopeOfWork || rowOrTender.title,
    rowOrTender.tenderNoticeNo || rowOrTender.reference_no,
    rowOrTender.remark,
  ]
    .filter(Boolean)
    .join(" | ")
    .replace(/\s+/g, " ")
    .trim();
}

function rowToBlock(row) {
  const text = [
    scopeText(row),
    row.estimatedCost != null && `Estimated Cost Rs. ${row.estimatedCost}`,
    row.closingDateTime && `Closing: ${row.closingDateTime}`,
  ]
    .filter(Boolean)
    .join(" | ")
    .replace(/\s+/g, " ")
    .trim();
  return { text, matchText: scopeText(row), link: tenderLink(row), n: norm(scopeText(row)), row };
}

function headingKeyword(keywords, headingRe, preferRe) {
  const pool = keywords.filter((k) => headingRe.test(k.heading || ""));
  if (!pool.length) return null;
  if (preferRe) {
    const pref = pool.find((k) => preferRe.test(k.keyword || ""));
    if (pref) return pref;
  }
  return pool[0];
}

/** Exact keywords.xlsx hit, else a tight coal/ash phrase in the tender scope. */
function pickCspgclHit(text, keywords) {
  const block = { text, n: norm(text) };
  const hits = matchKeywords(block, keywords);
  if (hits.length) return hits[0];
  const broad = matchBroad(block);
  if (!broad.length) return null;
  if (broad.includes("ash") || /\bash\b/i.test(text)) {
    if (/transport/i.test(text)) return headingKeyword(keywords, /^ASH$/i, /ash transportation/i);
    if (/utili[sz]/i.test(text)) return headingKeyword(keywords, /^ASH$/i, /ash utilization|ash utilisation|ash disposal/i);
    return headingKeyword(keywords, /^ASH$/i, /^fly ash$/i);
  }
  if (broad.includes("ob/mining")) return headingKeyword(keywords, /OB Removal/i, /OB Removal/i);
  if (broad.includes("coal work") || (broad.includes("plant") && /coal handling|\bchp\b/i.test(text))) {
    if (!/(handling|transport|loading|unloading|lifting|crush|hopper|stockyard|rake)/i.test(text)) return null;
    if (/transport/i.test(text)) return headingKeyword(keywords, /Coal Transportation/i, /Coal Transportation/i);
    return headingKeyword(keywords, /Coal Loading/i, /Coal Handling/i);
  }
  if (broad.includes("plant") && /\bahp\b|ash handling/i.test(text)) return headingKeyword(keywords, /AHP/i, /Ash Handling Plant/i);
  return null;
}

function amountAllowed(amountCrore, minCrore, maxCrore) {
  if (amountCrore == null) return cfg.keepUnknownAmount;
  return amountStatus(amountCrore, Number(minCrore || 0), maxCrore) === "Qualified";
}

/** CSPGCL listing: keyword match + heading min amount only. */
function cspgclTenderAllowed(t, keywords) {
  if (!isCspgclSite({ name: t.portal, url: `${t.portal_url || ""} ${t.source || ""} ${t.link || ""}` })) return true;
  const title = String(t.title || "");
  const { ruleCheck } = require("./index");
  if (ruleCheck(title) === "no") return false;
  const hit = pickCspgclHit(scopeText(t), keywords || []);
  if (!hit) return false;
  const amountCrore = t.amountCrore != null ? Number(t.amountCrore) : t.amountInr != null ? +(t.amountInr / 1e7).toFixed(2) : null;
  return amountAllowed(amountCrore, hit.minCrore, hit.maxCrore);
}

function rowToTender(row, hit, site) {
  const amountInr = parseCostINR(row.estimatedCost) ?? findAmountINR(row.scopeOfWork || "");
  const amountCrore = amountInr != null ? +(amountInr / 1e7).toFixed(2) : null;
  const minCrore = Number(hit.minCrore || 0);
  const status = amountStatus(amountCrore, minCrore, hit.maxCrore);

  return {
    heading: hit.heading,
    keyword: hit.keyword,
    minCrore,
    maxCrore: hit.maxCrore ?? null,
    title: String(row.scopeOfWork || row.tenderNoticeNo || "").replace(/\s+/g, " ").trim().slice(0, 400),
    reference_no: row.tenderNoticeNo || null,
    organization: row.issuingOffice || "CSPGCL",
    amountInr,
    amount_text: amountInr != null ? `Rs. ${Number(amountInr).toLocaleString("en-IN")}` : null,
    emd_inr: null,
    closing_date: formatClosing(row.closingDateTime) || findDates(`${row.closingDateTime || ""} ${row.scopeOfWork || ""}`).closing_date,
    opening_date: formatClosing(row.openingDateTime) || null,
    published_date: row.publishedDate || findDates(`${row.tenderNoticeNo || ""} ${row.scopeOfWork || ""}`).published_date,
    location: /korba|marwa|htps|abvtps|dspm/i.test(String(row.scopeOfWork || "") + String(row.issuingOffice || ""))
      ? (String(row.scopeOfWork || "").match(/\b(Korba West|Korba East|Marwa|Raipur|DSPM)[^,.]{0,40}/i) || [])[0] || "Chhattisgarh"
      : "Chhattisgarh",
    portal: site.name,
    classification: site.classification,
    link: tenderLink(row),
    source: LIST_URL,
    reason: `Live CSPGCL tender matched filter keyword "${hit.keyword}" (${hit.heading}).`,
    tender_id: row.tenderNoticeNo || row.id || null,
    portal_url: site.url,
    search_url: LIST_URL,
    amountCrore,
    status,
  };
}

async function fetchAllTenders() {
  const res = await fetch(API_URL, {
    headers: {
      Accept: "application/json, text/plain, */*",
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      Origin: "https://cspc.co.in",
      Referer: LIST_URL,
    },
    dispatcher,
    redirect: "follow",
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`CSPGCL API HTTP ${res.status}`);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("CSPGCL API returned non-JSON");
  }
  if (!data.success || !Array.isArray(data.data)) {
    const rendered = await scrapeRenderedTenders();
    if (rendered.length) return rendered;
    throw new Error("CSPGCL API unexpected shape");
  }
  return data.data;
}

function tidyStamp(s) {
  return String(s || "")
    .replace(/(\d{4})(\d{1,2}:\d{2})/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
}

function tableRows($, table) {
  const rows = [];
  $(table).find("tr").each((_, tr) => {
    const cells = $(tr).find("td").map((__, td) => $(td).text().replace(/\s+/g, " ").trim()).get();
    if (cells.length < 6) return;
    const notice = cells[1];
    if (!notice || /tender notice/i.test(notice)) return;
    rows.push({
      tenderNoticeNo: notice,
      scopeOfWork: cells[2],
      issuingOffice: cells[3],
      estimatedCost: cells[4] && cells[4] !== "—" ? cells[4] : null,
      closingDateTime: tidyStamp(cells[5]),
      openingDateTime: tidyStamp(cells[6]),
      remark: cells[8] && cells[8] !== "—" ? cells[8] : null,
      publishedDate: findDates(`${notice} ${cells[2] || ""}`).published_date,
    });
  });
  return rows;
}

/** Public Generation Tenders page still lists notice, amount, closing and opening dates. */
async function scrapeRenderedTenders() {
  const ctx = await newContext();
  const page = await ctx.newPage();
  try {
    await page.goto(LIST_URL, { waitUntil: "domcontentloaded", timeout: cfg.browserTimeoutMs || 45000 });
    await page.waitForSelector("table", { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(1500);
    const all = [];
    const seen = new Set();
    const harvest = async () => {
      const html = await page.content();
      const $ = cheerio.load(html);
      const tables = $("table").toArray().filter((tb) => /tender notice/i.test($(tb).text()) && /closing date/i.test($(tb).text()));
      for (const table of tables) {
        for (const row of tableRows($, table)) {
          const key = String(row.tenderNoticeNo).toLowerCase();
          if (!key || seen.has(key)) continue;
          seen.add(key);
          all.push(row);
        }
      }
      return tables.length;
    };
    for (let i = 0; i < 24; i++) {
      const tables = await harvest();
      if (!tables) break;
      const before = all.length;
      const showing = await page.evaluate(() => (document.body.innerText.match(/Showing[^\n]+/g) || []).join(" | "));
      const clicked = await page.evaluate(() => {
        const btns = [...document.querySelectorAll("button")].filter((b) => /^next$/i.test((b.innerText || "").trim()) && !b.disabled && b.getAttribute("aria-disabled") !== "true");
        btns.forEach((b) => b.click());
        return btns.length;
      });
      if (!clicked) break;
      await page.waitForFunction(
        (prev) => (document.body.innerText.match(/Showing[^\n]+/g) || []).join(" | ") !== prev,
        showing,
        { timeout: 5000 }
      ).catch(() => {});
      await page.waitForTimeout(400);
      await harvest();
      if (all.length === before) break;
    }
    return all;
  } finally {
    await ctx.close().catch(() => {});
  }
}

/**
 * Pull live CSPGCL tenders and keep those matching the user's keyword filters.
 * No AI required — API already has notice no., scope, cost, closing date.
 */
async function crawlCspgcl(site, keywords, log) {
  const rows = await fetchAllTenders();
  const tenders = [];
  const seen = new Set();

  for (const row of rows) {
    const block = rowToBlock(row);
    const hit = pickCspgclHit(block.matchText, keywords);
    if (!hit) continue;
    const tender = rowToTender(row, hit, site);
    if (!cspgclTenderAllowed({ ...tender, portal: site.name, portal_url: site.url, source: LIST_URL }, keywords)) continue;
    const key = String(row.tenderNoticeNo || row.id || block.text).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tenders.push(tender);
  }

  log.status = 200;
  log.url = LIST_URL;
  log.blocks = rows.length;
  log.hits = tenders.length;
  log.relevant = tenders.length;
  log.discovered = rows.length;
  log.matched = tenders.length;
  log.rejected = Math.max(0, rows.length - tenders.length);
  log.note += `CSPGCL API live: ${rows.length} published tenders, ${tenders.length} matched filters. `;
  log.result = tenders.length ? "Tenders found" : "No keyword match";
  return { tenders, url: LIST_URL };
}

module.exports = { isCspgclSite, crawlCspgcl, cspgclTenderAllowed, pickCspgclHit, LIST_URL, API_URL };

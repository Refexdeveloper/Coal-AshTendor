#!/usr/bin/env node
/**
 * AI Tender Scraper
 *   node src/index.js                      -> all Government portals (Central Govt, Central PSU, State Govt)
 *   node src/index.js --limit 5            -> first 5 portals only (testing)
 *   node src/index.js --site eprocure      -> portals whose name/url contains "eprocure"
 *   node src/index.js --class "Private"    -> another classification
 */
const pLimit = require("p-limit");
const cfg = require("./config");
const { loadWebsites, loadKeywords } = require("./loadInputs");
const { fetchPage, pdfText } = require("./fetchPage");
const cheerio = require("cheerio");
const { extractBlocks, pageText, matchKeywords, matchBroad, findAmountINR, findDates, noticeFacts, norm } = require("./extract");
const { classifyCandidates, extractDetail, verifyTenders } = require("./ai");
const { writeReport } = require("./report");
const store = require("./store");
const { amountStatus } = require("./criteria");

let runOpts = {}; // per-run options (recheck)

/** Technical error -> plain English for the Site Log */
function friendlyError(err, status) {
  const e = String(err || "");
  if (/ENOTFOUND|EAI_AGAIN|ERR_NAME_NOT_RESOLVED/.test(e)) return "Website address not found – link is wrong or internet is blocked";
  if (/TIMEOUT|aborted|Timeout/i.test(e)) return "Website not responding (too slow or down) – try again later";
  if (/ECONNREFUSED|ECONNRESET|ERR_CONNECTION/i.test(e)) return "Website refused the connection – it may be down";
  if (/SSL|TLS|CERT/i.test(e)) return "Website security (SSL) error";
  if (/Headless browser could not start/.test(e)) return e;
  if (status === 404) return "Page not found (404) – link is wrong";
  if (status === 403 || status === 401) return "Access denied – site needs login or blocks automated access";
  if (status === 405) return "Page needs login/form submit – cannot be read directly";
  if (status >= 500) return `Website server error (HTTP ${status})`;
  return e || (status ? `HTTP ${status}` : "Unknown error");
}

/** Are we online at all? (Sandboxed terminals, e.g. Cursor, block DNS) */
async function networkCheck() {
  const tests = ["https://eprocure.gov.in/eprocure/app", "https://tntenders.gov.in", "https://www.google.com"];
  const r = await Promise.all(tests.map((u) => fetchPage(u, 1).then((p) => p.ok || p.status > 0)));
  return r.some(Boolean);
}

/** "14-Dec-2026 03:30 PM", "14/12/2026", "2026-12-14" ... -> Date or null */
function parseDate(s) {
  if (!s) return null;
  const str = String(s).trim();
  const mon = { jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11 };
  let m = str.match(/(\d{1,2})[-/ .]([a-z]{3})[a-z]*[-/ .,]+(\d{4})/i);
  if (m && mon[m[2].toLowerCase()] != null) return new Date(+m[3], mon[m[2].toLowerCase()], +m[1], 23, 59);
  m = str.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3], 23, 59);
  m = str.match(/(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/);
  if (m) return new Date(+m[3], +m[2] - 1, +m[1], 23, 59);
  m = str.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2})\b/); // dd/mm/yy
  if (m) return new Date(2000 + +m[3], +m[2] - 1, +m[1], 23, 59);
  m = str.match(/(\d{1,2})[-/ .]([a-z]{3})[a-z]*[-/ .,]+(\d{2})\b/i); // 14-Dec-26
  if (m && mon[m[2].toLowerCase()] != null) return new Date(2000 + +m[3], mon[m[2].toLowerCase()], +m[1], 23, 59);
  return null;
}

/** Fixed rules before the AI: clear YES phrases are always kept, clear NO words always dropped. */
const ASH = "(?:dry\\s+)?(?:fly|pond|bottom|conditioned)\\s*ash";
const RULE_YES = new RegExp([
  `(?:sale|e-?\\s?auction|auction|eoi|purchase|lifting)\\b[^,.;]{0,40}\\b${ASH}`,
  `\\b${ASH}\\b[^,.;]{0,15}\\b(?:sale|e-?\\s?auction|auction|lifting|transportation|disposal)\\b`,
  `transport\\w*\\s+(?:and\\s+delivering\\s+)?of\\s+(?:rom\\s+|raw\\s+|crushed\\s+|sized\\s+|surface\\s+miner\\s+)?(?:coal|${ASH}|ash)\\b`,
  `\\b(?:ob|overburden)\\s+removal|removal\\s+of\\s+(?:ob|overburden)`,
  `\\bash\\s+(?:disposal|evacuation|lifting|transportation)\\b`,
  `supply\\s+of\\s+(?:\\d[\\d,]*\\s*mt\\s+)?(?:\\w+\\s+){0,2}(?:steam\\s+|imported\\s+|domestic\\s+|non-coking\\s+|washed\\s+|raw\\s+)?coal\\b(?!\\s*(?:mill|feeder|nozzle|handling))`,
].join("|"), "i");
const RULE_NO = new RegExp([
  "\\bspares?\\b", "refractory", "\\bcement\\b", "\\bppc\\b", "\\bbricks?\\b", "\\bvalves?\\b", "\\bfittings?\\b",
  "housekeeping", "watch\\s*(?:and|&)\\s*ward", "traffic marshal", "surveillance", "potholes?", "resurfacing", "piezometer",
  "sampling", "testing agency", "fabrication", "\\berection\\b", "replacement of pipes", "pipe\\s*lines?\\s+(?:from|for|of)",
  "r\\s*&\\s*m\\b", "renovation", "augmentation", "modification", "\\bhmis?\\b", "gear\\s*box", "compressors?", "motor drives?", "limit switch",
  "\\bcables?\\b", "manpower supply", "supply of manpower", "grass cutting", "silt",
  "service engineer", "revamping", "design,?\\s+engineering", "\\binstruments?\\b", "cast basalt", "mill rejects", "magnets?",
  "^\\s*bid no:?\\s*gem/\\S+\\s*$",
  "(?:construction|widening|strengthening|repair\\w*|spraying)[^,.;]{0,60}\\broad\\b",
].join("|"), "i");
function ruleCheck(title) {
  const t = String(title || "");
  if (RULE_NO.test(t)) return "no";
  // "Procurement of …" is usually stores/spares – but NOT when it is coal / ash itself (coal supply, dry fly ash rakes)
  if (/procurement of/i.test(t) && !/\b(coal|fly\s*ash|pond\s*ash|bottom\s*ash|dry\s+fly|ash|overburden)\b/i.test(t)) return "no";
  if (RULE_YES.test(t)) return "yes";
  return "ai";
}

/** Keyword + local amount/date extraction when OpenAI cannot classify a portal. */
function localClassify(c, headings) {
  const hit = (c.hits && c.hits[0]) || {};
  const heading = headings.find((h) => h.heading === hit.heading) || headings[0] || {};
  const dates = findDates(c.text);
  const relevant = ruleCheck(c.text) !== "no" && Boolean((c.hits && c.hits.length) || (c.broad && c.broad.length));
  return {
    id: c.id,
    relevant,
    relevance: relevant ? 82 : 10,
    heading: heading.heading || hit.heading || null,
    matched_keyword: hit.keyword || (c.broad && c.broad[0]) || null,
    title: String(c.text || "").slice(0, 300),
    reference_no: null,
    organization: null,
    amount_inr: findAmountINR(c.text),
    amount_text: null,
    emd_inr: null,
    closing_date: dates.closing_date,
    published_date: dates.published_date,
    location: null,
    state: null,
    reason: "Matched your keyword filter; amount and dates read from the portal listing.",
  };
}

function applyNotice(tender, text) {
  const facts = noticeFacts(text);
  if (tender.amountInr == null && facts.amountInr != null) {
    tender.amountInr = facts.amountInr;
    tender.amount_text = facts.amount_text || tender.amount_text;
  }
  tender.closing_date = tender.closing_date || facts.closing_date;
  tender.published_date = tender.published_date || facts.published_date;
  tender.reference_no = tender.reference_no || facts.reference_no;
  if (!tender.tender_id && facts.reference_no) tender.tender_id = facts.reference_no;
}

async function htmlDetail(url, jar) {
  const page = await fetchPage(url, 1, jar);
  if (!page.ok || !page.html) return "";
  if (/pdf/i.test(page.type)) return pdfText(page.url || url);
  return pageText(page.html);
}

function dayValue(s) {
  const d = parseDate(s);
  if (!d) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function inDateRange(t, opts = {}) {
  const pub = dayValue(t.published_date);
  const close = dayValue(t.closing_date);
  if (opts.publishedFrom && (!pub || pub < opts.publishedFrom)) return false;
  if (opts.publishedTo && (!pub || pub > opts.publishedTo)) return false;
  if (opts.closingFrom && (!close || close < opts.closingFrom)) return false;
  if (opts.closingTo && (!close || close > opts.closingTo)) return false;
  return true;
}

/** Old notice? (closing date passed, or reference/title only mentions years ≥2 years ago) */
function isStale(t) {
  const cd = parseDate(t.closing_date);
  if (cd) return cd < new Date();
  const txt = `${t.reference_no || ""} ${t.title || ""} ${t.tender_id || ""}`;
  // Financial year "FY 25-26" / "2025-26": old once that FY ended (31 March)
  const fys = [...txt.matchAll(/\b(?:FY\s*:?\s*)?(20)?(\d{2})\s*[-–/]\s*(20)?(\d{2})\b/gi)]
    .map((m) => [2000 + +m[2], 2000 + +m[4]]).filter(([a, b]) => b === a + 1 && a >= 2010 && a <= 2040);
  if (fys.length) {
    const endYear = Math.max(...fys.map(([, b]) => b));
    return new Date(endYear, 3, 1) < new Date(); // FY ends 31 Mar endYear
  }
  const years = txt.match(/\b20[0-3]\d\b/g);
  if (!years) return false;
  return Math.max(...years.map(Number)) <= new Date().getFullYear() - 2;
}
const { renderPage, closeBrowser } = require("./browser");
const { isGemSite, crawlGem } = require("./gem");
const { isCspgclSite, crawlCspgcl } = require("./cspgcl");

const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf("--" + name); return i >= 0 ? args[i + 1] : undefined; };

/** Reject if a single portal scrape runs longer than ms (leaves other sites free to finish). */
function withTimeout(promise, ms, label) {
  let timer;
  const timed = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label || "Portal"} timed out after ${Math.round(ms / 1000)}s – skipped so the run can finish`)),
      ms
    );
  });
  return Promise.race([promise.finally(() => clearTimeout(timer)), timed]);
}

/** NIC GePNIC portals (eprocure.gov.in, *.nic.in/nicgep/app ...): crawl public "Tenders by Organisation" lists. */
function nicBase(url, html) {
  const m = url.match(/^(https?:\/\/[^/]+\/[^?#]*?\/app)\b/i);
  if (m && /nicgep|eprocure|etender|tender/i.test(url)) return m[1];
  const h = html && html.match(/href="([^"]*\/app)\?page=FrontEndTendersByOrganisation/i);
  if (h) return new URL(h[1], url).toString();
  return null;
}

async function crawlNIC(base, jar, log) {
  const listUrl = `${base}?page=FrontEndTendersByOrganisation&service=page`;
  const list = await fetchPage(listUrl, 2, jar);
  if (!list.ok) return null;
  const $ = cheerio.load(list.html);
  const orgs = [];
  $("a[href*='DirectLink']").each((_, a) => {
    const row = $(a).closest("tr").text().replace(/\s+/g, " ").trim();
    orgs.push({ name: row, url: new URL($(a).attr("href"), listUrl).toString() });
  });
  if (!orgs.length) return null;
  const blocks = [];
  const lim = pLimit(2);
  await Promise.all(orgs.slice(0, cfg.maxNicOrgs).map((o) => lim(async () => {
    const p = await fetchPage(o.url, 2, jar);
    if (p.ok && p.html) blocks.push(...extractBlocks(p.html, p.url).filter((b) => /\[.*\]/.test(b.text)));
  })));
  log.note += `NIC portal: ${orgs.length} organisations crawled. `;
  return { blocks, url: listUrl };
}

/** Home page instead of tender list? Find links like "Tenders", "Current Tenders", "NIT", "e-Auction" on the same site. */
function discoverTenderLinks(html, baseUrl) {
  const $ = cheerio.load(html);
  const host = new URL(baseUrl).host.replace(/^www\./, "");
  const out = new Map();
  $("a[href]").each((_, a) => {
    const text = $(a).text().replace(/\s+/g, " ").trim();
    const href = $(a).attr("href");
    if (!href || /^(javascript|mailto|#)/i.test(href.trim())) return;
    let u;
    try { u = new URL(href.trim(), baseUrl); } catch { return; }
    if (/\.(pdf|docx?|xlsx?|zip|rar|jpe?g|png|gif|js|css)$/i.test(u.pathname)) return;
    if (/about|contact|e-?payment/i.test(u.pathname)) return;
    if (u.host.replace(/^www\./, "") !== host) return;
    const t = (text + " " + u.pathname).toLowerCase();
    if (!/(tender|nit\b|e-?auction|auction|procurement|notice inviting|bids?\b)/.test(t)) return;
    if (/(result|award|archive|cancel|corrigend|manual|faq|help|login|register|guideline|policy|vendor reg)/.test(t)) return;
    const score = (/(current|active|latest|live|open)/.test(t) ? 2 : 0) + (/tender|auction/.test(text.toLowerCase()) ? 1 : 0);
    u.hash = "";
    const key = u.toString();
    if (key !== baseUrl && (!out.has(key) || out.get(key) < score)) out.set(key, score);
  });
  return [...out.entries()].sort((a, b) => b[1] - a[1]).slice(0, cfg.maxTenderSubpages).map(([u]) => u);
}

async function processSite(site, keywords, headings) {
  const log = { ...site, result: "", status: "", blocks: 0, hits: 0, relevant: 0, note: "" };
  const jar = {};

  // GeM: live BidPlus bids matched to the user's keyword/heading filters (no AI gate).
  if (isGemSite(site)) {
    try {
      const gem = await crawlGem(site, keywords, log);
      return { log, tenders: gem.tenders || [] };
    } catch (e) {
      log.result = "Fetch failed";
      log.note = e.message || "GeM crawl failed";
      return { log, tenders: [] };
    }
  }

  // CSPGCL: homepage is empty SPA — use ESC JSON API (includes CEC/AU&PC/HTPS-KW/W/2026/61 & /66).
  if (isCspgclSite(site)) {
    try {
      const csp = await crawlCspgcl(site, keywords, log);
      return { log, tenders: csp.tenders || [] };
    } catch (e) {
      log.result = "Fetch failed";
      log.note = e.message || "CSPGCL crawl failed";
      return { log, tenders: [] };
    }
  }

  let page = await fetchPage(site.url, 2, jar);
  let blocks = page.ok && page.html ? extractBlocks(page.html, page.url) : [];
  let base = page.ok ? nicBase(page.url, page.html) : null;

  // JavaScript portal? render it in headless Chrome when plain fetch gets too little
  const dnsDead = /ENOTFOUND|EAI_AGAIN/.test(page.error || "");
  const wantBrowser = cfg.useBrowser === "always" || (cfg.useBrowser === "auto" && !base && !dnsDead && blocks.length < cfg.browserMinBlocks);
  if (wantBrowser) {
    const r = await renderPage(site.url);
    if (r.ok && r.html) {
      const rb = extractBlocks(r.html, r.url);
      if (rb.length > blocks.length || !page.ok) {
        page = r;
        blocks = rb;
        base = nicBase(r.url, r.html);
        log.note += "Rendered with headless browser. ";
      }
    } else if (!page.ok) {
      page.error = (page.error ? page.error + " / " : "") + "browser: " + r.error;
    }
  }

  log.status = page.status;
  if (!page.ok || !page.html) {
    log.result = "Fetch failed";
    log.note += friendlyError(page.error, page.status);
    log.error = page.error || `HTTP ${page.status}`;
    return { log, tenders: [] };
  }
  if (base) {
    const nic = await crawlNIC(base, jar, log);
    if (nic && nic.blocks.length) blocks = nic.blocks.concat(blocks);
    else log.note += "NIC organisation list needs login – only home-page latest tenders scanned. ";
  } else if (cfg.maxTenderSubpages > 0) {
    // Not a NIC portal: also open the site's own "Tenders" pages (fixes links that point to a home page)
    const subs = discoverTenderLinks(page.html, page.url);
    for (const u of subs) {
      let sp = await fetchPage(u, 1, jar);
      let sb = sp.ok && sp.html ? extractBlocks(sp.html, sp.url) : [];
      if (sb.length < cfg.browserMinBlocks && cfg.useBrowser !== "never") {
        const r = await renderPage(u);
        if (r.ok && r.html) { const rb = extractBlocks(r.html, r.url); if (rb.length > sb.length) sb = rb; }
      }
      blocks = blocks.concat(sb);
    }
    if (subs.length) log.note += `Also scanned tender pages: ${subs.join(" , ")} . `;
  }
  if (base) site.searchUrl = `${base}?page=FrontEndAdvancedSearch&service=page`;
  log.blocks = blocks.length;
  if (/captcha/i.test(page.html) && blocks.length < 40) log.note = "Page has CAPTCHA – only public listing scanned. ";
  if (blocks.length < 10) log.note += "Very little text – site probably needs login. ";
  return finishSite(site, keywords, headings, log, blocks, page.url, jar);
}

async function finishSite(site, keywords, headings, log, blocks, sourceUrl, jar) {
  // 1) Local keyword filter (cheap) – keep the most specific blocks only
  let candidates = [];
  for (const b of blocks) {
    const hits = matchKeywords(b, keywords);
    const broad = hits.length ? [] : matchBroad(b);
    if (!hits.length && !broad.length) continue;
    candidates.push({ text: b.text, link: b.link, hits, broad });
  }
  // drop blocks that fully contain a smaller matched block (e.g. whole table vs. its row)
  candidates = candidates.filter((c) => !candidates.some((o) => o !== c && o.text.length < c.text.length && c.text.includes(o.text)));
  candidates = candidates.slice(0, cfg.maxCandidatesPerSite).map((c, id) => ({ ...c, id, hints: c.hits.length ? [...new Set(c.hits.map((h) => h.keyword))].slice(0, 5) : ["broad: " + c.broad.join("/")] }));
  log.hits = candidates.length;
  // "Discovered" = tender listings on this site that the keyword/phrase filter picked up for checking
  log.discovered = candidates.length;
  log.matched = 0;
  log.rejected = 0;
  if (!candidates.length) {
    log.result = "No keyword match";
    return { log, tenders: [] };
  }
  // Skip anything the AI already checked in an earlier search (saves time + API cost, no repeats)
  if (!runOpts.recheck) {
    const before = candidates.length;
    candidates = candidates.filter((c) => {
      const v = store.checkedVerdict(c.text);
      if (v === 0) { log.rejected++; return false; }
      // A title already seen still needs another pass when its notice was never opened.
      if (v === 1 && !store.noticeMissing(site.name, c.text)) { log.matched++; return false; }
      return true;
    });
    log.skipped = before - candidates.length;
    if (log.skipped) log.note += `${log.skipped} already checked earlier – skipped. `;
    if (!candidates.length) {
      log.result = "No new tenders";
      return { log, tenders: [] };
    }
  }
  const prevMatched = log.matched;

  // 2) AI: is it a real relevant tender? extract value, amount and dates.
  // If OpenAI is unavailable, keep keyword matches and fill amount/dates locally.
  // Do this before calling the API so a missing key does not wait on retries.
  let ai;
  let aiFailed = false;
  if (!cfg.openaiKey) {
    aiFailed = true;
    log.note += "Matched by keyword and amount (no AI key on the server). ";
    ai = candidates.map((c) => localClassify(c, headings));
  } else {
    try {
      ai = await classifyCandidates(site, candidates, headings);
    } catch (e) {
      aiFailed = true;
      log.note += `AI unavailable (${friendlyError(e.message)}) – keyword/amount/date match used. `;
      ai = candidates.map((c) => localClassify(c, headings));
    }
  }
  const tenders = [];
  let detailFetches = 0;
  let pdfReads = 0;
  let rejected = 0, expired = 0, already = 0, removed = 0;
  for (const r of ai) {
    const c = candidates.find((x) => x.id === r.id);
    if (!c) continue;
    const ok = r.relevant && Number(r.relevance ?? 0) >= cfg.minRelevance;
    store.markChecked(c.text, ok);
    if (!ok) {
      if (r.relevant) rejected++;
      // Re-check: an earlier (keyword-only) match the AI now rejects is removed from the matches
      if (runOpts.recheck && !aiFailed) removed += store.dropByListing(site.name, c.text, `AI re-check: ${r.reason || "not relevant"}`);
      continue;
    }
    const kw = c.hits.find((h) => h.keyword === r.matched_keyword) || c.hits[0] || {};
    const heading = headings.find((h) => h.heading === r.heading) || headings.find((h) => h.heading === kw.heading);
    if (!heading) continue;
    const t = {
      heading: heading.heading, keyword: r.matched_keyword || kw.keyword || "(AI match)", minCrore: heading.minCrore, maxCrore: heading.maxCrore ?? null,
      title: r.title || c.text.slice(0, 300), reference_no: r.reference_no, organization: r.organization || site.name,
      amountInr: r.amount_inr ?? findAmountINR(c.text), amount_text: r.amount_text, emd_inr: r.emd_inr,
      closing_date: r.closing_date || findDates(c.text).closing_date, published_date: r.published_date || findDates(c.text).published_date, state: r.state || null, location: r.location, portal: site.name, classification: site.classification,
      link: c.link, source: sourceUrl, reason: r.reason, relevance: r.relevance,
      tender_id: (c.text.match(/\[(\d{4}_[A-Z0-9]+_\d+_\d+)\]/) || [])[1] || (c.text.match(/(GEM\/\d{4}\/[BR]\/\d+)/) || [])[1] || null,
      portal_url: site.url, search_url: site.searchUrl || null,
    };
    applyNotice(t, `${t.title || ""} ${c.text || ""}`);
    const saved = store.getTender(t);
    const savedAmountOk = saved && saved.amountInr != null && (saved.amount_text || saved.amountInr >= 1e7);
    if (saved && saved.noticeRead && savedAmountOk && saved.closing_date) {
      t.amountInr = t.amountInr ?? saved.amountInr;
      t.amount_text = t.amount_text || saved.amount_text;
      t.closing_date = t.closing_date || saved.closing_date;
      t.published_date = t.published_date || saved.published_date;
      t.reference_no = t.reference_no || saved.reference_no;
      t.tender_id = t.tender_id || saved.tender_id;
    } else if (c.link && c.link !== sourceUrl && cfg.followDetails && (!t.amountInr || !t.closing_date)) {
      // The public list is often only a title. Amount, date and auction number are inside the notice.
      const isPdf = /\.pdf(\s*$|\?|#)/i.test(String(c.link).trim());
      const room = isPdf ? pdfReads < cfg.maxPdfPerSite : detailFetches < cfg.maxDetailPerSite;
      if (room) {
        if (isPdf) pdfReads++;
        else detailFetches++;
        t.noticeRead = true;
        const text = isPdf ? await pdfText(c.link) : await htmlDetail(c.link, jar);
        if (text) {
          applyNotice(t, text);
          if (isPdf) t.reason = "Amount, date and auction number read from the notice PDF.";
          if (!isPdf && cfg.openaiKey) {
            try {
              const det = await extractDetail(`Tender: ${t.title}\n\nPage text:\n${text}`);
              t.amountInr = det.amount_inr ?? t.amountInr ?? findAmountINR(text);
              t.amount_text = det.amount_text || t.amount_text;
              t.emd_inr = det.emd_inr ?? t.emd_inr;
              t.closing_date = det.closing_date || t.closing_date;
              t.reference_no = det.reference_no || t.reference_no;
              t.location = det.location || t.location;
              t.published_date = det.published_date || t.published_date;
              t.state = det.state || t.state;
              if (det.organization) t.organization = det.organization;
            } catch { /* listing text and notice figures stay */ }
          }
        }
      }
    }
    t.amountCrore = t.amountInr ? +(t.amountInr / 1e7).toFixed(2) : null;
    t.status = amountStatus(t.amountCrore, t.minCrore, t.maxCrore);
    if (cfg.skipExpired && isStale(t)) {
      expired++;
      store.addTender(t);
      continue;
    }
    if (store.hasTender(t)) { store.addTender(t); already++; continue; }
    tenders.push(t);
  }
  // 4) Fixed rules + second strict AI check on the unclear ones – removes false items
  if (tenders.length) {
    const before = tenders.length;
    const verdict = tenders.map((t) => ruleCheck(t.title));
    const unclear = tenders.filter((t, i) => verdict[i] === "ai");
    const keep = cfg.openaiKey && unclear.length ? await verifyTenders(unclear).catch(() => null) : null;
    const kept = tenders.filter((t, i) => verdict[i] === "yes" || (verdict[i] === "ai" && (!keep || keep.has(unclear.indexOf(t)))));
    tenders.length = 0;
    tenders.push(...kept);
    rejected += before - kept.length;
  }
  log.matched = prevMatched + tenders.length + already;
  log.rejected = Math.max(0, log.discovered - log.matched);
  if (removed) log.note += `${removed} earlier matches removed after AI re-check. `;
  if (runOpts.recheck && !aiFailed) log.note += "Re-checked with AI. ";
  if (rejected) log.note += `${rejected} doubtful AI matches dropped. `;
  if (pdfReads) log.note += `Read ${pdfReads} notice PDF${pdfReads === 1 ? "" : "s"} for amount, date and auction number. `;
  if (expired) log.note += `${expired} expired dropped. `;
  if (already) log.note += `${already} already found earlier. `;
  log.relevant = tenders.length;
  log.result = tenders.length ? "New tenders found" : "No new tenders";
  return { log, tenders };
}

/**
 * Run the scraper. opts: { classes, site, limit, headings: [names], onProgress(evt) }
 * Returns { tenders, siteLog, file }.
 */
async function runScrape(opts = {}) {
  const emit = opts.onProgress || (() => {});
  const startedAt = new Date().toISOString();
  runOpts = { recheck: !!opts.recheck };
  store.load();
  const classes = opts.classes && opts.classes.length ? opts.classes : cfg.classifications;
  let sites = await loadWebsites(cfg.websitesFile, classes);
  if (opts.sitesAny && opts.sitesAny.length) {
    // Keep portals matching ANY of the substrings (24/7 keyword feeds: gem, cspgcl, …)
    sites = sites.filter((s) => {
      const hay = (s.name + " " + s.url).toLowerCase();
      return opts.sitesAny.some((q) => hay.includes(String(q).toLowerCase()));
    });
  } else if (opts.site) {
    sites = sites.filter((s) => (s.name + s.url).toLowerCase().includes(String(opts.site).toLowerCase()));
  }
  if (opts.urls && opts.urls.length) {
    // "Retry failed portals": search exactly these links (any classification)
    const all = await loadWebsites(cfg.websitesFile, []);
    sites = all.filter((s) => opts.urls.includes(s.url) || opts.urls.includes(s.originalUrl));
  }
  if (opts.limit) sites = sites.slice(0, Number(opts.limit));
  // GeM / CSPGCL first so keyword live feeds appear quickly.
  sites.sort((a, b) => Number(isGemSite(b) || isCspgclSite(b)) - Number(isGemSite(a) || isCspgclSite(a)));
  const onlyLiveApis = sites.length > 0 && sites.every((s) => isGemSite(s) || isCspgclSite(s));
  // A missing key must not cancel Run all websites. Each portal still matches keywords and amounts;
  // AI classification is used when the key works, and skipped when it does not.
  if (!cfg.openaiKey && !onlyLiveApis) {
    console.warn("[tendermatch] OPENAI_API_KEY is not set – matching by keyword and amount only.");
  }
  if (!sites.length) throw new Error("No websites to run. Check the website master file.");
  if (!(await networkCheck())) {
    console.warn("[tendermatch] Network check did not reach a test site; continuing so each website reports its own result.");
  }

  let keywords = (await loadKeywords(cfg.keywordsFile)).map((k) => ({ ...k, n: norm(k.keyword) }));
  if (opts.headings && opts.headings.length) keywords = keywords.filter((k) => opts.headings.includes(k.heading));
  if (opts.onlyCustom && opts.extraKeywords && opts.extraKeywords.length) keywords = []; // "Get data" from the portal: search only the typed keywords
  if (opts.extraKeywords && opts.extraKeywords.length)
    keywords.push(...opts.extraKeywords.map((kw) => ({ heading: "Custom Search", keyword: kw, minCrore: Number(opts.customMinCrore || 0), maxCrore: null, n: norm(kw) })));
  const headings = [...new Map(keywords.map((k) => [k.heading, { heading: k.heading, minCrore: k.minCrore, maxCrore: k.maxCrore ?? null }])).values()];
  emit({ type: "start", sites: sites.length, keywords: keywords.length, headings });

  const limit = pLimit(cfg.concurrency);
  const siteLog = [];
  const all = [];
  const active = new Set();
  let done = 0;
  await Promise.all(sites.map((s) => limit(async () => {
    active.add(s.name);
    emit({ type: "site-start", site: s.name, active: [...active] });
    const timeoutMs = (isGemSite(s) || isCspgclSite(s)) ? cfg.gemSiteTimeoutMs : cfg.siteTimeoutMs;
    let res;
    try {
      res = await withTimeout(processSite(s, keywords, headings), timeoutMs, s.name);
    } catch (e) {
      res = {
        log: {
          ...s,
          result: "Error",
          note: friendlyError(e.message),
          error: e.message,
          discovered: 0,
          matched: 0,
          rejected: 0,
        },
        tenders: [],
      };
    }
    res.log.siteKey = (s.originalUrl || s.url).toLowerCase(); // stable link back to the Excel row
    siteLog.push(res.log);
    all.push(...res.tenders);
    active.delete(s.name);
    done++;
    emit({ type: "site-done", done, total: sites.length, log: res.log, tenders: res.tenders, active: [...active] });
  })));

  const seen = new Set();
  const tenders = all.filter((t) => {
    const k = (t.reference_no || t.title).toLowerCase().replace(/\W+/g, "");
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).filter((t) => cfg.keepUnknownAmount || t.status !== "Amount not found")
    .filter((t) => inDateRange(t, opts))
    .filter((t) => {
      const isNew = store.addTender(t); // merge dates/amounts into already-saved tenders
      return isNew;
    });
  if (cfg.skipExpired) store.pruneTenders(isStale);
  store.save();

  await closeBrowser();
  const saved = store.allTenders();
  const file = await writeReport(cfg.outputDir, tenders, siteLog, saved);
  try {
    store.recordRun({ id: startedAt, trigger: opts.trigger, startedAt, finishedAt: new Date().toISOString(), siteLog, newTenders: tenders.length, file: require("path").basename(file) });
  } catch (e) { console.error("Could not save run log:", e.message); }
  emit({ type: "done", file, count: tenders.length });
  return { tenders, siteLog, file, saved };
}

module.exports = { runScrape, isStale, ruleCheck };

if (require.main === module) {
  runScrape({
    classes: arg("class") ? arg("class").split(",").map((s) => s.trim()) : null,
    site: arg("site"),
    limit: arg("limit"),
    recheck: args.includes("--recheck"),
    onProgress: (e) => {
      if (e.type === "start") console.log(`Portals: ${e.sites} | Keywords: ${e.keywords} | Headings: ${e.headings.map((h) => `${h.heading} >${h.minCrore}Cr`).join(", ")}`);
      if (e.type === "site-done") console.log(`[${e.done}/${e.total}] ${e.log.name} -> ${e.log.result}${e.tenders.length ? ` (${e.tenders.length})` : ""}${e.log.note ? " | " + e.log.note : ""}`);
    },
  }).then((r) => {
    const q = r.tenders.filter((t) => t.status === "Qualified").length;
    console.log(`\nDone. NEW tenders this search: ${r.tenders.length} | Saved in history: ${r.saved.length}`);
    console.log(`Relevant tenders: ${r.tenders.length} | Qualified (above amount): ${q}\nReport: ${r.file}`);
  }).catch((e) => { console.error("Fatal:", e.message); process.exit(1); });
}

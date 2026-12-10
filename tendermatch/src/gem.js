/**
 * GeM BidPlus public listing (bidplus.gem.gov.in).
 * Plain Node fetch is blocked by GeM bot protection (TSPD challenge page),
 * so we open BidPlus in Playwright (system Chrome) and call /all-bids-data in-page.
 */
const cfg = require("./config");
const { norm } = require("./extract");
const { newContext } = require("./browser");

const BASE = "https://bidplus.gem.gov.in";
const LIST_URL = `${BASE}/all-bids`;

function isGemSite(site) {
  const s = `${site.name || ""} ${site.url || ""}`.toLowerCase();
  return /\bgem\b/.test(s) || /gem\.gov\.in/.test(s) || /bidplus\.gem/.test(s);
}

function first(v) {
  if (Array.isArray(v)) return v[0];
  return v;
}

function formatDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const day = String(d.getUTCDate()).padStart(2, "0");
  const mon = String(d.getUTCMonth() + 1).padStart(2, "0");
  const yr = d.getUTCFullYear();
  const time = d.toLocaleTimeString("en-IN", { timeStyle: "short", hour12: true, timeZone: "UTC" });
  return `${day}-${mon}-${yr} ${time}`;
}

function docLink(doc) {
  const id = first(doc.b_id);
  const type = Number(first(doc.b_bid_type) || 1);
  let path = "showbidDocument";
  if (type === 5) path = "showdirectradocumentPdf";
  else if (type === 2) path = Number(first(doc.b_eval_type) || 0) > 0 ? "list-ra-schedules" : "showradocumentPdf";
  return `${BASE}/${path}/${id}`;
}

/** Strong domain signal so GeM full-text noise (stationery, IT, etc.) is dropped. */
const DOMAIN_RE =
  /\b(ash|coal|overburden|\bob\b|mining|miner|siding|tipper|wagon|chp|ahp|fly\s*ash|pond\s*ash|bottom\s*ash|slurry|dyke|excavation|crushing|transport|handling|loading|unloading|evacuation|stockyard|rake|mgr|mdo)\b/i;

function pickSearchTerms(keywords) {
  const maxKw = cfg.maxGemKeywords > 0 ? cfg.maxGemKeywords : Infinity;
  const invalidRe = /[~`!#$%\^*@+=[\]\\;{}|"<>?]/;
  const ranked = [...keywords].sort((a, b) => {
    const sa = String(a.keyword || "").trim();
    const sb = String(b.keyword || "").trim();
    const score = (s) => {
      const n = s.length;
      let sc = n >= 8 && n <= 45 ? 0 : n >= 5 && n < 8 ? 1 : 2;
      if (DOMAIN_RE.test(s)) sc -= 1;
      if (/\s/.test(s)) sc -= 1;
      return sc;
    };
    return score(sa) - score(sb) || sa.length - sb.length;
  });

  const out = [];
  const seen = new Set();
  for (const k of ranked) {
    const raw = String(k.keyword || "").trim();
    const kw = raw.replace(invalidRe, " ").replace(/\s+/g, " ").trim();
    if (kw.length < 4) continue;
    if (/^(o&m|om|ahp|chp|nit|bid|ra)$/i.test(kw)) continue;
    const key = kw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      keyword: kw,
      heading: k.heading,
      minCrore: k.minCrore,
      maxCrore: k.maxCrore ?? null,
      n: norm(kw),
    });
    if (out.length >= maxKw) break;
  }
  return out;
}

function docText(doc) {
  return [
    first(doc.bd_category_name),
    first(doc.b_category_name),
    first(doc.ba_official_details_deptName),
    first(doc.ba_official_details_minName),
  ]
    .filter(Boolean)
    .join(" ")
    // GeM truncates titles: "4,000 MT Dry Fly through BOXN wagon" means dry fly ash
    .replace(/\bdry\s+fly\b(?!\s*ash)/gi, "dry fly ash");
}

function bestKeywordHit(doc, allKeywords) {
  const text = docText(doc);
  if (!DOMAIN_RE.test(text)) return null;
  const n = norm(text);
  const hits = allKeywords
    .filter((k) => k.n && n.includes(k.n))
    .sort((a, b) => b.n.length - a.n.length);
  return hits[0] || null;
}

/** GeM titles often say "Ash Pond" / "Pond/Fly Ash" instead of the exact filter phrase. */
function termMatchesDoc(doc, term) {
  const text = docText(doc);
  if (!DOMAIN_RE.test(text) || !term) return false;
  const n = norm(text);
  if (term.n && n.includes(term.n)) return true;
  const words = String(term.keyword || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !/^(and|the|for|from|with|mode)$/.test(w));
  return words.length >= 2 && words.every((w) => n.includes(w));
}

function docToTender(doc, kwInfo, site) {
  const bidNo = first(doc.b_bid_number) || "";
  const title = first(doc.bd_category_name) || first(doc.b_category_name) || bidNo;
  const dept = first(doc.ba_official_details_deptName) || "";
  const ministry = first(doc.ba_official_details_minName) || "";
  const end = formatDate(first(doc.final_end_date_sort));
  const start = formatDate(first(doc.final_start_date_sort));
  const high = !!first(doc.is_high_value);
  const org = [ministry, dept].filter(Boolean).join(" — ") || site.name;
  const minCrore = Number(kwInfo.minCrore || 0);

  return {
    heading: kwInfo.heading,
    keyword: kwInfo.keyword,
    minCrore,
    maxCrore: kwInfo.maxCrore ?? null,
    title: String(title).slice(0, 400),
    reference_no: bidNo || null,
    organization: org,
    amountInr: null,
    amount_text: high ? "High value (GeM flag)" : null,
    emd_inr: null,
    closing_date: end || null,
    published_date: start || null,
    location: null,
    portal: site.name,
    classification: site.classification,
    link: docLink(doc),
    source: LIST_URL,
    reason: `Live GeM BidPlus match for filter keyword "${kwInfo.keyword}" (${kwInfo.heading}).`,
    tender_id: bidNo || null,
    portal_url: site.url,
    search_url: LIST_URL,
    amountCrore: null,
    status: "Amount not found",
    gemHighValue: high,
  };
}

function extractCsrf(html) {
  return (
    (html.match(/csrf_bd_gem_nk['"]?\s*[:=]\s*['"]([a-f0-9]+)['"]/i) || [])[1] ||
    (html.match(/csrf_bd_gem_nk=([a-f0-9]+)/i) || [])[1] ||
    null
  );
}

async function openGemBrowserSession() {
  const ctx = await newContext();
  const page = await ctx.newPage();
  await page.goto(LIST_URL, { waitUntil: "domcontentloaded", timeout: cfg.browserTimeoutMs || 45000 });
  // Do not wait for networkidle: GeM keeps sockets open, and that stall makes in-page fetch fail.
  await page.waitForFunction(() => /csrf_bd_gem_nk/.test(document.documentElement.innerHTML), {
    timeout: cfg.browserTimeoutMs || 45000,
  }).catch(() => {});

  let html = await page.content();
  let csrf = extractCsrf(html);
  if (!csrf) {
    await page.waitForTimeout(3000);
    html = await page.content();
    csrf = extractCsrf(html);
  }
  if (!csrf) {
    await ctx.close().catch(() => {});
    throw new Error("GeM CSRF token not found (bot challenge / page changed)");
  }
  return { ctx, page, csrf, uses: 0 };
}

async function refreshGemSession(session) {
  // GeM blocks in-page fetch after a few POSTs in the same browser context.
  // Reloading the same context stays blocked; a fresh context restores search.
  if (session.ctx) await session.ctx.close().catch(() => {});
  const next = await openGemBrowserSession();
  session.ctx = next.ctx;
  session.page = next.page;
  session.csrf = next.csrf;
  session.uses = 0;
}

async function fetchBidsPage(session, { keyword = "", page = 1 } = {}) {
  const payload = {
    page,
    param: { searchBid: keyword || "", searchType: "fullText" },
    filter: {
      bidStatusType: "ongoing_bids",
      byType: "all",
      highBidValue: "",
      byEndDate: { from: "", to: "" },
      sort: "Bid-Start-Date-Latest",
    },
  };

  const result = await Promise.race([
    session.page.evaluate(async ({ csrf, payload }) => {
    const body = new URLSearchParams({
      payload: JSON.stringify(payload),
      csrf_bd_gem_nk: csrf,
    });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    const r = await fetch("/all-bids-data", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: body.toString(),
      credentials: "include",
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    const text = await r.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      return { ok: false, error: "non-json", status: r.status, sample: text.slice(0, 120) };
    }
    return { ok: true, status: r.status, data };
    }, { csrf: session.csrf, payload }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("GeM fetch timeout")), 20000)),
  ]);

  if (!result || !result.ok) throw new Error(`GeM returned non-JSON (HTTP ${result && result.status})`);
  const data = result.data || {};
  if (data.code === 404 || /no data found/i.test(String(data.message || ""))) {
    return { numFound: 0, docs: [] };
  }
  if (data.code !== 200) throw new Error(data.message || `GeM API code ${data.code}`);
  const response = data.response?.response || {};
  return {
    numFound: response.numFound || 0,
    docs: response.docs || [],
  };
}

/**
 * Search BidPlus with the user's filter keywords and return live tenders (no AI gate).
 */
async function crawlGem(site, keywords, log) {
  let session;
  try {
    session = await openGemBrowserSession();
  } catch (e) {
    throw new Error(e.message || "GeM browser session failed");
  }

  try {
    const terms = pickSearchTerms(keywords);
    const allKw = keywords
      .map((k) => ({
        keyword: String(k.keyword || "").trim(),
        heading: k.heading,
        minCrore: k.minCrore,
        maxCrore: k.maxCrore ?? null,
        n: k.n || norm(k.keyword),
      }))
      .filter((k) => k.keyword.length >= 3);
    const maxPages = cfg.maxGemPagesPerKeyword > 0 ? cfg.maxGemPagesPerKeyword : Infinity;
    const maxBids = cfg.maxGemBids > 0 ? cfg.maxGemBids : Infinity;
    const perSession = Math.max(cfg.gemRequestsPerSession || 10, 1);
    const { ruleCheck } = require("./index");

    const tenders = [];
    const seenBids = new Set();
    const examined = new Set(); // every distinct bid GeM returned for our keywords
    let searched = 0;
    let totalHits = 0;
    let apiErrors = 0;
    let apiOk = 0;
    const failedPages = []; // "keyword p3" – never silently skipped
    const capped = [];

    /** One results page, with up to 2 retries on a fresh browser context. */
    async function getPage(keyword, pageNo) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          if (attempt > 0 || (session.uses || 0) >= perSession) await refreshGemSession(session);
          const r = await fetchBidsPage(session, { keyword, page: pageNo });
          session.uses = (session.uses || 0) + 1;
          return r;
        } catch (e) {
          if (attempt === 2) throw e;
          await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        }
      }
    }

    for (const term of terms) {
      if (tenders.length >= maxBids) break;
      searched++;
      let pages = 1; // known after page 1
      let fails = 0;
      for (let pageNo = 1; pageNo <= Math.min(pages, maxPages); pageNo++) {
        let result;
        try {
          result = await getPage(term.keyword, pageNo);
          fails = 0;
        } catch (e) {
          apiErrors++;
          failedPages.push(`${term.keyword} p${pageNo}`);
          if (++fails >= 3) break; // GeM down for this keyword – move on, but it is reported
          continue;
        }
        apiOk++;
        if (pageNo === 1) {
          totalHits += result.numFound || 0;
          pages = Math.ceil((result.numFound || 0) / Math.max(result.docs.length, 1)) || 1;
          if (pages > maxPages) capped.push(`${term.keyword} (${result.numFound})`);
        }
        if (!result.docs.length) break;
        for (const doc of result.docs) {
          const bid = first(doc.b_bid_number);
          if (bid) examined.add(bid);
          if (!bid || seenBids.has(bid)) continue;
          const hit = bestKeywordHit(doc, allKw) || (termMatchesDoc(doc, term) ? term : null);
          if (!hit) continue;
          const title = first(doc.bd_category_name) || first(doc.b_category_name) || "";
          if (ruleCheck(title) === "no") continue;
          seenBids.add(bid);
          tenders.push(docToTender(doc, hit, site));
          if (tenders.length >= maxBids) break;
        }
        if (tenders.length >= maxBids) break;
        await new Promise((r) => setTimeout(r, 120));
      }
    }

    if (!apiOk && apiErrors) throw new Error("GeM BidPlus search failed (browser fetch blocked)");

    log.status = 200;
    log.url = LIST_URL;
    log.blocks = tenders.length;
    log.hits = tenders.length;
    log.relevant = tenders.length;
    log.discovered = examined.size;
    log.matched = tenders.length;
    log.rejected = Math.max(0, examined.size - tenders.length);
    log.note += `GeM BidPlus live: ${searched} filter keywords, ~${totalHits} matches, ${tenders.length} ongoing bids. `;
    if (failedPages.length) log.note += `GeM pages FAILED after retries (${failedPages.length}): ${failedPages.slice(0, 15).join(", ")}${failedPages.length > 15 ? "…" : ""}. `;
    if (capped.length) log.note += `Page cap ${maxPages} reached for: ${capped.join(", ")} (raise MAX_GEM_PAGES_PER_KEYWORD). `;
    log.result = tenders.length ? "Tenders found" : "No keyword match";
    return { tenders, url: LIST_URL };
  } finally {
    if (session?.ctx) await session.ctx.close().catch(() => {});
  }
}

module.exports = { isGemSite, crawlGem, LIST_URL, openGemBrowserSession, refreshGemSession, fetchBidsPage, docText };

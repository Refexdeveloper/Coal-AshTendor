/**
 * Tender portal (Tenderkart / Tender247 style) – coal & ash only.
 *   - listTenders(): live + closed tenders with state, published/closing dates normalised for filtering
 *   - user actions per tender (save / reject / notes) in data/actions.json
 *   - daily automatic search schedule in data/schedule.json
 */
const fs = require("fs");
const path = require("path");
const store = require("./store");
const { amountStatus } = require("./criteria");
const { dataDir } = require("./paths");

const ACTIONS = () => path.join(dataDir(), "actions.json");
const SCHEDULE = () => path.join(dataDir(), "schedule.json");

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const writeJson = (f, v) => {
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f + ".tmp", JSON.stringify(v, null, 1));
    fs.renameSync(f + ".tmp", f);
  } catch (error) {
    console.error("[tendermatch] portal write failed:", f, error instanceof Error ? error.message : error);
  }
};

/* ---------------- dates ---------------- */
const MON = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
/** "14-Dec-2026 03:30 PM", "14/12/2026", "2026-12-14" -> "2026-12-14" (or null) */
function isoDay(s) {
  if (!s) return null;
  const str = String(s).trim();
  let y, mo, d, m;
  if ((m = str.match(/(\d{4})-(\d{2})-(\d{2})/))) [y, mo, d] = [+m[1], +m[2] - 1, +m[3]];
  else if ((m = str.match(/(\d{1,2})[-/ .]([a-z]{3})[a-z]*[-/ .,]+(\d{4})/i)) && MON[m[2].toLowerCase()] != null) [y, mo, d] = [+m[3], MON[m[2].toLowerCase()], +m[1]];
  else if ((m = str.match(/(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/))) [y, mo, d] = [+m[3], +m[2] - 1, +m[1]];
  else if ((m = str.match(/(\d{1,2})[-/ .]([a-z]{3})[a-z]*[-/ .,]+(\d{2})\b/i)) && MON[m[2].toLowerCase()] != null) [y, mo, d] = [2000 + +m[3], MON[m[2].toLowerCase()], +m[1]];
  else return null;
  if (mo < 0 || mo > 11 || d < 1 || d > 31) return null;
  return `${y}-${String(mo + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
const localDay = (date = new Date()) => {
  const d = new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/* ---------------- state detection ---------------- */
const STATES = ["Andhra Pradesh", "Arunachal Pradesh", "Assam", "Bihar", "Chhattisgarh", "Goa", "Gujarat", "Haryana", "Himachal Pradesh",
  "Jharkhand", "Karnataka", "Kerala", "Madhya Pradesh", "Maharashtra", "Manipur", "Meghalaya", "Mizoram", "Nagaland", "Odisha", "Punjab",
  "Rajasthan", "Sikkim", "Tamil Nadu", "Telangana", "Tripura", "Uttar Pradesh", "Uttarakhand", "West Bengal", "Delhi", "Jammu and Kashmir"];
// Organisation / plant / town hints -> state (coal & power sector)
const HINTS = [
  [/\bECL\b|eastern coalfields|asansol|durgapur|raniganj|wbpdcl|kolaghat|bakreswar|sagardighi|farakka|mejia|bandel|santaldih/i, "West Bengal"],
  [/\bBCCL\b|bharat coking|\bCCL\b|central coalfields|dhanbad|ranchi|bokaro|\bDVC\b|damodar valley|koderma|chandrapura|patratu|tenughat|\bJSMDC\b/i, "Jharkhand"],
  [/\bNCL\b|northern coalfields|singrauli|vindhyachal|\bMPPGCL\b|satpura|sarni|amarkantak|birsinghpur|khandwa|seoni/i, "Madhya Pradesh"],
  [/\bWCL\b|western coalfields|mahagenco|nagpur|chandrapur|koradi|khaparkheda|parli|nashik|bhusawal|paras\b|\bMSMC\b/i, "Maharashtra"],
  [/\bSECL\b|south eastern coalfields|bilaspur|korba|\bCSPGCL\b|raigarh|marwa|sipat|lara\b|chhattisgarh/i, "Chhattisgarh"],
  [/\bMCL\b|mahanadi coalfields|talcher|\bOPGC\b|ib valley|jharsuguda|angul|sambalpur|odisha/i, "Odisha"],
  [/\bNEC\b|north eastern coalfields|margherita|assam/i, "Assam"],
  [/\bSCCL\b|singareni|\bTSGENCO\b|kothagudem|ramagundam|bhadradri|telangana/i, "Telangana"],
  [/\bAPGENCO\b|\bAPMDC\b|vijayawada|krishnapatnam|rayalaseema|andhra/i, "Andhra Pradesh"],
  [/\bKPCL\b|karnataka power|raichur|bellary|ballari|yermarus|bial\b|bangalore|bengaluru/i, "Karnataka"],
  [/\bUPRVUNL\b|anpara|obra|harduaganj|parichha|panki|jawaharpur|uttar pradesh/i, "Uttar Pradesh"],
  [/\bGSECL\b|\bGMDC\b|ukai|wanakbori|gandhinagar|kutch|bhavnagar|\bBLTPS\b|gujarat/i, "Gujarat"],
  [/\bRVUNL\b|kota\b|suratgarh|chhabra|kalisindh|\bRSMM\b|rajasthan/i, "Rajasthan"],
  [/\bTANGEDCO\b|\bTNPGCL\b|\bNLC\b|neyveli|mettur|tuticorin|thoothukudi|ennore|north chennai|tamil nadu/i, "Tamil Nadu"],
  [/\bPSPCL\b|ropar|lehra mohabbat|bathinda|punjab/i, "Punjab"],
  [/\bHPGCL\b|panipat|yamunanagar|khedar|haryana/i, "Haryana"],
  [/\bBSPGCL\b|barauni|kanti|nabinagar|bihar/i, "Bihar"],
];
function detectState(t) {
  if (t.state) { const s = STATES.find((x) => x.toLowerCase() === String(t.state).toLowerCase().trim()); if (s) return s; }
  const txt = [t.location, t.organization, t.title, t.portal, t.reference_no].filter(Boolean).join(" | ");
  const direct = STATES.find((s) => new RegExp(`\\b${s}\\b`, "i").test(txt));
  if (direct) return direct;
  const h = HINTS.find(([re]) => re.test(txt));
  return h ? h[1] : null;
}

/* ---------------- user actions ---------------- */
let actions = null;
const loadActions = () => (actions = actions || readJson(ACTIONS(), {}));
function setAction(key, patch) {
  const a = loadActions();
  const cur = a[key] || {};
  const next = { ...cur, ...patch, updatedAt: new Date().toISOString() };
  if (patch.saved) next.rejected = false;
  if (patch.rejected) next.saved = false;
  a[key] = next;
  writeJson(ACTIONS(), a);
  return next;
}

/* ---------------- listing ---------------- */
function shape(t, live, crit = {}) {
  const { findAmountINR, findDates } = require("./extract");
  const a = loadActions()[t.key] || {};
  const dates = findDates(`${t.title || ""} ${t.reference_no || ""} ${t.closing_date || ""} ${t.published_date || ""}`);
  const closingRaw = t.closing_date || dates.closing_date;
  const publishedRaw = t.published_date || dates.published_date;
  const openingRaw = t.opening_date || dates.opening_date;
  const amountInr = t.amountInr ?? findAmountINR(`${t.title || ""} ${t.amount_text || ""}`);
  const amountCrore = t.amountCrore ?? (amountInr != null ? +(amountInr / 1e7).toFixed(2) : null);
  // Amount range from the CURRENT criteria Excel (by heading), so a new upload re-checks saved tenders
  const c = crit[t.heading] || { minCrore: Number(t.minCrore || 0), maxCrore: t.maxCrore ?? null };
  const minCrore = Number(c.minCrore || 0);
  const maxCrore = c.maxCrore ?? null;
  const status = amountStatus(amountCrore, minCrore, maxCrore);
  const closing = isoDay(closingRaw);
  return {
    key: t.key,
    title: t.title,
    organization: String(t.organization || t.portal || "").replace(/\s*—\s*(NA|N\/A|-)?\s*$/i, "").replace(/^(NA|N\/A)\s*—\s*/i, "") || t.portal,
    portal: t.portal,
    classification: t.classification,
    category: t.heading,
    keyword: t.keyword,
    state: detectState(t),
    location: t.location || null,
    reference_no: t.reference_no || null,
    tender_id: t.tender_id || null,
    amountInr: amountInr ?? null,
    amountCrore: amountCrore ?? null,
    amount_text: t.amount_text || null,
    emd_inr: t.emd_inr ?? null,
    minCrore,
    maxCrore,
    status,
    closing_date: closingRaw || null,
    closingDay: closing,
    published_date: publishedRaw || null,
    opening_date: openingRaw || null,
    // Published day: from the notice itself, else the day we first found it
    publishedDay: isoDay(publishedRaw) || localDay(t.firstSeen),
    firstSeen: t.firstSeen,
    link: t.link || t.source,
    search_url: t.search_url || null,
    source: t.source,
    portal_url: t.portal_url || null,
    reason: t.reason,
    relevance: t.relevance ?? null,
    live: live && !(closing && closing < localDay()),
    saved: !!a.saved,
    rejected: !!a.rejected,
    note: a.note || "",
  };
}
function listTenders(keywords) {
  const { ruleCheck } = require("./index"); // fixed NO-rules (cement, spares, roads…) – hides off-topic items
  const { cspgclTenderAllowed } = require("./cspgcl");
  const s = store.load();
  const { norm } = require("./extract");
  // Tenders fetched with the portal's own "Get data" keywords are checked against that keyword too
  const kwsFor = (t) => (t.heading === "Custom Search" && t.keyword
    ? [...keywords, { heading: t.heading, keyword: t.keyword, minCrore: Number(t.minCrore || 0), n: norm(t.keyword) }]
    : keywords);
  const ok = (t) => ruleCheck(t.title) !== "no" && cspgclTenderAllowed(t, kwsFor(t));
  const crit = {};
  for (const k of keywords) if (!crit[k.heading]) crit[k.heading] = { minCrore: k.minCrore, maxCrore: k.maxCrore ?? null };
  const live = Object.values(s.tenders || {}).filter(ok).map((t) => shape(t, true, crit));
  const closed = Object.values(s.expired || {}).filter(ok).map((t) => shape(t, false, crit));
  return [...live, ...closed];
}

/* ---------------- daily + all-websites hourly + keyword refresh (office hours only) ---------------- */
function parseHm(value, fallback) {
  const [hh, mm] = String(value || fallback).split(":").map(Number);
  return (Number.isFinite(hh) ? hh : 0) * 60 + (Number.isFinite(mm) ? mm : 0);
}
/** True when local clock is inside office hours (and on an allowed weekday). */
function inOfficeHours(now = new Date(), hours = {}) {
  const start = parseHm(hours.start, "08:00");
  const end = parseHm(hours.end, "19:00");
  const days = Array.isArray(hours.days) && hours.days.length ? hours.days : [1, 2, 3, 4, 5, 6];
  if (!days.includes(now.getDay())) return false;
  if (end <= start) return false; // misconfigured window → never auto-run
  const mins = now.getHours() * 60 + now.getMinutes();
  return mins >= start && mins < end;
}
/** Next local Date that falls inside office hours, at/after `from`. */
function nextOfficeSlot(from, hours = {}) {
  const start = parseHm(hours.start, "08:00");
  const end = parseHm(hours.end, "19:00");
  const days = Array.isArray(hours.days) && hours.days.length ? hours.days : [1, 2, 3, 4, 5, 6];
  const base = new Date(from);
  for (let day = 0; day < 14; day++) {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + day, 0, 0, 0, 0);
    if (!days.includes(d.getDay())) continue;
    const open = new Date(d);
    open.setHours(Math.floor(start / 60), start % 60, 0, 0);
    const close = new Date(d);
    close.setHours(Math.floor(end / 60), end % 60, 0, 0);
    if (from < open) return open;
    if (from < close) return new Date(from);
  }
  return new Date(from);
}

function scheduleInfo(cfgTime, refreshEveryHours = 0, allWebsitesEveryHours = 0, officeHours = {}) {
  const s = readJson(SCHEDULE(), {});
  const [hh, mm] = String(cfgTime || "07:00").split(":").map(Number);
  const nextDaily = new Date();
  nextDaily.setHours(hh || 0, mm || 0, 0, 0);
  if (s.lastRunDay === localDay() || nextDaily < new Date()) nextDaily.setDate(nextDaily.getDate() + 1);
  let nextRefresh = null;
  if (refreshEveryHours > 0) {
    const last = s.lastRefreshAt ? new Date(s.lastRefreshAt).getTime() : 0;
    nextRefresh = nextOfficeSlot(new Date((last || Date.now()) + refreshEveryHours * 3600 * 1000), officeHours).toISOString();
  }
  let nextAllWebsites = null;
  if (allWebsitesEveryHours > 0) {
    const last = s.lastAllWebsitesAt ? new Date(s.lastAllWebsitesAt).getTime() : 0;
    nextAllWebsites = nextOfficeSlot(new Date((last || Date.now()) + allWebsitesEveryHours * 3600 * 1000), officeHours).toISOString();
  }
  return {
    time: cfgTime,
    refreshEveryHours: refreshEveryHours || 0,
    allWebsitesEveryHours: allWebsitesEveryHours || 0,
    officeHoursStart: officeHours.start || "08:00",
    officeHoursEnd: officeHours.end || "19:00",
    officeDays: officeHours.days || [1, 2, 3, 4, 5, 6],
    lastRun: s.lastRun || null,
    lastRunDay: s.lastRunDay || null,
    lastResult: s.lastResult || null,
    lastRefreshAt: s.lastRefreshAt || null,
    lastRefreshResult: s.lastRefreshResult || null,
    lastAllWebsitesAt: s.lastAllWebsitesAt || null,
    lastAllWebsitesResult: s.lastAllWebsitesResult || null,
    next: nextDaily.toISOString(),
    nextRefresh,
    nextAllWebsites,
  };
}
function markRun(result) {
  const s = readJson(SCHEDULE(), {});
  writeJson(SCHEDULE(), { ...s, lastRun: new Date().toISOString(), lastRunDay: localDay(), lastResult: result });
}
function markRefresh(result) {
  const s = readJson(SCHEDULE(), {});
  writeJson(SCHEDULE(), { ...s, lastRefreshAt: new Date().toISOString(), lastRefreshResult: result });
}
function markAllWebsites(result) {
  const s = readJson(SCHEDULE(), {});
  writeJson(SCHEDULE(), { ...s, lastAllWebsitesAt: new Date().toISOString(), lastAllWebsitesResult: result });
}
/** Every minute: if today's run time has passed and today has not run yet -> start (also catches up after the Mac was off). */
function startDailyScheduler(cfgTime, start) {
  const tick = () => {
    const s = readJson(SCHEDULE(), {});
    if (s.lastRunDay === localDay()) return;
    const [hh, mm] = String(cfgTime).split(":").map(Number);
    const now = new Date();
    if (now.getHours() * 60 + now.getMinutes() < (hh || 0) * 60 + (mm || 0)) return;
    if (start()) markRun({ status: "started", at: now.toISOString() });
  };
  setTimeout(tick, 15000);
  return setInterval(tick, 60000);
}
/**
 * Full all-websites scrape every `everyHours` hours, only during office hours.
 */
function startAllWebsitesScheduler(everyHours, start, officeHours = {}) {
  const hours = Number(everyHours) || 0;
  if (hours <= 0) return null;
  const ms = hours * 3600 * 1000;
  const tick = () => {
    if (!inOfficeHours(new Date(), officeHours)) return;
    const s = readJson(SCHEDULE(), {});
    const last = s.lastAllWebsitesAt ? new Date(s.lastAllWebsitesAt).getTime() : 0;
    if (last && Date.now() - last < ms - 30000) return;
    if (start()) markAllWebsites({ status: "started", at: new Date().toISOString() });
  };
  // First full scrape ~5 minutes after boot (avoid colliding with UI / keyword refresh)
  setTimeout(tick, 5 * 60 * 1000);
  return setInterval(tick, 60000);
}
/**
 * Keyword-match refresh every `everyHours` hours, only during office hours (GeM / CSPGCL).
 */
function startKeywordRefreshScheduler(everyHours, start, officeHours = {}) {
  const hours = Number(everyHours) || 0;
  if (hours <= 0) return null;
  const ms = hours * 3600 * 1000;
  const tick = () => {
    if (!inOfficeHours(new Date(), officeHours)) return;
    const s = readJson(SCHEDULE(), {});
    const last = s.lastRefreshAt ? new Date(s.lastRefreshAt).getTime() : 0;
    if (last && Date.now() - last < ms - 30000) return;
    if (start()) markRefresh({ status: "started", at: new Date().toISOString() });
  };
  // First keyword refresh ~2 minutes after boot (don't collide with UI load)
  setTimeout(tick, 120000);
  return setInterval(tick, 60000);
}

module.exports = {
  listTenders, setAction, scheduleInfo, markRun, markRefresh, markAllWebsites,
  startDailyScheduler, startAllWebsitesScheduler, startKeywordRefreshScheduler,
  inOfficeHours, detectState, isoDay, localDay, STATES,
};

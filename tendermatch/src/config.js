const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const paths = require("./paths");
paths.prepare();

const root = paths.writableRoot();
const num = (v, d) => (v === undefined || v === "" ? d : Number(v));
const bool = (v, d) => (v === undefined || v === "" ? d : /^(1|true|yes)$/i.test(v));

module.exports = {
  root,
  websitesFile: process.env.WEBSITES_FILE || path.join(paths.inputDir(), "websites.xlsx"),
  keywordsFile: process.env.KEYWORDS_FILE || path.join(paths.inputDir(), "keywords.xlsx"),
  outputDir: process.env.TENDERMATCH_OUTPUT_DIR || paths.outputDir(),

  // Read at use-time so Coal & Ash can set OPENAI_API_KEY before the first scrape.
  get openaiKey() {
    return process.env.OPENAI_API_KEY || "";
  },
  model: process.env.OPENAI_MODEL || "gpt-4o-mini",

  // Government portals first. Add "Private" here (or via --class) to include private companies.
  classifications: (process.env.CLASSIFICATIONS || "Central Government,Central PSU,State Government")
    .split(",").map((s) => s.trim()).filter(Boolean),

  concurrency: num(process.env.CONCURRENCY, 4),
  timeoutMs: num(process.env.FETCH_TIMEOUT_MS, 30000),
  // Hard cap so one slow NIC / GeM portal cannot leave the run stuck on "150 of 151".
  siteTimeoutMs: num(process.env.SITE_TIMEOUT_MS, 180000), // 3 min normal portals
  gemSiteTimeoutMs: num(process.env.GEM_SITE_TIMEOUT_MS, 480000), // 8 min GeM / CSPGCL
  maxDetailPerSite: num(process.env.MAX_DETAIL_PER_SITE, 15),
  // Title lists that only link a PDF (MAHAGENCO and similar). Amount and date are inside the file.
  maxPdfPerSite: num(process.env.MAX_PDF_PER_SITE, 40),
  maxCandidatesPerSite: num(process.env.MAX_CANDIDATES_PER_SITE, 120),
  maxNicOrgs: num(process.env.MAX_NIC_ORGS, 60),
  followDetails: bool(process.env.FOLLOW_DETAILS, true),
  // GeM BidPlus (bidplus.gem.gov.in) — homepage gem.gov.in has no bid list.
  // Domain-ranked keywords first; caps keep GeM from running for hours on a full keyword sheet.
  maxGemKeywords: num(process.env.MAX_GEM_KEYWORDS, 50),
  maxGemPagesPerKeyword: num(process.env.MAX_GEM_PAGES_PER_KEYWORD, 25), // 10 bids/page
  maxGemBids: num(process.env.MAX_GEM_BIDS, 0),
  gemRequestsPerSession: num(process.env.GEM_REQUESTS_PER_SESSION, 10), // fresh browser context after N searches
  // Headless browser (Playwright) for portals that need JavaScript: auto = only when plain fetch gets too little
  useBrowser: (process.env.USE_BROWSER || "auto").toLowerCase(), // auto | always | never
  maxTenderSubpages: num(process.env.MAX_TENDER_SUBPAGES, 3),
  browserMinBlocks: num(process.env.BROWSER_MIN_BLOCKS, 25),
  browserTimeoutMs: num(process.env.BROWSER_TIMEOUT_MS, 45000),
  // Many Indian govt portals have broken TLS certificate chains.
  allowInsecureTls: bool(process.env.ALLOW_INSECURE_TLS, true),
  // AI relevance score (0-100) needed to keep a tender – higher = fewer false items
  minRelevance: num(process.env.MIN_RELEVANCE, 80),
  // Drop tenders whose closing date has already passed
  skipExpired: bool(process.env.SKIP_EXPIRED, true),
  // Keep tenders whose amount could not be found (marked "Amount not found").
  keepUnknownAmount: bool(process.env.KEEP_UNKNOWN_AMOUNT, true),
  // Daily automatic coal & ash search while `npm start` is running. "HH:MM" (24h, local time) or "off".
  dailyRunAt: process.env.DAILY_RUN_AT || "07:00",
  dailyClasses: (process.env.DAILY_CLASSES || "Central Government,Central PSU,State Government,Private")
    .split(",").map((s) => s.trim()).filter(Boolean),
  // Full all-websites scrape on a timer (hours). Default 1 = every hour. 0 = off.
  allWebsitesEveryHours: num(process.env.ALL_WEBSITES_EVERY_HOURS, 1),
  // Auto scrapes (all-websites + keyword refresh) only in this local-time window. Night = no run.
  officeHoursStart: process.env.OFFICE_HOURS_START || "08:00",
  officeHoursEnd: process.env.OFFICE_HOURS_END || "19:00",
  // Weekdays allowed (0=Sun … 6=Sat). Default Mon–Sat.
  officeDays: (process.env.OFFICE_DAYS || "1,2,3,4,5,6")
    .split(",").map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n >= 0 && n <= 6),
  // Keyword-match refresh while the website is running (hours between runs). 0 = off (daily only).
  refreshEveryHours: num(process.env.REFRESH_EVERY_HOURS, 6),
  // Fast keyword feeds (matched to keywords.xlsx) — GeM BidPlus + CSPGCL API.
  keywordSites: (process.env.KEYWORD_SITES || "gem,cspgcl,cspc")
    .split(",").map((s) => s.trim()).filter(Boolean),
};

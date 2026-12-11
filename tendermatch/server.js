const express = require("express");
const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });
const cfg = require("./src/config");
const { runScrape } = require("./src/index");
const { loadWebsites, loadKeywords, validateInputs } = require("./src/loadInputs");
const ExcelJS = require("exceljs");
const { rangeLabel } = require("./src/criteria");
const store = require("./src/store");
const portal = require("./src/portal");
const { isStale } = require("./src/index");
if (cfg.skipExpired && store.pruneTenders(isStale)) store.save(); // hide old tenders from history on startup

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const PORT = Number(process.env.PORT || 7000);

// ---- one scrape job at a time; progress streamed to browsers via Server-Sent Events ----
let job = null; // { running, events: [], tenders: [], siteLog: [], file, startedAt, error }
const clients = new Set();

function broadcast(evt) {
  if (job) job.events.push(evt);
  const line = `data: ${JSON.stringify(evt)}\n\n`;
  for (const res of clients) res.write(line);
}

function latestSavedResult() {
  if (!fs.existsSync(cfg.outputDir)) return null;
  const files = fs.readdirSync(cfg.outputDir).filter((f) => /^tenders_.*\.json$/.test(f)).sort();
  if (!files.length) return null;
  const f = files[files.length - 1];
  const data = JSON.parse(fs.readFileSync(path.join(cfg.outputDir, f), "utf8"));
  return { ...data, file: f.replace(/\.json$/, ".xlsx") };
}

app.get("/api/options", async (req, res) => {
  try {
    const all = await loadWebsites(cfg.websitesFile, []);
    const classes = {};
    all.forEach((s) => (classes[s.classification] = (classes[s.classification] || 0) + 1));
    const kws = await loadKeywords(cfg.keywordsFile);
    const headings = [...new Map(kws.map((k) => [k.heading, { heading: k.heading, minCrore: k.minCrore, count: 0 }])).values()];
    kws.forEach((k) => headings.find((h) => h.heading === k.heading).count++);
    headings.forEach((h) => (h.keywords = kws.filter((k) => k.heading === h.heading).map((k) => k.keyword)));
    res.json({ classes, defaultClasses: cfg.classifications, headings, sites: all.map((s) => ({ name: s.name, classification: s.classification, url: s.url, originalUrl: s.originalUrl })) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/** Start a search job. Returns false if one is already running. trigger: "manual" | "daily" | "all-websites" | "keyword24x7" */
function startJob(opts, trigger = "manual") {
  if (job && job.running) return false;
  job = { running: true, trigger, events: [], tenders: [], siteLog: [], startedAt: Date.now() };
  broadcast({ type: "job-start", trigger });
  runScrape({
    ...opts,
    trigger,
    onProgress: (e) => {
      if (e.type === "site-done") { job.tenders.push(...e.tenders); job.siteLog.push(e.log); }
      broadcast(e);
    },
  })
    .then((r) => {
      job.running = false; job.tenders = r.tenders; job.file = path.basename(r.file);
      const failed = r.siteLog.filter((l) => /fail|error/i.test(l.result || "")).length;
      const keyError = r.siteLog.some((l) => /401|api key/i.test(`${l.error || ""} ${l.note || ""}`));
      const summary = { status: "done", newTenders: r.tenders.length, portals: r.siteLog.length, failed, keyError, file: job.file, trigger };
      if (trigger === "daily") portal.markRun(summary);
      if (trigger === "all-websites") portal.markAllWebsites(summary);
      if (trigger === "keyword24x7") portal.markRefresh(summary);
      broadcast({ type: "finished", trigger, file: job.file, tenders: r.tenders, siteLog: r.siteLog, saved: r.saved });
    })
    .catch((e) => {
      job.running = false; job.error = e.message;
      if (trigger === "daily") portal.markRun({ status: "failed", error: e.message });
      if (trigger === "all-websites") portal.markAllWebsites({ status: "failed", error: e.message });
      if (trigger === "keyword24x7") portal.markRefresh({ status: "failed", error: e.message });
      broadcast({ type: "error", message: e.message });
    });
  return true;
}

/** Full daily coal & ash search: every heading, every portal class in DAILY_CLASSES */
const dailyOpts = () => ({ classes: cfg.dailyClasses, headings: null });
/** 24/7 keyword refresh: live keyword feeds (GeM + CSPGCL) matched to keywords.xlsx — no OpenAI required */
const keyword24x7Opts = () => ({
  classes: cfg.dailyClasses,
  headings: null,
  sitesAny: cfg.keywordSites && cfg.keywordSites.length ? cfg.keywordSites : ["gem", "cspgcl", "cspc"],
});

app.post("/api/scrape", (req, res) => {
  const { classes, headings, site, limit, extraKeywords, customMinCrore, recheck, urls, publishedFrom, publishedTo, closingFrom, closingTo } = req.body || {};
  if (!startJob({ classes, headings, site, limit, extraKeywords, customMinCrore, recheck, urls, publishedFrom, publishedTo, closingFrom, closingTo })) return res.status(409).json({ error: "A search is already running" });
  res.json({ ok: true });
});

/** Portal "Get data": search portals now for the user's own keywords + minimum amount. scope: "fast" (GeM + CSPGCL) | "all" */
app.post("/api/get-data", (req, res) => {
  const b = req.body || {};
  const keywords = [...new Set((Array.isArray(b.keywords) ? b.keywords : []).map((k) => String(k).trim()).filter((k) => k.length >= 3))].slice(0, 25);
  if (!keywords.length) return res.status(400).json({ error: "Add at least one keyword (3+ letters)" });
  const minCrore = Number(b.minCrore) > 0 ? Number(b.minCrore) : 0;
  const opts = { classes: cfg.dailyClasses, headings: null, extraKeywords: keywords, customMinCrore: minCrore, onlyCustom: true };
  if (b.scope !== "all") opts.sitesAny = cfg.keywordSites && cfg.keywordSites.length ? cfg.keywordSites : ["gem", "cspgcl", "cspc"];
  if (!startJob(opts, "custom")) return res.status(409).json({ error: "A search is already running – wait for it to finish" });
  res.json({ ok: true, keywords, minCrore, scope: b.scope === "all" ? "all" : "fast" });
});

/* ---------- Tender portal (coal & ash) ---------- */
let keywordCache = null;
async function keywordsForFilter() {
  if (keywordCache) return keywordCache;
  const kws = await loadKeywords(cfg.keywordsFile);
  keywordCache = kws.map((k) => ({ ...k, n: require("./src/extract").norm(k.keyword) }));
  return keywordCache;
}

app.get("/api/tenders", async (req, res) => {
  try {
    res.json({
      tenders: portal.listTenders(await keywordsForFilter()),
      schedule: portal.scheduleInfo(cfg.dailyRunAt, cfg.refreshEveryHours, cfg.allWebsitesEveryHours, officeHours()),
      keywordSites: cfg.keywordSites,
      running: !!(job && job.running),
      trigger: job && job.running ? job.trigger : null,
      progress: job && job.running ? job.events.filter((e) => e.type === "site-done").length : 0,
      total: job && job.running ? (job.events.find((e) => e.type === "start") || {}).sites || 0 : 0,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.post("/api/tenders/action", (req, res) => {
  const { key, saved, rejected, note } = req.body || {};
  if (!key) return res.status(400).json({ error: "key required" });
  const patch = {};
  if (saved !== undefined) patch.saved = !!saved;
  if (rejected !== undefined) patch.rejected = !!rejected;
  if (note !== undefined) patch.note = String(note).slice(0, 4000);
  res.json(portal.setAction(key, patch));
});
app.post("/api/update-now", (req, res) => {
  if (!startJob(dailyOpts(), "daily")) return res.status(409).json({ error: "A search is already running" });
  res.json({ ok: true });
});
/** Manual 24/7 keyword feed refresh (GeM + CSPGCL matched to your keywords.xlsx). */
app.post("/api/keyword-refresh", (req, res) => {
  if (!startJob(keyword24x7Opts(), "keyword24x7")) return res.status(409).json({ error: "A search is already running" });
  res.json({ ok: true, sites: cfg.keywordSites });
});

app.get("/api/events", (req, res) => {
  res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  res.flushHeaders();
  clients.add(res);
  if (job && job.running) res.write(`data: ${JSON.stringify({ type: "replay", events: job.events })}\n\n`);
  const ping = setInterval(() => res.write(": ping\n\n"), 20000);
  req.on("close", () => { clearInterval(ping); clients.delete(res); });
});

app.get("/api/results", (req, res) => {
  const saved = store.allTenders();
  if (job && job.running) return res.json({ running: true, tenders: job.tenders, siteLog: job.siteLog, saved });
  if (job && job.file) return res.json({ running: false, tenders: job.tenders, siteLog: job.siteLog, file: job.file, saved });
  const last = latestSavedResult();
  res.json({ running: false, tenders: [], siteLog: (last && last.siteLog) || [], file: last && last.file, saved });
});

app.get("/download/:file", (req, res) => {
  const f = path.basename(req.params.file);
  const p = path.join(cfg.outputDir, f);
  if (!/^tenders_.*\.xlsx$/.test(f) || !fs.existsSync(p)) return res.status(404).send("Not found");
  res.download(p);
});

/* ================= Excel upload → validate → run all → dashboard → export ================= */

/** Fill site status + run history from older output/*.json logs once (before this feature existed). */
function backfillScrapeLogs() {
  const marker = path.join(cfg.root, "data", ".logs-backfilled");
  if (fs.existsSync(marker) || !fs.existsSync(cfg.outputDir)) return;
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, new Date().toISOString());
  const files = fs.readdirSync(cfg.outputDir).filter((f) => /^tenders_.*\.json$/.test(f)).sort();
  const known = new Set(store.runHistory().map((r) => r.file));
  for (const f of files) {
    if (known.has(f.replace(/\.json$/, ".xlsx"))) continue; // already in run history
    try {
      const data = JSON.parse(fs.readFileSync(path.join(cfg.outputDir, f), "utf8"));
      const m = f.match(/tenders_(\d{4}-\d{2}-\d{2})-(\d{2})-(\d{2})(?:-(\d{2}))?/);
      const at = m ? new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4] || "00"}Z`).toISOString() : new Date(fs.statSync(path.join(cfg.outputDir, f)).mtime).toISOString();
      // Older logs only counted NEW tenders, so matched/rejected are unknown for them (shown as "—", never guessed)
      const siteLog = (data.siteLog || []).map((l) => ({
        ...l,
        discovered: l.discovered ?? l.hits ?? 0,
        matched: l.matched ?? null,
        rejected: l.rejected ?? null,
      }));
      if (siteLog.length) store.recordRun({ id: at, trigger: "earlier run", startedAt: at, finishedAt: at, siteLog, newTenders: (data.tenders || []).length, file: f.replace(/\.json$/, ".xlsx") });
    } catch { /* skip unreadable log */ }
  }
}
backfillScrapeLogs();

let validationCache = null; // { key: mtimes, report }
async function currentValidation() {
  const key = [cfg.websitesFile, cfg.keywordsFile].map((f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : 0)).join("|");
  if (validationCache && validationCache.key === key) return validationCache.report;
  const report = await validateInputs(cfg.websitesFile, cfg.keywordsFile);
  validationCache = { key, report };
  return report;
}

app.get("/api/inputs/validate", async (req, res) => {
  try { res.json(await currentValidation()); } catch (e) { res.status(500).json({ error: e.message }); }
});

/** Upload one Excel file: body = raw .xlsx bytes, ?kind=websites|keywords&name=<original file name> */
app.post("/api/inputs/upload", express.raw({ type: () => true, limit: "25mb" }), async (req, res) => {
  const kind = req.query.kind;
  if (!["websites", "keywords"].includes(kind)) return res.status(400).json({ error: "kind must be websites or keywords" });
  const buf = req.body;
  if (!buf || !buf.length) return res.status(400).json({ error: "Empty file" });
  if (buf.slice(0, 2).toString() !== "PK") return res.status(400).json({ error: "Not an .xlsx file (Excel 2007+ format required)" });
  const tmpDir = path.join(cfg.root, "data", "uploads");
  fs.mkdirSync(tmpDir, { recursive: true });
  const tmp = path.join(tmpDir, `${kind}-${Date.now()}.xlsx`);
  fs.writeFileSync(tmp, buf);
  try {
    const target = kind === "websites" ? cfg.websitesFile : cfg.keywordsFile;
    const rep = kind === "websites" ? await validateInputs(tmp, cfg.keywordsFile) : await validateInputs(cfg.websitesFile, tmp);
    const part = rep[kind];
    part.file = String(req.query.name || path.basename(target)).slice(0, 200);
    if (part.errors.length) { fs.unlinkSync(tmp); return res.status(422).json({ ok: false, kind, report: part }); }
    if (job && job.running) { fs.unlinkSync(tmp); return res.status(409).json({ error: "A search is running – upload again when it finishes" }); }
    if (fs.existsSync(target)) {
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      fs.copyFileSync(target, target.replace(/\.xlsx$/i, `.backup-${stamp}.xlsx`));
    }
    fs.renameSync(tmp, target);
    keywordCache = null;
    validationCache = null;
    res.json({ ok: true, kind, report: part });
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    res.status(500).json({ error: e.message });
  }
});

/** Process EVERY website in the master Excel (all classifications). */
app.post("/api/run-all", async (req, res) => {
  try {
    const v = await currentValidation();
    if (!v.ok) return res.status(422).json({ error: "Fix the Excel input errors first", report: v });
    const classes = Object.keys(v.websites.byClassification || {}).filter((c) => c !== "(none)");
    if (!startJob({ classes, headings: null, recheck: !!(req.body && req.body.recheck) }, "all-websites")) return res.status(409).json({ error: "A search is already running" });
    res.json({ ok: true, classes });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/dashboard", async (req, res) => {
  try {
    const kws = await keywordsForFilter();
    const sites = await loadWebsites(cfg.websitesFile, []);
    const st = store.siteStatus();
    const websites = sites.map((s) => {
      const x = st[(s.originalUrl || s.url).toLowerCase()] || st[s.url.toLowerCase()] || null;
      return {
        name: s.name, url: s.url, classification: s.classification,
        status: !x ? "Not processed yet" : x.failed ? "Failed" : x.result || "Processed",
        failed: !!(x && x.failed), processed: !!x,
        discovered: x ? x.discovered : null, matched: x ? x.matched : null, rejected: x ? x.rejected : null,
        note: x ? x.note : "", error: x ? x.error : null, checkedAt: x ? x.checkedAt : null,
      };
    });
    const headings = [...new Map(kws.map((k) => [k.heading, { heading: k.heading, minCrore: k.minCrore, maxCrore: k.maxCrore ?? null, range: rangeLabel(k.minCrore, k.maxCrore), keywords: 0 }])).values()];
    kws.forEach((k) => headings.find((h) => h.heading === k.heading).keywords++);
    res.json({
      validation: await currentValidation(),
      websites,
      runs: store.runHistory().slice(0, 20),
      headings,
      tenders: portal.listTenders(kws),
      keepUnknownAmount: cfg.keepUnknownAmount,
      schedule: portal.scheduleInfo(cfg.dailyRunAt, cfg.refreshEveryHours, cfg.allWebsitesEveryHours, officeHours()),
      running: !!(job && job.running),
      trigger: job && job.running ? job.trigger : (job && job.trigger) || null,
      progress: job && job.running ? job.events.filter((e) => e.type === "site-done").length : 0,
      total: job && job.running ? (job.events.find((e) => e.type === "start") || {}).sites || 0 : 0,
      runError: job && !job.running && job.error ? job.error : "",
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/** Export the tenders the user sees (keys from the dashboard filters) to Excel. */
app.post("/api/export", async (req, res) => {
  try {
    const keys = new Set(Array.isArray(req.body && req.body.keys) ? req.body.keys : []);
    const list = portal.listTenders(await keywordsForFilter()).filter((t) => keys.has(t.key));
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Matching Tenders", { views: [{ state: "frozen", ySplit: 1 }] });
    ws.columns = [
      { header: "Tender Title", key: "title", width: 70 },
      { header: "Tender ID / Ref No", key: "ref", width: 30 },
      { header: "Organization", key: "organization", width: 34 },
      { header: "Heading", key: "category", width: 24 },
      { header: "Matched Keyword", key: "keyword", width: 30 },
      { header: "Tender Amount (₹)", key: "amountInr", width: 18, style: { numFmt: "#,##0" } },
      { header: "Amount (Cr)", key: "amountCrore", width: 12, style: { numFmt: "0.00" } },
      { header: "Amount Criteria", key: "range", width: 16 },
      { header: "Amount Check", key: "status", width: 18 },
      { header: "EMD (₹)", key: "emd_inr", width: 14, style: { numFmt: "#,##0" } },
      { header: "Published", key: "published_date", width: 20 },
      { header: "Closing Date", key: "closing_date", width: 22 },
      { header: "State", key: "state", width: 16 },
      { header: "Source Website", key: "portal", width: 30 },
      { header: "Direct Tender Link", key: "link", width: 60 },
      { header: "Source Page", key: "source", width: 60 },
      { header: "First Found", key: "firstSeen", width: 22 },
    ];
    const label = { Qualified: "In range", "Amount not found": "Amount not published", "Below threshold": "Below minimum", "Above range": "Above maximum" };
    for (const t of list) {
      const r = ws.addRow({ ...t, ref: t.tender_id || t.reference_no || "", range: rangeLabel(t.minCrore, t.maxCrore), status: label[t.status] || t.status });
      if (t.link) r.getCell("link").value = { text: t.link, hyperlink: t.link };
      if (t.source) r.getCell("source").value = { text: t.source, hyperlink: t.source };
    }
    ws.getRow(1).font = { bold: true };
    ws.autoFilter = { from: "A1", to: { row: 1, column: ws.columns.length } };
    const stamp = new Date().toISOString().slice(0, 10);
    res.set({ "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Content-Disposition": `attachment; filename="matching-tenders_${stamp}.xlsx"` });
    res.send(Buffer.from(await wb.xlsx.writeBuffer()));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

function officeHours() {
  return { start: cfg.officeHoursStart, end: cfg.officeHoursEnd, days: cfg.officeDays };
}

function startSchedulers() {
  const hours = officeHours();
  if (cfg.dailyRunAt && cfg.dailyRunAt !== "off") {
    portal.startDailyScheduler(cfg.dailyRunAt, () => startJob(dailyOpts(), "daily"));
    console.log(`[tendermatch] Daily auto-update at ${cfg.dailyRunAt} (portal classes: ${cfg.dailyClasses.join(", ")})`);
  }
  if (cfg.allWebsitesEveryHours > 0) {
    portal.startAllWebsitesScheduler(cfg.allWebsitesEveryHours, () => startJob(dailyOpts(), "all-websites"), hours);
    console.log(`[tendermatch] All-websites every ${cfg.allWebsitesEveryHours}h · office ${hours.start}–${hours.end} (not at night) → ${cfg.dailyClasses.join(", ")}`);
  }
  if (cfg.refreshEveryHours > 0) {
    portal.startKeywordRefreshScheduler(cfg.refreshEveryHours, () => startJob(keyword24x7Opts(), "keyword24x7"), hours);
    console.log(`[tendermatch] Keyword match every ${cfg.refreshEveryHours}h · office ${hours.start}–${hours.end} → ${cfg.keywordSites.join(", ")}`);
  }
}

/** Matching tenders for Coal & Ash review (same list as /api/dashboard). */
async function listMatchingTenders() {
  return portal.listTenders(await keywordsForFilter());
}

function createTendermatchApp() {
  return app;
}

module.exports = { createTendermatchApp, listMatchingTenders, startSchedulers, app };

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Coal & Ash Tenders → http://localhost:${PORT}   (dashboard: /dashboard.html · scraper console: /scraper.html)`);
    startSchedulers();
  });
}

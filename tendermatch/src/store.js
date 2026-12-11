/**
 * Memory between searches (data/store.json):
 *   checked  – every snippet the AI already judged (relevant or not) → never sent to AI again
 *   tenders  – every relevant tender ever found → a new search shows only tenders not in here
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { dataDir } = require("./paths");

const FILE = () => path.join(dataDir(), "store.json");
let store = null;

function load() {
  if (store) return store;
  try { store = JSON.parse(fs.readFileSync(FILE(), "utf8")); } catch { store = {}; }
  store.checked = store.checked || {};
  store.tenders = store.tenders || {};
  return store;
}

function save() {
  if (!store) return;
  try {
    const file = FILE();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(store));
    fs.renameSync(tmp, file);
  } catch (error) {
    console.error("[tendermatch] store save failed:", error instanceof Error ? error.message : error);
  }
}

const normText = (s) => String(s || "").toLowerCase().replace(/\b\d{1,2}[-/][a-z0-9]{2,3}[-/]\d{2,4}\b/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const hash = (s) => crypto.createHash("sha1").update(s).digest("hex").slice(0, 16);

/** Snippet fingerprint (dates removed so a changed "published" date doesn't make it look new). */
const blockKey = (text) => hash(normText(text));

/** Tender identity: Tender ID > reference number > title + organisation. */
function tenderKey(t) {
  if (t.tender_id) return "id:" + t.tender_id.toLowerCase();
  if (t.reference_no && t.reference_no.length > 5) return "ref:" + normText(t.reference_no);
  return "t:" + hash(normText(t.title) + "|" + normText(t.organization || t.portal));
}

function isChecked(text) { return !!load().checked[blockKey(text)]; }
/** 1 = judged relevant earlier, 0 = rejected earlier, null = never checked */
function checkedVerdict(text) { const c = load().checked[blockKey(text)]; return c ? c.r : null; }
function markChecked(text, relevant) { load().checked[blockKey(text)] = { r: relevant ? 1 : 0, at: Date.now() }; }

function hasTender(t) { const s = load(); const k = tenderKey(t); return !!(s.tenders[k] || (s.expired && s.expired[k])); }
/** True when this listing was saved without the amount or the closing date from the notice. */
function noticeMissing(portal, text) {
  const lt = normText(text);
  const rows = Object.values(load().tenders || {});
  const hit = rows.find((t) => {
    if ((t.portal || "") !== portal) return false;
    const tt = normText(t.title);
    const a = tt.slice(0, 80);
    const b = lt.slice(0, 80);
    return a.length >= 24 && (lt.includes(a) || tt.includes(b));
  });
  if (!hit) return true;
  if (hit.noticeRead && hit.closing_date) return false;
  const weakAmount = hit.amountInr != null && !hit.amount_text && hit.amountInr < 1e7;
  return !hit.closing_date || hit.amountInr == null || weakAmount;
}
function getTender(t) {
  const s = load();
  const k = tenderKey(t);
  return (s.tenders && s.tenders[k]) || (s.expired && s.expired[k]) || null;
}
function looseTitle(s) {
  return normText(s).replace(/\bdownload\b/g, " ").replace(/\s+/g, " ").trim();
}
function sameSite(a, b) {
  const left = `${a.portal || ""} ${a.organization || ""}`.toLowerCase();
  const right = `${b.portal || ""} ${b.organization || ""}`.toLowerCase();
  if (left.trim() && left.trim() === right.trim()) return true;
  return /mahagenco|chandrapur/.test(left) && /mahagenco|chandrapur/.test(right);
}
function addTender(t) {
  const s = load();
  const now = new Date().toISOString();
  const loose = looseTitle(t.title);
  if (loose.length >= 24) {
    for (const bucket of [s.tenders, s.expired]) {
      if (!bucket) continue;
      for (const [key, cur] of Object.entries(bucket)) {
        if (!sameSite(cur, t) || looseTitle(cur.title) !== loose) continue;
        if (key !== tenderKey(t) && s.tenders[tenderKey(t)] && s.tenders[tenderKey(t)] !== cur) continue;
        if (bucket === s.expired) {
          s.tenders[key] = cur;
          delete s.expired[key];
        }
        return updateTender(s, key, cur, t, now);
      }
    }
  }
  const k = tenderKey(t);
  if (s.expired && s.expired[k] && !s.tenders[k]) {
    s.tenders[k] = s.expired[k];
    delete s.expired[k];
  }
  if (s.tenders[k]) return updateTender(s, k, s.tenders[k], t, now);
  s.tenders[k] = { ...t, key: k, firstSeen: now, lastSeen: now };
  return true;
}
function updateTender(s, k, cur, t, now) {
  if (s.tenders[k] !== cur) s.tenders[k] = cur;
  cur.lastSeen = now;
  // Refresh missing listing fields so dates/amounts appear after a later keyword run.
  for (const f of ["published_date", "closing_date", "opening_date", "amountInr", "amountCrore", "amount_text", "minCrore", "status", "keyword", "heading", "reference_no", "tender_id", "organization", "title", "noticeRead", "reason"]) {
    if ((cur[f] == null || cur[f] === "") && t[f] != null && t[f] !== "") cur[f] = t[f];
  }
  if (t.noticeRead && t.amountInr == null && cur.amountInr != null && !cur.amount_text && cur.amountInr < 1e7) {
    cur.amountInr = null;
    cur.amountCrore = null;
    cur.status = "Amount not found";
  }
  if (t.amountInr != null && (cur.amountInr == null || cur.status === "Amount not found" || (t.amount_text && !cur.amount_text))) {
    cur.amountInr = t.amountInr;
    cur.amountCrore = t.amountCrore;
    cur.amount_text = t.amount_text || cur.amount_text;
    cur.status = t.status || cur.status;
    cur.minCrore = t.minCrore ?? cur.minCrore;
  }
  if (t.noticeRead) cur.noticeRead = true;
  return false;
}
/** Move expired/old tenders out of the saved list (kept in store.expired, never shown as new again). */
function pruneTenders(isStale) {
  const s = load();
  s.expired = s.expired || {};
  let n = 0;
  for (const [k, t] of Object.entries(s.tenders)) if (isStale(t)) { s.expired[k] = t; delete s.tenders[k]; n++; }
  return n;
}
/**
 * AI re-check: a listing the AI now rejects → move matching saved tenders of that portal to s.dropped
 * (kept for audit / undo, never shown as matches). Returns how many were moved.
 */
function dropByListing(portal, text, reason) {
  const s = load();
  s.dropped = s.dropped || {};
  const lt = normText(text);
  let n = 0;
  for (const [k, t] of Object.entries(s.tenders)) {
    if (t.portal !== portal) continue;
    const tt = normText(t.title).slice(0, 120);
    if (tt.length < 20 || !lt.includes(tt)) continue;
    s.dropped[k] = { ...t, droppedAt: new Date().toISOString(), dropReason: reason };
    delete s.tenders[k];
    n++;
  }
  return n;
}
function allTenders() { return Object.values(load().tenders); }
function stats() { const s = load(); return { checked: Object.keys(s.checked).length, tenders: Object.keys(s.tenders).length }; }

module.exports = { load, save, pruneTenders, dropByListing, isChecked, checkedVerdict, markChecked, hasTender, getTender, noticeMissing, addTender, allTenders, tenderKey, stats };

/* ---------- Scraping logs: latest status per website + run history (data/site_status.json, data/runs.json) ---------- */
const DATA = () => dataDir();
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const writeJson = (f, v) => {
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f + ".tmp", JSON.stringify(v));
    fs.renameSync(f + ".tmp", f);
  } catch (error) {
    console.error("[tendermatch] write failed:", f, error instanceof Error ? error.message : error);
  }
};
const SITE_STATUS = () => path.join(DATA(), "site_status.json");
const RUNS = () => path.join(DATA(), "runs.json");

/** Is this site-log line a failure (site could not be scraped)? */
const isFailed = (l) => /fail|error/i.test(l.result || "");

function recordRun(run) {
  const st = readJson(SITE_STATUS(), {});
  for (const l of run.siteLog) {
    const key = l.siteKey || (l.originalUrl || l.url || l.name || "").toLowerCase();
    if (st[key] && st[key].checkedAt > run.finishedAt) continue; // never let an older log overwrite a newer status
    st[key] = {
      name: l.name, url: l.url, originalUrl: l.originalUrl || "", classification: l.classification,
      result: l.result, failed: isFailed(l), http: l.status || null, note: (l.note || "").trim(), error: l.error || null,
      discovered: l.discovered ?? 0, matched: l.matched ?? null, rejected: l.rejected ?? null, newTenders: l.relevant || 0,
      checkedAt: run.finishedAt, runId: run.id,
    };
  }
  writeJson(SITE_STATUS(), st);
  const runs = readJson(RUNS(), []);
  const sum = (f) => (run.siteLog.some((l) => l[f] != null) ? run.siteLog.reduce((a, l) => a + (Number(l[f]) || 0), 0) : null);
  const websites = run.siteLog.length;
  const failed = run.siteLog.filter(isFailed).length;
  const withMatches = run.siteLog.filter((l) => (Number(l.matched) || 0) > 0 || /tenders found|new tenders found/i.test(l.result || "")).length;
  runs.unshift({
    id: run.id, trigger: run.trigger || "manual", startedAt: run.startedAt, finishedAt: run.finishedAt,
    websites, failed, withMatches, noMatch: Math.max(0, websites - failed - withMatches),
    discovered: sum("discovered"), matched: sum("matched"), rejected: sum("rejected"), newTenders: run.newTenders, file: run.file,
  });
  runs.sort((a, b) => String(b.finishedAt).localeCompare(String(a.finishedAt)));
  writeJson(RUNS(), runs.slice(0, 50));
}
const siteStatus = () => readJson(SITE_STATUS(), {});
const runHistory = () => readJson(RUNS(), []);

module.exports.recordRun = recordRun;
module.exports.siteStatus = siteStatus;
module.exports.runHistory = runHistory;

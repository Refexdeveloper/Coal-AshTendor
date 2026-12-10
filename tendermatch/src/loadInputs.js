const ExcelJS = require("exceljs");
const fs = require("fs");
const path = require("path");

/** input/link_overrides.json: { "<link in Excel>": "<correct tender-list link>" } */
function loadOverrides() {
  const { inputDir, packagedRoot } = require("./paths");
  const candidates = [path.join(inputDir(), "link_overrides.json"), path.join(packagedRoot, "input", "link_overrides.json")];
  const f = candidates.find((p) => fs.existsSync(p));
  if (!f) return {};
  const raw = JSON.parse(fs.readFileSync(f, "utf8"));
  const map = {};
  for (const [k, v] of Object.entries(raw)) if (!k.startsWith("_")) map[k.replace(/\/+$/, "").toLowerCase()] = v;
  return map;
}

const cellText = (v) => {
  if (v == null) return "";
  if (typeof v === "object") {
    if (v.text) return String(v.text.richText ? v.text.richText.map((t) => t.text).join("") : v.text);
    if (v.richText) return v.richText.map((t) => t.text).join("");
    if (v.hyperlink) return String(v.hyperlink);
    if (v.result != null) return String(v.result);
  }
  return String(v);
};
const clean = (s) => cellText(s).replace(/\s+/g, " ").trim();

const { parseAmountRange } = require("./criteria");

/** "> 10 Crore", ">2 CR", "> 1CR", ">5CR", "50 Lakh" -> minimum in crore (or null). Kept for older callers. */
function parseThreshold(s) {
  const r = parseAmountRange(cellText(s));
  return r ? r.min : null;
}

const validUrl = (u) => {
  try { const x = new URL(u); return /^https?:$/.test(x.protocol) && x.hostname.includes("."); } catch { return false; }
};
async function loadWebsites(file, classifications) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.worksheets[0]; // "Master Classification - Consoli": Name | Link | Classification
  const seen = new Set();
  const sites = [];
  const overrides = loadOverrides();
  ws.eachRow((row, i) => {
    if (i === 1) return;
    const name = clean(row.getCell(1).value);
    let url = clean(row.getCell(2).value);
    const classification = clean(row.getCell(3).value);
    if (!/^https?:\/\//i.test(url) || !validUrl(url)) return;
    url = url.replace(/[?&]utm_source=[^&]*/i, "").replace(/\?$/, "");
    if (classifications.length && !classifications.some((c) => c.toLowerCase() === classification.toLowerCase())) return;
    const originalUrl = url;
    const fixed = overrides[url.replace(/\/+$/, "").toLowerCase()];
    if (fixed) url = fixed;
    if (seen.has(url)) return;
    seen.add(url);
    sites.push({ name, url, classification, originalUrl: fixed && fixed !== originalUrl ? originalUrl : "" });
  });
  return sites;
}

/**
 * Find the column layout of a criteria sheet from its header row (first 5 rows).
 * Default (no header): A = Heading, B = Keyword, C = Amount ("> 10 Crore", "10-50 Cr", "< 5 Cr").
 * Optional headers: "Minimum Amount" / "Maximum Amount" columns, "Amount"/"Value"/"Threshold" column.
 */
function sheetLayout(ws) {
  const lay = { heading: 1, keyword: 2, range: 3, min: null, max: null, headerRow: 0 };
  for (let r = 1; r <= Math.min(5, ws.rowCount); r++) {
    const cells = [];
    ws.getRow(r).eachCell({ includeEmpty: false }, (c, col) => cells.push([col, clean(c.value).toLowerCase()]));
    const find = (re, not) => (cells.find(([, v]) => re.test(v) && !(not && not.test(v))) || [])[0] || null;
    const kw = find(/^(keywords?|search keywords?|key ?word)$/);
    if (!kw) continue;
    lay.headerRow = r;
    lay.keyword = kw;
    lay.heading = find(/heading|category|group|segment/) || (kw > 1 ? 1 : null);
    lay.min = find(/min/);
    lay.max = find(/max/);
    lay.range = lay.min || lay.max ? null : find(/amount|value|threshold|range|crore/) || kw + 1; // unlabeled amount column next to Keyword
    break;
  }
  return lay;
}

async function readKeywordRows(file) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const rows = [];
  const sheets = [];
  for (const ws of wb.worksheets) {
    const lay = sheetLayout(ws);
    let n = 0;
    ws.eachRow((row, i) => {
      if (i <= lay.headerRow) return;
      const heading = lay.heading ? clean(row.getCell(lay.heading).value) : ws.name;
      const keyword = clean(row.getCell(lay.keyword).value);
      if (!heading || !keyword || /^heading$/i.test(heading) || /^keywords?$/i.test(keyword)) return;
      let min = null, max = null, amountText = "", bad = false;
      if (lay.min || lay.max) {
        const a = lay.min ? parseAmountRange(row.getCell(lay.min).value) : null;
        const b = lay.max ? parseAmountRange(row.getCell(lay.max).value) : null;
        min = a ? (a.min ?? a.max) : null;
        max = b ? (b.max ?? b.min) : null;
        const mt = lay.min ? clean(row.getCell(lay.min).value) : "", xt = lay.max ? clean(row.getCell(lay.max).value) : "";
        bad = (mt && !a) || (xt && !b);
        amountText = [mt, xt].filter(Boolean).join(" / ");
      } else if (lay.range) {
        amountText = clean(row.getCell(lay.range).value);
        const r = parseAmountRange(row.getCell(lay.range).value);
        if (r) ({ min, max } = r);
        else bad = !!amountText;
      }
      rows.push({ sheet: ws.name, row: i, heading, keyword, min, max, amountText, bad });
      n++;
    });
    sheets.push({ name: ws.name, rows: n, layout: lay });
  }
  return { rows, sheets };
}

async function loadKeywords(file) {
  const { rows } = await readKeywordRows(file);
  const out = [];
  const seen = new Set();
  const last = {}; // heading -> last amount criteria seen (e.g. "AHP" rows without an amount inherit it)
  for (const r of rows) {
    let { min, max } = r;
    if (min == null && max == null) ({ min, max } = last[r.heading] || {});
    else last[r.heading] = { min, max };
    const key = (r.heading + "|" + r.keyword).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ heading: r.heading, keyword: r.keyword, minCrore: min ?? null, maxCrore: max ?? null });
  }
  // Rows before the first amount of their heading take the heading's first amount
  const byHeading = {};
  out.forEach((k) => { if ((k.minCrore != null || k.maxCrore != null) && !byHeading[k.heading]) byHeading[k.heading] = k; });
  out.forEach((k) => {
    if (k.minCrore == null && k.maxCrore == null && byHeading[k.heading]) { k.minCrore = byHeading[k.heading].minCrore; k.maxCrore = byHeading[k.heading].maxCrore; }
    if (k.minCrore == null) k.minCrore = 0;
  });
  return out;
}

/** Check both Excel files before a run. Returns { ok, websites:{...}, keywords:{...} } with row-level issues. */
async function validateInputs(websitesFile, keywordsFile) {
  const rep = { ok: true, websites: { file: path.basename(websitesFile), errors: [], issues: [] }, keywords: { file: path.basename(keywordsFile), errors: [], issues: [] } };
  // --- Website master ---
  try {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(websitesFile);
    const ws = wb.worksheets[0];
    const W = rep.websites;
    W.sheet = ws ? ws.name : null;
    W.rows = 0; W.valid = 0; W.duplicates = 0; W.byClassification = {};
    const seen = new Set();
    if (!ws) W.errors.push("Workbook has no sheets");
    else ws.eachRow((row, i) => {
      if (i === 1) return;
      const name = clean(row.getCell(1).value);
      const url = clean(row.getCell(2).value);
      const cls = clean(row.getCell(3).value) || "(none)";
      if (!name && !url) return;
      W.rows++;
      if (!url) return W.issues.push({ row: i, name, problem: "No website link" });
      if (!/^https?:\/\//i.test(url) || !validUrl(url)) return W.issues.push({ row: i, name, value: url, problem: "Not a valid http(s) link" });
      const key = url.replace(/[?&]utm_source=[^&]*/i, "").replace(/\/+$/, "").toLowerCase();
      if (seen.has(key)) { W.duplicates++; return W.issues.push({ row: i, name, value: url, problem: "Duplicate link (scraped once)" }); }
      seen.add(key);
      W.valid++;
      W.byClassification[cls] = (W.byClassification[cls] || 0) + 1;
    });
    if (ws && !W.valid) W.errors.push(`No valid website links in sheet "${ws.name}" (expected columns: Name | Website Link | Classification)`);
  } catch (e) {
    rep.websites.errors.push("Cannot read workbook: " + e.message);
  }
  // --- Matching criteria ---
  try {
    const { rows, sheets } = await readKeywordRows(keywordsFile);
    const K = rep.keywords;
    K.sheets = sheets.map((s) => ({ name: s.name, rows: s.rows, columns: s.layout.min || s.layout.max ? "Heading | Keyword | Min | Max" : "Heading | Keyword | Amount" }));
    const kws = await loadKeywords(keywordsFile);
    K.rows = rows.length;
    K.keywords = kws.length;
    K.duplicates = rows.length - kws.length;
    const hs = new Map();
    for (const k of kws) {
      const h = hs.get(k.heading) || { heading: k.heading, keywords: 0, minCrore: k.minCrore, maxCrore: k.maxCrore };
      h.keywords++;
      hs.set(k.heading, h);
    }
    K.headings = [...hs.values()];
    for (const r of rows) {
      if (r.bad) K.issues.push({ sheet: r.sheet, row: r.row, name: r.keyword, value: r.amountText, problem: "Amount not understood – ignored (heading's amount used if any)" });
      if (r.min != null && r.max != null && r.min > r.max) K.issues.push({ sheet: r.sheet, row: r.row, name: r.keyword, value: r.amountText, problem: "Minimum is larger than maximum" });
      if (r.keyword.length < 3) K.issues.push({ sheet: r.sheet, row: r.row, name: r.keyword, problem: "Keyword too short to match reliably" });
    }
    K.headings.forEach((h) => { if (!h.minCrore && h.maxCrore == null) K.issues.push({ name: h.heading, problem: "No amount criteria – any amount accepted" }); });
    if (!kws.length) K.errors.push("No keywords found (expected columns: Heading | Keyword | Amount, or Min/Max Amount columns)");
  } catch (e) {
    rep.keywords.errors.push("Cannot read workbook: " + e.message);
  }
  rep.ok = !rep.websites.errors.length && !rep.keywords.errors.length;
  return rep;
}

module.exports = { loadOverrides, loadWebsites, loadKeywords, parseThreshold, validateInputs };

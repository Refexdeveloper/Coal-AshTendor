const ExcelJS = require("exceljs");
const fs = require("fs");
const path = require("path");

async function writeReport(dir, tenders, siteLog, saved = []) {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  const file = path.join(dir, `tenders_${stamp}.xlsx`);
  const wb = new ExcelJS.Workbook();

  const order = { Qualified: 0, "Amount not found": 1, "Below threshold": 2, "Above range": 3 };
  tenders.sort((a, b) => (order[a.status] - order[b.status]) || (b.amountCrore || 0) - (a.amountCrore || 0));

  const cols = [
    { header: "Status", key: "status", width: 16 },
    { header: "Heading", key: "heading", width: 26 },
    { header: "Matched Keyword", key: "keyword", width: 30 },
    { header: "Tender Title", key: "title", width: 70 },
    { header: "Reference No", key: "reference_no", width: 24 },
    { header: "Tender ID", key: "tender_id", width: 24 },
    { header: "Organization", key: "organization", width: 28 },
    { header: "Amount (₹)", key: "amountInr", width: 18, style: { numFmt: "#,##0" } },
    { header: "Amount (Cr)", key: "amountCrore", width: 12, style: { numFmt: "0.00" } },
    { header: "Min Required (Cr)", key: "minCrore", width: 16 },
    { header: "Max Allowed (Cr)", key: "maxCrore", width: 16 },
    { header: "Amount Text", key: "amount_text", width: 22 },
    { header: "EMD (₹)", key: "emd_inr", width: 14, style: { numFmt: "#,##0" } },
    { header: "Published Date", key: "published_date", width: 20 },
    { header: "Closing Date", key: "closing_date", width: 20 },
    { header: "Opening Date", key: "opening_date", width: 20 },
    { header: "Location", key: "location", width: 18 },
    { header: "Portal", key: "portal", width: 28 },
    { header: "Classification", key: "classification", width: 18 },
    { header: "Tender Link", key: "link", width: 50 },
    { header: "Search on Portal (use Tender ID)", key: "search_url", width: 50 },
    { header: "Source Page", key: "source", width: 50 },
    { header: "AI Reason", key: "reason", width: 50 },
    { header: "AI Relevance", key: "relevance", width: 12 },
    { header: "First Found", key: "firstSeen", width: 20 },
  ];
  const sheet = (name, list) => {
  const ws = wb.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] });
  ws.columns = cols.map((c) => ({ ...c }));
  list.forEach((t) => {
    const r = ws.addRow(t);
    if (t.link) r.getCell("link").value = { text: t.link, hyperlink: t.link };
    if (t.search_url) r.getCell("search_url").value = { text: t.search_url, hyperlink: t.search_url };
    const color = { Qualified: "FFC6EFCE", "Amount not found": "FFFFEB9C", "Below threshold": "FFF2F2F2", "Above range": "FFF2F2F2" }[t.status] || "FFF2F2F2";
    r.getCell("status").fill = { type: "pattern", pattern: "solid", fgColor: { argb: color } };
  });
  ws.getRow(1).font = { bold: true };
  ws.autoFilter = { from: "A1", to: { row: 1, column: ws.columns.length } };
  };
  sheet("New Tenders", tenders);
  sheet("All Saved Tenders", [...saved].sort((a, b) => (order[a.status] - order[b.status]) || String(b.firstSeen).localeCompare(String(a.firstSeen))));

  const log = wb.addWorksheet("Site Log", { views: [{ state: "frozen", ySplit: 1 }] });
  log.columns = [
    { header: "Portal", key: "name", width: 34 },
    { header: "Classification", key: "classification", width: 18 },
    { header: "URL scraped", key: "url", width: 60 },
    { header: "Original URL (Excel)", key: "originalUrl", width: 45 },
    { header: "Result", key: "result", width: 16 },
    { header: "HTTP", key: "status", width: 8 },
    { header: "Text Blocks", key: "blocks", width: 12 },
    { header: "Tenders Discovered", key: "discovered", width: 14 },
    { header: "Matched", key: "matched", width: 10 },
    { header: "Rejected", key: "rejected", width: 10 },
    { header: "New Tenders", key: "relevant", width: 12 },
    { header: "Note", key: "note", width: 60 },
  ];
  siteLog.forEach((s) => log.addRow(s));
  log.getRow(1).font = { bold: true };

  await wb.xlsx.writeFile(file);
  fs.writeFileSync(file.replace(/\.xlsx$/, ".json"), JSON.stringify({ tenders, siteLog }, null, 2));
  return file;
}

module.exports = { writeReport };

const cheerio = require("cheerio");

const norm = (s) => " " + String(s).toLowerCase().replace(/&amp;/g, "&").replace(/[^a-z0-9&]+/g, " ").trim() + " ";

/** Break a page into small text blocks (table rows, list items, links, paragraphs) with their link. */
function extractBlocks(html, baseUrl) {
  const $ = cheerio.load(html);
  $("script,style,noscript,svg,header nav,footer").remove();
  const blocks = [];
  const seen = new Set();
  $("tr, li, a, p, h1, h2, h3, h4, h5, marquee, div.tender, div.card").each((_, el) => {
    const $el = $(el);
    const text = $el.text().replace(/\s+/g, " ").trim();
    if (text.length < 15 || text.length > 2000) return;
    if (seen.has(text)) return;
    seen.add(text);
    const href = el.tagName === "a" ? $el.attr("href") : $el.find("a[href]").first().attr("href");
    let link = "";
    if (href && !/^(javascript|mailto|#)/i.test(href)) {
      try { link = new URL(href, baseUrl).toString(); } catch {}
    }
    blocks.push({ text, link, n: norm(text) });
  });
  return blocks;
}

/** Plain page text for detail pages. */
function pageText(html, max = 12000) {
  const $ = cheerio.load(html);
  $("script,style,noscript,svg").remove();
  return $("body").text().replace(/\s+/g, " ").trim().slice(0, max);
}

/** Keyword match with word boundaries. Returns matching keyword objects (longest first). */
function matchKeywords(block, keywords) {
  const hits = keywords.filter((k) => block.n.includes(k.n));
  return hits.sort((a, b) => b.n.length - a.n.length);
}

/** Broad coal/ash terms so near-miss wording still reaches the AI check. */
const BROAD = [
  ["coal work", / coal .{0,60}(transport\w*|load\w*|unload\w*|handl\w*|crush\w*|supply|lifting|rake|siding|wagon|stockyard|rehandl\w*|despatch|dispatch|evacuat\w*|extraction) /],
  ["coal work", / (transport\w*|load\w*|unload\w*|handl\w*|crush\w*|supply|lifting|rehandl\w*|evacuat\w*|extraction) .{0,40}coal /],
  ["ash", / (fly|pond|bottom|dry|lagoon) ash /],
  ["ash", / ash (handling|transport\w*|disposal|evacuation|lifting|dyke|pond|utili[sz]ation|sale|auction|silo|slurry) /],
  ["ob/mining", / (overburden|over burden|ob removal|mdo|mine developer) /],
  ["plant", / (ahp|chp|ash handling plant|coal handling plant) /],
];
function matchBroad(block) {
  return [...new Set(BROAD.filter(([, re]) => re.test(block.n)).map(([n]) => n))];
}

/** Quick local amount finder: ₹ / Rs / INR values, crore & lakh words. Returns INR number or null. */
function findAmountINR(text) {
  const t = text.replace(/,/g, "");
  let m = t.match(/([\d.]+)\s*(crores?|cr\b)/i);
  if (m) return parseFloat(m[1]) * 1e7;
  m = t.match(/([\d.]+)\s*(lakhs?|lacs?)\b/i);
  if (m) return parseFloat(m[1]) * 1e5;
  m = t.match(/(?:₹|rs\.?|inr)\s*([\d.]{5,})/i) || t.match(/(?:tender value|estimated cost|ecv|contract value|value)[^\d]{0,30}([\d.]{5,})/i);
  if (m) return parseFloat(m[1]);
  return null;
}

const DATE_TOKEN =
  String.raw`(\d{1,2}[-/. ](?:\d{1,2}|[A-Za-z]{3,9})[-/. ,]+\d{2,4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?\s*(?:am|pm)?)?|\d{4}-\d{2}-\d{2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?)`;

function tidyDate(s) {
  return String(s || "")
    .replace(/(\d{4})(\d{1,2}:\d{2})/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
}

/** Pull published / closing dates from listing or detail text. */
function findDates(text) {
  const t = String(text || "");
  const grab = (re) => {
    const m = t.match(re);
    return m ? tidyDate(m[1]) : null;
  };
  const published_date =
    grab(new RegExp(`(?:e-?published|published(?:\\s+date)?|nit\\s*date|bid\\s*start|start\\s*date|dtd\\.?|\\bdt\\.?)[^\\d]{0,24}${DATE_TOKEN}`, "i")) ||
    grab(new RegExp(`\\b(?:dtd|dt)\\.?\\s*${DATE_TOKEN}`, "i"));
  const closing_date = grab(
    new RegExp(`(?:closing(?:\\s*date(?:\\s*&\\s*time)?)?|bid\\s*submission(?:\\s*end)?|last\\s*date|due\\s*date|end\\s*date|submission\\s*date)[^\\d]{0,28}${DATE_TOKEN}`, "i")
  );
  const opening_date = grab(
    new RegExp(`(?:opening(?:\\s*date(?:\\s*&\\s*time)?)?|bid\\s*opening)[^\\d]{0,28}${DATE_TOKEN}`, "i")
  );
  return { published_date, closing_date, opening_date };
}

module.exports = { extractBlocks, pageText, matchKeywords, matchBroad, findAmountINR, findDates, norm };

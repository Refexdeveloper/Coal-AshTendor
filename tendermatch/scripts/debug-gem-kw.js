const cfg = require("../src/config");
const { loadKeywords } = require("../src/loadInputs");
const { norm } = require("../src/extract");
const { fetch, Agent } = require("undici");

(async () => {
  const BASE = "https://bidplus.gem.gov.in";
  const LIST = BASE + "/all-bids";
  const DATA = BASE + "/all-bids-data";
  const dispatcher = new Agent({ connect: { rejectUnauthorized: false } });
  const UA = "Mozilla/5.0";
  const res = await fetch(LIST, { headers: { "User-Agent": UA }, dispatcher });
  const html = await res.text();
  const csrf = (html.match(/csrf_bd_gem_nk['"]?\s*[:=]\s*['"]([a-f0-9]+)['"]/i) || [])[1];
  const jar = {};
  for (const c of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
    const [kv] = c.split(";");
    const i = kv.indexOf("=");
    if (i > 0) jar[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
  }
  jar.csrf_gem_cookie = jar.csrf_gem_cookie || csrf;
  const cookie = Object.entries(jar)
    .map(([k, v]) => k + "=" + v)
    .join("; ");

  const keywords = (await loadKeywords(cfg.keywordsFile)).map((k) => ({ ...k, n: norm(k.keyword) }));
  const uniq = [];
  const seen = new Set();
  for (const k of [...keywords].sort((a, b) => (b.keyword || "").length - (a.keyword || "").length)) {
    const kw = String(k.keyword || "").trim();
    if (kw.length < 3) continue;
    const key = kw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    uniq.push(kw);
    if (uniq.length >= 20) break;
  }

  async function search(kw, page = 1) {
    const payload = {
      page,
      param: { searchBid: kw, searchType: "fullText" },
      filter: {
        bidStatusType: "ongoing_bids",
        byType: "all",
        highBidValue: "",
        byEndDate: { from: "", to: "" },
        sort: "Bid-End-Date-Oldest",
      },
    };
    const body = new URLSearchParams({
      payload: JSON.stringify(payload),
      csrf_bd_gem_nk: csrf,
    });
    const r = await fetch(DATA, {
      method: "POST",
      headers: {
        "User-Agent": UA,
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-Requested-With": "XMLHttpRequest",
        Referer: LIST,
        Cookie: cookie,
      },
      body: body.toString(),
      dispatcher,
    });
    const text = await r.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return { err: "non-json", text: text.slice(0, 200) };
    }
    return { code: data.code, message: data.message, num: data.response?.response?.numFound };
  }

  for (const kw of uniq) {
    const r = await search(kw, 1);
    console.log(JSON.stringify({ kw, ...r }));
    if (r.code !== 200) break;
    await new Promise((r) => setTimeout(r, 250));
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

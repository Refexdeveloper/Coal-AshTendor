const { fetch, Agent } = require("undici");
const cfg = require("./config");

const dispatcher = new Agent({
  connect: { rejectUnauthorized: !cfg.allowInsecureTls },
  headersTimeout: cfg.timeoutMs,
  bodyTimeout: cfg.timeoutMs,
});

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-IN,en;q=0.9",
};

/** jar: optional {} object that stores cookies per host between calls (NIC portals need session cookies). */
async function fetchPage(url, tries = 2, jar = null) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
    try {
      const host = new URL(url).host;
      const headers = { ...HEADERS };
      if (jar && jar[host]) headers.Cookie = Object.entries(jar[host]).map(([k, v]) => `${k}=${v}`).join("; ");
      const res = await fetch(url, { headers, dispatcher, redirect: "follow", signal: ctrl.signal });
      if (jar) {
        const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
        for (const c of sc) {
          const [kv] = c.split(";");
          const i = kv.indexOf("=");
          (jar[host] = jar[host] || {})[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
        }
      }
      const type = res.headers.get("content-type") || "";
      const body = /html|xml|text|json/i.test(type) || !type ? await res.text() : "";
      // Follow <meta http-equiv="refresh"> / tiny JS redirects (most NIC state portals do this)
      const redir = body.length < 3000 &&
        (body.match(/http-equiv=["']?refresh["']?[^>]*url=([^"'>\s]+)/i) || body.match(/(?:window\.)?location(?:\.href)?\s*=\s*["']([^"']+)["']/i));
      if (redir && (fetchPage.hops = (fetchPage.hops || 0)) < 3) {
        const next = new URL(redir[1], res.url || url).toString();
        if (next !== url) {
          fetchPage.hops++;
          try { return await fetchPage(next, tries, jar); } finally { fetchPage.hops--; }
        }
      }
      return { ok: res.ok, status: res.status, url: res.url || url, type, html: body };
    } catch (e) {
      lastErr = e;
    } finally {
      clearTimeout(t);
    }
  }
  return { ok: false, status: 0, url, html: "", error: (lastErr && (lastErr.cause?.code || lastErr.message)) || "fetch failed" };
}

module.exports = { fetchPage };

/**
 * Headless Chromium (Playwright) for JavaScript-rendered portals.
 * One shared browser per run; call closeBrowser() at the end.
 */
const { chromium } = require("playwright");
const fs = require("fs");
const os = require("os");
const path = require("path");
const cfg = require("./config");

let browserPromise = null;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

/** Chromium binaries Playwright already downloaded to the normal cache (used when a sandbox hides them). */
function cachedChromiumPaths() {
  const roots = [path.join(os.homedir(), "Library", "Caches", "ms-playwright"), path.join(os.homedir(), ".cache", "ms-playwright"),
    path.join(os.homedir(), "AppData", "Local", "ms-playwright")];
  const out = [];
  for (const r of roots) {
    if (!fs.existsSync(r)) continue;
    for (const d of fs.readdirSync(r).filter((x) => /^chromium/.test(x)).sort().reverse()) {
      const walk = (dir, depth) => {
        if (depth > 4) return;
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, e.name);
          if (e.isDirectory()) walk(p, depth + 1);
          else if (/^(chrome-headless-shell|chrome|Chromium|Google Chrome for Testing|chrome\.exe|chrome-headless-shell\.exe)$/.test(e.name)) out.push(p);
        }
      };
      try { walk(path.join(r, d), 0); } catch {}
    }
  }
  return out;
}

/** Try: Playwright default → CHROME_PATH → Playwright cache → installed Google Chrome / Edge. */
async function launchAny() {
  const tries = [() => chromium.launch({ headless: true })];
  if (process.env.CHROME_PATH) tries.unshift(() => chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH }));
  for (const p of cachedChromiumPaths()) tries.push(() => chromium.launch({ headless: true, executablePath: p }));
  tries.push(() => chromium.launch({ headless: true, channel: "chrome" }));
  tries.push(() => chromium.launch({ headless: true, channel: "msedge" }));
  let last;
  for (const t of tries) {
    try { return await t(); } catch (e) { last = e; }
  }
  throw new Error("Headless browser could not start (" + String(last && last.message).split("\n")[0].slice(0, 120) + "). Run: npx playwright install chromium");
}

function getBrowser() {
  if (!browserPromise) {
    browserPromise = launchAny();
    browserPromise.catch(() => { browserPromise = null; });
  }
  return browserPromise;
}

async function closeBrowser() {
  if (!browserPromise) return;
  const b = await browserPromise.catch(() => null);
  browserPromise = null;
  if (b) await b.close().catch(() => {});
}

async function newContext() {
  const b = await getBrowser();
  return b.newContext({ ignoreHTTPSErrors: true, userAgent: UA, locale: "en-IN" });
}

/** Render a page like a real browser and return its final HTML (main page + iframes). */
async function renderPage(url) {
  let ctx;
  try { ctx = await newContext(); } catch (e) {
    return { ok: false, status: 0, url, html: "", error: e.message }; // never crash the whole portal
  }
  const page = await ctx.newPage();
  try {
    const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: cfg.browserTimeoutMs });
    await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
    // scroll to trigger lazy lists
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
    await page.waitForTimeout(1500);
    let html = await page.content();
    for (const f of page.frames()) {
      if (f === page.mainFrame()) continue;
      try { html += "\n" + (await f.content()); } catch {}
    }
    return { ok: true, status: resp ? resp.status() : 200, url: page.url(), html };
  } catch (e) {
    return { ok: false, status: 0, url, html: "", error: e.message.split("\n")[0] };
  } finally {
    await ctx.close().catch(() => {});
  }
}

module.exports = { renderPage, closeBrowser, newContext, getBrowser };

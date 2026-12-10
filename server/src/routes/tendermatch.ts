import http from "http";
import https from "https";
import { Router, type Request, type Response } from "express";
import { reviewScript } from "./tendermatch-review";

/**
 * TenderMatch (the AI tender scraper app) shown inside the portal. Every request under /api/tendermatch is passed to
 * the TenderMatch server unchanged (uploads, Server-Sent Events and Excel downloads included), so its dashboard works
 * exactly as it does on its own. Its pages use root paths ("/api/…", "/download/…"), so those are pointed back under
 * /api/tendermatch when an HTML page passes through.
 *
 * Where TenderMatch runs: TENDERMATCH_URL (default http://localhost:7000).
 */
export const PREFIX = "/api/tendermatch";
export const tenderMatchBase = () => new URL((process.env.TENDERMATCH_URL || "http://localhost:7000").replace(/\/$/, "") + "/");

/** Request headers that belong to this portal, not to TenderMatch. */
const DROP_REQUEST = new Set(["host", "cookie", "authorization", "connection", "accept-encoding", "origin", "referer", "if-none-match", "if-modified-since"]);
const DROP_RESPONSE = new Set(["connection", "transfer-encoding", "content-length", "keep-alive"]);

function rewriteHtml(html: string) {
  return (
    html
      // API calls, downloads and links between its pages.
      .replace(/(["'`])\/(api|download)\//g, `$1${PREFIX}/$2/`)
      .replace(/(["'`])\/(dashboard|scraper|index)\.html/g, `$1${PREFIX}/$2.html`)
      // Its "Coal & Ash Portal" link is its own home page.
      .replace(/href="\/"/g, `href="${PREFIX}/"`)
  );
}

export const tenderMatch = Router();

tenderMatch.use((req: Request, res: Response) => {
  if (req.actor?.role === "SALES") {
    res.status(403).json({ error: "The AI tender dashboard is not available on a Sales Team login." });
    return;
  }
  const base = tenderMatchBase();
  const url = new URL(req.url.replace(/^\/+/, ""), base);
  const headers: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(req.headers)) if (!DROP_REQUEST.has(key) && value !== undefined) headers[key] = value;
  headers.host = base.host;
  headers["accept-encoding"] = "identity";

  const client = url.protocol === "https:" ? https : http;
  const upstream = client.request(url, { method: req.method, headers }, (reply) => {
    const type = String(reply.headers["content-type"] || "");
    for (const [key, value] of Object.entries(reply.headers)) if (!DROP_RESPONSE.has(key) && value !== undefined) res.setHeader(key, value);
    res.status(reply.statusCode || 502);
    if (type.includes("text/html")) {
      const chunks: Buffer[] = [];
      reply.on("data", (chunk: Buffer) => chunks.push(chunk));
      reply.on("end", () => {
        let html = rewriteHtml(Buffer.concat(chunks).toString("utf8"));
        // The dashboard's Matching tenders get the portal's review: documents, Import as tender, Ignore, status.
        if (/^\/dashboard\.html/.test(req.path)) html = html.replace(/<\/body>/i, `<script>\n${reviewScript()}\n</script>\n</body>`);
        res.send(html);
      });
      return;
    }
    // Live progress (text/event-stream) and files stream straight through.
    if (type.includes("text/event-stream")) {
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders();
    }
    reply.pipe(res);
  });
  upstream.on("error", (error) => {
    if (res.headersSent) return res.end();
    res
      .status(502)
      .type("html")
      .send(
        `<p style="font-family:sans-serif;padding:24px">TenderMatch (the AI tender scraper) is not reachable at ${base.origin}: ${error.message}.<br>Start it with <code>npm start</code> in the Ai Tendor Scrapper folder, or set TENDERMATCH_URL on this server.</p>`,
      );
  });
  // A closed browser tab ends the live-progress stream upstream too.
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
});

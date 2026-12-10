import fs from "fs";
import path from "path";
import { Router, type Request, type Response, type NextFunction } from "express";
import { loadTendermatch, tendermatchDir, tendermatchLoadError } from "../services/tendermatch-embed";

/**
 * AI tender dashboard (TenderMatch) runs inside this portal — same process, no localhost.
 * Mounted at /api/tendermatch; HTML is rewritten so its /api and page paths stay under that prefix.
 */
export const PREFIX = "/api/tendermatch";

function rewriteHtml(html: string) {
  return (
    html
      .replace(/(["'`])\/(api|download)\//g, `$1${PREFIX}/$2/`)
      .replace(/(["'`])\/(dashboard|scraper|index)\.html/g, `$1${PREFIX}/$2.html`)
      .replace(/href="\/"/g, `href="${PREFIX}/"`)
  );
}

function sendPage(req: Request, res: Response, fileName: string) {
  const dir = tendermatchDir();
  const file = path.join(dir, "public", fileName);
  if (!dir || !fs.existsSync(file)) {
    res.status(404).type("html").send("AI tender dashboard page not found.");
    return;
  }
  let html = rewriteHtml(fs.readFileSync(file, "utf8"));
  if (fileName === "dashboard.html") {
    const { reviewScript } = require("./tendermatch-review") as typeof import("./tendermatch-review");
    html = html.replace(/<\/body>/i, `<script>\n${reviewScript()}\n</script>\n</body>`);
  }
  res.type("html").send(html);
}

export const tenderMatch = Router();

tenderMatch.use((req: Request, res: Response, next: NextFunction) => {
  if (req.actor?.role === "SALES") {
    res.status(403).json({ error: "The AI tender dashboard is not available on a Sales Team login." });
    return;
  }
  next();
});

// HTML must be rewritten for the /api/tendermatch prefix (express.static would skip that).
tenderMatch.get(["/", "/index.html"], (req, res) => sendPage(req, res, "index.html"));
tenderMatch.get("/dashboard.html", (req, res) => sendPage(req, res, "dashboard.html"));
tenderMatch.get("/scraper.html", (req, res) => sendPage(req, res, "scraper.html"));

tenderMatch.use((req: Request, res: Response, next: NextFunction) => {
  const mod = loadTendermatch();
  if (!mod) {
    const message = tendermatchLoadError() || "AI tender dashboard could not start inside Coal & Ash.";
    if (req.path.startsWith("/api/") || req.accepts("json")) {
      res.status(503).json({ error: message });
      return;
    }
    res
      .status(503)
      .type("html")
      .send(
        `<p style="font-family:sans-serif;padding:24px">AI tender dashboard could not start inside Coal &amp; Ash.<br>${message}<br>Redeploy with the <code>tendermatch/</code> folder included in the image.</p>`,
      );
    return;
  }
  return mod.createTendermatchApp()(req, res, next);
});

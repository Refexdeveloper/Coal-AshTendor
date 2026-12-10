import { existsSync } from "fs";
import path from "path";
import cookieParser from "cookie-parser";
import express, { type ErrorRequestHandler } from "express";
import multer from "multer";
import { db } from "./db";
import { repoRoot } from "./utils/root";
import { cors } from "./middleware/cors";
import { requireActor } from "./middleware/auth";
import { authRouter } from "./routes/auth";
import { refexOneLoginUrl, refexOneReady, safeNext, serviceProviderMetadata, ssoStatus } from "./services/refexone";
import { actionRoutes } from "./routes/actions";
import { files } from "./routes/files";
import { openapi } from "./routes/openapi";
import { costingAdminRoutes } from "./routes/costing-admin";
import { views } from "./routes/views";
import { PREFIX as TENDERMATCH_PREFIX, tenderMatch } from "./routes/tendermatch";
import { tenderMatchReview } from "./routes/tendermatch-review";

export function createApp() {
  const app = express();

  app.set("trust proxy", 1);
  app.use("/api", cors);
  app.use(cookieParser());
  // TenderMatch (AI tender scraper) shown inside the portal. Before the body parsers, so uploads pass through untouched.
  app.use(TENDERMATCH_PREFIX, requireActor, tenderMatch);
  app.use(express.json());
  app.use(express.urlencoded({ extended: false, limit: "2mb" }));

  app.get("/api/health", async (_req, res) => {
    const { storageBackend, storageLabel } = await import("./services/files");
    const clientReady = existsSync(path.join(repoRoot(), "public", "index.html"));
    try {
      await db.$queryRaw`SELECT 1`;
      res.json({
        ok: true,
        database: "up",
        storage: storageBackend(),
        storage_target: storageLabel(),
        serve_client: clientReady,
        cloud_sql: Boolean(process.env.INSTANCE_CONNECTION_NAME || process.env.DB_SOCKET_PATH),
      });
    } catch {
      res.status(503).json({ ok: false, database: "down", storage: storageBackend(), serve_client: clientReady });
    }
  });

  app.use("/api/auth", authRouter);
  // Integration docs are public; calling the APIs still needs a Bearer token or a session cookie.
  app.use("/api", openapi);

  app.get("/auth/refexone/saml", (req, res) => {
    res.type("application/xml").send(serviceProviderMetadata(req));
  });
  app.get("/auth/refexone/launch", async (req, res) => {
    if (!refexOneReady()) {
      const missing = ssoStatus(req).missing.map((item) => `<li>${item.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c] || c)}</li>`).join("");
      res
        .status(503)
        .type("html")
        .send(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Refex One</title></head><body style="font-family:sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem"><h1>Refex One sign-in is not ready</h1><p>This server still needs:</p><ul>${missing}</ul><p>Copy the signing certificate from the Coal &amp; Ash SAML app's settings in Refex One, paste it into server/src/services/refexone.ts, and redeploy.</p></body></html>`,
        );
      return;
    }
    try {
      res.redirect(await refexOneLoginUrl(req, safeNext(req.query.next)));
    } catch (error) {
      console.error(error);
      res.status(502).type("html").send("Refex One could not be opened.");
    }
  });
  app.use("/api", files);
  app.use("/api/actions", requireActor, actionRoutes);
  // Additive costing-sheet admin (new tables only).
  app.use("/api/costing-admin", requireActor, costingAdminRoutes);
  // Portal review (documents, Import as tender, Ignore) for TenderMatch's matching tenders.
  app.use("/api/tm-review", requireActor, tenderMatchReview);
  app.use("/api", requireActor, views);
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  // The built React client (npm run build → server/public) is served from the same origin, so cookies and /api links just work.
  // Checked per request, so a build made while the server is running is picked up without a restart.
  const clientDist = path.join(repoRoot(), "public");
  const clientIndex = path.join(clientDist, "index.html");
  app.use(express.static(clientDist, {
    index: false,
    setHeaders(res, filePath) {
      if (filePath.endsWith(".mjs")) res.setHeader("Content-Type", "text/javascript");
      // Built files carry a content hash in their name, so they never change; index.html must always be fresh.
      if (/[\\/]assets[\\/]/.test(filePath)) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    },
  }));
  // A program file from an older build: answer 404, not the app page, so the browser reloads onto the new build.
  app.use("/assets", (_req, res) => {
    res.status(404).type("text").send("Not found");
  });
  app.get(/^(?!\/api\/).*/, (_req, res) => {
    // Never cached: after a deploy the browser must pick up the new file names straight away.
    if (existsSync(clientIndex)) res.sendFile(clientIndex, { headers: { "Cache-Control": "no-cache, no-store, must-revalidate" } });
    else res.status(404).send("The frontend is not built yet. Run: npm run build");
  });

  const onError: ErrorRequestHandler = (error, _req, res, _next) => {
    console.error(error);
    if (error instanceof multer.MulterError) {
      res.status(400).json({ error: error.code === "LIMIT_FILE_SIZE" ? "Each file must be 25 MB or smaller." : error.message });
      return;
    }
    res.status(500).json({ error: "The server could not complete that request." });
  };
  app.use(onError);

  return app;
}

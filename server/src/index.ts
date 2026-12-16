import "./env";
import { existsSync } from "fs";
import path from "path";
import { createApp } from "./app";
import { ensureDatabaseReady } from "./bootstrap";
import { migrate } from "./db/migrations";
import { ensureDefaultUsers } from "./services/accounts";
import { assignOpenSaleRelevance, ensureOpenRelevanceReviewers, moveLokeshOpenTasksToPrasanth } from "./services/team";
import { restoreLiveRegisters } from "./services/live-register";
import { storageBackend, storageLabel } from "./services/files";
import { maybeScheduledSync, syncEveryHours } from "./services/refexone-directory";
import { startDailyReportSchedule } from "./services/daily-report";
import { repoRoot } from "./utils/root";

async function main() {
  await ensureDatabaseReady();
  await migrate().catch((error) => {
    console.error("[db] Schema update failed:", error instanceof Error ? error.message : error);
  });
  await ensureDefaultUsers().catch((error) => {
    console.error("[db] Default login was not added:", error instanceof Error ? error.message : error);
  });
  await assignOpenSaleRelevance().catch((error) => {
    console.error("[team] Sale relevance was not reassigned:", error instanceof Error ? error.message : error);
  });
  await ensureOpenRelevanceReviewers().catch((error) => {
    console.error("[team] Open relevance reviewers were not updated:", error instanceof Error ? error.message : error);
  });
  await moveLokeshOpenTasksToPrasanth().catch((error) => {
    console.error("[team] Lokesh's open tasks were not moved:", error instanceof Error ? error.message : error);
  });
  await restoreLiveRegisters().catch((error) => {
    console.error("[db] Live register was not loaded:", error instanceof Error ? error.message : error);
  });

  const port = Number(process.env.PORT) || 4000;
  const host = process.env.HOST || "0.0.0.0";
  const clientIndex = path.join(repoRoot(), "public", "index.html");
  const app = createApp();

  const server = app.listen(port, host, (error) => {
    if (error) {
      const busy = (error as NodeJS.ErrnoException).code === "EADDRINUSE";
      console.error(busy ? `Port ${port} is already in use. Stop the other server (for example npm run dev) or set PORT in server/.env.` : error);
      process.exit(1);
    }
    console.log(`Coal & Ash listening on http://${host}:${port}`);
    console.log(`Storage: ${storageLabel()} (${storageBackend()})`);
    console.log(`Local:  http://localhost:${port}${existsSync(clientIndex) ? " (frontend + API)" : " (API only; run npm run build for the frontend)"}`);
    // Daily Refex One directory sync while the server is up; page views also trigger it on hosts that sleep between requests.
    if (syncEveryHours()) {
      void maybeScheduledSync();
      setInterval(() => void maybeScheduledSync(), 15 * 60 * 1000).unref();
    }
    startDailyReportSchedule();
    // GeM bid results for tenders past their deadline, checked every 15 minutes; open tender pages update live.
    void import("./services/gem-result-watch").then(({ startGemResultWatch }) => startGemResultWatch());
    // Tenders listed by number in code (listed-tenders.ts) go into the search results; reads GeM and the portals in the background.
    void import("./services/listed-tenders").then(({ addListedTenders }) => addListedTenders()).catch((error) => console.error("[tenders] Listed tenders were not added:", error));
  });
  // An OCR extract can take several minutes. Do not close the upload request while that result is still coming.
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.timeout = 0;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

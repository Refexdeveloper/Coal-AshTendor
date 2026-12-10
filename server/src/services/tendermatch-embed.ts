import fs from "fs";
import path from "path";
import { createRequire } from "module";
import type { Express } from "express";
import { repoRoot } from "../utils/root";

/**
 * Loads the vendored TenderMatch app (tendermatch/) into this process — used by the AI dashboard
 * routes and by portal review. No localhost / separate HTTP service.
 */

type TmModule = {
  createTendermatchApp: () => Express;
  listMatchingTenders: () => Promise<unknown[]>;
  startSchedulers: () => void;
};

let tm: TmModule | null = null;
let loadError = "";
let started = false;

export function tendermatchDir() {
  const candidates = [
    path.join(repoRoot(), "..", "tendermatch"),
    path.join(repoRoot(), "tendermatch"),
    path.join(process.cwd(), "tendermatch"),
    path.join(process.cwd(), "..", "tendermatch"),
  ];
  return candidates.find((dir) => fs.existsSync(path.join(dir, "server.js"))) ?? "";
}

export function tendermatchLoadError() {
  return loadError;
}

export function loadTendermatch(): TmModule | null {
  if (tm) return tm;
  const dir = tendermatchDir();
  if (!dir) {
    loadError = "tendermatch/ was not found next to the Coal & Ash server.";
    return null;
  }
  try {
    if (!process.env.USE_BROWSER && !process.env.TENDERMATCH_USE_BROWSER) process.env.USE_BROWSER = "never";
    // Cloud Run image FS is read-only — TenderMatch writes uploads/store under /tmp.
    if (!process.env.TENDERMATCH_ROOT && (process.env.K_SERVICE || process.env.INSTANCE_CONNECTION_NAME || process.env.STORAGE_BACKEND === "gcs")) {
      process.env.TENDERMATCH_ROOT = path.join(require("os").tmpdir(), "coal-ash-tendermatch");
    }
    // Reuse the Coal & Ash OpenAI key when Cloud Run has no OPENAI_API_KEY secret.
    if (!process.env.OPENAI_API_KEY) {
      try {
        const { openAiApiKey } = require("./ai-tender-scraper/ai") as { openAiApiKey: () => string };
        const key = openAiApiKey?.();
        if (key) process.env.OPENAI_API_KEY = key;
      } catch {
        /* key file unavailable — scrape will ask for OPENAI_API_KEY */
      }
    }
    const requireFrom = createRequire(path.join(dir, "server.js"));
    tm = requireFrom("./server.js") as TmModule;
    if (!started) {
      tm.startSchedulers();
      started = true;
      console.log(`[tendermatch] embedded from ${dir}`);
    }
    return tm;
  } catch (error) {
    loadError = error instanceof Error ? error.message : String(error);
    console.error("[tendermatch] failed to load embedded app:", loadError);
    return null;
  }
}

/** Matching tenders for portal review — same list as the AI dashboard. */
export async function tenderMatchTendersList() {
  const mod = loadTendermatch();
  if (!mod) throw new Error(loadError || "AI tender dashboard is not available.");
  return mod.listMatchingTenders();
}

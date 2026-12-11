import { createHmac, timingSafeEqual } from "crypto";
import { readFileSync } from "fs";
import path from "path";
import { safeName, storageKey } from "./files";
import { publicBase } from "./refexone";
import { repoRoot } from "../utils/root";

const LINK_MS = 15 * 60 * 1000;

function secret() {
  const value = process.env.SESSION_SECRET;
  if (!value) throw new Error("SESSION_SECRET is not set");
  return value;
}

function sign(payload: string) {
  return createHmac("sha256", secret()).update(payload).digest("base64url");
}

/** A base Unfyd can download from. Localhost is refused — Unfyd cannot open this machine. */
function reachableBase(value: string) {
  const trimmed = value.trim().replace(/\/$/, "");
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    if (/localhost|127\.0\.0\.1|0\.0\.0\.0/i.test(url.hostname)) return "";
    return trimmed;
  } catch {
    return "";
  }
}

export function ocrPublicBase() {
  try {
    const published = readFileSync(path.join(repoRoot(), "data", "ocr-public-base.txt"), "utf8");
    const fromFile = reachableBase(published);
    if (fromFile) return fromFile;
  } catch {
    // No tunnel address; fall through to env, then the live app.
  }
  return (
    reachableBase(process.env.OCR_PUBLIC_BASE_URL || "") ||
    reachableBase(process.env.PUBLIC_APP_URL || "") ||
    reachableBase(process.env.APP_URL || "") ||
    reachableBase(process.env.FRONTEND_URL || "") ||
    publicBase()
  );
}

/** Short-lived link the OCR service can download. The path is signed, not guessed. */
export function ocrFileUrl(storedPath: string, fileName: string) {
  const relative = storageKey(storedPath);
  const payload = Buffer.from(JSON.stringify({ p: relative, exp: Date.now() + LINK_MS }), "utf8").toString("base64url");
  const token = `${payload}.${sign(payload)}`;
  const base = ocrPublicBase();
  return `${base}/api/ocr-files/${token}/${safeName(fileName)}`;
}

export function pathFromOcrToken(token: string) {
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const expected = sign(payload);
  const given = Buffer.from(signature);
  const actual = Buffer.from(expected);
  if (given.length !== actual.length || !timingSafeEqual(given, actual)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { p?: string; exp?: number };
    if (!parsed.p || !parsed.exp || parsed.exp < Date.now()) return null;
    return storageKey(parsed.p);
  } catch {
    return null;
  }
}

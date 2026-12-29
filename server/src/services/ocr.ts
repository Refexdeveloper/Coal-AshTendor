import { randomUUID } from "crypto";
import { TENDER_FIELDS, type FieldDef } from "../utils/fields";
import { canonicalize, parseDateTime, type FieldHit } from "./extract";
import { ocrFileUrl } from "./ocr-link";

const OCR_URL = process.env.OCR_EXTRACT_URL || "https://refex-live.unfyd.com/unfyd-prism/api/admin/ExtractData";
const BOT_ID = process.env.OCR_BOT_ID || "I7DI-1NLS-XWPK-9OLX";
const DOCUMENT_TYPE = process.env.OCR_DOCUMENT_TYPE || "Tendor";

function norm(value: string) {
  return value
    .toLowerCase()
    .replace(/[_/]+/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Spacing-free form, so Prebid_conference matches "Pre-bid conference" and GeMe_procurement_Ref matches "GeM/e-procurement Ref". */
function compact(value: string) {
  return norm(value).replace(/ /g, "");
}

// Unfyd key spellings that differ from our labels beyond spacing and punctuation.
const OCR_ALIASES: Record<string, string> = {
  Prequalification_criteria_technical: "pq_technical",
  Prequalification_criteria_financial: "pq_financial",
  Performance_fee_starting_PBG: "performance_bg",
  Reverse_auction_Yes_No: "reverse_auction",
};

const FIELD_INDEX = new Map<string, FieldDef>();
for (const field of TENDER_FIELDS) {
  for (const label of [field.key, field.label, ...(field.synonyms ?? [])]) {
    FIELD_INDEX.set(compact(label), field);
  }
}
for (const [alias, key] of Object.entries(OCR_ALIASES)) {
  const field = TENDER_FIELDS.find((item) => item.key === key);
  if (field) FIELD_INDEX.set(compact(alias), field);
}

const EMPTY = /^(n\/?a|nil|none|not applicable|not mentioned|not specified|not available|-+)$/i;

const pad = (value: number) => String(value).padStart(2, "0");

/**
 * Bring an OCR answer into the shape the field editor uses: DD/MM/YYYY HH:MM dates, and a choice
 * reduced to its option when the answer leads with one, such as "Yes (MSME firms are exempt)".
 * Returns "" for answers that only say the item does not apply.
 */
function normalizeValue(field: FieldDef, raw: string): { value: string; sure: boolean } {
  const value = raw.trim();
  const bare = value.replace(/^\(.*?\)\s*-?\s*/, "").trim();
  if (!value || EMPTY.test(value) || EMPTY.test(bare)) return { value: "", sure: true };
  if (field.type === "datetime") {
    const date = parseDateTime(value, "UTC");
    if (!date) return { value, sure: false };
    return {
      value: `${pad(date.getUTCDate())}/${pad(date.getUTCMonth() + 1)}/${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`,
      sure: true,
    };
  }
  if (field.options) {
    const lead = field.options.find((option) => new RegExp(`^${option.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\b`, "i").test(value));
    if (lead) return { value: lead, sure: true };
    const canonical = canonicalize(field, value);
    return { value: canonical.value, sure: canonical.mapped };
  }
  if (field.type === "integer") {
    const number = value.match(/^\d+/);
    return number ? { value: number[0], sure: number[0] === value } : { value, sure: false };
  }
  return { value, sure: true };
}

function asText(value: unknown) {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

type OcrPage = {
  "Page Number"?: number;
  "Extracted Fields"?: Record<string, unknown>[];
};

type OcrPayload = {
  message?: { ERROR_MESSAGE?: string; DOCUMENT_NAME?: string }[];
  ProcessedAttachments?: {
    Extracted_Data?: {
      success?: boolean;
      confidence?: number;
      Pages?: OcrPage[];
    }[];
  }[];
};

export function ocrErrorNote(payload: unknown) {
  const message = (payload as OcrPayload).message ?? [];
  return message
    .map((item) => item.ERROR_MESSAGE)
    .filter((item): item is string => Boolean(item))
    .join("; ");
}

/** Flatten Unfyd `Extracted Fields` into label → value lines for the OCR result email. */
export function extractedFieldsForMail(raw: string): { lines: string[]; error: string } {
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return { lines: [], error: raw.trim().slice(0, 2000) || "OCR returned a response that was not JSON." };
  }
  const error = ocrErrorNote(payload);
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const attachment of (payload as OcrPayload).ProcessedAttachments ?? []) {
    for (const document of attachment.Extracted_Data ?? []) {
      for (const page of document.Pages ?? []) {
        const pageNo = page["Page Number"] ? ` (page ${page["Page Number"]})` : "";
        for (const row of page["Extracted Fields"] ?? []) {
          for (const [key, value] of Object.entries(row)) {
            const text = asText(value).trim();
            if (!text || EMPTY.test(text)) continue;
            const label = key.replace(/_+/g, " ").replace(/\s+/g, " ").trim();
            const line = `${label}${pageNo}: ${text}`;
            const id = line.toLowerCase();
            if (seen.has(id)) continue;
            seen.add(id);
            lines.push(line);
          }
        }
      }
    }
  }
  return { lines, error };
}

/** Map Unfyd `Extracted Fields` keys such as Name_of_the_Project_ onto the 44 tender fields. */
export function fieldsFromOcrResponse(payload: unknown, documentId: string): Record<string, FieldHit> {
  const attachments = (payload as OcrPayload).ProcessedAttachments ?? [];
  const grouped = new Map<string, { value: string; confidence: number; page: string }[]>();
  for (const attachment of attachments) {
    for (const document of attachment.Extracted_Data ?? []) {
      if (document.success === false) continue;
      const confidence = typeof document.confidence === "number" ? document.confidence : 0.86;
      for (const page of document.Pages ?? []) {
        const pageNo = page["Page Number"] ? String(page["Page Number"]) : "";
        for (const row of page["Extracted Fields"] ?? []) {
          for (const [rawKey, rawValue] of Object.entries(row)) {
            const field = FIELD_INDEX.get(compact(rawKey));
            if (!field) continue;
            const { value, sure } = normalizeValue(field, asText(rawValue));
            if (!value) continue;
            const list = grouped.get(field.key) ?? [];
            list.push({ value, confidence: sure ? confidence : Math.min(confidence, 0.45), page: pageNo });
            grouped.set(field.key, list);
          }
        }
      }
    }
  }
  const output: Record<string, FieldHit> = {};
  for (const [key, hits] of grouped) {
    const distinct = hits.filter((hit, index) => hits.findIndex((other) => other.value.trim().toLowerCase() === hit.value.trim().toLowerCase()) === index);
    const first = distinct[0];
    if (distinct.length > 1) {
      output[key] = {
        value: first.value,
        confidence: Math.min(...distinct.map((hit) => hit.confidence)),
        documentId,
        page: distinct.map((hit) => hit.page).filter(Boolean).join(", "),
        conflictNote: distinct.map((hit) => hit.value).join(" | "),
        status: "CONFLICT",
      };
      continue;
    }
    output[key] = {
      value: first.value,
      confidence: first.confidence,
      documentId,
      page: first.page,
      conflictNote: "",
      status: first.confidence < 0.6 ? "LOW_CONFIDENCE" : "EXTRACTED",
    };
  }
  return output;
}

export function overlayHits(base: Record<string, FieldHit>, extra?: Record<string, FieldHit>) {
  if (!extra) return base;
  const output = { ...base };
  for (const [key, hit] of Object.entries(extra)) {
    if (hit?.value) output[key] = hit;
  }
  return output;
}

export type OcrExchange = { url: string; body: string; status?: number };

export async function extractUploadedFile(storedPath: string, fileName: string, documentId = "ocr") {
  const documentUrl = ocrFileUrl(storedPath, fileName);
  const request = {
    BotId: BOT_ID,
    InteractionId: randomUUID(),
    DocumentType: DOCUMENT_TYPE,
    Documents: [documentUrl],
  };
  const post: OcrExchange = { url: OCR_URL, body: JSON.stringify(request, null, 2) };
  // Unfyd downloads the file from this link. When the link does not answer (a stopped tunnel on a local machine),
  // Unfyd only says "Empty file" or "No document content", so say what is actually wrong instead.
  const unreachable = await linkProblem(documentUrl);
  if (unreachable) return { hits: {} as Record<string, FieldHit>, note: unreachable, raw: unreachable, post };
  console.log("OCR POST", OCR_URL, JSON.stringify(request));
  const posted = await postUntilResult(request);
  post.status = posted.status;
  const { text, raw } = posted;
  if (!posted.ok) {
    return { hits: {} as Record<string, FieldHit>, note: posted.note, raw, post };
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return { hits: {} as Record<string, FieldHit>, note: "OCR returned a response that was not JSON.", raw, post };
  }
  const hits = fieldsFromOcrResponse(payload, documentId);
  const note = Object.keys(hits).length ? "" : ocrErrorNote(payload) || "OCR returned no fields.";
  return { hits, note, raw, post };
}

/** Why Unfyd could not download `url`, or "" when the link serves the file. */
async function linkProblem(url: string) {
  const base = new URL(url).origin;
  // Only local addresses are checked; a live server's own domain is left to Unfyd even if this server cannot reach itself.
  if (!/localhost|127\.0\.0\.1|trycloudflare\.com/.test(base)) return "";
  const fix = /localhost|127\.0\.0\.1/.test(base)
    ? "This server has no public address, so Unfyd cannot download the file. Locally, keep `npm run tunnel -- 4000` running (or set OCR_PUBLIC_BASE_URL), then upload the document again."
    : /trycloudflare\.com/.test(base)
      ? "The tunnel to this machine is not running. Start `npm run tunnel -- 4000` and keep it open, then upload the document again."
      : "";
  if (/localhost|127\.0\.0\.1/.test(base)) return `Unfyd could not download the document from ${base}. ${fix}`;
  try {
    const response = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(15_000) });
    if (response.ok) return "";
    // Some tunnels reject HEAD; confirm with GET before treating the file as missing.
    const get = await fetch(url, { method: "GET", signal: AbortSignal.timeout(15_000) });
    if (get.ok) return "";
    return `Unfyd could not download the document: ${base} answered ${get.status}. ${fix}`;
  } catch {
    // This machine can fail the tunnel hostname on IPv6/DNS while Unfyd can still download it.
    // Leave the POST to Unfyd; its response is the real extract or error.
    return "";
  }
}

// GeM bidding PDFs are often large/scanned; Unfyd needs several minutes. Override with OCR_ATTEMPT_MS / OCR_TOTAL_MS (ms).
const ATTEMPT_MS = Math.max(60_000, Number(process.env.OCR_ATTEMPT_MS) || 8 * 60_000);
const TOTAL_MS = Math.max(ATTEMPT_MS, Number(process.env.OCR_TOTAL_MS) || 20 * 60_000);
const RETRY_STATUS = new Set([502, 503, 504]);
const TIMEOUT_NOTE =
  "Unfyd did not finish reading this document in time. Open the tender and use Send to Unfyd again (or re-upload the file).";

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAbortTimeout(error: unknown) {
  if (!(error instanceof Error)) return false;
  return error.name === "TimeoutError" || error.name === "AbortError" || /aborted due to timeout|timed? ?out/i.test(error.message);
}

/** Keep posting the same extraction until the service returns a result. A 504 is the gateway giving up, not a finished extract. */
async function postUntilResult(body: object) {
  const started = Date.now();
  let attempt = 0;
  let lastRaw = "";
  let lastWasTimeout = false;
  console.log(`OCR wait up to ${Math.round(TOTAL_MS / 1000)}s (${Math.round(ATTEMPT_MS / 1000)}s per attempt)`);
  while (Date.now() - started < TOTAL_MS) {
    attempt += 1;
    const remaining = TOTAL_MS - (Date.now() - started);
    if (remaining < 5_000) break;
    try {
      const response = await fetch(OCR_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(Math.min(ATTEMPT_MS, remaining)),
      });
      const text = await response.text();
      const raw = prettyJson(text).slice(0, 200_000);
      lastRaw = raw;
      lastWasTimeout = false;
      // A gateway timeout sometimes still carries the extract. A real result ends the wait.
      if (looksLikeOcr(text)) return { ok: true, text, raw, note: "", status: response.status };
      if (RETRY_STATUS.has(response.status)) {
        console.log(`OCR gateway ${response.status} on attempt ${attempt}; waiting and posting again for the result.`);
        await sleep(Math.min(30_000, 5_000 * attempt));
        continue;
      }
      if (!response.ok) return { ok: false, text, raw, note: `OCR request failed (${response.status}).`, status: response.status };
      return { ok: true, text, raw, note: "", status: response.status };
    } catch (error) {
      const message = error instanceof Error ? error.message : "OCR request failed.";
      lastWasTimeout = isAbortTimeout(error);
      // Never mail Node's AbortSignal text as if it were Unfyd's JSON.
      lastRaw = lastWasTimeout ? TIMEOUT_NOTE : message;
      console.log(`OCR request stopped on attempt ${attempt} (${message}); waiting and posting again.`);
      if (Date.now() - started >= TOTAL_MS) break;
      await sleep(Math.min(30_000, 5_000 * attempt));
    }
  }
  const note = lastWasTimeout || !lastRaw ? TIMEOUT_NOTE : lastRaw;
  return { ok: false, text: "", raw: note, note, status: undefined as number | undefined };
}

function looksLikeOcr(text: string) {
  try {
    const payload = JSON.parse(text) as OcrPayload;
    return Boolean(payload.ProcessedAttachments?.some((item) => item.Extracted_Data?.length) || payload.message?.some((item) => item.ERROR_MESSAGE || item.DOCUMENT_NAME));
  } catch {
    return false;
  }
}

function prettyJson(text: string) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

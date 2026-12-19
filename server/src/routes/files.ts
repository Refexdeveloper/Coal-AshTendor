import { Router } from "express";
import { isSpreadsheet, readStored } from "../services/files";
import { pathFromOcrToken } from "../services/ocr-link";
import { db } from "../db";
import { requireActor } from "../middleware/auth";

const MIME: Record<string, string> = {
  pdf: "application/pdf",
  txt: "text/plain",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  tif: "image/tiff",
  tiff: "image/tiff",
};

export const files = Router();

/** Stored tender documents, for signed-in users. */
files.get("/documents/:id", requireActor, async (req, res) => {
  const document = await db.tenderDocument.findUnique({ where: { id: req.params.id as string } });
  const costingSheet = Boolean(document && isSpreadsheet(document.fileName, document.mimeType) && String(document.docType).startsWith("COSTING"));
  const canOpenSheet = req.actor!.role === "GROUP_CEO" || req.actor!.role === "ADMIN" || (req.actor!.role === "DEPT_HEAD" && costingSheet);
  if (!document || (isSpreadsheet(document.fileName, document.mimeType) && !canOpenSheet)) {
    res.status(404).send("Not found");
    return;
  }
  try {
    const bytes = await readStored(document.storedPath);
    res.set({
      "Content-Type": document.mimeType || "application/octet-stream",
      "Content-Length": String(bytes.length),
      "Content-Disposition": `${isSpreadsheet(document.fileName, document.mimeType) ? "attachment" : "inline"}; filename="${document.fileName.replace(/[^\x20-\x7e]|"/g, "")}"`,
      "X-Content-Type-Options": "nosniff",
    });
    res.send(bytes);
  } catch {
    res.status(404).send("File missing");
  }
});

/** ISB copies (surety bonds), for signed-in users. Sales Team cannot download them. */
files.get("/bond-documents/:id", requireActor, async (req, res) => {
  if (req.actor!.role === "SALES") {
    res.status(403).send("Not available");
    return;
  }
  const document = await db.bondDocument.findUnique({ where: { id: req.params.id as string } });
  if (!document) {
    res.status(404).send("Not found");
    return;
  }
  try {
    const bytes = await readStored(document.storedPath);
    res.set({
      "Content-Type": document.mimeType || "application/octet-stream",
      "Content-Length": String(bytes.length),
      "Content-Disposition": `${req.query.download ? "attachment" : "inline"}; filename="${document.fileName.replace(/[^\x20-\x7e]|"/g, "")}"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=300",
    });
    res.send(bytes);
  } catch {
    res.status(404).send("File missing");
  }
});

/** Scanned BG and amendment documents, for signed-in users. Sales Team cannot download them. */
files.get("/bg-documents/:id", requireActor, async (req, res) => {
  if (req.actor!.role === "SALES") {
    res.status(403).send("Not available");
    return;
  }
  const document = await db.bgDocument.findUnique({ where: { id: req.params.id as string } });
  if (!document) {
    res.status(404).send("Not found");
    return;
  }
  try {
    const bytes = await readStored(document.storedPath);
    res.set({
      "Content-Type": document.mimeType || "application/octet-stream",
      "Content-Length": String(bytes.length),
      "Content-Disposition": `${req.query.download ? "attachment" : "inline"}; filename="${document.fileName.replace(/[^\x20-\x7e]|"/g, "")}"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=300",
    });
    res.send(bytes);
  } catch {
    res.status(404).send("File missing");
  }
});

/** The documents a GeM bid PDF links to (ATC, BOQ, specification, buyer uploads). Signed-in users only. */
files.get("/gem-bids/:id/links", requireActor, async (req, res) => {
  try {
    const { readGemBidLinks } = await import("../services/gem");
    res.json({ links: await readGemBidLinks(String(req.params.id)) });
  } catch (error) {
    res.status(404).json({ error: error instanceof Error ? error.message : "Links not available" });
  }
});

/** One linked document of a GeM bid, fetched from GeM. `?download=1` saves it instead of showing it. */
files.get("/gem-bids/:id/linked/:index", requireActor, async (req, res) => {
  try {
    const { readGemLinked } = await import("../services/gem");
    const file = await readGemLinked(String(req.params.id), Number(req.params.index));
    const inline = file.type === "application/pdf" && req.query.download !== "1";
    res.set({
      "Content-Type": file.type,
      "Content-Length": String(file.buffer.length),
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${file.name.replace(/[^\x20-\x7e]|"/g, "")}"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=300",
    });
    res.send(file.buffer);
  } catch (error) {
    res.status(404).send(error instanceof Error ? error.message : "Document not available");
  }
});

/** A GeM bid's PDF, fetched from GeM for the expand-row viewer. Signed-in users only. */
files.get("/gem-bids/:id/document", requireActor, async (req, res) => {
  try {
    const { readGemBidPdf } = await import("../services/gem");
    const file = await readGemBidPdf(String(req.params.id));
    res.set({
      "Content-Type": "application/pdf",
      "Content-Length": String(file.buffer.length),
      "Content-Disposition": `inline; filename="${file.name.replace(/[^\x20-\x7e]|"/g, "")}"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=300",
    });
    res.send(file.buffer);
  } catch (error) {
    res.status(404).send(error instanceof Error ? error.message : "Document not available");
  }
});

/** Short-lived signed links the OCR service downloads. Public on purpose: the signature is the access check. */
files.get("/ocr-files/:token/:fileName", async (req, res) => {
  const storedPath = pathFromOcrToken(req.params.token);
  if (!storedPath) {
    res.status(404).send("Not found");
    return;
  }
  try {
    const bytes = await readStored(storedPath);
    const ext = req.params.fileName.split(".").pop()?.toLowerCase() ?? "";
    res.set({
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Content-Disposition": `inline; filename="${req.params.fileName.replace(/"/g, "")}"`,
      "Cache-Control": "private, max-age=60",
      "X-Content-Type-Options": "nosniff",
    });
    res.send(bytes);
  } catch {
    res.status(404).send("Not found");
  }
});

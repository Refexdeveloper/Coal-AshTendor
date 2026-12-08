import { db } from "../db";
import { readWorkbook, type Sheet } from "./xlsx";

/**
 * The bond register: EMD insurance surety bonds (ISB) and performance bonds,
 * imported from the "Performance Bond & EMD ISB Data" workbook. An import replaces the whole register.
 */

export const BOND_MANAGERS = ["ADMIN", "ACCOUNTS", "EMD_ISB", "COORDINATOR", "DEPT_HEAD"];

const STATES: Record<string, string> = {
  CG: "Chhattisgarh",
  MP: "Madhya Pradesh",
  WB: "West Bengal",
  UP: "Uttar Pradesh",
  OD: "Odisha",
  OR: "Odisha",
  MH: "Maharashtra",
  JH: "Jharkhand",
  BR: "Bihar",
  TN: "Tamil Nadu",
  TS: "Telangana",
  AP: "Andhra Pradesh",
  KA: "Karnataka",
  GJ: "Gujarat",
  RJ: "Rajasthan",
  HR: "Haryana",
  AS: "Assam",
  DL: "Delhi",
};

const clean = (value: string | undefined) => (value ?? "").replace(/\s+/g, " ").trim();

function number(value: string | undefined) {
  const text = clean(value).replace(/,/g, "").replace(/^(rs\.?|inr|₹)\s*/i, "");
  if (!text) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Excel serial days (from 1899-12-30) or "dd.mm.yyyy" / "dd/mm/yyyy" / "dd-mm-yyyy". Noon UTC so the day never shifts. */
function date(value: string | undefined) {
  const text = clean(value);
  if (!text) return null;
  if (/^\d+(\.\d+)?$/.test(text)) {
    const serial = Number(text);
    if (serial < 20000 || serial > 80000) return null;
    return new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 864e5 + 12 * 36e5);
  }
  const match = /^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/.exec(text);
  if (!match) return null;
  const year = Number(match[3].length === 2 ? `20${match[3]}` : match[3]);
  const parsed = new Date(Date.UTC(year, Number(match[2]) - 1, Number(match[1]), 12));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** 0.008 in the sheet means 0.8 %; 1.2 already means 1.2 %. */
function percent(value: string | undefined) {
  const parsed = number(value);
  if (parsed == null) return null;
  return parsed < 0.1 ? +(parsed * 100).toFixed(4) : parsed;
}

function state(value: string | undefined) {
  const text = clean(value);
  return STATES[text.toUpperCase()] ?? text.replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function line(value: string | undefined) {
  return clean(value).toUpperCase();
}

/** "ISB No.46010056259100000025", "ISB on 4601…" → the number itself. */
function bondNumber(value: string | undefined) {
  const text = clean(value);
  const digits = /(\d[\d/-]{7,})/.exec(text)?.[1];
  return digits ?? text;
}

/** Finds the header row by the cells a header must have, so a title row or blank rows above it do not matter. */
function headerRow(sheet: Sheet, must: string[]) {
  const at = sheet.rows.findIndex((row) => {
    const values = Object.values(row).map((cell) => clean(cell).toLowerCase());
    return must.every((word) => values.some((cell) => cell.includes(word)));
  });
  if (at < 0) throw new Error(`The "${sheet.name}" sheet does not have the expected header row (${must.join(", ")}).`);
  return at;
}

type BondRow = Record<string, unknown>;

/**
 * Which column holds each field, read from the header row rather than fixed letters, so an added, removed or
 * renamed column (a new "Plant" column, "Customer" for "Company Name") does not shift the data. Fields are matched
 * left to right, each after the previous one found, so repeated headers ("Expiry Dt.", "Claim Expiry") land on the
 * issue and the extension in order. A field whose header is missing is left blank.
 */
function columnsOf(sheet: Sheet, at: number, fields: [string, RegExp][]) {
  const header = Object.entries(sheet.rows[at])
    .map(([letter, cell]) => ({ letter, text: clean(cell).toLowerCase(), index: letterIndex(letter) }))
    .filter((cell) => cell.text)
    .sort((a, b) => a.index - b.index);
  const map: Record<string, string> = {};
  let after = -1;
  for (const [field, pattern] of fields) {
    const hit = header.find((cell) => cell.index > after && pattern.test(cell.text));
    if (!hit) continue;
    map[field] = hit.letter;
    after = hit.index;
  }
  return map;
}

function letterIndex(letter: string) {
  return [...letter.toUpperCase()].reduce((total, char) => total * 26 + (char.charCodeAt(0) - 64), 0);
}

const CLAIM = /c+l+a+i+m+/;
const EMD_FIELDS: [string, RegExp][] = [
  ["serialNo", /^s\.?\s*no|^sl\.?\s*no|^sr\.?\s*no/],
  ["state", /^state/],
  ["line", /^type$|^line$|ash|coal/],
  ["tenderRef", /tender\s*(id|no|number)/],
  ["tenderDetails", /tender\s*details|description/],
  ["plant", /plant/],
  ["customer", /customer|company name/],
  ["amount", /emd\s*amount|^amount/],
  ["onlineAmount", /online/],
  ["isbAmount", /^isb/],
  ["broker", /broker/],
  ["insurer", /insurance company|issued by|insurer/],
  ["bondNumber", /bond\s*(no|number)/],
  ["issueDate", /issue/],
  ["startDate", /start/],
  ["expiryDate", /expiry/],
  ["claimExpiryDate", CLAIM],
  ["ext1IssueDate", /ext|tension/],
  ["ext1StartDate", /start/],
  ["ext1ExpiryDate", /expiry/],
  ["ext1ClaimDate", CLAIM],
  ["premium", /^premium\s*(amount)?$/],
  ["premiumPercent", /premium\s*(%|percent)/],
  ["stampDuty", /stamp/],
  ["mode", /^mode/],
  ["transferType", /transfer/],
  ["status", /status/],
];
const PERFORMANCE_FIELDS: [string, RegExp][] = [
  ["serialNo", /^s\.?\s*no|^sl\.?\s*no|^sr\.?\s*no/],
  ["plant", /plant/],
  ["customer", /customer|company name/],
  ["tenderRef", /tender/],
  ["broker", /broker/],
  ["insurer", /issued by|insurance company|insurer/],
  ["bondNumber", /bond\s*(no|number)/],
  ["amount", /bond\s*value|amount/],
  ["issueDate", /issue/],
  ["startDate", /start/],
  ["expiryDate", /expiry/],
  ["claimExpiryDate", CLAIM],
  ["ext1IssueDate", /ext|tension/],
  ["ext1ExpiryDate", /expiry/],
  ["ext1ClaimDate", CLAIM],
  ["ext2Date", /ext|tension/],
  ["ext2ClaimDate", CLAIM],
  ["premium", /^premium\s*(amount)?$/],
  ["premiumPercent", /premium\s*(%|percent)/],
  ["stampDuty", /stamp/],
  ["usedFor", /used\s*for/],
];

function emdRows(sheet: Sheet): BondRow[] {
  const at = headerRow(sheet, ["emd amount", "bond no"]);
  const col = columnsOf(sheet, at, EMD_FIELDS);
  return sheet.rows
    .slice(at + 1)
    .map((row) => (field: string) => (col[field] ? row[col[field]] : undefined))
    .filter((get) => (get("tenderRef") || get("tenderDetails") || get("customer")) && number(get("amount")) != null)
    .map((get) => ({
      kind: "EMD",
      serialNo: number(get("serialNo")),
      state: state(get("state")),
      line: line(get("line")),
      tenderRef: clean(get("tenderRef")),
      tenderDetails: clean(get("tenderDetails")),
      plant: clean(get("plant")),
      customer: clean(get("customer")),
      amount: number(get("amount")),
      onlineAmount: number(get("onlineAmount")),
      isbAmount: number(get("isbAmount")),
      broker: clean(get("broker")),
      insurer: clean(get("insurer")),
      bondNumber: bondNumber(get("bondNumber")),
      issueDate: date(get("issueDate")),
      startDate: date(get("startDate")),
      expiryDate: date(get("expiryDate")),
      claimExpiryDate: date(get("claimExpiryDate")),
      ext1IssueDate: date(get("ext1IssueDate")),
      ext1StartDate: date(get("ext1StartDate")),
      ext1ExpiryDate: date(get("ext1ExpiryDate")),
      ext1ClaimDate: date(get("ext1ClaimDate")),
      premium: number(get("premium")),
      premiumPercent: percent(get("premiumPercent")),
      stampDuty: number(get("stampDuty")),
      mode: clean(get("mode")),
      transferType: clean(get("transferType")),
      status: clean(get("status")),
    }));
}

function performanceRows(sheet: Sheet): BondRow[] {
  const at = headerRow(sheet, ["bond number", "bond value"]);
  const col = columnsOf(sheet, at, PERFORMANCE_FIELDS);
  return sheet.rows
    .slice(at + 1)
    .map((row) => (field: string) => (col[field] ? row[col[field]] : undefined))
    .filter((get) => {
      const who = clean(get("customer")) || clean(get("plant"));
      return who && !/^total/i.test(who) && !/^total/i.test(clean(get("serialNo"))) && number(get("amount")) != null;
    })
    .map((get) => ({
      kind: "PERFORMANCE",
      serialNo: number(get("serialNo")),
      plant: clean(get("plant")),
      customer: clean(get("customer")),
      tenderRef: clean(get("tenderRef")),
      broker: clean(get("broker")),
      insurer: clean(get("insurer")),
      bondNumber: bondNumber(get("bondNumber")),
      amount: number(get("amount")),
      issueDate: date(get("issueDate")),
      startDate: date(get("startDate")),
      expiryDate: date(get("expiryDate")),
      claimExpiryDate: date(get("claimExpiryDate")),
      ext1IssueDate: date(get("ext1IssueDate")),
      ext1ExpiryDate: date(get("ext1ExpiryDate")),
      ext1ClaimDate: date(get("ext1ClaimDate")),
      ext2Date: date(get("ext2Date")),
      ext2ClaimDate: date(get("ext2ClaimDate")),
      premium: number(get("premium")),
      premiumPercent: percent(get("premiumPercent")),
      stampDuty: number(get("stampDuty")),
      usedFor: clean(get("usedFor")),
      // The performance bond sheet has no Ash/Coal or state column; they stay blank rather than guessed.
      line: "",
      state: "",
    }));
}

/** Reads the workbook and adds the bonds not yet in the register. Returns how many of each kind were added. */
export { emdRows, performanceRows };

export async function importBonds(actor: { id: string; role: string }, file: { name: string; buffer: Buffer }) {
  if (!BOND_MANAGERS.includes(actor.role)) throw new Error("Only Accounts, the ISB owner, coordinators, the Department Head or an administrator can import bonds.");
  if (!/\.xlsx$/i.test(file.name)) throw new Error("Upload the bond register as an Excel .xlsx file.");
  const sheets = readWorkbook(file.buffer);
  const find = (pattern: RegExp) => sheets.find((sheet) => pattern.test(sheet.name));
  const emdSheet = find(/emd|isb/i);
  const pbSheet = find(/performance|pbg|bond/i);
  if (!emdSheet && !pbSheet) throw new Error('The workbook needs an "EMD" sheet or a "Performance Bond" sheet.');
  const rows = [...(emdSheet ? emdRows(emdSheet) : []), ...(pbSheet && pbSheet !== emdSheet ? performanceRows(pbSheet) : [])];
  if (!rows.length) throw new Error("No bonds were found in the workbook.");
  const importedAt = new Date();
  // Only bonds not already in the register are added; existing rows and the edits made to them in the app stay.
  // A bond is the same when its bond number has the same digits; one without a number, by tender and amount.
  const digits = (value: unknown) => String(value ?? "").replace(/\D+/g, "");
  const keyOf = (row: Record<string, unknown>) =>
    digits(row.bondNumber) ? `${String(row.kind)}:${digits(row.bondNumber)}` : `${String(row.kind)}:${String(row.tenderRef ?? "").replace(/\s+/g, "").toLowerCase()}:${Number(row.amount) || 0}`;
  const existing = new Set(((await db.suretyBond.findMany({})) as { kind: string; bondNumber: string; tenderRef: string; amount: number | null }[]).map(keyOf));
  const fresh = rows.filter((row) => !existing.has(keyOf(row)));
  if (fresh.length) {
    await db.suretyBond.createMany({ data: fresh.map((row) => ({ ...row, sourceFile: file.name.slice(0, 250), importedById: actor.id, importedAt })) });
  }
  const count = (list: typeof rows, kind: string) => list.filter((row) => row.kind === kind).length;
  return {
    emd: count(fresh, "EMD"),
    performance: count(fresh, "PERFORMANCE"),
    skipped: rows.length - fresh.length,
    added: fresh.map((row) => String(row.bondNumber || row.tenderRef || "").trim()).filter(Boolean),
  };
}

export async function listBonds() {
  return db.suretyBond.findMany({ orderBy: [{ kind: "asc" }, { serialNo: "asc" }] });
}

const BOND_EDITORS = [...BOND_MANAGERS, "GROUP_CEO", "REVIEWER"];
const BOND_TEXT = ["state", "line", "tenderRef", "tenderDetails", "plant", "customer", "broker", "insurer", "bondNumber", "mode", "transferType", "status", "usedFor"] as const;
const BOND_MONEY = ["amount", "onlineAmount", "isbAmount", "premium", "premiumPercent", "stampDuty", "pendingAmount"] as const;
const BOND_DATES = ["issueDate", "startDate", "expiryDate", "claimExpiryDate", "ext1IssueDate", "ext1StartDate", "ext1ExpiryDate", "ext1ClaimDate", "ext2Date", "ext2ClaimDate"] as const;

function formMoney(value: unknown) {
  const raw = clean(String(value ?? "")).replace(/,/g, "");
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function formDay(value: unknown) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(clean(String(value ?? "")));
  if (!match) return null;
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12));
}

/** Form type → stored kind + usedFor. PBG/APBG are both PERFORMANCE; APBG sets usedFor to APS. */
function bondTypeFromForm(formData: FormData) {
  const raw = clean(String(formData.get("kind") || "")).toUpperCase();
  if (raw === "EMD") return { kind: "EMD" as const, usedFor: clean(String(formData.get("usedFor") || "")) };
  if (raw === "APBG") return { kind: "PERFORMANCE" as const, usedFor: "APS" };
  const usedFor = clean(String(formData.get("usedFor") || ""));
  return { kind: "PERFORMANCE" as const, usedFor: usedFor || (raw === "PBG" || raw === "PERFORMANCE" ? "PS" : usedFor) };
}

function bondFieldsFromForm(formData: FormData) {
  const { kind, usedFor } = bondTypeFromForm(formData);
  const serial = clean(String(formData.get("serialNo") || ""));
  const serialNo = serial && Number.isFinite(Number(serial)) ? Math.trunc(Number(serial)) : null;
  const data: Record<string, unknown> = { kind, serialNo, usedFor };
  for (const key of BOND_TEXT) {
    if (key === "usedFor") continue;
    data[key] = clean(String(formData.get(key) || ""));
  }
  for (const key of BOND_MONEY) data[key] = formMoney(formData.get(key));
  const days = clean(String(formData.get("bondDays") || ""));
  data.bondDays = days && Number.isFinite(Number(days)) ? Math.trunc(Number(days)) : null;
  for (const key of BOND_DATES) data[key] = formDay(formData.get(key));
  return data;
}

/** Saves every field of one surety bond. Blank numbers and dates are cleared. */
export async function updateBond(actor: { id: string; name: string; role: string }, formData: FormData) {
  if (!BOND_EDITORS.includes(actor.role)) throw new Error("You cannot edit this ISB.");
  const id = clean(String(formData.get("id") || ""));
  const bond = await db.suretyBond.findUnique({ where: { id } });
  if (!bond) throw new Error("Bond not found.");
  const data = bondFieldsFromForm(formData);
  await db.suretyBond.update({ where: { id }, data });
  await db.auditLog.create({
    data: { actorId: actor.id, actorName: actor.name, action: "Updated ISB", entity: "SuretyBond", detail: `${data.bondNumber || bond.bondNumber} · ${data.kind}` },
  });
  return { id, bondNumber: String(data.bondNumber || bond.bondNumber || "ISB") };
}

/** Adds one ISB (EMD, PBG or APBG) to the register, with optional scanned copies. */
export async function createBond(
  actor: { id: string; name: string; role: string },
  formData: FormData,
  files: { name: string; type: string; buffer: Buffer }[] = [],
) {
  if (!BOND_MANAGERS.includes(actor.role)) throw new Error("Only Accounts, the ISB owner, coordinators, the Department Head or an administrator can add an ISB.");
  const data = bondFieldsFromForm(formData);
  const bondNumber = clean(String(data.bondNumber || ""));
  if (bondNumber.length < 4) throw new Error("Enter the bond number.");
  const digits = bondNumber.replace(/\D+/g, "");
  const existing = await db.suretyBond.findMany({ select: { serialNo: true, bondNumber: true, kind: true } });
  if (digits && existing.some((row: { bondNumber: string; kind: string }) => row.kind === data.kind && row.bondNumber.replace(/\D+/g, "") === digits)) {
    throw new Error(`Bond number ${bondNumber} is already in the register.`);
  }
  const serialNo =
    data.serialNo != null
      ? (data.serialNo as number)
      : existing.reduce((max: number, row: { serialNo: number | null }) => Math.max(max, row.serialNo ?? 0), 0) + 1;
  const saved = await db.suretyBond.create({
    data: {
      ...data,
      serialNo,
      bondNumber,
      sourceFile: "Added in the register",
      importedById: actor.id,
      importedAt: new Date(),
    },
  });
  let documents = 0;
  if (files.length) {
    const { storeBondDocuments } = await import("./bond-documents");
    const stored = await storeBondDocuments(actor, files, saved.id as string);
    documents = stored.stored;
  }
  await db.auditLog.create({
    data: { actorId: actor.id, actorName: actor.name, action: "Added ISB", entity: "SuretyBond", detail: `${bondNumber} · ${data.kind}` },
  });
  return { id: saved.id as string, bondNumber, documents };
}

import { randomUUID } from "crypto";
import { db } from "../db";

/** Additive costing-sheet admin config. Does not touch Tender / CostingRecord / EMD. */

type Row = Record<string, unknown>;

async function query<T = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
  const tagged = Object.assign([sql], { raw: [sql] }) as unknown as TemplateStringsArray;
  // Bind via $queryRaw when no params; otherwise use a one-off tagged form that still hits mysql.
  if (!params.length) {
    return (await db.$queryRaw(tagged)) as T[];
  }
  // mysql2-style: rebuild as SELECT … WHERE ? with values through Prisma-like tagged raw is awkward —
  // use the pool via a safe template split for our fixed SQL helpers only.
  const parts = sql.split("?");
  if (parts.length - 1 !== params.length) {
    throw new Error(`SQL placeholder mismatch (${parts.length - 1} vs ${params.length})`);
  }
  const strings = Object.assign([...parts], { raw: [...parts] }) as unknown as TemplateStringsArray;
  return (await db.$queryRaw(strings, ...params)) as T[];
}

async function exec(sql: string, params: unknown[] = []) {
  await query(sql, params);
}

export type CostingTenderTypeKey = "DISPOSAL" | "RATE_CONTRACT";

export const COSTING_TENDER_TYPES: { key: CostingTenderTypeKey; label: string }[] = [
  { key: "DISPOSAL", label: "Disposal Location" },
  { key: "RATE_CONTRACT", label: "Rate Contract" },
];

const SHEETS: { key: string; title: string; sortOrder: number }[] = [
  { key: "setup", title: "Setup", sortOrder: 1 },
  { key: "logistics", title: "Logistics", sortOrder: 2 },
  { key: "manpower", title: "Manpower", sortOrder: 3 },
  { key: "finance", title: "Finance", sortOrder: 4 },
  { key: "otherCosts", title: "Other costs", sortOrder: 5 },
  { key: "liaison", title: "Liaisoning", sortOrder: 6 },
  { key: "final", title: "Final", sortOrder: 7 },
  { key: "header", title: "Header KPIs", sortOrder: 0 },
];

type SeedFormula = { code: string; name: string; expression: string; description: string };
type SeedField = {
  fieldKey: string;
  label: string;
  description: string;
  dataType: string;
  editable: boolean;
  formulaCode?: string;
};

const FORMULAS: SeedFormula[] = [
  {
    code: "OUR_SHARE",
    name: "Our share of tender",
    expression: "Total tender value ÷ Awardee count",
    description: "Finance / RC / Insurance / Misc % base.",
  },
  {
    code: "MONTHLY_BILLING",
    name: "Monthly billing",
    expression: "Our share ÷ Execution tenure (months)",
    description: "Safety / Receivables / Payable amount base.",
  },
  {
    code: "PBG_AMOUNT",
    name: "PBG amount",
    expression: "Our share × PBG% + ABG half-gap",
    description: "Draft Finance C10. Amount locked; % editable.",
  },
  {
    code: "PBG_INTEREST",
    name: "PBG interest (instrument all-in)",
    expression: "BG charges + Stamp + Documentation + Opportunity",
    description: "Draft K24. Uses editable BG/stamp/margin rates.",
  },
  {
    code: "EMD_PCT",
    name: "EMD %",
    expression: "EMD face amount ÷ Our share",
    description: "Derived %; face amount typed on Finance / EMD tab.",
  },
  {
    code: "EMD_INTEREST",
    name: "EMD interest",
    expression: "Instrument all-in (BG/ISB) or face × ROI × (tenure÷12) for cash",
    description: "Depends on EMD mode from EMD workspace.",
  },
  {
    code: "SAFETY_AMOUNT",
    name: "Safety Retention amount",
    expression: "Monthly billing × Safety %",
    description: "Draft C8.",
  },
  {
    code: "SAFETY_INTEREST",
    name: "Safety / Receivables / Payable interest",
    expression: "Amount × ROI × (Tenure÷12) × Execution tenure",
    description: "Payable stays negative (credit).",
  },
  {
    code: "RETENTION_AMOUNT",
    name: "Retention amount",
    expression: "Our share × Retention %",
    description: "Draft C9.",
  },
  {
    code: "ROI_INTEREST",
    name: "Standard finance interest",
    expression: "Amount × ROI × (Tenure÷12)",
    description: "Retention / PBG when not on instrument path.",
  },
  {
    code: "RECEIVABLES_AMOUNT",
    name: "Receivables amount",
    expression: "Monthly billing × Receivables %",
    description: "Draft C11.",
  },
  {
    code: "PAYABLE_AMOUNT",
    name: "Payable WC amount",
    expression: "Monthly billing × Payable % × Receivables %",
    description: "Draft C12.",
  },
  {
    code: "OTHER_MONTH_X_TENURE",
    name: "Other costs month × tenure",
    expression: "Spend/month × Execution tenure",
    description: "Site Office, Travel, Water Tanker.",
  },
  {
    code: "CERT_MONTH_X_TENURE_X_SITES",
    name: "Certification total",
    expression: "Spend/month × Execution tenure × Unloading sites",
    description: "Draft Other Costs Certification.",
  },
  {
    code: "MISC_PCT_OF_SHARE",
    name: "Miscellaneous total",
    expression: "Our share × Misc %",
    description: "Spend/month cell stores % (type 1 = 1%).",
  },
  {
    code: "INSURANCE_01",
    name: "Insurance 0.1%",
    expression: "Our share × 0.1%",
    description: "Locked feeder on Other Costs.",
  },
  {
    code: "UNLOADING_ZERO",
    name: "Unloading (not costed)",
    expression: "0",
    description: "Logistics Unloading ₹/MT removed; Other Unloading always ₹0.",
  },
  {
    code: "HEADER_VS_TENDER",
    name: "vs Tender",
    expression: "(RIL Price − Our share) ÷ Our share",
    description: "Header KPI.",
  },
  {
    code: "HEADER_PROFIT_VS_COSTS",
    name: "Profit vs costs",
    expression: "(RIL Price − Total Other Costs) ÷ RIL Price",
    description: "Header KPI ₹ = RIL − costs.",
  },
  {
    code: "HEADER_MARKUP_UPLIFT",
    name: "Profit markup ₹",
    expression: "Σ qty × actual × Sub ₹/m³ × markup% × GST",
    description: "Extra ₹ from Setup profit markup %.",
  },
];

function fieldsForSheet(sheetKey: string): SeedField[] {
  switch (sheetKey) {
    case "header":
      return [
        { fieldKey: "totalTenderValue", label: "Total tender value", description: "Full package ₹ (editable for testing).", dataType: "money", editable: true },
        { fieldKey: "vsTender", label: "vs Tender", description: "Gap vs Our share.", dataType: "percent", editable: false, formulaCode: "HEADER_VS_TENDER" },
        { fieldKey: "profitVsCosts", label: "Profit vs costs", description: "After Other Costs stack.", dataType: "percent", editable: false, formulaCode: "HEADER_PROFIT_VS_COSTS" },
        { fieldKey: "executionTenure", label: "Execution tenure (months)", description: "Editable in Setup — not locked tender tenure.", dataType: "number", editable: false },
        { fieldKey: "ourShare", label: "Our Share Tender / Awardees", description: "Tender ÷ N.", dataType: "money", editable: false, formulaCode: "OUR_SHARE" },
        { fieldKey: "rilPrice", label: "RIL Price / Awardee", description: "Final BOQ Refex total.", dataType: "money", editable: false },
        { fieldKey: "profitMarkup", label: "Profit markup", description: "Setup markup % + uplift ₹.", dataType: "percent", editable: false, formulaCode: "HEADER_MARKUP_UPLIFT" },
        { fieldKey: "offtake", label: "Offtake m³/day", description: "Qty ÷ (execution tenure × 26).", dataType: "number", editable: false },
      ];
    case "setup":
      return [
        { fieldKey: "executionTenureMonths", label: "Execution tenure (months)", description: "Editable job tenure.", dataType: "number", editable: true },
        { fieldKey: "totalValueRs", label: "Tender value (₹)", description: "Full package.", dataType: "money", editable: true },
        { fieldKey: "awardeeCount", label: "Awardees", description: "N for Our share.", dataType: "number", editable: true },
        { fieldKey: "marginFraction", label: "Profit markup %", description: "Rate markup.", dataType: "percent", editable: true },
        { fieldKey: "interestRatePa", label: "Rate of Interest (p.a.) %", description: "Finance ROI.", dataType: "percent", editable: true },
        { fieldKey: "mtToM3", label: "MT ↔ m³", description: "Conversion factor.", dataType: "number", editable: true },
      ];
    case "logistics":
      return [
        { fieldKey: "unloadingSites", label: "Unloading sites", description: "Water default + Certification multiplier.", dataType: "number", editable: true },
        { fieldKey: "concessionairePerM3", label: "Concessionaire ₹/m³", description: "Logistics.", dataType: "money", editable: true },
        { fieldKey: "loadingCostMt", label: "Loading ₹/MT", description: "Final rate charges.", dataType: "money", editable: true },
        { fieldKey: "unloadingCostMt", label: "Unloading ₹/MT", description: "Removed from costing (always 0).", dataType: "money", editable: false, formulaCode: "UNLOADING_ZERO" },
      ];
    case "finance":
      return [
        { fieldKey: "abgFraction", label: "ABG %", description: "Only editable ABG input.", dataType: "percent", editable: true },
        { fieldKey: "emdAmount", label: "EMD Amount", description: "Face amount.", dataType: "money", editable: true, formulaCode: "EMD_PCT" },
        { fieldKey: "emdInterest", label: "EMD Interest", description: "Instrument / ROI.", dataType: "money", editable: false, formulaCode: "EMD_INTEREST" },
        { fieldKey: "safetyPercent", label: "Safety Retention %", description: "Amount from monthly × %.", dataType: "percent", editable: true, formulaCode: "SAFETY_AMOUNT" },
        { fieldKey: "safetyInterest", label: "Safety Interest", description: "× execution tenure.", dataType: "money", editable: false, formulaCode: "SAFETY_INTEREST" },
        { fieldKey: "retentionPercent", label: "Retention %", description: "Our share × %.", dataType: "percent", editable: true, formulaCode: "RETENTION_AMOUNT" },
        { fieldKey: "pbgPercent", label: "PBG %", description: "Amount = share×% + half-gap.", dataType: "percent", editable: true, formulaCode: "PBG_AMOUNT" },
        { fieldKey: "pbgInterest", label: "PBG Interest", description: "Instrument all-in.", dataType: "money", editable: false, formulaCode: "PBG_INTEREST" },
        { fieldKey: "receivablesPercent", label: "Receivables %", description: "Monthly × %.", dataType: "percent", editable: true, formulaCode: "RECEIVABLES_AMOUNT" },
        { fieldKey: "payablePercent", label: "Payable %", description: "Monthly × % × recv%.", dataType: "percent", editable: true, formulaCode: "PAYABLE_AMOUNT" },
      ];
    case "otherCosts":
      return [
        { fieldKey: "manpower", label: "Manpower", description: "From Manpower sheet.", dataType: "money", editable: false },
        { fieldKey: "financeCost", label: "Finance Cost", description: "Sum of finance interest.", dataType: "money", editable: false },
        { fieldKey: "liasoning", label: "Liasoning", description: "From Additional Costs.", dataType: "money", editable: false },
        { fieldKey: "insurance", label: "Insurance (@0.1%)", description: "Our share × 0.1%.", dataType: "money", editable: false, formulaCode: "INSURANCE_01" },
        { fieldKey: "siteOffice", label: "Site Office Expenses", description: "Month × tenure.", dataType: "money", editable: true, formulaCode: "OTHER_MONTH_X_TENURE" },
        { fieldKey: "travel", label: "Travel (Site + HO travel)", description: "Month × tenure.", dataType: "money", editable: true, formulaCode: "OTHER_MONTH_X_TENURE" },
        { fieldKey: "waterTanker", label: "Water Tanker", description: "Month editable; total locked.", dataType: "money", editable: true, formulaCode: "OTHER_MONTH_X_TENURE" },
        { fieldKey: "certification", label: "Certification", description: "Month × tenure × sites.", dataType: "money", editable: true, formulaCode: "CERT_MONTH_X_TENURE_X_SITES" },
        { fieldKey: "gemFee", label: "Agreement Execution / GEM fee", description: "Lump-sum total editable.", dataType: "money", editable: true },
        { fieldKey: "unloading", label: "Unloading (Rs/MT)", description: "Not costed.", dataType: "money", editable: false, formulaCode: "UNLOADING_ZERO" },
        { fieldKey: "miscellaneous", label: "Miscellaneous", description: "Spend/month = % of Our share.", dataType: "percent", editable: true, formulaCode: "MISC_PCT_OF_SHARE" },
      ];
    case "manpower":
      return [
        { fieldKey: "employees", label: "# Employees", description: "Editable headcount.", dataType: "number", editable: true },
        { fieldKey: "salaryPerPerson", label: "Salary / person", description: "Editable.", dataType: "money", editable: true },
        { fieldKey: "tenureMonths", label: "Tenure (months)", description: "Follows Execution tenure.", dataType: "number", editable: false },
        { fieldKey: "totalSpend", label: "Total Spend", description: "emp × salary × tenure.", dataType: "money", editable: false },
      ];
    case "liaison":
      return [
        { fieldKey: "ratePerM3", label: "Rate/M3", description: "Editable.", dataType: "money", editable: true },
        { fieldKey: "disposalQty", label: "Disposal qty", description: "Follows Setup total qty.", dataType: "number", editable: false },
        { fieldKey: "totalSpend", label: "Total Spend", description: "Rate × qty → Other Liasoning.", dataType: "money", editable: false },
      ];
    case "final":
      return [
        { fieldKey: "refexRate", label: "Our Refex rate", description: "From rate build-up + markup.", dataType: "money", editable: false },
        { fieldKey: "refexAmount", label: "Our amount", description: "Qty × Refex rate.", dataType: "money", editable: false },
      ];
    default:
      return [];
  }
}

export async function ensureCostingAdminSeeded() {
  const formulas = await query<{ id: string; code: string }>("SELECT id, code FROM `CostingFormula`");
  const byCode = new Map(formulas.map((f) => [String(f.code), String(f.id)]));

  for (const f of FORMULAS) {
    if (byCode.has(f.code)) continue;
    const id = randomUUID().replace(/-/g, "");
    await exec(
      "INSERT INTO `CostingFormula` (`id`,`code`,`name`,`expression`,`description`,`createdAt`,`updatedAt`) VALUES (?,?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))",
      [id, f.code, f.name, f.expression, f.description],
    );
    byCode.set(f.code, id);
  }

  for (const tt of COSTING_TENDER_TYPES) {
    for (const sheet of SHEETS) {
      const existing = await query<{ id: string }>(
        "SELECT id FROM `CostingSheetDef` WHERE `tenderType` = ? AND `sheetKey` = ? LIMIT 1",
        [tt.key, sheet.key],
      );
      let sheetId = existing[0]?.id ? String(existing[0].id) : "";
      if (!sheetId) {
        sheetId = randomUUID().replace(/-/g, "");
        await exec(
          "INSERT INTO `CostingSheetDef` (`id`,`tenderType`,`sheetKey`,`title`,`sortOrder`,`active`,`createdAt`,`updatedAt`) VALUES (?,?,?,?,?,1,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))",
          [sheetId, tt.key, sheet.key, sheet.title, sheet.sortOrder],
        );
      }

      const have = await query<{ fieldKey: string }>("SELECT fieldKey FROM `CostingFieldDef` WHERE `sheetId` = ?", [sheetId]);
      const haveKeys = new Set(have.map((h) => String(h.fieldKey)));
      let order = have.length;
      for (const field of fieldsForSheet(sheet.key)) {
        if (haveKeys.has(field.fieldKey)) continue;
        order += 1;
        const formulaId = field.formulaCode ? byCode.get(field.formulaCode) ?? null : null;
        await exec(
          "INSERT INTO `CostingFieldDef` (`id`,`sheetId`,`fieldKey`,`label`,`description`,`dataType`,`editable`,`formulaId`,`sortOrder`,`active`,`createdAt`,`updatedAt`) VALUES (?,?,?,?,?,?,?,?,?,1,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))",
          [
            randomUUID().replace(/-/g, ""),
            sheetId,
            field.fieldKey,
            field.label,
            field.description,
            field.dataType,
            field.editable ? 1 : 0,
            formulaId,
            order,
          ],
        );
      }
    }
  }
}

export async function listFormulas() {
  await ensureCostingAdminSeeded();
  return query(
    "SELECT id, code, name, expression, description, createdAt, updatedAt FROM `CostingFormula` ORDER BY `name` ASC",
  );
}

export async function upsertFormula(input: {
  id?: string;
  code: string;
  name: string;
  expression: string;
  description?: string;
}) {
  const code = input.code.trim().toUpperCase().replace(/\s+/g, "_");
  if (!code || !input.name.trim() || !input.expression.trim()) {
    throw new Error("code, name and expression are required.");
  }
  if (input.id) {
    await exec(
      "UPDATE `CostingFormula` SET `code`=?, `name`=?, `expression`=?, `description`=?, `updatedAt`=UTC_TIMESTAMP(3) WHERE `id`=?",
      [code, input.name.trim(), input.expression.trim(), input.description?.trim() ?? "", input.id],
    );
    return (await query("SELECT * FROM `CostingFormula` WHERE id = ? LIMIT 1", [input.id]))[0] ?? null;
  }
  const existing = await query<{ id: string }>("SELECT id FROM `CostingFormula` WHERE `code` = ? LIMIT 1", [code]);
  if (existing[0]) {
    await exec(
      "UPDATE `CostingFormula` SET `name`=?, `expression`=?, `description`=?, `updatedAt`=UTC_TIMESTAMP(3) WHERE `id`=?",
      [input.name.trim(), input.expression.trim(), input.description?.trim() ?? "", existing[0].id],
    );
    return (await query("SELECT * FROM `CostingFormula` WHERE id = ? LIMIT 1", [existing[0].id]))[0] ?? null;
  }
  const id = randomUUID().replace(/-/g, "");
  await exec(
    "INSERT INTO `CostingFormula` (`id`,`code`,`name`,`expression`,`description`,`createdAt`,`updatedAt`) VALUES (?,?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))",
    [id, code, input.name.trim(), input.expression.trim(), input.description?.trim() ?? ""],
  );
  return (await query("SELECT * FROM `CostingFormula` WHERE id = ? LIMIT 1", [id]))[0] ?? null;
}

export async function listSheets(tenderType: string) {
  await ensureCostingAdminSeeded();
  return query(
    "SELECT id, tenderType, sheetKey, title, sortOrder, active FROM `CostingSheetDef` WHERE `tenderType` = ? ORDER BY `sortOrder` ASC, `title` ASC",
    [tenderType],
  );
}

export async function listFields(sheetId: string) {
  return query(
    `SELECT f.id, f.sheetId, f.fieldKey, f.label, f.description, f.dataType, f.editable, f.formulaId, f.sortOrder, f.active,
            g.code AS formulaCode, g.name AS formulaName, g.expression AS formulaExpression
     FROM \`CostingFieldDef\` f
     LEFT JOIN \`CostingFormula\` g ON g.id = f.formulaId
     WHERE f.sheetId = ?
     ORDER BY f.sortOrder ASC, f.label ASC`,
    [sheetId],
  );
}

export async function updateField(
  id: string,
  patch: Partial<{
    label: string;
    description: string;
    dataType: string;
    editable: boolean;
    formulaId: string | null;
    active: boolean;
  }>,
) {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.label !== undefined) {
    sets.push("`label`=?");
    params.push(patch.label);
  }
  if (patch.description !== undefined) {
    sets.push("`description`=?");
    params.push(patch.description);
  }
  if (patch.dataType !== undefined) {
    sets.push("`dataType`=?");
    params.push(patch.dataType);
  }
  if (patch.editable !== undefined) {
    sets.push("`editable`=?");
    params.push(patch.editable ? 1 : 0);
  }
  if (patch.formulaId !== undefined) {
    sets.push("`formulaId`=?");
    params.push(patch.formulaId);
  }
  if (patch.active !== undefined) {
    sets.push("`active`=?");
    params.push(patch.active ? 1 : 0);
  }
  if (!sets.length) return (await query("SELECT * FROM `CostingFieldDef` WHERE id = ? LIMIT 1", [id]))[0] ?? null;
  sets.push("`updatedAt`=UTC_TIMESTAMP(3)");
  params.push(id);
  await exec(`UPDATE \`CostingFieldDef\` SET ${sets.join(", ")} WHERE \`id\`=?`, params);
  return (await listFieldsById(id))[0] ?? null;
}

async function listFieldsById(id: string) {
  return query(
    `SELECT f.id, f.sheetId, f.fieldKey, f.label, f.description, f.dataType, f.editable, f.formulaId, f.sortOrder, f.active,
            g.code AS formulaCode, g.name AS formulaName, g.expression AS formulaExpression
     FROM \`CostingFieldDef\` f
     LEFT JOIN \`CostingFormula\` g ON g.id = f.formulaId
     WHERE f.id = ? LIMIT 1`,
    [id],
  );
}

export async function addField(input: {
  sheetId: string;
  fieldKey?: string;
  label: string;
  description?: string;
  dataType?: string;
  editable?: boolean;
  formulaId?: string | null;
}) {
  const label = input.label.trim();
  if (!label) throw new Error("label is required.");
  const fieldKey =
    (input.fieldKey?.trim() ||
      label
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_|_$/g, "")) || `field_${Date.now()}`;
  const maxRows = await query<{ m: number }>("SELECT COALESCE(MAX(sortOrder),0) AS m FROM `CostingFieldDef` WHERE sheetId = ?", [
    input.sheetId,
  ]);
  const sortOrder = Number(maxRows[0]?.m ?? 0) + 1;
  const id = randomUUID().replace(/-/g, "");
  await exec(
    "INSERT INTO `CostingFieldDef` (`id`,`sheetId`,`fieldKey`,`label`,`description`,`dataType`,`editable`,`formulaId`,`sortOrder`,`active`,`createdAt`,`updatedAt`) VALUES (?,?,?,?,?,?,?,?,?,1,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))",
    [
      id,
      input.sheetId,
      fieldKey,
      label,
      input.description?.trim() ?? "",
      input.dataType ?? "text",
      input.editable === false ? 0 : 1,
      input.formulaId ?? null,
      sortOrder,
    ],
  );
  return (await listFieldsById(id))[0] ?? null;
}

/** Interchange / reorder: ordered list of field ids for one sheet. */
export async function reorderFields(sheetId: string, orderedIds: string[]) {
  let i = 0;
  for (const id of orderedIds) {
    i += 1;
    await exec("UPDATE `CostingFieldDef` SET `sortOrder`=?, `updatedAt`=UTC_TIMESTAMP(3) WHERE `id`=? AND `sheetId`=?", [
      i,
      id,
      sheetId,
    ]);
  }
  return listFields(sheetId);
}

export async function swapFieldOrder(sheetId: string, fieldId: string, direction: "up" | "down") {
  const rows = (await listFields(sheetId)) as { id: string; sortOrder: number }[];
  const idx = rows.findIndex((r) => String(r.id) === fieldId);
  if (idx < 0) throw new Error("Field not found.");
  const swapWith = direction === "up" ? idx - 1 : idx + 1;
  if (swapWith < 0 || swapWith >= rows.length) return rows;
  const a = rows[idx]!;
  const b = rows[swapWith]!;
  await exec("UPDATE `CostingFieldDef` SET `sortOrder`=?, `updatedAt`=UTC_TIMESTAMP(3) WHERE `id`=?", [b.sortOrder, a.id]);
  await exec("UPDATE `CostingFieldDef` SET `sortOrder`=?, `updatedAt`=UTC_TIMESTAMP(3) WHERE `id`=?", [a.sortOrder, b.id]);
  return listFields(sheetId);
}


/** Nested pack for Flutter / mobile: tenderType + formulas + sheets with fields. */
export async function getConfigPack(tenderType: string) {
  await ensureCostingAdminSeeded();
  const type = COSTING_TENDER_TYPES.some((t) => t.key === tenderType) ? tenderType : "DISPOSAL";
  const formulas = await listFormulas();
  const sheets = await listSheets(type);
  const nested = [];
  for (const sheet of sheets as { id: string; sheetKey: string; title: string; active?: number | boolean }[]) {
    if (sheet.active === 0 || sheet.active === false) continue;
    const fields = await listFields(String(sheet.id));
    nested.push({
      id: sheet.id,
      sheetKey: sheet.sheetKey,
      title: sheet.title,
      fields,
    });
  }
  return { tenderType: type, formulas, sheets: nested };
}

import { Router, type NextFunction, type Request, type Response } from "express";
import {
  COSTING_TENDER_TYPES,
  addField,
  listFields,
  listFormulas,
  listSheets,
  reorderFields,
  getConfigPack,
  swapFieldOrder,
  updateField,
  upsertFormula,
} from "../services/costing-admin";

/** Additive costing-config API. Admin only. Does not touch tender / EMD / CostingRecord routes. */
export const costingAdminRoutes = Router();

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (req.actor?.role !== "ADMIN") {
    res.status(403).json({ error: "Costing sheet admin is limited to the system administrator." });
    return;
  }
  next();
}

costingAdminRoutes.get("/meta", (_req, res) => {
  res.json({ tenderTypes: COSTING_TENDER_TYPES });
});

/** Flutter + web: full nested config for one tender type (any signed-in user). */
costingAdminRoutes.get("/config", async (req, res) => {
  try {
    const tenderType = String(req.query.tenderType ?? "DISPOSAL");
    res.json(await getConfigPack(tenderType));
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error instanceof Error ? error.message : "Could not load costing config." });
  }
});

costingAdminRoutes.get("/formulas", async (_req, res) => {
  try {
    res.json({ formulas: await listFormulas() });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error instanceof Error ? error.message : "Could not load formulas." });
  }
});

costingAdminRoutes.post("/formulas", requireAdmin, async (req, res) => {
  try {
    const formula = await upsertFormula({
      id: typeof req.body?.id === "string" ? req.body.id : undefined,
      code: String(req.body?.code ?? ""),
      name: String(req.body?.name ?? ""),
      expression: String(req.body?.expression ?? ""),
      description: typeof req.body?.description === "string" ? req.body.description : "",
    });
    res.json({ formula });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "Could not save formula." });
  }
});

costingAdminRoutes.get("/sheets", async (req, res) => {
  try {
    const tenderType = String(req.query.tenderType ?? "DISPOSAL");
    if (!COSTING_TENDER_TYPES.some((t) => t.key === tenderType)) {
      res.status(400).json({ error: "Unknown tender type." });
      return;
    }
    res.json({ tenderType, sheets: await listSheets(tenderType) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error instanceof Error ? error.message : "Could not load sheets." });
  }
});

costingAdminRoutes.get("/sheets/:sheetId/fields", async (req, res) => {
  try {
    res.json({ fields: await listFields(req.params.sheetId) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error instanceof Error ? error.message : "Could not load fields." });
  }
});

costingAdminRoutes.post("/sheets/:sheetId/fields", requireAdmin, async (req, res) => {
  try {
    const field = await addField({
      sheetId: req.params.sheetId,
      fieldKey: typeof req.body?.fieldKey === "string" ? req.body.fieldKey : undefined,
      label: String(req.body?.label ?? ""),
      description: typeof req.body?.description === "string" ? req.body.description : "",
      dataType: typeof req.body?.dataType === "string" ? req.body.dataType : "text",
      editable: req.body?.editable !== false && req.body?.editable !== 0 && req.body?.editable !== "0",
      formulaId: req.body?.formulaId === null || req.body?.formulaId === "" ? null : (req.body?.formulaId as string | undefined) ?? null,
    });
    res.json({ field });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "Could not add field." });
  }
});

costingAdminRoutes.patch("/fields/:id", requireAdmin, async (req, res) => {
  try {
    const patch: Parameters<typeof updateField>[1] = {};
    if (typeof req.body?.label === "string") patch.label = req.body.label;
    if (typeof req.body?.description === "string") patch.description = req.body.description;
    if (typeof req.body?.dataType === "string") patch.dataType = req.body.dataType;
    if (typeof req.body?.editable === "boolean") patch.editable = req.body.editable;
    if (req.body?.editable === 0 || req.body?.editable === 1) patch.editable = Boolean(req.body.editable);
    if ("formulaId" in (req.body ?? {})) {
      patch.formulaId = req.body.formulaId === null || req.body.formulaId === "" ? null : String(req.body.formulaId);
    }
    if (typeof req.body?.active === "boolean") patch.active = req.body.active;
    const field = await updateField(req.params.id, patch);
    res.json({ field });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "Could not update field." });
  }
});

costingAdminRoutes.post("/sheets/:sheetId/fields/reorder", requireAdmin, async (req, res) => {
  try {
    const orderedIds = Array.isArray(req.body?.orderedIds) ? req.body.orderedIds.map(String) : [];
    if (!orderedIds.length) {
      res.status(400).json({ error: "orderedIds is required." });
      return;
    }
    res.json({ fields: await reorderFields(req.params.sheetId, orderedIds) });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "Could not reorder fields." });
  }
});

costingAdminRoutes.post("/sheets/:sheetId/fields/:fieldId/move", requireAdmin, async (req, res) => {
  try {
    const direction = req.body?.direction === "down" ? "down" : "up";
    res.json({ fields: await swapFieldOrder(req.params.sheetId, req.params.fieldId, direction) });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "Could not move field." });
  }
});

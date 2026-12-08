import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ApiError, apiGet, apiJson } from "@client/api/client";
import { useActor } from "@client/api/session";
import { LoadFailed, Loading } from "@client/components/base/loading";

type TenderType = { key: string; label: string };
type Formula = { id: string; code: string; name: string; expression: string; description: string };
type Sheet = { id: string; tenderType: string; sheetKey: string; title: string; sortOrder: number; active: boolean | number };
type Field = {
  id: string;
  sheetId: string;
  fieldKey: string;
  label: string;
  description: string;
  dataType: string;
  editable: boolean | number;
  formulaId: string | null;
  formulaCode?: string | null;
  formulaName?: string | null;
  formulaExpression?: string | null;
  sortOrder: number;
  active: boolean | number;
};

type Tab = "sheets" | "formulas";

function asBool(value: boolean | number | undefined) {
  return value === true || value === 1;
}

export default function CostingAdminPage() {
  const actor = useActor();
  const [tab, setTab] = useState<Tab>("sheets");
  const [tenderTypes, setTenderTypes] = useState<TenderType[]>([]);
  const [tenderType, setTenderType] = useState("DISPOSAL");
  const [sheets, setSheets] = useState<Sheet[]>([]);
  const [sheetId, setSheetId] = useState("");
  const [fields, setFields] = useState<Field[]>([]);
  const [formulas, setFormulas] = useState<Formula[]>([]);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [newLabel, setNewLabel] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [formulaForm, setFormulaForm] = useState({ code: "", name: "", expression: "", description: "" });

  const loadMeta = useCallback(async () => {
    const meta = await apiGet<{ tenderTypes: TenderType[] }>("/costing-admin/meta");
    setTenderTypes(meta.tenderTypes);
  }, []);

  const loadFormulas = useCallback(async () => {
    const data = await apiGet<{ formulas: Formula[] }>("/costing-admin/formulas");
    setFormulas(data.formulas);
  }, []);

  const loadSheets = useCallback(async (type: string) => {
    const data = await apiGet<{ sheets: Sheet[] }>(`/costing-admin/sheets?tenderType=${encodeURIComponent(type)}`);
    setSheets(data.sheets);
    setSheetId((prev) => (data.sheets.some((s) => s.id === prev) ? prev : data.sheets[0]?.id ?? ""));
  }, []);

  const loadFields = useCallback(async (id: string) => {
    if (!id) {
      setFields([]);
      return;
    }
    const data = await apiGet<{ fields: Field[] }>(`/costing-admin/sheets/${encodeURIComponent(id)}/fields`);
    setFields(data.fields);
  }, []);

  const refresh = useCallback(async () => {
    setError(null);
    try {
      await loadMeta();
      await loadFormulas();
      await loadSheets(tenderType);
    } catch (err) {
      setError(err instanceof Error ? err : new Error("Could not load costing admin."));
    }
  }, [loadFormulas, loadMeta, loadSheets, tenderType]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    void loadFields(sheetId).catch((err) => setError(err instanceof Error ? err : new Error("Could not load fields.")));
  }, [loadFields, sheetId]);

  if (actor.role !== "ADMIN") {
    return <p className="panel">Costing sheet admin is limited to the system administrator.</p>;
  }

  async function run(work: () => Promise<void>, ok = "Saved.") {
    setBusy(true);
    setNotice("");
    setError(null);
    try {
      await work();
      setNotice(ok);
    } catch (err) {
      setError(err instanceof ApiError ? err : err instanceof Error ? err : new Error("Request failed."));
    } finally {
      setBusy(false);
    }
  }

  async function saveField(field: Field, patch: Partial<Field>) {
    await run(async () => {
      await apiJson(`/costing-admin/fields/${encodeURIComponent(field.id)}`, "PATCH", {
        label: patch.label ?? field.label,
        description: patch.description ?? field.description,
        dataType: patch.dataType ?? field.dataType,
        editable: patch.editable !== undefined ? asBool(patch.editable) : asBool(field.editable),
        formulaId: patch.formulaId !== undefined ? patch.formulaId : field.formulaId,
        active: patch.active !== undefined ? asBool(patch.active) : asBool(field.active),
      });
      await loadFields(sheetId);
      await loadFormulas();
    });
  }

  async function moveField(fieldId: string, direction: "up" | "down") {
    await run(async () => {
      const data = await apiJson<{ fields: Field[] }>(
        `/costing-admin/sheets/${encodeURIComponent(sheetId)}/fields/${encodeURIComponent(fieldId)}/move`,
        "POST",
        { direction },
      );
      setFields(data.fields);
    }, "Row order updated.");
  }

  async function addRow() {
    if (!newLabel.trim() || !sheetId) return;
    await run(async () => {
      await apiJson(`/costing-admin/sheets/${encodeURIComponent(sheetId)}/fields`, "POST", {
        label: newLabel.trim(),
        description: newDescription.trim(),
        editable: true,
      });
      setNewLabel("");
      setNewDescription("");
      await loadFields(sheetId);
    }, "Field added.");
  }

  async function saveFormula() {
    if (!formulaForm.code.trim() || !formulaForm.name.trim() || !formulaForm.expression.trim()) return;
    await run(async () => {
      await apiJson("/costing-admin/formulas", "POST", formulaForm);
      setFormulaForm({ code: "", name: "", expression: "", description: "" });
      await loadFormulas();
      if (sheetId) await loadFields(sheetId);
    }, "Formula saved.");
  }

  if (error && !sheets.length && !formulas.length) {
    return <LoadFailed error={error} retry={() => void refresh()} />;
  }
  if (!tenderTypes.length && !error) return <Loading />;

  return (
    <>
      <header className="page-head">
        <div>
          <h1>Costing sheets</h1>
          <p>
            Configure SIPAT-style sheets per tender type. Additive DB tables only — does not change live tender, EMD, or{" "}
            <code>CostingRecord</code> data. Flutter still uses local workbook rules until wired.
          </p>
        </div>
        <Link className="btn secondary" to="/admin">
          ← Administration
        </Link>
      </header>

      {notice ? <p className="banner good">{notice}</p> : null}
      {error ? <p className="banner bad">{error.message}</p> : null}

      <div className="panel" style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap" }}>
        <button type="button" className={tab === "sheets" ? "btn" : "btn secondary"} onClick={() => setTab("sheets")} disabled={busy}>
          Sheets &amp; fields
        </button>
        <button type="button" className={tab === "formulas" ? "btn" : "btn secondary"} onClick={() => setTab("formulas")} disabled={busy}>
          Formulas
        </button>
      </div>

      {tab === "formulas" ? (
        <section className="panel">
          <h2>Formulas catalogue</h2>
          <p className="muted">Each calculated field can point at one formula so you can see which expression drives which row.</p>
          <div className="form-grid" style={{ marginBottom: "1.25rem" }}>
            <label>
              Code
              <input value={formulaForm.code} onChange={(e) => setFormulaForm((f) => ({ ...f, code: e.target.value }))} placeholder="PBG_AMOUNT" />
            </label>
            <label>
              Name
              <input value={formulaForm.name} onChange={(e) => setFormulaForm((f) => ({ ...f, name: e.target.value }))} placeholder="PBG amount" />
            </label>
            <label className="wide">
              Expression
              <input
                value={formulaForm.expression}
                onChange={(e) => setFormulaForm((f) => ({ ...f, expression: e.target.value }))}
                placeholder="Our share × PBG% + ABG half-gap"
              />
            </label>
            <label className="wide">
              Description
              <textarea
                rows={2}
                value={formulaForm.description}
                onChange={(e) => setFormulaForm((f) => ({ ...f, description: e.target.value }))}
                placeholder="Free-text notes for finance / ops"
              />
            </label>
            <button className="btn" type="button" disabled={busy} onClick={() => void saveFormula()}>
              Add / update formula
            </button>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Code</th>
                  <th>Name</th>
                  <th>Expression</th>
                  <th>Description</th>
                </tr>
              </thead>
              <tbody>
                {formulas.map((f) => (
                  <tr key={f.id}>
                    <td>
                      <code>{f.code}</code>
                    </td>
                    <td>{f.name}</td>
                    <td>{f.expression}</td>
                    <td className="muted">{f.description}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : (
        <>
          <section className="panel form-grid">
            <label>
              Tender type
              <select
                value={tenderType}
                disabled={busy}
                onChange={(e) => {
                  setTenderType(e.target.value);
                  setSheetId("");
                }}
              >
                {tenderTypes.map((t) => (
                  <option key={t.key} value={t.key}>
                    {t.label}
                  </option>
                ))}
              </select>
            </label>
            <p className="wide muted">Sheets below follow this type. Disposal Location and Rate Contract are seeded separately with the same starter layout.</p>
          </section>

          <section className="panel">
            <h2>Sheets</h2>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem" }}>
              {sheets.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className={s.id === sheetId ? "btn" : "btn secondary"}
                  disabled={busy}
                  onClick={() => setSheetId(s.id)}
                >
                  {s.title}
                </button>
              ))}
            </div>
          </section>

          <section className="panel">
            <h2>Fields</h2>
            <p className="muted">Toggle editable, attach a formula, edit the free-text description, and interchange rows with ↑ / ↓.</p>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th style={{ width: "4rem" }}>Order</th>
                    <th>Label</th>
                    <th>Key</th>
                    <th>Editable</th>
                    <th>Formula</th>
                    <th>Description</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {fields.map((field, index) => (
                    <tr key={field.id}>
                      <td>
                        <div style={{ display: "flex", gap: "0.25rem" }}>
                          <button type="button" className="btn secondary" disabled={busy || index === 0} onClick={() => void moveField(field.id, "up")} title="Move up">
                            ↑
                          </button>
                          <button
                            type="button"
                            className="btn secondary"
                            disabled={busy || index === fields.length - 1}
                            onClick={() => void moveField(field.id, "down")}
                            title="Move down"
                          >
                            ↓
                          </button>
                        </div>
                      </td>
                      <td>
                        <input
                          defaultValue={field.label}
                          key={`${field.id}-label-${field.label}`}
                          onBlur={(e) => {
                            if (e.target.value !== field.label) void saveField(field, { label: e.target.value });
                          }}
                        />
                      </td>
                      <td>
                        <code>{field.fieldKey}</code>
                      </td>
                      <td>
                        <label className="check">
                          <input
                            type="checkbox"
                            checked={asBool(field.editable)}
                            disabled={busy}
                            onChange={(e) => void saveField(field, { editable: e.target.checked })}
                          />
                          Editable
                        </label>
                      </td>
                      <td>
                        <select
                          value={field.formulaId ?? ""}
                          disabled={busy}
                          onChange={(e) => void saveField(field, { formulaId: e.target.value || null })}
                        >
                          <option value="">— none —</option>
                          {formulas.map((f) => (
                            <option key={f.id} value={f.id}>
                              {f.code} — {f.name}
                            </option>
                          ))}
                        </select>
                        {field.formulaExpression ? <div className="muted" style={{ marginTop: "0.35rem", fontSize: "0.85em" }}>{field.formulaExpression}</div> : null}
                      </td>
                      <td>
                        <textarea
                          rows={2}
                          defaultValue={field.description}
                          key={`${field.id}-desc-${field.description}`}
                          onBlur={(e) => {
                            if (e.target.value !== field.description) void saveField(field, { description: e.target.value });
                          }}
                        />
                      </td>
                      <td>
                        <button
                          type="button"
                          className="btn secondary"
                          disabled={busy}
                          onClick={() => void saveField(field, { active: !asBool(field.active) })}
                        >
                          {asBool(field.active) ? "Hide" : "Show"}
                        </button>
                      </td>
                    </tr>
                  ))}
                  {!fields.length ? (
                    <tr>
                      <td colSpan={7} className="muted">
                        No fields on this sheet yet.
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>

            <div className="form-grid" style={{ marginTop: "1rem" }}>
              <label>
                New field label
                <input value={newLabel} onChange={(e) => setNewLabel(e.target.value)} placeholder="e.g. Site contingency" />
              </label>
              <label className="wide">
                Description (free lines)
                <input value={newDescription} onChange={(e) => setNewDescription(e.target.value)} placeholder="Short note shown with the field" />
              </label>
              <button className="btn" type="button" disabled={busy || !newLabel.trim() || !sheetId} onClick={() => void addRow()}>
                Add field
              </button>
            </div>
          </section>
        </>
      )}
    </>
  );
}

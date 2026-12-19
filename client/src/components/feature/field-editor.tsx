import { useActionState, useState } from "react";
import { useNavigate } from "react-router-dom";
import { NOT_FOUND, type FieldDef } from "@client/lib/fields";
import { updateFieldsAction } from "@client/api/actions";
import type { ActionState } from "@client/api/action-state";
import { Submit } from "@client/components/base/submit";
import { confetti, fxToast } from "./fx";

export type EditorField = FieldDef & {
  value: string;
  extracted: string;
  status: string;
  confidence: number | null;
  page: string;
  conflict: string;
};

const GROUPS = [
  [1, 6, "Identity"],
  [7, 10, "Dates"],
  [11, 16, "Commercial"],
  [17, 20, "Submission"],
  [21, 30, "Qualification"],
  [31, 46, "Contract conditions"],
] as const;

const ATTENTION = ["MISSING", "LOW_CONFIDENCE", "CONFLICT"];
const PLACEHOLDER: Partial<Record<string, string>> = {
  datetime: "DD/MM/YYYY HH:MM",
  money: "Amount in rupees, e.g. 2500000",
  integer: "Number",
  text: "Leave blank if not in the document",
};
function choiceOptions(field: EditorField, value: string) {
  if (!field.options) return null;
  const options = [...field.options, NOT_FOUND];
  const trimmed = value.trim();
  if (!trimmed) return { options, selected: "" };
  const match = options.find((option) => option.toLowerCase() === trimmed.toLowerCase());
  if (match) return { options, selected: match };
  return { options: [trimmed, ...options], selected: trimmed };
}

const STATUS_TONE: Record<string, string> = {
  VALIDATED: "good",
  EXTRACTED: "info",
  NOT_FOUND: "neutral",
  MISSING: "warn",
  LOW_CONFIDENCE: "warn",
  CONFLICT: "bad",
};

export function FieldEditor({
  tenderId,
  fields,
  locked,
  validationTaskId = null,
  justUploaded = false,
  onSaved,
}: {
  tenderId: string;
  fields: EditorField[];
  locked: boolean;
  /** Set when the viewer holds the open validation task: the form then offers "Save & send for review". */
  validationTaskId?: string | null;
  justUploaded?: boolean;
  onSaved?: () => void;
}) {
  const navigate = useNavigate();
  const [state, action] = useActionState(async (previous: ActionState, formData: FormData) => {
    const result = await updateFieldsAction(previous, formData);
    if (result?.ok && formData.get("intent") === "validate") {
      fxToast(result.ok);
      confetti(document.querySelector(".verify-hero") ?? document.body, 50);
      navigate(`/tenders/${tenderId}?tab=overview`);
    } else if (result?.ok) {
      fxToast(result.ok);
      onSaved?.();
    } else if (result?.error) {
      fxToast(result.error, "error");
    }
    return result;
  }, null as ActionState);
  const [confirmed, setConfirmed] = useState(false);
  const [picked, setPicked] = useState<Record<string, string>>({});
  const count = (statuses: string[]) => fields.filter((field) => statuses.includes(field.status)).length;
  const attention = count(ATTENTION);
  const read = count(["EXTRACTED", "LOW_CONFIDENCE", "VALIDATED"]);
  const conflicts = count(["CONFLICT"]);
  return (
    <form action={action} className="stack">
      <input type="hidden" name="tenderId" value={tenderId} />
      {validationTaskId ? <input type="hidden" name="taskId" value={validationTaskId} /> : null}
      {validationTaskId ? (
        <section className="verify-hero">
          <span className="verify-badge" aria-hidden>
            {conflicts ? "!" : "✓"}
          </span>
          <div>
            <h2>{justUploaded ? "Document read. Please verify." : "Verify the extracted data"}</h2>
            <p>
              We read <b>{read} of {fields.length}</b> fields from the document.{" "}
              {attention
                ? `${attention} need a look. Every field stays on this page so you can correct any of them. Leave a blank if the notice doesn't say.`
                : "Nothing is flagged. Give it a quick look and send it for review."}
            </p>
            <div className="verify-meter" aria-hidden>
              <i style={{ width: `${Math.round((read / fields.length) * 100)}%` }} />
            </div>
          </div>
        </section>
      ) : null}
      {locked ? (
        <p className="banner neutral">
          You can view these fields. After data validation is submitted and the step moves, the bid submitter can edit all 44 fields, as can the Tender Coordinator, a reviewer, an administrator, or the person who has the current stage. Closed tenders keep their recorded values.
        </p>
      ) : null}
      <section className="panel field-summary">
        <div className="chips">
          <span className="pill good">{count(["VALIDATED"])} validated</span>
          <span className="pill info">{count(["EXTRACTED"])} extracted</span>
          <span className="pill warn">{count(["MISSING", "LOW_CONFIDENCE"])} missing or unsure</span>
          <span className="pill bad">{count(["CONFLICT"])} conflicting</span>
          <span className="pill">{count(["NOT_FOUND"])} not in document</span>
        </div>
      </section>
      {GROUPS.map(([from, to, title]) => {
        const group = fields.filter((field) => (field.key !== "tender_category" && field.no >= from && field.no <= to) || (title === "Identity" && field.key === "tender_category"));
        if (title === "Identity") group.sort((a, b) => (a.key === "tender_category" ? -1 : b.key === "tender_category" ? 1 : a.no - b.no));
        return (
        <section key={title} className="panel" hidden={!group.length}>
          <header className="panel-head">
            <h2>{title}</h2>
            <span className="muted">
              Fields {from}–{to}
            </span>
          </header>
          <div className="fields">
            {group
              .map((field) => {
                const current = picked[field.key] ?? field.value;
                const choice = choiceOptions(field, current);
                const showExtracted =
                  Boolean(field.extracted && field.extracted !== current) &&
                  !(field.key === "emd_form" && current.trim() && !/^bank guarantee\b/i.test(current) && /bank guarantee/i.test(field.extracted));
                return (
                  <label key={field.key} className={`field ${field.status === "CONFLICT" ? "conflict" : ""}`}>
                    <span className="field-label">
                      <span>
                        {field.key === "tender_category" ? field.label : `${field.no}. ${field.label}`}
                        {field.critical ? <em> Critical</em> : null}
                      </span>
                      <span className="mini">
                        <span className={`pill ${STATUS_TONE[field.status] ?? ""}`}>{field.status.replaceAll("_", " ").toLowerCase()}</span>
                        {field.confidence ? ` ${Math.round(field.confidence * 100)}%` : ""}
                        {field.page ? ` · p.${field.page}` : ""}
                      </span>
                    </span>
                    {field.conflict ? <small className="conflict-note">Conflicting values: {field.conflict}</small> : null}
                    {showExtracted ? <small>Extracted: {field.extracted}</small> : null}
                    {choice ? (
                      <select
                        key={`${field.key}:${field.value}`}
                        name={`field_${field.key}`}
                        defaultValue={choice.selected}
                        disabled={locked}
                        onChange={(event) => setPicked((prev) => ({ ...prev, [field.key]: event.target.value }))}
                      >
                        <option value="">Select</option>
                        {choice.options.map((option) => (
                          <option key={option} value={option}>
                            {option}
                          </option>
                        ))}
                      </select>
                    ) : field.type === "long" ? (
                      <textarea key={`${field.key}:${field.value}`} name={`field_${field.key}`} defaultValue={field.value} rows={3} disabled={locked} />
                    ) : (
                      <input
                        key={`${field.key}:${field.value}`}
                        name={`field_${field.key}`}
                        defaultValue={field.value}
                        disabled={locked}
                        placeholder={PLACEHOLDER[field.type]}
                      />
                    )}
                    {field.type === "datetime" && !locked ? <small className="muted">Format DD/MM/YYYY HH:MM, 24-hour, e.g. 18/12/2026 15:00</small> : null}
                  </label>
                );
              })}
          </div>
        </section>
        );
      })}
      {locked ? null : validationTaskId ? (
        <div className="sticky-save verify-bar">
          {conflicts ? (
            <span className="text-bad verify-note">
              Check the {conflicts} conflicting field{conflicts === 1 ? "" : "s"} (red). The value shown is what gets sent.
            </span>
          ) : null}
          <label className="check">
            <input type="checkbox" name="confirmed" value="yes" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
            I have checked these fields against the notice
          </label>
          <span className="actions">
            <Submit variant="ghost" name="intent" value="save">
              Save for later
            </Submit>
            <button className="btn" name="intent" value="validate" disabled={!confirmed}>
              ✓ Save &amp; send for review
            </button>
          </span>
        </div>
      ) : (
        <div className="sticky-save">
          <span className="muted">Changes are kept in the audit trail with your name.</span>
          <Submit>Save corrections</Submit>
        </div>
      )}
    </form>
  );
}

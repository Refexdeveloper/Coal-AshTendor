import { useActionState, useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ROLES, STAGE, STAGE_HELP, TASK } from "@client/lib/labels";
import type { ActionState } from "@client/api/action-state";
import { BidWizard, DeptReview, RelevanceReview } from "./review-forms";
import { AmountInput, BoundForm, FilePick, type TaskContext } from "./task-kit";
import { Status } from "@client/components/base/pill";
import { Submit } from "@client/components/base/submit";
import { documentUrl } from "@client/api/client";
import { taskAction } from "@client/api/actions";
import { BgRequestFields, parseBgRequest } from "./bg-request";
import { fxToast } from "./fx";

const CHOICE: Record<string, string> = {
  "Bank Guarantee": "BG",
  "ISB / Surety Bond": "ISB",
  Exemption: "EXEMPTION",
  "Demand Draft": "DD",
  "NEFT/RTGS": "ONLINE",
  "Online Payment": "ONLINE",
  Other: "OTHER",
  "Other instrument": "OTHER",
};

export type WorkTask = {
  id: string;
  stage: string;
  title: string;
  status: string;
  mine: boolean;
  late: boolean;
  due: string;
  remaining: string;
  comments: string;
  assignees: string;
  assigneeIds: string[];
};

type EmdDraft = {
  amount: string;
  stampAmount: string;
  beneficiary: string;
  referenceNumber: string;
  exemptionBasis: string;
  notes: string;
  authorityNote: string;
  submitted: boolean;
  bgRequest: string;
  preparationStatus: string;
};

const FIRST_STEP = new Set(["DATA_VALIDATION", "OCR_EXCEPTION"]);

function StepPopup({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return createPortal(
    <div className="step-pop" role="presentation" onClick={onClose}>
      <div className="step-pop-card" role="dialog" aria-modal="true" aria-label={title} onClick={(event) => event.stopPropagation()}>
        <header>
          <h3>{title}</h3>
          <button type="button" className="step-pop-x" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>
        {children}
      </div>
    </div>,
    document.body,
  );
}

function SendBack({ tenderId, taskId }: { tenderId: string; taskId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="btn ghost" onClick={() => setOpen(true)}>
        ↺ Send back
      </button>
      {open ? (
        <StepPopup title="Send back" onClose={() => setOpen(false)}>
          <BoundForm>
            <p className="muted wide">This step goes to the previous owner. The remark is included in the email.</p>
            <input type="hidden" name="tenderId" value={tenderId} />
            <input type="hidden" name="taskId" value={taskId} />
            <label className="wide">
              Remark
              <textarea name="notes" rows={4} required minLength={3} placeholder="Why this step is being sent back" autoFocus />
            </label>
            <span className="step-pop-actions wide">
              <button type="button" className="btn ghost" onClick={() => setOpen(false)}>
                Cancel
              </button>
              <Submit name="intent" value="send-back">
                Send back
              </Submit>
            </span>
          </BoundForm>
        </StepPopup>
      ) : null}
    </>
  );
}

/**
 * On "Not Bid — Deadline Missed": say whether the team participated (reopen steps + upload)
 * or did not (close every step). Rejected tenders show Participated first, then Re-participated.
 */
export function DeadlineMissPanel({
  tenderId,
  mode = "missed",
}: {
  tenderId: string;
  mode?: "missed" | "rejected" | "again";
}) {
  const again = mode === "again";
  const rejected = mode === "rejected";
  const [state, action] = useActionState(async (_previous: ActionState | null, formData: FormData) => {
    const result = await taskAction(null, formData);
    if (result?.ok) {
      const intent = String(formData.get("intent") || "");
      fxToast(
        intent === "deadline-not-participated"
          ? "Not participated — this tender’s steps are closed."
          : intent === "deadline-reparticipated"
            ? "Re-participated — steps reopened. Each owner can upload on their step."
            : "Participated — steps reopened. Each owner can upload on their step.",
      );
      window.setTimeout(() => window.location.reload(), 400);
    }
    return result;
  }, null as ActionState | null);
  return (
    <section className="panel deadline-miss-panel">
      <header className="panel-head">
        <div>
          <h2>{again ? "Re-participate" : rejected ? "Rejected tender" : "Bid deadline missed"}</h2>
          <p className="muted">
            {again
              ? "This tender was closed earlier. Re-participate to open the steps again."
              : rejected
                ? "This tender was rejected. Participate to open it again so each step owner can continue."
                : "Did Coal & Ash participate on the portal before the deadline?"}
          </p>
        </div>
      </header>
      <div className="deadline-miss-actions">
        <form action={action} className="form-grid deadline-miss-form">
          <input type="hidden" name="tenderId" value={tenderId} />
          <label className="wide">
            Note (optional)
            <textarea
              name="notes"
              rows={2}
              placeholder={again || rejected ? "Why this tender is being opened again" : "Portal reference, why it was marked missed, or why you are not bidding"}
            />
          </label>
          {state?.error ? <p className="banner bad wide">{state.error}</p> : null}
          <div className="actions wide">
            {again ? (
              <Submit name="intent" value="deadline-reparticipated">
                Re-participated — reopen steps &amp; upload
              </Submit>
            ) : (
              <Submit name="intent" value="deadline-participated">
                Participated — reopen steps &amp; upload
              </Submit>
            )}
            {mode === "missed" ? (
              <Submit name="intent" value="deadline-not-participated" variant="ghost">
                Not participated — close all steps
              </Submit>
            ) : null}
          </div>
          <p className="muted wide">
            {again ? (
              <>
                <b>Re-participated</b> opens the tender again so each step owner can continue and upload on their step.
              </>
            ) : (
              <>
                <b>Participated</b> opens the tender again so each step owner can continue and upload on their step.
                {mode === "missed" ? (
                  <>
                    {" "}
                    <b>Not participated</b> closes every open step for this tender.
                  </>
                ) : null}
              </>
            )}
          </p>
        </form>
      </div>
    </section>
  );
}

/**
 * Administrator only: send the whole tender back to any step it has already been through. Later open steps close,
 * the chosen step reopens for its last owner with the remark, and a closed tender opens again.
 */
export function AdminSendBack({ tenderId, stages, current, closed }: { tenderId: string; stages: string[]; current: string[]; closed: boolean }) {
  const [open, setOpen] = useState(false);
  const choices = stages.filter((stage) => STAGE[stage]);
  if (!choices.length) return null;
  return (
    <>
      <button type="button" className="btn ghost admin-sendback-btn" onClick={() => setOpen(true)}>
        ↺ Send back to an earlier step
      </button>
      {open ? (
        <StepPopup title="Send back to an earlier step" onClose={() => setOpen(false)}>
          <BoundForm>
            <p className="muted wide">
              The chosen step opens again for the person who last did it, with your remark by email. Open steps after it are closed as returned
              {closed ? ", and this closed tender is opened again" : ""}. The change is kept in the history.
            </p>
            <input type="hidden" name="tenderId" value={tenderId} />
            <label className="wide">
              Send back to
              <select name="stage" required defaultValue="">
                <option value="" disabled>
                  Choose a step
                </option>
                {choices.map((stage) => (
                  <option key={stage} value={stage}>
                    {STAGE[stage]}
                    {current.includes(stage) ? " (open now)" : ""}
                  </option>
                ))}
              </select>
            </label>
            <label className="wide">
              Remark
              <textarea name="notes" rows={4} required minLength={3} placeholder="Why the tender is going back to this step" />
            </label>
            <span className="step-pop-actions wide">
              <button type="button" className="btn ghost" onClick={() => setOpen(false)}>
                Cancel
              </button>
              <Submit name="intent" value="admin-send-back">
                Send back
              </Submit>
            </span>
          </BoundForm>
        </StepPopup>
      ) : null}
    </>
  );
}

export function TaskCards({
  tenderId,
  tasks,
  emd,
  canAuthorize,
  bgRequiresBoth,
  canSendBack = false,
  canAssign = false,
  canAct = false,
  users = [],
  salesAssignPeople = [],
  ctx,
}: {
  tenderId: string;
  tasks: WorkTask[];
  emd: EmdDraft | null;
  canAuthorize: boolean;
  bgRequiresBoth: boolean;
  canSendBack?: boolean;
  canAssign?: boolean;
  /** Administrator can fill and change any open step, not only one assigned to them. */
  canAct?: boolean;
  users?: { id: string; name: string; email?: string; role: string; active?: boolean }[];
  /** Server list for Relevance sales owner (Sales + Vishesh + Harshvardhan). */
  salesAssignPeople?: { id: string; name: string; email?: string; role?: string }[];
  ctx: TaskContext;
}) {
  if (!tasks.length) return <p className="panel empty">No open tasks on this tender.</p>;
  return (
    <div className="stack">
      {tasks.map((task, index) => (
        <article id={`task-${task.id}`} key={task.id} className={`panel task ${task.mine ? "mine" : ""}`} style={{ "--r": index } as CSSProperties}>
          <header className="panel-head">
            <div>
              <div className="chips">
                {task.mine ? <span className="pill info">Your action</span> : null}
                <Status map={TASK} value={task.status} />
                {task.late ? <span className="pill bad">Overdue</span> : null}
              </div>
              <h2 className="task-title">{task.title}</h2>
              <p className="muted">
                {task.assignees}
                {task.due && task.due !== "—" ? ` · due ${task.due}` : ""} {task.remaining}
              </p>
            </div>
          </header>
          {STAGE_HELP[task.stage] ? <p className="task-help">{STAGE_HELP[task.stage]}</p> : null}
          {task.comments ? (
            <p className="task-note">
              <b>Latest note:</b> {task.comments}
            </p>
          ) : null}
          {task.mine || canAct ? (
            <TaskForm
              task={task}
              tenderId={tenderId}
              emd={emd}
              canAuthorize={canAuthorize}
              bgRequiresBoth={bgRequiresBoth}
              ctx={ctx}
              users={users}
              salesAssignPeople={salesAssignPeople}
            />
          ) : (
            <p className="muted">Waiting on {task.assignees}.</p>
          )}
          {canAssign || task.mine || ((task.mine || canSendBack) && !FIRST_STEP.has(task.stage)) ? (
            <div className="task-actions">
              {canAssign || task.mine ? (
                <AssignStep tenderId={tenderId} taskId={task.id} users={users} assigneeIds={task.assigneeIds} />
              ) : null}
              {task.mine || canSendBack ? (FIRST_STEP.has(task.stage) ? null : <SendBack tenderId={tenderId} taskId={task.id} />) : null}
            </div>
          ) : null}
        </article>
      ))}
    </div>
  );
}

export function ManagePanel({
  tenderId,
  users,
  submitterId,
  salesOwnerId = null,
  relevanceApproved = false,
  admin = false,
  businessLine,
  bidSubmitted,
}: {
  tenderId: string;
  users: { id: string; name: string; role: string }[];
  submitterId: string | null;
  salesOwnerId?: string | null;
  relevanceApproved?: boolean;
  admin?: boolean;
  businessLine: string;
  bidSubmitted: boolean;
}) {
  const current = users.find((user) => user.id === submitterId);
  const sales = users.find((user) => user.id === salesOwnerId);
  return (
    <details className="panel manage">
      <summary>
        <span>
          <strong>Manage this tender</strong>
          <small>{businessLine === "COAL" ? "Coal" : "Ash"} team · bid submitter{current ? `: ${current.name}` : " not assigned"}{sales ? ` · sales: ${sales.name}` : ""} · close without bidding{bidSubmitted ? " · record outcome" : ""}</small>
        </span>
      </summary>
      <div className="split-2">
        <LineForm tenderId={tenderId} businessLine={businessLine} />
        <AssignForm tenderId={tenderId} users={users} submitterId={submitterId} />
        {admin && relevanceApproved ? <SalesOwnerForm tenderId={tenderId} users={users} salesOwnerId={salesOwnerId} /> : null}
        {bidSubmitted ? <OutcomeForm tenderId={tenderId} /> : <CloseForm tenderId={tenderId} />}
        {bidSubmitted ? <CloseForm tenderId={tenderId} /> : null}
      </div>
    </details>
  );
}

function SalesOwnerForm({ tenderId, users, salesOwnerId }: { tenderId: string; users: { id: string; name: string; role: string }[]; salesOwnerId: string | null }) {
  const people = users.slice().sort((a, b) => a.name.localeCompare(b.name));
  return (
    <BoundForm>
      <h3 className="wide">Sales input</h3>
      <p className="muted wide">Relevance is already approved. Choose who provides the sales values. Any person can be selected.</p>
      <input type="hidden" name="tenderId" value={tenderId} />
      <label className="wide">
        Sales person
        <select name="salesOwnerId" defaultValue={salesOwnerId ?? ""} required>
          <option value="">Choose a person</option>
          {people.map((user) => (
            <option key={user.id} value={user.id}>
              {user.name} · {ROLES[user.role] ?? user.role}
            </option>
          ))}
        </select>
      </label>
      <Submit name="intent" value="set-sales-owner">
        Save sales person
      </Submit>
    </BoundForm>
  );
}

function EmdFileList({ tenderId, taskId, docs }: { tenderId: string; taskId: string; docs: { id: string; name: string }[] }) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  if (!docs.length) return null;
  return (
    <div className="wide">
      <p className="muted">Uploaded files</p>
      {error ? <p className="banner bad">{error}</p> : null}
      <ul className="filepick-list">
        {docs.map((doc) => (
          <li key={doc.id}>
            <a href={documentUrl(doc.id)} target="_blank" rel="noreferrer">
              {doc.name}
            </a>
            <button
              type="button"
              disabled={busy === doc.id}
              onClick={async () => {
                setBusy(doc.id);
                setError("");
                const data = new FormData();
                data.set("intent", "remove-emd-doc");
                data.set("tenderId", tenderId);
                data.set("taskId", taskId);
                data.set("documentId", doc.id);
                const result = await taskAction(null, data);
                setBusy("");
                if (result?.error) setError(result.error);
                else fxToast("File removed.");
              }}
            >
              {busy === doc.id ? "Removing…" : "Remove"}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function TaskForm({
  task,
  tenderId,
  emd,
  canAuthorize,
  bgRequiresBoth,
  ctx,
  users,
  salesAssignPeople = [],
}: {
  task: WorkTask;
  tenderId: string;
  emd: EmdDraft | null;
  canAuthorize: boolean;
  bgRequiresBoth: boolean;
  ctx: TaskContext;
  users: { id: string; name: string; email?: string; role: string; active?: boolean }[];
  salesAssignPeople?: { id: string; name: string; email?: string; role?: string }[];
}) {
  if (task.stage === "DATA_VALIDATION") {
    return (
      <div className="form-grid">
        <div className={`next-box wide ${ctx.attention ? "warn" : "good"}`}>
          {ctx.attention ? (
            <>
              <b>
                {ctx.attention} field{ctx.attention === 1 ? "" : "s"} need a look.
              </b>{" "}
              Open the verify screen to check what was read and send it for review.
            </>
          ) : (
            <>
              <b>All 44 fields were read.</b> Give them a quick look and send them for review.
            </>
          )}
        </div>
        <div className="actions wide">
          <a className="btn" href={`/tenders/${tenderId}?tab=details`}>
            Verify extracted data →
          </a>
        </div>
      </div>
    );
  }
  if (task.stage === "RELEVANCE") {
    // Prefer server list (always includes Vishesh + Harshvardhan). Fall back to client filter.
    const salesExtra = new Set(["vishesh.h@refex.co.in", "harshvardhan.dugar@refex.co.in"]);
    const salesPeople = (salesAssignPeople.length
      ? salesAssignPeople
      : users.filter(
          (user) =>
            user.active !== false &&
            (user.role === "SALES" || salesExtra.has(String(user.email || "").toLowerCase())),
        )
    )
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name));
    return <RelevanceReview taskId={task.id} tenderId={tenderId} ctx={ctx} salesPeople={salesPeople} />;
  }
  if (task.stage === "DRAFT_COSTING" || task.stage === "SALES_INPUT" || task.stage === "FINAL_COSTING") {
    return (
      <BoundForm>
        <input type="hidden" name="tenderId" value={tenderId} />
        <input type="hidden" name="taskId" value={task.id} />
        <PreviousCosting stage={task.stage} ctx={ctx} />
        <label className="wide">
          Assumptions (or the reason, if you are returning it)
          <textarea name="notes" rows={3} required placeholder="Rates, quantities, margins, anything the next person should know" />
        </label>
        <AmountInput name="amount" label={`Amount in rupees ${task.stage === "FINAL_COSTING" ? "(required)" : "(optional)"}`} required={task.stage === "FINAL_COSTING"} />
        <FilePick
          name="file"
          label={task.stage === "DRAFT_COSTING" ? "Costing sheet (optional)" : "Costing sheet (required to complete)"}
          hint="Any file for this step. An Excel file is stored, and the Department Head, the Group CEO, and an administrator can open it."
          accept=""
        />
        <div className="actions wide">
          <Submit name="intent" value="cost-complete">
            ✓ Complete and hand over
          </Submit>
          <Submit name="intent" value="cost-return" variant="ghost">
            ↺ Return for revision
          </Submit>
        </div>
      </BoundForm>
    );
  }
  if (task.stage === "DEPT_APPROVAL") return <DeptReview taskId={task.id} tenderId={tenderId} ctx={ctx} />;
  const bgRequest = (
    <BgRequestFields
      tenderId={tenderId}
      bankDetails={task.stage !== "EMD_CLARIFICATION"}
      documentsRequired={task.stage === "EMD_CLARIFICATION"}
      saved={parseBgRequest(emd?.bgRequest)}
      defaults={{ beneficiaryName: ctx.client, beneficiaryAddress: ctx.location, contractSummary: ctx.workDescription, amount: ctx.emdFeeValue != null ? String(ctx.emdFeeValue) : "" }}
    />
  );
  if (task.stage === "EMD_CLARIFICATION") {
    return (
      <BoundForm>
        <input type="hidden" name="tenderId" value={tenderId} />
        <input type="hidden" name="taskId" value={task.id} />
        {bgRequest}
        <label>
          Instrument
          <select name="choice" defaultValue={CHOICE[ctx.emdTypeText] ?? ""}>
            <option value="" disabled>
              Choose after checking the notice
            </option>
            <option value="BG">Bank Guarantee</option>
            <option value="ISB">ISB / Surety Bond</option>
            <option value="DD">Demand Draft</option>
            <option value="ONLINE">NEFT/RTGS</option>
            <option value="EXEMPTION">Exemption</option>
            <option value="OTHER">Other</option>
          </select>
        </label>
        <label className="wide">
          Why this type
          <textarea name="notes" rows={3} required />
        </label>
        <Submit name="intent" value="emd-clarify">
          Upload and send to the next step
        </Submit>
      </BoundForm>
    );
  }
  if (task.stage.startsWith("EMD_")) {
    const savedProgress = emd?.preparationStatus === "Prepared" || emd?.preparationStatus === "PREPARED" ? "Prepared" : "In preparation";
    const savedKey = [emd?.amount, emd?.stampAmount, emd?.referenceNumber, emd?.beneficiary, emd?.notes, emd?.authorityNote, emd?.preparationStatus, ctx.emdDocuments.map((doc) => doc.id).join(",")].join("|");
    return (
      <BoundForm key={savedKey}>
        <input type="hidden" name="tenderId" value={tenderId} />
        <input type="hidden" name="taskId" value={task.id} />
        <EmdFileList tenderId={tenderId} taskId={task.id} docs={ctx.emdDocuments} />
        {task.stage === "EMD_BG" ? bgRequest : null}
        {task.stage === "EMD_BG" && bgRequiresBoth ? <p className="muted wide">Both Krishnananth S and Surya M must verify this guarantee.</p> : null}
        {task.stage === "EMD_EXEMPTION" ? (
          <label className="wide">
            Exemption basis
            <textarea name="exemptionBasis" rows={3} defaultValue={emd?.exemptionBasis} />
          </label>
        ) : (
          <>
            <AmountInput name="amount" label="EMD amount" defaultValue={emd?.amount || (ctx.emdFeeValue != null ? String(ctx.emdFeeValue) : "")} />
            <AmountInput name="stampAmount" label="Stamp amount" defaultValue={emd?.stampAmount || ""} />
            <label>
              Beneficiary
              <input name="beneficiary" defaultValue={emd?.beneficiary || ctx.client} />
            </label>
            <label>
              Instrument reference
              <input name="referenceNumber" defaultValue={emd?.referenceNumber} />
            </label>
          </>
        )}
        <label>
          Progress (when saving)
          <select name="preparationStatus" defaultValue={savedProgress}>
            <option>In preparation</option>
            <option>Prepared</option>
          </select>
        </label>
        <FilePick name="files" multiple label={task.stage === "EMD_ISB" ? "ISB document" : "Evidence"} hint={task.stage === "EMD_ISB" ? "Upload the surety bond. This sends the step to second verification." : "Word, PDF, Excel, a scan or a text file. Several files at once. Excel is stored, and only the Group CEO can open it."} accept="" />
        <label className="wide">
          Notes
          <textarea name="notes" rows={2} defaultValue={emd?.notes} />
        </label>
        <label className="check">
          <input type="checkbox" name="submittedToAuthority" value="yes" defaultChecked={emd?.submitted} />
          Submitted to the tendering authority
        </label>
        <label>
          Authority note
          <input name="authorityNote" defaultValue={emd?.authorityNote} />
        </label>
        <div className="actions wide">
          <Submit name="intent" value="emd-save" variant="ghost">
            Save progress
          </Submit>
          <Submit name="intent" value="emd-complete">
            {task.stage === "EMD_ISB" && emd?.preparationStatus !== "PREPARED" && emd?.preparationStatus !== "VERIFIED" ? "Upload and go to second verification" : "Mark verified"}
          </Submit>
        </div>
      </BoundForm>
    );
  }
  if (task.stage === "BID_SUBMISSION") return <BidWizard taskId={task.id} tenderId={tenderId} ctx={ctx} canAuthorize={canAuthorize} />;
  if (task.stage === "OCR_EXCEPTION" || task.stage === "BUSINESS_DECISION") {
    return (
      <BoundForm>
        <input type="hidden" name="tenderId" value={tenderId} />
        <input type="hidden" name="taskId" value={task.id} />
        <label className="wide">
          Notes
          <textarea name="notes" rows={3} required />
        </label>
        {task.stage === "OCR_EXCEPTION" ? (
          <Submit name="intent" value="exception">
            Close exception
          </Submit>
        ) : (
          <Submit name="intent" value="close">
            Close without bidding
          </Submit>
        )}
      </BoundForm>
    );
  }
  return null;
}

function LineForm({ tenderId, businessLine }: { tenderId: string; businessLine: string }) {
  return (
    <BoundForm>
      <h3 className="wide">Business line</h3>
      <p className="muted wide">Set from the notice text. Ash and Coal tenders go to different reviewers, final costing and bid submitters from the next stage on.</p>
      <input type="hidden" name="tenderId" value={tenderId} />
      <label className="wide">
        Line
        <select name="businessLine" defaultValue={businessLine}>
          <option value="ASH">Ash</option>
          <option value="COAL">Coal</option>
        </select>
      </label>
      <Submit name="intent" value="set-line">
        Save business line
      </Submit>
    </BoundForm>
  );
}

function AssignStep({
  tenderId,
  taskId,
  users,
  assigneeIds,
}: {
  tenderId: string;
  taskId: string;
  users: { id: string; name: string; role: string; active?: boolean }[];
  assigneeIds: string[];
}) {
  const people = users.filter((user) => user.active !== false).slice().sort((a, b) => a.name.localeCompare(b.name));
  const [open, setOpen] = useState(false);
  if (!people.length) return null;
  return (
    <>
      <button type="button" className="btn ghost" onClick={() => setOpen(true)}>
        Assign
      </button>
      {open ? (
        <StepPopup title="Assign this step" onClose={() => setOpen(false)}>
          <BoundForm>
            <p className="muted wide">The person you choose gets this step, and the remark is included in the email.</p>
            <input type="hidden" name="tenderId" value={tenderId} />
            <input type="hidden" name="taskId" value={taskId} />
            <label className="wide">
              Assign to
              <select name="assigneeId" defaultValue={assigneeIds.length === 1 ? assigneeIds[0] : ""} required autoFocus>
                <option value="">Choose a person</option>
                {people.map((user) => (
                  <option key={user.id} value={user.id}>
                    {user.name} · {ROLES[user.role] ?? user.role}
                  </option>
                ))}
              </select>
            </label>
            <label className="wide">
              Remark
              <textarea name="notes" rows={4} required minLength={3} placeholder="Why this step is being assigned" />
            </label>
            <span className="step-pop-actions wide">
              <button type="button" className="btn ghost" onClick={() => setOpen(false)}>
                Cancel
              </button>
              <Submit name="intent" value="assign-task">
                Assign
              </Submit>
            </span>
          </BoundForm>
        </StepPopup>
      ) : null}
    </>
  );
}

function AssignForm({
  tenderId,
  users,
  submitterId,
}: {
  tenderId: string;
  users: { id: string; name: string; role: string }[];
  submitterId: string | null;
}) {
  return (
    <BoundForm>
      <h3 className="wide">Bid submitter</h3>
      <p className="muted wide">The submitter gets the bid task once costing and EMD are complete.</p>
      <input type="hidden" name="tenderId" value={tenderId} />
      <label className="wide">
        Person
        <select name="submitterId" defaultValue={submitterId ?? ""}>
          <option value="" disabled>
            Choose a person
          </option>
          {users.map((user) => (
            <option key={user.id} value={user.id}>
              {user.name} · {ROLES[user.role] ?? user.role}
            </option>
          ))}
        </select>
      </label>
      <Submit name="intent" value="assign-submitter">
        {submitterId ? "Change submitter" : "Assign submitter"}
      </Submit>
    </BoundForm>
  );
}

function CloseForm({ tenderId }: { tenderId: string }) {
  return (
    <BoundForm>
      <h3 className="wide">Do not bid</h3>
      <p className="muted wide">Ends the workflow and cancels open tasks. The record and its history are kept.</p>
      <input type="hidden" name="tenderId" value={tenderId} />
      <label className="wide">
        Business reason
        <textarea name="notes" rows={3} required minLength={3} />
      </label>
      <Submit name="intent" value="close" variant="danger">
        Close without bidding
      </Submit>
    </BoundForm>
  );
}

function OutcomeForm({ tenderId }: { tenderId: string }) {
  return (
    <BoundForm>
      <h3 className="wide">Tender outcome</h3>
      <p className="muted wide">Record the result once the authority announces it.</p>
      <input type="hidden" name="tenderId" value={tenderId} />
      <label>
        Result
        <select name="outcome" defaultValue="WON">
          <option value="WON">Won</option>
          <option value="LOST">Lost</option>
          <option value="CANCELLED">Cancelled</option>
        </select>
      </label>
      <label>
        Notes
        <input name="notes" />
      </label>
      <Submit name="intent" value="outcome">
        Record outcome
      </Submit>
    </BoundForm>
  );
}

export function UploadForm({ tenderId, salesSheet = false }: { tenderId: string; salesSheet?: boolean }) {
  return (
    <BoundForm>
      <h3 className="wide">{salesSheet ? "Upload sales sheet" : "Add documents"}</h3>
      <p className="muted wide">
        {salesSheet
          ? "Excel, PDF, a scan or a text file. Stored on this tender for costing."
          : "A corrigendum is read again; changed values are flagged as conflicts and a deadline change notifies the team."}
      </p>
      <input type="hidden" name="tenderId" value={tenderId} />
      {salesSheet ? (
        <input type="hidden" name="docType" value="COSTING_SALES" />
      ) : (
        <label>
          Type
          <select name="docType" defaultValue="SUPPORTING">
            <option value="SUPPORTING">Supporting</option>
            <option value="NOTICE">Notice / corrigendum</option>
          </select>
        </label>
      )}
      <FilePick name="files" label="Choose files" hint="Any file, up to 20 MB." multiple required accept="" />
      <Submit name="intent" value="add-docs" variant="ghost">
        Upload
      </Submit>
    </BoundForm>
  );
}

const PREVIOUS: Record<string, string[]> = {
  SALES_INPUT: ["DRAFT_COSTING"],
  FINAL_COSTING: ["DRAFT_COSTING", "SALES_INPUT"],
};

/** Shows the earlier costing steps' notes and sheets, so each owner builds on them. */
function PreviousCosting({ stage, ctx }: { stage: string; ctx: TaskContext }) {
  const earlier = (PREVIOUS[stage] ?? [])
    .map((key) => ctx.costings.find((record) => record.stage === key))
    .filter((record): record is TaskContext["costings"][number] => Boolean(record));
  if (!earlier.length) return null;
  return (
    <div className="prev-steps wide">
      {earlier.map((record) => (
        <div key={record.stage} className="prev-step">
          <span className="prev-tag">{record.label}</span>
          <strong>
            {record.by}
            {record.amountText ? ` · ${record.amountText}` : ""}
          </strong>
          <p>{record.assumptions}</p>
          {record.documentId ? (
            <a href={documentUrl(record.documentId)} target="_blank" rel="noreferrer">
              Open sheet ↗
            </a>
          ) : null}
        </div>
      ))}
    </div>
  );
}

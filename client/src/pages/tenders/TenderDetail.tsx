import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { lazy, Suspense, Fragment, useEffect, useActionState, useState, useRef, type CSSProperties, type ReactNode } from "react";
import { documentUrl, postAction, toCalendar, useApi } from "@client/api/client";
import { convertEmdToSdAction, taskAction } from "@client/api/actions";
import { fxToast } from "@client/components/feature/fx";
import type { ActionState } from "@client/api/action-state";

// The portal-document panel (security code, then the files) from Portals, loaded only for website tenders without documents.
const PortalDocuments = lazy(() => import("@client/pages/portals/SiteWatch").then((module) => ({ default: module.DocumentAccess })));
import { Submit } from "@client/components/base/submit";
import { BoundForm } from "@client/components/feature/task-kit";
import { useActor } from "@client/api/session";
import type {
  ApprovalRecord,
  AuditLog,
  BidSubmission,
  CalendarJson,
  ChecklistItem,
  CostingRecord,
  EmdRecord,
  NotificationLog,
  PublicUser,
  Tender,
  TenderDocument,
  TenderField,
  WorkflowTask,
} from "@client/lib/types";
import { LoadFailed, Loading } from "@client/components/base/loading";
import { businessMinutesBetween, dayLengthMinutes, formatDuration, formatWhen } from "@client/utils/calendar";
import { effectiveValue } from "@client/utils/format";
import { NOT_FOUND, TENDER_FIELDS } from "@client/lib/fields";
import {
  APPROVAL,
  BID,
  CLOSED_OVERALL,
  OPEN_TASK,
  WORKABLE,
  COSTING,
  DECISION,
  DOC_TYPE,
  EDITOR_ROLES,
  EMD,
  EMD_PREP,
  EMD_TYPE,
  MANAGER_ROLES,
  OVERALL,
  RELEVANCE,
  STAGE,
  TASK,
} from "@client/lib/labels";
import { inr, parseInr } from "@client/utils/money";
import { Status } from "@client/components/base/pill";
import { FieldEditor } from "@client/components/feature/field-editor";
import { parseBgRequest } from "@client/components/feature/bg-request";
import { Countdown } from "@client/components/feature/countdown";
import { StageTrack, type GemProgress, type StagePlan } from "@client/components/feature/stage-track";
import { GemResults } from "@client/components/feature/gem-results";
import type { TaskContext } from "@client/components/feature/task-kit";
import { FilePick } from "@client/components/feature/task-kit";
import { AdminSendBack, DeadlineMissPanel, ManagePanel, TaskCards, UploadForm } from "@client/components/feature/workbench";
import { ExecutiveBrief, StageHistory } from "@client/pages/tenders/ExecutiveTender";

const PdfViewer = lazy(() => import("@client/components/feature/pdf-viewer"));

const TABS = [
  ["overview", "Overview"],
  ["details", "Tender details"],
  ["documents", "Documents"],
  ["costing", "Costing & bid"],
  ["emd", "EMD"],
  ["stages", "Stage-wise history"],
  ["history", "History"],
] as const;

/** Sales Team: only their input, tender facts and uploads — no workflow chart, task overview or approval history. */
const SALES_TABS = [
  ["work", "Sales input"],
  ["details", "Tender details"],
  ["documents", "Documents"],
] as const;

/** The Group CEO reads the tender rather than works it: a brief, the stage-by-stage history and the files. */
const CEO_TABS = [
  ["brief", "Executive brief"],
  ["overview", "Tasks"],
  ["stages", "Stage-wise history"],
  ["documents", "Documents"],
] as const;

type TenderDetail = Tender & {
  fields: TenderField[];
  documents: TenderDocument[];
  tasks: WorkflowTask[];
  costings: CostingRecord[];
  approvals: ApprovalRecord[];
  emd: EmdRecord | null;
  bid: BidSubmission | null;
  audits: AuditLog[];
  notifications: NotificationLog[];
};

type Data = {
  tender: TenderDetail;
  users: PublicUser[];
  /** Relevance Assign Sales person list (Sales Team + Vishesh + Harshvardhan). */
  salesAssignPeople?: { id: string; name: string; email?: string; role?: string }[];
  calendar: CalendarJson;
  bgRequiresBoth: boolean;
  fieldEditor: boolean;
  checklist: ChecklistItem[];
  plan: StagePlan;
  /** The website listing this tender was added from, when there is one. */
  siteTender?: {
    id: string;
    tenderId: string;
    portalTenderId: string;
    title: string;
    organisation?: string;
    keyword?: string;
    tenderValue?: number | string | null;
    refNo?: string;
    closingAt?: Date | string | null;
    nic: boolean;
    host: string;
    url: string;
  } | null;
  /** The GeM bid this tender was added from, when there is one. */
  gemBid?: {
    id: string;
    bidNumber: string;
    title: string;
    ministry: string;
    department: string;
    keyword: string;
    bidValue?: number | string | null;
    endAt?: Date | string | null;
  } | null;
};

const SD_EDITORS = ["ADMIN", "ACCOUNTS", "EMD_ISB", "COORDINATOR", "DEPT_HEAD", "GROUP_CEO", "REVIEWER"];

function DeleteDocument({ tenderId, documentId, name }: { tenderId: string; documentId: string; name: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <>
      <button
        type="button"
        className="btn ghost"
        disabled={busy}
        onClick={async () => {
          if (!window.confirm(`Delete ${name}? This removes the file from the tender.`)) return;
          setBusy(true);
          setError("");
          const data = new FormData();
          data.set("intent", "remove-doc");
          data.set("tenderId", tenderId);
          data.set("documentId", documentId);
          const result = await taskAction(null, data);
          setBusy(false);
          if (result?.error) setError(result.error);
          else fxToast("Document deleted.");
        }}
      >
        {busy ? "Deleting…" : "Delete"}
      </button>
      {error ? <small className="text-bad">{error}</small> : null}
    </>
  );
}

function ConvertToSd({ tenderId, amount, sdAmount, converted, canConvert, onDone }: { tenderId: string; amount: string; sdAmount: number | null; converted: boolean; canConvert: boolean; onDone: () => void }) {
  const [state, action] = useActionState(async (previous: ActionState, formData: FormData) => {
    const result = await convertEmdToSdAction(previous, formData);
    if (result?.ok) onDone();
    return result;
  }, null as ActionState);
  const figure = sdAmount ?? parseInr(amount);
  if (converted) return <p className="banner good">Converted to a security deposit{figure != null ? ` · ${inr(figure)}` : ""}.</p>;
  if (!canConvert) return null;
  return (
    <form action={action} className="form-grid">
      <input type="hidden" name="tenderId" value={tenderId} />
      <label className="wide">
        Remark
        <textarea name="remark" rows={2} required placeholder="Why this EMD is becoming a security deposit" />
      </label>
      <label>
        Security deposit as
        <select name="instrument" defaultValue="BG" required>
          <option value="BG">BG</option>
          <option value="ISB">ISB</option>
        </select>
      </label>
      <label>
        Security deposit amount
        <input name="sdAmount" inputMode="decimal" defaultValue={figure == null ? "" : String(figure)} required />
      </label>
      <div className="actions">
        <Submit>Convert to SD</Submit>
      </div>
      {state?.error ? <p className="banner bad wide">{state.error}</p> : null}
    </form>
  );
}

function TenderBack() {
  const navigate = useNavigate();
  const location = useLocation();
  const from = (location.state as { from?: string } | null)?.from;
  const anchor = useRef<HTMLButtonElement>(null);
  const [fixed, setFixed] = useState(false);
  useEffect(() => {
    const node = anchor.current;
    if (!node) return;
    const observer = new IntersectionObserver(([entry]) => setFixed(!entry.isIntersecting), { threshold: 0 });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const goBack = () => {
    if (from) navigate(from);
    else if ((window.history.state?.idx ?? 0) > 0) navigate(-1);
    else navigate("/register");
  };
  return (
    <>
      <button type="button" className="tender-back" ref={anchor} onClick={goBack}>
        ← Back
      </button>
      {fixed ? (
        <button type="button" className="tender-back tender-back-fixed" onClick={goBack} aria-label="Back">
          ← Back
        </button>
      ) : null}
    </>
  );
}

function StepSave({ tenderId, kind, recordId, children }: { tenderId: string; kind: string; recordId?: string; children: ReactNode }) {
  return (
    <BoundForm className="stack">
      <input type="hidden" name="tenderId" value={tenderId} />
      <input type="hidden" name="kind" value={kind} />
      {recordId ? <input type="hidden" name="recordId" value={recordId} /> : null}
      {children}
      <Submit name="intent" value="admin-edit">
        Save this step
      </Submit>
    </BoundForm>
  );
}

const STEP_FILE_TYPES: Record<string, string[]> = {
  DRAFT_COSTING: ["COSTING_DRAFT"],
  SALES_INPUT: ["COSTING_SALES"],
  FINAL_COSTING: ["COSTING_FINAL"],
  BID_SUBMISSION: ["SUBMISSION_EVIDENCE"],
  EMD_CLARIFICATION: ["EMD_DOCUMENT", "EMD_EVIDENCE"],
  EMD_BG: ["EMD_DOCUMENT", "EMD_EVIDENCE"],
  EMD_ISB: ["EMD_DOCUMENT", "EMD_EVIDENCE"],
  EMD_EXEMPTION: ["EMD_DOCUMENT", "EMD_EVIDENCE"],
  EMD_OTHER: ["EMD_DOCUMENT", "EMD_EVIDENCE"],
};

function parseAssignees(ids: string) {
  try {
    return JSON.parse(ids) as string[];
  } catch {
    return [];
  }
}

function ownerStepFiles(task: WorkflowTask, tender: TenderDetail, users: PublicUser[]) {
  const admins = new Set(users.filter((user) => user.role === "ADMIN").map((user) => user.id));
  const owners = new Set(parseAssignees(task.assigneeIds));
  if (task.completedById) owners.add(task.completedById);
  const costing = tender.costings.filter((record) => record.stage === task.stage).sort((a, b) => b.version - a.version)[0];
  if (costing?.createdById) owners.add(costing.createdById);
  if (task.stage === "DEPT_APPROVAL") {
    return tender.documents.filter((document) => String(document.docType).startsWith("COSTING") && !admins.has(document.uploadedById));
  }
  const types = STEP_FILE_TYPES[task.stage] ?? (task.stage.startsWith("EMD") ? ["EMD_DOCUMENT", "EMD_EVIDENCE"] : ["SUPPORTING"]);
  const attached = new Set<string>();
  if (costing?.documentId) attached.add(costing.documentId);
  if (task.stage.startsWith("EMD") && tender.emd?.documentId) attached.add(tender.emd.documentId);
  if (task.stage === "BID_SUBMISSION" && tender.bid?.evidenceDocumentId) attached.add(tender.bid.evidenceDocumentId);
  return tender.documents.filter((document) => {
    if (admins.has(document.uploadedById)) return false;
    if (!owners.has(document.uploadedById)) return false;
    return types.includes(document.docType) || attached.has(document.id);
  });
}

function StepOwnerWork({
  task,
  tender,
  users,
  names,
}: {
  task: WorkflowTask;
  tender: TenderDetail;
  users: PublicUser[];
  names: Map<string, string>;
}) {
  const costing = tender.costings.filter((record) => record.stage === task.stage).sort((a, b) => b.version - a.version)[0];
  const approval = tender.approvals.filter((record) => record.stage === task.stage || record.taskId === task.id).at(-1);
  const files = ownerStepFiles(task, tender, users);
  const rows: [string, string][] = [];
  if (task.decision && DECISION[task.decision]) rows.push(["Decision", DECISION[task.decision]]);
  if (task.comments) rows.push(["Notes", task.comments]);
  if (task.stage === "RELEVANCE" && tender.salesOwnerId) rows.push(["Sales person", names.get(tender.salesOwnerId) ?? "Assigned"]);
  if (costing) {
    if (costing.amount != null) rows.push(["Amount", inr(costing.amount)]);
    if (costing.assumptions) rows.push(["Costing notes", costing.assumptions]);
  }
  if (approval?.comments && approval.comments !== task.comments) rows.push(["Approval comments", approval.comments]);
  if (task.stage === "EMD_CLARIFICATION" || task.stage.startsWith("EMD")) {
    const instrument = tender.emd?.instrumentType || tender.emdType;
    if (instrument) rows.push(["Instrument", EMD_TYPE[instrument] ?? instrument]);
    if (tender.emd?.amount) rows.push(["EMD amount", tender.emd.amount]);
    if (tender.emd?.beneficiary) rows.push(["Beneficiary", tender.emd.beneficiary]);
    if (tender.emd?.referenceNumber) rows.push(["Reference", tender.emd.referenceNumber]);
    if (tender.emd?.notes) rows.push(["EMD notes", tender.emd.notes]);
    const request = parseBgRequest(tender.emd?.bgRequest);
    if (request?.beneficiaryName) rows.push(["BG beneficiary", request.beneficiaryName]);
    if (request?.amount) rows.push(["BG amount", request.amount]);
  }
  if (task.stage === "BID_SUBMISSION" && tender.bid) {
    rows.push(["Bid status", BID[tender.bid.status]?.label ?? tender.bid.status]);
    if (tender.bid.referenceNumber) rows.push(["Bid reference", tender.bid.referenceNumber]);
    if (tender.bid.notes) rows.push(["Bid notes", tender.bid.notes]);
  }
  return (
    <div className="stack">
      {rows.length ? (
        <dl className="kv">
          {rows.map(([label, value]) => (
            <Fragment key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </Fragment>
          ))}
        </dl>
      ) : (
        <p className="muted">The step owner has not entered values yet.</p>
      )}
      {files.length ? (
        <ul>
          {files.map((document) => (
            <li key={document.id}>
              <a href={documentUrl(document.id)} target="_blank" rel="noreferrer">
                {document.fileName}
              </a>
              <span className="muted"> · {names.get(document.uploadedById) ?? "Step owner"}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No file uploaded by the step owner.</p>
      )}
    </div>
  );
}

function BoundCosting({
  tenderId,
  recordId,
  amount,
  assumptions,
  documentId,
  documentName,
}: {
  tenderId: string;
  recordId: string;
  amount: number | null;
  assumptions: string;
  documentId?: string;
  documentName?: string;
}) {
  return (
    <BoundForm className="stack">
      <input type="hidden" name="tenderId" value={tenderId} />
      <input type="hidden" name="recordId" value={recordId} />
      <label>
        Amount
        <input name="amount" inputMode="decimal" defaultValue={amount ?? ""} />
      </label>
      <label>
        Notes
        <textarea name="notes" rows={2} defaultValue={assumptions} />
      </label>
      {documentId ? (
        <p>
          Uploaded document{" "}
          <a href={documentUrl(documentId)} target="_blank" rel="noreferrer">
            {documentName || "Open sheet"}
          </a>
        </p>
      ) : (
        <p className="muted">No document uploaded.</p>
      )}
      <Submit name="intent" value="edit-costing">
        Save this value
      </Submit>
    </BoundForm>
  );
}

export default function TenderPage() {
  const { id = "" } = useParams();
  const [search] = useSearchParams();
  const actor = useActor();
  const [gem, setGem] = useState<GemProgress | null>(null);
  const { data, error, reload } = useApi<Data>(`/tenders/${encodeURIComponent(id)}`);
  const readingOcr = Boolean(data?.tender.ocrStatus === "PROCESSING" || data?.tender.documents.some((document) => document.ocrJson?.trim() === "PENDING"));
  const [ocrWaitStarted, setOcrWaitStarted] = useState<number | null>(null);
  const [ocrWaitTimedOut, setOcrWaitTimedOut] = useState(false);
  const focusTask = search.get("task");
  useEffect(() => {
    setGem(null);
    setOcrWaitStarted(null);
    setOcrWaitTimedOut(false);
  }, [id]);
  useEffect(() => {
    if (!data || !focusTask) return;
    document.getElementById(`task-${focusTask}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [data, focusTask]);
  useEffect(() => {
    if (!readingOcr) {
      setOcrWaitStarted(null);
      setOcrWaitTimedOut(false);
      return;
    }
    const started = ocrWaitStarted ?? Date.now();
    if (ocrWaitStarted == null) setOcrWaitStarted(started);
    const timer = window.setInterval(() => void reload(), 3000);
    const giveUp = window.setTimeout(() => setOcrWaitTimedOut(true), Math.max(0, 100_000 - (Date.now() - started)));
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(giveUp);
    };
  }, [readingOcr, reload, ocrWaitStarted]);
  if (!data) return error ? <LoadFailed error={error} retry={reload} /> : <Loading />;
  // Block only briefly; after ~100s open the tender so Import as tender never hangs on this screen.
  if (readingOcr && !ocrWaitTimedOut) {
    return (
      <section className="panel reading-wait" role="status">
        <div className="reading-doc" aria-hidden>
          <i /><i /><i /><i />
          <span className="scan" />
        </div>
        <strong>Waiting for the OCR response…</strong>
        <p className="muted">Usually under a minute. If Unfyd is slow, the tender opens automatically so you can keep working.</p>
      </section>
    );
  }
  const query = { notice: search.get("notice"), error: search.get("error"), tab: search.get("tab"), new: search.get("new") };
  const { tender, users, fieldEditor } = data;
  const calendar = toCalendar(data.calendar);
  const ceo = actor.role === "GROUP_CEO";
  const salesLogin = actor.role === "SALES";
  const canSendBack = ["ADMIN", "COORDINATOR", "REVIEWER", "DEPT_HEAD", "GROUP_CEO"].includes(actor.role);
  const tabs: readonly (readonly [string, string])[] = salesLogin ? SALES_TABS : ceo ? CEO_TABS : TABS;
  const tab = tabs.find(([key]) => key === query.tab)?.[0] ?? tabs[0][0];
  const names = new Map(users.map((user) => [user.id, user.name]));
  const now = new Date();
  const day = dayLengthMinutes(calendar);
  const tz = calendar.timeZone;
  const closed = CLOSED_OVERALL.includes(tender.overallStatus);
  const deadlineMissed = tender.overallStatus === "NOT_BID_DEADLINE_MISSED";
  const rejectedClosed = tender.overallStatus === "REJECTED_CLOSED";
  const notParticipated = /not participated/i.test(tender.closureReason || "");
  const participatedBefore = tender.audits.some((entry) => /^(Participated after|Re-participated)/i.test(entry.action));
  const canDecideParticipation =
    MANAGER_ROLES.includes(actor.role) ||
    actor.role === "GROUP_CEO" ||
    actor.role === "BID_SUBMITTER" ||
    actor.id === tender.submitterId ||
    actor.id === tender.createdById;
  const canResolveMiss = deadlineMissed && canDecideParticipation;
  const canReopenRejected = rejectedClosed && canDecideParticipation;
  const participationMode = notParticipated || participatedBefore ? "again" : rejectedClosed ? "rejected" : "missed";
  const adminExtend = deadlineMissed && actor.role === "ADMIN";
  const checklist = data.checklist;
  const notice = tender.documents.find((document) => document.docType === "NOTICE");
  // Where the tender was found (newer imports keep it on the tender; older website imports take it from the listing).
  const sourceLink = tender.sourceUrl || data.siteTender?.url || "";
  const assigned = (ids: string) => JSON.parse(ids) as string[];
  const stepOwner = tender.tasks.some((task) => assigned(task.assigneeIds).includes(actor.id));
  const stepOverdue = (task: WorkflowTask) => task.status === "OVERDUE" || Boolean(task.dueAt && task.dueAt < now && OPEN_TASK.includes(task.status));
  const overdueOwner = tender.tasks.some((task) => assigned(task.assigneeIds).includes(actor.id) && stepOverdue(task));
  const canAddDocs = EDITOR_ROLES.includes(actor.role) || actor.id === tender.createdById || Boolean((tender.lateBidAllowed && stepOwner) || overdueOwner);
  const bidSubmitted = ["BID_SUBMITTED_EVIDENCE_PENDING", "BID_SUBMITTED_EVIDENCE_RECORDED"].includes(tender.bidStatus);
  const openTasks = tender.tasks
    .filter((task) => WORKABLE.includes(task.status))
    .map((task) => ({
      id: task.id,
      stage: task.stage,
      title: task.title,
      status: task.status === "CANCELLED" ? "IN_PROGRESS" : task.status,
      mine: assigned(task.assigneeIds).includes(actor.id),
      late: Boolean(task.dueAt && task.dueAt < now),
      due: formatWhen(task.dueAt, tz),
      remaining: !task.dueAt
        ? ""
        : task.dueAt < now
          ? `· overdue by ${formatDuration(businessMinutesBetween(task.dueAt, now, calendar), day)}`
          : `· ${formatDuration(businessMinutesBetween(now, task.dueAt, calendar), day)} working time left`,
      comments: task.comments,
      assignees: assigned(task.assigneeIds).map((userId) => names.get(userId) ?? "Unknown").join(", "),
      assigneeIds: assigned(task.assigneeIds),
    }))
    .sort((a, b) => Number(b.mine) - Number(a.mine));
  const mineCount = openTasks.filter((task) => task.mine).length;
  const attention = tender.fields.filter((field) => ["MISSING", "LOW_CONFIDENCE", "CONFLICT"].includes(field.validationStatus)).length;
  const editorFields = TENDER_FIELDS.map((definition) => {
    const row = tender.fields.find((field) => field.fieldKey === definition.key);
    return {
      ...definition,
      value: row ? effectiveValue(row) : "",
      extracted: row?.extractedValue ?? "",
      status: row?.validationStatus ?? "MISSING",
      confidence: row?.confidence ?? null,
      page: row?.sourcePage ?? "",
      conflict: row?.conflictNote ?? "",
    };
  });
  const fieldText = (key: string) => {
    const row = tender.fields.find((field) => field.fieldKey === key);
    const value = row ? effectiveValue(row).trim() : "";
    return value === NOT_FOUND ? "" : value;
  };
  const ctx: TaskContext = {
    deadline: tender.bidSubmissionEnd?.toISOString() ?? null,
    deadlineText: formatWhen(tender.bidSubmissionEnd, tz),
    client: tender.clientName || fieldText("client_name"),
    location: tender.location,
    estimatedText: inr(tender.estimatedValue),
    estimatedValue: tender.estimatedValue,
    emdFee: inr(parseInr(fieldText("emd_fee")) ?? tender.emdExposure),
    emdFeeValue: parseInr(fieldText("emd_fee")) ?? tender.emdExposure,
    emdTypeText: EMD_TYPE[tender.emdType] ?? tender.emdType,
    workDescription: fieldText("work_description"),
    scope: fieldText("scope"),
    pqTechnical: fieldText("pq_technical"),
    pqFinancial: fieldText("pq_financial"),
    contractPeriod: fieldText("contract_period"),
    portalRef: fieldText("gem_ref"),
    noticeId: notice?.id ?? null,
    finalCostingValue: tender.finalCostingValue,
    emdEvidenceId: tender.emd?.documentId || null,
    emdDocuments: tender.documents
      .filter((document) => document.docType === "EMD_DOCUMENT" || document.docType === "EMD_EVIDENCE")
      .map((document) => ({ id: document.id, name: document.fileName })),
    attention,
    costings: tender.costings.map((record) => {
      const type = record.stage === "DRAFT_COSTING" ? "COSTING_DRAFT" : record.stage === "SALES_INPUT" ? "COSTING_SALES" : record.stage === "FINAL_COSTING" ? "COSTING_FINAL" : "";
      const linked = tender.documents.find((document) => document.id === record.documentId) ?? tender.documents.find((document) => document.docType === type);
      return {
        stage: record.stage,
        label: STAGE[record.stage] ?? record.stage,
        amountText: record.amount != null ? inr(record.amount) : "",
        assumptions: record.assumptions,
        documentId: linked?.id ?? "",
        fileName: linked?.fileName ?? "",
        by: names.get(record.createdById) ?? "Unknown",
        when: formatWhen(record.createdAt, tz),
      };
    }),
  };
  const emdDraft = tender.emd
    ? {
        amount: tender.emd.amount,
        stampAmount: tender.emd.stampAmount ?? "",
        beneficiary: tender.emd.beneficiary,
        referenceNumber: tender.emd.referenceNumber,
        exemptionBasis: tender.emd.exemptionBasis,
        notes: tender.emd.notes,
        authorityNote: tender.emd.authorityNote,
        submitted: tender.emd.submittedToAuthority,
        bgRequest: tender.emd.bgRequest ?? "",
        preparationStatus: tender.emd.preparationStatus,
      }
    : null;
  const salesTasks = openTasks.filter((task) => task.mine && task.stage === "SALES_INPUT");
  const tabBadge: Record<string, number> = {
    overview: openTasks.length,
    work: salesTasks.length,
    details: attention,
    documents: tender.documents.length,
    stages: tender.approvals.length,
    emd: openTasks.filter((task) => task.stage.startsWith("EMD_")).length,
  };

  return (
    <>
      <section className="tender-hero">
        <div className="embers" aria-hidden>
          <i /><i /><i /><i /><i /><i /><i /><i /><i />
        </div>
        <div className="tender-hero-main">
          <TenderBack />
          <p className="crumb">
            <Link to="/register">Tender register</Link> <span>/</span> {tender.recordId}
          </p>
          <div className="hero-chips">
            <span className="id-chip">{tender.recordId}</span>
            <Status map={OVERALL} value={tender.overallStatus} />
            <span className={`line-chip ${data.plan.line === "COAL" ? "coal" : "ash"}`}>
              {data.plan.line === "COAL" ? "Coal business" : "Ash business"}
              {data.plan.salesOwner ? <small>· Sales: {data.plan.salesOwner}</small> : null}
            </span>
            {tender.source === "CRAWLER" ? (
              <span className="pill info" title={tender.portalName || undefined}>
                From portal{tender.portalName ? ` · ${tender.portalName.replace(/\s*\(.*\)$/, "")}` : ""}
              </span>
            ) : (
              <span className="pill neutral" title={tender.portalName || undefined}>
                Manually added{tender.portalName ? ` · ${tender.portalName}` : ""}
              </span>
            )}
          </div>
          <h1>
            <span className="ember-text">{tender.projectName || "Untitled tender"}</span>
          </h1>
          <ul className="hero-meta">
            {[
              { icon: "client", text: tender.clientName && tender.clientName !== tender.projectName ? tender.clientName : tender.clientName ? "" : "Client not set" },
              { icon: "pin", text: tender.location },
              { icon: "globe", text: tender.portalName },
              { icon: "hash", text: tender.tenderRef || tender.externalTenderId },
            ]
              .filter((item) => item.text)
              .map((item) => (
                <li key={item.icon}>
                  <MetaIcon name={item.icon} />
                  {item.text}
                </li>
              ))}
          </ul>
        </div>
        <aside className="tender-hero-side">
          <p className="hero-side-lbl">
            <span className="live-dot" aria-hidden />
            {closed ? "Bid deadline" : "Time to bid deadline"}
          </p>
          {closed ? <p className="countdown-note">{formatWhen(tender.bidSubmissionEnd, tz)}</p> : <Countdown deadline={tender.bidSubmissionEnd?.toISOString() ?? null} />}
          <p className="hero-deadline">
            <MetaIcon name="clock" />
            {formatWhen(tender.bidSubmissionEnd, tz)}
          </p>
        </aside>
      </section>
      {query.error ? <p className="banner bad">{query.error}</p> : null}
      {query.notice ? <p className="banner good">{query.notice}</p> : null}
      {tender.duplicateWarning ? <p className="banner warn">{tender.duplicateWarning}</p> : null}
      {sourceLink && !tender.documents.length ? (
        <div className="banner warn tender-get-docs">
          <p>
            <b>No tender documents yet.</b> The portal did not let them be fetched automatically. Download them from the website, then upload them
            here; they are stored on this tender and Unfyd extracts the data.{" "}
            <a href={sourceLink} target="_blank" rel="noreferrer">
              Download from the website →
            </a>
          </p>
          {canAddDocs ? <SourceDocumentsUpload tenderId={tender.id} reload={() => void reload()} /> : null}
          {data.siteTender?.nic ? (
            <>
              <p className="muted">Or get them here with the portal's security code (no download needed):</p>
              <Suspense fallback={<p className="muted">Loading…</p>}>
                <PortalDocuments item={data.siteTender} onImported={() => void reload()} />
              </Suspense>
            </>
          ) : null}
        </div>
      ) : sourceLink ? (
        <p className="tender-source-link">
          <a href={sourceLink} target="_blank" rel="noreferrer">
            Open this tender on the website →
          </a>
        </p>
      ) : null}
      {data.siteTender || data.gemBid ? (
        <section className="panel listing-facts" aria-label="Search listing">
          <h2>From the portals search</h2>
          <dl className="mix-facts">
            {(data.siteTender
              ? [
                  ["Organisation", data.siteTender.organisation || "—"],
                  ["Matched keyword", data.siteTender.keyword || "—"],
                  ["Estimated value", data.siteTender.tenderValue != null && Number(data.siteTender.tenderValue) > 0 ? inr(Number(data.siteTender.tenderValue)) : "Value not given"],
                  ["Reference", data.siteTender.refNo || data.siteTender.portalTenderId || "—"],
                  ["Site", data.siteTender.host || "—"],
                ]
              : [
                  ["Bid number", data.gemBid!.bidNumber],
                  ["Organisation", [data.gemBid!.department, data.gemBid!.ministry].filter((part) => part && part !== "NA").join(", ") || "—"],
                  ["Matched keyword", data.gemBid!.keyword || "—"],
                  ["Estimated value", data.gemBid!.bidValue != null && Number(data.gemBid!.bidValue) > 0 ? inr(Number(data.gemBid!.bidValue)) : "Value not given"],
                ]
            ).map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        </section>
      ) : null}
      {readingOcr ? (
        <p className="banner warn">OCR is still running in the background. Fields will fill when Unfyd answers; you can enter them by hand meanwhile.</p>
      ) : null}
      {tender.ocrStatus === "FAILED" && tender.documents.length ? (
        <p className="banner bad">Text could not be read from the upload. Enter the fields in Tender details, or upload a readable copy. The workflow stays open.</p>
      ) : null}
      {canResolveMiss || canReopenRejected ? <DeadlineMissPanel tenderId={tender.id} mode={participationMode} /> : null}
      {adminExtend ? (
        <p className="banner warn">
          Optional: change <b>Bid submission end date</b> to a later date and time, then save — or use Participated / Not participated above.
        </p>
      ) : closed && !deadlineMissed && !canReopenRejected ? (
        <p className="banner neutral">
          <b>Closed — {OVERALL[tender.overallStatus]?.label ?? tender.overallStatus}.</b> {tender.closureReason || tender.outcomeNotes}
        </p>
      ) : deadlineMissed && !canResolveMiss ? (
        <p className="banner bad">
          <b>Not Bid — Deadline Missed.</b> {tender.closureReason || "Waiting for participation decision from the submitter or a manager."}
        </p>
      ) : rejectedClosed && !canReopenRejected ? (
        <p className="banner neutral">
          <b>Closed — {OVERALL[tender.overallStatus]?.label ?? tender.overallStatus}.</b> {tender.closureReason || tender.outcomeNotes}
        </p>
      ) : null}

      {actor.role === "ADMIN" && !["WON", "LOST"].includes(tender.overallStatus) ? (
        <div className="admin-sendback">
          <span className="muted">Administrator</span>
          <AdminSendBack
            tenderId={tender.id}
            stages={[...tender.tasks].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()).map((task) => task.stage).filter((stage, index, all) => all.indexOf(stage) === index)}
            current={openTasks.map((task) => task.stage)}
            closed={closed}
          />
        </div>
      ) : null}

      {!salesLogin ? (
        <>
          <section className="panel track-panel journey-panel">
            <StageTrack tender={tender} users={users} plan={data.plan} timeZone={tz} gem={gem} />
          </section>
          <GemResults tenderId={tender.id} onSummary={setGem} onlyPublished />
          <section className="facts">
            {[
              { icon: "₹", tone: "coal", label: "Estimated value", value: inr(tender.estimatedValue), extra: tender.bidOpeningAt ? `Opens ${formatWhen(tender.bidOpeningAt, tz)}` : null },
              { icon: "∑", tone: "ember", label: "Final costing", value: inr(tender.finalCostingValue), extra: <Status map={APPROVAL} value={tender.approvalStatus} /> },
              { icon: "⛨", tone: "green", label: "EMD Value", value: inr(parseInr(fieldText("emd_fee")) ?? tender.emdExposure), extra: <Status map={EMD} value={tender.emdStatus} /> },
              { icon: "✎", tone: "blue", label: "Open tasks", value: String(openTasks.length), extra: mineCount ? <span className="pill info">{mineCount} for you</span> : <span className="muted">none for you</span> },
            ].map((fact, index) => (
              <article key={fact.label} className={`fact ${fact.tone}`} style={{ "--i": index } as CSSProperties}>
                <span className="fact-icon" aria-hidden>
                  {fact.icon}
                </span>
                <div>
                  <span className="fact-label">{fact.label}</span>
                  <b>{fact.value}</b>
                  <span className="fact-extra">{fact.extra}</span>
                </div>
              </article>
            ))}
          </section>
        </>
      ) : null}

      <nav className="tabs" aria-label="Tender sections">
        {tabs.map(([key, label]) => (
          <Link key={key} to={`/tenders/${tender.id}?tab=${key}`} className={`tab ${tab === key ? "active" : ""}`}>
            {label}
            {tabBadge[key] ? <span className="cnt">{tabBadge[key]}</span> : null}
          </Link>
        ))}
      </nav>

      <div key={tab} className="tab-body">
      {tab === "work" ? (
        <div className="stack sales-work">
          <section className="panel">
            <header className="panel-head">
              <div>
                <h2>Sales costing input</h2>
                <p className="muted">Add your commercial inputs and upload the sales sheet. Workflow, EMD and approval history are hidden on Sales Team logins.</p>
              </div>
            </header>
            <TaskCards
              tenderId={tender.id}
              tasks={salesTasks}
              bgRequiresBoth={data.bgRequiresBoth}
              canAuthorize={false}
              canSendBack={false}
              canAssign={false}
              users={users}
              ctx={ctx}
              emd={null}
            />
          </section>
          <aside className="panel">
            <UploadForm tenderId={tender.id} salesSheet />
          </aside>
        </div>
      ) : null}
      {tab === "brief" ? <ExecutiveBrief tender={tender} users={users} calendar={calendar} /> : null}
      {tab === "stages" && !salesLogin ? (
        <div className="stack">
          {canSendBack && openTasks.length ? (
            <TaskCards tenderId={tender.id} tasks={openTasks} bgRequiresBoth={data.bgRequiresBoth} canAuthorize={false} canSendBack canAssign={canSendBack} canAct={actor.role === "ADMIN"} users={users} salesAssignPeople={data.salesAssignPeople} ctx={ctx} emd={emdDraft} />
          ) : null}
          <StageHistory tender={tender} users={users} calendar={calendar} plan={data.plan} />
        </div>
      ) : null}
      {tab === "overview" && !salesLogin ? (
        <div className="stack">
        <div className="overview">
          <div className="stack">
            <h2 className="section-title">
              Open tasks {mineCount ? <span className="count-badge">{mineCount} for you</span> : null}
            </h2>
            <TaskCards
              tenderId={tender.id}
              tasks={openTasks}
              bgRequiresBoth={data.bgRequiresBoth}
              canAct={actor.role === "ADMIN"}
              canAuthorize={actor.role === "ADMIN" || actor.role === "DEPT_HEAD"}
              canSendBack={canSendBack}
              canAssign={canSendBack}
              users={users}
              salesAssignPeople={data.salesAssignPeople}
              ctx={ctx}
              emd={emdDraft}
            />
            {tender.lateBidAllowed || tender.tasks.some(stepOverdue) ? (
              <section className="panel stack">
                <header className="panel-head">
                  <div>
                    <h2>Step uploads</h2>
                    <p className="muted">Each step owner can upload that step’s document. Overdue steps can upload any file.</p>
                  </div>
                </header>
                {(tender.lateBidAllowed ? tender.tasks : tender.tasks.filter(stepOverdue)).map((task) => {
                  const owner = assigned(task.assigneeIds).includes(actor.id) || actor.role === "ADMIN";
                  return (
                    <div key={task.id}>
                      <h3>{STAGE[task.stage] ?? task.title}</h3>
                      <p className="muted">{names.get(assigned(task.assigneeIds)[0] ?? "") || "Owner"} · {TASK[task.status]?.label ?? task.status}</p>
                      <StepOwnerWork task={task} tender={tender} users={users} names={names} />
                      {owner ? (
                        <BoundForm className="stack">
                          <input type="hidden" name="tenderId" value={tender.id} />
                          <input type="hidden" name="taskId" value={task.id} />
                          <FilePick name="files" label="Upload for this step" hint="Any file for this step, up to 20 MB." multiple accept="" />
                          <Submit name="intent" value="step-upload">
                            Upload
                          </Submit>
                        </BoundForm>
                      ) : (
                        <p className="muted">Waiting on the step owner to upload.</p>
                      )}
                    </div>
                  );
                })}
              </section>
            ) : null}
            {MANAGER_ROLES.includes(actor.role) ? (
              <ManagePanel
                tenderId={tender.id}
                users={users.map((user) => ({ id: user.id, name: user.name, role: user.role }))}
                submitterId={tender.submitterId}
                salesOwnerId={tender.salesOwnerId}
                relevanceApproved={tender.relevanceStatus === "APPROVED"}
                admin={actor.role === "ADMIN"}
                businessLine={data.plan.line}
                bidSubmitted={bidSubmitted}
              />
            ) : null}
            {actor.role === "ADMIN" ? (
              <section className="panel stack">
                <header className="panel-head">
                  <div>
                    <h2>All step fields</h2>
                    <p className="muted">Every step is listed here. Change any value and save that step. The workflow does not move.</p>
                  </div>
                </header>
                {tender.tasks.map((task) => (
                  <StepSave key={task.id} tenderId={tender.id} kind="task" recordId={task.id}>
                    <h3>{STAGE[task.stage] ?? task.title}</h3>
                    <p className="muted">{TASK[task.status]?.label ?? task.status}{task.decision ? ` · ${DECISION[task.decision] ?? task.decision}` : ""}</p>
                    {task.stage === "RELEVANCE" ? (
                      <>
                        <label>
                          Should Coal &amp; Ash pursue this tender?
                          <select key={`decision:${task.decision}:${tender.relevanceStatus}`} name="decision" defaultValue={task.decision === "APPROVED" || task.decision === "REJECTED" ? task.decision : tender.relevanceStatus === "APPROVED" || tender.relevanceStatus === "REJECTED" ? tender.relevanceStatus : ""}>
                            <option value="">Not decided</option>
                            <option value="APPROVED">Yes, approve</option>
                            <option value="REJECTED">No, reject</option>
                          </select>
                        </label>
                        <label>
                          Assign Sales person
                          <select key={`sales:${tender.salesOwnerId ?? ""}`} name="salesOwnerId" defaultValue={tender.salesOwnerId ?? ""}>
                            <option value="">Choose who owns Sales costing for this tender</option>
                            {users
                              .filter((user) => user.active)
                              .slice()
                              .sort((a, b) => a.name.localeCompare(b.name))
                              .map((user) => (
                                <option key={user.id} value={user.id}>
                                  {user.name}
                                </option>
                              ))}
                          </select>
                        </label>
                      </>
                    ) : null}
                    <label>
                      Notes
                      <textarea name="comments" rows={2} defaultValue={task.comments} />
                    </label>
                    <StepOwnerWork task={task} tender={tender} users={users} names={names} />
                  </StepSave>
                ))}
                {tender.approvals.map((approval) => (
                  <StepSave key={approval.id} tenderId={tender.id} kind="approval" recordId={approval.id}>
                    <h3>{STAGE[approval.stage] ?? approval.stage} decision</h3>
                    <p className="muted">{DECISION[approval.decision] ?? approval.decision} · {names.get(approval.approverId) ?? "Unknown"}</p>
                    <label>
                      Comments
                      <textarea name="comments" rows={2} defaultValue={approval.comments} />
                    </label>
                  </StepSave>
                ))}
                {tender.costings.map((record) => {
                  const task = tender.tasks.find((item) => item.stage === record.stage);
                  const ownerFiles = task ? ownerStepFiles(task, tender, users) : [];
                  const sheet = ownerFiles.find((document) => document.id === record.documentId) ?? ownerFiles[0];
                  return (
                    <div key={record.id}>
                      <h3>{STAGE[record.stage] ?? record.stage} · v{record.version}</h3>
                      <BoundCosting
                        tenderId={tender.id}
                        recordId={record.id}
                        amount={record.amount}
                        assumptions={record.assumptions}
                        documentId={sheet?.id}
                        documentName={sheet?.fileName}
                      />
                    </div>
                  );
                })}
                <StepSave tenderId={tender.id} kind="requirement">
                  <h3>Requirement check</h3>
                  <p className="muted">
                    {(() => {
                      const task = tender.tasks.find((item) => item.stage === "EMD_CLARIFICATION");
                      return task ? `${TASK[task.status]?.label ?? task.status}${task.decision ? ` · ${task.decision}` : ""}` : "Not started";
                    })()}
                  </p>
                  <label>
                    Instrument
                    <select name="instrumentType" defaultValue={tender.emd?.instrumentType || tender.emdType || "UNCLEAR"}>
                      <option value="BG">Bank Guarantee</option>
                      <option value="ISB">ISB / Surety Bond</option>
                      <option value="DD">Demand Draft</option>
                      <option value="ONLINE">NEFT/RTGS</option>
                      <option value="EXEMPTION">Exemption</option>
                      <option value="OTHER">Other</option>
                      <option value="UNCLEAR">Not confirmed</option>
                    </select>
                  </label>
                  <label>
                    Why this type
                    <textarea name="notes" rows={2} defaultValue={tender.tasks.find((item) => item.stage === "EMD_CLARIFICATION")?.comments || tender.emd?.notes || ""} />
                  </label>
                  {(() => {
                    const request = parseBgRequest(tender.emd?.bgRequest);
                    const fields: [string, string, string][] = [
                      ["bg_letterDate", "Letter date", request?.letterDate || ""],
                      ["bg_beneficiaryName", "Name of the beneficiary", request?.beneficiaryName || ""],
                      ["bg_beneficiaryCin", "CIN number", request?.beneficiaryCin || ""],
                      ["bg_beneficiaryAddress", "Address and description", request?.beneficiaryAddress || ""],
                      ["bg_contractSummary", "Contract summary", request?.contractSummary || ""],
                      ["bg_amount", "Amount of BG to be issued", request?.amount || ""],
                      ["bg_marginPercent", "Margin % for the FD", request?.marginPercent || ""],
                      ["bg_percent", "% of BG to be issued", request?.percent || ""],
                      ["bg_expiryDate", "BG expiry date", request?.expiryDate || ""],
                      ["bg_claimExpiryDate", "BG claim expiry date", request?.claimExpiryDate || ""],
                      ["bg_bankName", "Bank name", request?.bankName || ""],
                      ["bg_bankBranch", "Branch", request?.bankBranch || ""],
                      ["bg_accountNumber", "Account number", request?.accountNumber || ""],
                      ["bg_accountName", "Beneficiary name (as in bank)", request?.accountName || ""],
                      ["bg_ifsc", "IFSC code", request?.ifsc || ""],
                    ];
                    return fields.map(([name, label, value]) => (
                      <label key={name}>
                        {label}
                        {name === "bg_beneficiaryAddress" || name === "bg_contractSummary" ? (
                          <textarea name={name} rows={2} defaultValue={value} />
                        ) : (
                          <input name={name} type={name.endsWith("Date") ? "date" : "text"} defaultValue={value} />
                        )}
                      </label>
                    ));
                  })()}
                  {(() => {
                    const task = tender.tasks.find((item) => item.stage === "EMD_CLARIFICATION");
                    const docs = task ? ownerStepFiles(task, tender, users) : [];
                    if (!docs.length) return <p className="muted">No EMD document uploaded by the step owner.</p>;
                    return (
                      <ul>
                        {docs.map((document) => (
                          <li key={document.id}>
                            <a href={documentUrl(document.id)} target="_blank" rel="noreferrer">
                              {document.fileName}
                            </a>
                          </li>
                        ))}
                      </ul>
                    );
                  })()}
                </StepSave>
                <StepSave tenderId={tender.id} kind="emd">
                  <h3>EMD</h3>
                  <label>
                    Instrument
                    <select name="instrumentType" defaultValue={tender.emd?.instrumentType || tender.emdType || "UNCLEAR"}>
                      <option value="BG">Bank Guarantee</option>
                      <option value="ISB">ISB / Surety Bond</option>
                      <option value="DD">Demand Draft</option>
                      <option value="ONLINE">NEFT/RTGS</option>
                      <option value="EXEMPTION">Exemption</option>
                      <option value="OTHER">Other</option>
                      <option value="UNCLEAR">Not confirmed</option>
                    </select>
                  </label>
                  <label>
                    Amount
                    <input name="amount" defaultValue={tender.emd?.amount || ""} />
                  </label>
                  <label>
                    Stamp amount
                    <input name="stampAmount" defaultValue={tender.emd?.stampAmount || ""} />
                  </label>
                  <label>
                    Beneficiary
                    <input name="beneficiary" defaultValue={tender.emd?.beneficiary || ""} />
                  </label>
                  <label>
                    Reference
                    <input name="referenceNumber" defaultValue={tender.emd?.referenceNumber || ""} />
                  </label>
                  <label>
                    Exemption basis
                    <textarea name="exemptionBasis" rows={2} defaultValue={tender.emd?.exemptionBasis || ""} />
                  </label>
                  <label>
                    Notes
                    <textarea name="notes" rows={2} defaultValue={tender.emd?.notes || ""} />
                  </label>
                  <label>
                    Authority note
                    <input name="authorityNote" defaultValue={tender.emd?.authorityNote || ""} />
                  </label>
                  <label className="check">
                    <input type="checkbox" name="submittedToAuthority" value="yes" defaultChecked={Boolean(tender.emd?.submittedToAuthority)} />
                    Submitted to the tendering authority
                  </label>
                </StepSave>
                <StepSave tenderId={tender.id} kind="bid">
                  <h3>Bid</h3>
                  <label>
                    Status
                    <select name="status" defaultValue={tender.bid?.status || "NOT_YET_SUBMITTED"}>
                      <option value="NOT_YET_SUBMITTED">Not yet submitted</option>
                      <option value="BID_SUBMITTED_EVIDENCE_PENDING">Submitted, evidence pending</option>
                      <option value="BID_SUBMITTED_EVIDENCE_RECORDED">Submitted, evidence recorded</option>
                    </select>
                  </label>
                  <label>
                    Reference
                    <input name="referenceNumber" defaultValue={tender.bid?.referenceNumber || ""} />
                  </label>
                  <label>
                    Notes
                    <textarea name="notes" rows={2} defaultValue={tender.bid?.notes || ""} />
                  </label>
                  {(() => {
                    const task = tender.tasks.find((item) => item.stage === "BID_SUBMISSION");
                    const docs = task ? ownerStepFiles(task, tender, users) : [];
                    if (!docs.length) return <p className="muted">No acknowledgement uploaded by the step owner.</p>;
                    return (
                      <ul>
                        {docs.map((document) => (
                          <li key={document.id}>
                            <a href={documentUrl(document.id)} target="_blank" rel="noreferrer">
                              {document.fileName}
                            </a>
                          </li>
                        ))}
                      </ul>
                    );
                  })()}
                </StepSave>
                <FieldEditor tenderId={tender.id} fields={editorFields} locked={false} onSaved={() => void reload()} />
              </section>
            ) : null}
          </div>
          <aside className="stack">
            <section className="panel">
              <header className="panel-head">
                <div>
                  <h2>Bid readiness</h2>
                  <p className="muted">{checklist.every((item) => item.ok) ? "Everything is in place" : "Outstanding items and who owns them"}</p>
                </div>
                <Ring done={checklist.filter((item) => item.ok).length} total={checklist.length} />
              </header>
              <ul className="checklist">
                {checklist.map((item, index) => (
                  <li key={item.label} className={item.ok ? "ok" : "no"} style={{ "--r": index } as CSSProperties}>
                    <span className="check-mark" aria-hidden>
                      {item.ok ? "✓" : "!"}
                    </span>
                    <span>
                      {item.label}
                      {item.ok ? null : <small>{item.gap} Owner: {item.owner}</small>}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="muted fine">Ready to bid is an internal check. Only the recorded portal submission counts as a bid.</p>
            </section>
            <section className="panel">
              <h2>Branch status</h2>
              <dl className="kv">
                <dt>Relevance</dt>
                <dd>
                  <Status map={RELEVANCE} value={tender.relevanceStatus} />
                  {tender.relevanceOverdue ? <span className="pill bad">Overdue</span> : null}
                </dd>
                <dt>Costing</dt>
                <dd>
                  <Status map={COSTING} value={tender.costingStatus} />
                </dd>
                <dt>EMD</dt>
                <dd>
                  <Status map={EMD} value={tender.emdStatus} />
                </dd>
                <dt>Bid</dt>
                <dd>
                  <Status map={BID} value={tender.bidStatus} />
                </dd>
                <dt>Submitter</dt>
                <dd>{tender.submitterId ? names.get(tender.submitterId) : <span className="muted">Not assigned</span>}</dd>
              </dl>
            </section>
          </aside>
        </div>
        <section className="panel">
          <header className="panel-head">
            <div>
              <h2>Tasks overview</h2>
              <p className="muted">Every step on this tender, including finished ones. Open a card from My worklist and it lands on that step.</p>
            </div>
            <span className="count-badge">{tender.tasks.length}</span>
          </header>
          <ul className="tc-grid">
            {[...tender.tasks]
              .sort((a, b) => Number(WORKABLE.includes(b.status)) - Number(WORKABLE.includes(a.status)) || a.createdAt.getTime() - b.createdAt.getTime())
              .map((task, index) => {
                const open = WORKABLE.includes(task.status);
                const late = Boolean(open && task.dueAt && task.dueAt < now);
                const owners = assigned(task.assigneeIds).map((userId) => names.get(userId) ?? "Unknown").join(", ");
                const tone = late ? "red" : task.status === "COMPLETED" ? "green" : open ? "blue" : "gray";
                return (
                  <li key={task.id} id={open ? undefined : `task-${task.id}`} className={`tc-card tone-${tone}${focusTask === task.id ? " is-open" : ""}`} style={{ "--r": index } as CSSProperties}>
                    <div className="tc-main">
                      <span className="tc-top">
                        <span className="tc-no">{index + 1}</span>
                        <span className="tc-ref">{STAGE[task.stage] ?? task.stage}</span>
                        <Status map={TASK} value={task.status === "CANCELLED" && open ? "IN_PROGRESS" : task.status} />
                      </span>
                      <span className="tc-title">{task.title}</span>
                      <span className="tc-client">{owners || "No owner assigned"}</span>
                      <span className="tc-facts">
                        <span>
                          <small>Due</small>
                          <b>{formatWhen(task.dueAt, tz)}</b>
                        </span>
                        <span>
                          <small>Done</small>
                          <b>{task.completedAt ? formatWhen(task.completedAt, tz) : "—"}</b>
                        </span>
                        <span>
                          <small>Decision</small>
                          <b>{task.decision ? DECISION[task.decision] ?? task.decision : "—"}</b>
                        </span>
                      </span>
                      {task.completedById ? <span className="muted">Completed by {names.get(task.completedById) ?? "Unknown"}</span> : null}
                      {late ? <span className="tc-late">● Overdue{task.dueAt ? ` · due ${formatWhen(task.dueAt, tz)}` : ""}</span> : null}
                      {task.wasOverdue && task.completedAt ? <span className="muted">Finished after the SLA</span> : null}
                      {task.comments ? <span className="muted">{task.comments}</span> : null}
                    </div>
                  </li>
                );
              })}
          </ul>
        </section>
        </div>
      ) : null}

      {tab === "details" ? (
        <>
          <div className="detail-split">
            <NoticePane
              document={notice ?? tender.documents[0] ?? null}
              tenderId={tender.id}
              canUpload={!notice && (EDITOR_ROLES.includes(actor.role) || actor.id === tender.createdById)}
              reload={() => void reload()}
            />
            <FieldEditor
              tenderId={tender.id}
              fields={editorFields}
              locked={!fieldEditor}
              validationTaskId={openTasks.find((task) => task.stage === "DATA_VALIDATION" && (task.mine || actor.role === "ADMIN"))?.id ?? null}
              justUploaded={query.new === "1"}
              onSaved={() => void reload()}
            />
          </div>
          <OcrResults documents={tender.documents} tenderId={tender.id} canRun={canAddDocs} reload={() => void reload()} />
        </>
      ) : null}

      {tab === "documents" ? (
        <div className="overview">
          <div className="stack">
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>File</th>
                    <th>Type</th>
                    <th>Pages</th>
                    <th>Uploaded</th>
                    {actor.role === "ADMIN" ? <th></th> : null}
                  </tr>
                </thead>
                <tbody>
                  {tender.documents.length === 0 ? (
                    <tr>
                      <td colSpan={actor.role === "ADMIN" ? 5 : 4} className="empty">
                        No files stored.
                      </td>
                    </tr>
                  ) : null}
                  {tender.documents.map((document) => (
                    <tr key={document.id}>
                      <td>
                        <a href={documentUrl(document.id)} target="_blank" rel="noreferrer">
                          {document.fileName}
                        </a>
                      </td>
                      <td>
                        {DOC_TYPE[document.docType] ?? document.docType}
                        {document.version > 1 ? <span className="muted"> · v{document.version}</span> : null}
                      </td>
                      <td>{document.pageCount || "—"}</td>
                      <td>
                        {formatWhen(document.uploadedAt, tz)}
                        <div className="muted">{names.get(document.uploadedById) ?? "System"}</div>
                      </td>
                      {actor.role === "ADMIN" ? (
                        <td>
                          <DeleteDocument tenderId={tender.id} documentId={document.id} name={document.fileName} />
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {notice && (notice.mimeType === "application/pdf" || notice.fileName.toLowerCase().endsWith(".pdf")) ? (
              <section className="panel">
                <h2>Tender notice preview</h2>
                <div className="preview">
                  <Suspense fallback={<Loading />}>
                    <PdfViewer src={documentUrl(notice.id)} name={notice.fileName} />
                  </Suspense>
                </div>
              </section>
            ) : null}
            <OcrResults documents={tender.documents} tenderId={tender.id} canRun={canAddDocs} reload={() => void reload()} />
          </div>
          <aside>
            {canAddDocs && !(salesLogin && tender.salesOwnerId === actor.id) ? (
              <section className="panel">
                <UploadForm tenderId={tender.id} />
              </section>
            ) : salesLogin && tender.salesOwnerId === actor.id ? (
              <section className="panel">
                <UploadForm tenderId={tender.id} salesSheet />
              </section>
            ) : null}
          </aside>
        </div>
      ) : null}

      {tab === "costing" && !salesLogin ? (
        <div className="split-2">
          <section className="panel">
            <h2>Costing versions</h2>
            {tender.costings.length === 0 ? <p className="empty">No costing sheet yet.</p> : null}
            <ul className="timeline">
              {tender.costings.map((record, index) => (
                <li key={record.id} style={{ "--r": index } as CSSProperties}>
                  <strong>
                    v{record.version} · {STAGE[record.stage] ?? record.stage}
                    {record.amount != null ? ` · ${inr(record.amount)}` : ""}
                  </strong>
                  <small>
                    {names.get(record.createdById)} · {formatWhen(record.createdAt, tz)}
                    {record.documentId ? (
                      <>
                        {" · "}
                        <a href={documentUrl(record.documentId)} target="_blank" rel="noreferrer">
                          sheet
                        </a>
                      </>
                    ) : null}
                  </small>
                  <p>{record.assumptions}</p>
                  {actor.role === "ADMIN" ? (
                    <BoundCosting
                      tenderId={tender.id}
                      recordId={record.id}
                      amount={record.amount}
                      assumptions={record.assumptions}
                      documentId={(() => {
                        const task = tender.tasks.find((item) => item.stage === record.stage);
                        const files = task ? ownerStepFiles(task, tender, users) : [];
                        return (files.find((document) => document.id === record.documentId) ?? files[0])?.id;
                      })()}
                      documentName={(() => {
                        const task = tender.tasks.find((item) => item.stage === record.stage);
                        const files = task ? ownerStepFiles(task, tender, users) : [];
                        return (files.find((document) => document.id === record.documentId) ?? files[0])?.fileName;
                      })()}
                    />
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
          <div className="stack">
            <section className="panel">
              <h2>Bid submission</h2>
              {tender.bid && tender.bid.status !== "NOT_YET_SUBMITTED" ? (
                <dl className="kv">
                  <dt>Status</dt>
                  <dd>
                    <Status map={BID} value={tender.bid.status} />
                  </dd>
                  <dt>Submitted</dt>
                  <dd>{formatWhen(tender.bid.submittedAt, tz)}</dd>
                  <dt>Reference</dt>
                  <dd>{tender.bid.referenceNumber || "—"}</dd>
                  <dt>Evidence</dt>
                  <dd>
                    {tender.bid.evidenceDocumentId ? (
                      <a href={documentUrl(tender.bid.evidenceDocumentId)} target="_blank" rel="noreferrer">
                        Open acknowledgement
                      </a>
                    ) : tender.bid.exceptionReason ? (
                      `Authorized exception: ${tender.bid.exceptionReason}`
                    ) : (
                      "Not uploaded"
                    )}
                  </dd>
                </dl>
              ) : (
                <p className="empty">Nothing recorded yet.</p>
              )}
            </section>
          </div>
        </div>
      ) : null}

      {tab === "emd" && !salesLogin ? (
        <div className="stack">
          <TaskCards
            tenderId={tender.id}
            tasks={openTasks.filter((task) => task.stage.startsWith("EMD_"))}
            bgRequiresBoth={data.bgRequiresBoth}
            canAct={actor.role === "ADMIN"}
            canAuthorize={actor.role === "ADMIN" || actor.role === "DEPT_HEAD"}
            canSendBack={canSendBack}
            canAssign={canSendBack}
            users={users}
            ctx={ctx}
            emd={emdDraft}
          />
          <section className="panel">
            <h2>EMD</h2>
            {tender.emd ? (
              <dl className="kv">
                <dt>Instrument</dt>
                <dd>{EMD_TYPE[tender.emd.instrumentType] ?? tender.emd.instrumentType}</dd>
                <dt>Preparation</dt>
                <dd>{EMD_PREP[tender.emd.preparationStatus] ?? tender.emd.preparationStatus}</dd>
                <dt>Amount</dt>
                <dd>{tender.emd.amount || "—"}</dd>
                <dt>Reference</dt>
                <dd>{tender.emd.referenceNumber || "—"}</dd>
                <dt>Beneficiary</dt>
                <dd>{tender.emd.beneficiary || "—"}</dd>
                {tender.emd.exemptionBasis ? (
                  <>
                    <dt>Exemption basis</dt>
                    <dd>{tender.emd.exemptionBasis}</dd>
                  </>
                ) : null}
                <dt>To authority</dt>
                <dd>{tender.emd.submittedToAuthority ? `Submitted. ${tender.emd.authorityNote}` : "Not recorded"}</dd>
                {tender.emd.documentId ? (
                  <>
                    <dt>Evidence</dt>
                    <dd>
                      <a href={documentUrl(tender.emd.documentId)} target="_blank" rel="noreferrer">
                        Open
                      </a>
                    </dd>
                  </>
                ) : null}
              </dl>
            ) : (
              <p className="empty">EMD starts when relevance is approved.</p>
            )}
            <ConvertToSd
              tenderId={tender.id}
              amount={tender.emd?.amount || ""}
              sdAmount={tender.emd?.sdAmount ?? null}
              converted={Boolean(tender.emd?.convertedToSd)}
              canConvert={SD_EDITORS.includes(actor.role)}
              onDone={() => void reload()}
            />
          </section>
          {(() => {
            const request = parseBgRequest(tender.emd?.bgRequest);
            if (!request) return null;
            const rows: [string, string][] = [
              ["Letter date", request.letterDate],
              ["Beneficiary", request.beneficiaryName],
              ["CIN", request.beneficiaryCin],
              ["Address", request.beneficiaryAddress],
              ["Contract", request.contractSummary],
              ["Bank", [request.bankName, request.bankBranch].filter(Boolean).join(", ")],
              ["Account", [request.accountName, request.accountNumber].filter(Boolean).join(" · ")],
              ["IFSC", request.ifsc],
              ["Percent", request.percent],
              ["Amount", request.amount],
              ["Margin", request.marginPercent],
              ["Expiry", request.expiryDate],
              ["Claim expiry", request.claimExpiryDate],
            ];
            return (
              <section className="panel">
                <header className="panel-head">
                  <h2>Bank guarantee</h2>
                  <Link className="btn ghost" to={`/tenders/${tender.id}/bg-letter`} target="_blank">
                    Open letters
                  </Link>
                </header>
                <dl className="kv">
                  {rows
                    .filter(([, value]) => value.trim())
                    .map(([label, value]) => (
                      <Fragment key={label}>
                        <dt>{label}</dt>
                        <dd>{value}</dd>
                      </Fragment>
                    ))}
                </dl>
              </section>
            );
          })()}
        </div>
      ) : null}

      {tab === "history" && !salesLogin ? (
        <div className="stack">
          <section className="panel">
            <h2>Where it is now</h2>
            {(() => {
              const emdStage = (stage: string) => stage.startsWith("EMD_");
              const current = openTasks.filter((task) => !emdStage(task.stage));
              const owners = [...new Set(current.flatMap((task) => task.assignees.split(", ").map((name) => name.trim()).filter((name) => name && name !== "Unknown")))];
              if (!current.length) {
                return (
                  <p className="empty">
                    Nothing is pending. This tender is {OVERALL[tender.overallStatus]?.label ?? tender.overallStatus}.
                  </p>
                );
              }
              return (
                <>
                  <p>
                    Pending at <b>{[...new Set(current.map((task) => STAGE[task.stage] ?? task.title))].join(", ")}</b>
                    {" with "}
                    <b>{owners.join(", ") || "no owner assigned"}</b>.
                  </p>
                  <ul className="timeline">
                    {current.map((task, index) => (
                      <li key={task.id} style={{ "--r": index } as CSSProperties} className={task.late ? "bad" : "warn"}>
                        <strong>{STAGE[task.stage] ?? task.title}</strong>
                        <small>
                          Pending with {task.assignees || "no owner"} · <Status map={TASK} value={task.status} />
                          {task.due ? ` · due ${task.due}` : ""} {task.remaining}
                        </small>
                        <p>{task.title}</p>
                      </li>
                    ))}
                  </ul>
                </>
              );
            })()}
          </section>
          <div className="split-2">
          <div className="stack">
            <section className="panel">
              <h2>Decisions</h2>
              {tender.approvals.length === 0 ? <p className="empty">No decisions yet.</p> : null}
              <ul className="timeline">
                {tender.approvals
                  .filter((approval) => !approval.stage.startsWith("EMD_"))
                  .map((approval, index) => (
                  <li key={approval.id} style={{ "--r": index } as CSSProperties} className={approval.decision === "APPROVED" ? "good" : approval.decision === "REJECTED" ? "bad" : "warn"}>
                    <strong>
                      {STAGE[approval.stage] ?? approval.stage}: {DECISION[approval.decision] ?? approval.decision}
                    </strong>
                    <small>
                      {names.get(approval.approverId)} · {formatWhen(approval.createdAt, tz)}
                    </small>
                    {approval.comments ? <p>{approval.comments}</p> : null}
                  </li>
                ))}
              </ul>
            </section>
            <section className="panel">
              <h2>Tasks</h2>
              <div className="table-wrap flat">
                <table>
                  <thead>
                    <tr>
                      <th>Task</th>
                      <th>Status</th>
                      <th>Due / done</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tender.tasks
                      .filter((task) => task.branch !== "EMD" && !task.stage.startsWith("EMD_"))
                      .map((task) => (
                      <tr key={task.id}>
                        <td>
                          {task.title}
                          <div className="muted">{assigned(task.assigneeIds).map((userId) => names.get(userId) ?? "Unknown").join(", ")}</div>
                        </td>
                        <td>
                          <Status map={TASK} value={task.status} />
                          {task.wasOverdue ? <div className="muted">Breached SLA</div> : null}
                        </td>
                        <td>{formatWhen(task.completedAt ?? task.dueAt, tz)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
          <div className="stack">
            <section className="panel">
              <h2>Audit trail</h2>
              <ul className="timeline">
                {tender.audits.map((entry, index) => (
                  <li key={entry.id} style={{ "--r": Math.min(index, 12) } as CSSProperties}>
                    <strong>{entry.action}</strong>
                    <small>
                      {entry.actorName || "System"} · {formatWhen(entry.createdAt, tz)}
                    </small>
                    {entry.detail ? <p>{entry.detail}</p> : null}
                  </li>
                ))}
              </ul>
            </section>
            <section className="panel">
              <h2>Emails sent</h2>
              {tender.notifications.length === 0 ? <p className="empty">No emails yet.</p> : null}
              <ul className="timeline">
                {tender.notifications.map((note, index) => (
                  <li key={note.id} style={{ "--r": Math.min(index, 12) } as CSSProperties} className={note.status === "FAILED" ? "bad" : ""}>
                    <strong>{note.subject}</strong>
                    <small>
                      {note.recipientName || note.recipientEmail} · {note.status.toLowerCase()} · {formatWhen(note.createdAt, tz)}
                    </small>
                  </li>
                ))}
              </ul>
            </section>
          </div>
        </div>
        </div>
      ) : null}
      </div>
    </>
  );
}

function formatOcr(raw: string) {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function OcrResults({ documents, tenderId, canRun, reload }: { documents: TenderDocument[]; tenderId: string; canRun: boolean; reload: () => void }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: string; text: string } | null>(null);
  const shown = documents.filter((document) => {
    const raw = document.ocrJson?.trim();
    return Boolean(raw && raw !== "PENDING");
  });
  if (!shown.length) return null;
  // A document whose last Unfyd answer holds no extract (file not downloaded, service error, no fields).
  const unread = shown.filter((document) => !/"Extracted_Data"\s*:\s*\[\s*\{/.test(document.ocrJson ?? "")).length;
  const runAgain = async () => {
    setBusy(true);
    const form = new FormData();
    form.set("tenderId", tenderId);
    const result = await postAction("reextract-documents", form);
    setBusy(false);
    setMessage(result?.error ? { tone: "bad", text: result.error } : { tone: "good", text: result?.ok ?? "Sent to Unfyd again." });
    reload();
  };
  return (
    <section className="panel stack">
      <h2>OCR result</h2>
      {unread && canRun ? (
        <div className="ocr-rerun">
          <span>
            Unfyd did not read {unread} of {shown.length} document{shown.length === 1 ? "" : "s"}.
          </span>
          <button type="button" className="btn" onClick={() => void runAgain()} disabled={busy}>
            {busy ? "Sending…" : "Run Unfyd again"}
          </button>
        </div>
      ) : null}
      {message ? <p className={`banner ${message.tone}`}>{message.text}</p> : null}
      <p className="muted">This JSON is also emailed to sathishkumar.r@refex.co.in.</p>
      {shown.map((document) => (
        <div key={document.id}>
          <p className="muted">{document.fileName}</p>
          <pre className="ocr-json">{formatOcr(document.ocrJson || "")}</pre>
        </div>
      ))}
    </section>
  );
}

/** Upload of documents downloaded from the tender's website; they become the tender documents and go to Unfyd. */
function SourceDocumentsUpload({ tenderId, reload }: { tenderId: string; reload: () => void }) {
  const [state, action] = useActionState(async (previous: ActionState, formData: FormData) => {
    const result = await taskAction(previous, formData);
    if (result?.ok) reload();
    return result;
  }, null as ActionState);
  return (
    <form action={action} className="tender-docs-upload">
      <input type="hidden" name="tenderId" value={tenderId} />
      <input type="hidden" name="docType" value="NOTICE" />
      <label>
        Downloaded tender documents
        <input name="files" type="file" multiple accept=".pdf,.png,.jpg,.jpeg,.webp,.tif,.tiff,.xls,.xlsx,.txt" required />
      </label>
      <Submit name="intent" value="add-docs">
        Upload and extract
      </Submit>
      {state?.error ? <p className="banner bad">{state.error}</p> : null}
    </form>
  );
}

function NoticeUpload({ tenderId, reload }: { tenderId: string; reload: () => void }) {
  const [state, action] = useActionState(async (previous: ActionState, formData: FormData) => {
    const result = await taskAction(previous, formData);
    if (result?.ok) reload();
    return result;
  }, null as ActionState);
  return (
    <form action={action} className="stack">
      <p className="empty">Choose the tender notice. It is stored on this tender. No portal code is needed.</p>
      {state?.error ? <p className="banner bad">{state.error}</p> : null}
      <input type="hidden" name="tenderId" value={tenderId} />
      <input type="hidden" name="docType" value="NOTICE" />
      <label>
        Tender file
        <input name="files" type="file" accept=".pdf,.png,.jpg,.jpeg,.webp,.tif,.tiff,.doc,.docx,.txt" required />
      </label>
      <Submit name="intent" value="add-docs">
        Add tender file
      </Submit>
    </form>
  );
}

function NoticePane({ document, tenderId, canUpload, reload }: { document: TenderDocument | null; tenderId: string; canUpload: boolean; reload: () => void }) {
  const name = document?.fileName ?? "";
  const mime = (document?.mimeType ?? "").toLowerCase();
  const lower = name.toLowerCase();
  const pdf = mime === "application/pdf" || lower.endsWith(".pdf");
  const image = mime.startsWith("image/") || /\.(png|jpe?g|gif|webp)$/.test(lower);
  const src = document ? documentUrl(document.id) : "";
  const preview = Boolean(document && (pdf || image));
  return (
    <aside className={`panel notice-pane${preview ? "" : " is-empty"}`}>
      <header className="panel-head">
        <div>
          <h2>Tender file</h2>
          <p className="muted">{document ? name : "No file stored"}</p>
        </div>
        {document ? (
          <a className="btn ghost" href={src} target="_blank" rel="noreferrer">
            Open
          </a>
        ) : null}
      </header>
      {document && pdf ? (
        <Suspense fallback={<div className="notice-frame pdfv-state">Loading the viewer…</div>}>
          <PdfViewer src={src} name={name} />
        </Suspense>
      ) : null}
      {document && image ? <img className="notice-frame" alt={name} src={src} /> : null}
      {document && !pdf && !image ? <p className="empty">This file cannot be shown here. Use Open to view it.</p> : null}
      {!document && canUpload ? <NoticeUpload tenderId={tenderId} reload={reload} /> : null}
      {!document && !canUpload ? <p className="empty">Upload the tender notice on the Documents tab to see it beside these fields.</p> : null}
    </aside>
  );
}

const META_PATHS: Record<string, string> = {
  client: "M3 21h18M5 21V7l7-4 7 4v14M9 9h1M14 9h1M9 13h1M14 13h1M10 21v-4h4v4",
  pin: "M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21zM12 12a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z",
  globe: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3c2.5 2.8 3.8 5.8 3.8 9s-1.3 6.2-3.8 9c-2.5-2.8-3.8-5.8-3.8-9S9.5 5.8 12 3z",
  hash: "M5 9h14M5 15h14M10 3 8 21M16 3l-2 18",
  clock: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2",
};

function MetaIcon({ name }: { name: string }) {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={META_PATHS[name]} />
    </svg>
  );
}

function Ring({ done, total }: { done: number; total: number }) {
  const share = total ? done / total : 0;
  return (
    <span className={`ring ${share === 1 ? "full" : ""}`} style={{ "--p": share } as CSSProperties} aria-label={`${done} of ${total} checks passed`}>
      <svg viewBox="0 0 44 44" aria-hidden>
        <circle className="ring-track" cx="22" cy="22" r="18" />
        <circle className="ring-fill" cx="22" cy="22" r="18" />
      </svg>
      <b>
        {done}/{total}
      </b>
    </span>
  );
}

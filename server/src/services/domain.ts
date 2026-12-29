import { db, type Lazy, type Tx, type WorkflowTask } from "../db";
import { maybeScheduledSync } from "./refexone-directory";
import { addBusinessMinutes, businessMinutesBetween, dayLengthMinutes, formatWhen, parseClock, type Calendar } from "../utils/calendar";
import { effectiveValue, extractFields, parseDateTime, parseInr, type FieldHit, type PageText } from "./extract";
import { NOT_FOUND, TENDER_FIELDS } from "../utils/fields";
import { allowedUpload, deleteStored, pagesFromBuffer, sha256, storeFile } from "./files";
import { extractUploadedFile, overlayHits } from "./ocr";
import { CLOSED_OVERALL, CREATOR_ROLES, EDITOR_ROLES, MANAGER_ROLES, OPEN_TASK, STAGE as STAGE_NAME, WORKABLE } from "../utils/labels";
import { BUSINESS_LINES, detectLine, ownersFor, SALES_ASSIGN_EXTRA_EMAILS, type BusinessLine } from "./team";
import { emailsFor, isStepAction, mailOcrResult, notifyAddresses, notifyStepMoved, retryFailedMail } from "./notify";
import { phonesFor, queueWhatsApp, retryFailedWhatsApp } from "./whatsapp";

export class WorkflowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowError";
  }
}

export type Actor = {
  id: string;
  name: string;
  email: string;
  role: string;
  personKey: string;
};

type FieldRow = {
  fieldKey: string;
  label: string;
  extractedValue: string;
  correctedValue: string;
  correctedAt: Date | null;
  validationStatus: string;
  critical: boolean;
};

const POLICY_FOR: Record<string, string> = {
  EMD_BG: "EMD",
  EMD_ISB: "EMD",
  EMD_EXEMPTION: "EMD",
  EMD_OTHER: "EMD",
};

const EMD_READY = ["COMPLETED", "SUBMITTED_EVIDENCE"];

export async function getCalendar(): Promise<Calendar> {
  const settings = await db.calendarSettings.findUnique({ where: { id: "default" } });
  const holidays = await db.holiday.findMany();
  const startMin = parseClock(settings?.workStart ?? "09:00");
  const endMin = parseClock(settings?.workEnd ?? "18:00");
  const days = (settings?.workingDays ?? "1,2,3,4,5")
    .split(",")
    .map((day: string) => Number(day))
    .filter((day: number) => day >= 1 && day <= 7);
  return {
    timeZone: settings?.timezone ?? "Asia/Kolkata",
    startMin,
    endMin: endMin > startMin ? endMin : startMin + 540,
    workingDays: new Set(days.length ? days : [1, 2, 3, 4, 5]),
    holidays: new Set(holidays.map((holiday) => holiday.date)),
  };
}

async function minutesFor(stage: string, calendar: Calendar) {
  const policy = await db.slaPolicy.findUnique({ where: { stage: POLICY_FOR[stage] ?? stage } });
  if (!policy) return dayLengthMinutes(calendar);
  if (policy.durationUnit === "HOURS") return policy.durationValue * 60;
  return policy.durationValue * dayLengthMinutes(calendar);
}

function parseIds(value: string) {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

async function assertOpen(actor: Actor, task: { id: string; assigneeIds: string; status: string }) {
  // An administrator can complete or correct any open step, including one assigned to someone else.
  if (actor.role !== "ADMIN" && !parseIds(task.assigneeIds).includes(actor.id)) {
    throw new WorkflowError("This task is assigned to someone else.");
  }
  if (task.status === "CANCELLED") {
    await reopenTask(task);
    return;
  }
  if (!OPEN_TASK.includes(task.status)) throw new WorkflowError("This task is already closed.");
}

/** A finished tender used to cancel its tasks. Put one back to in progress so it can be saved. */
async function reopenTask(task: { id: string; status: string }) {
  if (task.status !== "CANCELLED") return;
  await db.workflowTask.update({ where: { id: task.id }, data: { status: "IN_PROGRESS" } });
  task.status = "IN_PROGRESS";
}

async function audit(
  client: Tx,
  entry: {
    tenderId?: string;
    actor: Actor;
    action: string;
    entity: string;
    detail?: string;
    before?: string;
    after?: string;
  },
) {
  await client.auditLog.create({
    data: {
      tenderId: entry.tenderId,
      actorId: entry.actor.id,
      actorName: entry.actor.name,
      action: entry.action,
      entity: entry.entity,
      detail: (entry.detail ?? "").slice(0, 8000),
      before: (entry.before ?? "").slice(0, 8000),
      after: (entry.after ?? "").slice(0, 8000),
    },
  });
  if (entry.tenderId && isStepAction(entry.action)) {
    const { tenderId, action, actor, detail } = entry;
    // P2P-style step email (completed step → next step). Sent after a short pause so a surrounding
    // transaction has committed and the next step's tasks exist.
    setTimeout(() => {
      notifyStepMoved({ tenderId, action, actorId: actor.id, actorName: actor.name, detail }).catch((error) => console.error("Step email failed", error));
    }, 3000);
  }
}

function valueOf(field: FieldRow | undefined) {
  if (!field) return "";
  const value = effectiveValue(field).trim();
  if (!value || value === NOT_FOUND) return "";
  return value;
}

export function classifyEmd(fields: FieldRow[]) {
  const exemption = valueOf(fields.find((field) => field.fieldKey === "emd_exemption"));
  const form = valueOf(fields.find((field) => field.fieldKey === "emd_form"));
  const leads = (value: string, word: string) => new RegExp(`^\\s*${word}\\b`, "i").test(value);
  const exempt = exemption === "Yes" || leads(exemption, "yes") || form === "Exemption" || leads(form, "exemption");
  const instrument =
    form === "Bank Guarantee"
      ? "BG"
      : form === "ISB / Surety Bond"
        ? "ISB"
        : form === "Demand Draft"
          ? "DD"
          : form === "NEFT/RTGS" || form === "Online Payment"
            ? "ONLINE"
            : form === "Other"
              ? "OTHER"
              : "";
  if ((exemption === "Clarification Required" || form === "Clarification Required") && !exempt) return "UNCLEAR" as const;
  if (exempt && instrument) return "UNCLEAR" as const;
  if (exempt) return "EXEMPTION" as const;
  if (instrument) return instrument as "BG" | "ISB" | "DD" | "ONLINE" | "OTHER";
  return "UNCLEAR" as const;
}

const EMD_PLAN = {
  BG: { stage: "EMD_BG", title: "Prepare bank guarantee", emdStatus: "PENDING_BG" },
  ISB: { stage: "EMD_ISB", title: "Prepare ISB / surety bond", emdStatus: "PENDING_ISB" },
  EXEMPTION: { stage: "EMD_EXEMPTION", title: "Verify EMD exemption", emdStatus: "EXEMPTION_VERIFICATION" },
  DD: { stage: "EMD_OTHER", title: "Prepare demand draft", emdStatus: "IN_PROGRESS" },
  ONLINE: { stage: "EMD_OTHER", title: "Prepare NEFT/RTGS", emdStatus: "IN_PROGRESS" },
  OTHER: { stage: "EMD_OTHER", title: "Prepare EMD instrument", emdStatus: "IN_PROGRESS" },
  UNCLEAR: { stage: "EMD_CLARIFICATION", title: "Clarify EMD requirement", emdStatus: "CLARIFICATION_REQUIRED" },
} as const;

const EMD_INSTRUMENT_STAGES = ["EMD_BG", "EMD_ISB", "EMD_EXEMPTION", "EMD_OTHER"];

/**
 * The saved EMD form is the instrument. An open "Prepare bank guarantee" step is renamed when the
 * form says ISB / Surety Bond (or another instrument), so the page does not keep the bank-guarantee wording.
 */
export async function alignEmdInstrument(tenderId: string, actor?: Actor) {
  const tender = await db.tender.findUnique({ where: { id: tenderId }, include: { fields: true, emd: true } });
  if (!tender || tender.relevanceStatus !== "APPROVED") return;
  const kind = classifyEmd(tender.fields);
  if (kind === "UNCLEAR") return;
  const plan = EMD_PLAN[kind];
  const open = await db.workflowTask.findMany({
    where: { tenderId, stage: { in: EMD_INSTRUMENT_STAGES }, status: { in: [...OPEN_TASK] } },
    orderBy: { createdAt: "desc" },
  });
  const task = open[0];
  const movedOn = ["IN_PROGRESS", "PREPARED", "VERIFICATION_PENDING", "COMPLETED", "SUBMITTED_EVIDENCE", "OVERDUE"].includes(tender.emdStatus);
  const already =
    tender.emdType === kind &&
    (!task || (task.stage === plan.stage && task.title === plan.title && (movedOn || tender.emdStatus === plan.emdStatus)));
  if (already) return;
  const owners = task ? await ownersFor(plan.stage, tender, plan.stage === "EMD_ISB" ? "EMD_ISB" : "ACCOUNTS") : [];
  if (task) {
    await db.workflowTask.update({
      where: { id: task.id },
      data: {
        stage: plan.stage,
        title: plan.title,
        ...(owners.length ? { assigneeIds: JSON.stringify([...new Set(owners)]) } : {}),
      },
    });
  }
  await db.tender.update({
    where: { id: tenderId },
    data: { emdType: kind, ...(task && !movedOn ? { emdStatus: plan.emdStatus } : {}) },
  });
  if (tender.emd) {
    await db.emdRecord.update({ where: { tenderId }, data: { instrumentType: kind } });
  }
  if (actor && task) {
    await audit(db, {
      tenderId,
      actor,
      action: "Matched EMD step to the form",
      entity: "WorkflowTask",
      detail: `${task.title} → ${plan.title}`,
    });
  }
}

async function createTask(
  tx: Tx,
  options: {
    tenderId: string;
    branch: string;
    stage: string;
    title: string;
    assigneeIds: string[];
    dueAt: Date | null;
    slaMinutes: number;
  },
) {
  const existing = await tx.workflowTask.findFirst({
    where: { tenderId: options.tenderId, stage: options.stage, status: { in: WORKABLE } },
  });
  if (existing) return { task: existing, created: false };
  const uniqueAssignees = [...new Set(options.assigneeIds)];
  if (!uniqueAssignees.length) throw new WorkflowError(`No owner is available for ${options.title}.`);
  const task = await tx.workflowTask.create({
    data: {
      tenderId: options.tenderId,
      branch: options.branch,
      stage: options.stage,
      title: options.title,
      status: "NOT_STARTED",
      assigneeIds: JSON.stringify(uniqueAssignees),
      dueAt: options.dueAt,
      slaMinutes: options.slaMinutes,
      baseAt: new Date(),
    },
  });
  return { task, created: true };
}

async function plannedDue(stage: string, calendar: Calendar, explicit?: Date | null) {
  if (explicit !== undefined) return { dueAt: explicit, slaMinutes: explicit ? 0 : 0 };
  const slaMinutes = await minutesFor(stage, calendar);
  return { dueAt: addBusinessMinutes(new Date(), slaMinutes, calendar), slaMinutes };
}

async function refreshMaster(tenderId: string, actor?: Actor, portal?: { note: string }) {
  const tender = await db.tender.findUnique({ where: { id: tenderId }, include: { fields: true, emd: true } });
  if (!tender) return;
  const calendar = await getCalendar();
  const fieldValue = (key: string) => valueOf(tender.fields.find((field: FieldRow) => field.fieldKey === key));
  const nextDeadline = parseDateTime(fieldValue("bid_submission_end"), calendar.timeZone);
  const previous = tender.bidSubmissionEnd?.getTime() ?? null;
  const next = nextDeadline?.getTime() ?? null;
  const emdType = tender.relevanceStatus === "APPROVED" ? tender.emdType : classifyEmd(tender.fields);
  const emdFromRecord = tender.emd?.completedAt ? parseInr(tender.emd.amount) : null;
  // Only a clear exemption means nothing is payable. When the notice is unclear (exempt and an instrument
  // both given), the EMD fee is still counted until the EMD clarification settles it.
  const emdExposure = emdFromRecord != null ? emdFromRecord : emdType === "EXEMPTION" ? 0 : parseInr(fieldValue("emd_fee"));
  await db.tender.update({
    where: { id: tenderId },
    data: {
      projectName: fieldValue("project_name") || tender.projectName,
      tenderRef: fieldValue("tender_ref"),
      externalTenderId: fieldValue("tender_id") || tender.externalTenderId,
      clientName: fieldValue("client_name") || tender.clientName,
      location: fieldValue("location"),
      bidSubmissionEnd: nextDeadline,
      bidOpeningAt: parseDateTime(fieldValue("bid_opening"), calendar.timeZone),
      estimatedValue: parseInr(fieldValue("estimated_cost")),
      emdExposure,
      emdType,
    },
  });
  // New bid end in the future → clear "Deadline missed" immediately (don't leave the red track stuck).
  if (nextDeadline && nextDeadline.getTime() > Date.now() && tender.overallStatus === "NOT_BID_DEADLINE_MISSED") {
    await reopenAfterDeadlineOpen(actor ?? { id: "", name: "System", email: "", role: "ADMIN", personKey: "system" }, tenderId);
  }
  if (previous && next && previous !== next) {
    const detail = `${formatWhen(new Date(previous), calendar.timeZone)} → ${formatWhen(nextDeadline, calendar.timeZone)}`;
    await db.workflowTask.updateMany({
      where: { tenderId, stage: "BID_SUBMISSION", status: { in: OPEN_TASK } },
      data: { dueAt: nextDeadline },
    });
    const watchers = await db.user.findMany({
      where: { active: true, role: { in: ["COORDINATOR", "REVIEWER", "BID_SUBMITTER", "ADMIN"] } },
    });
    const addresses = watchers.map((user) => ({ email: user.email, name: user.name }));
    // A change made on the portal also goes to everyone working on this tender.
    if (portal) addresses.push(...(await tenderPeople(tenderId)));
    const told = portal ? `Bid closing date changed on the portal: ${detail}\n${portal.note}`.trim() : detail;
    await notifyAddresses({
      tenderId,
      event: "TENDER_AMENDMENT",
      addresses,
      extra: { detail: told, dueAt: formatWhen(nextDeadline, calendar.timeZone) },
    });
    if (actor) {
      await audit(db, { tenderId, actor, action: portal ? "Deadline changed on the portal" : "Deadline changed", entity: "Tender", detail: told });
    }
  }
}

/** Everyone on a tender: who added it, the bid submitter, and every person a task of it was given to. */
async function tenderPeople(tenderId: string) {
  const tender = await db.tender.findUnique({ where: { id: tenderId } });
  const tasks = (await db.workflowTask.findMany({ where: { tenderId } })) as { assigneeIds: string }[];
  const ids = new Set<string>([tender?.createdById || "", tender?.submitterId || "", ...tasks.flatMap((task) => parseIds(task.assigneeIds))].filter(Boolean));
  return emailsFor([...ids]);
}

/**
 * The portal moved the bid closing date (e.g. GeM extended it). The field takes the portal's date, the bid
 * submission task moves with it, a tender closed by the old deadline opens again, and everyone is mailed.
 */
export async function applyPortalDeadline(actor: Actor, tenderId: string, value: string, note = "") {
  const field = await db.tenderField.findFirst({ where: { tenderId, fieldKey: "bid_submission_end" } });
  const data = { correctedValue: value, correctedAt: new Date(), correctedById: actor.id, validationStatus: "VALIDATED", conflictNote: "" };
  if (field) await db.tenderField.update({ where: { id: field.id }, data });
  else {
    const definition = TENDER_FIELDS.find((item) => item.key === "bid_submission_end")!;
    await db.tenderField.create({ data: { tenderId, fieldNo: definition.no, fieldKey: definition.key, label: definition.label, critical: Boolean(definition.critical), ...data } });
  }
  await refreshMaster(tenderId, actor, { note });
  const reopened = await extendMissedDeadline(actor, tenderId);
  if (!reopened) {
    const tender = await db.tender.findUnique({ where: { id: tenderId } });
    if (tender?.relevanceStatus === "APPROVED") await evaluateReadiness(tenderId);
  }
  return { reopened };
}

/** New documents appeared on the portal (closing date unchanged): everyone on the tender is told. */
export async function notifyPortalDocuments(actor: Actor, tenderId: string, names: string[]) {
  if (!names.length) return;
  const detail = `New documents: ${names.join(", ")}`;
  const watchers = await db.user.findMany({ where: { active: true, role: { in: ["COORDINATOR", "REVIEWER", "BID_SUBMITTER", "ADMIN"] } } });
  await notifyAddresses({
    tenderId,
    event: "TENDER_DOCUMENTS",
    addresses: [...watchers.map((user) => ({ email: user.email, name: user.name })), ...(await tenderPeople(tenderId))],
    extra: { detail },
  });
  await audit(db, { tenderId, actor, action: "New documents on the portal", entity: "TenderDocument", detail });
}

export async function applyExtraction(tenderId: string, pages: PageText[], actor: Actor, ocrHits?: Record<string, FieldHit>) {
  const hits = overlayHits(extractFields(pages), ocrHits);
  const fields = await db.tenderField.findMany({ where: { tenderId } });
  const writes: Lazy<unknown>[] = [];
  for (const field of fields) {
    const hit = hits[field.fieldKey];
    if (!hit || hit.status === "MISSING") continue;
    if (field.correctedAt) {
      const current = effectiveValue(field);
      const differs = Boolean(hit.value && current && current.trim().toLowerCase() !== hit.value.trim().toLowerCase());
      writes.push(
        db.tenderField.update({
          where: { id: field.id },
          data: differs
            ? {
                validationStatus: "CONFLICT",
                conflictNote: `Corrected value differs from a later document: ${hit.value} (page ${hit.page})`,
              }
            : {
                extractedValue: hit.value,
                confidence: hit.confidence,
                sourceDocumentId: hit.documentId,
                sourcePage: hit.page,
              },
        }),
      );
      continue;
    }
    if (field.extractedValue && field.extractedValue.trim().toLowerCase() !== hit.value.trim().toLowerCase()) {
      writes.push(
        db.tenderField.update({
          where: { id: field.id },
          data: {
            validationStatus: "CONFLICT",
            conflictNote: `${field.extractedValue} | ${hit.value} (page ${hit.page})`,
            sourcePage: [field.sourcePage, hit.page].filter(Boolean).join(", "),
          },
        }),
      );
      continue;
    }
    writes.push(
      db.tenderField.update({
        where: { id: field.id },
        data: {
          extractedValue: hit.value,
          confidence: hit.confidence,
          sourceDocumentId: hit.documentId,
          sourcePage: hit.page,
          validationStatus: hit.status,
          conflictNote: hit.conflictNote,
        },
      }),
    );
  }
  if (writes.length) await db.$transaction(writes);
  await refreshMaster(tenderId, actor);
  const fromOcr = Object.values(ocrHits ?? {}).filter((hit) => hit.value).length;
  await audit(db, {
    tenderId,
    actor,
    action: "Extracted tender fields",
    entity: "TenderField",
    detail: fromOcr
      ? `Unfyd OCR filled ${fromOcr} field${fromOcr === 1 ? "" : "s"} from the uploaded file.`
      : `${pages.length} page extract${pages.length === 1 ? "" : "s"} applied.`,
  });
}

async function rememberManual(tenderId: string, key: string, value: string, actor: Actor) {
  if (!value.trim()) return;
  await db.tenderField.update({
    where: { tenderId_fieldKey: { tenderId, fieldKey: key } },
    data: {
      correctedValue: value.trim(),
      correctedAt: new Date(),
      correctedById: actor.id,
      validationStatus: "VALIDATED",
    },
  });
}

async function notifyTasks(tenderId: string, tasks: WorkflowTask[], calendar: Calendar, event = "TASK_ASSIGNED") {
  // Owners are told after the step is saved, so the person who submitted is not held on mail.
  void sendTaskNotices(tenderId, tasks, calendar, event).catch((error) => console.error("Task notice failed", error));
}

async function sendTaskNotices(tenderId: string, tasks: WorkflowTask[], calendar: Calendar, event: string) {
  // WhatsApp, as in the P2P app: each new owner of a step gets a short notice with a link to the tender.
  if (event === "TASK_ASSIGNED" && tasks.length) {
    await whatsAppForSteps(tenderId, tasks).catch((error) => console.error("WhatsApp notice failed", error));
  }
  for (const task of tasks) {
    // The extracted-data review is done in the app. That step does not send an email.
    if (task.stage === "DATA_VALIDATION") continue;
    await notifyAddresses({
      tenderId,
      taskId: task.id,
      event,
      addresses: await emailsFor(parseIds(task.assigneeIds)),
      extra: {
        taskTitle: task.title,
        dueAt: formatWhen(task.dueAt, calendar.timeZone),
        comments: task.comments,
        detail: task.comments,
      },
      since: task.baseAt,
    });
  }
}

/** One WhatsApp notice per owner of each step: who, which tender, the step and whether it was sent back. */
async function whatsAppForSteps(tenderId: string, tasks: WorkflowTask[]) {
  const tender = await db.tender.findUnique({ where: { id: tenderId } });
  if (!tender) return;
  // The plain tender address: short enough for WhatsApp (the Refex One sign-in link is too long and gets cut off).
  // Opening it without a session still goes through Refex One sign-in.
  const { publicBase } = await import("./refexone");
  const configured = (process.env.APP_URL || "").trim();
  const base = /^https:\/\//.test(configured) && !/localhost|127\.0\.0\.1/.test(configured) ? configured : publicBase();
  const link = `${base.replace(/\/$/, "")}/tenders/${tenderId}`;
  for (const task of tasks) {
    const stage = STAGE_NAME[task.stage] ?? task.title;
    const returned = task.status === "RETURNED_FOR_REVISION";
    for (const person of await phonesFor(parseIds(task.assigneeIds))) {
      void queueWhatsApp({
        tenderId,
        taskId: task.id,
        recordId: tender.recordId,
        userId: person.id,
        name: person.name,
        phone: person.phone,
        status: returned ? `Sent back - ${stage}` : `Pending - ${stage}`,
        workflow: `${stage}: ${tender.projectName || tender.clientName || "Tender"}`,
        link,
        since: task.baseAt,
      });
    }
  }
}

export async function createTender(
  actor: Actor,
  input: {
    projectName: string;
    clientName: string;
    portalName: string;
    tenderRef: string;
    externalTenderId: string;
    source: "MANUAL" | "CRAWLER";
    files: { name: string; type: string; buffer: Buffer }[];
    /** Field values already known from the source (e.g. the GeM listing); they are kept over what OCR reads. */
    known?: Record<string, string>;
    /** The page the tender was found on, shown on the tender so its documents can be fetched by hand. */
    sourceUrl?: string;
    /** Set when the person sends the result to Ash or Coal. Otherwise the text decides the team. */
    businessLine?: BusinessLine;
  },
) {
  if (input.source === "MANUAL" && !CREATOR_ROLES.includes(actor.role)) {
    throw new WorkflowError("Your role cannot register tenders. Ask the Tender Coordinator to upload it.");
  }
  if (input.source === "MANUAL" && !input.files.length) {
    throw new WorkflowError("Upload at least one tender document.");
  }
  for (const file of input.files) {
    if (file.buffer.length > 20 * 1024 * 1024) throw new WorkflowError(`${file.name} is larger than 20 MB.`);
    if (!allowedUpload(file.name, file.type)) throw new WorkflowError(`${file.name} must be a PDF, an Excel file, a text file, or an image.`);
  }

  const prepared: {
    file: (typeof input.files)[number];
    hash: string;
    extracted: Awaited<ReturnType<typeof pagesFromBuffer>>;
    storedPath: string;
    ocrHits: Record<string, FieldHit>;
    ocrNote: string;
    ocrRaw: string;
  }[] = [];
  for (const file of input.files) {
    prepared.push({
      file,
      hash: sha256(file.buffer),
      extracted: await pagesFromBuffer(file.buffer, file.type, file.name),
      storedPath: "",
      ocrHits: {},
      ocrNote: "",
      ocrRaw: "",
    });
  }
  const hashes = prepared.map((item) => item.hash);
  const hashDup = hashes.length
    ? await db.tenderDocument.findFirst({ where: { sha256: { in: hashes } }, include: { tender: true } })
    : null;
  if (hashDup && !CLOSED_OVERALL.includes(hashDup.tender.overallStatus)) {
    // Same file already on an open tender — send Unfyd again on that document instead of blocking New tender.
    await restartUnfydOnDocument(actor, hashDup);
    return {
      duplicate: false as const,
      tenderId: hashDup.tenderId,
      recordId: hashDup.tender.recordId,
      reused: true as const,
    };
  }

  for (const item of prepared) {
    item.storedPath = await storeFile("incoming", item.file.name, item.file.buffer);
  }
  const preview = extractFields(prepared.flatMap((item) => item.extracted.pages.map((text, index) => ({ documentId: "preview", page: index + 1, text }))));
  const readable = (key: string) => {
    const hit = preview[key];
    if (!hit || hit.status === "MISSING" || hit.status === "CONFLICT") return "";
    return hit.value;
  };
  const openTenders = await db.tender.findMany({
    where: { overallStatus: { notIn: CLOSED_OVERALL } },
    select: { id: true, recordId: true, tenderRef: true, externalTenderId: true, clientName: true, portalName: true },
  });
  const norm = (value: string) => value.trim().toLowerCase();
  const ref = norm(input.tenderRef || readable("tender_ref"));
  const ext = norm(input.externalTenderId || readable("tender_id"));
  const client = norm(input.clientName || readable("client_name"));
  const portal = norm(input.portalName);
  const logicalDup = openTenders.find((tender) => {
    if (ext && norm(tender.externalTenderId) === ext) return true;
    if (ref && portal && norm(tender.tenderRef) === ref && norm(tender.portalName) === portal) return true;
    if (ref && client && norm(tender.tenderRef) === ref && norm(tender.clientName) === client) return true;
    return false;
  });
  if (logicalDup) {
    await Promise.all(prepared.map((item) => (item.storedPath ? deleteStored(item.storedPath).catch(() => undefined) : undefined)));
    return { duplicate: true as const, tenderId: logicalDup.id, recordId: logicalDup.recordId };
  }

  const settings = await db.appSettings.update({
    where: { id: "default" },
    data: { nextSequence: { increment: 1 } },
  });
  const year = new Intl.DateTimeFormat("en", { timeZone: "Asia/Kolkata", year: "numeric" }).format(new Date());
  const recordId = `${settings.recordPrefix}-${year}-${String(settings.nextSequence).padStart(4, "0")}`;
  const tender = await db.tender.create({
    data: {
      recordId,
      projectName: input.projectName.trim(),
      clientName: input.clientName.trim(),
      portalName: input.portalName.trim(),
      tenderRef: input.tenderRef.trim(),
      externalTenderId: input.externalTenderId.trim(),
      source: input.source,
      ...(input.businessLine ? { businessLine: input.businessLine } : {}),
      ...(input.sourceUrl ? { sourceUrl: input.sourceUrl.slice(0, 1000) } : {}),
      overallStatus: "OCR_PROCESSING",
      ocrStatus: "PROCESSING",
      createdById: actor.id,
      duplicateOfId: hashDup?.tenderId,
      duplicateWarning: hashDup ? `The same file exists on closed tender ${hashDup.tender.recordId}.` : "",
      fields: {
        create: TENDER_FIELDS.map((field) => ({
          fieldNo: field.no,
          fieldKey: field.key,
          label: field.label,
          critical: Boolean(field.critical),
        })),
      },
    },
  });

  await rememberManual(tender.id, "project_name", input.projectName, actor);
  await rememberManual(tender.id, "client_name", input.clientName, actor);
  await rememberManual(tender.id, "tender_ref", input.tenderRef, actor);
  await rememberManual(tender.id, "tender_id", input.externalTenderId, actor);
  for (const [key, value] of Object.entries(input.known ?? {})) {
    if (TENDER_FIELDS.some((field) => field.key === key)) await rememberManual(tender.id, key, value, actor);
  }
  // Search-table value (GeM bid value / portal tender value) shows on the tender immediately.
  const knownCost = parseInr(String(input.known?.estimated_cost ?? ""));
  if (knownCost != null) {
    await db.tender.update({ where: { id: tender.id }, data: { estimatedValue: knownCost } });
  }

  const stored: { id: string; fileName: string; storedPath: string; pages: string[]; failed: boolean }[] = [];
  for (const item of prepared) {
    const document = await createDocument({
      tenderId: tender.id,
      fileName: item.file.name,
      storedPath: item.storedPath,
      mimeType: item.file.type || "application/octet-stream",
      sizeBytes: item.file.buffer.length,
      sha256: item.hash,
      docType: "NOTICE",
      version: 1,
      uploadedById: actor.id,
      textExtract: item.extracted.pages.join("\n\f").slice(0, 150000),
      ocrJson: "PENDING",
      pageCount: item.extracted.pages.length,
    });
    stored.push({
      id: document.id,
      fileName: item.file.name,
      storedPath: item.storedPath,
      pages: item.extracted.pages,
      failed: item.extracted.failed,
    });
  }
  // No documents → finish the workflow now (nothing for Unfyd). With files, OCR runs in the background.
  const failOcr = async (error: unknown) => {
    console.error("OCR did not finish", error);
    const message = error instanceof Error ? error.message : "OCR request failed.";
    await db.tenderDocument.updateMany({ where: { tenderId: tender.id, ocrJson: "PENDING" }, data: { ocrJson: message } }).catch(() => undefined);
    await db.tender.updateMany({ where: { id: tender.id, ocrStatus: "PROCESSING" }, data: { ocrStatus: "FAILED", overallStatus: "DATA_VALIDATION_REQUIRED" } }).catch(() => undefined);
  };
  if (!stored.length) {
    try {
      await finishExtraction(tender.id, recordId, actor, input.source, stored, input.businessLine);
    } catch (error) {
      await failOcr(error);
    }
  } else {
    void finishExtraction(tender.id, recordId, actor, input.source, stored, input.businessLine).catch(failOcr);
  }
  return { duplicate: false as const, tenderId: tender.id, recordId, reused: false as const };
}

/** Same notice uploaded again on New tender: mark the existing document PENDING and post it to Unfyd again. */
async function restartUnfydOnDocument(
  actor: Actor,
  document: {
    id: string;
    tenderId: string;
    fileName: string;
    storedPath: string;
    textExtract?: string | null;
    tender: { recordId: string };
  },
) {
  if (!document.storedPath) throw new WorkflowError(`Open tender ${document.tender.recordId} already has this file, but it cannot be sent to Unfyd again (no stored path).`);
  await db.tenderDocument.update({ where: { id: document.id }, data: { ocrJson: "PENDING" } });
  await db.tender.update({
    where: { id: document.tenderId },
    data: { ocrStatus: "PROCESSING", overallStatus: "OCR_PROCESSING" },
  });
  const pageTexts = String(document.textExtract ?? "")
    .split("\n\f")
    .filter((text) => text.trim())
    .map((text, index) => ({ documentId: document.id, page: index + 1, text }));
  const tenderId = document.tenderId;
  const fileName = document.fileName;
  void extractUploadedFile(document.storedPath, fileName, document.id)
    .then(async (remote) => {
      const ocrJson = remote.raw || remote.note || "OCR returned no response.";
      await db.tenderDocument.update({ where: { id: document.id }, data: { ocrJson } }).catch((error) => {
        if (!missingColumn(error, "ocrJson")) throw error;
      });
      if (remote.raw) await mailOcrResult(tenderId, fileName, remote.raw, remote.post);
      const hits = Object.fromEntries(Object.entries(remote.hits).filter(([, hit]) => hit.value));
      if (pageTexts.length || Object.keys(hits).length) await applyExtraction(tenderId, pageTexts, actor, hits);
      await db.tender.update({
        where: { id: tenderId },
        data: {
          ocrStatus: Object.keys(hits).length ? "COMPLETED" : "FAILED",
          overallStatus: "DATA_VALIDATION_REQUIRED",
        },
      });
    })
    .catch(async (error) => {
      console.error(error);
      const raw = error instanceof Error ? error.message : "OCR request failed.";
      await db.tenderDocument.update({ where: { id: document.id }, data: { ocrJson: raw } }).catch(() => undefined);
      await db.tender.update({ where: { id: tenderId }, data: { ocrStatus: "FAILED", overallStatus: "DATA_VALIDATION_REQUIRED" } }).catch(() => undefined);
    });
  await audit(db, {
    tenderId,
    actor,
    action: "Sent documents to Unfyd again",
    entity: "TenderDocument",
    detail: `${fileName} (same file uploaded on New tender)`,
  });
}

/** If Unfyd never answered, open the tender for review from local text so the wait screen cannot hang forever. */
export async function releaseStuckOcr(tenderId: string, actor?: Actor | null) {
  const tender = await db.tender.findUnique({ where: { id: tenderId } });
  if (!tender) return false;
  const pendingDocs = await db.tenderDocument.findMany({ where: { tenderId, ocrJson: "PENDING" } });
  const stuck =
    tender.ocrStatus === "PROCESSING" ||
    tender.overallStatus === "OCR_PROCESSING" ||
    pendingDocs.length > 0;
  if (!stuck) return false;
  const pendingAge = pendingDocs.length
    ? Math.max(...pendingDocs.map((doc) => new Date((doc as { uploadedAt?: Date }).uploadedAt ?? tender.updatedAt).getTime()))
    : new Date(tender.updatedAt).getTime();
  if (Date.now() - pendingAge < 100_000) return false; // give the live OCR POST ~90s first
  const who =
    actor ??
    ((await db.user.findFirst({ where: { id: tender.createdById } })) as Actor | null) ??
    ((await db.user.findFirst({ where: { role: "ADMIN", active: true } })) as Actor | null);
  if (!who) return false;

  for (const doc of pendingDocs) {
    await db.tenderDocument
      .update({
        where: { id: doc.id },
        data: { ocrJson: "OCR did not return in time. Fields were filled from the local text extract where possible." },
      })
      .catch(() => undefined);
  }

  const docs = (await db.tenderDocument.findMany({ where: { tenderId } })) as {
    id: string;
    textExtract?: string | null;
  }[];
  const pages: PageText[] = [];
  for (const doc of docs) {
    String(doc.textExtract ?? "")
      .split("\n\f")
      .filter((text) => text.trim())
      .forEach((text, index) => pages.push({ documentId: doc.id, page: index + 1, text }));
  }
  try {
    if (pages.length) await applyExtraction(tenderId, pages, who);
  } catch (error) {
    console.error(error);
  }
  await refreshMaster(tenderId, who).catch(() => undefined);

  const calendar = await getCalendar();
  const listed = await ownersFor("DATA_VALIDATION", tender, "COORDINATOR");
  const validationOwners = [...new Set([tender.createdById, ...listed].filter(Boolean))];
  if (!validationOwners.length) {
    await db.tender.update({
      where: { id: tenderId },
      data: { overallStatus: "DATA_VALIDATION_REQUIRED", ocrStatus: "FAILED" },
    });
    return true;
  }
  const validationPlan = await plannedDue("DATA_VALIDATION", calendar);
  await db.$transaction(async (tx) => {
    await tx.tender.update({
      where: { id: tenderId },
      data: { overallStatus: "DATA_VALIDATION_REQUIRED", ocrStatus: "FAILED" },
    });
    const openValidation = await tx.workflowTask.findFirst({
      where: { tenderId, stage: "DATA_VALIDATION", status: { in: WORKABLE } },
    });
    if (!openValidation) {
      await createTask(tx, {
        tenderId,
        branch: "MAIN",
        stage: "DATA_VALIDATION",
        title: "Review extracted tender data",
        assigneeIds: validationOwners,
        ...validationPlan,
      });
    }
  });
  return true;
}

/** Posts the stored file to OCR, saves that response, then opens the review step. */
async function finishExtraction(
  tenderId: string,
  recordId: string,
  actor: Actor,
  source: "MANUAL" | "CRAWLER",
  stored: { id: string; fileName: string; storedPath: string; pages: string[]; failed: boolean }[],
  line?: BusinessLine,
) {
  const pages: PageText[] = [];
  const ocrHits: Record<string, FieldHit> = {};
  let anyText = false;
  const ocrNotes: string[] = [];
  for (const item of stored) {
    if (!item.failed) anyText = true;
    let remote: { hits: Record<string, FieldHit>; note: string; raw: string; post?: { url: string; body: string; status?: number } };
    try {
      remote = await extractUploadedFile(item.storedPath, item.fileName, item.id);
    } catch (error) {
      console.error(error);
      remote = { hits: {}, note: "The extraction service did not return fields.", raw: error instanceof Error ? error.message : "OCR request failed." };
    }
    if (remote.note) ocrNotes.push(remote.note);
    const ocrJson = remote.raw || remote.note || "OCR returned no response.";
    await db.tenderDocument.update({ where: { id: item.id }, data: { ocrJson } }).catch((error) => {
      if (!missingColumn(error, "ocrJson")) throw error;
    });
    if (remote.raw) await mailOcrResult(tenderId, item.fileName, remote.raw, remote.post);
    for (const [key, hit] of Object.entries(remote.hits)) {
      if (!hit.value) continue;
      const next = { ...hit, documentId: item.id };
      const existing = ocrHits[key];
      if (existing?.value && existing.value.trim().toLowerCase() !== next.value.trim().toLowerCase()) {
        ocrHits[key] = {
          ...next,
          status: "CONFLICT",
          confidence: Math.min(existing.confidence, next.confidence),
          conflictNote: `${existing.value} | ${next.value}`,
        };
      } else {
        ocrHits[key] = next;
      }
    }
    item.pages.forEach((text, index) => pages.push({ documentId: item.id, page: index + 1, text }));
  }

  const ocrFilled = Object.values(ocrHits).some((hit) => hit.value);
  let ocrFailed = !stored.length || (!anyText && !ocrFilled);
  try {
    if (pages.length || ocrFilled) await applyExtraction(tenderId, pages, actor, ocrHits);
  } catch (error) {
    console.error(error);
    ocrFailed = true;
  }
  await refreshMaster(tenderId, actor);

  const calendar = await getCalendar();
  const coordinator = await db.user.findFirst({ where: { personKey: "coordinator", active: true } });
  const chosen = line ?? (await detectTenderLine(tenderId));
  const routed = await db.tender.update({ where: { id: tenderId }, data: { businessLine: chosen } });
  const listed = await ownersFor("DATA_VALIDATION", routed, "COORDINATOR");
  // The uploader can always finish validating their own upload.
  const validationOwners = [...new Set(source === "CRAWLER" ? listed : [actor.id, ...listed])];
  if (!validationOwners.length) throw new WorkflowError("No reviewer is available to validate this tender.");

  const validationPlan = await plannedDue("DATA_VALIDATION", calendar);
  const exceptionPlan = await plannedDue("OCR_EXCEPTION", calendar);
  const created = await db.$transaction(async (tx) => {
    await tx.tender.update({
      where: { id: tenderId },
      data: { overallStatus: "DATA_VALIDATION_REQUIRED", ocrStatus: ocrFailed ? "FAILED" : "COMPLETED" },
    });
    const tasks: WorkflowTask[] = [];
    const validation = await createTask(tx, {
      tenderId,
      branch: "MAIN",
      stage: "DATA_VALIDATION",
      title: "Review extracted tender data",
      assigneeIds: validationOwners,
      ...validationPlan,
    });
    if (validation.created) tasks.push(validation.task);
    if (ocrFailed) {
      const admins = await tx.user.findMany({ where: { role: "ADMIN", active: true } });
      const exception = await createTask(tx, {
        tenderId,
        branch: "EXCEPTION",
        stage: "OCR_EXCEPTION",
        title: "Resolve document extraction failure",
        assigneeIds: [...new Set([...admins.map((user) => user.id), ...validationOwners, coordinator?.id].filter((id): id is string => Boolean(id)))],
        ...exceptionPlan,
      });
      if (exception.created) tasks.push(exception.task);
    }
    await audit(tx, {
      tenderId,
      actor,
      action: "Created tender",
      entity: "Tender",
      detail: [`${recordId} from ${source === "CRAWLER" ? "discovered portal intake" : "manual upload"}.`, ...ocrNotes].filter(Boolean).join(" "),
    });
    return tasks;
  });

  await notifyTasks(tenderId, created.filter((task) => task.stage === "DATA_VALIDATION"), calendar);
  const exceptions = created.filter((task) => task.stage === "OCR_EXCEPTION");
  if (exceptions.length) {
    await notifyTasks(tenderId, exceptions, calendar, "OCR_FAILED");
  }
}

function canEdit(actor: Actor) {
  return EDITOR_ROLES.includes(actor.role);
}

/** Editors, the person on the current stage, and the bid submitter once validation has been submitted and the step has moved. */
export async function canEditFields(actor: Actor, tenderId: string) {
  if (canEdit(actor)) return true;
  const [task, tender] = await Promise.all([
    db.workflowTask.findFirst({
      where: { tenderId, status: { in: WORKABLE }, assigneeIds: { contains: `"${actor.id}"` } },
    }),
    db.tender.findUnique({ where: { id: tenderId }, select: { submitterId: true, overallStatus: true } }),
  ]);
  if (task) return true;
  if (!tender || CLOSED_OVERALL.includes(tender.overallStatus)) return false;
  const stillValidating = ["UPLOADED", "OCR_PROCESSING", "DATA_VALIDATION_REQUIRED"].includes(tender.overallStatus);
  if (stillValidating) return false;
  return actor.role === "BID_SUBMITTER" || tender.submitterId === actor.id;
}

function listedChoice(value: string, options: string[]) {
  const trimmed = value.trim().toLowerCase();
  return options.some((option) => option.toLowerCase() === trimmed);
}

export async function updateFields(actor: Actor, tenderId: string, values: Record<string, string>, mode: "save" | "validate" = "save") {
  const tender = await db.tender.findUnique({ where: { id: tenderId }, include: { fields: true } });
  if (!tender) throw new WorkflowError("Tender not found.");
  const missed = tender.overallStatus === "NOT_BID_DEADLINE_MISSED";
  if (missed && actor.role !== "ADMIN") throw new WorkflowError("Only an administrator can extend a missed bid deadline.");
  if (!(await canEditFields(actor, tenderId))) throw new WorkflowError("Only the Tender Coordinator, a reviewer, the person on the current stage, or the bid submitter after validation is submitted can correct these fields.");
  const changes: string[] = [];
  for (const definition of TENDER_FIELDS) {
    if (tender.fields.some((field: { fieldKey: string }) => field.fieldKey === definition.key)) continue;
    if (!(definition.key in values)) continue;
    const created = await db.tenderField.create({
      data: {
        tenderId,
        fieldNo: definition.no,
        fieldKey: definition.key,
        label: definition.label,
        critical: Boolean(definition.critical),
        correctedValue: "",
        validationStatus: "MISSING",
      },
    });
    tender.fields.push(created);
  }
  for (const field of tender.fields) {
    if (!(field.fieldKey in values)) continue;
    const next = values[field.fieldKey].trim();
    const previous = effectiveValue(field);
    if (next === previous) {
      // A conflicting value the person keeps and sends for review is their answer: it is confirmed, not a conflict.
      if (mode === "validate" && field.validationStatus === "CONFLICT" && next) {
        await db.tenderField.update({
          where: { id: field.id },
          data: { correctedValue: next, correctedAt: new Date(), correctedById: actor.id, validationStatus: next === NOT_FOUND ? "NOT_FOUND" : "VALIDATED", conflictNote: "" },
        });
        changes.push(`${field.label}: kept "${next}" (conflict resolved)`);
      }
      continue;
    }
    const definition = TENDER_FIELDS.find((item) => item.key === field.fieldKey);
    // "Select" submits a blank. Save for later must not wipe a choice the user left unselected.
    if (!next && previous && definition?.options && (mode === "save" || !listedChoice(previous, [...definition.options, NOT_FOUND]))) continue;
    const status = next === NOT_FOUND ? "NOT_FOUND" : next ? "VALIDATED" : "MISSING";
    await db.tenderField.update({
      where: { id: field.id },
      data: {
        correctedValue: next,
        correctedAt: new Date(),
        correctedById: actor.id,
        validationStatus: status,
        conflictNote: "",
      },
    });
    changes.push(`${field.label}: ${previous || "empty"} → ${next || "empty"}`);
  }
  if (changes.length) {
    await audit(db, {
      tenderId,
      actor,
      action: "Corrected tender fields",
      entity: "TenderField",
      detail: changes.join("\n"),
    });
  }
  await refreshMaster(tenderId, actor);
  await syncBusinessLineFromNotice(tenderId);
  await alignEmdInstrument(tenderId, actor);
  const warnings: string[] = [];
  let reopened = false;
  if (missed) {
    reopened = await extendMissedDeadline(actor, tenderId);
    if (!reopened) {
      const calendar = await getCalendar();
      const raw = (values.bid_submission_end ?? "").trim();
      const parsed = raw && raw !== NOT_FOUND ? parseDateTime(raw, calendar.timeZone) : null;
      if (parsed && parsed.getTime() <= Date.now()) {
        warnings.push("Bid submission end date is still in the past, so the tender stays closed. Enter a later date and time to extend it.");
      }
    }
  } else if (tender.relevanceStatus === "APPROVED") await evaluateReadiness(tenderId);
  const calendar = await getCalendar();
  for (const key of ["bid_submission_end", "bid_opening", "prebid_conference", "hardcopy_submission"]) {
    const value = (values[key] ?? "").trim();
    if (value && value !== NOT_FOUND && !parseDateTime(value, calendar.timeZone)) {
      const label = TENDER_FIELDS.find((field) => field.key === key)?.label ?? key;
      warnings.push(`${label} needs a date and time, for example 18/12/2026 15:00.`);
    }
  }
  return { changed: changes.length, warnings, reopened };
}

export async function submitForRelevance(actor: Actor, taskId: string, confirmed: boolean) {
  if (!confirmed) throw new WorkflowError("Confirm that you have reviewed the extracted fields.");
  const task = await db.workflowTask.findUnique({ where: { id: taskId }, include: { tender: { include: { fields: true } } } });
  if (!task || task.stage !== "DATA_VALIDATION") throw new WorkflowError("Validation task not found.");
  await assertOpen(actor, task);
  const conflicts = task.tender.fields.filter((field: { validationStatus: string; label: string }) => field.validationStatus === "CONFLICT");
  if (conflicts.length) {
    throw new WorkflowError(`Resolve conflicting values before relevance review: ${conflicts.map((field: { label: string }) => field.label).join(", ")}.`);
  }
  const current = (key: string) => valueOf(task.tender.fields.find((field: { fieldKey: string }) => field.fieldKey === key));
  if (!current("project_name")) throw new WorkflowError("Name of the Project is required before relevance review.");
  if (!current("client_name")) throw new WorkflowError("Client name is required before relevance review.");
  if (!current("bid_submission_end") || !task.tender.bidSubmissionEnd) {
    throw new WorkflowError("Bid submission end date needs a confirmed date and time. A date alone is not enough.");
  }
  if (!current("tender_ref") && !current("tender_id")) {
    throw new WorkflowError("Enter a tender reference number or a tender ID before relevance review.");
  }

  const calendar = await getCalendar();
  const plan = await plannedDue("RELEVANCE", calendar);
  const reviewers = await ownersFor("RELEVANCE", task.tender, "REVIEWER");
  if (!reviewers.length) throw new WorkflowError("No relevance reviewer can sign in. Add one in Administration.");
  const relevance = await db.$transaction(async (tx) => {
    const closed = await tx.workflowTask.updateMany({
      where: { id: task.id, status: { in: OPEN_TASK } },
      data: { status: "COMPLETED", completedAt: new Date(), completedById: actor.id, decision: "SUBMITTED", comments: "Extraction reviewed." },
    });
    if (closed.count !== 1) throw new WorkflowError("Validation was already submitted.");
    for (const field of task.tender.fields) {
      if (field.validationStatus === "CONFLICT") continue;
      const value = effectiveValue(field).trim();
      const confirmedValue = value || NOT_FOUND;
      await tx.tenderField.update({
        where: { id: field.id },
        data: {
          correctedValue: confirmedValue,
          correctedAt: field.correctedAt ?? new Date(),
          correctedById: field.correctedById || actor.id,
          validationStatus: confirmedValue === NOT_FOUND ? "NOT_FOUND" : "VALIDATED",
        },
      });
    }
    await tx.tender.update({
      where: { id: task.tenderId },
      data: { overallStatus: "PENDING_RELEVANCE", relevanceStatus: "PENDING" },
    });
    const created = await createTask(tx, {
      tenderId: task.tenderId,
      branch: "MAIN",
      stage: "RELEVANCE",
      title: "Relevance review",
      assigneeIds: reviewers,
      ...plan,
    });
    await audit(tx, { tenderId: task.tenderId, actor, action: "Submitted for relevance review", entity: "WorkflowTask" });
    return created.created ? created.task : null;
  });
  if (relevance) await notifyTasks(task.tenderId, [relevance], calendar);
}

/**
 * Keeps open Relevance on the current reviewers (Ranjana, Vishesh, Sundaralingam for Ash…):
 * drops Sales people (they belong on Sales input) and adds anyone newly listed in team routing.
 */
async function stripSalesFromRelevance(task: { id: string; stage: string; status: string; assigneeIds: string; tenderId: string; title?: string }, tender: { businessLine?: string | null; fields?: { fieldKey: string; extractedValue?: string; correctedValue?: string; correctedAt?: Date | string | null }[] }) {
  if (task.stage !== "RELEVANCE" || !OPEN_TASK.includes(task.status)) return task;
  const handed = await db.auditLog.findMany({ where: { tenderId: task.tenderId, action: "Assigned task" }, orderBy: { createdAt: "desc" }, take: 30 });
  if (handed.some((row: { detail?: string }) => String(row.detail || "").startsWith(`${task.title || "Relevance review"} →`))) return task;
  const ids = parseIds(task.assigneeIds);
  const people = ids.length ? await db.user.findMany({ where: { id: { in: ids } } }) : [];
  const salesIds = new Set(people.filter((user: { role: string }) => user.role === "SALES").map((user: { id: string }) => user.id));
  const kept = ids.filter((id) => !salesIds.has(id));
  const reviewers = await ownersFor("RELEVANCE", tender, "REVIEWER");
  const next = [...new Set([...kept, ...reviewers])];
  if (!next.length) return task;
  const assigneeIds = JSON.stringify(next);
  if (assigneeIds === task.assigneeIds) return task;
  await db.workflowTask.update({ where: { id: task.id }, data: { assigneeIds } });
  return { ...task, assigneeIds };
}

/** Puts the current relevance reviewers on open Relevance steps (and removes Sales if they were added by mistake). */
export async function repairRelevanceAssignees(tenderId: string) {
  const tender = await db.tender.findUnique({ where: { id: tenderId }, include: { fields: true } });
  if (!tender) return;
  const open = await db.workflowTask.findMany({ where: { tenderId, stage: "RELEVANCE", status: { in: [...OPEN_TASK] } } });
  for (const task of open) await stripSalesFromRelevance(task, tender);
}

export async function decideRelevance(actor: Actor, taskId: string, decision: "APPROVED" | "REJECTED", comments: string, salesOwnerId = "") {
  const found = await db.workflowTask.findUnique({ where: { id: taskId }, include: { tender: { include: { fields: true } } } });
  if (!found || found.stage !== "RELEVANCE") throw new WorkflowError("Relevance task not found.");
  // If someone handed this step to Sales by mistake, put the reviewers back before deciding.
  const task = { ...found, ...(await stripSalesFromRelevance(found, found.tender)) };
  await assertOpen(actor, task);
  if (decision === "REJECTED" && comments.trim().length < 3) throw new WorkflowError("Rejection comments are required.");
  const calendar = await getCalendar();
  if (decision === "REJECTED") {
    await db.$transaction(async (tx) => {
      const closed = await tx.workflowTask.updateMany({
        where: { id: task.id, status: { in: OPEN_TASK } },
        data: { status: "COMPLETED", decision: "REJECTED", comments: comments.trim(), completedById: actor.id, completedAt: new Date() },
      });
      if (closed.count !== 1) throw new WorkflowError("This relevance review was already decided.");
      await tx.tender.update({
        where: { id: task.tenderId },
        data: {
          relevanceStatus: "REJECTED",
          overallStatus: "REJECTED_CLOSED",
          relevanceOverdue: false,
          closedAt: new Date(),
          closureReason: comments.trim(),
        },
      });
      await tx.approvalRecord.create({
        data: { tenderId: task.tenderId, taskId: task.id, stage: "RELEVANCE", decision: "REJECTED", approverId: actor.id, comments: comments.trim() },
      });
      await audit(tx, { tenderId: task.tenderId, actor, action: "Rejected tender", entity: "Approval", detail: comments.trim() });
    });
    await notifyAddresses({
      tenderId: task.tenderId,
      taskId: task.id,
      event: "RELEVANCE_DECISION",
      addresses: await emailsFor([...parseIds(task.assigneeIds), task.tender.createdById]),
      extra: { decision: "Rejected", comments: comments.trim() },
    });
    return;
  }

  if (!salesOwnerId.trim()) throw new WorkflowError("Choose the Sales person for this tender before approving.");
  const salesPerson = await db.user.findFirst({ where: { id: salesOwnerId.trim(), active: true } });
  const salesOk =
    salesPerson &&
    (salesPerson.role === "SALES" ||
      SALES_ASSIGN_EXTRA_EMAILS.some((email) => email.toLowerCase() === salesPerson.email.toLowerCase()));
  if (!salesOk || !salesPerson) throw new WorkflowError("Choose an active Sales person for this tender.");
  const kind = classifyEmd(task.tender.fields);
  // An ISB / surety bond still starts at the requirement check. Ranjana confirms it, and that opens instrument preparation.
  const plan = kind === "ISB" ? EMD_PLAN.UNCLEAR : EMD_PLAN[kind];
  const owners = await ownersFor(plan.stage, task.tender, "ACCOUNTS");
  const drafters = await ownersFor("DRAFT_COSTING", task.tender, "COSTING");
  const heads = await ownersFor("DEPT_APPROVAL", task.tender, "DEPT_HEAD");
  if (!owners.length) throw new WorkflowError("Nobody who prepares this EMD type can sign in. Add them in Administration.");
  if (!drafters.length) throw new WorkflowError("Add an active costing user before approving tenders.");
  if (!heads.length) throw new WorkflowError("Add an active Department Head before approving tenders.");
  const submitter = task.tender.submitterId ? null : (await ownersFor("BID_SUBMISSION", task.tender, "BID_SUBMITTER"))[0] ?? null;
  const draft = await plannedDue("DRAFT_COSTING", calendar);
  const emd = await plannedDue(plan.stage, calendar);
  const tasks = await db.$transaction(async (tx) => {
    const closed = await tx.workflowTask.updateMany({
      where: { id: task.id, status: { in: OPEN_TASK } },
      data: { status: "COMPLETED", decision: "APPROVED", comments: comments.trim(), completedById: actor.id, completedAt: new Date() },
    });
    if (closed.count !== 1) throw new WorkflowError("This relevance review was already decided.");
    await tx.tender.update({
      where: { id: task.tenderId },
      data: {
        relevanceStatus: "APPROVED",
        overallStatus: "APPROVED_IN_PROGRESS",
        relevanceOverdue: false,
        costingStatus: "DRAFT_IN_PROGRESS",
        emdStatus: plan.emdStatus,
        emdType: kind,
        salesOwnerId: salesPerson.id,
        ...(submitter ? { submitterId: submitter } : {}),
      },
    });
    if (submitter) {
      await tx.bidSubmission.upsert({
        where: { tenderId: task.tenderId },
        create: { tenderId: task.tenderId, submitterId: submitter, status: task.tender.bidStatus },
        update: { submitterId: submitter },
      });
    }
    await tx.emdRecord.upsert({
      where: { tenderId: task.tenderId },
      create: { tenderId: task.tenderId, instrumentType: kind, preparationStatus: "NOT_STARTED" },
      update: { instrumentType: kind },
    });
    await tx.approvalRecord.create({
      data: { tenderId: task.tenderId, taskId: task.id, stage: "RELEVANCE", decision: "APPROVED", approverId: actor.id, comments: comments.trim() },
    });
    const created: WorkflowTask[] = [];
    const costing = await createTask(tx, {
      tenderId: task.tenderId,
      branch: "COSTING",
      stage: "DRAFT_COSTING",
      title: "Draft costing",
      assigneeIds: drafters,
      ...draft,
    });
    const instrument = await createTask(tx, {
      tenderId: task.tenderId,
      branch: "EMD",
      stage: plan.stage,
      title: plan.title,
      assigneeIds: owners,
      ...emd,
    });
    if (costing.created) created.push(costing.task);
    if (instrument.created) created.push(instrument.task);
    await audit(tx, {
      tenderId: task.tenderId,
      actor,
      action: "Approved tender",
      entity: "Approval",
      detail: `Costing and EMD started. EMD route: ${plan.title}. Sales: ${salesPerson.name}.`,
    });
    return created;
  });
  await notifyAddresses({
    tenderId: task.tenderId,
    taskId: task.id,
    event: "RELEVANCE_DECISION",
    addresses: await emailsFor([...parseIds(task.assigneeIds), task.tender.createdById, salesPerson.id]),
    extra: { decision: "Approved", comments: comments.trim() },
  });
  await notifyTasks(task.tenderId, tasks, calendar);
}

const COSTING_DOC: Record<string, string> = {
  DRAFT_COSTING: "COSTING_DRAFT",
  SALES_INPUT: "COSTING_SALES",
  FINAL_COSTING: "COSTING_FINAL",
};

export async function completeCosting(
  actor: Actor,
  taskId: string,
  input: { intent: "complete" | "return"; notes: string; amount: string; file?: { name: string; type: string; buffer: Buffer } },
) {
  const task = await db.workflowTask.findUnique({ where: { id: taskId } });
  if (!task || !COSTING_DOC[task.stage]) throw new WorkflowError("Costing task not found.");
  await assertOpen(actor, task);
  if (input.notes.trim().length < 3) throw new WorkflowError("Record the costing assumptions or the reason for return.");
  const calendar = await getCalendar();
  if (input.intent === "return") {
    const settings = await db.appSettings.findUnique({ where: { id: "default" } });
    const plan = settings?.revisionResetsSla === false ? { dueAt: task.dueAt, slaMinutes: task.slaMinutes } : await plannedDue(task.stage, calendar);
    const returned = await db.workflowTask.updateMany({
      where: { id: task.id, status: { in: OPEN_TASK } },
      data: {
        status: "RETURNED_FOR_REVISION",
        comments: input.notes.trim(),
        dueAt: plan.dueAt,
        baseAt: new Date(),
        slaMinutes: plan.slaMinutes,
        reminder50Sent: false,
        reminder75Sent: false,
        reminder1hSent: false,
        breachSent: false,
        breachLevel2Sent: false,
      },
    });
    if (returned.count !== 1) throw new WorkflowError("This costing task was already completed.");
    await db.tender.update({ where: { id: task.tenderId }, data: { costingStatus: "RETURNED" } });
    await audit(db, { tenderId: task.tenderId, actor, action: "Returned costing for revision", entity: "WorkflowTask", detail: input.notes.trim() });
    return;
  }
  // The draft can be handed on with its assumptions alone; sales input and final costing need their sheet.
  if (!input.file && task.stage !== "DRAFT_COSTING") throw new WorkflowError("Attach the costing sheet before completing this task.");
  if (input.file && input.file.buffer.length > 20 * 1024 * 1024) throw new WorkflowError("The costing sheet is larger than 20 MB.");
  const amount = parseInr(input.amount);
  if (task.stage === "FINAL_COSTING" && amount == null) throw new WorkflowError("Enter the final costing amount as a number, without crore or lakh wording.");
  const sheet = input.file;
  const storedPath = sheet ? await storeFile(task.tenderId, sheet.name, sheet.buffer) : "";
  const version = (await db.costingRecord.count({ where: { tenderId: task.tenderId } })) + 1;
  const routing = await db.tender.findUnique({ where: { id: task.tenderId } });
  const nextStage =
    task.stage === "DRAFT_COSTING"
      ? { stage: "SALES_INPUT", title: "Sales costing input", status: "SALES_PENDING", owners: await ownersFor("SALES_INPUT", routing, "SALES") }
      : task.stage === "SALES_INPUT"
        ? { stage: "FINAL_COSTING", title: "Final costing", status: "FINAL_IN_PROGRESS", owners: await ownersFor("FINAL_COSTING", routing, "COSTING") }
        : { stage: "DEPT_APPROVAL", title: "Department head approval", status: "PENDING_DEPT", owners: await ownersFor("DEPT_APPROVAL", routing, "DEPT_HEAD") };
  if (!nextStage.owners.length) {
    throw new WorkflowError(
      nextStage.stage === "SALES_INPUT"
        ? "No Sales person is set for this tender. Approve relevance again with a Sales person, or assign Sales input to one person."
        : `Nobody for ${nextStage.title.toLowerCase()} can sign in. Add them in Administration.`,
    );
  }
  const plan = await plannedDue(nextStage.stage, calendar);
  const created = await db.$transaction(async (tx) => {
    const document = sheet
      ? await tx.tenderDocument.create({
          data: {
            tenderId: task.tenderId,
            fileName: sheet.name,
            storedPath,
            mimeType: sheet.type || "application/octet-stream",
            sizeBytes: sheet.buffer.length,
            sha256: sha256(sheet.buffer),
            docType: COSTING_DOC[task.stage],
            uploadedById: actor.id,
          },
        })
      : null;
    await tx.costingRecord.create({
      data: {
        tenderId: task.tenderId,
        version,
        stage: task.stage,
        assumptions: input.notes.trim(),
        amount,
        documentId: document?.id ?? "",
        createdById: actor.id,
      },
    });
    const closed = await tx.workflowTask.updateMany({
      where: { id: task.id, status: { in: OPEN_TASK } },
      data: { status: "COMPLETED", decision: "COMPLETED", comments: input.notes.trim(), completedById: actor.id, completedAt: new Date() },
    });
    if (closed.count !== 1) throw new WorkflowError("This costing task was already completed.");
    await tx.tender.update({
      where: { id: task.tenderId },
      data: {
        costingStatus: nextStage.status,
        approvalStatus: task.stage === "FINAL_COSTING" ? "PENDING" : undefined,
        finalCostingValue: task.stage === "FINAL_COSTING" ? amount : undefined,
      },
    });
    const follow = await createTask(tx, {
      tenderId: task.tenderId,
      branch: "COSTING",
      stage: nextStage.stage,
      title: nextStage.title,
      // Sales input is only the person chosen at relevance — never the whole Sales team.
      assigneeIds: nextStage.owners,
      ...plan,
    });
    await audit(tx, { tenderId: task.tenderId, actor, action: `Completed ${task.title}`, entity: "CostingRecord", detail: input.notes.trim() });
    return follow.created ? follow.task : null;
  });
  if (created) await notifyTasks(task.tenderId, [created], calendar);
  await notifyAddresses({
    tenderId: task.tenderId,
    taskId: task.id,
    event: "TASK_COMPLETED",
    addresses: await emailsFor([actor.id]),
    extra: { taskTitle: task.title, detail: input.notes.trim() },
  });
}

export async function decideDepartment(
  actor: Actor,
  taskId: string,
  decision: "APPROVED" | "REJECTED" | "RETURNED",
  comments: string,
  returnStage = "FINAL_COSTING",
) {
  const task = await db.workflowTask.findUnique({ where: { id: taskId } });
  if (!task || task.stage !== "DEPT_APPROVAL") throw new WorkflowError("Department approval task not found.");
  await assertOpen(actor, task);
  if (decision !== "APPROVED" && comments.trim().length < 3) throw new WorkflowError("Comments are required when costing is rejected or returned.");
  const calendar = await getCalendar();
  const settings = await db.appSettings.findUnique({ where: { id: "default" } });
  if (decision === "APPROVED") {
    await db.$transaction(async (tx) => {
      const closed = await tx.workflowTask.updateMany({
        where: { id: task.id, status: { in: OPEN_TASK } },
        data: { status: "COMPLETED", decision: "APPROVED", comments: comments.trim(), completedById: actor.id, completedAt: new Date() },
      });
      if (closed.count !== 1) throw new WorkflowError("This approval was already decided.");
      const latest = await tx.costingRecord.findFirst({ where: { tenderId: task.tenderId, stage: "FINAL_COSTING" }, orderBy: { version: "desc" } });
      await tx.tender.update({
        where: { id: task.tenderId },
        data: { costingStatus: "APPROVED", approvalStatus: "APPROVED", finalCostingValue: latest?.amount ?? undefined },
      });
      await tx.approvalRecord.create({
        data: { tenderId: task.tenderId, taskId: task.id, stage: "DEPT_APPROVAL", decision: "APPROVED", approverId: actor.id, comments: comments.trim() },
      });
      await audit(tx, { tenderId: task.tenderId, actor, action: "Approved final costing", entity: "Approval", detail: comments.trim() });
    });
    await evaluateReadiness(task.tenderId);
  } else if (decision === "REJECTED") {
    const routing = await db.tender.findUnique({ where: { id: task.tenderId } });
    const deciders = await ownersFor("BUSINESS_DECISION", routing, "DEPT_HEAD");
    const plan = await plannedDue("BUSINESS_DECISION", calendar);
    const follow = await db.$transaction(async (tx) => {
      const closed = await tx.workflowTask.updateMany({
        where: { id: task.id, status: { in: OPEN_TASK } },
        data: { status: "REJECTED", decision: "REJECTED", comments: comments.trim(), completedById: actor.id, completedAt: new Date() },
      });
      if (closed.count !== 1) throw new WorkflowError("This approval was already decided.");
      await tx.tender.update({
        where: { id: task.tenderId },
        data: { costingStatus: "REJECTED", approvalStatus: "REJECTED", finalCostingValue: null },
      });
      await tx.approvalRecord.create({
        data: { tenderId: task.tenderId, taskId: task.id, stage: "DEPT_APPROVAL", decision: "REJECTED", approverId: actor.id, comments: comments.trim() },
      });
      const business = await createTask(tx, {
        tenderId: task.tenderId,
        branch: "COSTING",
        stage: "BUSINESS_DECISION",
        title: "Business decision after costing rejection",
        assigneeIds: deciders.length ? deciders : [actor.id],
        ...plan,
      });
      await audit(tx, { tenderId: task.tenderId, actor, action: "Rejected final costing", entity: "Approval", detail: comments.trim() });
      return business.created ? business.task : null;
    });
    if (follow) await notifyTasks(task.tenderId, [follow], calendar);
  } else {
    const stage = ["DRAFT_COSTING", "SALES_INPUT", "FINAL_COSTING"].includes(returnStage) ? returnStage : "FINAL_COSTING";
    const routing = await db.tender.findUnique({ where: { id: task.tenderId } });
    const owners = await ownersFor(stage, routing, stage === "SALES_INPUT" ? "SALES" : "COSTING");
    if (!owners.length) throw new WorkflowError("Nobody for that costing step can sign in. Add them in Administration.");
    const plan = settings?.revisionResetsSla === false && stage === "FINAL_COSTING"
      ? { dueAt: task.dueAt, slaMinutes: task.slaMinutes }
      : await plannedDue(stage, calendar);
    const title = stage === "DRAFT_COSTING" ? "Draft costing" : stage === "SALES_INPUT" ? "Sales costing input" : "Final costing";
    const follow = await db.$transaction(async (tx) => {
      const closed = await tx.workflowTask.updateMany({
        where: { id: task.id, status: { in: OPEN_TASK } },
        data: { status: "COMPLETED", decision: "RETURNED", comments: comments.trim(), completedById: actor.id, completedAt: new Date() },
      });
      if (closed.count !== 1) throw new WorkflowError("This approval was already decided.");
      await tx.tender.update({
        where: { id: task.tenderId },
        data: { costingStatus: "RETURNED", approvalStatus: "RETURNED", finalCostingValue: null },
      });
      await tx.approvalRecord.create({
        data: { tenderId: task.tenderId, taskId: task.id, stage: "DEPT_APPROVAL", decision: "RETURNED", approverId: actor.id, comments: comments.trim() },
      });
      const next = await createTask(tx, {
        tenderId: task.tenderId,
        branch: "COSTING",
        stage,
        title,
        assigneeIds: owners,
        ...plan,
      });
      await audit(tx, { tenderId: task.tenderId, actor, action: "Returned costing for revision", entity: "Approval", detail: `${title}. ${comments.trim()}` });
      return next.created ? next.task : null;
    });
    if (follow) await notifyTasks(task.tenderId, [follow], calendar);
  }
  await notifyAddresses({
    tenderId: task.tenderId,
    taskId: task.id,
    event: "APPROVAL_DECISION",
    addresses: await emailsFor([actor.id, (await db.tender.findUnique({ where: { id: task.tenderId } }))?.createdById || ""]),
    extra: { decision: decision === "RETURNED" ? "Returned for revision" : decision === "APPROVED" ? "Approved" : "Rejected", comments: comments.trim() },
  });
}

/** The step a send-back reopens. The first steps have none. */
const STEP_BEFORE: Record<string, { stage: string; branch: string; title: string; role: string }> = {
  RELEVANCE: { stage: "DATA_VALIDATION", branch: "MAIN", title: "Review extracted tender data", role: "COORDINATOR" },
  DRAFT_COSTING: { stage: "RELEVANCE", branch: "MAIN", title: "Relevance review", role: "REVIEWER" },
  SALES_INPUT: { stage: "DRAFT_COSTING", branch: "COSTING", title: "Draft costing", role: "COSTING" },
  FINAL_COSTING: { stage: "SALES_INPUT", branch: "COSTING", title: "Sales costing input", role: "SALES" },
  DEPT_APPROVAL: { stage: "FINAL_COSTING", branch: "COSTING", title: "Final costing", role: "COSTING" },
  BUSINESS_DECISION: { stage: "DEPT_APPROVAL", branch: "COSTING", title: "Department head approval", role: "DEPT_HEAD" },
  BID_SUBMISSION: { stage: "DEPT_APPROVAL", branch: "COSTING", title: "Department head approval", role: "DEPT_HEAD" },
  EMD_CLARIFICATION: { stage: "RELEVANCE", branch: "MAIN", title: "Relevance review", role: "REVIEWER" },
};

const SEND_BACK_ROLES = ["ADMIN", "COORDINATOR", "REVIEWER", "DEPT_HEAD", "GROUP_CEO"];

function statusFor(stage: string) {
  switch (stage) {
    case "DATA_VALIDATION":
      return { overallStatus: "DATA_VALIDATION_REQUIRED", relevanceStatus: "NOT_STARTED" };
    case "RELEVANCE":
      return { overallStatus: "PENDING_RELEVANCE", relevanceStatus: "PENDING" };
    case "DRAFT_COSTING":
      return { overallStatus: "APPROVED_IN_PROGRESS", costingStatus: "DRAFT_IN_PROGRESS", approvalStatus: "NOT_STARTED" };
    case "SALES_INPUT":
      return { costingStatus: "SALES_PENDING", approvalStatus: "NOT_STARTED" };
    case "FINAL_COSTING":
      return { costingStatus: "FINAL_IN_PROGRESS", approvalStatus: "NOT_STARTED" };
    case "DEPT_APPROVAL":
      return { overallStatus: "APPROVED_IN_PROGRESS", costingStatus: "PENDING_DEPT", approvalStatus: "PENDING" };
    case "EMD_CLARIFICATION":
      return { emdStatus: "CLARIFICATION_REQUIRED" };
    case "EMD_BG":
      return { emdStatus: "PENDING_BG" };
    case "EMD_ISB":
      return { emdStatus: "PENDING_ISB" };
    case "EMD_EXEMPTION":
      return { emdStatus: "EXEMPTION_VERIFICATION" };
    case "EMD_OTHER":
      return { emdStatus: "IN_PROGRESS" };
    default:
      return {};
  }
}

async function previousStep(task: { tenderId: string; stage: string }) {
  if (["EMD_BG", "EMD_ISB", "EMD_EXEMPTION", "EMD_OTHER"].includes(task.stage)) {
    const clarified = await db.workflowTask.findFirst({ where: { tenderId: task.tenderId, stage: "EMD_CLARIFICATION" } });
    if (clarified) return { stage: "EMD_CLARIFICATION", branch: "EMD", title: "Clarify EMD requirement", role: "REVIEWER" };
    return { stage: "RELEVANCE", branch: "MAIN", title: "Relevance review", role: "REVIEWER" };
  }
  return STEP_BEFORE[task.stage] ?? null;
}

/** Closes the open step and reopens the previous one, with the remark mailed to its owner. */
export async function sendBack(actor: Actor, taskId: string, remark: string) {
  const note = remark.trim();
  if (note.length < 3) throw new WorkflowError("Enter a remark before sending this step back.");
  const task = await db.workflowTask.findUnique({ where: { id: taskId } });
  if (!task) throw new WorkflowError("That step was not found.");
  if (!WORKABLE.includes(task.status)) throw new WorkflowError("This step is already closed.");
  await reopenTask(task);
  const assigned = parseIds(task.assigneeIds).includes(actor.id);
  if (!assigned && !SEND_BACK_ROLES.includes(actor.role)) throw new WorkflowError("Only the person on this step can send it back.");
  const prev = await previousStep(task);
  if (!prev) throw new WorkflowError("This is the first step. There is nothing to send it back to.");
  const routing = await db.tender.findUnique({ where: { id: task.tenderId } });
  const earlier = await db.workflowTask.findMany({ where: { tenderId: task.tenderId, stage: prev.stage } });
  const last = earlier.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
  const remembered = last ? [...new Set([...parseIds(last.assigneeIds), last.completedById].filter(Boolean))] : [];
  const stillActive = remembered.length ? await db.user.findMany({ where: { id: { in: remembered }, active: true } }) : [];
  const owners = stillActive.length ? stillActive.map((user) => user.id) : await ownersFor(prev.stage, routing ?? {}, prev.role);
  if (!owners.length) throw new WorkflowError(`Nobody for ${prev.title} can sign in. Add them in Administration.`);
  const calendar = await getCalendar();
  const plan = await plannedDue(prev.stage, calendar);
  const follow = await db.$transaction(async (tx) => {
    const closed = await tx.workflowTask.updateMany({
      where: { id: task.id, status: { in: OPEN_TASK } },
      data: { status: "COMPLETED", decision: "RETURNED", comments: note, completedById: actor.id, completedAt: new Date() },
    });
    if (closed.count !== 1) throw new WorkflowError("This step was already closed.");
    await tx.tender.update({ where: { id: task.tenderId }, data: statusFor(prev.stage) });
    const open = await tx.workflowTask.findFirst({ where: { tenderId: task.tenderId, stage: prev.stage, status: { in: WORKABLE } } });
    const data = {
      status: "RETURNED_FOR_REVISION",
      comments: note,
      assigneeIds: JSON.stringify(owners),
      dueAt: plan.dueAt,
      slaMinutes: plan.slaMinutes,
      baseAt: new Date(),
      reminder50Sent: false,
      reminder75Sent: false,
      reminder1hSent: false,
      breachSent: false,
      breachLevel2Sent: false,
    };
    const next = open
      ? await tx.workflowTask.update({ where: { id: open.id }, data })
      : await tx.workflowTask.create({
          data: { tenderId: task.tenderId, branch: prev.branch, stage: prev.stage, title: last?.title || prev.title, ...data },
        });
    await audit(tx, {
      tenderId: task.tenderId,
      actor,
      action: "Sent back",
      entity: "WorkflowTask",
      detail: `${task.title} sent back to ${prev.title}. ${note}`,
    });
    return next;
  });
  await notifyTasks(task.tenderId, [follow], calendar);
}

/** Where each step sits: its track (steps in one track follow each other) and its order in that track. */
const STEP_LANE: Record<string, { lane: "MAIN" | "COSTING" | "EMD" | "BID"; order: number; branch: string; title: string; role: string }> = {
  DATA_VALIDATION: { lane: "MAIN", order: 0, branch: "MAIN", title: "Review extracted tender data", role: "COORDINATOR" },
  OCR_EXCEPTION: { lane: "MAIN", order: 0, branch: "MAIN", title: "Extraction exception", role: "COORDINATOR" },
  RELEVANCE: { lane: "MAIN", order: 1, branch: "MAIN", title: "Relevance review", role: "REVIEWER" },
  DRAFT_COSTING: { lane: "COSTING", order: 2, branch: "COSTING", title: "Draft costing", role: "COSTING" },
  SALES_INPUT: { lane: "COSTING", order: 3, branch: "COSTING", title: "Sales costing input", role: "SALES" },
  FINAL_COSTING: { lane: "COSTING", order: 4, branch: "COSTING", title: "Final costing", role: "COSTING" },
  DEPT_APPROVAL: { lane: "COSTING", order: 5, branch: "COSTING", title: "Department head approval", role: "DEPT_HEAD" },
  BUSINESS_DECISION: { lane: "COSTING", order: 6, branch: "COSTING", title: "Business decision", role: "DEPT_HEAD" },
  EMD_CLARIFICATION: { lane: "EMD", order: 2, branch: "EMD", title: "Clarify EMD requirement", role: "REVIEWER" },
  EMD_BG: { lane: "EMD", order: 3, branch: "EMD", title: "Bank guarantee", role: "ACCOUNTS" },
  EMD_ISB: { lane: "EMD", order: 3, branch: "EMD", title: "ISB / surety bond", role: "EMD_ISB" },
  EMD_EXEMPTION: { lane: "EMD", order: 3, branch: "EMD", title: "EMD exemption", role: "ACCOUNTS" },
  EMD_OTHER: { lane: "EMD", order: 3, branch: "EMD", title: "EMD instrument", role: "ACCOUNTS" },
  BID_SUBMISSION: { lane: "BID", order: 7, branch: "BID", title: "Bid submission", role: "BID_SUBMITTER" },
};

/** True when sending the tender back to `target` should close the open step `stage` (it comes after the target). */
function comesAfter(stage: string, target: string) {
  const from = STEP_LANE[target];
  const step = STEP_LANE[stage];
  if (!from || !step || stage === target) return false;
  if (from.lane === "MAIN") return true;
  if (from.lane === "BID") return false;
  return step.lane === "BID" || (step.lane === from.lane && step.order > from.order);
}

/** The earlier steps an administrator can send a tender back to: every step it has already been through. */
export async function sendBackTargets(tenderId: string) {
  const tasks = await db.workflowTask.findMany({ where: { tenderId }, orderBy: { createdAt: "asc" } });
  const seen: string[] = [];
  for (const task of tasks) if (STEP_LANE[task.stage] && !seen.includes(task.stage)) seen.push(task.stage);
  return seen;
}

/**
 * Administrator only: send a tender back to any step it has already been through. Open steps after it (in the same
 * track) are closed as returned, the chosen step reopens for its last owner with the remark, and a closed tender
 * (rejected, closed for business, missed or cancelled) is opened again. Won and lost tenders keep their outcome.
 */
export async function adminSendBack(actor: Actor, tenderId: string, target: string, remark: string) {
  if (actor.role !== "ADMIN") throw new WorkflowError("Only an administrator can send a tender back to an earlier step.");
  const note = remark.trim();
  if (note.length < 3) throw new WorkflowError("Enter a remark saying why it is being sent back.");
  const tender = await db.tender.findUnique({ where: { id: tenderId } });
  if (!tender) throw new WorkflowError("That tender was not found.");
  if (["WON", "LOST"].includes(tender.overallStatus)) throw new WorkflowError("This tender already has a result (won or lost), so it cannot be sent back.");
  const step = STEP_LANE[target];
  if (!step) throw new WorkflowError("Choose the step to send it back to.");
  if (!(await sendBackTargets(tenderId)).includes(target)) throw new WorkflowError("The tender has not been through that step yet.");
  if (target !== "DATA_VALIDATION" && tender.bidSubmissionEnd && new Date(tender.bidSubmissionEnd).getTime() <= Date.now()) {
    throw new WorkflowError("The bid submission deadline has passed. Change the deadline first, or send it back to data validation to correct it.");
  }

  const tasks = await db.workflowTask.findMany({ where: { tenderId } });
  const later = tasks.filter((task) => WORKABLE.includes(task.status) && comesAfter(task.stage, target));
  const earlier = tasks.filter((task) => task.stage === target).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  const last = earlier[0];
  const remembered = last ? [...new Set([...parseIds(last.assigneeIds), last.completedById].filter(Boolean))] : [];
  const stillActive = remembered.length ? await db.user.findMany({ where: { id: { in: remembered }, active: true } }) : [];
  const owners = stillActive.length ? stillActive.map((user) => user.id) : await ownersFor(target, tender, step.role);
  if (!owners.length) throw new WorkflowError(`Nobody for ${STAGE_TITLE(target)} can sign in. Add them in Administration.`);

  const closed = CLOSED_OVERALL.includes(tender.overallStatus);
  const status: Record<string, unknown> = { ...statusFor(target) };
  if (step.lane === "MAIN") Object.assign(status, { costingStatus: "NOT_STARTED", approvalStatus: "NOT_STARTED", emdStatus: "NOT_STARTED", bidStatus: "NOT_YET_SUBMITTED" });
  if (step.lane === "BID") Object.assign(status, { overallStatus: "READY_TO_BID", bidStatus: "NOT_YET_SUBMITTED" });
  if (closed) {
    Object.assign(status, { closedAt: null, closureReason: "", deadlineMissed: false, bidStatus: "NOT_YET_SUBMITTED" });
    if (!status.overallStatus) status.overallStatus = "APPROVED_IN_PROGRESS";
  }

  const calendar = await getCalendar();
  const plan = await plannedDue(target, calendar);
  const follow = await db.$transaction(async (tx) => {
    for (const task of later) {
      await tx.workflowTask.update({
        where: { id: task.id },
        data: { status: "COMPLETED", decision: "RETURNED", comments: `Sent back to ${STAGE_TITLE(target)} by ${actor.name}. ${note}`, completedById: actor.id, completedAt: new Date() },
      });
    }
    await tx.tender.update({ where: { id: tenderId }, data: status });
    const open = tasks.find((task) => task.stage === target && WORKABLE.includes(task.status));
    const data = {
      status: "RETURNED_FOR_REVISION",
      comments: note,
      assigneeIds: JSON.stringify(owners),
      dueAt: plan.dueAt,
      slaMinutes: plan.slaMinutes,
      baseAt: new Date(),
      reminder50Sent: false,
      reminder75Sent: false,
      reminder1hSent: false,
      breachSent: false,
      breachLevel2Sent: false,
      completedAt: null,
      completedById: "",
      decision: "",
    };
    const next = open
      ? await tx.workflowTask.update({ where: { id: open.id }, data })
      : await tx.workflowTask.create({ data: { tenderId, branch: step.branch, stage: target, title: last?.title || step.title, ...data } });
    await audit(tx, {
      tenderId,
      actor,
      action: "Sent back by administrator",
      entity: "Tender",
      detail: `Sent back to ${STAGE_TITLE(target)}${closed ? " and reopened" : ""}${later.length ? `; closed ${later.map((task) => task.title).join(", ")}` : ""}. ${note}`,
    });
    return next;
  });
  await notifyTasks(tenderId, [follow], calendar);
  return { step: STAGE_TITLE(target), reopened: closed, closedSteps: later.length };
}

const STAGE_TITLE = (stage: string) => STEP_LANE[stage]?.title ?? stage;

export async function saveEmdProgress(
  actor: Actor,
  taskId: string,
  input: {
    intent: "save" | "complete";
    amount: string;
    beneficiary: string;
    referenceNumber: string;
    exemptionBasis: string;
    notes: string;
    authorityNote: string;
    submittedToAuthority: boolean;
    preparationStatus: string;
    stampAmount: string;
    files?: { name: string; type: string; buffer: Buffer }[];
  },
) {
  const task = await db.workflowTask.findUnique({ where: { id: taskId }, include: { tender: { include: { emd: true } } } });
  if (!task || task.branch !== "EMD" || task.stage === "EMD_CLARIFICATION") throw new WorkflowError("EMD task not found.");
  await assertOpen(actor, task);
  const settings = await db.appSettings.findUnique({ where: { id: "default" } });
  let documentId = task.tender.emd?.documentId || "";
  for (const file of input.files ?? []) {
    if (file.buffer.length > 20 * 1024 * 1024) throw new WorkflowError(`${file.name} is larger than 20 MB.`);
    const hash = sha256(file.buffer);
    const existing = await db.tenderDocument.findFirst({ where: { tenderId: task.tenderId, sha256: hash, docType: "EMD_EVIDENCE" } });
    if (existing) {
      documentId = existing.id;
      continue;
    }
    const storedPath = await storeFile(task.tenderId, file.name, file.buffer);
    const document = await db.tenderDocument.create({
      data: {
        tenderId: task.tenderId,
        fileName: file.name,
        storedPath,
        mimeType: file.type || "application/octet-stream",
        sizeBytes: file.buffer.length,
        sha256: hash,
        docType: "EMD_EVIDENCE",
        uploadedById: actor.id,
      },
    });
    documentId = document.id;
  }
  if (!documentId) {
    const prior = await db.tenderDocument.findFirst({
      where: { tenderId: task.tenderId, docType: { in: ["EMD_EVIDENCE", "EMD_DOCUMENT"] } },
      orderBy: { uploadedAt: "desc" },
    });
    if (prior) documentId = prior.id;
  }
  // ISB instrument preparation: the upload itself moves the step on to second verification.
  const isbHandoff =
    input.intent === "complete" &&
    task.stage === "EMD_ISB" &&
    ["PENDING_ISB", "IN_PROGRESS", "NOT_STARTED", "OVERDUE"].includes(task.tender.emdStatus);
  if (isbHandoff) {
    if (!documentId) throw new WorkflowError("Upload the ISB document, then send it to second verification.");
    await writeEmd(task.tenderId, task.stage, {
      amount: input.amount.trim(),
      stampAmount: input.stampAmount.trim(),
      beneficiary: input.beneficiary.trim(),
      referenceNumber: input.referenceNumber.trim(),
      exemptionBasis: input.exemptionBasis.trim(),
      notes: input.notes.trim(),
      preparationStatus: "PREPARED",
      documentId,
      submittedToAuthority: input.submittedToAuthority,
      authorityNote: input.authorityNote.trim(),
    });
    await db.workflowTask.updateMany({
      where: { id: task.id, status: { in: OPEN_TASK } },
      data: { status: "IN_PROGRESS", comments: input.notes.trim() || "ISB document uploaded." },
    });
    await db.tender.update({ where: { id: task.tenderId }, data: { emdStatus: "VERIFICATION_PENDING" } });
    await audit(db, { tenderId: task.tenderId, actor, action: "Uploaded ISB document", entity: "EmdRecord", detail: "Sent to second verification." });
    return;
  }
  if (input.intent === "complete") {
    if (input.preparationStatus !== "Verified") throw new WorkflowError("Mark the instrument verified before completing the EMD task.");
    if (!documentId) throw new WorkflowError("Attach preparation evidence before completing the EMD task.");
    if (task.stage === "EMD_EXEMPTION" && input.exemptionBasis.trim().length < 3) {
      throw new WorkflowError("Record the exemption basis and why it applies to this tender.");
    }
    if (task.stage !== "EMD_EXEMPTION") {
      if (parseInr(input.amount) == null && !input.amount.trim()) throw new WorkflowError("Record the EMD amount shown on the instrument.");
      if (!input.referenceNumber.trim()) throw new WorkflowError("Record the instrument reference number.");
    }
    if (task.stage === "EMD_BG" && !input.beneficiary.trim()) throw new WorkflowError("Record the bank guarantee beneficiary.");
    if (input.submittedToAuthority && input.authorityNote.trim().length < 3) {
      throw new WorkflowError("Describe how the instrument was submitted to the tendering authority.");
    }
  }

  const bothRequired = Boolean(settings?.bgRequiresBoth && task.stage === "EMD_BG" && input.intent === "complete");
  if (bothRequired) {
    const prior = await db.taskAction.findFirst({ where: { taskId: task.id, userId: actor.id, action: "COMPLETE" } });
    if (!prior) {
      await db.taskAction.create({
        data: { taskId: task.id, userId: actor.id, action: "COMPLETE", comments: input.notes.trim() },
      });
    }
    const actions = await db.taskAction.findMany({ where: { taskId: task.id, action: "COMPLETE" } });
    const done = new Set(actions.map((action) => action.userId));
    if (!parseIds(task.assigneeIds).every((id) => done.has(id))) {
      await writeEmd(task.tenderId, task.stage, {
        amount: input.amount.trim(),
        stampAmount: input.stampAmount.trim(),
        beneficiary: input.beneficiary.trim(),
        referenceNumber: input.referenceNumber.trim(),
        exemptionBasis: input.exemptionBasis.trim(),
        notes: input.notes.trim(),
        preparationStatus: "VERIFICATION_PENDING",
        documentId,
        submittedToAuthority: input.submittedToAuthority,
        authorityNote: input.authorityNote.trim(),
      });
      await db.workflowTask.update({ where: { id: task.id }, data: { status: "IN_PROGRESS", comments: input.notes.trim() } });
      await db.tender.update({ where: { id: task.tenderId }, data: { emdStatus: "VERIFICATION_PENDING" } });
      await audit(db, { tenderId: task.tenderId, actor, action: "Verified part of the bank guarantee", entity: "EmdRecord", detail: "Waiting for the second Accounts owner." });
      return;
    }
  }

  const emdStatus = input.intent === "save"
    ? task.tender.emdStatus === "NOT_STARTED" ? "IN_PROGRESS" : task.tender.emdStatus
    : input.submittedToAuthority
      ? "SUBMITTED_EVIDENCE"
      : "COMPLETED";
  await writeEmd(task.tenderId, task.stage, {
    amount: input.amount.trim(),
    stampAmount: input.stampAmount.trim(),
    beneficiary: input.beneficiary.trim(),
    referenceNumber: input.referenceNumber.trim(),
    exemptionBasis: input.exemptionBasis.trim(),
    notes: input.notes.trim(),
    preparationStatus: input.intent === "complete" ? "VERIFIED" : input.preparationStatus || "IN_PROGRESS",
    documentId,
    submittedToAuthority: input.submittedToAuthority,
    authorityNote: input.authorityNote.trim(),
    verifiedAt: input.intent === "complete" ? new Date() : undefined,
    completedAt: input.intent === "complete" ? new Date() : undefined,
  });
  if (input.intent === "save") {
    await db.workflowTask.updateMany({
      where: { id: task.id, status: { in: OPEN_TASK } },
      data: { status: "IN_PROGRESS", comments: input.notes.trim() },
    });
    await db.tender.update({ where: { id: task.tenderId }, data: { emdStatus: emdStatus === "PENDING_BG" || emdStatus === "PENDING_ISB" || emdStatus === "EXEMPTION_VERIFICATION" ? "IN_PROGRESS" : emdStatus } });
    return;
  }
  await db.workflowTask.updateMany({
    where: { id: task.id, status: { in: OPEN_TASK } },
    data: { status: "COMPLETED", decision: "COMPLETED", comments: input.notes.trim(), completedById: actor.id, completedAt: new Date() },
  });
  const exposure = parseInr(input.amount);
  await db.tender.update({
    where: { id: task.tenderId },
    data: { emdStatus, emdExposure: task.stage === "EMD_EXEMPTION" ? 0 : exposure ?? undefined },
  });
  await audit(db, { tenderId: task.tenderId, actor, action: "Completed EMD preparation", entity: "EmdRecord", detail: input.notes.trim() });
  await notifyAddresses({
    tenderId: task.tenderId,
    taskId: task.id,
    event: "EMD_COMPLETED",
    addresses: await emailsFor([actor.id, task.tender.createdById]),
    extra: { decision: emdStatus === "SUBMITTED_EVIDENCE" ? "Submitted / evidence recorded" : "Prepared and verified", detail: input.notes.trim() },
  });
  await evaluateReadiness(task.tenderId);
}

/** The yellow-marked details of the bank guarantee request letter sent to the issuing bank. */
export const BG_REQUEST_KEYS = [
  "letterDate",
  "beneficiaryName",
  "beneficiaryCin",
  "beneficiaryAddress",
  "contractSummary",
  "bankName",
  "bankBranch",
  "accountNumber",
  "accountName",
  "ifsc",
  "percent",
  "amount",
  "marginPercent",
  "expiryDate",
  "claimExpiryDate",
] as const;

const EMD_STAGES = ["EMD_CLARIFICATION", "EMD_BG", "EMD_ISB", "EMD_EXEMPTION", "EMD_OTHER"];

const EMD_KIND: Record<string, string> = { EMD_BG: "BG", EMD_ISB: "ISB", EMD_EXEMPTION: "EXEMPTION", EMD_OTHER: "OTHER" };

/** Creates the EMD row when the task was opened without one, then stores the latest fields. */
async function writeEmd(tenderId: string, stage: string, data: Record<string, unknown>) {
  await db.emdRecord.upsert({
    where: { tenderId },
    create: { tenderId, instrumentType: EMD_KIND[stage] || "OTHER", ...data },
    update: data,
  });
}

/** Deletes one stored file. Only an administrator can remove a tender document. */
export async function removeDocument(actor: Actor, tenderId: string, documentId: string) {
  if (actor.role !== "ADMIN") throw new WorkflowError("Only an administrator can delete a document.");
  const document = await db.tenderDocument.findFirst({ where: { id: documentId, tenderId } });
  if (!document) throw new WorkflowError("That file was not found on this tender.");
  await db.tenderDocument.delete({ where: { id: document.id } });
  if (document.storedPath) await deleteStored(document.storedPath).catch(() => undefined);
  const emd = await db.emdRecord.findUnique({ where: { tenderId } });
  if (emd?.documentId === document.id) await db.emdRecord.update({ where: { tenderId }, data: { documentId: "" } });
  const bid = await db.bidSubmission.findUnique({ where: { tenderId } });
  if (bid?.evidenceDocumentId === document.id) await db.bidSubmission.update({ where: { tenderId }, data: { evidenceDocumentId: "" } });
  await db.costingRecord.updateMany({ where: { documentId: document.id }, data: { documentId: "" } });
  await audit(db, { tenderId, actor, action: "Deleted document", entity: "TenderDocument", detail: document.fileName });
}

/** Removes one file the EMD owner uploaded on this tender. */
export async function removeEmdDocument(actor: Actor, tenderId: string, documentId: string) {
  await assertEmdWorker(actor, tenderId);
  const document = await db.tenderDocument.findFirst({ where: { id: documentId, tenderId } });
  if (!document || (document.docType !== "EMD_DOCUMENT" && document.docType !== "EMD_EVIDENCE")) {
    throw new WorkflowError("That file is not on this EMD task.");
  }
  await db.tenderDocument.delete({ where: { id: document.id } });
  if (document.storedPath) await deleteStored(document.storedPath).catch(() => undefined);
  const emd = await db.emdRecord.findUnique({ where: { tenderId } });
  if (emd?.documentId === document.id) await db.emdRecord.update({ where: { tenderId }, data: { documentId: "" } });
  await audit(db, { tenderId, actor, action: "Removed EMD file", entity: "TenderDocument", detail: document.fileName });
}

async function assertEmdWorker(actor: Actor, tenderId: string) {
  const holder = await db.workflowTask.findFirst({
    where: { tenderId, status: { in: WORKABLE }, assigneeIds: { contains: `"${actor.id}"` }, stage: { in: EMD_STAGES } },
  });
  if (!holder && !MANAGER_ROLES.includes(actor.role)) throw new WorkflowError("Only the person on the EMD task can do this.");
}

/** True when the form carried BG letter details worth saving. */
export function hasBgRequest(input: Record<string, string>) {
  return Boolean((input.beneficiaryName ?? "").trim());
}

/**
 * Stores any supporting files from an EMD task: any file type, up to 20 MB each.
 * A file already on the tender is skipped rather than refused, so a retried form does not fail.
 */
export async function attachEmdDocuments(actor: Actor, tenderId: string, files: { name: string; type: string; buffer: Buffer }[]) {
  if (!files.length) return 0;
  await assertEmdWorker(actor, tenderId);
  for (const file of files) if (file.buffer.length > 20 * 1024 * 1024) throw new WorkflowError(`${file.name} is larger than 20 MB.`);
  const stored: string[] = [];
  for (const file of files) {
    const hash = sha256(file.buffer);
    if (await db.tenderDocument.findFirst({ where: { tenderId, sha256: hash } })) continue;
    const storedPath = await storeFile(tenderId, file.name, file.buffer);
    const version = (await db.tenderDocument.count({ where: { tenderId, docType: "EMD_DOCUMENT" } })) + 1;
    await createDocument({
      tenderId,
      fileName: file.name,
      storedPath,
      mimeType: file.type || "application/octet-stream",
      sizeBytes: file.buffer.length,
      sha256: hash,
      docType: "EMD_DOCUMENT",
      version,
      uploadedById: actor.id,
      textExtract: "",
    });
    stored.push(file.name);
  }
  if (stored.length) await audit(db, { tenderId, actor, action: "Uploaded EMD documents", entity: "TenderDocument", detail: stored.join(", ") });
  return stored.length;
}

/**
 * Stores documents fetched from the tender's source (e.g. the files a GeM bid links to) as-is. No role check: the
 * caller is the import that created the tender. PDF text is kept for search; no OCR, so they do not overwrite fields.
 */
export async function attachSourceDocuments(actor: Actor, tenderId: string, files: { name: string; type: string; buffer: Buffer }[], docType = "SUPPORTING") {
  const stored: string[] = [];
  for (const file of files) {
    const hash = sha256(file.buffer);
    if (await db.tenderDocument.findFirst({ where: { tenderId, sha256: hash } })) continue;
    const storedPath = await storeFile(tenderId, file.name, file.buffer);
    const isPdf = file.type === "application/pdf";
    const extracted = isPdf ? await pagesFromBuffer(file.buffer, file.type, file.name).catch(() => ({ pages: [] as string[] })) : { pages: [] as string[] };
    const version = (await db.tenderDocument.count({ where: { tenderId, docType } })) + 1;
    await createDocument({
      tenderId,
      fileName: file.name,
      storedPath,
      mimeType: file.type || "application/octet-stream",
      sizeBytes: file.buffer.length,
      sha256: hash,
      docType,
      version,
      uploadedById: actor.id,
      textExtract: extracted.pages.join("\n\f").slice(0, 150000),
      pageCount: extracted.pages.length,
    });
    stored.push(file.name);
  }
  if (stored.length) await audit(db, { tenderId, actor, action: "Attached linked documents", entity: "TenderDocument", detail: stored.join(", ") });
  return stored.length;
}

/** Saves the BG request details. Open for whoever holds the EMD task, and for managers. */
export async function saveBgRequest(actor: Actor, tenderId: string, input: Record<string, string>) {
  const emd = await db.emdRecord.findUnique({ where: { tenderId } });
  if (!emd) throw new WorkflowError("EMD starts when relevance is approved.");
  await assertEmdWorker(actor, tenderId);
  // Fields the form did not carry (the requirement check has no bank section) keep what was saved before.
  let previous: Record<string, string> = {};
  try {
    previous = emd.bgRequest ? (JSON.parse(emd.bgRequest) as Record<string, string>) : {};
  } catch {
    previous = {};
  }
  const data = Object.fromEntries(BG_REQUEST_KEYS.map((key) => [key, (key in input ? input[key] : previous[key] ?? "").trim().slice(0, key === "beneficiaryAddress" || key === "contractSummary" ? 1000 : 200)]));
  if (!data.beneficiaryName) throw new WorkflowError("Enter the beneficiary name.");
  const amount = parseInr(data.amount);
  if (data.amount && amount == null) throw new WorkflowError("Enter the BG amount as digits only, e.g. 10000000.");
  if (data.ifsc && !/^[A-Za-z]{4}0[A-Za-z0-9]{6}$/.test(data.ifsc)) throw new WorkflowError("The IFSC code should look like UTIB0000128.");
  if (data.accountNumber && !/^\d{6,20}$/.test(data.accountNumber.replace(/\s/g, ""))) throw new WorkflowError("The account number should be 6 to 20 digits.");
  const margin = data.marginPercent ? Number(data.marginPercent.replace(/%/g, "")) : null;
  if (margin != null && !(Number.isFinite(margin) && margin >= 0 && margin <= 100)) throw new WorkflowError("Margin % should be a number from 0 to 100.");
  if (margin != null) data.marginPercent = String(margin);
  data.ifsc = data.ifsc.toUpperCase();
  data.accountNumber = data.accountNumber.replace(/\s/g, "");
  if (amount != null) data.amount = String(amount);
  await db.emdRecord.update({
    where: { tenderId },
    data: {
      bgRequest: JSON.stringify(data),
      ...(emd.beneficiary ? {} : { beneficiary: data.beneficiaryName }),
      ...(emd.amount || amount == null ? {} : { amount: String(amount) }),
    },
  });
  await audit(db, { tenderId, actor, action: "Saved BG request details", entity: "EmdRecord", detail: `${data.beneficiaryName}${amount != null ? ` · ₹${amount.toLocaleString("en-IN")}` : ""}` });
}

export async function resolveEmdClarification(actor: Actor, taskId: string, choice: string, comments: string) {
  const task = await db.workflowTask.findUnique({ where: { id: taskId } });
  if (!task || task.stage !== "EMD_CLARIFICATION") throw new WorkflowError("Clarification task not found.");
  await assertOpen(actor, task);
  if (comments.trim().length < 3) throw new WorkflowError("Record why this EMD type was selected.");
  const kind = (["BG", "ISB", "EXEMPTION", "DD", "ONLINE", "OTHER"] as const).find((item) => item === choice);
  if (!kind) throw new WorkflowError("Choose an EMD type. The system will not assume one.");
  const plan = EMD_PLAN[kind];
  const owners = await ownersFor(plan.stage, await db.tender.findUnique({ where: { id: task.tenderId } }), "ACCOUNTS");
  if (!owners.length) throw new WorkflowError("Nobody who prepares this EMD type can sign in. Add them in Administration.");
  const calendar = await getCalendar();
  const due = await plannedDue(plan.stage, calendar);
  const formValue =
    kind === "BG" ? "Bank Guarantee" :
    kind === "ISB" ? "ISB / Surety Bond" :
    kind === "EXEMPTION" ? "Exemption" :
    kind === "DD" ? "Demand Draft" :
    kind === "ONLINE" ? "NEFT/RTGS" : "Other";
  const follow = await db.$transaction(async (tx) => {
    const closed = await tx.workflowTask.updateMany({
      where: { id: task.id, status: { in: OPEN_TASK } },
      data: { status: "COMPLETED", decision: kind, comments: comments.trim(), completedById: actor.id, completedAt: new Date() },
    });
    if (closed.count !== 1) throw new WorkflowError("This clarification was already resolved.");
    await tx.tenderField.update({
      where: { tenderId_fieldKey: { tenderId: task.tenderId, fieldKey: "emd_form" } },
      data: { correctedValue: formValue, correctedAt: new Date(), correctedById: actor.id, validationStatus: "VALIDATED", conflictNote: "" },
    });
    await tx.tenderField.update({
      where: { tenderId_fieldKey: { tenderId: task.tenderId, fieldKey: "emd_exemption" } },
      data: {
        correctedValue: kind === "EXEMPTION" ? "Yes" : "No",
        correctedAt: new Date(),
        correctedById: actor.id,
        validationStatus: "VALIDATED",
        conflictNote: "",
      },
    });
    await tx.tender.update({ where: { id: task.tenderId }, data: { emdType: kind, emdStatus: plan.emdStatus } });
    await tx.emdRecord.update({ where: { tenderId: task.tenderId }, data: { instrumentType: kind, notes: comments.trim() } });
    const next = await createTask(tx, {
      tenderId: task.tenderId,
      branch: "EMD",
      stage: plan.stage,
      title: plan.title,
      assigneeIds: owners,
      ...due,
    });
    await audit(tx, { tenderId: task.tenderId, actor, action: "Clarified EMD requirement", entity: "EmdRecord", detail: `${formValue}. ${comments.trim()}` });
    return next.created ? next.task : null;
  });
  if (follow) await notifyTasks(task.tenderId, [follow], calendar);
}

type ReadinessInput = {
  relevanceStatus: string;
  costingStatus: string;
  emdStatus: string;
  bidSubmissionEnd: Date | null;
  submitterId: string | null;
  documents: { id: string }[];
  fields: FieldRow[];
};

/** Stage 10 checks, each with the role that clears it, so the page can show who is holding the tender up. */
export function readinessChecklist(tender: ReadinessInput) {
  const has = (key: string) => Boolean(valueOf(tender.fields.find((field) => field.fieldKey === key)));
  const conflicts = tender.fields.filter((field) => field.validationStatus === "CONFLICT");
  const deadlineOpen = Boolean(tender.bidSubmissionEnd && tender.bidSubmissionEnd.getTime() > Date.now());
  return [
    {
      label: "Relevance approved",
      gap: "Relevance is not approved.",
      ok: tender.relevanceStatus === "APPROVED",
      owner:
        valueOf(tender.fields.find((field) => field.fieldKey === "tender_category")).toUpperCase() === "SALE"
          ? "Harshvardhan Dugar"
          : "Relevance reviewers (Ash: Ranjana or Vishesh · Coal: Aditya)",
    },
    { label: "Final costing approved by the Department Head", gap: "Final costing is not approved by the Department Head.", ok: tender.costingStatus === "APPROVED", owner: "Costing team, then Department Head" },
    { label: "EMD prepared and verified, or exemption documented", gap: "EMD is not prepared and verified, and no exemption is recorded.", ok: EMD_READY.includes(tender.emdStatus), owner: "Krishnananth S and Surya M (BG, NEFT/RTGS, demand draft), Ranjana (exemption), or Sanjeev (ISB)" },
    {
      label: "Mandatory tender information validated",
      gap: conflicts.length
        ? `Conflicting fields: ${conflicts.map((field) => field.label).join(", ")}.`
        : "Project name, client name, or a tender reference / ID is missing.",
      ok: has("project_name") && has("client_name") && (has("tender_ref") || has("tender_id")) && !conflicts.length,
      owner: "Tender Coordinator",
    },
    {
      label: "Bid submission deadline still open",
      gap: tender.bidSubmissionEnd ? "The bid submission deadline has passed." : "Bid submission deadline does not have a confirmed date and time.",
      ok: deadlineOpen,
      owner: "Tender Coordinator",
    },
    { label: "Tender documents stored", gap: "No tender document is stored.", ok: tender.documents.length > 0, owner: "Tender Coordinator" },
    { label: "Bid submitter assigned", gap: "A bid submitter is not assigned.", ok: Boolean(tender.submitterId), owner: "Coordinator or Department Head" },
  ];
}

export function readinessGaps(tender: ReadinessInput) {
  return readinessChecklist(tender)
    .filter((item) => !item.ok)
    .map((item) => item.gap);
}

export async function evaluateReadiness(tenderId: string) {
  const tender = await db.tender.findUnique({ where: { id: tenderId }, include: { fields: true, documents: true } });
  if (!tender) return;
  if (["BID_EVIDENCE_RECORDED", "BID_EVIDENCE_PENDING", "WON", "LOST", "CANCELLED"].includes(tender.overallStatus)) return;
  if (CLOSED_OVERALL.includes(tender.overallStatus)) return;
  if (tender.bidSubmissionEnd && tender.bidSubmissionEnd.getTime() <= Date.now() && !["BID_SUBMITTED_EVIDENCE_PENDING", "BID_SUBMITTED_EVIDENCE_RECORDED"].includes(tender.bidStatus)) {
    await markMissed(tender.id, "system");
    return;
  }
  const gaps = readinessGaps(tender);
  if (gaps.length) {
    if (tender.overallStatus === "READY_TO_BID") {
      await db.tender.update({ where: { id: tender.id }, data: { overallStatus: "APPROVED_IN_PROGRESS" } });
    }
    return;
  }
  const calendar = await getCalendar();
  const task = await db.$transaction(async (tx) => {
    await tx.tender.update({ where: { id: tender.id }, data: { overallStatus: "READY_TO_BID" } });
    return createTask(tx, {
      tenderId: tender.id,
      branch: "BID",
      stage: "BID_SUBMISSION",
      title: "Submit bid and record evidence",
      assigneeIds: [tender.submitterId!],
      dueAt: tender.bidSubmissionEnd,
      slaMinutes: 0,
    });
  });
  if (task.created) {
    await notifyAddresses({
      tenderId: tender.id,
      taskId: task.task.id,
      event: "BID_READY",
      addresses: await emailsFor([tender.submitterId!]),
      extra: { dueAt: formatWhen(tender.bidSubmissionEnd, calendar.timeZone), taskTitle: task.task.title },
    });
  }
}

const COAL_TYPES = new Set(["coal transportation", "coal supply", "ob removal", "crushing", "loading", "rail", "rcr", "rcr coal", "rsr", "coal"]);
const ASH_TYPES = new Set(["dstn", "lla", "rc", "sale", "o&m", "rcr ash", "sale of ash"]);

/** Ash or Coal from the saved tender type, otherwise from the project name, work description and scope. */
async function detectTenderLine(tenderId: string): Promise<BusinessLine> {
  const tender = await db.tender.findUnique({ where: { id: tenderId }, include: { fields: true } });
  if (!tender) return "ASH";
  const category = valueOf(tender.fields.find((field: FieldRow) => field.fieldKey === "tender_category")).toLowerCase();
  if (COAL_TYPES.has(category)) return "COAL";
  if (ASH_TYPES.has(category)) return "ASH";
  const read = ["project_name", "work_description", "scope"];
  const text = [tender.projectName, ...tender.fields.filter((field: FieldRow) => read.includes(field.fieldKey)).map((field: FieldRow) => effectiveValue(field))].join(" ");
  return detectLine(text);
}

/** Keeps the Ash/Coal chip in step with the notice, unless someone has chosen the line by hand. */
export async function syncBusinessLineFromNotice(tenderId: string) {
  const tender = await db.tender.findUnique({ where: { id: tenderId } });
  if (!tender) return;
  const chosen = await db.auditLog.findFirst({ where: { tenderId, action: "Changed business line" } });
  if (chosen) return;
  const line = await detectTenderLine(tenderId);
  if (!line || line === tender.businessLine) return;
  await db.tender.update({ where: { id: tenderId }, data: { businessLine: line } });
}

/** Moves a tender between the Ash and Coal teams. Later stages are routed to the new team. */
export async function setBusinessLine(actor: Actor, tenderId: string, value: string) {
  if (!MANAGER_ROLES.includes(actor.role)) throw new WorkflowError("You cannot change the business line.");
  const line = BUSINESS_LINES.find((item) => item === value);
  if (!line) throw new WorkflowError("Choose Ash or Coal.");
  const tender = await db.tender.findUnique({ where: { id: tenderId } });
  if (!tender) throw new WorkflowError("Tender not found.");
  if (tender.businessLine === line) return;
  // A submitter picked for the old line follows the line; one chosen by hand stays.
  const before = (await ownersFor("BID_SUBMISSION", tender))[0];
  const after = (await ownersFor("BID_SUBMISSION", { ...tender, businessLine: line }))[0];
  const submitterId = tender.submitterId && tender.submitterId === before && after && tender.bidStatus === "NOT_YET_SUBMITTED" ? after : tender.submitterId;
  await db.tender.update({ where: { id: tenderId }, data: { businessLine: line, submitterId } });
  if (submitterId && submitterId !== tender.submitterId) await db.bidSubmission.updateMany({ where: { tenderId }, data: { submitterId } });
  await audit(db, { tenderId, actor, action: "Changed business line", entity: "Tender", detail: `${tender.businessLine === "COAL" ? "Coal" : "Ash"} → ${line === "COAL" ? "Coal" : "Ash"}` });
}

const ASSIGN_ROLES = ["ADMIN", "COORDINATOR", "REVIEWER", "DEPT_HEAD", "GROUP_CEO"];

/** Hands an open step to one person, with the remark in the email. */
export async function assignTask(actor: Actor, taskId: string, userId: string, remark: string) {
  const note = remark.trim();
  if (note.length < 3) throw new WorkflowError("Enter a remark before assigning this step.");
  const task = await db.workflowTask.findUnique({ where: { id: taskId }, include: { tender: true } });
  if (!task || !WORKABLE.includes(task.status)) throw new WorkflowError("This step is already closed.");
  await reopenTask(task);
  const holder = parseIds(task.assigneeIds).includes(actor.id);
  if (!holder && !ASSIGN_ROLES.includes(actor.role)) throw new WorkflowError("You cannot assign this step.");
  const person = await db.user.findFirst({ where: { id: userId, active: true } });
  if (!person) throw new WorkflowError("Choose a person.");
  // Sales is chosen on Relevance approve for the Sales input step — never put them on Relevance itself.
  // An administrator can still hand any open step, including Relevance, to any person.
  if (actor.role !== "ADMIN" && task.stage === "RELEVANCE" && person.role === "SALES") {
    throw new WorkflowError("Sales people are not assigned to Relevance review. Approve the tender and choose them as the Sales person — they get the Sales input step only.");
  }
  if (task.stage === "SALES_INPUT") {
    await db.tender.update({ where: { id: task.tenderId }, data: { salesOwnerId: person.id } });
  }
  const assigneeIds = JSON.stringify([person.id]);
  const baseAt = new Date();
  await db.workflowTask.update({ where: { id: task.id }, data: { assigneeIds, comments: note, baseAt } });
  if (task.stage === "BID_SUBMISSION") {
    await db.tender.update({ where: { id: task.tenderId }, data: { submitterId: person.id } });
    await db.bidSubmission.updateMany({ where: { tenderId: task.tenderId }, data: { submitterId: person.id } });
  }
  await audit(db, { tenderId: task.tenderId, actor, action: "Assigned task", entity: "WorkflowTask", detail: `${task.title} → ${person.name}. ${note}` });
  const calendar = await getCalendar();
  await notifyTasks(task.tenderId, [{ ...task, assigneeIds, comments: note, baseAt }], calendar);
}

/** After relevance is approved, an administrator can change who provides sales input. */
export async function setSalesOwner(actor: Actor, tenderId: string, userId: string) {
  if (actor.role !== "ADMIN") throw new WorkflowError("Only an administrator can change the sales person.");
  const person = await db.user.findFirst({ where: { id: userId, active: true } });
  if (!person) throw new WorkflowError("Choose a person.");
  const tender = await db.tender.findUnique({ where: { id: tenderId } });
  if (!tender) throw new WorkflowError("Tender not found.");
  if (tender.relevanceStatus !== "APPROVED") throw new WorkflowError("Sales input is chosen once relevance is approved.");
  await db.tender.update({ where: { id: tenderId }, data: { salesOwnerId: person.id } });
  const open = await db.workflowTask.findMany({ where: { tenderId, stage: "SALES_INPUT", status: { in: OPEN_TASK } } });
  for (const task of open) {
    await db.workflowTask.update({ where: { id: task.id }, data: { assigneeIds: JSON.stringify([person.id]) } });
  }
  await audit(db, { tenderId, actor, action: "Assigned task", entity: "WorkflowTask", detail: `Sales costing input → ${person.name}.` });
}

/** An administrator can correct a finished step's saved values without moving the workflow. */
export async function adminCorrectStep(
  actor: Actor,
  tenderId: string,
  input: {
    kind: string;
    recordId: string;
    amount: string;
    stampAmount: string;
    beneficiary: string;
    referenceNumber: string;
    exemptionBasis: string;
    notes: string;
    authorityNote: string;
    preparationStatus: string;
    instrumentType: string;
    status: string;
    comments: string;
    submitted: boolean;
    decision: string;
    salesOwnerId: string;
    bgRequest: Record<string, string>;
  },
) {
  if (actor.role !== "ADMIN") throw new WorkflowError("Only an administrator can change a finished step.");
  const tender = await db.tender.findUnique({ where: { id: tenderId }, include: { emd: true, bid: true } });
  if (!tender) throw new WorkflowError("Tender not found.");
  if (input.kind === "task") {
    const task = await db.workflowTask.findUnique({ where: { id: input.recordId } });
    if (!task || task.tenderId !== tenderId) throw new WorkflowError("Step not found.");
    const comments = input.comments.trim();
    const decision = input.decision.trim();
    if (task.stage === "RELEVANCE" && decision && decision !== "APPROVED" && decision !== "REJECTED") {
      throw new WorkflowError("Choose Yes, approve or No, reject.");
    }
    if (task.stage === "RELEVANCE" && decision === "REJECTED" && comments.length < 3) {
      throw new WorkflowError("Rejection comments are required.");
    }
    if (task.stage === "RELEVANCE" && decision === "APPROVED" && !input.salesOwnerId.trim()) {
      throw new WorkflowError("Choose the Sales person for this tender before approving.");
    }
    await db.workflowTask.update({
      where: { id: task.id },
      data: { comments, ...(task.stage === "RELEVANCE" && decision ? { decision } : {}) },
    });
    if (task.stage === "RELEVANCE" && decision) {
      await db.tender.update({ where: { id: tenderId }, data: { relevanceStatus: decision } });
      const approval = await db.approvalRecord.findFirst({ where: { tenderId, stage: "RELEVANCE" }, orderBy: { createdAt: "desc" } });
      if (approval) await db.approvalRecord.update({ where: { id: approval.id }, data: { decision, comments } });
    }
    if (task.stage === "RELEVANCE" && input.salesOwnerId.trim()) {
      const person = await db.user.findFirst({ where: { id: input.salesOwnerId.trim(), active: true } });
      if (!person) throw new WorkflowError("Choose a person.");
      await db.tender.update({ where: { id: tenderId }, data: { salesOwnerId: person.id } });
      const open = await db.workflowTask.findMany({ where: { tenderId, stage: "SALES_INPUT", status: { in: OPEN_TASK } } });
      for (const salesTask of open) {
        await db.workflowTask.update({ where: { id: salesTask.id }, data: { assigneeIds: JSON.stringify([person.id]) } });
      }
    }
    await audit(db, { tenderId, actor, action: "Corrected step", entity: "WorkflowTask", detail: task.title });
    return;
  }
  if (input.kind === "approval") {
    const row = await db.approvalRecord.findUnique({ where: { id: input.recordId } });
    if (!row || row.tenderId !== tenderId) throw new WorkflowError("Decision not found.");
    await db.approvalRecord.update({ where: { id: row.id }, data: { comments: input.comments.trim() } });
    await audit(db, { tenderId, actor, action: "Corrected step", entity: "Approval", detail: row.stage });
    return;
  }
  if (input.kind === "requirement") {
    const instrument = input.instrumentType.trim() || tender.emd?.instrumentType || tender.emdType || "UNCLEAR";
    const notes = input.notes.trim();
    let previous: Record<string, string> = {};
    try {
      previous = tender.emd?.bgRequest ? (JSON.parse(tender.emd.bgRequest) as Record<string, string>) : {};
    } catch {
      previous = {};
    }
    const bg = Object.fromEntries(BG_REQUEST_KEYS.map((key) => [key, (key in input.bgRequest ? input.bgRequest[key] : previous[key] ?? "").trim()]));
    await db.emdRecord.upsert({
      where: { tenderId },
      create: { tenderId, instrumentType: instrument, notes, bgRequest: JSON.stringify(bg), preparationStatus: tender.emd?.preparationStatus || "NOT_STARTED" },
      update: { instrumentType: instrument, notes, bgRequest: JSON.stringify(bg) },
    });
    await db.tender.update({ where: { id: tenderId }, data: { emdType: instrument } });
    const task = await db.workflowTask.findFirst({ where: { tenderId, stage: "EMD_CLARIFICATION" }, orderBy: { createdAt: "desc" } });
    if (task) await db.workflowTask.update({ where: { id: task.id }, data: { comments: notes, ...(instrument !== "UNCLEAR" ? { decision: instrument } : {}) } });
    await audit(db, { tenderId, actor, action: "Corrected step", entity: "EmdRecord", detail: "Requirement check" });
    return;
  }
  if (input.kind === "emd") {
    const data = {
      instrumentType: input.instrumentType.trim() || tender.emd?.instrumentType || tender.emdType || "UNCLEAR",
      amount: input.amount.trim(),
      stampAmount: input.stampAmount.trim(),
      beneficiary: input.beneficiary.trim(),
      referenceNumber: input.referenceNumber.trim(),
      exemptionBasis: input.exemptionBasis.trim(),
      notes: input.notes.trim(),
      authorityNote: input.authorityNote.trim(),
      preparationStatus: input.preparationStatus.trim() || tender.emd?.preparationStatus || "NOT_STARTED",
      submittedToAuthority: input.submitted,
    };
    await db.emdRecord.upsert({
      where: { tenderId },
      create: { tenderId, ...data },
      update: data,
    });
    await db.tender.update({ where: { id: tenderId }, data: { emdType: data.instrumentType } });
    await audit(db, { tenderId, actor, action: "Corrected step", entity: "EmdRecord", detail: "EMD" });
    return;
  }
  if (input.kind === "bid") {
    const status = input.status.trim() || tender.bid?.status || "NOT_YET_SUBMITTED";
    const data = { status, referenceNumber: input.referenceNumber.trim(), notes: input.notes.trim() };
    await db.bidSubmission.upsert({
      where: { tenderId },
      create: { tenderId, submitterId: tender.submitterId || "", ...data },
      update: data,
    });
    await db.tender.update({ where: { id: tenderId }, data: { bidStatus: status } });
    await audit(db, { tenderId, actor, action: "Corrected step", entity: "BidSubmission", detail: "Bid" });
    return;
  }
  throw new WorkflowError("Choose which step to correct.");
}

/** An administrator can correct a costing or sales-input amount after it was saved. */
export async function updateCostingRecord(actor: Actor, tenderId: string, recordId: string, amountRaw: string, assumptions: string) {
  if (actor.role !== "ADMIN") throw new WorkflowError("Only an administrator can change a saved costing.");
  const row = await db.costingRecord.findUnique({ where: { id: recordId } });
  if (!row || row.tenderId !== tenderId) throw new WorkflowError("Costing record not found.");
  const amount = parseInr(amountRaw);
  const note = assumptions.trim();
  await db.costingRecord.update({ where: { id: row.id }, data: { amount, assumptions: note || row.assumptions } });
  if (row.stage === "FINAL_COSTING") {
    const latest = await db.costingRecord.findFirst({ where: { tenderId, stage: "FINAL_COSTING" }, orderBy: { version: "desc" } });
    if (latest?.id === row.id) await db.tender.update({ where: { id: tenderId }, data: { finalCostingValue: amount } });
  }
  await audit(db, { tenderId, actor, action: "Corrected costing", entity: "CostingRecord", detail: `${row.stage} v${row.version}${amount != null ? ` · ${amount}` : ""}` });
}

export async function assignSubmitter(actor: Actor, tenderId: string, submitterId: string) {
  if (!MANAGER_ROLES.includes(actor.role)) {
    throw new WorkflowError("You cannot assign the bid submitter.");
  }
  const submitter = await db.user.findFirst({ where: { id: submitterId, active: true } });
  if (!submitter) throw new WorkflowError("Choose an active user as the bid submitter.");
  const tender = await db.tender.findUnique({ where: { id: tenderId } });
  if (!tender) throw new WorkflowError("Tender not found.");
  await db.tender.update({ where: { id: tenderId }, data: { submitterId } });
  await db.bidSubmission.upsert({
    where: { tenderId },
    create: { tenderId, submitterId, status: tender.bidStatus },
    update: { submitterId },
  });
  await audit(db, { tenderId, actor, action: "Assigned bid submitter", entity: "Tender", detail: submitter.name });
  await evaluateReadiness(tenderId);
}

export async function recordBid(
  actor: Actor,
  tenderId: string,
  input: {
    status: string;
    submittedAt: string;
    referenceNumber: string;
    notes: string;
    exceptionReason: string;
    file?: { name: string; type: string; buffer: Buffer };
  },
) {
  const tender = await db.tender.findUnique({ where: { id: tenderId }, include: { bid: true } });
  if (!tender) throw new WorkflowError("Tender not found.");
  const task = await db.workflowTask.findFirst({
    where: { tenderId, stage: "BID_SUBMISSION", status: { in: WORKABLE } },
  });
  if (task) await reopenTask(task);
  const assignee = task ? parseIds(task.assigneeIds).includes(actor.id) : tender.submitterId === actor.id;
  const authorizer = actor.role === "ADMIN" || actor.role === "DEPT_HEAD";
  const usingException = input.exceptionReason.trim().length > 0;
  if (!assignee && !(authorizer && usingException)) throw new WorkflowError("Only the assigned bid submitter can record the submission.");
  const allowed = ["SUBMISSION_IN_PROGRESS", "BID_SUBMITTED_EVIDENCE_PENDING", "BID_SUBMITTED_EVIDENCE_RECORDED", "SUBMISSION_FAILED"];
  if (!allowed.includes(input.status)) throw new WorkflowError("Choose a submission status.");
  const calendar = await getCalendar();
  const submittedAt = input.submittedAt ? parseDateTime(input.submittedAt.replace("T", " "), calendar.timeZone) : null;
  if (["BID_SUBMITTED_EVIDENCE_PENDING", "BID_SUBMITTED_EVIDENCE_RECORDED"].includes(input.status)) {
    if (!submittedAt) throw new WorkflowError("Enter the portal submission date and time.");
    // After "Participated" on a missed deadline the tender is open again so evidence can be uploaded even if the clock has passed.
    const reopenedAfterMiss = !CLOSED_OVERALL.includes(tender.overallStatus) && Boolean(tender.bidSubmissionEnd && tender.bidSubmissionEnd.getTime() < Date.now());
    if (tender.bidSubmissionEnd && submittedAt.getTime() > tender.bidSubmissionEnd.getTime() && !reopenedAfterMiss) {
      throw new WorkflowError("That submission time is after the bid deadline. A late click cannot be stored as a successful bid.");
    }
  }
  let evidenceId = tender.bid?.evidenceDocumentId || "";
  if (input.file) {
    if (input.file.buffer.length > 20 * 1024 * 1024) throw new WorkflowError("Evidence is larger than 20 MB.");
    const storedPath = await storeFile(tenderId, input.file.name, input.file.buffer);
    const document = await db.tenderDocument.create({
      data: {
        tenderId,
        fileName: input.file.name,
        storedPath,
        mimeType: input.file.type || "application/octet-stream",
        sizeBytes: input.file.buffer.length,
        sha256: sha256(input.file.buffer),
        docType: "SUBMISSION_EVIDENCE",
        uploadedById: actor.id,
      },
    });
    evidenceId = document.id;
  }
  if (input.status === "BID_SUBMITTED_EVIDENCE_RECORDED" && !evidenceId && !usingException) {
    throw new WorkflowError("Upload the portal acknowledgement, or record an authorized exception. A completion click is not evidence.");
  }
  if (usingException && !authorizer) throw new WorkflowError("Only a Department Head or administrator can authorize a submission without the portal file.");
  if (usingException && input.exceptionReason.trim().length < 8) throw new WorkflowError("Describe the authorized exception.");

  const overall =
    input.status === "BID_SUBMITTED_EVIDENCE_RECORDED"
      ? "BID_EVIDENCE_RECORDED"
      : input.status === "BID_SUBMITTED_EVIDENCE_PENDING"
        ? "BID_EVIDENCE_PENDING"
        : tender.overallStatus === "READY_TO_BID"
          ? "READY_TO_BID"
          : tender.overallStatus;
  await db.bidSubmission.upsert({
    where: { tenderId },
    create: {
      tenderId,
      submitterId: actor.id,
      status: input.status,
      submittedAt,
      referenceNumber: input.referenceNumber.trim(),
      evidenceDocumentId: evidenceId,
      exceptionReason: usingException ? input.exceptionReason.trim() : "",
      exceptionAuthorizedById: usingException ? actor.id : "",
      notes: input.notes.trim(),
    },
    update: {
      status: input.status,
      submittedAt,
      referenceNumber: input.referenceNumber.trim(),
      evidenceDocumentId: evidenceId,
      exceptionReason: usingException ? input.exceptionReason.trim() : "",
      exceptionAuthorizedById: usingException ? actor.id : "",
      notes: input.notes.trim(),
    },
  });
  await db.tender.update({ where: { id: tenderId }, data: { bidStatus: input.status, overallStatus: overall } });
  if (input.status === "BID_SUBMITTED_EVIDENCE_RECORDED" && task) {
    await db.workflowTask.updateMany({
      where: { id: task.id, status: { in: OPEN_TASK } },
      data: { status: "COMPLETED", decision: usingException ? "EXCEPTION" : "EVIDENCE", completedById: actor.id, completedAt: new Date(), comments: input.notes.trim() },
    });
  }
  await audit(db, {
    tenderId,
    actor,
    action: "Recorded bid submission",
    entity: "BidSubmission",
    detail: `${input.status}${usingException ? ` exception: ${input.exceptionReason.trim()}` : ""}`,
  });
  if (input.status === "BID_SUBMITTED_EVIDENCE_PENDING") {
    const coordinator = await db.user.findFirst({ where: { personKey: "coordinator", active: true } });
    await notifyAddresses({
      tenderId,
      event: "SUBMISSION_EVIDENCE_MISSING",
      addresses: await emailsFor([actor.id, coordinator?.id || ""]),
    });
  }
}

export async function closeBusiness(actor: Actor, tenderId: string, reason: string) {
  if (!MANAGER_ROLES.includes(actor.role)) {
    throw new WorkflowError("You cannot close this tender.");
  }
  if (reason.trim().length < 3) throw new WorkflowError("Record the business reason for not bidding.");
  const tender = await db.tender.findUnique({ where: { id: tenderId } });
  if (!tender || CLOSED_OVERALL.includes(tender.overallStatus)) throw new WorkflowError("This tender is already closed.");
  await db.$transaction(async (tx) => {
    await tx.tender.update({
      where: { id: tenderId },
      data: { overallStatus: "CLOSED_BUSINESS", closureReason: reason.trim(), closedAt: new Date() },
    });
    await audit(tx, { tenderId, actor, action: "Closed without bidding", entity: "Tender", detail: reason.trim() });
  });
}

export async function recordOutcome(actor: Actor, tenderId: string, outcome: "WON" | "LOST" | "CANCELLED", notes: string) {
  if (!MANAGER_ROLES.includes(actor.role)) {
    throw new WorkflowError("You cannot record the tender outcome.");
  }
  const tender = await db.tender.findUnique({ where: { id: tenderId } });
  if (!tender) throw new WorkflowError("Tender not found.");
  await db.$transaction(async (tx) => {
    await tx.tender.update({
      where: { id: tenderId },
      data: {
        outcome,
        outcomeNotes: notes.trim(),
        overallStatus: outcome,
        closedAt: tender.closedAt ?? new Date(),
        closureReason: tender.closureReason || notes.trim(),
      },
    });
    await audit(tx, { tenderId, actor, action: "Recorded outcome", entity: "Tender", detail: `${outcome}. ${notes.trim()}` });
  });
}

export async function completeException(actor: Actor, taskId: string, comments: string) {
  const task = await db.workflowTask.findUnique({ where: { id: taskId } });
  if (!task || task.stage !== "OCR_EXCEPTION") throw new WorkflowError("Exception task not found.");
  await assertOpen(actor, task);
  if (comments.trim().length < 3) throw new WorkflowError("Record how the extraction failure was handled.");
  await db.workflowTask.updateMany({
    where: { id: task.id, status: { in: OPEN_TASK } },
    data: { status: "COMPLETED", comments: comments.trim(), completedById: actor.id, completedAt: new Date(), decision: "HANDLED" },
  });
  await audit(db, { tenderId: task.tenderId, actor, action: "Closed extraction exception", entity: "WorkflowTask", detail: comments.trim() });
}

export async function addDocuments(
  actor: Actor,
  tenderId: string,
  files: { name: string; type: string; buffer: Buffer }[],
  docType = "SUPPORTING",
) {
  if (!files.length) throw new WorkflowError("Choose a file to upload.");
  const tender = await db.tender.findUnique({ where: { id: tenderId } });
  if (!tender) throw new WorkflowError("Tender not found.");
  const salesOwner = actor.role === "SALES" && tender.salesOwnerId === actor.id;
  const owned = await db.workflowTask.findMany({ where: { tenderId }, select: { assigneeIds: true, status: true, dueAt: true } });
  const stepOwner = owned.some((task) => {
    if (!parseIds(task.assigneeIds).includes(actor.id)) return false;
    if (tender.lateBidAllowed) return true;
    return task.status === "OVERDUE" || Boolean(task.dueAt && new Date(task.dueAt).getTime() < Date.now() && OPEN_TASK.includes(task.status));
  });
  if (!canEdit(actor) && actor.id !== tender.createdById && !salesOwner && !stepOwner) throw new WorkflowError("You cannot add documents to this tender.");
  if (salesOwner && docType !== "COSTING_SALES" && docType !== "SUPPORTING") {
    throw new WorkflowError("Sales Team can only upload a sales costing sheet or supporting file.");
  }
  for (const file of files) {
    if (file.buffer.length > 20 * 1024 * 1024) throw new WorkflowError(`${file.name} is larger than 20 MB.`);
    const hash = sha256(file.buffer);
    const same = await db.tenderDocument.findFirst({ where: { tenderId, sha256: hash } });
    if (same) throw new WorkflowError(`${file.name} is already stored on this tender.`);
    const storedPath = await storeFile(tenderId, file.name, file.buffer);
    const extracted = await pagesFromBuffer(file.buffer, file.type, file.name);
    const version = (await db.tenderDocument.count({ where: { tenderId, docType } })) + 1;
    const document = await createDocument({
      tenderId,
      fileName: file.name,
      storedPath,
      mimeType: file.type || "application/octet-stream",
      sizeBytes: file.buffer.length,
      sha256: hash,
      docType,
      version,
      uploadedById: actor.id,
      textExtract: extracted.pages.join("\n\f").slice(0, 150000),
      ocrJson: "PENDING",
      pageCount: extracted.pages.length,
    });
    const documentId = document.id;
    const fileName = file.name;
    const pageTexts = extracted.pages.map((text, index) => ({ documentId, page: index + 1, text }));
    void extractUploadedFile(storedPath, fileName, documentId)
      .then(async (remote) => {
        const ocrJson = remote.raw || remote.note || "OCR returned no response.";
        await db.tenderDocument.update({ where: { id: documentId }, data: { ocrJson } }).catch((error) => {
          if (!missingColumn(error, "ocrJson")) throw error;
        });
        if (remote.raw) await mailOcrResult(tenderId, fileName, remote.raw, remote.post);
        const hits = Object.fromEntries(Object.entries(remote.hits).filter(([, hit]) => hit.value));
        if (pageTexts.length || Object.keys(hits).length) await applyExtraction(tenderId, pageTexts, actor, hits);
        if (Object.keys(hits).length && tender.ocrStatus === "FAILED") {
          await db.tender.update({ where: { id: tenderId }, data: { ocrStatus: "COMPLETED" } });
        }
      })
      .catch(async (error) => {
        console.error(error);
        const raw = error instanceof Error ? error.message : "OCR request failed.";
        await db.tenderDocument.update({ where: { id: documentId }, data: { ocrJson: raw } }).catch(() => undefined);
        if (pageTexts.length) await applyExtraction(tenderId, pageTexts, actor).catch(() => undefined);
      });
  }
  await audit(db, { tenderId, actor, action: "Uploaded documents", entity: "TenderDocument", detail: files.map((file) => file.name).join(", ") });
}

/**
 * Sends a tender's documents to Unfyd again: every document whose last answer was not an extract (the file could
 * not be downloaded, the service failed, or no fields came back). Used after the cause is fixed, such as a stopped tunnel.
 */
export async function reextractDocuments(actor: Actor, tenderId: string) {
  const tender = await db.tender.findUnique({ where: { id: tenderId } });
  if (!tender) throw new WorkflowError("Tender not found.");
  if (!canEdit(actor) && actor.id !== tender.createdById) throw new WorkflowError("You cannot run the extraction on this tender.");
  const documents = (await db.tenderDocument.findMany({ where: { tenderId } })) as {
    id: string;
    fileName: string;
    storedPath: string;
    textExtract?: string | null;
    ocrJson?: string | null;
  }[];
  const failed = documents.filter((document) => {
    const raw = (document.ocrJson ?? "").trim();
    if (!document.storedPath || raw === "PENDING") return false;
    return !/"Extracted_Data"\s*:\s*\[\s*\{/.test(raw);
  });
  if (!failed.length) throw new WorkflowError("Every document already has an Unfyd extract.");
  await db.tenderDocument.updateMany({ where: { id: { in: failed.map((document) => document.id) } }, data: { ocrJson: "PENDING" } });
  for (const document of failed) {
    const pageTexts = String(document.textExtract ?? "")
      .split("\n\f")
      .filter((text) => text.trim())
      .map((text, index) => ({ documentId: document.id, page: index + 1, text }));
    void extractUploadedFile(document.storedPath, document.fileName, document.id)
      .then(async (remote) => {
        const ocrJson = remote.raw || remote.note || "OCR returned no response.";
        await db.tenderDocument.update({ where: { id: document.id }, data: { ocrJson } });
        if (remote.raw) await mailOcrResult(tenderId, document.fileName, remote.raw, remote.post);
        const hits = Object.fromEntries(Object.entries(remote.hits).filter(([, hit]) => hit.value));
        if (pageTexts.length || Object.keys(hits).length) await applyExtraction(tenderId, pageTexts, actor, hits);
        if (Object.keys(hits).length) await db.tender.update({ where: { id: tenderId }, data: { ocrStatus: "COMPLETED" } });
      })
      .catch(async (error) => {
        console.error(error);
        await db.tenderDocument.update({ where: { id: document.id }, data: { ocrJson: error instanceof Error ? error.message : "OCR request failed." } }).catch(() => undefined);
      });
  }
  await audit(db, { tenderId, actor, action: "Sent documents to Unfyd again", entity: "TenderDocument", detail: failed.map((document) => document.fileName).join(", ").slice(0, 900) });
  return failed.length;
}

/** Reopen a tender stuck on "Not Bid — Deadline Missed" once the bid end date is in the future again. */
async function reopenAfterDeadlineOpen(actor: Actor, tenderId: string) {
  const tender = await db.tender.findUnique({ where: { id: tenderId } });
  if (!tender || tender.overallStatus !== "NOT_BID_DEADLINE_MISSED") return false;
  if (!tender.bidSubmissionEnd || tender.bidSubmissionEnd.getTime() <= Date.now()) return false;
  const overallStatus =
    tender.relevanceStatus === "APPROVED"
      ? tender.costingStatus === "APPROVED" && ["COMPLETED", "SUBMITTED_EVIDENCE"].includes(tender.emdStatus) && tender.submitterId
        ? "READY_TO_BID"
        : "APPROVED_IN_PROGRESS"
      : tender.relevanceStatus === "PENDING"
        ? "PENDING_RELEVANCE"
        : "DATA_VALIDATION_REQUIRED";
  const closedAt = tender.closedAt;
  await db.tender.update({
    where: { id: tenderId },
    data: {
      overallStatus,
      bidStatus: "NOT_YET_SUBMITTED",
      deadlineMissed: false,
      lateBidAllowed: true,
      closedAt: null,
      closureReason: "",
    },
  });
  // Restore steps paused for the miss (comment match and/or closedAt window).
  const paused = await db.workflowTask.findMany({ where: { tenderId, status: "CANCELLED" } });
  const reopenIds = paused
    .filter((task: { id: string; stage: string; comments: string; updatedAt: Date }) => {
      if (/deadline missed/i.test(task.comments || "")) return true;
      if (!closedAt) return false;
      const at = new Date(task.updatedAt).getTime();
      return at >= closedAt.getTime() - 30 * 60 * 1000 && at <= closedAt.getTime() + 30 * 60 * 1000;
    })
    .map((task: { id: string }) => task.id);
  if (reopenIds.length) {
    await db.workflowTask.updateMany({
      where: { id: { in: reopenIds } },
      data: { status: "IN_PROGRESS", completedAt: null, completedById: "" },
    });
  }
  await db.workflowTask.updateMany({
    where: { tenderId, stage: "BID_SUBMISSION", status: { in: OPEN_TASK } },
    data: { dueAt: tender.bidSubmissionEnd },
  });
  await db.bidSubmission.updateMany({ where: { tenderId }, data: { status: "NOT_YET_SUBMITTED" } });
  if (actor.id) {
    await audit(db, {
      tenderId,
      actor,
      action: "Deadline extended",
      entity: "Tender",
      detail: `Bid end date extended to ${formatWhen(tender.bidSubmissionEnd, (await getCalendar()).timeZone)}. The tender is open again.`,
    });
  }
  await repairRelevanceAssignees(tenderId);
  if (tender.relevanceStatus === "APPROVED") await evaluateReadiness(tenderId);
  return true;
}

async function extendMissedDeadline(actor: Actor, tenderId: string) {
  return reopenAfterDeadlineOpen(actor, tenderId);
}

async function markMissed(tenderId: string, source: string) {
  const tender = await db.tender.findUnique({ where: { id: tenderId } });
  if (!tender || CLOSED_OVERALL.includes(tender.overallStatus)) return;
  // Team already said they participated — keep Relevance / costing open past the portal clock.
  if (tender.lateBidAllowed) return;
  if (["BID_SUBMITTED_EVIDENCE_PENDING", "BID_SUBMITTED_EVIDENCE_RECORDED"].includes(tender.bidStatus)) return;
  if (!tender.bidSubmissionEnd || tender.bidSubmissionEnd.getTime() > Date.now()) return;
  const calendar = await getCalendar();
  const closedAt = new Date();
  await db.$transaction(async (tx) => {
    await tx.tender.update({
      where: { id: tenderId },
      data: {
        overallStatus: "NOT_BID_DEADLINE_MISSED",
        bidStatus: "NOT_BID_DEADLINE_MISSED",
        deadlineMissed: true,
        closedAt,
        closureReason: "Bid submission deadline passed without a recorded submission.",
      },
    });
    await tx.bidSubmission.upsert({
      where: { tenderId },
      create: { tenderId, submitterId: tender.submitterId || "", status: "NOT_BID_DEADLINE_MISSED" },
      update: { status: "NOT_BID_DEADLINE_MISSED" },
    });
    // Open steps pause as cancelled so the worklist shows the miss; Participated can reopen them.
    await tx.workflowTask.updateMany({
      where: { tenderId, status: { in: OPEN_TASK } },
      data: { status: "CANCELLED", comments: "Paused — bid deadline missed without a recorded submission." },
    });
  });
  const coordinator = await db.user.findFirst({ where: { personKey: "coordinator", active: true } });
  await notifyAddresses({
    tenderId,
    event: "DEADLINE_MISSED",
    addresses: await emailsFor([tender.createdById, tender.submitterId || "", coordinator?.id || ""]),
    extra: { dueAt: formatWhen(tender.bidSubmissionEnd, calendar.timeZone), detail: source },
  });
}

/**
 * After "Not Bid — Deadline Missed": Participated reopens steps so bid evidence can be uploaded;
 * Not participated closes every open step for good.
 * Rejected tenders use the same reopen: first Participated, then Re-participated if it closes again.
 */
export async function resolveDeadlineMiss(
  actor: Actor,
  tenderId: string,
  choice: "participated" | "not-participated" | "re-participated",
  notes = "",
) {
  const tender = await db.tender.findUnique({ where: { id: tenderId } });
  const missed = tender?.overallStatus === "NOT_BID_DEADLINE_MISSED";
  const rejected = tender?.overallStatus === "REJECTED_CLOSED";
  if (!tender || (!missed && !rejected)) {
    throw new WorkflowError("This tender is not sitting on a missed bid deadline or a rejection.");
  }
  const canDecide =
    MANAGER_ROLES.includes(actor.role) ||
    actor.role === "GROUP_CEO" ||
    actor.role === "BID_SUBMITTER" ||
    actor.id === tender.submitterId ||
    actor.id === tender.createdById;
  if (!canDecide) throw new WorkflowError("You cannot decide participation on this tender.");

  if (choice === "not-participated") {
    if (!missed) throw new WorkflowError("Not participated is only for a missed bid deadline.");
    const reason = notes.trim() || "Not participated — bid deadline missed and the team confirmed no bid was made.";
    await db.$transaction(async (tx) => {
      await tx.tender.update({
        where: { id: tenderId },
        data: {
          overallStatus: "NOT_BID_DEADLINE_MISSED",
          bidStatus: "NOT_BID_DEADLINE_MISSED",
          deadlineMissed: true,
          lateBidAllowed: false,
          closedAt: tender.closedAt ?? new Date(),
          closureReason: reason,
        },
      });
      await tx.workflowTask.updateMany({
        where: { tenderId, status: { in: WORKABLE } },
        data: { status: "CANCELLED", comments: reason, completedAt: new Date(), completedById: actor.id },
      });
      await audit(tx, { tenderId, actor, action: "Not participated after deadline miss", entity: "Tender", detail: reason });
    });
    return { choice, reopened: false };
  }

  const again = choice === "re-participated" || /not participated/i.test(tender.closureReason || "");
  const reopenRelevance = rejected || tender.relevanceStatus === "REJECTED";
  // Participated / Re-participated: reopen the tender so costing/EMD/bid steps and uploads can continue.
  const overallStatus = reopenRelevance
    ? "PENDING_RELEVANCE"
    : tender.relevanceStatus === "APPROVED"
      ? tender.costingStatus === "APPROVED" && ["COMPLETED", "SUBMITTED_EVIDENCE"].includes(tender.emdStatus) && tender.submitterId
        ? "READY_TO_BID"
        : "APPROVED_IN_PROGRESS"
      : tender.relevanceStatus === "PENDING"
        ? "PENDING_RELEVANCE"
        : "DATA_VALIDATION_REQUIRED";
  const detail =
    notes.trim() ||
    (again
      ? "Re-participated — tender reopened so remaining steps and bid evidence upload can continue."
      : "Participated — tender reopened so remaining steps and bid evidence upload can continue.");
  let reopenedTasks: WorkflowTask[] = [];
  await db.$transaction(async (tx) => {
    await tx.tender.update({
      where: { id: tenderId },
      data: {
        overallStatus,
        bidStatus: "NOT_YET_SUBMITTED",
        deadlineMissed: false,
        lateBidAllowed: true,
        closedAt: null,
        closureReason: "",
        ...(reopenRelevance ? { relevanceStatus: "PENDING", relevanceOverdue: false } : {}),
      },
    });
    await tx.bidSubmission.upsert({
      where: { tenderId },
      create: { tenderId, submitterId: tender.submitterId || "", status: "NOT_YET_SUBMITTED" },
      update: { status: "NOT_YET_SUBMITTED" },
    });
    // Bring back every step that was closed when the deadline was marked missed, so each owner can continue and upload.
    const paused = await tx.workflowTask.findMany({ where: { tenderId, status: "CANCELLED" } });
    const reopenIds = paused.map((task: { id: string }) => task.id);
    if (reopenIds.length) {
      await tx.workflowTask.updateMany({
        where: { id: { in: reopenIds } },
        data: { status: "IN_PROGRESS", comments: detail, completedAt: null, completedById: "" },
      });
    }
    if (reopenRelevance) {
      const lastRelevance = await tx.workflowTask.findFirst({
        where: { tenderId, stage: "RELEVANCE" },
        orderBy: { createdAt: "desc" },
      });
      if (lastRelevance && !WORKABLE.includes(lastRelevance.status)) {
        await tx.workflowTask.update({
          where: { id: lastRelevance.id },
          data: { status: "IN_PROGRESS", decision: "", comments: detail, completedAt: null, completedById: "" },
        });
        if (!reopenIds.includes(lastRelevance.id)) reopenIds.push(lastRelevance.id);
      }
    }
    if (reopenIds.length) reopenedTasks = await tx.workflowTask.findMany({ where: { id: { in: reopenIds } } });
    await audit(tx, {
      tenderId,
      actor,
      action: again ? "Re-participated" : rejected ? "Participated after rejection" : "Participated after deadline miss",
      entity: "Tender",
      detail,
    });
  });
  // Put Ranjana / Vishesh / Sundaralingam (current Ash reviewers) back on open Relevance.
  await repairRelevanceAssignees(tenderId);
  const calendar = await getCalendar();
  if (reopenedTasks.length) await notifyTasks(tenderId, reopenedTasks, calendar);
  else {
    const openRelevance = await db.workflowTask.findMany({
      where: { tenderId, stage: "RELEVANCE", status: { in: [...OPEN_TASK] } },
    });
    if (openRelevance.length) await notifyTasks(tenderId, openRelevance, calendar);
  }
  if (!reopenRelevance && tender.relevanceStatus === "APPROVED") await evaluateReadiness(tenderId);
  await ensureStepAfterParticipation(tenderId);
  return { choice, reopened: true };
}

/** After Participated, keep one open step so its owner can upload even if the miss left no open task. */
async function ensureStepAfterParticipation(tenderId: string) {
  const open = await db.workflowTask.findFirst({ where: { tenderId, status: { in: [...WORKABLE] } } });
  if (open) return;
  const tender = await db.tender.findUnique({ where: { id: tenderId } });
  if (!tender) return;
  const stage =
    tender.relevanceStatus === "APPROVED"
      ? tender.costingStatus === "APPROVED"
        ? ["COMPLETED", "SUBMITTED_EVIDENCE"].includes(tender.emdStatus)
          ? "BID_SUBMISSION"
          : "EMD_CLARIFICATION"
        : tender.costingStatus === "SALES_PENDING" || tender.costingStatus === "SALES_COMPLETED"
          ? "SALES_INPUT"
          : tender.costingStatus === "FINAL_IN_PROGRESS" || tender.costingStatus === "RETURNED"
            ? "FINAL_COSTING"
            : tender.costingStatus === "PENDING_DEPT"
              ? "DEPT_APPROVAL"
              : "DRAFT_COSTING"
      : tender.relevanceStatus === "PENDING"
        ? "RELEVANCE"
        : "DATA_VALIDATION";
  const role =
    stage === "RELEVANCE" ? "REVIEWER" : stage === "DRAFT_COSTING" || stage === "FINAL_COSTING" ? "COSTING" : stage === "SALES_INPUT" ? "SALES" : stage === "DEPT_APPROVAL" ? "DEPT_HEAD" : stage === "BID_SUBMISSION" ? "BID_SUBMITTER" : stage.startsWith("EMD") ? "ACCOUNTS" : "COORDINATOR";
  const previous = await db.workflowTask.findFirst({ where: { tenderId, stage }, orderBy: { createdAt: "desc" } });
  const remembered = previous ? parseIds(previous.assigneeIds) : [];
  const owners = remembered.length ? remembered : await ownersFor(stage, tender, role);
  if (!owners.length) return;
  const calendar = await getCalendar();
  const plan = await plannedDue(stage, calendar);
  await createTask(db, {
    tenderId,
    branch: stage.startsWith("EMD") ? "EMD" : stage === "BID_SUBMISSION" ? "BID" : "MAIN",
    stage,
    title: STAGE_NAME[stage] ?? stage,
    assigneeIds: owners,
    ...plan,
  });
}

const STEP_DOC: Record<string, string> = {
  DRAFT_COSTING: "COSTING_DRAFT",
  SALES_INPUT: "COSTING_SALES",
  FINAL_COSTING: "COSTING_FINAL",
  BID_SUBMISSION: "SUBMISSION_EVIDENCE",
};

/** After Participated, the owner of a step can upload that step's file even if the step was already finished. */
export async function uploadStepDocument(actor: Actor, tenderId: string, taskId: string, files: { name: string; type: string; buffer: Buffer }[]) {
  if (!files.length) throw new WorkflowError("Choose a file to upload.");
  const tender = await db.tender.findUnique({ where: { id: tenderId } });
  if (!tender) throw new WorkflowError("Tender not found.");
  const task = await db.workflowTask.findUnique({ where: { id: taskId } });
  if (!task || task.tenderId !== tenderId) throw new WorkflowError("Step not found.");
  const overdue = task.status === "OVERDUE" || Boolean(task.dueAt && new Date(task.dueAt).getTime() < Date.now() && OPEN_TASK.includes(task.status));
  if (!tender.lateBidAllowed && !overdue) throw new WorkflowError("Upload on this step is open after Participated, or while the step is overdue.");
  if (actor.role !== "ADMIN" && !parseIds(task.assigneeIds).includes(actor.id)) {
    throw new WorkflowError("Only the owner of this step can upload here.");
  }
  const docType = STEP_DOC[task.stage] ?? (task.stage.startsWith("EMD") ? "EMD_DOCUMENT" : "SUPPORTING");
  let lastId = "";
  for (const file of files) {
    if (!file.buffer.length) continue;
    if (file.buffer.length > 20 * 1024 * 1024) throw new WorkflowError(`${file.name} is larger than 20 MB.`);
    const storedPath = await storeFile(tenderId, file.name, file.buffer);
    const document = await db.tenderDocument.create({
      data: {
        tenderId,
        fileName: file.name,
        storedPath,
        mimeType: file.type || "application/octet-stream",
        sizeBytes: file.buffer.length,
        sha256: sha256(file.buffer),
        docType,
        uploadedById: actor.id,
      },
    });
    lastId = document.id;
  }
  if (!lastId) throw new WorkflowError("Choose a file to upload.");
  if (task.stage === "DRAFT_COSTING" || task.stage === "SALES_INPUT" || task.stage === "FINAL_COSTING") {
    const record = await db.costingRecord.findFirst({ where: { tenderId, stage: task.stage }, orderBy: { version: "desc" } });
    if (record && !record.documentId) await db.costingRecord.update({ where: { id: record.id }, data: { documentId: lastId } });
  }
  if (task.stage.startsWith("EMD")) {
    const emd = await db.emdRecord.findUnique({ where: { tenderId } });
    if (emd && !emd.documentId) await db.emdRecord.update({ where: { tenderId }, data: { documentId: lastId } });
  }
  if (task.stage === "BID_SUBMISSION") {
    await db.bidSubmission.updateMany({ where: { tenderId }, data: { evidenceDocumentId: lastId } });
  }
  await audit(db, { tenderId, actor, action: "Uploaded step document", entity: "TenderDocument", detail: `${task.title}` });
}

let lastAutomation = 0;
let automation: Promise<void> | null = null;

export function kickAutomation() {
  // Pages must not wait for this. The first check walks every open task and can send mail, which held the first screen on "Loading…".
  void maybeScheduledSync();
  // The GeM bid watch runs on its own schedule; loaded lazily because it builds on this module.
  void import("./gem").then((gem) => gem.maybeScheduledGemScan()).catch((error) => console.error("GeM watch check failed", error));
  void import("./site-watch").then((sites) => sites.maybeScheduledSiteScan()).catch((error) => console.error("Tender sites watch check failed", error));
  // GeM tenders in the register: closing date extensions and new documents.
  void import("./gem-updates").then((updates) => updates.maybeCheckGemUpdates()).catch((error) => console.error("GeM updates check failed", error));
  if (automation || Date.now() - lastAutomation < 15000) return;
  lastAutomation = Date.now();
  void retryFailedMail().catch((error) => console.error("Failed email retry failed", error));
  void retryFailedWhatsApp().catch((error) => console.error("Failed WhatsApp retry failed", error));
  automation = processAutomation()
    .catch((error) => console.error("SLA automation failed", error))
    .finally(() => {
      automation = null;
    });
}

export async function processAutomation() {
  const calendar = await getCalendar();
  const settings = await db.appSettings.findUnique({ where: { id: "default" } });
  const now = new Date();
  const tasks = await db.workflowTask.findMany({ where: { status: { in: OPEN_TASK } }, include: { tender: true } });
  for (const task of tasks) {
    if (CLOSED_OVERALL.includes(task.tender.overallStatus) || task.slaMinutes <= 0 || !task.dueAt) continue;
    const elapsed = businessMinutesBetween(task.baseAt, now, calendar);
    const ratio = elapsed / task.slaMinutes;
    if (ratio >= 0.5 && !task.reminder50Sent) {
      const claimed = await db.workflowTask.updateMany({ where: { id: task.id, reminder50Sent: false }, data: { reminder50Sent: true } });
      if (claimed.count === 1) {
        await notifyAddresses({
          tenderId: task.tenderId,
          taskId: task.id,
          event: "SLA_REMINDER_50",
          addresses: await emailsFor(parseIds(task.assigneeIds)),
          extra: { taskTitle: task.title, dueAt: formatWhen(task.dueAt, calendar.timeZone) },
        });
      }
    }
    if (ratio >= 0.75 && !task.reminder75Sent) {
      const claimed = await db.workflowTask.updateMany({ where: { id: task.id, reminder75Sent: false }, data: { reminder75Sent: true } });
      if (claimed.count === 1) {
        await notifyAddresses({
          tenderId: task.tenderId,
          taskId: task.id,
          event: "SLA_REMINDER_75",
          addresses: await emailsFor(parseIds(task.assigneeIds)),
          extra: { taskTitle: task.title, dueAt: formatWhen(task.dueAt, calendar.timeZone) },
        });
      }
    }
    const untilDue = task.dueAt.getTime() - now.getTime();
    if (untilDue > 0 && untilDue <= 60 * 60 * 1000 && !task.reminder1hSent) {
      const claimed = await db.workflowTask.updateMany({ where: { id: task.id, reminder1hSent: false }, data: { reminder1hSent: true } });
      if (claimed.count === 1) {
        await notifyAddresses({
          tenderId: task.tenderId,
          taskId: task.id,
          event: "SLA_REMINDER_1H",
          addresses: await emailsFor(parseIds(task.assigneeIds)),
          extra: { taskTitle: task.title, dueAt: formatWhen(task.dueAt, calendar.timeZone) },
        });
      }
    }
    if (now.getTime() > task.dueAt.getTime() && !task.breachSent) {
      const claimed = await db.workflowTask.updateMany({
        where: { id: task.id, breachSent: false, status: { in: OPEN_TASK } },
        data: { breachSent: true, wasOverdue: true, status: "OVERDUE" },
      });
      if (claimed.count === 1) {
        if (task.stage === "RELEVANCE") await db.tender.update({ where: { id: task.tenderId }, data: { relevanceOverdue: true } });
        if (task.branch === "EMD") await db.tender.update({ where: { id: task.tenderId }, data: { emdStatus: "OVERDUE" } });
        const level1 = await db.escalationRecipient.findMany({ where: { level: 1 } });
        if (!level1.length) {
          await db.auditLog.create({
            data: { tenderId: task.tenderId, action: "Escalation recipient missing", entity: "Notification", detail: task.title, actorName: "System" },
          });
        }
        await notifyAddresses({
          tenderId: task.tenderId,
          taskId: task.id,
          event: "SLA_BREACH",
          addresses: [...(await emailsFor(parseIds(task.assigneeIds))), ...level1.map((item) => ({ email: item.email, name: item.label }))],
          extra: { taskTitle: task.title, dueAt: formatWhen(task.dueAt, calendar.timeZone) },
        });
      }
    }
    if (task.breachSent && !task.breachLevel2Sent && task.dueAt) {
      const overdueFor = businessMinutesBetween(task.dueAt, now, calendar);
      if (overdueFor >= (settings?.level2AfterMinutes ?? 240)) {
        const claimed = await db.workflowTask.updateMany({ where: { id: task.id, breachLevel2Sent: false }, data: { breachLevel2Sent: true } });
        if (claimed.count === 1) {
          const level2 = await db.escalationRecipient.findMany({ where: { level: 2 } });
          await notifyAddresses({
            tenderId: task.tenderId,
            taskId: task.id,
            event: "SLA_BREACH_LEVEL2",
            addresses: [...(await emailsFor(parseIds(task.assigneeIds))), ...level2.map((item) => ({ email: item.email, name: item.label }))],
            extra: { taskTitle: task.title, dueAt: formatWhen(task.dueAt, calendar.timeZone) },
          });
        }
      }
    }
  }

  const hours = (settings?.bidReminderHours ?? "72,24,4")
    .split(",")
    .map((item: string) => Number(item.trim()))
    .filter((item: number) => Number.isFinite(item) && item > 0)
    .sort((a: number, b: number) => b - a);
  // Deadline was moved forward but status still says missed → clear the red track.
  const stuckMissed = await db.tender.findMany({
    where: { overallStatus: "NOT_BID_DEADLINE_MISSED", bidSubmissionEnd: { gt: now } },
  });
  for (const tender of stuckMissed) {
    await reopenAfterDeadlineOpen(
      { id: "", name: "System", email: "", role: "ADMIN", personKey: "system" },
      tender.id,
    );
  }

  const tenders = await db.tender.findMany({
    where: { bidSubmissionEnd: { not: null }, overallStatus: { notIn: CLOSED_OVERALL } },
  });
  for (const tender of tenders) {
    if (!tender.bidSubmissionEnd) continue;
    if (["BID_SUBMITTED_EVIDENCE_PENDING", "BID_SUBMITTED_EVIDENCE_RECORDED"].includes(tender.bidStatus)) continue;
    if (tender.bidSubmissionEnd.getTime() <= now.getTime()) {
      await markMissed(tender.id, "scheduler");
      continue;
    }
    const remainingHours = (tender.bidSubmissionEnd.getTime() - now.getTime()) / 36e5;
    for (const hour of hours) {
      if (remainingHours > hour) continue;
      const event = `BID_DEADLINE_${hour}H`;
      const existing = await db.notificationLog.findFirst({ where: { tenderId: tender.id, eventType: event } });
      if (existing) continue;
      const coordinator = await db.user.findFirst({ where: { personKey: "coordinator", active: true } });
      await notifyAddresses({
        tenderId: tender.id,
        event,
        templateEvent: "BID_DEADLINE",
        addresses: await emailsFor([tender.submitterId || "", coordinator?.id || "", tender.createdById]),
        extra: { dueAt: formatWhen(tender.bidSubmissionEnd, calendar.timeZone), detail: `${hour} hours` },
      });
    }
  }
}

function missingColumn(error: unknown, column: string) {
  const message = error instanceof Error ? error.message : String(error);
  return new RegExp(`unknown column ['\`']?${column}`, "i").test(message);
}

async function createDocument(data: Record<string, unknown>) {
  try {
    return await db.tenderDocument.create({ data });
  } catch (error) {
    if (!missingColumn(error, "ocrJson") || !("ocrJson" in data)) throw error;
    const rest = { ...data };
    delete rest.ocrJson;
    return db.tenderDocument.create({ data: rest });
  }
}

function requireAdmin(actor: Actor) {
  if (actor.role !== "ADMIN") throw new WorkflowError("Only a system administrator can remove tender data.");
}

async function tryDelete(work: () => PromiseLike<unknown>) {
  try {
    await work();
  } catch (error) {
    console.error("Tender cleanup step failed", error);
  }
}

async function deleteTenderRows(tx: Tx, tenderId?: string) {
  const where = tenderId ? { tenderId } : undefined;
  const tasks = await tx.workflowTask.findMany(tenderId ? { where: { tenderId } } : {}).catch(() => []);
  const taskIds = tasks.map((task: { id: string }) => task.id);
  if (taskIds.length) await tryDelete(() => tx.taskAction.deleteMany({ where: { taskId: { in: taskIds } } }));
  await tryDelete(() => tx.workflowTask.deleteMany(where ? { where } : {}));
  await tryDelete(() => tx.tenderField.deleteMany(where ? { where } : {}));
  await tryDelete(() => tx.tenderDocument.deleteMany(where ? { where } : {}));
  await tryDelete(() => tx.costingRecord.deleteMany(where ? { where } : {}));
  await tryDelete(() => tx.emdRecord.deleteMany(where ? { where } : {}));
  await tryDelete(() => tx.approvalRecord.deleteMany(where ? { where } : {}));
  await tryDelete(() => tx.bidSubmission.deleteMany(where ? { where } : {}));
  await tryDelete(() => tx.notificationLog.deleteMany(tenderId ? { where: { tenderId } } : { where: { tenderId: { not: null } } }));
  await tryDelete(() => tx.auditLog.deleteMany(tenderId ? { where: { tenderId } } : { where: { tenderId: { not: null } } }));
  if (tenderId) await tryDelete(() => tx.whatsAppLog.deleteMany({ where: { tenderId } }));
}

/** Clears portal / GeM search rows that pointed at this tender so Import as tender can run again. */
async function unlinkPortalListings(tx: Tx, tenderId: string) {
  const reset = { tenderId: "", status: "NEW", error: "", sentLine: "" };
  await tryDelete(() => tx.gemBid.updateMany({ where: { tenderId }, data: reset }));
  await tryDelete(() => tx.siteTender.updateMany({ where: { tenderId }, data: reset }));
}

/** Deletes one tender and the files, fields, tasks, costing, EMD, bids, emails, and history tied to it. */
export async function removeTender(actor: Actor, tenderId: string) {
  requireAdmin(actor);
  const tender = await db.tender.findUnique({ where: { id: tenderId } });
  if (!tender) throw new WorkflowError("That tender was not found.");
  const documents = await db.tenderDocument.findMany({ where: { tenderId } }).catch(() => []);
  await unlinkPortalListings(db, tenderId);
  await deleteTenderRows(db, tenderId);
  try {
    await db.tender.delete({ where: { id: tenderId } });
  } catch (error) {
    // Child rows with a foreign key can block the parent delete — wipe them again, then retry.
    await deleteTenderRows(db, tenderId);
    try {
      await db.tender.delete({ where: { id: tenderId } });
    } catch (again) {
      const message = again instanceof Error ? again.message : String(again);
      throw new WorkflowError(`Could not remove ${tender.recordId}: ${message}`);
    }
  }
  await Promise.all((documents as { storedPath?: string }[]).map((document) => (document.storedPath ? deleteStored(document.storedPath).catch(() => undefined) : Promise.resolve())));
  return tender.recordId;
}

/** Deletes one bank guarantee and the copies stored for its BG number. */
export async function removeGuarantee(actor: Actor, id: string) {
  requireAdmin(actor);
  const row = await db.bankGuarantee.findUnique({ where: { id } });
  if (!row) throw new WorkflowError("That bank guarantee was not found.");
  const { bgKey } = await import("./bg-documents");
  const key = bgKey(String(row.bgNumber ?? ""));
  const documents = key ? await db.bgDocument.findMany({ where: { bgNumber: key } }) : [];
  await db.$transaction(async (tx) => {
    if (key) await tx.bgDocument.deleteMany({ where: { bgNumber: key } });
    await tx.bankGuarantee.delete({ where: { id } });
  });
  await Promise.all(documents.map((document) => deleteStored(document.storedPath).catch(() => undefined)));
  return String(row.bgNumber || "Bank guarantee");
}

/** Deletes one ISB and the copies stored for its bond number. */
export async function removeBond(actor: Actor, id: string) {
  requireAdmin(actor);
  const row = await db.suretyBond.findUnique({ where: { id } });
  if (!row) throw new WorkflowError("That ISB record was not found.");
  const { bondKey } = await import("./bond-documents");
  const key = bondKey(String(row.bondNumber ?? ""));
  const documents = key ? await db.bondDocument.findMany({ where: { bondKey: key } }) : [];
  await db.$transaction(async (tx) => {
    if (key) await tx.bondDocument.deleteMany({ where: { bondKey: key } });
    await tx.suretyBond.delete({ where: { id } });
  });
  await Promise.all(documents.map((document) => deleteStored(document.storedPath).catch(() => undefined)));
  return String(row.bondNumber || "ISB");
}

/** Deletes every bank guarantee and the uploaded BG copies. Tenders stay. */
export async function removeAllGuarantees(actor: Actor) {
  requireAdmin(actor);
  const documents = await db.bgDocument.findMany();
  const removed = await db.$transaction(async (tx) => {
    await tx.bgDocument.deleteMany();
    return tx.bankGuarantee.deleteMany();
  });
  await Promise.all(documents.map((document) => deleteStored(document.storedPath).catch(() => undefined)));
  return removed.count;
}

/** Deletes every ISB (EMD and performance surety bond) and the uploaded bond copies. Tenders stay. */
export async function removeAllBonds(actor: Actor) {
  requireAdmin(actor);
  const documents = await db.bondDocument.findMany();
  const removed = await db.$transaction(async (tx) => {
    await tx.bondDocument.deleteMany();
    return tx.suretyBond.deleteMany();
  });
  await Promise.all(documents.map((document) => deleteStored(document.storedPath).catch(() => undefined)));
  return removed.count;
}

/** Deletes every tender and the rows tied to it. Users, calendar, SLAs, and portals stay. */
export async function removeAllTenderData(actor: Actor) {
  requireAdmin(actor);
  const documents = await db.tenderDocument.findMany();
  const removed = await (async () => {
    await tryDelete(() => db.gemBid.updateMany({ data: { tenderId: "", status: "NEW", error: "", sentLine: "" } }));
    await tryDelete(() => db.siteTender.updateMany({ data: { tenderId: "", status: "NEW", error: "", sentLine: "" } }));
    await deleteTenderRows(db);
    await tryDelete(() => db.whatsAppLog.deleteMany({}));
    return db.tender.deleteMany();
  })();
  await Promise.all(documents.map((document) => deleteStored(document.storedPath).catch(() => undefined)));
  return removed.count;
}

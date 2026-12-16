import { db } from "../db";
import { OPEN_TASK, WORKABLE } from "../utils/labels";

/**
 * Who owns each workflow stage, by business line (Ash or Coal) and, for sales input, by state.
 * People are matched by email, so a renamed account or a changed role does not break routing.
 */

export type BusinessLine = "ASH" | "COAL";
export const BUSINESS_LINES: BusinessLine[] = ["ASH", "COAL"];

/** The roster. `key` keeps the legacy personKey for people the app already knew by key. */
export const TEAM = [
  { email: "prasanth.p@refex.co.in", name: "Prasanth P", role: "COORDINATOR" },
  { email: "ranjana.s@refex.co.in", name: "Ranjana S", role: "REVIEWER", key: "ranjana" },
  { email: "sundaralingam.g@refex.co.in", name: "Sundaralingam G", role: "COSTING", key: "sundarlingam" },
  { email: "aditya.ks@refex.co.in", name: "Aditya K S", role: "REVIEWER" },
  { email: "vishesh.h@refex.co.in", name: "Vishesh H", role: "DEPT_HEAD", key: "vishesh" },
  { email: "susmitha.s@refex.co.in", name: "Susmitha S", role: "DEPT_HEAD" },
  { email: "krishna.s@refex.co.in", name: "Krishnananth S", role: "ACCOUNTS", key: "krishnanath" },
  { email: "surya.m@refex.co.in", name: "Surya M", role: "ACCOUNTS", key: "surya" },
  { email: "sanjeev.ks@refex.co.in", name: "Sanjeev Sharma", role: "EMD_ISB", key: "sanjeev" },
  { email: "waseem@refex.co.in", name: "Mohammad Wasim Farooque", role: "SALES" },
  { email: "yash.gupta@refex.co.in", name: "Yash Gupta", role: "SALES" },
  { email: "rajsanjay.k@refex.co.in", name: "Raj Sanjay Khopkar", role: "SALES" },
  { email: "shohal.khare@refex.co.in", name: "Sohal Brijesh Khare", role: "SALES" },
  { email: "udit.b@refex.co.in", name: "Udit Bondia", role: "SALES" },
  { email: "chandankumar.s@refex.co.in", name: "Chandan Kumar Sharma", role: "SALES" },
  { email: "suyash.shubam@refex.co.in", name: "Suyash Shubham", role: "SALES" },
  { email: "jagjeet.s@refex.co.in", name: "Jagjeet Singh Malhari", role: "SALES" },
  { email: "gaurav.l@refex.co.in", name: "Gaurav Lakhotia", role: "SALES" },
  { email: "shatadal.dm@refex.co.in", name: "Shatadal Mahapatra", role: "SALES" },
  { email: "vimalkumar.v@refex.co.in", name: "Vimal Kumar Vyas", role: "SALES" },
  { email: "babu.sathiyavelu@refex.co.in", name: "Babu Sathiyavelu", role: "SALES" },
  { email: "ashishkumar.m@refex.co.in", name: "Aashish Kumar Mukherji", role: "SALES" },
  { email: "harshit.saxena@refex.co.in", name: "Harshit Saxena", role: "SALES" },
  { email: "harshvardhan.dugar@refex.co.in", name: "Harshvardhan Dugar", role: "REVIEWER" },
  { email: "srivaths.varadharajan@refex.co.in", name: "Srivaths Varadharajan", role: "GROUP_CEO" },
] as const;

const PRASANTH = "prasanth.p@refex.co.in";
const RANJANA = "ranjana.s@refex.co.in";
const SUNDAR = "sundaralingam.g@refex.co.in";
const ADITYA = "aditya.ks@refex.co.in";
const VISHESH = "vishesh.h@refex.co.in";
const SUSMITHA = "susmitha.s@refex.co.in";
const KRISHNA = "krishna.s@refex.co.in";
const SURYA = "surya.m@refex.co.in";
const SANJEEV = "sanjeev.ks@refex.co.in";
const WASEEM = "waseem@refex.co.in";
const HARSHVARDHAN = "harshvardhan.dugar@refex.co.in";

type Route = string[] | Record<BusinessLine, string[]>;

/** Stage owners from the responsibility list. Sales input is routed by state below. */
const ROUTES: Record<string, Route> = {
  DATA_VALIDATION: { ASH: [PRASANTH, RANJANA, SUNDAR], COAL: [ADITYA] },
  RELEVANCE: { ASH: [RANJANA, VISHESH, SUNDAR], COAL: [ADITYA] },
  EMD_CLARIFICATION: [RANJANA],
  EMD_BG: [KRISHNA, SURYA],
  EMD_EXEMPTION: [KRISHNA, SURYA],
  EMD_OTHER: [KRISHNA, SURYA],
  EMD_ISB: [SANJEEV],
  DRAFT_COSTING: [SUNDAR],
  FINAL_COSTING: { ASH: [SUNDAR, WASEEM], COAL: [ADITYA] },
  DEPT_APPROVAL: [VISHESH, SUSMITHA],
  BUSINESS_DECISION: [VISHESH],
  BID_SUBMISSION: { ASH: [RANJANA], COAL: [ADITYA] },
};

/** Sales costing input by state. Order matters only for display. */
export const SALES_BY_STATE: { state: string; match: RegExp; emails: string[] }[] = [
  { state: "Maharashtra", match: /maharashtra|\bMH\b|mumbai|nagpur|chandrapur|nashik|pune/i, emails: ["yash.gupta@refex.co.in", "rajsanjay.k@refex.co.in", "shohal.khare@refex.co.in"] },
  { state: "Odisha", match: /odisha|orissa|\bOD\b|bhubaneswar|talcher|angul|jharsuguda/i, emails: ["udit.b@refex.co.in"] },
  { state: "Jharkhand", match: /jharkhand|\bJH\b|ranchi|dhanbad|bokaro|jamshedpur/i, emails: ["chandankumar.s@refex.co.in"] },
  { state: "Bihar", match: /bihar|\bBR\b|patna|barh|kahalgaon|nabinagar/i, emails: ["suyash.shubam@refex.co.in", "shohal.khare@refex.co.in"] },
  { state: "Chhattisgarh", match: /chhattisgarh|chattisgarh|\bCG\b|korba|raipur|bilaspur|sipat|raigarh/i, emails: [WASEEM, "jagjeet.s@refex.co.in"] },
  { state: "West Bengal", match: /west bengal|\bWB\b|kolkata|durgapur|farakka|bandel|sagardighi/i, emails: ["gaurav.l@refex.co.in", "shatadal.dm@refex.co.in"] },
  { state: "Madhya Pradesh", match: /madhya pradesh|\bMP\b|bhopal|singrauli|vindhyachal|satpura|khandwa|jabalpur/i, emails: [WASEEM, "vimalkumar.v@refex.co.in"] },
  { state: "Tamil Nadu", match: /tamil ?nadu|\bTN\b|chennai|tuticorin|thoothukudi|mettur|neyveli|ennore/i, emails: ["babu.sathiyavelu@refex.co.in"] },
  { state: "Rajasthan", match: /rajasthan|jaipur|kota|suratgarh|chhabra|kalisindh/i, emails: ["ashishkumar.m@refex.co.in"] },
  { state: "Haryana", match: /haryana|panipat|yamunanagar|hisar|jhajjar/i, emails: ["ashishkumar.m@refex.co.in"] },
  { state: "Delhi", match: /\bdelhi\b|\bNCR\b/i, emails: ["harshit.saxena@refex.co.in"] },
  { state: "Assam", match: /assam|guwahati|bongaigaon/i, emails: ["shohal.khare@refex.co.in"] },
];

const ALL_SALES = [...new Set(SALES_BY_STATE.flatMap((row) => row.emails))];

/** Also shown in Relevance “Assign Sales person” (not SALES role: Vishesh = DEPT_HEAD, Harshvardhan = REVIEWER). */
export const SALES_ASSIGN_EXTRA_EMAILS = [VISHESH, HARSHVARDHAN];

/** Active people for the Relevance “Assign Sales person” dropdown: Sales Team + Vishesh + Harshvardhan. */
export async function listSalesAssignPeople() {
  const extras = SALES_ASSIGN_EXTRA_EMAILS.map((email) => email.toLowerCase());
  // The query layer has no OR. Two lookups, then merge: every active Sales login, plus Vishesh and Harshvardhan.
  const [sales, named] = await Promise.all([
    db.user.findMany({ where: { active: true, role: "SALES" }, orderBy: { name: "asc" } }),
    db.user.findMany({ where: { active: true, email: { in: [...SALES_ASSIGN_EXTRA_EMAILS] } } }),
  ]);
  const users = [...sales, ...named];
  // Case-insensitive email match (MySQL collation may already be ci; keep a JS filter too).
  const byId = new Map<string, { id: string; name: string; email: string; role: string }>();
  for (const user of users) {
    const email = String(user.email || "").toLowerCase();
    if (user.role === "SALES" || extras.includes(email)) {
      byId.set(user.id, { id: user.id, name: user.name, email: user.email, role: user.role });
    }
  }
  // If Vishesh / Harshvardhan are missing or inactive, turn them on from the roster.
  for (const email of SALES_ASSIGN_EXTRA_EMAILS) {
    if ([...byId.values()].some((user) => user.email.toLowerCase() === email.toLowerCase())) continue;
    const row = await db.user.findFirst({ where: { email } });
    if (row) {
      if (!row.active) await db.user.update({ where: { id: row.id }, data: { active: true } });
      byId.set(row.id, { id: row.id, name: row.name, email: row.email, role: row.role });
      continue;
    }
    const person = TEAM.find((member) => member.email.toLowerCase() === email.toLowerCase());
    if (!person) continue;
    const { createAccount } = await import("./accounts");
    await createAccount({
      name: person.name,
      email: person.email,
      role: person.role,
      personKey: "key" in person ? person.key : undefined,
    }).catch(() => undefined);
    const again = await db.user.findFirst({ where: { email } });
    if (again) byId.set(again.id, { id: again.id, name: again.name, email: again.email, role: again.role });
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Reads Ash or Coal from the notice text. Coal wins only when it is mentioned more often than ash. */
export function detectLine(text: string): BusinessLine {
  const coal = (text.match(/\bcoal\b/gi) ?? []).length;
  const ash = (text.match(/\bash\b|fly ?ash|pond ?ash|bottom ?ash/gi) ?? []).length;
  return coal > ash ? "COAL" : "ASH";
}

/** The first state named in the text, checked in the order given (location first). */
export function detectState(...texts: string[]) {
  for (const text of texts) {
    if (!text) continue;
    const hit = SALES_BY_STATE.find((row) => row.match.test(text));
    if (hit) return hit.state;
  }
  return null;
}

export function lineOf(value: string | null | undefined): BusinessLine {
  return value === "COAL" ? "COAL" : "ASH";
}

export type RoutingTender = {
  id?: string;
  businessLine?: string | null;
  location?: string | null;
  clientName?: string | null;
  projectName?: string | null;
  /** Set at relevance approval — Sales costing input goes only to this person. */
  salesOwnerId?: string | null;
  fields?: { fieldKey: string; extractedValue?: string; correctedValue?: string; correctedAt?: Date | string | null }[];
};

/** The saved tender type, preferring a correction over the extracted value. */
function tenderType(tender: RoutingTender) {
  const field = tender.fields?.find((row) => row.fieldKey === "tender_category");
  if (!field) return "";
  const value = (field.correctedAt ? field.correctedValue : field.extractedValue) ?? "";
  const trimmed = value.trim();
  return !trimmed || trimmed === "Not Found in Document" ? "" : trimmed;
}

/** Loads the tender type when the caller did not include the field rows. */
async function withType(tender: RoutingTender) {
  if (tenderType(tender) || !tender.id) return tender;
  const field = await db.tenderField.findFirst({ where: { tenderId: tender.id, fieldKey: "tender_category" } });
  return field ? { ...tender, fields: [field] } : tender;
}

/** Emails that own a stage for this tender. EMD_* stages and SALES_INPUT included. */
export function ownerEmails(stage: string, tender: RoutingTender) {
  if (stage === "RELEVANCE" && tenderType(tender).toUpperCase() === "SALE") return [HARSHVARDHAN];
  if (stage === "SALES_INPUT") {
    const state = detectState(tender.location ?? "", tender.clientName ?? "", tender.projectName ?? "");
    return SALES_BY_STATE.find((row) => row.state === state)?.emails ?? ALL_SALES;
  }
  const route = ROUTES[stage];
  if (!route) return [];
  return Array.isArray(route) ? route : route[lineOf(tender.businessLine)];
}

/** Active user ids that own a stage. Falls back to `fallbackRole` holders when nobody on the list can sign in. */
export async function ownersFor(stage: string, tender: RoutingTender | null | undefined, fallbackRole?: string) {
  const row = tender ?? {};
  // Sales input uses the person chosen at relevance review, not the state keyword guess — and only that one person.
  if (stage === "SALES_INPUT" && row.salesOwnerId) {
    const chosen = await db.user.findFirst({ where: { id: row.salesOwnerId, active: true } });
    if (chosen) return [chosen.id];
    // Chosen person left — do not fall back to every Sales login.
    return [];
  }
  // Before relevance approval there is no Sales input owner yet.
  if (stage === "SALES_INPUT") return [];
  const emails = ownerEmails(stage, stage === "RELEVANCE" ? await withType(row) : row);
  const users = emails.length ? await db.user.findMany({ where: { email: { in: emails }, active: true } }) : [];
  if (users.length) return emails.map((email) => users.find((user: { email: string }) => user.email.toLowerCase() === email)?.id).filter((id): id is string => Boolean(id));
  if (!fallbackRole) return [];
  return (await db.user.findMany({ where: { role: fallbackRole, active: true } })).map((user: { id: string }) => user.id);
}

/** Names per stage for the progress track, so later steps show who will take them. */
export async function plannedOwners(tender: RoutingTender & { emdType?: string | null }) {
  tender = await withType(tender);
  const stages = ["DATA_VALIDATION", "RELEVANCE", "DRAFT_COSTING", "SALES_INPUT", "FINAL_COSTING", "DEPT_APPROVAL", "EMD_CLARIFICATION", "BID_SUBMISSION"];
  // Until the EMD type is known, either the BG team or the ISB owner may prepare it.
  const instrument =
    tender.emdType === "ISB"
      ? ownerEmails("EMD_ISB", tender)
      : tender.emdType === "EXEMPTION"
        ? ownerEmails("EMD_EXEMPTION", tender)
        : tender.emdType === "ONLINE" || tender.emdType === "DD" || tender.emdType === "OTHER"
          ? ownerEmails("EMD_OTHER", tender)
          : tender.emdType === "UNCLEAR" || !tender.emdType
            ? [...ownerEmails("EMD_BG", tender), ...ownerEmails("EMD_ISB", tender)]
            : ownerEmails("EMD_BG", tender);
  const wanted = new Map([...stages.map((stage) => [stage, ownerEmails(stage, tender)] as const), ["EMD_INSTRUMENT", instrument] as const]);
  // Sales input is empty until relevance picks one person — never list the whole state team as if they own it.
  wanted.set("SALES_INPUT", []);
  const salesOwner = tender.salesOwnerId ? await db.user.findUnique({ where: { id: tender.salesOwnerId } }) : null;
  if (salesOwner) wanted.set("SALES_INPUT", [salesOwner.email]);
  const emails = [...new Set([...wanted.values()].flat())];
  const users = emails.length ? await db.user.findMany({ where: { email: { in: emails } } }) : [];
  const nameOf = (email: string) => users.find((user: { email: string }) => user.email.toLowerCase() === email)?.name ?? TEAM.find((person) => person.email === email)?.name ?? email;
  return {
    line: lineOf(tender.businessLine),
    /** Hint only (location keywords). Real sales ownership is salesOwner from relevance review. */
    state: detectState(tender.location ?? "", tender.clientName ?? "", tender.projectName ?? ""),
    salesOwnerId: tender.salesOwnerId ?? null,
    salesOwner: salesOwner?.name ?? null,
    stages: Object.fromEntries([...wanted.entries()].map(([stage, list]) => [stage, list.map(nameOf)])) as Record<string, string[]>,
  };
}

const LOKESH_EMAIL = "lokesh.b@refex.co.in";

/**
 * Lokesh has resigned. His open steps move to Prasanth Pandey, and he is switched off so those
 * steps no longer list him. New Ash data-validation work is not assigned to him.
 */
export async function moveLokeshOpenTasksToPrasanth() {
  const [lokesh, prasanth] = await Promise.all([
    db.user.findFirst({ where: { email: LOKESH_EMAIL } }),
    db.user.findFirst({ where: { email: PRASANTH } }),
  ]);
  if (!lokesh || !prasanth || lokesh.id === prasanth.id) return;
  if (lokesh.active) await db.user.update({ where: { id: lokesh.id }, data: { active: false } });
  const tasks = await db.workflowTask.findMany({
    where: { status: { in: [...WORKABLE] }, assigneeIds: { contains: `"${lokesh.id}"` } },
  });
  let moved = 0;
  for (const task of tasks) {
    let ids: string[] = [];
    try {
      const parsed = JSON.parse(task.assigneeIds || "[]");
      if (!Array.isArray(parsed)) continue;
      ids = parsed.filter((id): id is string => typeof id === "string");
    } catch {
      continue;
    }
    if (!ids.includes(lokesh.id)) continue;
    const next = [...new Set([...ids.filter((id) => id !== lokesh.id), prasanth.id])];
    await db.workflowTask.update({ where: { id: task.id }, data: { assigneeIds: JSON.stringify(next) } });
    moved += 1;
  }
  if (moved) console.log(`[team] ${moved} open task${moved === 1 ? "" : "s"} moved from Lokesh to Prasanth`);
}

/** Open relevance reviews on SALE tenders belong to Harshvardhan, including ones already assigned. */
export async function assignOpenSaleRelevance() {
  const reviewer = await db.user.findFirst({ where: { email: HARSHVARDHAN, active: true } });
  if (!reviewer) return;
  const fields = await db.tenderField.findMany({ where: { fieldKey: "tender_category" } });
  const sale = new Set(fields.filter((field) => tenderType({ fields: [field] }).toUpperCase() === "SALE").map((field) => field.tenderId as string));
  if (!sale.size) return;
  const tasks = await db.workflowTask.findMany({ where: { stage: "RELEVANCE", status: { in: [...OPEN_TASK] } } });
  const wanted = JSON.stringify([reviewer.id]);
  let moved = 0;
  for (const task of tasks) {
    if (!sale.has(task.tenderId) || task.assigneeIds === wanted) continue;
    await db.workflowTask.update({ where: { id: task.id }, data: { assigneeIds: wanted } });
    moved += 1;
  }
  if (moved) console.log(`[team] ${moved} sale relevance review${moved === 1 ? "" : "s"} assigned to Harshvardhan Dugar`);
}

/** Adds anyone newly listed for Relevance (e.g. Sundaralingam) onto open Ash/Coal relevance tasks. SALE tenders stay with Harshvardhan. */
export async function ensureOpenRelevanceReviewers() {
  const fields = await db.tenderField.findMany({ where: { fieldKey: "tender_category" } });
  const sale = new Set(fields.filter((field) => tenderType({ fields: [field] }).toUpperCase() === "SALE").map((field) => field.tenderId as string));
  const tasks = await db.workflowTask.findMany({
    where: { stage: "RELEVANCE", status: { in: [...OPEN_TASK] } },
    include: { tender: { include: { fields: true } } },
  });
  let updated = 0;
  for (const task of tasks) {
    if (sale.has(task.tenderId)) continue;
    const reviewers = await ownersFor("RELEVANCE", task.tender, "REVIEWER");
    if (!reviewers.length) continue;
    const current = (() => {
      try {
        return JSON.parse(task.assigneeIds || "[]") as string[];
      } catch {
        return [] as string[];
      }
    })();
    const next = [...new Set([...current, ...reviewers])];
    if (next.length === current.length && next.every((id, i) => id === current[i])) continue;
    // Keep a stable order: existing assignees first, then any newly added reviewers.
    const assigneeIds = JSON.stringify(next);
    if (assigneeIds === task.assigneeIds) continue;
    await db.workflowTask.update({ where: { id: task.id }, data: { assigneeIds } });
    updated += 1;
  }
  if (updated) console.log(`[team] ${updated} open relevance review${updated === 1 ? "" : "s"} updated with current reviewers`);
}

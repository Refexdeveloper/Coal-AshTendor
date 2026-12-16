import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { ROLES } from "@client/lib/labels";
import { ApiError, apiGet, apiPost, postAction, useApi } from "@client/api/client";
import { useActor } from "@client/api/session";
import type { PublicUser } from "@client/lib/types";
import { LoadFailed, Loading } from "@client/components/base/loading";
import { useFormPending } from "@client/components/base/submit";
import { useNoticeAction } from "@client/components/feature/notice-action";
import { ConfirmDelete } from "@client/components/feature/confirm-delete";

type ApiTokenRow = {
  id: string;
  name: string;
  prefix: string;
  userName: string;
  userEmail: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
};

type Data = {
  calendar: { workStart: string; workEnd: string; workingDays: string } | null;
  holidays: { id: string; date: string; name: string }[];
  policies: { id: string; stage: string; durationValue: number; durationUnit: string; targetValue: number | null; targetUnit: string | null }[];
  settings: { bgRequiresBoth: boolean; revisionResetsSla: boolean; bidReminderHours: string; level2AfterMinutes: number } | null;
  escalations: { id: string; level: number; label: string; email: string }[];
  templates: { id: string; event: string; subject: string; body: string }[];
  users: PublicUser[];
  tenderCount: number;
  tenders: { id: string; recordId: string; projectName: string; clientName: string }[];
  guarantees: { id: string; bgNumber: string; beneficiary: string; bgType: string; bank: string }[];
  bonds: { id: string; bondNumber: string; customer: string; kind: string; insurer: string }[];
  apiTokens: ApiTokenRow[];
  refexone: {
    configured: boolean;
    lastSync: { at: Date; by: string; summary: SyncSummary | null } | null;
    schedule: { everyHours: number; nextAt: Date | null; failed: { at: Date; message: string } | null };
  };
  sso: {
    ready: boolean;
    ssoUrl: string;
    cert: { subject: string; validTo: Date; expired: boolean } | null;
    fingerprint: string;
    missing: string[];
    register: { entityId: string; acsUrl: string; launchUrl: string; nameIdFormat: string };
  };
};

type SyncSummary = { total: number; created: number; renamed: number; deactivated: number; phones?: number; unchanged: number; skippedAdmins: string[] };
type Run = (name: string) => (formData: FormData) => Promise<void>;

const DECISIONS = [
  "Official working hours and the holiday calendar are still to be confirmed. The default is 09:00–18:00, Monday to Friday, Asia/Kolkata.",
  "Escalation mailboxes below are placeholders until the business owner confirms them.",
  "Bank guarantee tasks go to both Krishnananth S and Surya M. Either can complete the task unless “both must verify” is turned on.",
  "EMD completion means the instrument is prepared and internally verified. Submission to the authority is recorded separately.",
  "Exemption still needs a written basis and evidence. It is verified by Accounts.",
  "Department Head is the seeded role. Delegation is a second active Department Head user.",
  "The bid submitter is assigned per tender. The seeded Bid Submitter is the usual owner.",
  "An approved tender that will not be bid is closed with a business reason. That is separate from a missed deadline.",
  "Portal scanning is not running. Access method, permissions and download rights have to be confirmed portal by portal.",
  "This copy stores files and the database on the application server. Hosting, backup and retention are still open.",
];

export default function AdminPage() {
  const actor = useActor();
  const { query, run } = useNoticeAction("/admin");
  const { data, error, reload } = useApi<Data>("/admin");
  if (actor.role !== "ADMIN") return <p className="panel">Administration is limited to the system administrator.</p>;
  if (!data) return error ? <LoadFailed error={error} retry={reload} /> : <Loading />;
  const { calendar, holidays, policies, settings, escalations, templates, users, tenderCount, tenders, guarantees, bonds, apiTokens, refexone, sso } = data;
  const days = new Set((calendar?.workingDays ?? "1,2,3,4,5").split(","));
  return (
    <>
      <header className="page-head">
        <div>
          <h1>Administration</h1>
          <p>Working time, SLAs, escalation and the decisions still open with the business team.</p>
        </div>
      </header>
      {query.notice ? <p className="banner good">{query.notice}</p> : null}
      {query.error ? <p className="banner bad">{query.error}</p> : null}
      <section className="panel" style={{ border: "2px solid #C2410C", background: "#FFF7ED" }}>
        <h2>Costing sheets</h2>
        <p>
          Configure SIPAT sheets by tender type (Disposal / Rate Contract): editable flags, free-text field notes, row order, and a separate Formulas tab.
        </p>
        <div className="actions" style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap" }}>
          <Link className="btn" to="/admin/costing">
            Open costing sheet admin →
          </Link>
          <a className="btn secondary" href="/admin/costing">
            Direct link: /admin/costing
          </a>
        </div>
      </section>
      <TodayReportPanel />
      <section className="panel">
        <h2>Still to confirm</h2>
        <ul>
          {DECISIONS.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </section>
      <form action={run("save-calendar")} className="panel form-grid">
        <h2 className="wide">Working calendar</h2>
        <label>
          Start
          <input name="workStart" type="time" defaultValue={calendar?.workStart ?? "09:00"} />
        </label>
        <label>
          End
          <input name="workEnd" type="time" defaultValue={calendar?.workEnd ?? "18:00"} />
        </label>
        <div className="wide actions">
          {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((label, index) => (
            <label key={label} className="check">
              <input type="checkbox" name="days" value={String(index + 1)} defaultChecked={days.has(String(index + 1))} />
              {label}
            </label>
          ))}
        </div>
        <button className="btn" type="submit">
          Save calendar
        </button>
      </form>
      <section className="panel stack">
        <h2>Holidays</h2>
        {holidays.map((holiday) => (
          <form key={holiday.id} action={run("delete-holiday")} className="actions">
            <input type="hidden" name="id" value={holiday.id} />
            <span>
              {holiday.date} · {holiday.name}
            </span>
            <button className="btn ghost" type="submit">
              Remove
            </button>
          </form>
        ))}
        <form action={run("add-holiday")} className="form-grid">
          <label>
            Date
            <input name="date" type="date" required />
          </label>
          <label>
            Name
            <input name="name" required />
          </label>
          <button className="btn" type="submit">
            Add holiday
          </button>
        </form>
      </section>
      <form action={run("save-sla")} className="panel stack">
        <h2>Stage SLAs</h2>
        <p className="muted">Hours are business hours. Days are working days on the calendar above. Draft costing defaults to a 2-day maximum.</p>
        {policies.map((policy) => (
          <div key={policy.id} className="form-grid">
            <strong>
              {policy.stage}
              {policy.targetValue ? ` · target ${policy.targetValue} ${policy.targetUnit?.toLowerCase()}` : ""}
            </strong>
            <label>
              Duration
              <input name={`value_${policy.stage}`} type="number" min={1} defaultValue={policy.durationValue} />
            </label>
            <label>
              Unit
              <select name={`unit_${policy.stage}`} defaultValue={policy.durationUnit}>
                <option value="HOURS">Business hours</option>
                <option value="DAYS">Working days</option>
              </select>
            </label>
          </div>
        ))}
        <button className="btn" type="submit">
          Save SLAs
        </button>
      </form>
      <form action={run("save-settings")} className="panel form-grid">
        <h2 className="wide">Assignments and escalation</h2>
        <label className="check wide">
          <input type="checkbox" name="bgRequiresBoth" value="yes" defaultChecked={settings?.bgRequiresBoth} />
          Both Accounts users must verify a bank guarantee
        </label>
        <label className="check wide">
          <input type="checkbox" name="revisionResetsSla" value="yes" defaultChecked={settings?.revisionResetsSla ?? true} />
          Returned tasks start a new SLA
        </label>
        <label>
          Bid reminder hours before the portal deadline
          <input name="bidReminderHours" defaultValue={settings?.bidReminderHours ?? "72,24,4"} />
        </label>
        <label>
          Second escalation after overdue business minutes
          <input name="level2AfterMinutes" type="number" defaultValue={settings?.level2AfterMinutes ?? 240} />
        </label>
        <label>
          First escalation email
          <input name="escalation_1" type="email" defaultValue={escalations.find((item) => item.level === 1)?.email ?? ""} />
        </label>
        <label>
          Second escalation email
          <input name="escalation_2" type="email" defaultValue={escalations.find((item) => item.level === 2)?.email ?? ""} />
        </label>
        <button className="btn" type="submit">
          Save settings
        </button>
      </form>
      <TenderData tenders={tenders} count={tenderCount} run={run} />
      <RegisterData guarantees={guarantees} bonds={bonds} run={run} />
      <ApiTokensPanel tokens={apiTokens ?? []} users={users} reload={reload} />
      <RefexOneSsoPanel sso={sso} />
      <RefexOnePanel refexone={refexone} users={users} run={run} error={query.error} />
      <section className="panel stack" id="people">
        <h2>People</h2>
        <p className="muted">
          A person who signs in with Refex One is listed here and cannot enter until you allow it. Tick Can sign in, choose a role, and save. The mobile number and designation are filled from Refex One. Only those people can sign in. Their password is CoalAsh@2026.
        </p>
        <form action={run("add-user")} className="form-grid">
          <label>
            Name
            <input name="name" required placeholder="Lokesh B" />
          </label>
          <label>
            Email
            <input name="email" type="email" required placeholder="lokesh.b@refex.co.in" />
          </label>
          <label>
            Role
            <select name="role" required defaultValue="BID_SUBMITTER">
              {Object.entries(ROLES).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <button className="btn" type="submit">
            Add user
          </button>
        </form>
        <PeopleTable users={users} run={run} />
      </section>
      <section className="stack">
        {templates.map((template) => (
          <form key={template.id} action={run("save-template")} className="panel stack">
            <h2>{template.event}</h2>
            <input type="hidden" name="event" value={template.event} />
            <label>
              Subject
              <input name="subject" defaultValue={template.subject} />
            </label>
            <label>
              Body
              <textarea name="body" rows={4} defaultValue={template.body} />
            </label>
            <button className="btn ghost" type="submit">
              Save template
            </button>
          </form>
        ))}
      </section>
    </>
  );
}

function TenderData({
  tenders,
  count,
  run,
}: {
  tenders: { id: string; recordId: string; projectName: string; clientName: string }[];
  count: number;
  run: (name: string) => (formData: FormData) => Promise<void>;
}) {
  const [pending, setPending] = useState<{ id: string; label: string } | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <section className="panel stack">
      <ConfirmDelete
        open={Boolean(pending)}
        title="Delete this tender?"
        detail={pending ? `Delete ${pending.label} and the records tied to it? This cannot be undone.` : ""}
        busy={busy}
        onCancel={() => !busy && setPending(null)}
        onConfirm={() => {
          if (!pending) return;
          setBusy(true);
          const form = new FormData();
          form.set("tenderId", pending.id);
          void run("delete-tender")(form).finally(() => {
            setBusy(false);
            setPending(null);
            window.scrollTo({ top: 0, behavior: "smooth" });
          });
        }}
      />
      <h2>Tender data</h2>
      <p className="muted">Remove one tender, or every tender. Files, fields, tasks, costing, EMD, bids, emails, and history tied to it go with it. People, the calendar, SLAs, and portals stay.</p>
      {tenders.length === 0 ? <p className="empty">No tenders stored.</p> : null}
      {tenders.map((tender) => {
        const label = `${tender.recordId}${tender.projectName ? ` (${tender.projectName})` : ""}`;
        return (
          <div key={tender.id} className="actions">
            <span>
              <b>{tender.recordId}</b>
              {tender.projectName ? ` · ${tender.projectName}` : ""}
              {tender.clientName ? <span className="muted"> · {tender.clientName}</span> : null}
            </span>
            <button className="btn ghost" type="button" onClick={() => setPending({ id: tender.id, label })}>
              Delete
            </button>
          </div>
        );
      })}
      <ClearTenders count={count} run={run} />
    </section>
  );
}

function ClearTenders({ count, run }: { count: number; run: (name: string) => (formData: FormData) => Promise<void> }) {
  const [phrase, setPhrase] = useState("");
  return (
    <form action={run("clear-tenders")} className="stack">
      <h2>Remove all tender data</h2>
      <p>{count === 1 ? "1 tender is stored." : `${count} tenders are stored.`} This cannot be undone.</p>
      <label>
        Type REMOVE to confirm
        <input name="confirm" value={phrase} onChange={(event) => setPhrase(event.target.value)} autoComplete="off" />
      </label>
      <button className="btn danger" type="submit" disabled={phrase !== "REMOVE" || count === 0}>
        Remove all tender data
      </button>
    </form>
  );
}

function RegisterData({
  guarantees,
  bonds,
  run,
}: {
  guarantees: { id: string; bgNumber: string; beneficiary: string; bgType: string; bank: string }[];
  bonds: { id: string; bondNumber: string; customer: string; kind: string; insurer: string }[];
  run: Run;
}) {
  return (
    <section className="panel stack">
      <h2>Bank guarantees</h2>
      <p className="muted">Remove one row, or the whole register. Uploaded copies for that BG number go with it.</p>
      <div className="table-wrap flat">
        <table>
          <thead>
            <tr>
              <th>BG number</th>
              <th>Type</th>
              <th>Beneficiary</th>
              <th>Bank</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {guarantees.length === 0 ? (
              <tr>
                <td colSpan={5} className="empty">
                  No bank guarantees stored.
                </td>
              </tr>
            ) : null}
            {guarantees.map((row) => (
              <tr key={row.id}>
                <td>{row.bgNumber || "—"}</td>
                <td>{row.bgType || "—"}</td>
                <td>{row.beneficiary || "—"}</td>
                <td>{row.bank || "—"}</td>
                <td>
                  <form
                    action={async (formData) => {
                      if (!window.confirm(`Remove bank guarantee ${row.bgNumber || "this row"} and its documents?`)) return;
                      await run("delete-guarantee")(formData);
                    }}
                  >
                    <input type="hidden" name="id" value={row.id} />
                    <button className="btn ghost" type="submit">
                      Remove
                    </button>
                  </form>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ConfirmClear title="Remove all bank guarantee data" count={guarantees.length} noun="bank guarantee" phrase="REMOVE BG" intent="clear-guarantees" run={run} />

      <h2>ISB</h2>
      <p className="muted">Remove one bond, or the whole ISB register. Uploaded copies for that bond number go with it.</p>
      <div className="table-wrap flat">
        <table>
          <thead>
            <tr>
              <th>Bond number</th>
              <th>Type</th>
              <th>Customer</th>
              <th>Insurer</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {bonds.length === 0 ? (
              <tr>
                <td colSpan={5} className="empty">
                  No ISB records stored.
                </td>
              </tr>
            ) : null}
            {bonds.map((row) => (
              <tr key={row.id}>
                <td>{row.bondNumber || "—"}</td>
                <td>{row.kind === "EMD" ? "EMD" : "PBG"}</td>
                <td>{row.customer || "—"}</td>
                <td>{row.insurer || "—"}</td>
                <td>
                  <form
                    action={async (formData) => {
                      if (!window.confirm(`Remove ISB ${row.bondNumber || "this row"} and its documents?`)) return;
                      await run("delete-bond")(formData);
                    }}
                  >
                    <input type="hidden" name="id" value={row.id} />
                    <button className="btn ghost" type="submit">
                      Remove
                    </button>
                  </form>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ConfirmClear title="Remove all ISB data" count={bonds.length} noun="ISB record" phrase="REMOVE ISB" intent="clear-bonds" run={run} />
    </section>
  );
}

function ConfirmClear({
  title,
  count,
  noun,
  phrase,
  intent,
  run,
}: {
  title: string;
  count: number;
  noun: string;
  phrase: string;
  intent: string;
  run: Run;
}) {
  const [typed, setTyped] = useState("");
  return (
    <form action={run(intent)} className="stack">
      <h3>{title}</h3>
      <p>
        {count === 1 ? `1 ${noun} is stored.` : `${count} ${noun}s are stored.`} This cannot be undone.
      </p>
      <label>
        Type {phrase} to confirm
        <input name="confirm" value={typed} onChange={(event) => setTyped(event.target.value)} autoComplete="off" />
      </label>
      <button className="btn danger" type="submit" disabled={typed !== phrase || count === 0}>
        {title}
      </button>
    </form>
  );
}

function SyncButton() {
  const { pending } = useFormPending();
  return (
    <button className="btn" type="submit" disabled={pending}>
      {pending ? "Syncing with Refex One…" : "Sync users from Refex One"}
    </button>
  );
}

/** Pulls the Refex One directory into People, as in the P2P app. */
function RefexOnePanel({ refexone, users, run, error }: { refexone: Data["refexone"]; users: PublicUser[]; run: Run; error?: string }) {
  const last = refexone.lastSync;
  const waiting = users.filter((user) => !user.active).length;
  const syncError = error && /refex one/i.test(error) ? error : "";
  const { schedule } = refexone;
  const when = (date: Date) => date.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
  const every = schedule.everyHours === 24 ? "once a day" : `every ${schedule.everyHours} hours`;
  return (
    <section className="panel stack refex-sync">
      <header className="refex-sync-head">
        <div>
          <h2>Refex One users</h2>
          <p className="muted">
            Brings everyone in the Refex One directory into People. New people wait for access until you allow them below, names are kept up to date, and
            mobile numbers and designations are filled from Refex One. People Refex One marks inactive lose sign-in. The sync never gives anyone access and never switches off an administrator.
          </p>
        </div>
        <span className={`pill ${refexone.configured ? "good" : "warn"}`}>{refexone.configured ? "Connected" : "Not set up"}</span>
      </header>
      {refexone.configured ? null : (
        <p className="banner warn">
          The org-admin token for Refex One is missing from the app. <code>REFEXONE_API_URL</code> defaults to https://refexone.com/api.
        </p>
      )}
      {syncError ? <p className="banner bad">{syncError}</p> : null}
      {schedule.failed && !syncError ? (
        <p className="banner bad">
          The automatic sync on {when(schedule.failed.at)} failed: {schedule.failed.message} It tries again within the hour.
        </p>
      ) : null}
      <p className="refex-sync-schedule">
        <span className={`dot ${schedule.everyHours && refexone.configured ? "on" : ""}`} aria-hidden />
        {!schedule.everyHours
          ? "Automatic sync is off (REFEXONE_SYNC_HOURS=0). Use the button to sync."
          : !refexone.configured
            ? `Automatic sync runs ${every} once the token is set.`
            : `Automatic sync runs ${every}${schedule.nextAt ? `; next around ${when(schedule.nextAt)}` : ""}. The button syncs right away.`}
      </p>
      <div className="refex-sync-stats">
        <div>
          <span>Last sync</span>
          <b>{last ? last.at.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "Never"}</b>
          <small>{last ? `by ${last.by}` : "Run the first sync below"}</small>
        </div>
        <div>
          <span>In Refex One</span>
          <b>{last?.summary?.total ?? "—"}</b>
          <small>{last?.summary ? `${last.summary.created} added last time` : "people in the directory"}</small>
        </div>
        <div>
          <span>Updated last time</span>
          <b>{last?.summary ? last.summary.renamed + last.summary.deactivated : "—"}</b>
          <small>
            {last?.summary
              ? `${last.summary.renamed} renamed · ${last.summary.phones ?? 0} mobiles · ${last.summary.deactivated} switched off`
              : "names, mobiles and status"}
          </small>
        </div>
        <a href="#people" className={waiting ? "warn" : ""}>
          <span>Waiting for access</span>
          <b>{waiting}</b>
          <small>{waiting ? "Allow them in People below" : "Nobody waiting"}</small>
        </a>
      </div>
      <form action={run("sync-refexone-users")} className="actions">
        <SyncButton />
      </form>
    </section>
  );
}

/** The people list with a search and an access filter, since a synced directory is long. */
async function loginAs(user: PublicUser) {
  if (!window.confirm(`Sign in as ${user.name}? You will leave Administration and see the app as this person.`)) return;
  const body = new FormData();
  body.set("userId", user.id);
  try {
    await apiPost("/auth/login-as", body);
  } catch (error) {
    window.alert(error instanceof ApiError ? error.message : "Could not sign in as this person.");
    return;
  }
  window.location.assign("/");
}

function PeopleTable({ users, run }: { users: PublicUser[]; run: Run }) {
  const [query, setQuery] = useState("");
  const [show, setShow] = useState<"all" | "allowed" | "waiting">("all");
  const needle = query.trim().toLowerCase();
  const rows = users.filter((user) => {
    if (show === "allowed" && !user.active) return false;
    if (show === "waiting" && user.active) return false;
    return !needle || `${user.name} ${user.email} ${ROLES[user.role] ?? ""}`.toLowerCase().includes(needle);
  });
  const shown = rows.slice(0, 200);
  return (
    <>
      <div className="people-tools">
        <input type="search" placeholder="Search by name, email or role" value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Search people" />
        <div className="seg">
          {(
            [
              ["all", `All ${users.length}`],
              ["allowed", `Can sign in ${users.filter((user) => user.active).length}`],
              ["waiting", `Waiting ${users.filter((user) => !user.active).length}`],
            ] as const
          ).map(([key, label]) => (
            <button key={key} type="button" className={show === key ? "is-on" : ""} onClick={() => setShow(key)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="table-wrap flat">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Sign-in and role</th>
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 ? (
              <tr>
                <td colSpan={3} className="muted">
                  Nobody matches.
                </td>
              </tr>
            ) : null}
            {shown.map((user) => (
              <tr key={user.id}>
                <td>
                  {user.name}
                  {user.active ? null : <div className="reg-meta">Waiting for access</div>}
                </td>
                <td>{user.email}</td>
                <td>
                  <form action={run("update-user-access")} className="user-access">
                    <input type="hidden" name="userId" value={user.id} />
                    <label className="check">
                      <input type="checkbox" name="allow" value="yes" defaultChecked={user.active} />
                      Can sign in
                    </label>
                    <input
                      name="phone"
                      type="tel"
                      inputMode="tel"
                      defaultValue={user.phone ?? ""}
                      placeholder="Mobile for WhatsApp"
                      aria-label={`${user.name} mobile for WhatsApp`}
                      className="user-phone"
                    />
                    <select name="role" defaultValue={ROLES[user.role] ? user.role : ""}>
                      <option value="">Choose a role</option>
                      {Object.entries(ROLES).map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                    <button className="btn" type="submit">
                      Save
                    </button>
                    <button className="btn ghost" type="button" disabled={!user.active} title={user.active ? `Sign in as ${user.name}` : "Allow sign-in first"} onClick={() => void loginAs(user)}>
                      Login
                    </button>
                  </form>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > shown.length ? <p className="muted">Showing the first {shown.length} of {rows.length}. Search to narrow the list.</p> : null}
    </>
  );
}

function CopyValue({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="sso-copy">
      <code>{value}</code>
      <button
        type="button"
        className="btn ghost"
        onClick={() => {
          void navigator.clipboard?.writeText(value).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          });
        }}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </span>
  );
}

/** Refex One single sign-on: what is configured, what is missing, and what to register in Refex One. */
function RefexOneSsoPanel({ sso }: { sso: Data["sso"] }) {
  const soon = sso.cert && !sso.cert.expired && sso.cert.validTo.getTime() - Date.now() < 30 * 864e5;
  return (
    <section className="panel stack refex-sync">
      <header className="refex-sync-head">
        <div>
          <h2>Refex One sign-in</h2>
          <p className="muted">
            People sign in with their Refex One account, as in the P2P app. Every sign-in is checked against Refex One&apos;s signing certificate, so a
            response that Refex One did not sign is refused. People new to this app wait for access in People below.
          </p>
        </div>
        <span className={`pill ${sso.ready ? "good" : "warn"}`}>{sso.ready ? "Ready" : "Not ready"}</span>
      </header>
      {sso.missing.length ? (
        <p className="banner warn">
          Still needed: {sso.missing.join(", ")}. The certificate is in the Coal &amp; Ash SAML app&apos;s settings in Refex One. Restart or redeploy after
          adding it.
        </p>
      ) : null}
      {sso.cert?.expired ? <p className="banner bad">The Refex One certificate expired on {sso.cert.validTo.toLocaleDateString("en-IN", { dateStyle: "medium" })}. Sign-in will fail until it is replaced.</p> : null}
      {soon ? <p className="banner warn">The Refex One certificate expires on {sso.cert!.validTo.toLocaleDateString("en-IN", { dateStyle: "medium" })}. Get the new one from Refex One before then.</p> : null}
      <dl className="sso-grid">
        <dt>Sign-in address</dt>
        <dd>{sso.ssoUrl ? <code>{sso.ssoUrl}</code> : <span className="muted">Not set</span>}</dd>
        <dt>Signing certificate</dt>
        <dd>
          {sso.cert ? `${sso.cert.subject} · valid until ${sso.cert.validTo.toLocaleDateString("en-IN", { dateStyle: "medium" })}` : null}
          {!sso.cert && sso.fingerprint ? "Pinned by SHA-256 fingerprint. The certificate Refex One sends must match it, and the signature is checked with it." : null}
          {!sso.cert && !sso.fingerprint ? <span className="muted">Not set</span> : null}
          {sso.fingerprint ? (
            <div>
              <code className="sso-print">{sso.fingerprint}</code>
            </div>
          ) : null}
        </dd>
      </dl>
      <h3>Enter these in the Refex One SAML app for Coal &amp; Ash</h3>
      <dl className="sso-grid">
        <dt>Entity ID / Audience</dt>
        <dd>
          <CopyValue value={sso.register.entityId} />
        </dd>
        <dt>ACS (reply) URL</dt>
        <dd>
          <CopyValue value={sso.register.acsUrl} />
        </dd>
        <dt>Home / launch URL</dt>
        <dd>
          <CopyValue value={sso.register.launchUrl} />
        </dd>
        <dt>Name ID format</dt>
        <dd>{sso.register.nameIdFormat}</dd>
      </dl>
      <p className="muted">
        These are set in the code for the Cloud Run service registered in Refex One, so they stay the same wherever Administration is opened. Refex One sends
        people back to that Cloud Run address after sign-in.
      </p>
      {sso.ready ? (
        <div className="actions">
          <a className="btn ghost" href="/auth/refexone/launch" target="_blank" rel="noreferrer">
            Try Refex One sign-in
          </a>
        </div>
      ) : null}
    </section>
  );
}

type ReportPreview = {
  subject: string;
  html: string;
  defaultTo: string;
  stats: { total: number; active: number; newToday: number; stepsToday: number; bidsToday: number; overdue: number; closing: number };
};

/** One button that emails today's full report, like P2P's activity report. */
function TodayReportPanel() {
  const [to, setTo] = useState("");
  const [preview, setPreview] = useState<ReportPreview | null>(null);
  const [showing, setShowing] = useState(false);
  const [busy, setBusy] = useState<"" | "preview" | "send">("");
  const [result, setResult] = useState<{ ok?: string; error?: string } | null>(null);

  const load = async () => {
    const data = await apiGet<ReportPreview>("/reports/today");
    setPreview(data);
    setTo((current) => current || data.defaultTo);
    return data;
  };
  const togglePreview = async () => {
    if (showing) {
      setShowing(false);
      return;
    }
    setBusy("preview");
    try {
      await load();
      setShowing(true);
    } catch (error) {
      setResult({ error: error instanceof Error ? error.message : "The report could not be built." });
    } finally {
      setBusy("");
    }
  };
  const send = async () => {
    setBusy("send");
    setResult(null);
    const form = new FormData();
    form.set("to", to || preview?.defaultTo || "sathishkumar.r@refex.co.in");
    const answer = await postAction("send-today-report", form);
    setBusy("");
    setResult(answer?.error ? { error: answer.error } : { ok: answer?.ok ?? "Report sent." });
  };

  return (
    <section className="panel stack report-panel">
      <header className="refex-sync-head">
        <div>
          <h2>Today&apos;s report</h2>
          <p className="muted">
            Emails the full detail for today: figures, every step that moved, new tenders, bids closing in 7 days, overdue tasks, open work by person, the
            pipeline by stage and today&apos;s email, with every tender attached as a sheet that opens in Excel.
          </p>
        </div>
        {preview ? (
          <span className="pill info">
            {preview.stats.stepsToday} steps · {preview.stats.newToday} new today
          </span>
        ) : null}
      </header>
      <div className="report-send">
        <label>
          Send to
          <input
            type="text"
            value={to}
            placeholder="sathishkumar.r@refex.co.in"
            onChange={(event) => setTo(event.target.value)}
            aria-label="Report recipients, separated by commas"
          />
        </label>
        <button type="button" className="btn ghost" onClick={() => void togglePreview()} disabled={busy !== ""}>
          {busy === "preview" ? "Building…" : showing ? "Hide preview" : "Preview report"}
        </button>
        <button type="button" className="btn" onClick={() => void send()} disabled={busy !== ""}>
          {busy === "send" ? "Sending…" : "Send today's report"}
        </button>
      </div>
      {result?.ok ? <p className="banner good">{result.ok}</p> : null}
      {result?.error ? <p className="banner bad">{result.error}</p> : null}
      {showing && preview ? <iframe className="mail-preview report-preview" title={preview.subject} srcDoc={preview.html} sandbox="" /> : null}
    </section>
  );
}

/** Non-expiring Bearer tokens so another app can call GET/POST APIs. The secret is shown once. */
function ApiTokensPanel({ tokens, users, reload }: { tokens: ApiTokenRow[]; users: PublicUser[]; reload: () => void }) {
  const [name, setName] = useState("");
  const [userId, setUserId] = useState("");
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<string>("");
  const [note, setNote] = useState<{ ok?: string; error?: string } | null>(null);
  const active = users.filter((user) => user.active);
  const docsHref = `${window.location.origin}/api/docs`;

  async function create(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setNote(null);
    setFresh("");
    try {
      const form = new FormData();
      form.set("name", name.trim());
      if (userId) form.set("userId", userId);
      const result = await postAction("create-api-token", form);
      if (result?.error) setNote({ error: result.error });
      else {
        setNote({ ok: result?.ok });
        if (result?.apiToken) setFresh(result.apiToken);
        setName("");
        reload();
      }
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string, label: string) {
    if (!window.confirm(`Revoke “${label}”? Apps using it will get 401 until you create a new token.`)) return;
    setBusy(true);
    setNote(null);
    try {
      const form = new FormData();
      form.set("id", id);
      const result = await postAction("revoke-api-token", form);
      setNote(result?.error ? { error: result.error } : { ok: result?.ok });
      reload();
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel stack" id="api-tokens">
      <h2>API tokens</h2>
      <p className="muted">
        Create a non-expiring token for another app. Send it as <code>Authorization: Bearer …</code> on GET and POST calls (tenders, documents, create-tender).
        Open the <a href={docsHref} target="_blank" rel="noreferrer">Swagger docs</a> to try the same APIs. The full token is shown only once when you create it.
      </p>
      <form className="form-grid" onSubmit={(event) => void create(event)}>
        <label>
          Name
          <input value={name} onChange={(event) => setName(event.target.value)} required placeholder="Partner app" minLength={2} />
        </label>
        <label>
          Acts as
          <select value={userId} onChange={(event) => setUserId(event.target.value)}>
            <option value="">Me (system administrator)</option>
            {active.map((user) => (
              <option key={user.id} value={user.id}>
                {user.name} · {user.role}
              </option>
            ))}
          </select>
        </label>
        <button className="btn" type="submit" disabled={busy || name.trim().length < 2}>
          {busy ? "Creating…" : "Create token"}
        </button>
      </form>
      {note?.ok ? <p className="banner good">{note.ok}</p> : null}
      {note?.error ? <p className="banner bad">{note.error}</p> : null}
      {fresh ? (
        <div className="stack">
          <p className="banner good">Copy this token now. It cannot be shown again.</p>
          <label>
            Token
            <textarea readOnly rows={3} value={fresh} onFocus={(event) => event.currentTarget.select()} />
          </label>
          <button
            type="button"
            className="btn ghost"
            onClick={() => {
              void navigator.clipboard.writeText(fresh);
              setNote({ ok: "Token copied." });
            }}
          >
            Copy token
          </button>
        </div>
      ) : null}
      <div className="table-wrap flat">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Prefix</th>
              <th>Acts as</th>
              <th>Last used</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {tokens.length === 0 ? (
              <tr>
                <td colSpan={6} className="empty">
                  No API tokens yet.
                </td>
              </tr>
            ) : null}
            {tokens.map((row) => (
              <tr key={row.id}>
                <td>{row.name}</td>
                <td>
                  <code>{row.prefix}…</code>
                </td>
                <td>
                  {row.userName}
                  {row.userEmail ? <small className="muted"> · {row.userEmail}</small> : null}
                </td>
                <td>{row.lastUsedAt ? new Date(row.lastUsedAt).toLocaleString() : "Never"}</td>
                <td>{row.revokedAt ? <span className="pill bad">Revoked</span> : <span className="pill good">Active</span>}</td>
                <td>
                  {!row.revokedAt ? (
                    <button type="button" className="btn ghost" disabled={busy} onClick={() => void revoke(row.id, row.name)}>
                      Revoke
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

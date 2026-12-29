import { useActionState, useEffect, useRef, useState, type ReactNode } from "react";
import { taskAction } from "@client/api/actions";
import type { ActionState } from "@client/api/action-state";
import { confetti, fxToast } from "./fx";
import { inr } from "@client/utils/money";

/** Facts about the tender that task forms show so people can act without leaving the card. */
export type TaskContext = {
  deadline: string | null;
  deadlineText: string;
  client: string;
  location: string;
  estimatedText: string;
  estimatedValue: number | null;
  emdFee: string;
  /** Raw rupees behind emdFee, for amount inputs. */
  emdFeeValue: number | null;
  emdTypeText: string;
  workDescription: string;
  scope: string;
  pqTechnical: string;
  pqFinancial: string;
  contractPeriod: string;
  portalRef: string;
  noticeId: string | null;
  finalCostingValue: number | null;
  emdEvidenceId: string | null;
  emdDocuments: { id: string; name: string }[];
  attention: number;
  costings: { stage: string; label: string; amountText: string; assumptions: string; documentId: string; fileName: string; by: string; when: string }[];
};

const SUCCESS: Record<string, { message: string; celebrate?: boolean }> = {
  validate: { message: "Sent for relevance review. The reviewers have been notified." },
  "approve-relevance": { message: "Tender approved. Costing and EMD started; Sales person assigned.", celebrate: true },
  "reject-relevance": { message: "Tender rejected and closed. The reason is in the history." },
  "cost-complete": { message: "Costing step completed and handed to the next owner." },
  "send-back": { message: "Sent back with your remark. The previous owner has been emailed." },
  "admin-send-back": { message: "Tender sent back to the chosen step. Its owner has been emailed." },
  "cost-return": { message: "Returned for revision with your note." },
  "dept-approve": { message: "Final costing approved.", celebrate: true },
  "dept-return": { message: "Costing returned for revision." },
  "dept-reject": { message: "Final costing rejected. A business decision task was created." },
  "emd-save": { message: "EMD progress saved. Amount, stamp and files are stored." },
  "remove-emd-doc": { message: "File removed." },
  "emd-complete": { message: "EMD document saved. This step has moved on.", celebrate: true },
  "bg-request": { message: "BG letter details saved. Open the letter to print or download it." },
  "emd-clarify": { message: "Letter details and documents saved. The EMD task was created." },
  bid: { message: "Bid submission recorded.", celebrate: true },
  "deadline-participated": { message: "Participated — steps reopened. Each owner can upload on their step.", celebrate: true },
  "deadline-reparticipated": { message: "Re-participated — steps reopened. Each owner can upload on their step.", celebrate: true },
  "step-upload": { message: "Step document uploaded." },
  "deadline-not-participated": { message: "Not participated — this tender’s steps are closed." },
  exception: { message: "Exception closed." },
  "assign-submitter": { message: "Bid submitter assigned." },
  "assign-task": { message: "Assigned with your remark. That person has been emailed." },
  "set-sales-owner": { message: "Sales person updated." },
  "edit-costing": { message: "Costing value updated." },
  "admin-edit": { message: "Step updated." },
  close: { message: "Tender closed without bidding." },
  outcome: { message: "Outcome recorded." },
  "add-docs": { message: "Documents uploaded." },
  "remove-doc": { message: "Document deleted." },
};

/** Form bound to the task action; shows a toast (and confetti for approvals) when it succeeds. */
export function BoundForm({ children, className = "form-grid" }: { children: ReactNode; className?: string }) {
  const formRef = useRef<HTMLFormElement>(null);
  const [state, action] = useActionState(async (previous: ActionState, formData: FormData) => {
    const result = await taskAction(previous, formData);
    if (result?.ok) {
      const done = SUCCESS[String(formData.get("intent") || "")] ?? { message: "Saved." };
      fxToast(done.message);
      if (done.celebrate && formRef.current?.isConnected) confetti(formRef.current, 50);
    } else if (result?.error) {
      fxToast("That didn't go through. See the message on the card.", "error");
    }
    return result;
  }, null as ActionState);
  return (
    <form ref={formRef} action={action} className={className}>
      {state?.error ? <p className="banner bad wide">{state.error}</p> : null}
      {children}
    </form>
  );
}

/** File input with a friendly drop area. Chosen files stay listed, and each one can be removed before saving. */
export function FilePick({
  name,
  label,
  hint,
  required = false,
  multiple = false,
  accept = ".pdf,.doc,.docx,.xlsx,.xls,.txt,.png,.jpg,.jpeg,.webp,.tif,.tiff",
  onPicked,
}: {
  name: string;
  label: string;
  hint?: string;
  required?: boolean;
  multiple?: boolean;
  /** File types offered by the picker; pass "" for any file. */
  accept?: string;
  onPicked?: (names: string[]) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [over, setOver] = useState(false);
  const apply = (next: File[]) => {
    setFiles(next);
    const input = inputRef.current;
    if (input) {
      const data = new DataTransfer();
      for (const file of next) data.items.add(file);
      input.files = data.files;
    }
    onPicked?.(next.map((file) => file.name));
  };
  const add = (list: FileList | null) => {
    const picked = [...(list ?? [])];
    if (inputRef.current) inputRef.current.value = "";
    if (!picked.length) return;
    const same = (file: File, other: File) => file.name === other.name && file.size === other.size && file.lastModified === other.lastModified;
    apply(multiple ? [...files, ...picked.filter((file) => !files.some((have) => same(have, file)))] : picked.slice(0, 1));
  };
  return (
    <div className="filepick-wrap wide">
      <label
        className={`filepick ${files.length ? "has-file" : ""} ${over ? "over" : ""}`}
        onDragOver={() => setOver(true)}
        onDragLeave={() => setOver(false)}
        onDrop={() => setOver(false)}
      >
        <span className="filepick-icon" aria-hidden>
          {files.length ? "✓" : "⇪"}
        </span>
        <span className="filepick-copy">
          <strong>{files.length ? `${files.length} file${files.length === 1 ? "" : "s"} ready` : label}</strong>
          <small>{files.length ? (multiple ? "Choose more, or remove one below" : "Remove it below, or choose a different file") : hint ?? (accept ? "Click to choose, or drop a file here. Word, Excel, PDF, image or text. Excel files are visible only to the Group CEO." : "Click to choose, or drop a file here. Any file, up to 20 MB.")}</small>
        </span>
        <input
          ref={inputRef}
          name={name}
          type="file"
          multiple={multiple}
          required={required && files.length === 0}
          accept={accept || undefined}
          onChange={(event) => add(event.target.files)}
        />
      </label>
      {files.length ? (
        <ul className="filepick-list">
          {files.map((file, index) => (
            <li key={`${file.name}-${file.size}-${file.lastModified}`}>
              <span>{file.name}</span>
              <button type="button" onClick={() => apply(files.filter((_, at) => at !== index))}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export type Choice = { value: string; title: string; detail: string; tone: "good" | "warn" | "bad" | "info"; icon: string };

/** Large radio cards for a decision. */
export function DecisionCards({ name, choices, value, onChange }: { name: string; choices: Choice[]; value: string; onChange: (value: string) => void }) {
  return (
    <div className="decision wide" role="radiogroup">
      {choices.map((choice) => (
        <label key={choice.value} className={`decision-card ${choice.tone} ${value === choice.value ? "on" : ""}`}>
          <input type="radio" name={name} value={choice.value} checked={value === choice.value} onChange={() => onChange(choice.value)} />
          <span className="decision-icon" aria-hidden>
            {choice.icon}
          </span>
          <span className="decision-copy">
            <strong>{choice.title}</strong>
            <small>{choice.detail}</small>
          </span>
        </label>
      ))}
    </div>
  );
}

/** One-click phrases that fill a comment box. */
export function ReasonChips({ reasons, onPick }: { reasons: string[]; onPick: (reason: string) => void }) {
  return (
    <div className="reason-chips wide">
      {reasons.map((reason) => (
        <button key={reason} type="button" className="reason-chip" onClick={() => onPick(reason)}>
          + {reason}
        </button>
      ))}
    </div>
  );
}

function timeLeft(deadline: string | null, now: number) {
  if (!deadline) return "Deadline not confirmed";
  const hours = (new Date(deadline).getTime() - now) / 36e5;
  if (hours <= 0) return "Deadline has passed";
  if (hours < 48) return `${Math.floor(hours)} h ${Math.floor((hours % 1) * 60)} min left`;
  return `${Math.floor(hours / 24)} days ${Math.floor(hours % 24)} h left`;
}

/** "3 days 4 h left", refreshed every minute; filled in after mount so server and browser render the same HTML. */
export function TimeLeft({ deadline }: { deadline: string | null }) {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);
  if (now == null) return <span className="time-left">…</span>;
  const hours = deadline ? (new Date(deadline).getTime() - now) / 36e5 : null;
  return <span className={`time-left ${hours != null && hours < 72 ? "urgent" : ""}`}>{timeLeft(deadline, now)}</span>;
}

/** True once the browser clock is known, for checks that compare against "now". */
export function useNow() {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
  }, []);
  return now;
}

const RUPEES = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });

/** "9.72 crore" / "48 lakh" so a mistyped number of zeros is obvious. */
function inWords(amount: number) {
  if (amount >= 1e7) return `${+(amount / 1e7).toFixed(2)} crore`;
  if (amount >= 1e5) return `${+(amount / 1e5).toFixed(2)} lakh`;
  if (amount >= 1e3) return `${+(amount / 1e3).toFixed(1)} thousand`;
  return "";
}

/** Rupee amount box with a live formatted preview underneath. */
export function AmountInput({
  name,
  label,
  required = false,
  defaultValue = "",
  onValue,
}: {
  name: string;
  label: string;
  required?: boolean;
  defaultValue?: string;
  onValue?: (raw: string) => void;
}) {
  const [raw, setRaw] = useState(defaultValue);
  const amount = Number(raw.replace(/,/g, ""));
  const valid = raw.trim() !== "" && Number.isFinite(amount);
  return (
    <label>
      {label}
      <input name={name} inputMode="decimal" value={raw} onChange={(event) => {
          setRaw(event.target.value);
          onValue?.(event.target.value);
        }}
        placeholder="Digits only, e.g. 97200000" required={required} />
      {raw.trim() ? (
        valid ? (
          <small className="amount-preview">
            = {inr(amount)}{amount >= 1e5 ? ` (${RUPEES.format(amount)})` : ""}
            {inWords(amount) ? ` · ${inWords(amount)}` : ""}
          </small>
        ) : (
          <small className="text-bad">Use digits only, without “crore” or “lakh”.</small>
        )
      ) : null}
    </label>
  );
}

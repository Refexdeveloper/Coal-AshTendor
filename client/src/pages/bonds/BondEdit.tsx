import { useActionState, useState } from "react";
import { addBondAction, updateBondAction } from "@client/api/actions";
import type { ActionState } from "@client/api/action-state";
import { Submit } from "@client/components/base/submit";
import type { SuretyBond } from "@client/lib/types";
import { bondFigures } from "./Bonds";
import { BondDocUploader, bondDocLabel, bondDocUrl, type BondDocument } from "./BondDocuments";

const dateValue = (value: Date | string | null) => {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};
const numValue = (value: number | null) => (value == null || Number.isNaN(value) ? "" : String(value));

/** UI type for the form: APBG is PERFORMANCE + usedFor APS. */
export function bondFormType(bond: Pick<SuretyBond, "kind" | "usedFor">) {
  if (bond.kind === "EMD") return "EMD";
  if (bond.usedFor === "APS") return "APBG";
  return "PBG";
}

const TEXT: [keyof SuretyBond, string][] = [
  ["bondNumber", "Bond number"],
  ["customer", "Customer"],
  ["plant", "Plant"],
  ["state", "State"],
  ["line", "Business line"],
  ["tenderRef", "Tender reference"],
  ["insurer", "Insurer"],
  ["broker", "Broker"],
  ["mode", "Mode"],
  ["transferType", "Type of transfer"],
  ["status", "Tender status"],
  ["usedFor", "Used for"],
];
const MONEY: [keyof SuretyBond, string][] = [
  ["amount", "Amount"],
  ["onlineAmount", "Online amount"],
  ["isbAmount", "ISB amount"],
  ["premium", "Premium"],
  ["premiumPercent", "Premium %"],
  ["stampDuty", "Stamp duty"],
  ["pendingAmount", "Pending amount"],
];
const DATES: [keyof SuretyBond, string][] = [
  ["issueDate", "Issue date"],
  ["startDate", "Start date"],
  ["expiryDate", "Expiry date"],
  ["claimExpiryDate", "Claim expiry"],
  ["ext1IssueDate", "Extension 1 issue"],
  ["ext1StartDate", "Extension 1 start"],
  ["ext1ExpiryDate", "Extension 1 expiry"],
  ["ext1ClaimDate", "Extension 1 claim"],
  ["ext2Date", "Extension 2 expiry"],
  ["ext2ClaimDate", "Extension 2 claim"],
];

function TypeSelect({ defaultValue }: { defaultValue: string }) {
  const [type, setType] = useState(defaultValue === "EMD" || defaultValue === "APBG" || defaultValue === "PBG" ? defaultValue : defaultValue === "PERFORMANCE" ? "PBG" : "PBG");
  return (
    <>
      <label>
        Type
        <select name="kind" value={type} onChange={(event) => setType(event.target.value)}>
          <option value="EMD">EMD</option>
          <option value="PBG">PBG</option>
          <option value="APBG">APBG</option>
        </select>
      </label>
      {type === "APBG" ? <input type="hidden" name="usedFor" value="APS" /> : null}
      {type === "PBG" ? <input type="hidden" name="usedFor" value="PS" /> : null}
    </>
  );
}

/** Every stored field of one surety bond, so an edit can change any of them. Upload ISB copies here too. */
export function BondEditForm({
  bond,
  documents = [],
  canUpload = false,
  onDone,
  onDocumentsChange,
}: {
  bond: SuretyBond;
  documents?: BondDocument[];
  canUpload?: boolean;
  onDone: () => void;
  onDocumentsChange?: () => void;
}) {
  const [state, action] = useActionState(async (previous: ActionState, formData: FormData) => {
    const result = await updateBondAction(previous, formData);
    if (result?.ok) onDone();
    return result;
  }, null as ActionState);
  const shown = bondFigures(bond);
  const formType = bondFormType(bond);
  const textFields = TEXT.filter(([key]) => {
    if (key === "usedFor" && (formType === "PBG" || formType === "APBG")) return false;
    return true;
  });
  return (
    <div className="bond-edit stack">
      <form action={action} className="form-grid bg-add">
        <input type="hidden" name="id" value={bond.id} />
        <TypeSelect defaultValue={formType} />
        <label>
          Serial number
          <input name="serialNo" inputMode="numeric" defaultValue={numValue(bond.serialNo)} />
        </label>
        {textFields.map(([key, label]) => (
          <label key={key} className={key === "tenderRef" ? "wide" : undefined}>
            {label}
            <input name={key} defaultValue={String(bond[key] ?? "")} />
          </label>
        ))}
        <label className="wide">
          Tender details
          <textarea name="tenderDetails" rows={3} defaultValue={bond.tenderDetails} />
        </label>
        {MONEY.map(([key, label]) => (
          <label key={key}>
            {label}
            <input name={key} inputMode="decimal" defaultValue={numValue(key === "pendingAmount" ? shown.pending : (bond[key] as number | null))} />
          </label>
        ))}
        <label>
          Days
          <input name="bondDays" inputMode="numeric" defaultValue={numValue(shown.days)} />
        </label>
        {DATES.map(([key, label]) => (
          <label key={key}>
            {label}
            <input name={key} type="date" defaultValue={dateValue(bond[key] as Date | null)} />
          </label>
        ))}
        {state?.error ? <p className="banner bad wide">{state.error}</p> : null}
        <div className="actions wide">
          <Submit>Save ISB</Submit>
        </div>
      </form>

      <section className="panel bond-edit-docs" id="edit-documents">
        <header className="panel-head">
          <div>
            <h2>Upload documents</h2>
            <p className="muted">
              ISB copies for {bond.bondNumber || "this bond"}
              {documents.length ? ` · ${documents.length} on file` : " · none uploaded yet"}
            </p>
          </div>
        </header>
        {canUpload ? (
          <BondDocUploader bondId={bond.id} bondNumber={bond.bondNumber} onDone={() => onDocumentsChange?.()} />
        ) : (
          <p className="muted">You can view copies below. Only Accounts, ISB owners, coordinators, the Department Head or an administrator can upload.</p>
        )}
        {documents.length ? (
          <ul className="bond-edit-doc-list">
            {documents.map((doc) => (
              <li key={doc.id}>
                <span>
                  <strong>{bondDocLabel(doc)}</strong>
                  <small>{doc.fileName}</small>
                </span>
                <a href={bondDocUrl(doc.id)} target="_blank" rel="noreferrer">
                  Open
                </a>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    </div>
  );
}

/** Add a new EMD, PBG or APBG ISB, with optional scanned copies. */
export function AddBondForm({ defaultType = "PBG", onDone }: { defaultType?: string; onDone: () => void }) {
  const start = defaultType === "APBG" || defaultType === "EMD" ? defaultType : "PBG";
  const [state, action] = useActionState(async (previous: ActionState, formData: FormData) => {
    const result = await addBondAction(previous, formData);
    if (result?.ok) onDone();
    return result;
  }, null as ActionState);
  return (
    <section className="dk-panel bond-edit" id="add-isb">
      <header className="dk-panel-head">
        <div>
          <h2>Add ISB</h2>
          <p className="muted">Enter the bond details and upload the scanned copies.</p>
        </div>
      </header>
      <form action={action} className="form-grid bg-add">
        <TypeSelect defaultValue={start} />
        <label>
          Serial number
          <input name="serialNo" inputMode="numeric" placeholder="Optional" />
        </label>
        <label>
          Bond number
          <input name="bondNumber" required placeholder="12-6621-0011686112-00" />
        </label>
        <label>
          Customer
          <input name="customer" />
        </label>
        <label>
          Plant
          <input name="plant" />
        </label>
        <label>
          State
          <input name="state" />
        </label>
        <label>
          Business line
          <input name="line" placeholder="COAL or ASH" />
        </label>
        <label className="wide">
          Tender reference
          <input name="tenderRef" />
        </label>
        <label>
          Insurer
          <input name="insurer" />
        </label>
        <label>
          Broker
          <input name="broker" />
        </label>
        <label className="wide">
          Tender details
          <textarea name="tenderDetails" rows={3} />
        </label>
        <label>
          Amount
          <input name="amount" inputMode="decimal" />
        </label>
        <label>
          Premium
          <input name="premium" inputMode="decimal" />
        </label>
        <label>
          Premium %
          <input name="premiumPercent" inputMode="decimal" />
        </label>
        <label>
          Stamp duty
          <input name="stampDuty" inputMode="decimal" />
        </label>
        <label>
          Issue date
          <input name="issueDate" type="date" />
        </label>
        <label>
          Start date
          <input name="startDate" type="date" />
        </label>
        <label>
          Expiry date
          <input name="expiryDate" type="date" />
        </label>
        <label>
          Claim expiry
          <input name="claimExpiryDate" type="date" />
        </label>
        <label className="wide">
          Documents
          <input name="files" type="file" multiple accept=".pdf,.png,.jpg,.jpeg,.tif,.tiff,.webp" />
        </label>
        {state?.error ? <p className="banner bad wide">{state.error}</p> : null}
        {state?.ok ? <p className="banner good wide">{state.ok}</p> : null}
        <div className="actions wide">
          <Submit>Add ISB</Submit>
        </div>
      </form>
    </section>
  );
}

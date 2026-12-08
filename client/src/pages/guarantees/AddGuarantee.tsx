import { useActionState, useEffect, useState } from "react";
import { addGuaranteeAction, updateGuaranteeAction } from "@client/api/actions";
import type { ActionState } from "@client/api/action-state";
import { Submit } from "@client/components/base/submit";
import type { BankGuarantee, BgAmendment, BgClosure } from "@client/lib/types";
import { Icon } from "@client/pages/executive/ExecutiveView";
import { bankSelectOptions, canonicalBank } from "./banks";

/** A blank amendment row. The key only keeps React from reusing the inputs after one is removed. */
let nextRow = 1;

type AmendDraft = {
  key: number;
  no: string;
  amount: string;
  charges: string;
  chargesPercent: string;
  stamp: string;
  date: string;
  expiry: string;
  claim: string;
};

const blankAmend = (): AmendDraft => ({ key: nextRow++, no: "", amount: "", charges: "", chargesPercent: "", stamp: "", date: "", expiry: "", claim: "" });

/** Noon-UTC dates from the register become the calendar day the date input expects. */
function dateInput(value: Date | string | null | undefined) {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 10);
}

function statusValue(guarantee?: BankGuarantee) {
  const saved = guarantee?.bgStatus;
  if (saved === "LIVE" || saved === "EXPIRE" || saved === "CLOSED" || saved === "CLAIMED") return saved;
  // The latest amendment's expiry counts, not the issuance's.
  let latest: Date | string | null | undefined = guarantee?.expiryDate;
  try {
    const list = JSON.parse(guarantee?.amendments || "[]") as BgAmendment[];
    const last = [...list].sort((a, b) => a.no - b.no).filter((item) => item.expiry).pop();
    if (last?.expiry) latest = last.expiry;
  } catch {
    /* keep the issuance expiry */
  }
  const expiry = latest ? new Date(latest) : null;
  if (expiry && !Number.isNaN(expiry.getTime()) && expiry.getTime() < Date.now()) return "EXPIRE";
  return "LIVE";
}

function numInput(value: number | null | undefined) {
  return value == null || Number.isNaN(value) ? "" : String(value);
}

function draftsFrom(guarantee?: BankGuarantee): AmendDraft[] {
  if (!guarantee?.amendments) return [];
  let list: BgAmendment[] = [];
  try {
    list = JSON.parse(guarantee.amendments) as BgAmendment[];
  } catch {
    return [];
  }
  return [...list]
    .sort((a, b) => a.no - b.no)
    .map((item) => ({
      key: nextRow++,
      no: String(item.no ?? ""),
      amount: numInput(item.amount),
      charges: numInput(item.charges),
      chargesPercent: numInput(item.chargesPercent),
      stamp: numInput(item.stampDuty),
      date: dateInput(item.date),
      expiry: dateInput(item.expiry),
      claim: dateInput(item.claim),
    }));
}

function closureOf(guarantee?: BankGuarantee): BgClosure | null {
  if (!guarantee?.closure) return null;
  try {
    return JSON.parse(guarantee.closure) as BgClosure;
  } catch {
    return null;
  }
}

/**
 * Enter one bank guarantee, or edit one already in the register.
 * Issuance fields, extra scans, and each amendment (kept by its existing number) are saved together.
 */
export function AddGuaranteeForm({ onDone, defaultType = "PBG", guarantee, hideEmd = false }: { onDone: () => void; defaultType?: string; guarantee?: BankGuarantee; hideEmd?: boolean }) {
  const editing = Boolean(guarantee);
  const [amendments, setAmendments] = useState<AmendDraft[]>(() => draftsFrom(guarantee));
  const saved = closureOf(guarantee);
  const [closureOpen, setClosureOpen] = useState(Boolean(saved));
  const [state, action] = useActionState(async (previous: ActionState, formData: FormData) => {
    const result = await (editing ? updateGuaranteeAction : addGuaranteeAction)(previous, formData);
    if (result?.ok) onDone();
    return result;
  }, null as ActionState);
  const known = guarantee?.bgType === "APBG" || guarantee?.bgType === "EMD" || guarantee?.bgType === "PBG";
  const type = known ? guarantee?.bgType : defaultType === "APBG" || defaultType === "EMD" ? defaultType : "PBG";
  const bankOptions = bankSelectOptions(guarantee?.bank ? [guarantee.bank] : []);
  const bankValue = canonicalBank(guarantee?.bank ?? "") || "";

  useEffect(() => {
    if (editing) document.getElementById("edit-bg")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [editing]);

  return (
    <section className="dk-panel" id={editing ? "edit-bg" : undefined}>
      <header className="dk-panel-head">
        <span className="dk-panel-icon">
          <Icon name="doc" />
        </span>
        <div>
          <h2>{editing ? "Edit bank guarantee" : "Add a bank guarantee"}</h2>
          <p>
            {editing
              ? "Change the issuance or any amendment. Leave a file empty to keep the scan already stored. Removing an amendment takes it off this guarantee."
              : "Enter the issuance, upload its document, and add each amendment with its own details and scan."}
          </p>
        </div>
      </header>
      <form action={action} className="form-grid bg-add">
        {guarantee ? <input type="hidden" name="id" value={guarantee.id} /> : null}
        <label>
          BG type
          <select name="bgType" defaultValue={type}>
            <option value="PBG">PBG</option>
            <option value="APBG">APBG</option>
            {hideEmd ? null : <option value="EMD">EMD</option>}
            {guarantee && !known && guarantee.bgType ? <option value={guarantee.bgType}>{guarantee.bgType}</option> : null}
          </select>
        </label>
        <label>
          BG number
          <input name="bgNumber" required defaultValue={guarantee?.bgNumber ?? ""} placeholder="004GT02242830012" />
        </label>
        <label>
          Issuing bank
          <select name="bank" required defaultValue={bankValue}>
            <option value="" disabled>
              Select bank
            </option>
            {bankOptions.map((bank) => (
              <option key={bank.value} value={bank.value}>
                {bank.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Beneficiary
          <input name="beneficiary" defaultValue={guarantee?.beneficiary ?? ""} placeholder="In whose favour" />
        </label>
        <label>
          Site / plant / project
          <input name="site" defaultValue={guarantee?.site ?? ""} />
        </label>
        <label>
          LOI / LOA
          <input name="loiLoa" defaultValue={guarantee?.loiLoa ?? ""} />
        </label>
        <label>
          Margin money
          <input name="marginMoney" defaultValue={guarantee?.marginMoney ?? ""} />
        </label>
        <label>
          BG amount
          <input name="amount" inputMode="decimal" defaultValue={numInput(guarantee?.amount)} placeholder="0" />
        </label>
        <label>
          Issue date
          <input name="issueDate" type="date" defaultValue={dateInput(guarantee?.issueDate)} />
        </label>
        <label>
          Expiry date
          <input name="expiryDate" type="date" defaultValue={dateInput(guarantee?.expiryDate)} />
        </label>
        <label>
          Claim date
          <input name="claimDate" type="date" defaultValue={dateInput(guarantee?.claimDate)} />
        </label>
        <label>
          Charges
          <input name="charges" inputMode="decimal" defaultValue={numInput(guarantee?.charges)} placeholder="0" />
        </label>
        <label>
          Charges %
          <input name="chargesPercent" inputMode="decimal" defaultValue={numInput(guarantee?.chargesPercent)} placeholder="0.5" />
        </label>
        <label>
          Stamp duty
          <input name="stampDuty" inputMode="decimal" defaultValue={numInput(guarantee?.stampDuty)} placeholder="0" />
        </label>
        <label className="wide">
          Details
          <input name="details" defaultValue={guarantee?.details ?? ""} />
        </label>
        <div className="wide bond-edit-docs panel" style={{ padding: "12px 14px" }}>
          <header className="panel-head" style={{ marginBottom: 8 }}>
            <div>
              <h2 style={{ fontSize: "1rem", margin: 0 }}>Upload documents</h2>
              <p className="muted" style={{ margin: "4px 0 0" }}>
                {editing ? "Add issuance scans for this guarantee (existing files stay)." : "Attach the issuance scan(s) with this guarantee."}
              </p>
            </div>
          </header>
          <label className="wide" style={{ margin: 0 }}>
            {editing ? "Add issuance documents" : "Issuance documents"}
            <input name="files" type="file" multiple accept=".pdf,.png,.jpg,.jpeg,.tif,.tiff,.webp" />
          </label>
        </div>

        <div className="wide bg-add-amendments">
          <div className="bg-add-amend-head">
            <strong>Amendments</strong>
            <button type="button" className="dk-ghost" onClick={() => setAmendments((rows) => [...rows, blankAmend()])}>
              Add amendment
            </button>
          </div>
          {amendments.length === 0 ? <p className="muted">No amendments yet. Add one if this guarantee was extended or its amount changed.</p> : null}
          {amendments.map((row, index) => (
            <fieldset key={row.key} className="bg-add-amend">
              <legend>Amendment {row.no || index + 1}</legend>
              <input type="hidden" name="amendmentNo" value={row.no} />
              <label>
                Amount
                <input name="amendmentAmount" inputMode="decimal" defaultValue={row.amount} />
              </label>
              <label>
                Charges
                <input name="amendmentCharges" inputMode="decimal" defaultValue={row.charges} />
              </label>
              <label>
                Charges %
                <input name="amendmentChargesPercent" inputMode="decimal" defaultValue={row.chargesPercent} />
              </label>
              <label>
                Stamp duty
                <input name="amendmentStamp" inputMode="decimal" defaultValue={row.stamp} />
              </label>
              <label>
                Date
                <input name="amendmentDate" type="date" defaultValue={row.date} />
              </label>
              <label>
                Expiry
                <input name="amendmentExpiry" type="date" defaultValue={row.expiry} />
              </label>
              <label>
                Claim date
                <input name="amendmentClaim" type="date" defaultValue={row.claim} />
              </label>
              <label>
                {editing ? "Add document" : "Document"}
                <input name={`amendmentFile_${index}`} type="file" accept=".pdf,.png,.jpg,.jpeg,.tif,.tiff,.webp" />
              </label>
              <button type="button" className="dk-ghost" onClick={() => setAmendments((rows) => rows.filter((item) => item.key !== row.key))}>
                Remove
              </button>
            </fieldset>
          ))}
        </div>

        <div className="wide bg-add-amendments">
          <div className="bg-add-amend-head">
            <strong>Closure</strong>
            {closureOpen ? null : (
              <button type="button" className="dk-ghost" onClick={() => setClosureOpen(true)}>
                Add closure
              </button>
            )}
          </div>
          {closureOpen ? (
            <fieldset className="bg-add-amend bg-add-closure">
              <legend>Closure</legend>
              <label>
                Status
                <select name="bgStatus" defaultValue={statusValue(guarantee)}>
                  <option value="LIVE">Live</option>
                  <option value="EXPIRE">Expired</option>
                  <option value="CLOSED">Closed</option>
                  {guarantee?.bgStatus === "CLAIMED" ? <option value="CLAIMED">Claimed</option> : null}
                </select>
              </label>
              <label>
                Closure date
                <input name="closureDate" type="date" defaultValue={dateInput(saved?.date)} />
              </label>
              <label>
                Amount
                <input name="closureAmount" inputMode="decimal" defaultValue={numInput(saved?.amount)} />
              </label>
              <label>
                Charges
                <input name="closureCharges" inputMode="decimal" defaultValue={numInput(saved?.charges)} />
              </label>
              <label>
                Charges %
                <input name="closureChargesPercent" inputMode="decimal" defaultValue={numInput(saved?.chargesPercent)} />
              </label>
              <label>
                Stamp duty
                <input name="closureStamp" inputMode="decimal" defaultValue={numInput(saved?.stampDuty)} />
              </label>
              <label>
                Remark
                <input name="closureRemark" defaultValue={saved?.remark ?? ""} placeholder="Closure letter reference, reason…" />
              </label>
              <label>
                {editing ? "Add closure document" : "Closure document"}
                <input name="closure" type="file" multiple accept=".pdf,.png,.jpg,.jpeg,.tif,.tiff,.webp,.doc,.docx" />
              </label>
              <button type="button" className="dk-ghost" onClick={() => setClosureOpen(false)}>
                Remove
              </button>
            </fieldset>
          ) : (
            <>
              <p className="muted">No closure yet. Add it when the bank releases or closes this guarantee; the status (Live, Expired, Closed) is set there.</p>
              {/* Without the closure section the status stays as it is (a new guarantee starts Live, or Expired if already past expiry). */}
              <input type="hidden" name="bgStatus" value={statusValue(guarantee)} />
              {/* Removing a saved closure clears it on save; documents already stored stay in the Documents list. */}
              {saved ? <input type="hidden" name="closureDate" value="" /> : null}
            </>
          )}
        </div>

        {state?.error ? <p className="banner bad wide">{state.error}</p> : null}
        {state?.ok ? <p className="banner good wide">{state.ok}</p> : null}
        <div className="actions wide">
          <Submit>{editing ? "Save changes" : "Save bank guarantee"}</Submit>
        </div>
      </form>
    </section>
  );
}

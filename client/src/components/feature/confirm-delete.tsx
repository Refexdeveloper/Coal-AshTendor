import { useEffect } from "react";
import { createPortal } from "react-dom";

/** In-app confirm for delete. Replaces the browser alert/confirm. */
export function ConfirmDelete({
  open,
  title,
  detail,
  busy = false,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  title: string;
  detail: string;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, busy, onCancel]);
  if (!open) return null;
  return createPortal(
    <div className="step-pop" role="presentation" onClick={() => !busy && onCancel()}>
      <div className="step-pop-card confirm-delete" role="dialog" aria-modal="true" aria-labelledby="confirm-delete-title" onClick={(event) => event.stopPropagation()}>
        <header>
          <h3 id="confirm-delete-title">{title}</h3>
          <button type="button" className="step-pop-x" onClick={onCancel} disabled={busy} aria-label="Close">
            ×
          </button>
        </header>
        <p className="muted">{detail}</p>
        <div className="step-pop-actions">
          <button type="button" className="btn ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn danger" onClick={onConfirm} disabled={busy}>
            {busy ? "Deleting…" : "Delete"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

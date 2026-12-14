import { useEffect } from "react";
import { useOverlay } from "@/lib/overlays";

/** Whether a mouse drag just selected text: its closing click is no click. */
function hasSelection(): boolean {
  const sel = window.getSelection();
  return sel !== null && !sel.isCollapsed;
}

/**
 * A question before closing, in the page (the desktop's `ask` is a plugin
 * dialog, which the Mac's window does not have). Escape or a click outside
 * cancels.
 */
export function ClientConfirm({
  title,
  message,
  confirmLabel,
  onConfirm,
  onCancel,
}: {
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  // A layer, as every dialog of the desktop: the chat below holds its keys.
  useOverlay();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm"
      onClick={() => {
        // A drag that selected the message ends in a click on the backdrop
        // (REVIEW.md « Texte sélectionnable dans un calque qui réagit au clic »).
        if (!hasSelection()) onCancel();
      }}
    >
      <div
        role="alertdialog"
        aria-label={title}
        className="chrome-surface w-[360px] rounded-lg border border-zinc-800 bg-zinc-950 p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="mb-2 text-base font-semibold tracking-tight">{title}</h2>
        <p className="mb-4 text-sm text-zinc-400">{message}</p>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded border border-zinc-800 px-3 py-1.5 text-sm text-zinc-300 hover:bg-zinc-900"
          >
            Annuler
          </button>
          <button
            type="button"
            autoFocus
            onClick={onConfirm}
            className="rounded bg-zinc-100 px-3 py-1.5 text-sm font-medium text-zinc-950"
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { RefreshCw } from "lucide-react";
import { useMenuDismiss } from "@/lib/useMenuDismiss";
import {
  busyTitle,
  updateClick,
  updateErrorText,
  updateLabel,
  updateTooltip,
  type UpdateReadyView,
} from "@/lib/updateReady";
import type { Project } from "@/types";

interface UpdateButtonProps {
  /** `useUpdateReady`'s result. */
  update: UpdateReadyView;
  projects: Project[];
  /** A busy session's row: shows its tab. */
  onActivateTab: (projectId: string, tabId: string) => void;
}

// The chat's accent (`CHAT_TOKENS.accent` / `accentInk`, chatTheme.ts), the
// orange of the mockup: Tailwind needs the classes written out.
const ORANGE_FILL = "bg-[#e2865f] text-[#1a0f0a] hover:bg-[#ea9772]";

/**
 * The sidebar's « Mettre à jour », shown once this machine has built a newer
 * Arkadia. With no session working a click restarts at once; otherwise it
 * opens the sessions a restart would cut off, to restart now or once they
 * have finished (`useUpdateReady`). While that restart waits the button counts
 * the sessions left and its popover offers « Annuler ».
 */
export function UpdateButton({
  update,
  projects,
  onActivateTab,
}: UpdateButtonProps) {
  const { ready, status, busySessions, pending, error, apply, cancel } = update;
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setAnchor(null), []);
  const busyCount = busySessions.length;
  // Nothing left to choose about: sessions all done and no restart waiting.
  const choices = busyCount > 0 || pending === "whenIdle";
  const open = ready && anchor !== null && choices;
  useMenuDismiss(open, popoverRef, buttonRef, close);
  // The popover sits where the button was at the click: a resized window
  // moves the button away from it.
  useEffect(() => {
    if (!open) return;
    window.addEventListener("resize", close);
    return () => window.removeEventListener("resize", close);
  }, [open, close]);
  useEffect(() => {
    if (!choices || !ready) setAnchor(null);
  }, [choices, ready]);

  if (!ready) return null;

  const onClick = () => {
    if (updateClick(pending, busyCount) === "restart") {
      apply(true);
      return;
    }
    setAnchor(
      open ? null : (buttonRef.current?.getBoundingClientRect() ?? null),
    );
  };
  const restarting = pending === "now";
  const projectName = (projectId: string) =>
    projects.find((p) => p.id === projectId)?.name ?? "";

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={onClick}
        disabled={restarting}
        title={updateTooltip(status.builtAt)}
        className={`flex items-center justify-center gap-1.5 rounded border border-[#e2865f] px-2 py-1.5 text-xs font-medium disabled:cursor-default disabled:opacity-70 ${ORANGE_FILL} ${
          open ? "ring-1 ring-[#f3b8a0]" : ""
        }`}
      >
        <RefreshCw size={13} className="shrink-0" />
        <span className="min-w-0 truncate">
          {updateLabel(pending, busyCount)}
        </span>
      </button>
      {error && (
        <div
          role="alert"
          className="px-1 text-[11px] leading-snug text-red-400"
        >
          {updateErrorText(error)}
        </div>
      )}
      {open &&
        anchor &&
        // Portalled to <body>: inside the sidepanel (a .chrome-surface) the
        // glass background preset would turn its fill translucent.
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={busyTitle(busyCount)}
            className="fixed z-40 rounded border border-zinc-800 bg-zinc-950 p-2 shadow-xl"
            style={{
              left: anchor.left,
              bottom: window.innerHeight - anchor.top + 4,
              width: Math.max(anchor.width, 280),
              maxHeight: Math.max(120, anchor.top - 8),
              overflowY: "auto",
            }}
          >
            <div className="mb-1.5 px-0.5 text-xs font-semibold text-zinc-100">
              {busyTitle(busyCount)}
            </div>
            <div className="flex flex-col gap-1">
              {busySessions.map((session) => (
                <button
                  key={session.paneId}
                  type="button"
                  onClick={() => {
                    onActivateTab(session.projectId, session.tabId);
                    close();
                  }}
                  className="flex items-center gap-2 rounded bg-zinc-900 px-2 py-1.5 text-left text-xs text-zinc-200 hover:bg-zinc-800"
                >
                  <span className="size-2 shrink-0 rounded-full bg-amber-500" />
                  <span className="min-w-0 flex-1 truncate">
                    {session.title}
                  </span>
                  <span className="max-w-[40%] shrink-0 truncate text-[10px] text-zinc-500">
                    {projectName(session.projectId)}
                  </span>
                </button>
              ))}
            </div>
            <div className="mt-2 flex flex-col gap-1">
              {pending !== "whenIdle" && (
                <button
                  type="button"
                  onClick={() => {
                    apply(false);
                    close();
                  }}
                  className={`rounded border border-[#e2865f] px-2 py-1.5 text-xs font-medium ${ORANGE_FILL}`}
                >
                  Redémarrer quand elles auront fini
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  apply(true);
                  close();
                }}
                className="rounded border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-200 hover:bg-zinc-900"
              >
                Redémarrer maintenant
              </button>
              {pending === "whenIdle" && (
                <button
                  type="button"
                  onClick={() => {
                    cancel();
                    close();
                  }}
                  className="rounded border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
                >
                  Annuler
                </button>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

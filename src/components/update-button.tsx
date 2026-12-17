import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { RefreshCw } from "lucide-react";
import { useMenuDismiss } from "@/lib/useMenuDismiss";
import {
  NEXT_OPENING_HINT,
  popoverMode,
  popoverTitle,
  type PopoverMode,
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
 * Arkadia. A click never restarts by itself: it opens a confirmation (Alexis,
 * 16/12/2026: a stray click closed Arkadia). With no session working it asks
 * « Redémarrer maintenant » first; otherwise it lists the sessions a restart
 * would cut off, with « À la prochaine ouverture » first (17/12/2026: nothing
 * restarts on its own). That choice keeps Arkadia open and hides the button
 * until another version is ready (`useUpdateReady`).
 */
export function UpdateButton({
  update,
  projects,
  onActivateTab,
}: UpdateButtonProps) {
  const { ready, status, busySessions, restarting, error, apply, defer } =
    update;
  // Where the button was at the click, and the popover's mode then.
  const [anchor, setAnchor] = useState<{
    rect: DOMRect;
    mode: PopoverMode;
  } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setAnchor(null), []);
  const busyCount = busySessions.length;
  const mode = popoverMode(busyCount);
  const open = ready && anchor !== null && anchor.mode === mode && !restarting;
  useMenuDismiss(open, popoverRef, buttonRef, close);
  // The popover sits where the button was at the click: a resized window
  // moves the button away from it.
  useEffect(() => {
    if (!open) return;
    window.addEventListener("resize", close);
    return () => window.removeEventListener("resize", close);
  }, [open, close]);
  // A mode change closes it: the last session ending must not turn
  // « Redémarrer maintenant » into the button under the cursor.
  useEffect(() => {
    setAnchor((a) =>
      a && (restarting || !ready || a.mode !== mode) ? null : a,
    );
  }, [restarting, ready, mode]);

  if (!ready) return null;

  const onClick = () => {
    const rect = buttonRef.current?.getBoundingClientRect();
    setAnchor(open || !rect ? null : { rect, mode });
  };
  const busy = busyCount > 0;
  const confirm = mode === "confirm";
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
        <span className="min-w-0 truncate">{updateLabel(restarting)}</span>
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
            aria-label={popoverTitle(busyCount)}
            className="fixed z-40 rounded border border-zinc-800 bg-zinc-950 p-2 shadow-xl"
            style={{
              left: anchor.rect.left,
              bottom: window.innerHeight - anchor.rect.top + 4,
              width: Math.max(anchor.rect.width, 280),
              maxHeight: Math.max(120, anchor.rect.top - 8),
              overflowY: "auto",
            }}
          >
            <div className="mb-1.5 px-0.5 text-xs font-semibold text-zinc-100">
              {popoverTitle(busyCount)}
            </div>
            <div className="mb-1 px-0.5 text-[11px] leading-snug text-zinc-400">
              {confirm
                ? "Arkadia se ferme, puis se rouvre seul."
                : NEXT_OPENING_HINT}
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
              {busy && (
                <button
                  type="button"
                  onClick={() => {
                    defer();
                    close();
                  }}
                  className={`rounded border border-[#e2865f] px-2 py-1.5 text-xs font-medium ${ORANGE_FILL}`}
                >
                  À la prochaine ouverture
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  apply();
                  close();
                }}
                className={
                  !confirm
                    ? "rounded border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-200 hover:bg-zinc-900"
                    : `rounded border border-[#e2865f] px-2 py-1.5 text-xs font-medium ${ORANGE_FILL}`
                }
              >
                Redémarrer maintenant
              </button>
              {confirm && (
                <button
                  type="button"
                  onClick={() => {
                    defer();
                    close();
                  }}
                  className="rounded border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-200 hover:bg-zinc-900"
                >
                  À la prochaine ouverture
                </button>
              )}
              <button
                type="button"
                onClick={close}
                className="rounded border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
              >
                Annuler
              </button>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

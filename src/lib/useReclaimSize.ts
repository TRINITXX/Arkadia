import { useEffect, type RefObject } from "react";
import { paneInvoke } from "@/lib/paneTransport";
import { sizeToReclaim } from "@/lib/frameStore";

/**
 * A pane's PTY is shared: a phone watching it, or the Mac's client page,
 * resizes it to its own screen. Any click or key in this window gives this
 * window's size back: to the pane under the pointer, else to the active one
 * (the prompt bar and rail type there).
 */
export function useReclaimSize(
  activePaneIdRef: RefObject<string | null | undefined>,
): void {
  useEffect(() => {
    const reclaim = (e: Event) => {
      const under =
        e.target instanceof Element
          ? e.target.closest<HTMLElement>("[data-pane-id]")?.dataset.paneId
          : undefined;
      const paneId = under ?? activePaneIdRef.current;
      const size = paneId ? sizeToReclaim(paneId) : null;
      if (paneId && size)
        void paneInvoke(paneId, "resize_terminal", {
          sessionId: paneId,
          ...size,
        }).catch(() => {});
    };
    document.addEventListener("pointerdown", reclaim, true);
    document.addEventListener("keydown", reclaim, true);
    return () => {
      document.removeEventListener("pointerdown", reclaim, true);
      document.removeEventListener("keydown", reclaim, true);
    };
  }, [activePaneIdRef]);
}

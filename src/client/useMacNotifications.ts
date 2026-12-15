import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef } from "react";
import type { ClientLink } from "@/client/clientLink";
import {
  clickedPane,
  inMacShell,
  MAC_CLICK_EVENT,
  MAC_NOTIFICATION_EVENT,
  macNotificationText,
  onMacNotification,
  parseMacNotification,
  seenPane,
  type MacShellTarget,
} from "@/client/macShell";

/** The page is what Alexis looks at: news marks nothing. */
function pageInFront(): boolean {
  return document.visibilityState === "visible" && document.hasFocus();
}

/** A shell command; a failure costs a notification, never the page. */
function callShell(cmd: string, args: Record<string, unknown>): void {
  invoke(cmd, args).catch((e: unknown) => console.warn("[arkadia]", cmd, e));
}

/**
 * In the Mac shell, pc1's notifications (`mac-notification`, sent while
 * Alexis is in front of the Mac) become the Mac's own, and the Dock badge
 * counts the panes with news since he last looked at the page. A click on
 * one shows its pane. Outside the shell, nothing.
 */
export function useMacNotifications(
  link: Pick<ClientLink, "listen">,
  showPane: (paneId: string) => boolean,
): void {
  const showPaneRef = useRef(showPane);
  useEffect(() => {
    showPaneRef.current = showPane;
  }, [showPane]);

  useEffect(() => {
    if (!inMacShell(window as unknown as MacShellTarget)) return;
    let waiting: ReadonlySet<string> = new Set();
    // The count the Dock shows; -1 until the first, so mounting clears it.
    let badge = -1;
    const setWaiting = (next: ReadonlySet<string>) => {
      waiting = next;
      if (next.size === badge) return;
      badge = next.size;
      callShell("mac_set_badge", { count: badge });
    };
    setWaiting(waiting);

    const stop = link.listen(MAC_NOTIFICATION_EVENT, (payload) => {
      const n = parseMacNotification(payload);
      if (!n) return;
      const next = onMacNotification(waiting, n, pageInFront());
      if (next.notify)
        callShell("mac_notify", {
          ...macNotificationText(n),
          paneId: n.paneId,
        });
      setWaiting(next.waiting);
    });
    const onFocus = () => setWaiting(new Set());
    // Visible behind another app is not looked at: only in front clears.
    const onVisibility = () => {
      if (pageInFront()) setWaiting(new Set());
    };
    const onClick = (e: Event) => {
      const paneId = clickedPane(e);
      if (!paneId) return;
      showPaneRef.current(paneId);
      setWaiting(seenPane(waiting, paneId));
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener(MAC_CLICK_EVENT, onClick);
    return () => {
      stop();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener(MAC_CLICK_EVENT, onClick);
    };
  }, [link]);
}

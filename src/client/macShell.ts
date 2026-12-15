/**
 * The client page inside the Mac shell (`mac/`): the shell says whether
 * Alexis is in front of the Mac, pc1 sends this page the notifications while
 * he is (src-tauri `remote::mac`), and the shell shows them and keeps the
 * Dock badge (`mac_notify`, `mac_set_badge`, native: `tauriShim.ts`).
 * Outside the shell (Safari), none of it runs.
 */

import type { ClientLink } from "@/client/clientLink";
import { formatNotifLines } from "@/lib/notifLabel";

/** Shell → page, `{ present }`: on every change and every 60 s. */
export const MAC_STATE_EVENT = "arkadia-mac-state";
/** Shell → page, `{ paneId }`: Alexis clicked a notification. */
export const MAC_CLICK_EVENT = "arkadia-mac-notification-click";
/** pc1 → page (`remote::mac::NOTIFICATION_EVENT`). */
export const MAC_NOTIFICATION_EVENT = "mac-notification";

/** The part of `window` read here. */
export interface MacShellTarget {
  __ARKADIA_MAC_SHELL__?: { version: number };
  addEventListener(type: string, listener: (e: Event) => void): void;
  /** `window` has it; a stub may not. */
  removeEventListener?(type: string, listener: (e: Event) => void): void;
}

export function inMacShell(target: { __ARKADIA_MAC_SHELL__?: unknown }) {
  return !!target.__ARKADIA_MAC_SHELL__;
}

/** A custom event's `detail[key]`, when it is of the type asked. */
function detailOf(e: Event, key: string): unknown {
  const detail = (e as CustomEvent<unknown>).detail;
  return typeof detail === "object" && detail !== null
    ? (detail as Record<string, unknown>)[key]
    : undefined;
}

/** The pane of a notification click, if the event names one. */
export function clickedPane(e: Event): string | null {
  const paneId = detailOf(e, "paneId");
  return typeof paneId === "string" && paneId ? paneId : null;
}

/**
 * Hands the shell's word on Alexis to pc1, which notifies the Mac and keeps
 * the iPhone quiet while he is there. Nothing outside the shell: the Mac's
 * notifications and the iPhone's silence come together with the app.
 */
export function watchMacPresence(
  target: MacShellTarget,
  link: Pick<ClientLink, "setPresence">,
): void {
  if (!inMacShell(target)) return;
  target.addEventListener(MAC_STATE_EVENT, (e) => {
    const present = detailOf(e, "present");
    if (typeof present === "boolean") link.setPresence(present);
  });
}

/** pc1's notification (`remote::mac::MacNotification`). */
export interface MacNotification {
  paneId: string;
  kind: string;
  /** A turn Claude restarted on its own. */
  selfWoken: boolean;
  project: string;
  tab: string;
}

export function parseMacNotification(payload: unknown): MacNotification | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.paneId !== "string" || typeof p.kind !== "string") return null;
  return {
    paneId: p.paneId,
    kind: p.kind,
    selfWoken: p.selfWoken === true,
    project: typeof p.project === "string" ? p.project : "",
    tab: typeof p.tab === "string" ? p.tab : "",
  };
}

/**
 * The notification's two lines, as the iPhone's: « projet · onglet » (the
 * tab without its status glyph, as pc1's compact toast), then what Claude
 * did.
 */
export function macNotificationText(n: MacNotification): {
  title: string;
  body: string;
} {
  const { project, tab } = formatNotifLines(n.project, n.tab, "");
  const title =
    project && tab ? `${project} · ${tab}` : project || tab || "Arkadia";
  const body =
    n.kind === "question" ? "Claude te pose une question" : "Claude a fini";
  return { title, body };
}

/**
 * A notification arrived. `waiting`: the panes with news since Alexis last
 * looked at the page, the Dock badge's count (the taskbar dot's notion on
 * pc1: a finish or a question that came while he was elsewhere). A turn
 * Claude restarted on its own rings once per pane until he comes back, as
 * on pc1 (`mute_self_woken`). `focused`: the page is in front, and news
 * marks nothing.
 */
export function onMacNotification(
  waiting: ReadonlySet<string>,
  n: MacNotification,
  focused: boolean,
): { notify: boolean; waiting: ReadonlySet<string> } {
  const repeat = n.selfWoken && n.kind === "done" && waiting.has(n.paneId);
  return {
    notify: !repeat,
    waiting: focused ? waiting : new Set(waiting).add(n.paneId),
  };
}

/** Alexis opened `paneId` from its notification. */
export function seenPane(
  waiting: ReadonlySet<string>,
  paneId: string,
): ReadonlySet<string> {
  if (!waiting.has(paneId)) return waiting;
  const next = new Set(waiting);
  next.delete(paneId);
  return next;
}

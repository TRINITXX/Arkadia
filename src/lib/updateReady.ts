import type { AgentStateValue } from "@/lib/agentState";
import { isStatusGlyph } from "@/lib/agentState";
import { paneTabTitle } from "@/lib/paneTitle";
import type { Tab } from "@/types";

/** The next version, as Rust sees it (`self_update.rs`, `update_status`). */
export interface UpdateStatus {
  ready: boolean;
  /** macOS: the commit it was built from. */
  commit: string | null;
  /** macOS: the app's version. */
  version: string | null;
  /** `YYYY-MM-DDTHH:MM:SSZ` (Windows: the exe's date). */
  builtAt: string | null;
}

export const NO_UPDATE: UpdateStatus = {
  ready: false,
  commit: null,
  version: null,
  builtAt: null,
};

/** A session the restart would cut off: Claude working in it. */
export interface BusySession {
  tabId: string;
  projectId: string;
  paneId: string;
  /** The pane's name, without Claude's status glyph. */
  title: string;
}

/**
 * The sessions of this machine still working (orange badge): a restart ends
 * them. The other machine's tabs (`host`) run there and outlive it.
 */
export function busySessions(
  tabs: Tab[],
  paneStates: Record<string, AgentStateValue>,
): BusySession[] {
  const busy: BusySession[] = [];
  for (const tab of tabs) {
    if (tab.host) continue;
    for (const [paneId, pane] of Object.entries(tab.panes)) {
      if (paneStates[paneId]?.kind !== "busy") continue;
      busy.push({
        tabId: tab.id,
        projectId: tab.projectId,
        paneId,
        title: withoutGlyph(paneTabTitle(pane)),
      });
    }
  }
  return busy;
}

/** Claude's status glyph is followed by a space (`⠂ title`): a title of
 *  its own that starts with a symbol (`[WIP] x`) keeps it. */
function withoutGlyph(title: string): string {
  const trimmed = title.trimStart();
  const first = [...trimmed][0] ?? "";
  const glyph = isStatusGlyph(first) && /\s/.test(trimmed[first.length] ?? "");
  return glyph ? trimmed.slice(first.length).trimStart() : trimmed;
}

/**
 * How long the sessions must have stayed idle before a deferred restart:
 * Claude's title shows ✳ for a moment between two steps of one task, and
 * the page saves its tabs half a second after they last changed.
 */
export const IDLE_SETTLE_MS = 5000;

/** `apply(true)`: at once; `apply(false)`: once no session works. */
export type ApplyMode = "now" | "whenIdle";

/**
 * Milliseconds before the restart, or null while it must wait (a session
 * works, or nothing was asked). Counted again at every change of `busyCount`.
 */
export function applyDelay(
  mode: ApplyMode | null,
  busyCount: number,
): number | null {
  if (mode === "now") return 0;
  if (mode === "whenIdle" && busyCount === 0) return IDLE_SETTLE_MS;
  return null;
}

/**
 * What the « Mettre à jour » button needs from `useUpdateReady` (a plain
 * shape: the component and the dev preview never import the hook).
 */
export interface UpdateReadyView {
  ready: boolean;
  status: UpdateStatus;
  busySessions: BusySession[];
  /** A restart asked for and not done yet. */
  pending: ApplyMode | null;
  error: string | null;
  apply: (now: boolean) => void;
  cancel: () => void;
}

/** The button's text: its name, the restart under way, or the sessions the
 *  deferred restart still waits for. */
export function updateLabel(pending: ApplyMode | null, busyCount: number) {
  if (pending === "whenIdle" && busyCount > 0) {
    return `Redémarre après ${busyCount} session${busyCount > 1 ? "s" : ""}`;
  }
  return pending ? "Redémarrage…" : "Mettre à jour";
}

/** What the button's popover is about. A click never restarts by itself
 *  (Alexis, 16/12/2026: a stray click must not close Arkadia): `confirm`
 *  asks « Redémarrer maintenant » or « Annuler » with nothing at work;
 *  `choose` lists the sessions at work, or a restart waits for them. The
 *  popover keeps the mode it opened in: it closes when the mode changes, so
 *  no button moves under the cursor. */
export type PopoverMode = "confirm" | "choose";

export function popoverMode(
  pending: ApplyMode | null,
  busyCount: number,
): PopoverMode {
  return pending === "whenIdle" || busyCount > 0 ? "choose" : "confirm";
}

/** The popover's title: « 2 sessions travaillent encore », the waiting
 *  restart about to happen, or the confirmation. */
export function popoverTitle(
  pending: ApplyMode | null,
  busyCount: number,
): string {
  if (busyCount > 0) {
    return busyCount === 1
      ? "1 session travaille encore"
      : `${busyCount} sessions travaillent encore`;
  }
  return pending === "whenIdle"
    ? "Redémarrage dans quelques secondes"
    : "Redémarrer Arkadia pour la mise à jour ?";
}

/** `builtAt` (UTC, `YYYY-MM-DDTHH:MM:SSZ`) in local time: « 16/12 à 01 h 05 ».
 *  Null when absent or unreadable. */
export function formatBuiltAt(builtAt: string | null): string | null {
  if (!builtAt) return null;
  const date = new Date(builtAt);
  if (Number.isNaN(date.getTime())) return null;
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(date.getDate())}/${two(date.getMonth() + 1)} à ${two(date.getHours())} h ${two(date.getMinutes())}`;
}

/** The button's tooltip. */
export function updateTooltip(builtAt: string | null): string {
  const built = formatBuiltAt(builtAt);
  return `Nouvelle version prête${built ? `, compilée le ${built}` : ""}\nLe clic demande confirmation avant de redémarrer Arkadia.`;
}

/** The refusal of `update_apply` (Rust's text, in English) under a French
 *  sentence. */
export function updateErrorText(error: string): string {
  return `La mise à jour n'a pas pu démarrer : ${error}`;
}

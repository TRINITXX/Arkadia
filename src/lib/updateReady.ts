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

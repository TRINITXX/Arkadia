/**
 * What the client page needs to show pc1's terminals: which frames it keeps,
 * which panes to wake, the bells, and what a Mac key or a paste sends. Pure,
 * so it is tested without a screen.
 */

import { allProjects } from "@/client/clientSidebar";
import { pasteData } from "@/mobile/typing";
import type { RemoteSnapshot } from "@/lib/remoteSnapshot";
import { DEFAULT_TERMINAL_FONT, type TerminalFont } from "@/types";

/**
 * The desktop's font, behind the Mac's own monospace ones: the snapshot does
 * not carry pc1's font, and Maple Mono or Cascadia are rarely on a Mac. The
 * grid is measured with whatever the browser ends up using.
 */
export const CLIENT_FONT: TerminalFont = {
  family: `Menlo, SF Mono, ${DEFAULT_TERMINAL_FONT.family}`,
  size: DEFAULT_TERMINAL_FONT.size,
};

/** The terminal panes (a chat's shell underneath is not one) and their tabs. */
export interface TerminalIndex {
  /** Every terminal pane of the snapshot, by id. */
  terminals: ReadonlySet<string>;
  /** The tab holding each pane (terminal or chat). */
  tabOfPane: ReadonlyMap<string, string>;
}

export function terminalIndex(snapshot: RemoteSnapshot): TerminalIndex {
  const terminals = new Set<string>();
  const tabOfPane = new Map<string, string>();
  for (const project of allProjects(snapshot))
    for (const tab of project.tabs)
      for (const pane of tab.panes) {
        tabOfPane.set(pane.id, tab.id);
        if (!pane.chat) terminals.add(pane.id);
      }
  return { terminals, tabOfPane };
}

/**
 * Whether a frame is kept: only a terminal pane of the snapshot's, so a chat's
 * shell or a pane pc1 has closed since never lands in the store. A pane of
 * another tab is kept: harmless, the `request_render` sent when the tab is
 * shown again replaces it.
 */
export function acceptsFrame(
  paneId: string,
  terminals: ReadonlySet<string>,
): boolean {
  return terminals.has(paneId);
}

/** The panes of a `set_shown_panes` call's arguments. */
export function shownPaneIds(args: Record<string, unknown> | null): string[] {
  const panes = args?.panes;
  return Array.isArray(panes)
    ? panes.filter((p): p is string => typeof p === "string")
    : [];
}

/**
 * The panes this `set_shown_panes` shows that the last one did not: pc1 sends
 * a pane's screen again only when the pane changes or none of its windows
 * showed it (`apply_shown`), so a pane pc1's own window already shows would
 * stay blank here until its next output. These get a `request_render`.
 */
export function newlyShown(
  previous: Record<string, unknown> | null,
  next: Record<string, unknown> | null,
): string[] {
  const had = new Set(shownPaneIds(previous));
  return shownPaneIds(next).filter((p) => !had.has(p));
}

/** A tab with a pending bell, as `TabBar` takes it. */
export type BellTabs = Record<string, true>;

export function ringBell(bells: BellTabs, tabId: string): BellTabs {
  return bells[tabId] ? bells : { ...bells, [tabId]: true };
}

export function clearBell(bells: BellTabs, tabId: string): BellTabs {
  if (!bells[tabId]) return bells;
  const rest = { ...bells };
  delete rest[tabId];
  return rest;
}

/**
 * What a paste writes to the PTY, as bytes: `pasteData` (line breaks as Enter,
 * bracketed-paste markers when the program asked for them), UTF-8 encoded.
 */
export function pasteBytes(text: string, bracketed: boolean): number[] {
  return Array.from(new TextEncoder().encode(pasteData(text, bracketed)));
}

/**
 * Cmd + a letter is the Mac's shortcut (copy, select all, paste), not text:
 * `keyEventToBytes` would type the bare letter into the shell, with Ctrl or
 * Alt held too. The key is left to the browser, which copies the selection and
 * fires the paste event.
 */
export function isMacShortcut(e: { metaKey: boolean; key: string }): boolean {
  return e.metaKey && e.key.length === 1;
}

/**
 * The ids to release once the snapshot no longer lists them: a pane pc1
 * closed while this page's socket was down never sent `terminal-closed`.
 */
export function goneFrames(
  published: ReadonlySet<string>,
  terminals: ReadonlySet<string>,
): string[] {
  return [...published].filter((id) => !terminals.has(id));
}

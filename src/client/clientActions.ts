/**
 * What the client page asks pc1's window to do (`RemoteAction`, the phone's
 * path) and the buttons it draws from the snapshot. Pure, so it is tested
 * without a screen.
 */

import type { AgentStateValue } from "@/lib/agentState";
import { closeConfirmMessage } from "@/lib/closeConfirm";
import type { RemoteAction } from "@/lib/remoteActions";
import type { RemoteButton } from "@/lib/remoteSnapshot";
import type { Tab, ToolbarButton } from "@/types";

/**
 * The toolbar's buttons as the desktop's `Toolbar` draws them. The snapshot
 * has no `command` (pc1 runs the button, the page only sends its id) and
 * lists them in display order.
 */
export function toolbarButtonsOf(
  buttons: readonly RemoteButton[],
): ToolbarButton[] {
  return buttons.map((b, order): ToolbarButton => {
    const { id, label, icon } = b;
    if (b.kind === "folder")
      return {
        id,
        kind: "folder",
        label,
        icon,
        order,
        children: toolbarButtonsOf(b.children ?? []),
      };
    return {
      id,
      kind: "action",
      label,
      icon,
      order,
      command: "",
      ...(b.keys ? { mode: "keys" as const } : {}),
    };
  });
}

/**
 * A toolbar button run in this page's own active pane (`paneId`, not pc1's):
 * pc1 types it there when it is a bare prompt, else opens a tab. Claude opens
 * as a chat, as the iPhone app's.
 */
export function runButtonAction(
  projectId: string,
  paneId: string | null,
  buttonId: string,
): RemoteAction {
  return { kind: "runButton", projectId, paneId, buttonId, chat: true };
}

/** A prompt bar button, into the pane this page shows. */
export function promptButtonAction(
  paneId: string,
  buttonId: string,
): RemoteAction {
  return { kind: "promptButton", paneId, buttonId };
}

/**
 * The tab bar's « + » opens a shell, as the desktop's; a project with no tab
 * that is clicked opens a chat asleep, as the desktop does on a project switch.
 */
export function newTabAction(projectId: string, chat: boolean): RemoteAction {
  return chat
    ? { kind: "newTab", projectId, chat: true }
    : { kind: "newTab", projectId };
}

export function closeTabAction(tabId: string): RemoteAction {
  return { kind: "closeTab", tabId };
}

/** Tabs to close, and what to ask first (`message` null: nothing to ask). */
export interface CloseRequest {
  title: string;
  message: string | null;
  tabIds: string[];
  /** Set when the whole project is closed: its tabs are read again at the end. */
  projectId: string | null;
}

/**
 * Closing from the tab bar or the sidebar asks first when something still
 * runs there, with the desktop's own rule and words (`closeConfirmMessage`).
 */
export function closeTabRequest(
  tabs: Tab[],
  paneStates: Record<string, AgentStateValue>,
  tabId: string,
): CloseRequest | null {
  const target = tabs.find((t) => t.id === tabId);
  if (!target) return null;
  return {
    title: "Fermer l'onglet",
    message: closeConfirmMessage([target], paneStates),
    tabIds: [tabId],
    projectId: null,
  };
}

/** « Fermer les onglets du projet »: every tab of the project, one request. */
export function closeProjectRequest(
  tabs: Tab[],
  paneStates: Record<string, AgentStateValue>,
  projectId: string,
): CloseRequest | null {
  const targets = tabs.filter((t) => t.projectId === projectId);
  if (targets.length === 0) return null;
  return {
    title:
      targets.length > 1 ? "Fermer les onglets du projet" : "Fermer l'onglet",
    message: closeConfirmMessage(targets, paneStates),
    tabIds: targets.map((t) => t.id),
    projectId,
  };
}

/**
 * The tabs to close once the user has answered: a project's are read again
 * (the desktop does, a tab may have opened or closed while the box was up).
 */
export function tabIdsToClose(request: CloseRequest, tabs: Tab[]): string[] {
  if (request.projectId === null) return request.tabIds;
  return tabs.filter((t) => t.projectId === request.projectId).map((t) => t.id);
}

/**
 * Whether clicking `projectId` in the sidebar opens a tab: the desktop does
 * it when a project with none is switched to, not when its last tab was just
 * closed (same project, no spawn).
 */
export function opensTabOnPick(
  tabs: Tab[],
  shownProjectId: string | null,
  projectId: string,
): boolean {
  return (
    projectId !== shownProjectId && !tabs.some((t) => t.projectId === projectId)
  );
}

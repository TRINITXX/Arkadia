/**
 * The other machine's tabs as page data: what its snapshot (`RemoteSnapshot`,
 * from `usePeerState`) becomes so the sidebar and tab bar can show them like
 * local ones. Pure, so it is tested without a screen. The snapshot is read
 * with the thin client's helpers (`clientSidebar.ts`: nothing in them is
 * specific to the client page).
 */

import { sidebarFromSnapshot } from "@/client/clientSidebar";
import type { AgentStateValue } from "@/lib/agentState";
import { collectPaneIds } from "@/lib/paneTree";
import { isMacOS } from "@/lib/platform";
import type { RemoteSnapshot } from "@/lib/remoteSnapshot";
import type { Host, Project, Tab } from "@/types";

/** The machine this page runs on. */
export function localHost(mac: boolean = isMacOS): Host {
  return mac ? "mac" : "pc1";
}

/** The other machine. */
export function otherHost(host: Host): Host {
  return host === "mac" ? "pc1" : "mac";
}

/** What the page shows of the other machine. */
export interface RemoteHostData {
  /** Its projects this machine does not have (by id): the others are the
   *  local ones, whose sidebar row takes the remote tabs. */
  projects: Project[];
  /** Every tab it has open, tagged with its host. */
  tabs: Tab[];
  /** The agent state of each pane that has one (badge, question, busy). */
  paneAgentStates: Record<string, AgentStateValue>;
}

export const NO_REMOTE_HOST: RemoteHostData = {
  projects: [],
  tabs: [],
  paneAgentStates: {},
};

/**
 * The other machine's snapshot as page data. `localProjectIds`: the projects
 * this machine has; a remote project outside it comes back as a remote-only
 * project, ungrouped (the other machine's workspace ids mean nothing here),
 * with an empty `path` (the snapshot carries none).
 */
export function remoteHostFromSnapshot(
  snapshot: RemoteSnapshot | null,
  localProjectIds: ReadonlySet<string>,
  host: Host,
): RemoteHostData {
  if (!snapshot) return NO_REMOTE_HOST;
  const side = sidebarFromSnapshot(snapshot);
  const projects: Project[] = [];
  for (const p of side.projects) {
    if (localProjectIds.has(p.id)) continue;
    projects.push({
      id: p.id,
      name: p.name,
      path: p.path,
      color: p.color,
      order: projects.length,
      host,
    });
  }
  return {
    projects,
    tabs: side.tabs.map((tab) => ({ ...tab, host })),
    paneAgentStates: side.paneAgentStates,
  };
}

/**
 * Every pane the tabs draw: the ones the snapshot lists and the leaves of the
 * split tree (which may name a pane the list leaves out).
 */
export function remotePaneIds(tabs: readonly Tab[]): Set<string> {
  const ids = new Set<string>();
  for (const tab of tabs) {
    for (const id of Object.keys(tab.panes)) ids.add(id);
    for (const id of collectPaneIds(tab.tree)) ids.add(id);
  }
  return ids;
}

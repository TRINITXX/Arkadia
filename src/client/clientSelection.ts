/**
 * Which project, tab and pane the client page shows. The choice is the
 * page's own: it starts from pc1's (`activeProjectId`, `activeTabIdByProject`)
 * and a click here never reaches pc1. Pure, so it is tested without a screen.
 */

import type {
  RemoteProject,
  RemoteSnapshot,
  RemoteTab,
} from "@/lib/remoteSnapshot";
import { allProjects } from "@/client/clientSidebar";

export interface ClientSelection {
  projectId: string | null;
  tabByProject: Record<string, string>;
  paneByTab: Record<string, string>;
}

export interface ResolvedSelection {
  project: RemoteProject | null;
  tab: RemoteTab | null;
  activePaneId: string | null;
}

/** pc1's choice at the time of the first snapshot. */
export function initialSelection(snapshot: RemoteSnapshot): ClientSelection {
  return {
    projectId: snapshot.activeProjectId,
    tabByProject: { ...snapshot.activeTabIdByProject },
    paneByTab: {},
  };
}

export function pickProject(
  selection: ClientSelection,
  projectId: string,
): ClientSelection {
  return { ...selection, projectId };
}

export function pickTab(
  selection: ClientSelection,
  projectId: string,
  tabId: string,
): ClientSelection {
  return {
    ...selection,
    projectId,
    tabByProject: { ...selection.tabByProject, [projectId]: tabId },
  };
}

export function pickPane(
  selection: ClientSelection,
  tabId: string,
  paneId: string,
): ClientSelection {
  return {
    ...selection,
    paneByTab: { ...selection.paneByTab, [tabId]: paneId },
  };
}

/** The tab shown of a project: the page's, else pc1's, else the first. */
function shownTab(
  snapshot: RemoteSnapshot,
  selection: ClientSelection,
  project: RemoteProject,
): RemoteTab | null {
  const tabById = (id: string | undefined) =>
    id ? project.tabs.find((t) => t.id === id) : undefined;
  return (
    tabById(selection.tabByProject[project.id]) ??
    tabById(snapshot.activeTabIdByProject[project.id]) ??
    project.tabs[0] ??
    null
  );
}

/** The tab shown of each project (the sidebar highlights it). */
export function shownTabIds(
  snapshot: RemoteSnapshot,
  selection: ClientSelection,
): Record<string, string> {
  const ids: Record<string, string> = {};
  for (const project of allProjects(snapshot)) {
    const tab = shownTab(snapshot, selection, project);
    if (tab) ids[project.id] = tab.id;
  }
  return ids;
}

/**
 * What the page shows for its choice and the snapshot. A project that is
 * gone falls back to pc1's, a tab that is gone to pc1's for that project,
 * then to the project's first; a pane that is gone to the tab's active one.
 */
export function resolveSelection(
  snapshot: RemoteSnapshot,
  selection: ClientSelection,
): ResolvedSelection {
  const projects = allProjects(snapshot);
  const byId = (id: string | null | undefined) =>
    id ? projects.find((p) => p.id === id) : undefined;
  const project =
    byId(selection.projectId) ?? byId(snapshot.activeProjectId) ?? null;
  if (!project) return { project: null, tab: null, activePaneId: null };

  const tab = shownTab(snapshot, selection, project);
  if (!tab) return { project, tab: null, activePaneId: null };

  const picked = selection.paneByTab[tab.id];
  const activePaneId = tab.panes.some((p) => p.id === picked)
    ? picked
    : tab.activePaneId;
  return { project, tab, activePaneId };
}

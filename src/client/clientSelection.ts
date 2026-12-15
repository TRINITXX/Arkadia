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

/**
 * A tab that arrived: the tab shown of its project, as the desktop's
 * `spawnTabFor`. The project shown stays the page's: the click that asked
 * for the tab may be long gone (another project was picked since).
 */
export function showArrivedTab(
  selection: ClientSelection,
  projectId: string,
  tabId: string,
): ClientSelection {
  return {
    ...selection,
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

/** How long a tab pc1 was asked for is waited for before it is given up. */
export const EXPECTED_TAB_MS = 8000;

/** A tab this page asked pc1 to open: shown as soon as it is in the snapshot. */
export interface ExpectedTab {
  tabId: string;
  /** `Date.now()` past which the wait is over. */
  until: number;
  /** Its project is shown too (« Reprendre », as the desktop's resume). */
  focus: boolean;
}

export function expectTab(
  tabId: string,
  now: number,
  focus = false,
): ExpectedTab {
  return { tabId, until: now + EXPECTED_TAB_MS, focus };
}

/** The selection once the expected tab arrived in `projectId`. */
export function showExpected(
  selection: ClientSelection,
  expected: ExpectedTab,
  projectId: string,
): ClientSelection {
  return expected.focus
    ? pickTab(selection, projectId, expected.tabId)
    : showArrivedTab(selection, projectId, expected.tabId);
}

/**
 * The project, tab and pane of `paneId` shown (the sessions' « go to the
 * tab », « Ouvrir » on a launched reminder); null when no tab holds it.
 */
export function revealPane(
  snapshot: RemoteSnapshot,
  selection: ClientSelection,
  paneId: string,
): ClientSelection | null {
  for (const project of allProjects(snapshot))
    for (const tab of project.tabs)
      if (tab.panes.some((p) => p.id === paneId))
        return pickPane(pickTab(selection, project.id, tab.id), tab.id, paneId);
  return null;
}

export type Arrival =
  /** The tab is in the snapshot: show it. */
  | { status: "arrived"; projectId: string }
  | { status: "waiting" }
  | { status: "lapsed" };

/**
 * Whether the expected tab came with the snapshot. A tab that arrives with
 * the last second left still counts: the snapshot is read before the clock.
 */
export function settleExpected(
  snapshot: RemoteSnapshot,
  expected: ExpectedTab,
  now: number,
): Arrival {
  const project = allProjects(snapshot).find((p) =>
    p.tabs.some((t) => t.id === expected.tabId),
  );
  if (project) return { status: "arrived", projectId: project.id };
  return now < expected.until ? { status: "waiting" } : { status: "lapsed" };
}

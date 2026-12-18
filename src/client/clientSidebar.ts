/**
 * What the desktop's sidebar and tab bar read, rebuilt from the brain's
 * snapshot (`remoteSnapshot.ts`): the snapshot keeps neither a workspace's
 * id and fold state, nor a pane's agent state (a desktop built before
 * 18/12/2026: nor a project's path), so the page derives them. Pure, so it
 * is tested without a screen.
 */

import type { AgentStateValue } from "@/lib/agentState";
import type { AccountMark } from "@/lib/accounts";
import type {
  RemoteBadge,
  RemoteGroup,
  RemotePane,
  RemoteProject,
  RemoteSnapshot,
  RemoteTab,
} from "@/lib/remoteSnapshot";
import type { PaneState, Project, Tab, Workspace } from "@/types";

export interface ClientSidebar {
  projects: Project[];
  workspaces: Workspace[];
  tabs: Tab[];
  paneAgentStates: Record<string, AgentStateValue>;
  activeProjectIds: ReadonlySet<string>;
  accountMarks: Record<string, AccountMark>;
}

/**
 * A pane's agent state as the sidebar draws it: the badge whole when the
 * other machine sends it (`agent`), else rebuilt from its badge and question
 * ring (a desktop built before 18/12/2026, the 🏁 and red ring then lost).
 */
export function paneAgentStateOf(pane: RemotePane): AgentStateValue | null {
  if (pane.agent?.kind === "busy") return { ...pane.agent };
  if (pane.agent?.kind === "waiting") return { ...pane.agent, session_id: "" };
  return agentStateOf(pane.badge, pane.question ?? false);
}

/**
 * A pane's badge and question ring as the agent state the sidebar draws.
 * The snapshot does not carry a session id (the badge never reads it).
 */
export function agentStateOf(
  badge: RemoteBadge,
  question: boolean,
): AgentStateValue | null {
  if (!badge) return null;
  const ring = {
    ...(badge.endsWith("-artifact") ? { artifactOpen: true } : {}),
    ...(question ? { questionPending: true } : {}),
  };
  if (badge.startsWith("busy")) return { kind: "busy", ...ring };
  return {
    kind: "waiting",
    session_id: "",
    ...(badge.includes("-shell") ? { shellRunning: true } : {}),
    ...ring,
  };
}

/** What the desktop's `ChatPane` reads of a pane, from the snapshot's. */
export function paneStateOf(pane: RemotePane): PaneState {
  return {
    id: pane.id,
    title: pane.title,
    // A chat's folder, or a terminal's shell's (`shellCwd`): relative paths
    // under the mouse are found there (`resolve_path_in_pane`).
    cwd: pane.cwd ?? pane.shellCwd ?? null,
    accountId: pane.chatAccount ?? undefined,
    chat: pane.chatPane,
  };
}

/** The tab as the desktop holds it, from what the snapshot says of it. */
function tabOf(project: RemoteProject, tab: RemoteTab): Tab {
  const panes: Record<string, PaneState> = {};
  for (const pane of tab.panes) panes[pane.id] = paneStateOf(pane);
  // The tab's title is its active pane's: when the snapshot leaves that pane
  // out, a stand-in keeps the title.
  if (!panes[tab.activePaneId])
    panes[tab.activePaneId] = {
      id: tab.activePaneId,
      title: tab.title,
      cwd: null,
    };
  return {
    id: tab.id,
    projectId: project.id,
    tree: tab.tree,
    activePaneId: tab.activePaneId,
    panes,
  };
}

/** Every project of the snapshot: the « Active » list, then the groups. */
export function allProjects(snapshot: RemoteSnapshot): RemoteProject[] {
  return [...snapshot.active, ...snapshot.groups.flatMap((g) => g.projects)];
}

/** A workspace's id comes from its name; a repeated name gets a suffix. */
function workspaceIds(groups: RemoteGroup[]): (string | null)[] {
  const seen = new Map<string, number>();
  return groups.map((group) => {
    if (group.name === null) return null;
    const count = (seen.get(group.name) ?? 0) + 1;
    seen.set(group.name, count);
    return count === 1
      ? `workspace:${group.name}`
      : `workspace:${group.name}#${count}`;
  });
}

export function sidebarFromSnapshot(snapshot: RemoteSnapshot): ClientSidebar {
  const projects: Project[] = [];
  const workspaces: Workspace[] = [];
  const toProject = (p: RemoteProject, extra: Partial<Project>): Project => ({
    id: p.id,
    name: p.name,
    // The sidebar only shows it as a tooltip; an older desktop sends none.
    path: p.path ?? "",
    color: p.color,
    order: projects.length,
    ...extra,
  });

  snapshot.active.forEach((p, i) => {
    projects.push(toProject(p, { activeOrder: i }));
  });
  const ids = workspaceIds(snapshot.groups);
  snapshot.groups.forEach((group, i) => {
    const id = ids[i];
    if (id !== null && group.name !== null) {
      workspaces.push({ id, name: group.name, order: i, collapsed: false });
      for (const p of group.projects)
        projects.push(toProject(p, { workspaceId: id }));
    } else if (group.projects.length === 1) {
      // A loose project placed among the workspaces.
      projects.push(toProject(group.projects[0], { rootOrder: i }));
    } else {
      // The bottom group of loose projects never placed.
      for (const p of group.projects) projects.push(toProject(p, {}));
    }
  });

  const tabs: Tab[] = [];
  const paneAgentStates: Record<string, AgentStateValue> = {};
  const accountMarks: Record<string, AccountMark> = {};
  for (const project of allProjects(snapshot)) {
    for (const tab of project.tabs) {
      tabs.push(tabOf(project, tab));
      if (tab.account) accountMarks[tab.id] = tab.account;
      for (const pane of tab.panes) {
        const state = paneAgentStateOf(pane);
        if (state) paneAgentStates[pane.id] = state;
      }
    }
  }

  return {
    projects,
    workspaces,
    tabs,
    paneAgentStates,
    activeProjectIds: new Set(snapshot.active.map((p) => p.id)),
    accountMarks,
  };
}

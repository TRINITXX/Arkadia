/**
 * The display-ready picture of the desktop the phone companion shows: projects
 * in sidebar order, their tabs and panes with badges, the toolbar and prompt
 * bar buttons, the Claude accounts and the terminal palette.
 * Built by the desktop window (which owns all of this state) and relayed as-is
 * by the Rust server, so the phone never re-derives desktop logic.
 */

import { sortActiveProjects } from "@/lib/activeOrder";
import {
  aggregate,
  stateFromTitle,
  type AgentStateValue,
} from "@/lib/agentState";
import type { AccountMark, AccountsState } from "@/lib/accounts";
import {
  hasPanel,
  isChromeDevice,
  isOpenCli,
  isPage,
  isSimulator,
  isUdid,
  type ArtifactItem,
  type ArtifactsByTab,
} from "@/lib/artifactTabs";
import {
  isPseudoAccount,
  pseudoAccountKind,
  type PseudoAccountKind,
} from "@/lib/pseudoAccounts";
import { collectPaneIds } from "@/lib/paneTree";
import { paneTabTitle } from "@/lib/paneTitle";
import type { SharedSettingsPayload } from "@/lib/sharedSettings";
import type { ProjectsPayload } from "@/lib/sharedProjects";
import type { RemoteRemindersSignal } from "@/lib/remoteReminders";
import type {
  PaneChat,
  PaneState,
  PaneTree,
  Project,
  Tab,
  TerminalPalette,
  ToolbarButton,
  ToolDensity,
  Workspace,
} from "@/types";

/** The sidebar badge: amber = working, green = waiting. Rings: a shell runs
 *  (waiting only), an artifact is open in the tab. The question ring travels
 *  apart (`question`): readers parse these strings by prefix and suffix.
 *  The phone reads these two; the other machine's Arkadia reads `agent`. */
export type RemoteBadge =
  | "busy"
  | "busy-artifact"
  | "waiting"
  | "waiting-shell"
  | "waiting-artifact"
  | "waiting-shell-artifact"
  | null;

/**
 * A pane's agent state as its own machine draws the badge, every ring and
 * mark included (🏁, red ring...), minus what means nothing elsewhere (the
 * session id). The busy tool stays: it is the badge's tooltip, and only ever
 * the constant « tâche de fond », so it does not change often. Sent whole so
 * that a badge field added later reaches the other machine without touching
 * this file.
 */
export type RemoteAgentState =
  | Extract<AgentStateValue, { kind: "busy" }>
  | Omit<Extract<AgentStateValue, { kind: "waiting" }>, "session_id">;

/** What the badge of a pane draws, for the other machine (`agent`). */
export function remoteAgentOf(
  state: AgentStateValue | undefined,
): RemoteAgentState | undefined {
  if (state?.kind === "busy") return { ...state };
  if (state?.kind === "waiting") {
    const { session_id: _id, ...rest } = state;
    return rest;
  }
  return undefined;
}

/** The pane's `agent` field, none without a badge. */
function agentField(state: AgentStateValue | undefined) {
  const agent = remoteAgentOf(state);
  return agent ? { agent } : {};
}

export interface RemotePane {
  id: string;
  title: string;
  badge: RemoteBadge;
  /** The badge whole, as `remoteAgentOf` gives it: the other machine's
   *  Arkadia draws it the same (`badge` and `question` stay for the phone).
   *  Absent without a badge and from a desktop built before 18/12/2026:
   *  read `badge` and `question` then. */
  agent?: RemoteAgentState;
  /** Claude's questions wait for an answer: the badge's green ring. A desktop
   *  built before 02/11/2026 leaves it out: read missing as false. */
  question: boolean;
  /** Has run Claude: the phone shows the prompt bar buttons for it. */
  claude: boolean;
  /** Claude as a chat, not in the terminal: the phone shows its chat. */
  chat: boolean;
  /** A chat's folder, where Claude runs: its tool lines name files from it,
   *  as the desktop's. Absent on a terminal pane and from a desktop built
   *  before 02/11/2026 (paths then read from the home folder). Not the SDK
   *  init's `cwd`: that one follows Claude's `cd`. */
  cwd?: string;
  /** A terminal's folder, as its shell last reported it (OSC 7): the Mac
   *  page reads a relative path clicked in it from there. Kept apart from
   *  `cwd`, which the phone reads as Claude's. Absent on a chat, before the
   *  shell's first prompt and from a desktop built before 15/12/2026. */
  shellCwd?: string;
  /** A chat's input lock: on, it keeps its account at the usage limit.
   *  Absent: no lock (a terminal, a chat on the API credits not kept, a
   *  desktop built before 26/11/2026). */
  keep?: boolean;
  /** Pseudo-account kind for chats (`credits`, `local`, `antigravity`). */
  pseudo?: PseudoAccountKind;
  /** A chat's account, as its `chat_command` names it (null: the main
   *  one). A client device's commands run on it, never on the one the
   *  client sends (src-tauri `remote::client`). Absent on a terminal pane. */
  chatAccount?: string | null;
  /** A chat's `PaneChat` as the desktop holds it (folder, session to resume,
   *  continue, asleep, kept account): what a client device's `ChatPane`
   *  mounts on. Absent on a terminal pane. */
  chatPane?: PaneChat;
}

export interface RemoteTab {
  id: string;
  title: string;
  badge: RemoteBadge;
  /** As on a pane, for the tab's badge (missing from older desktops too). */
  question: boolean;
  activePaneId: string;
  /** In split order (left/top first). */
  panes: RemotePane[];
  /** The tab's split layout, for a client device that draws it as the
   *  desktop does. Its leaves may name a pane `panes` leaves out. */
  tree: PaneTree;
  /** The account the tab runs on; null while there is a single account. */
  account: AccountMark | null;
}

export interface RemoteProject {
  id: string;
  name: string;
  /** The project's folder on its machine: the other machine's sidebar shows
   *  it as a tooltip on a project it lacks. Absent from a desktop built
   *  before 18/12/2026: the tooltip then has none. */
  path?: string;
  color: string;
  tabs: RemoteTab[];
}

/** A workspace, or `name: null` for projects outside any workspace. */
export interface RemoteGroup {
  name: string | null;
  projects: RemoteProject[];
}

/** A toolbar or prompt bar button; the phone sends back its id to run it. */
export interface RemoteButton {
  id: string;
  kind: "action" | "folder";
  label: string;
  icon: string;
  /** Folders only, in display order. */
  children?: RemoteButton[];
  /** A keyboard shortcut (`mode: "keys"`): a terminal's, never a chat's. */
  keys?: true;
}

/** One tab of a tab's artifact panel, as a client device shows it. */
export interface RemoteArtifact {
  key: string;
  /** `page`: a claude.ai page, which only pc1 can show (its own window per
   *  account): the client opens `url` in a browser. `simulator`: the Mac's
   *  iOS simulator, served on the Mac itself. `chrome` and `opencli`: a
   *  window of pc1. */
  kind: "page" | "simulator" | "chrome" | "opencli";
  /** The page's title, the simulator's device or Chrome's profile, once
   *  known (null: the desktop's default label). */
  title: string | null;
  /** A page's link; absent on the other kinds. */
  url?: string;
  /** The simulator's device (a UDID) once a command named one; absent,
   *  serve-sim's own. Optional: the iPhone app reads none of it. */
  udid?: string;
  /** A `chrome` tab whose Claude browses in the Mac's Chrome: that
   *  browser's id (lot 9d), else absent. Optional as `udid`. */
  macDevice?: string;
}

/** A tab's artifact panel, open on the desktop. */
export interface RemoteArtifacts {
  items: RemoteArtifact[];
  /** The item on the desktop's screen. */
  activeKey: string;
}

export interface RemoteSnapshot {
  /** The sidebar "Active" list. */
  active: RemoteProject[];
  /** Every other project, grouped as in the sidebar's other view. */
  groups: RemoteGroup[];
  palette: TerminalPalette;
  toolbar: RemoteButton[];
  /** Null when the desktop has the prompt bar turned off. */
  promptButtons: RemoteButton[] | null;
  accounts: AccountsState | null;
  /** Automatic account switch on a usage limit. */
  autoSwitch: boolean;
  /** How the modern view opens tool cards (the desktop setting). */
  toolDensity: ToolDensity;
  /** The project on screen on the desktop (null: none), and its tab per
   *  project: the brain's choice, which a client device shows too. */
  activeProjectId: string | null;
  activeTabIdByProject: Record<string, string>;
  /** The iPhone's « Rappels » tab: its badge, and when to read the list
   *  again (`remoteReminders`). Absent from a desktop built before
   *  14/12/2026: no badge, the screen asks for the PC's rebuild. */
  reminders?: RemoteRemindersSignal;
  /** The artifact panel of each tab that shows one, by tab id, for a client
   *  device: a tab without one is absent. Absent from a desktop built before
   *  15/12/2026: no panel on the client. */
  artifacts?: Record<string, RemoteArtifacts>;
  /** Alexis's tastes and the date of each one's last change, for the other
   *  machine's Arkadia (`mergeSharedSettings`). The phone and the client
   *  devices ignore it. Absent from a desktop built before 17/12/2026. */
  sharedSettings?: SharedSettingsPayload;
  /** The list of projects and workspaces common to pc1 and the Mac, with
   *  the date of each one's last change and the tombstones, for the other
   *  machine's Arkadia (`mergeSharedProjects`). Unlike `active` and
   *  `groups`, it lists the projects without a folder here too. The phone
   *  and the client devices ignore it. Absent from a desktop built before
   *  18/12/2026. */
  sharedProjects?: ProjectsPayload;
}

export interface RemoteSnapshotInput {
  projects: Project[];
  workspaces: Workspace[];
  tabs: Tab[];
  paneStates: Record<string, AgentStateValue>;
  activeProjectIds: ReadonlySet<string>;
  palette: TerminalPalette;
  toolbarButtons: ToolbarButton[];
  promptButtons: ToolbarButton[];
  promptBarEnabled: boolean;
  claudePaneIds: ReadonlySet<string>;
  accountMarks: Record<string, AccountMark>;
  accounts: AccountsState | null;
  autoSwitch: boolean;
  toolDensity: ToolDensity;
  activeProjectId: string | null;
  activeTabIdByProject: Record<string, string>;
  reminders?: RemoteRemindersSignal;
  artifacts?: ArtifactsByTab;
  sharedSettings?: SharedSettingsPayload;
  sharedProjects?: ProjectsPayload;
}

export function badgeOf(state: AgentStateValue | undefined): RemoteBadge {
  if (state?.kind === "busy")
    return state.artifactOpen ? "busy-artifact" : "busy";
  if (state?.kind === "waiting") {
    if (state.shellRunning)
      return state.artifactOpen ? "waiting-shell-artifact" : "waiting-shell";
    return state.artifactOpen ? "waiting-artifact" : "waiting";
  }
  return null;
}

/** The green ring: Claude asked questions the user hasn't answered yet. */
export function questionOf(state: AgentStateValue | undefined): boolean {
  return (
    (state?.kind === "busy" || state?.kind === "waiting") &&
    !!state.questionPending
  );
}

/** A pane title without Claude's status glyph (the badge carries it). */
export function plainTitle(title: string): string {
  const text = stateFromTitle(title)
    ? [...title.trimStart()].slice(1).join("").trimStart()
    : title.trim();
  return text || "pwsh";
}

function remoteButtons(buttons: ToolbarButton[]): RemoteButton[] {
  return [...buttons]
    .sort((a, b) => a.order - b.order)
    .map((b) => ({
      id: b.id,
      kind: b.kind,
      label: b.label,
      icon: b.icon,
      ...(b.kind === "folder" ? { children: remoteButtons(b.children) } : {}),
      ...(b.kind === "action" && b.mode === "keys"
        ? { keys: true as const }
        : {}),
    }));
}

/** A pane's lock for the phone, as the desktop input shows it (`ChatView`). */
function keepLock(pane: PaneState): boolean | undefined {
  if (!pane.chat) return undefined;
  if (pane.chat.keepAccount) return true;
  // A pseudo-account (the API credits, the local model) has none to keep.
  return isPseudoAccount(pane.accountId) ? undefined : false;
}

/**
 * The tab's tree with each split's ratio to a tenth: a drag of the split moves
 * it on every mousemove (`PaneTreeView`), and an exact copy would publish the
 * snapshot as often. A client device draws the split close enough.
 */
export function roughTree(tree: PaneTree): PaneTree {
  if (tree.kind === "leaf") return tree;
  return {
    ...tree,
    ratio: roughRatio(tree.ratio),
    first: roughTree(tree.first),
    second: roughTree(tree.second),
  };
}

/**
 * A split's ratio as the snapshot sends it, to a tenth. Kept inside the
 * drag's own bounds (0.05 to 0.95): 0.95 rounds to 1, which would leave the
 * second pane no room.
 */
export function roughRatio(ratio: number): number {
  return Math.min(0.9, Math.max(0.1, Math.round(ratio * 10) / 10));
}

function remoteArtifact(item: ArtifactItem): RemoteArtifact {
  const kind = isPage(item)
    ? "page"
    : isSimulator(item)
      ? "simulator"
      : isOpenCli(item)
        ? "opencli"
        : "chrome";
  return {
    key: item.key,
    kind,
    title: item.title,
    ...(kind === "page" ? { url: item.url } : {}),
    ...(kind === "simulator" && isUdid(item.udid) ? { udid: item.udid } : {}),
    ...(kind === "chrome" && isChromeDevice(item.macDevice)
      ? { macDevice: item.macDevice }
      : {}),
  };
}

/** The panels the desktop shows (`hasPanel`): a parked page alone is none. */
export function remoteArtifacts(
  byTab: ArtifactsByTab,
): Record<string, RemoteArtifacts> {
  const panels: Record<string, RemoteArtifacts> = {};
  for (const [tabId, tab] of Object.entries(byTab)) {
    if (!hasPanel(tab)) continue;
    panels[tabId] = {
      items: tab.items.map(remoteArtifact),
      activeKey: tab.activeKey,
    };
  }
  return panels;
}

function remoteTab(
  tab: Tab,
  { paneStates, claudePaneIds, accountMarks }: RemoteSnapshotInput,
): RemoteTab {
  const paneIds = collectPaneIds(tab.tree).filter((id) => tab.panes[id]);
  const tabState = aggregate(
    paneIds.map((id) => paneStates[id] ?? { kind: "none" }),
  );
  return {
    id: tab.id,
    title: plainTitle(paneTabTitle(tab.panes[tab.activePaneId])),
    badge: badgeOf(tabState),
    question: questionOf(tabState),
    activePaneId: tab.activePaneId,
    tree: roughTree(tab.tree),
    panes: paneIds.map((id) => ({
      id,
      title: plainTitle(paneTabTitle(tab.panes[id])),
      badge: badgeOf(paneStates[id]),
      question: questionOf(paneStates[id]),
      ...agentField(paneStates[id]),
      claude: claudePaneIds.has(id),
      chat: !!tab.panes[id].chat,
      cwd: tab.panes[id].chat?.cwd,
      shellCwd: tab.panes[id].chat
        ? undefined
        : (tab.panes[id].cwd ?? undefined),
      keep: keepLock(tab.panes[id]),
      ...(tab.panes[id].chat && pseudoAccountKind(tab.panes[id].accountId)
        ? { pseudo: pseudoAccountKind(tab.panes[id].accountId)! }
        : {}),
      ...(tab.panes[id].chat
        ? {
            chatAccount: tab.panes[id].accountId ?? null,
            chatPane: tab.panes[id].chat,
          }
        : {}),
    })),
    account: accountMarks[tab.id] ?? null,
  };
}

export function buildRemoteSnapshot(
  input: RemoteSnapshotInput,
): RemoteSnapshot {
  const { projects, workspaces, tabs, activeProjectIds } = input;
  const toRemote = (p: Project): RemoteProject => ({
    id: p.id,
    name: p.name,
    path: p.path,
    color: p.color,
    tabs: tabs
      .filter((t) => t.projectId === p.id)
      .map((t) => remoteTab(t, input)),
  });
  const byOrder = (a: { order: number }, b: { order: number }) =>
    a.order - b.order;

  const others = projects.filter((p) => !activeProjectIds.has(p.id));
  // Same root order as the sidebar: workspaces and placed loose projects share
  // one axis; loose projects never placed sink to a group at the bottom.
  const root: { order: number; group: RemoteGroup }[] = [];
  for (const w of workspaces) {
    const inside = others
      .filter((p) => p.workspaceId === w.id)
      .sort(byOrder)
      .map(toRemote);
    if (inside.length > 0)
      root.push({ order: w.order, group: { name: w.name, projects: inside } });
  }
  const loose = others.filter((p) => (p.workspaceId ?? null) === null);
  for (const p of loose) {
    if (typeof p.rootOrder === "number")
      root.push({
        order: p.rootOrder,
        group: { name: null, projects: [toRemote(p)] },
      });
  }
  root.sort(byOrder);
  const groups = root.map((r) => r.group);
  const unplaced = loose
    .filter((p) => typeof p.rootOrder !== "number")
    .sort(byOrder)
    .map(toRemote);
  if (unplaced.length > 0) groups.push({ name: null, projects: unplaced });

  return {
    active: sortActiveProjects(
      projects.filter((p) => activeProjectIds.has(p.id)),
    ).map(toRemote),
    groups,
    palette: input.palette,
    toolbar: remoteButtons(input.toolbarButtons),
    promptButtons: input.promptBarEnabled
      ? remoteButtons(input.promptButtons)
      : null,
    accounts: input.accounts,
    autoSwitch: input.autoSwitch,
    toolDensity: input.toolDensity,
    activeProjectId: input.activeProjectId,
    activeTabIdByProject: input.activeTabIdByProject,
    reminders: input.reminders,
    artifacts: input.artifacts && remoteArtifacts(input.artifacts),
    sharedSettings: input.sharedSettings,
    sharedProjects: input.sharedProjects,
  };
}

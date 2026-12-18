/**
 * The page's two machines in one sidebar: where a new tab opens, how a tab is
 * closed, which tab is shown, the other machine's data merged with this
 * machine's. Pure, so it is tested without a screen (`hostTabs.test.ts`).
 * `local` is this machine (`localHost()`), passed in so a test picks either.
 */

import { allProjects } from "@/client/clientSidebar";
import { hostName } from "@/lib/hostUi";
import { collectPaneIds, updateTreeRatio } from "@/lib/paneTree";
import { roughRatio, type RemoteSnapshot } from "@/lib/remoteSnapshot";
import { hasFolderHere } from "@/lib/sharedProjects";
import type { Host, PaneTree, Project, Tab } from "@/types";

/** A tab or project of the other machine (it carries its host). */
export function isRemoteHost(host: Host | undefined, local: Host): boolean {
  return host !== undefined && host !== local;
}

/**
 * Where the switch really points: the other machine only while the link to
 * it is up, this one otherwise (the switch shows it too).
 */
export function effectiveNewTabHost(
  chosen: Host,
  connected: boolean,
  local: Host,
): Host {
  return chosen !== local && !connected ? local : chosen;
}

/** Where a new tab of a project opens. */
export type NewTabPlace = "local" | "remote" | "unavailable";

export interface NewTabContext {
  /** The switch, as the user left it. */
  chosen: Host;
  /** The link to the other machine is up. */
  connected: boolean;
  /** Every project the other machine has (its last snapshot): it refuses a
   *  tab in one it lacks. */
  remoteProjectIds: ReadonlySet<string>;
  local: Host;
}

/**
 * A project only the other machine has always opens there, and nowhere when
 * the link is down (its folder is not on this machine). A project of this
 * machine opens on the other one when the switch says so, the link is up and
 * that machine has the project too; else here.
 */
export function newTabPlace(
  project: Pick<Project, "id" | "host">,
  ctx: NewTabContext,
): NewTabPlace {
  if (isRemoteHost(project.host, ctx.local))
    return ctx.connected ? "remote" : "unavailable";
  if (effectiveNewTabHost(ctx.chosen, ctx.connected, ctx.local) === ctx.local)
    return "local";
  return ctx.remoteProjectIds.has(project.id) ? "remote" : "local";
}

/** Where a toolbar button runs: `reuse`, this machine's active pane sitting
 *  on a bare prompt; else a new tab, where `newTabPlace` puts it. */
export type ButtonPlace = "reuse" | NewTabPlace;

/**
 * A toolbar button's click. `reusable`: the active pane is this machine's
 * and free (a bare prompt, no chat, not claimed): the command runs in it.
 * Else the new tab follows the switch as the « + » does.
 */
export function buttonPlace(
  project: Pick<Project, "id" | "host">,
  ctx: NewTabContext,
  reusable: boolean,
): ButtonPlace {
  return reusable ? "reuse" : newTabPlace(project, ctx);
}

/** Every project id the other machine's last snapshot lists. */
export function peerProjectIds(snapshot: RemoteSnapshot | null): Set<string> {
  return new Set(snapshot ? allProjects(snapshot).map((p) => p.id) : []);
}

/** Why a tab cannot be opened or closed there: the sentence for a toast. */
export function awayMessage(action: string, host: Host): string {
  return `${action} : ${hostName(host)} n'est pas joignable.`;
}

/** What the peer link rejects a call with (`peer_link.rs`, `peer_client.rs`). */
const LINK_ERRORS = [
  "the Mac is not connected",
  "pc1 is not connected",
  "the Mac left",
  "pc1 left",
  "the Mac did not answer in time",
  "pc1 did not answer in time",
  "the link to the Mac is busy",
  "the link to pc1 is busy",
  "the Mac is locked",
];

/**
 * Whether a failed call to the other machine failed on the link (away, gone,
 * late, busy, locked), not on that machine's own answer: the toast then says
 * it is unreachable (`awayMessage`) rather than what the call reports.
 */
export function isLinkError(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err);
  return LINK_ERRORS.some((phrase) => text.includes(phrase));
}

/**
 * A failed call to the other machine as its toast says it: unreachable
 * (`awayMessage`) when the link failed, or is known down (`away`), else what
 * the call reported.
 */
export function peerFailureText(
  err: unknown,
  action: string,
  host: Host,
  away = false,
): string {
  if (away || isLinkError(err)) return awayMessage(action, host);
  return err instanceof Error ? err.message : String(err);
}

/** How a tab closes: the other machine's through the link, never here. */
export function closeRoute(
  tab: Pick<Tab, "host">,
  local: Host,
): "local" | "remote" {
  return isRemoteHost(tab.host, local) ? "remote" : "local";
}

/** `tabs` split by how they close: this machine's, and the other's. */
export function splitByRoute(
  tabs: readonly Tab[],
  local: Host,
): { here: Tab[]; there: Tab[] } {
  const here: Tab[] = [];
  const there: Tab[] = [];
  for (const tab of tabs)
    (closeRoute(tab, local) === "local" ? here : there).push(tab);
  return { here, there };
}

/** A tab of the other machine whose link is down: listed, opens nothing. */
export function isTabAway(
  tab: Pick<Tab, "host">,
  connected: boolean,
  local: Host,
): boolean {
  return isRemoteHost(tab.host, local) && !connected;
}

/**
 * The tab shown among a project's `tabs`: the one the page chose (`stored`)
 * while it exists and is reachable, else the first reachable one, else none.
 * A greyed tab is never shown, so a project whose last tab was the other
 * machine's, with its link down, shows nothing (and shows that tab again
 * when the link comes back, `stored` untouched).
 */
export function shownTabId(
  tabs: readonly Tab[],
  stored: string | null | undefined,
  connected: boolean,
  local: Host,
): string | null {
  const reachable = tabs.filter((t) => !isTabAway(t, connected, local));
  if (stored && reachable.some((t) => t.id === stored)) return stored;
  return reachable[0]?.id ?? null;
}

/** This machine's projects, then the other machine's own (ids not here). */
export function mergeProjects(
  local: readonly Project[],
  remote: readonly Project[],
): Project[] {
  if (remote.length === 0) return local as Project[];
  const ids = new Set(local.map((p) => p.id));
  // After the local ones in the ungrouped list, in the remote order.
  let order = local.reduce((max, p) => Math.max(max, p.order), -1) + 1;
  const extra = remote
    .filter((p) => !ids.has(p.id))
    .map((p) => ({ ...p, order: order++ }));
  return extra.length === 0 ? (local as Project[]) : [...local, ...extra];
}

/**
 * The sidebar's projects. `list` is the list common to both machines
 * (`sharedProjects.ts`): a project with a folder here is this machine's; one
 * without lives on the other machine, as a remote-only project did, but in
 * its own place and workspace: tagged with that machine, its folder there as
 * tooltip, and that machine's « Actifs » place until one is chosen here.
 * Then the other machine's projects outside the list (`remote`: a machine
 * built before 18/12/2026, or a project deleted here whose tabs still run
 * there).
 */
export function sidebarProjects(
  list: readonly Project[],
  remote: readonly Project[],
  local: Host,
): Project[] {
  const there: Host = local === "mac" ? "pc1" : "mac";
  const byId = new Map(remote.map((p) => [p.id, p]));
  const shown = list.map((p): Project => {
    if (hasFolderHere(p)) return p;
    const theirs = byId.get(p.id);
    return {
      ...p,
      host: there,
      path: theirs?.path ?? "",
      activeOrder: p.activeOrder ?? theirs?.activeOrder,
    };
  });
  return mergeProjects(shown, remote);
}

/** This machine's tabs, then the other machine's (ids not here). */
export function mergeTabs(
  local: readonly Tab[],
  remote: readonly Tab[],
): Tab[] {
  if (remote.length === 0) return local as Tab[];
  const ids = new Set(local.map((t) => t.id));
  return [...local, ...remote.filter((t) => !ids.has(t.id))];
}

/**
 * The « Active » list with the projects the other machine has tabs open in:
 * its tabs are listed there, whether or not anyone typed in them here.
 */
export function withRemoteActive(
  active: ReadonlySet<string>,
  remoteTabs: readonly Tab[],
): ReadonlySet<string> {
  if (remoteTabs.every((t) => active.has(t.projectId))) return active;
  return new Set([...active, ...remoteTabs.map((t) => t.projectId)]);
}

/**
 * The selection the phone and the saved state may carry: a project or tab
 * of the other machine is no one's but this page's, so it is left out (a
 * client device would resolve no project from it).
 */
export function localSelection(
  activeProjectId: string | null,
  activeTabIdByProject: Readonly<Record<string, string>>,
  projects: readonly Pick<Project, "id">[],
  tabs: readonly Pick<Tab, "id">[],
): {
  activeProjectId: string | null;
  activeTabIdByProject: Record<string, string>;
} {
  const projectIds = new Set(projects.map((p) => p.id));
  const tabIds = new Set(tabs.map((t) => t.id));
  const byProject: Record<string, string> = {};
  for (const [projectId, tabId] of Object.entries(activeTabIdByProject))
    if (projectIds.has(projectId) && tabIds.has(tabId))
      byProject[projectId] = tabId;
  return {
    activeProjectId:
      activeProjectId && projectIds.has(activeProjectId)
        ? activeProjectId
        : null,
    activeTabIdByProject: byProject,
  };
}

/**
 * The page's own focus inside the other machine's tabs: `focused` (tab id,
 * pane id) replaces the active pane the snapshot names, while that pane is
 * still in the tab. A local tab is returned as it is.
 */
export function withFocusedPanes(
  tabs: readonly Tab[],
  focused: Readonly<Record<string, string>>,
  local: Host,
): Tab[] {
  return tabs.map((tab) => {
    const paneId = focused[tab.id];
    if (
      !paneId ||
      !isRemoteHost(tab.host, local) ||
      paneId === tab.activePaneId ||
      !collectPaneIds(tab.tree).includes(paneId)
    )
      return tab;
    return { ...tab, activePaneId: paneId };
  });
}

/**
 * The other machine's tab holding `paneId`, for its notification's « open
 * in Arkadia » (a pc1 session's popup on the Mac). Null when no tab of the
 * other machine has it (closed there since).
 */
export function remoteTabOfPane(
  remoteTabs: readonly Tab[],
  paneId: string,
): Tab | null {
  return (
    remoteTabs.find((tab) => collectPaneIds(tab.tree).includes(paneId)) ?? null
  );
}

// ─── A tab asked of the other machine ────────────────────────────────────────

/** How long a requested tab is waited for before the wait is dropped. */
export const PENDING_TAB_MS = 8000;

/** A tab asked of the other machine, shown when it arrives in its snapshot. */
export interface PendingTab {
  projectId: string;
  /** The project's tabs there when it was asked: none of them is the new one. */
  knownIds: ReadonlySet<string>;
  /** `Date.now()` past which the wait is over. */
  until: number;
  /** The id its answer gave, when it did: then only that tab counts. */
  tabId?: string;
}

export function pendingTab(
  projectId: string,
  remoteTabs: readonly Tab[],
  now: number,
): PendingTab {
  return {
    projectId,
    knownIds: new Set(
      remoteTabs.filter((t) => t.projectId === projectId).map((t) => t.id),
    ),
    until: now + PENDING_TAB_MS,
  };
}

export type PendingArrival =
  | { status: "arrived"; tabId: string }
  | { status: "waiting" }
  | { status: "lapsed" };

/**
 * Whether the asked tab is in the snapshot: the one its answer named, else
 * the first tab of the project that was not there at the request. A tab that
 * arrives with the last second left still counts (the snapshot is read
 * before the clock).
 */
export function settlePending(
  pending: PendingTab,
  remoteTabs: readonly Tab[],
  now: number,
): PendingArrival {
  const arrived = remoteTabs.find((t) =>
    pending.tabId
      ? t.id === pending.tabId
      : t.projectId === pending.projectId && !pending.knownIds.has(t.id),
  );
  if (arrived) return { status: "arrived", tabId: arrived.id };
  return now < pending.until ? { status: "waiting" } : { status: "lapsed" };
}

/** The tab id the other machine's answer to `newTab` names, if it does. */
export function answeredTabId(result: unknown): string | undefined {
  const id = (result as { tabId?: unknown } | null | undefined)?.tabId;
  return typeof id === "string" && id !== "" ? id : undefined;
}

/** The other machine's refusal in its answer (`RemoteActionResult.error`). */
export function answeredError(result: unknown): string | undefined {
  const why = (result as { error?: unknown } | null | undefined)?.error;
  return typeof why === "string" && why !== "" ? why : undefined;
}

// ─── A split of the other machine's tab dragged here ─────────────

/**
 * A split of a tab of the other machine, dragged here: shown at the drag's
 * ratio until that machine's snapshot carries it (`setRatio`, sent on
 * release). The snapshot rounds ratios to a tenth (`roughRatio`).
 */
export interface PendingRatio {
  /** The split, from the tree's root (`updateTreeRatio`). */
  path: readonly number[];
  /** The drag's ratio, shown meanwhile. */
  ratio: number;
  /**
   * The snapshot's ratios that keep it shown: the split's before the drag
   * (not applied yet), and an earlier drag's still on its way.
   */
  keep: readonly number[];
  /** Released, its `setRatio` sent: the next drag starts a new one. */
  settled: boolean;
}

/** By tab id. */
export type PendingRatios = Readonly<Record<string, readonly PendingRatio[]>>;

/** Two ratios the same once through JSON and rounding. */
function sameRatio(a: number, b: number): boolean {
  return Math.abs(a - b) < 1e-6;
}

function samePath(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((step, i) => step === b[i]);
}

/** The ratio of the split at `path`, null when no split is there. */
export function splitRatioAt(
  tree: PaneTree,
  path: readonly number[],
): number | null {
  let node = tree;
  for (const step of path) {
    if (node.kind !== "split") return null;
    node = step === 0 ? node.first : node.second;
  }
  return node.kind === "split" ? node.ratio : null;
}

function withTabRatios(
  pending: PendingRatios,
  tabId: string,
  list: readonly PendingRatio[],
): PendingRatios {
  const next = { ...pending };
  if (list.length === 0) delete next[tabId];
  else next[tabId] = list;
  return next;
}

/**
 * A drag's move on the split at `path` of tab `tabId`, whose snapshot tree
 * is `tree`. Its first move remembers what the snapshot shows (and an
 * earlier drag's ratio still on its way); the next ones only move it.
 */
export function dragRatio(
  pending: PendingRatios,
  tabId: string,
  tree: PaneTree,
  path: readonly number[],
  ratio: number,
): PendingRatios {
  const shown = splitRatioAt(tree, path);
  if (shown === null) return pending;
  const list = pending[tabId] ?? [];
  const old = list.find((p) => samePath(p.path, path));
  const entry: PendingRatio =
    old && !old.settled
      ? { ...old, ratio }
      : {
          path: [...path],
          ratio,
          keep: old ? [shown, roughRatio(old.ratio)] : [shown],
          settled: false,
        };
  return withTabRatios(pending, tabId, [
    ...list.filter((p) => p !== old),
    entry,
  ]);
}

/** The drag released at `ratio`: its `setRatio` leaves now. */
export function settleRatio(
  pending: PendingRatios,
  tabId: string,
  path: readonly number[],
  ratio: number,
): PendingRatios {
  const list = pending[tabId];
  if (!list?.some((p) => samePath(p.path, path))) return pending;
  return withTabRatios(
    pending,
    tabId,
    list.map((p) =>
      samePath(p.path, path) ? { ...p, ratio, settled: true } : p,
    ),
  );
}

/**
 * Its `setRatio` at `ratio` failed: the split goes back to the snapshot's,
 * unless a new drag of it is already under way.
 */
export function dropRatio(
  pending: PendingRatios,
  tabId: string,
  path: readonly number[],
  ratio: number,
): PendingRatios {
  const list = pending[tabId];
  const failed = (p: PendingRatio) =>
    samePath(p.path, path) && p.settled && p.ratio === ratio;
  if (!list?.some(failed)) return pending;
  return withTabRatios(
    pending,
    tabId,
    list.filter((p) => !failed(p)),
  );
}

/**
 * The dragged splits a new snapshot leaves: one whose snapshot ratio is
 * still the old one (not applied yet) or the drag's own to a tenth (applied)
 * stays; any other value (moved over there, another layout), a split or tab
 * gone, and it is forgotten. Applied and released, only its own ratio keeps
 * it. The same object when nothing changed.
 */
export function reconcileRatios(
  pending: PendingRatios,
  remoteTabs: readonly Tab[],
): PendingRatios {
  let next: Record<string, readonly PendingRatio[]> | null = null;
  for (const [tabId, list] of Object.entries(pending)) {
    const tree = remoteTabs.find((t) => t.id === tabId)?.tree;
    const kept: PendingRatio[] = [];
    let changed = false;
    for (const p of list) {
      const shown = tree ? splitRatioAt(tree, p.path) : null;
      if (shown === null) {
        changed = true;
        continue;
      }
      if (sameRatio(shown, roughRatio(p.ratio))) {
        if (p.settled && p.keep.length > 0) {
          kept.push({ ...p, keep: [] });
          changed = true;
        } else kept.push(p);
      } else if (p.keep.some((k) => sameRatio(k, shown))) kept.push(p);
      else changed = true;
    }
    if (!changed) continue;
    next ??= { ...pending };
    if (kept.length === 0) delete next[tabId];
    else next[tabId] = kept;
  }
  return next ?? pending;
}

/** The other machine's tabs with their dragged splits as dragged here. */
export function withPendingRatios(
  remoteTabs: readonly Tab[],
  pending: PendingRatios,
): readonly Tab[] {
  if (Object.keys(pending).length === 0) return remoteTabs;
  return remoteTabs.map((tab) => {
    const list = pending[tab.id];
    if (!list) return tab;
    let tree = tab.tree;
    for (const p of list) tree = updateTreeRatio(tree, [...p.path], p.ratio);
    return { ...tab, tree };
  });
}

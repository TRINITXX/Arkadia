/**
 * One list of projects and workspaces for pc1 and the Mac, each machine with
 * its own folders (Alexis's choice of 17/12/2026).
 *
 * Common, both ways: which projects and workspaces exist, a project's name,
 * colour, sidebar order (`order`, `rootOrder`) and workspace, a workspace's
 * name, icon and order. Per machine: a project's folder (`path`, empty when
 * this machine has none: the project then lives on the other machine, as its
 * tabs do), the « Actifs » order (`activeOrder`) and a workspace's fold.
 *
 * Each machine puts its list and the date of each entry's last change in the
 * snapshot it already publishes (`RemoteSnapshot.sharedProjects`); per
 * project and per workspace, the newest change wins. A deletion leaves a
 * tombstone, dated too, so the other machine's copy does not bring it back.
 * Pure, so it is tested without a screen (`sharedProjects.test.ts`).
 */

import { syncedMacFolder, syncedPc1Folder } from "@/lib/macProject";
import type { Host, Project, Workspace } from "@/types";

/** Unix ms of each entry's last change, by id; a missing id is 0. */
export type DateMap = Readonly<Record<string, number>>;

export interface ProjectSync {
  /** Last change of each project's common fields. */
  projects: DateMap;
  /** Last change of each workspace's common fields. */
  workspaces: DateMap;
  /** Tombstones: when each project was deleted. */
  deletedProjects: DateMap;
  /** Tombstones: when each workspace was deleted. */
  deletedWorkspaces: DateMap;
}

export const NO_PROJECT_SYNC: ProjectSync = {
  projects: {},
  workspaces: {},
  deletedProjects: {},
  deletedWorkspaces: {},
};

/** A project as the other machine receives it. */
export interface SharedProject {
  id: string;
  name: string;
  color: string;
  order: number;
  workspaceId: string | null;
  rootOrder?: number;
  /** The sender's folder, empty when it has none: the receiver's guess of
   *  its own (`folderHere`) starts from it. Never taken as is. */
  path: string;
}

export interface SharedWorkspace {
  id: string;
  name: string;
  icon?: string;
  order: number;
}

/** What a snapshot carries (`RemoteSnapshot.sharedProjects`). */
export interface ProjectsPayload {
  projects: SharedProject[];
  workspaces: SharedWorkspace[];
  sync: ProjectSync;
  /** Sent by a debug build only (`fromSameBuild`). */
  debug?: true;
}

/** The project has a folder on this machine (else it lives on the other). */
export function hasFolderHere(project: Pick<Project, "path">): boolean {
  return project.path.trim() !== "";
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

/** `map[id]`, own keys only: an id named after `Object.prototype` reads 0. */
function dateIn(map: DateMap, id: string): number | undefined {
  return Object.prototype.hasOwnProperty.call(map, id) ? map[id] : undefined;
}

function isDate(raw: unknown): raw is number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0;
}

/** A saved date map, read with the store's caution: bad entries are dropped. */
function readDates(raw: unknown): DateMap {
  if (!isRecord(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw).filter(([, at]) => isDate(at)),
  ) as DateMap;
}

/** The saved sync state (`store.json`'s `projectSync`); unreadable is empty. */
export function readProjectSync(raw: unknown): ProjectSync {
  const x = isRecord(raw) ? raw : {};
  return {
    projects: readDates(x.projects),
    workspaces: readDates(x.workspaces),
    deletedProjects: readDates(x.deletedProjects),
    deletedWorkspaces: readDates(x.deletedWorkspaces),
  };
}

/**
 * A project deleted (by the other machine, or here) but kept in the list
 * because its tabs still run here: its tombstone is as new as its last
 * change. It is not sent, not dated, and leaves once its last tab closes.
 */
export function isProjectDead(sync: ProjectSync, id: string): boolean {
  const deleted = dateIn(sync.deletedProjects, id);
  return deleted !== undefined && deleted >= (dateIn(sync.projects, id) ?? 0);
}

/**
 * The saved dates, completed on pc1 for the entries that have none (the
 * lists as they were before the common one, 17/12/2026): pc1 gives each a
 * date of 1 ms, which beats the Mac's missing date (0) and loses to any
 * real change on either machine, so pc1's names, colours and order win the
 * first exchange. `isMac`: this machine is the Mac, which dates nothing.
 */
export function seedProjectSync(
  sync: ProjectSync,
  projects: readonly Project[],
  workspaces: readonly Workspace[],
  isMac: boolean,
): ProjectSync {
  if (isMac) return sync;
  const seed = (
    map: DateMap,
    deleted: DateMap,
    ids: readonly string[],
  ): DateMap => {
    const missing = ids.filter(
      (id) =>
        dateIn(map, id) === undefined && dateIn(deleted, id) === undefined,
    );
    if (missing.length === 0) return map;
    return { ...map, ...Object.fromEntries(missing.map((id) => [id, 1])) };
  };
  const p = seed(
    sync.projects,
    sync.deletedProjects,
    projects.map((x) => x.id),
  );
  const w = seed(
    sync.workspaces,
    sync.deletedWorkspaces,
    workspaces.map((x) => x.id),
  );
  if (p === sync.projects && w === sync.workspaces) return sync;
  return { ...sync, projects: p, workspaces: w };
}

/** A project's common fields, as one comparable string. */
function projectKey(p: Project): string {
  return JSON.stringify([
    p.name,
    p.color,
    p.order,
    p.workspaceId ?? null,
    p.rootOrder ?? null,
  ]);
}

/** A workspace's common fields, as one comparable string. */
function workspaceKey(w: Workspace): string {
  return JSON.stringify([w.name, w.icon ?? null, w.order]);
}

/** The common fields last seen of each entry, to tell what the user changed. */
export interface Baseline {
  projects: ReadonlyMap<string, string>;
  workspaces: ReadonlyMap<string, string>;
}

export function baselineOf(
  projects: readonly Project[],
  workspaces: readonly Workspace[],
): Baseline {
  return {
    projects: new Map(projects.map((p) => [p.id, projectKey(p)])),
    workspaces: new Map(workspaces.map((w) => [w.id, workspaceKey(w)])),
  };
}

/**
 * `base` with the entries that changed from `before` to `after` (a merge)
 * seen as they are in `after`, and those `after` lost forgotten. The other
 * entries keep what `base` held: a change the user made meanwhile, not yet
 * dated, still differs from it and gets dated.
 */
export function rebaseline(
  base: Baseline,
  before: Baseline,
  after: Baseline,
): Baseline {
  const update = (
    seen: ReadonlyMap<string, string>,
    was: ReadonlyMap<string, string>,
    now: ReadonlyMap<string, string>,
  ): ReadonlyMap<string, string> => {
    const next = new Map(seen);
    for (const [id, key] of now) if (was.get(id) !== key) next.set(id, key);
    for (const id of was.keys()) if (!now.has(id)) next.delete(id);
    return next;
  };
  return {
    projects: update(base.projects, before.projects, after.projects),
    workspaces: update(base.workspaces, before.workspaces, after.workspaces),
  };
}

/** `at` moved to `now`, never at or before what it already holds. */
function later(at: number | undefined, now: number): number {
  return Math.max(now, (at ?? 0) + 1);
}

/**
 * The dates with every entry whose common fields differ from `base` (or that
 * `base` lacks: added here) dated `now`. A path, a fold or an « Actifs »
 * order is not common and dates nothing; nor does a dead project. Removals
 * date nothing either: only `markDeleted` (the user's delete) does, so a
 * project that left the list for any other reason comes back from the other
 * machine instead of being deleted on it. Same object when nothing changed.
 */
export function stampLocalChanges(
  base: Baseline,
  projects: readonly Project[],
  workspaces: readonly Workspace[],
  sync: ProjectSync,
  now: number,
): ProjectSync {
  const stamp = (
    map: DateMap,
    entries: readonly { id: string; key: string; skip: boolean }[],
    seen: ReadonlyMap<string, string>,
  ): DateMap => {
    const changed = entries.filter((e) => !e.skip && seen.get(e.id) !== e.key);
    if (changed.length === 0) return map;
    return {
      ...map,
      ...Object.fromEntries(
        changed.map((e) => [e.id, later(dateIn(map, e.id), now)]),
      ),
    };
  };
  const p = stamp(
    sync.projects,
    projects.map((x) => ({
      id: x.id,
      key: projectKey(x),
      skip: isProjectDead(sync, x.id),
    })),
    base.projects,
  );
  const w = stamp(
    sync.workspaces,
    workspaces.map((x) => ({ id: x.id, key: workspaceKey(x), skip: false })),
    base.workspaces,
  );
  if (p === sync.projects && w === sync.workspaces) return sync;
  return { ...sync, projects: p, workspaces: w };
}

/** The user deleted a project or a workspace here, `now`: its tombstone. */
export function markDeleted(
  sync: ProjectSync,
  kind: "project" | "workspace",
  id: string,
  now: number,
): ProjectSync {
  const [dates, deleted] =
    kind === "project"
      ? [sync.projects, sync.deletedProjects]
      : [sync.workspaces, sync.deletedWorkspaces];
  const at = Math.max(
    later(dateIn(dates, id), now),
    later(dateIn(deleted, id), now),
  );
  const next = { ...deleted, [id]: at };
  return kind === "project"
    ? { ...sync, deletedProjects: next }
    : { ...sync, deletedWorkspaces: next };
}

/**
 * What this machine sends: its live entries, their dates and tombstones.
 * `debug`: this is a debug build, which says so (`fromSameBuild`).
 */
export function projectsPayload(
  projects: readonly Project[],
  workspaces: readonly Workspace[],
  sync: ProjectSync,
  debug = false,
): ProjectsPayload {
  return {
    projects: projects
      .filter((p) => !isProjectDead(sync, p.id))
      .map((p) => ({
        id: p.id,
        name: p.name,
        color: p.color,
        order: p.order,
        workspaceId: p.workspaceId ?? null,
        ...(p.rootOrder === undefined ? {} : { rootOrder: p.rootOrder }),
        path: p.path,
      })),
    workspaces: workspaces.map((w) => ({
      id: w.id,
      name: w.name,
      ...(w.icon === undefined ? {} : { icon: w.icon }),
      order: w.order,
    })),
    sync,
    ...(debug ? { debug: true as const } : {}),
  };
}

/**
 * The other machine's list comes from a build of the same kind as this one.
 * The Mac's debug app (`scripts/mac-check.sh run`) links to the real pc1
 * (`peer-link.dev.json`) and shares the installed app's store, where it
 * keeps its dates apart (`projectSyncDebug`, `store.ts`): a test rename or
 * deletion there must never reach pc1's daily list, nor pc1's list
 * overwrite a test one. A debug build and a release one never exchange
 * their lists.
 */
export function fromSameBuild(raw: unknown, debug: boolean): boolean {
  return isRecord(raw) && (raw.debug === true) === debug;
}

// ─── What comes from the other machine ──────────────────────────────────────

/** More than Alexis will ever have: bounds what a bad peer can make us hold.
 *  Tombstones are never purged: past `MAX_TOMBSTONES` a payload is refused
 *  whole (decades of deletions at Alexis's pace; purge them if it nears). */
const MAX_ENTRIES = 2000;
const MAX_TOMBSTONES = 50_000;
const MAX_ID = 200;
const MAX_NAME = 500;
const MAX_PATH = 4096;
/** A CSS colour as the sidebar sets it (a style object, never markup):
 *  `#4f9dff`, `red`, `rgb(1 2 3 / 50%)`, `hsl(…)`. No `;`, quote or brace. */
const COLOR_RE = /^[#a-zA-Z0-9(),.%/ -]{1,40}$/;

function text(raw: unknown, max: number): string | undefined {
  return typeof raw === "string" && raw.length <= max ? raw : undefined;
}

function id(raw: unknown): string | undefined {
  const s = text(raw, MAX_ID);
  return s && s !== "__proto__" ? s : undefined;
}

function isOrder(raw: unknown): raw is number {
  return typeof raw === "number" && Number.isFinite(raw);
}

/** The dates whose id and value read well; a bad one is dropped alone. */
function strictDates(raw: unknown, max: number): DateMap | undefined {
  if (!isRecord(raw)) return undefined;
  const entries = Object.entries(raw);
  if (entries.length > max) return undefined;
  return Object.fromEntries(
    entries.filter(([key, at]) => id(key) !== undefined && isDate(at)),
  ) as DateMap;
}

function strictProject(raw: unknown): SharedProject | undefined {
  if (!isRecord(raw)) return undefined;
  const pid = id(raw.id);
  const name = text(raw.name, MAX_NAME);
  const color = text(raw.color, 40);
  const path = text(raw.path, MAX_PATH);
  if (pid === undefined || name === undefined || path === undefined)
    return undefined;
  if (color === undefined || !COLOR_RE.test(color)) return undefined;
  if (!isOrder(raw.order)) return undefined;
  const ws = raw.workspaceId === null ? null : id(raw.workspaceId);
  if (ws === undefined) return undefined;
  if (raw.rootOrder !== undefined && !isOrder(raw.rootOrder)) return undefined;
  return {
    id: pid,
    name,
    color,
    order: raw.order,
    workspaceId: ws,
    ...(raw.rootOrder === undefined ? {} : { rootOrder: raw.rootOrder }),
    path,
  };
}

function strictWorkspace(raw: unknown): SharedWorkspace | undefined {
  if (!isRecord(raw)) return undefined;
  const wid = id(raw.id);
  const name = text(raw.name, MAX_NAME);
  if (wid === undefined || name === undefined || !isOrder(raw.order))
    return undefined;
  if (raw.icon !== undefined && text(raw.icon, MAX_NAME) === undefined)
    return undefined;
  return {
    id: wid,
    name,
    ...(raw.icon === undefined ? {} : { icon: raw.icon as string }),
    order: raw.order,
  };
}

/**
 * Each entry checked; a bad one, or an id seen before, is dropped alone: one
 * odd project (a colour typed by hand) must never keep the whole list from
 * syncing. Dropping is safe: only a tombstone deletes, a missing entry never.
 */
function strictList<T extends { id: string }>(
  raw: unknown,
  check: (raw: unknown) => T | undefined,
): T[] | undefined {
  if (!Array.isArray(raw) || raw.length > MAX_ENTRIES) return undefined;
  const out: T[] = [];
  const ids = new Set<string>();
  for (const item of raw) {
    const entry = check(item);
    if (!entry || ids.has(entry.id)) continue;
    ids.add(entry.id);
    out.push(entry);
  }
  return out;
}

/**
 * Strict check of what the other machine sends (`unknown`: it comes off the
 * wire, from a build of any age). A wrong shape (no list, too many entries)
 * refuses the payload whole; a bad entry is dropped alone (`strictList`),
 * as a bad date is. What comes back is rebuilt field by field.
 */
export function validateProjectsPayload(
  raw: unknown,
): ProjectsPayload | undefined {
  if (!isRecord(raw) || !isRecord(raw.sync)) return undefined;
  const projects = strictList(raw.projects, strictProject);
  const workspaces = strictList(raw.workspaces, strictWorkspace);
  const s = raw.sync;
  const p = strictDates(s.projects, MAX_TOMBSTONES);
  const w = strictDates(s.workspaces, MAX_TOMBSTONES);
  const dp = strictDates(s.deletedProjects, MAX_TOMBSTONES);
  const dw = strictDates(s.deletedWorkspaces, MAX_TOMBSTONES);
  if (!projects || !workspaces || !p || !w || !dp || !dw) return undefined;
  return {
    projects,
    workspaces,
    sync: {
      projects: p,
      workspaces: w,
      deletedProjects: dp,
      deletedWorkspaces: dw,
    },
  };
}

export interface ProjectsMerge {
  projects: Project[];
  workspaces: Workspace[];
  /** The dates after the merge: an adopted entry takes the date it came
   *  with, never a new one (a fresh date would be echoed back and forth). */
  sync: ProjectSync;
}

/**
 * The lists after taking the other machine's `incoming` payload, or null when
 * there is nothing to take (or it is refused whole). Per entry, the newest
 * date wins:
 * - a received change newer than ours replaces the common fields (the folder,
 *   the « Actifs » order and the fold stay this machine's);
 * - an entry we lack and have no newer tombstone of is added, whatever its
 *   date (the first exchange is a union); a new project has no folder here
 *   (`folderHere` finds one, when it can, after the merge);
 * - a received tombstone at least as new as our last change deletes the
 *   entry, except a project with tabs open here (`keep`): it stays, dead
 *   (`isProjectDead`), so no tab closes and no session stops;
 * - a project whose workspace is gone falls back to the ungrouped ones.
 */
export function mergeSharedProjects(
  incoming: unknown,
  projects: readonly Project[],
  workspaces: readonly Workspace[],
  sync: ProjectSync,
  keep: ReadonlySet<string>,
): ProjectsMerge | null {
  const theirs = validateProjectsPayload(incoming);
  if (!theirs) return null;
  let changed = false;
  const at = {
    p: new Map(Object.entries(sync.projects)),
    w: new Map(Object.entries(sync.workspaces)),
    dp: new Map(Object.entries(sync.deletedProjects)),
    dw: new Map(Object.entries(sync.deletedWorkspaces)),
  };
  const raise = (map: Map<string, number>, key: string, date: number) => {
    if (date <= (map.get(key) ?? -1)) return;
    map.set(key, date);
    changed = true;
  };

  // Workspaces first: a received project may name a new one.
  const wsById = new Map(workspaces.map((w) => [w.id, w]));
  for (const [wid, t] of Object.entries(theirs.sync.deletedWorkspaces)) {
    raise(at.dw, wid, t);
    if (wsById.has(wid) && t >= (at.w.get(wid) ?? 0)) {
      wsById.delete(wid);
      changed = true;
    }
  }
  for (const tw of theirs.workspaces) {
    const d = dateIn(theirs.sync.workspaces, tw.id) ?? 0;
    const tomb = at.dw.get(tw.id);
    if (tomb !== undefined && d <= tomb) continue;
    const mine = wsById.get(tw.id);
    if (mine && d <= (at.w.get(tw.id) ?? 0)) continue;
    const next: Workspace = {
      ...(mine ?? { collapsed: false }),
      id: tw.id,
      name: tw.name,
      order: tw.order,
    };
    if (tw.icon === undefined) delete next.icon;
    else next.icon = tw.icon;
    wsById.set(tw.id, next);
    raise(at.w, tw.id, d);
    changed = true;
  }

  const byId = new Map(projects.map((p) => [p.id, p]));
  for (const [pid, t] of Object.entries(theirs.sync.deletedProjects)) {
    raise(at.dp, pid, t);
    if (byId.has(pid) && !keep.has(pid) && t >= (at.p.get(pid) ?? 0)) {
      byId.delete(pid);
      changed = true;
    }
  }
  for (const tp of theirs.projects) {
    const d = dateIn(theirs.sync.projects, tp.id) ?? 0;
    const tomb = at.dp.get(tp.id);
    if (tomb !== undefined && d <= tomb) continue;
    const mine = byId.get(tp.id);
    if (mine && d <= (at.p.get(tp.id) ?? 0)) continue;
    const next: Project = {
      ...(mine ?? { path: "" }),
      id: tp.id,
      name: tp.name,
      color: tp.color,
      order: tp.order,
      workspaceId: tp.workspaceId,
    };
    if (tp.rootOrder === undefined) delete next.rootOrder;
    else next.rootOrder = tp.rootOrder;
    byId.set(tp.id, next);
    raise(at.p, tp.id, d);
    changed = true;
  }

  for (const [pid, p] of byId) {
    if (p.workspaceId && !wsById.has(p.workspaceId)) {
      byId.set(pid, { ...p, workspaceId: null });
      changed = true;
    }
  }

  if (!changed) return null;
  return {
    projects: [...byId.values()],
    workspaces: [...wsById.values()],
    sync: {
      projects: Object.fromEntries(at.p),
      workspaces: Object.fromEntries(at.w),
      deletedProjects: Object.fromEntries(at.dp),
      deletedWorkspaces: Object.fromEntries(at.dw),
    },
  };
}

/**
 * The dead projects (`isProjectDead`) that nothing holds here any more leave
 * the list; their tombstone stays. `keep`: the projects with a tab open, one
 * opening, or one in the session left to restore. Same array when none goes.
 */
export function dropDeadProjects(
  projects: readonly Project[],
  sync: ProjectSync,
  keep: ReadonlySet<string>,
): readonly Project[] {
  const gone = projects.filter(
    (p) => !keep.has(p.id) && isProjectDead(sync, p.id),
  );
  if (gone.length === 0) return projects;
  return projects.filter((p) => !gone.includes(p));
}

/**
 * The projects with no folder here that the other machine has one for: the
 * ones whose folder this machine may find (`folderHere`).
 */
export function foldersToFind(
  projects: readonly Project[],
  incoming: ProjectsPayload,
): { id: string; theirPath: string }[] {
  const theirs = new Map(incoming.projects.map((p) => [p.id, p.path]));
  const out: { id: string; theirPath: string }[] = [];
  for (const p of projects) {
    const path = theirs.get(p.id);
    if (!hasFolderHere(p) && path && path.trim() !== "")
      out.push({ id: p.id, theirPath: path });
  }
  return out;
}

/** Two spellings of one folder (slashes, case, a trailing slash). */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string) =>
    p.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return norm(a) !== "" && norm(a) === norm(b);
}

/**
 * The folder a project of the other machine has on this one (`here`), by
 * the rule of the Mac's import (`Desktop\\X` on pc1 is `~/Projets/X` on the
 * Mac, and back): null outside the synced places. Only a candidate: the
 * caller checks it exists. `dirs` are this machine's home and Desktop.
 */
export function folderHere(
  theirPath: string,
  here: Host,
  dirs: { home: string; desktop: string },
): string | null {
  return here === "mac"
    ? syncedMacFolder(theirPath, dirs.home)
    : syncedPc1Folder(theirPath, dirs.desktop, dirs.home);
}

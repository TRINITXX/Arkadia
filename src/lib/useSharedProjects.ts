import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { desktopDir, homeDir } from "@tauri-apps/api/path";
import { isDebugBuild } from "@/lib/buildKind";
import { isMacOS } from "@/lib/platform";
import type { RemoteSnapshot } from "@/lib/remoteSnapshot";
import {
  NO_PROJECT_SYNC,
  baselineOf,
  dropDeadProjects,
  folderHere,
  foldersToFind,
  fromSameBuild,
  hasFolderHere,
  isProjectDead,
  markDeleted,
  mergeSharedProjects,
  projectsPayload,
  rebaseline,
  samePath,
  seedProjectSync,
  stampLocalChanges,
  validateProjectsPayload,
  type Baseline,
  type ProjectSync,
  type ProjectsPayload,
} from "@/lib/sharedProjects";
import type { Project, Workspace } from "@/types";

interface Options {
  /** The store is read: nothing is dated or taken before. */
  loaded: boolean;
  /** The whole common list, projects without a folder here included. */
  projects: Project[];
  workspaces: Workspace[];
  setProjects: Dispatch<SetStateAction<Project[]>>;
  setWorkspaces: Dispatch<SetStateAction<Workspace[]>>;
  /** The projects that a tab open here, or one in the session left to
   *  restore, still needs: a deleted project (`isProjectDead`) stays until
   *  nothing holds it. A tab being opened holds its project with `hold`. */
  keepProjectIds: ReadonlySet<string>;
  /** The other machine's last snapshot (`usePeerState`), null with no link. */
  peer: RemoteSnapshot | null;
}

const idsOf = (projects: readonly Project[]) =>
  new Set(projects.map((p) => p.id));

/** This machine's folder for the other machine's `theirPath`, if it exists. */
async function findFolder(theirPath: string): Promise<string | null> {
  const [home, desktop] = await Promise.all([homeDir(), desktopDir()]);
  const folder = folderHere(theirPath, isMacOS ? "mac" : "pc1", {
    home,
    desktop,
  });
  if (!folder) return null;
  const exists = await invoke<boolean>("path_exists", { path: folder }).catch(
    () => false,
  );
  return exists ? folder : null;
}

/**
 * Keeps the list of projects and workspaces the same on both machines, each
 * with its own folders (`sharedProjects.ts`). What the user changes here is
 * dated by comparing the lists with what was last seen (no call site to
 * remember), except a deletion, which `remove` dates: a project that leaves
 * the list any other way comes back from the other machine instead of being
 * deleted there. What the other machine's snapshot has newer is applied with
 * its own date; a deletion received leaves the project dead in the list
 * while a tab here needs it (open, opening or left to restore), so no
 * session loses its project. A project received without a folder here gets
 * the one the folder rule gives (`folderHere`) when it exists, looked for
 * once per session and per folder of the other machine. A debug build and a
 * release one never exchange their lists (`fromSameBuild`).
 */
export function useSharedProjects({
  loaded,
  projects,
  workspaces,
  setProjects,
  setWorkspaces,
  keepProjectIds,
  peer,
}: Options): {
  sync: ProjectSync;
  /** At load: the saved lists and dates, seeded for the first exchange. */
  load: (
    projects: readonly Project[],
    workspaces: readonly Workspace[],
    saved: ProjectSync,
  ) => void;
  /** The user deleted this project or workspace here, now. */
  remove: (kind: "project" | "workspace", id: string) => void;
  /** These projects are getting a tab (`spawnTabFor`, a restore): a deleted
   *  one stays until the returned release, called once the tab is open or
   *  has failed to. */
  hold: (projectIds: readonly string[]) => () => void;
  /** What goes into the snapshot; undefined until the store is read and
   *  the kind of build known. */
  payload: ProjectsPayload | undefined;
} {
  const [sync, setSync] = useState<ProjectSync>(NO_PROJECT_SYNC);
  const syncRef = useRef(sync);
  const baseRef = useRef<Baseline | null>(null);
  // Read by the effects below: declared before them, the order matters.
  const listsRef = useRef({ projects, workspaces });
  const keepRef = useRef(keepProjectIds);
  useEffect(() => {
    listsRef.current = { projects, workspaces };
    keepRef.current = keepProjectIds;
  }, [projects, workspaces, keepProjectIds]);
  // Whether this is a debug build (`fromSameBuild`): nothing is sent or
  // taken until it is known.
  const [debug, setDebug] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    void isDebugBuild().then((d) => {
      if (live) setDebug(d);
    });
    return () => {
      live = false;
    };
  }, []);

  const put = useCallback((next: ProjectSync) => {
    syncRef.current = next;
    setSync(next);
  }, []);

  const load = useCallback(
    (
      saved: readonly Project[],
      savedWorkspaces: readonly Workspace[],
      dates: ProjectSync,
    ) => {
      baseRef.current = baselineOf(saved, savedWorkspaces);
      put(seedProjectSync(dates, saved, savedWorkspaces, isMacOS));
    },
    [put],
  );

  const remove = useCallback(
    (kind: "project" | "workspace", id: string) =>
      put(markDeleted(syncRef.current, kind, id, Date.now())),
    [put],
  );

  // Projects getting a tab, by how many tabs: read when a dead one may go.
  const holds = useRef(new Map<string, number>());
  const [released, setReleased] = useState(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const hold = useCallback((projectIds: readonly string[]) => {
    for (const id of projectIds)
      holds.current.set(id, (holds.current.get(id) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      let deadFreed = false;
      for (const id of projectIds) {
        const n = (holds.current.get(id) ?? 0) - 1;
        if (n > 0) holds.current.set(id, n);
        else {
          holds.current.delete(id);
          if (isProjectDead(syncRef.current, id)) deadFreed = true;
        }
      }
      // A dead project whose tab failed to open goes now, not at the next
      // change of the list.
      if (deadFreed && alive.current) setReleased((n) => n + 1);
    };
  }, []);
  const keptNow = useCallback(
    () => new Set([...keepRef.current, ...holds.current.keys()]),
    [],
  );

  // The user's changes: whatever differs from what was last seen.
  useEffect(() => {
    if (!loaded || !baseRef.current) return;
    const next = stampLocalChanges(
      baseRef.current,
      projects,
      workspaces,
      syncRef.current,
      Date.now(),
    );
    baseRef.current = baselineOf(projects, workspaces);
    if (next !== syncRef.current) put(next);
  }, [loaded, projects, workspaces, put]);

  // The other machine's newer changes, then the folders to look for.
  const received = peer?.sharedProjects;
  const tried = useRef(new Set<string>());
  useEffect(() => {
    if (!loaded || !baseRef.current || received === undefined) return;
    if (debug === null || !fromSameBuild(received, debug)) return;
    const now = listsRef.current;
    const syncBefore = syncRef.current;
    // Never removes a project: a tombstone makes it dead, and the effect
    // below removes it once nothing holds it (no tab, none opening, none
    // to restore), so a session never loses its project.
    const merge = mergeSharedProjects(
      received,
      now.projects,
      now.workspaces,
      syncBefore,
      idsOf(now.projects),
    );
    const list = merge ? merge.projects : now.projects;
    if (merge) {
      // Seen as received: the stamp effect must not date it. Only the
      // entries the merge changed, so an edit made meanwhile still is.
      baseRef.current = rebaseline(
        baseRef.current,
        baselineOf(now.projects, now.workspaces),
        baselineOf(merge.projects, merge.workspaces),
      );
      put(merge.sync);
      // The lists may have moved since the last render (an update queued
      // and not applied yet): merged again onto the newest. An edit queued
      // on an entry this merge takes is lost, undated (the received change
      // is newer anyway); one on any other entry still gets dated.
      setProjects((prev) =>
        prev === now.projects
          ? merge.projects
          : (mergeSharedProjects(
              received,
              prev,
              merge.workspaces,
              syncBefore,
              idsOf(prev),
            )?.projects ?? prev),
      );
      setWorkspaces((prev) =>
        prev === now.workspaces
          ? merge.workspaces
          : (mergeSharedProjects(
              received,
              now.projects,
              prev,
              syncBefore,
              idsOf(now.projects),
            )?.workspaces ?? prev),
      );
    }
    const theirs = validateProjectsPayload(received);
    if (!theirs) return;
    for (const { id, theirPath } of foldersToFind(list, theirs)) {
      const key = `${id}\n${theirPath}`;
      if (tried.current.has(key)) continue;
      tried.current.add(key);
      void findFolder(theirPath)
        .catch(() => null)
        .then((folder) => {
          if (!folder || !alive.current) return;
          setProjects((prev) =>
            // A folder already some project's here stays that one's.
            prev.some((p) => samePath(p.path, folder))
              ? prev
              : prev.map((p) =>
                  p.id === id && !hasFolderHere(p) ? { ...p, path: folder } : p,
                ),
          );
        });
    }
  }, [loaded, received, debug, put, setProjects, setWorkspaces]);

  // A deleted project leaves once nothing holds it here.
  useEffect(() => {
    if (!loaded) return;
    if (dropDeadProjects(projects, sync, keptNow()) === projects) return;
    setProjects((prev) => {
      const kept = dropDeadProjects(prev, syncRef.current, keptNow());
      return kept === prev ? prev : [...kept];
    });
  }, [loaded, projects, sync, keepProjectIds, released, keptNow, setProjects]);

  const payload = useMemo(
    () =>
      loaded && debug !== null
        ? projectsPayload(projects, workspaces, sync, debug)
        : undefined,
    [loaded, debug, projects, workspaces, sync],
  );
  return { sync, load, remove, hold, payload };
}

// @vitest-environment happy-dom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteSnapshot } from "@/lib/remoteSnapshot";
import {
  NO_PROJECT_SYNC,
  projectsPayload,
  type ProjectSync,
} from "@/lib/sharedProjects";
import type { Project, Workspace } from "@/types";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// A release build on pc1; no folder of the other machine exists here.
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string) =>
    Promise.resolve(cmd === "debug_build" ? false : undefined),
}));
vi.mock("@tauri-apps/api/path", () => ({
  homeDir: () => Promise.resolve("C:\\Users\\x"),
  desktopDir: () => Promise.resolve("C:\\Users\\x\\Desktop"),
}));
vi.mock("@/lib/platform", () => ({ isMacOS: false }));

const { useSharedProjects } = await import("@/lib/useSharedProjects");

const project = (id: string): Project => ({
  id,
  name: id,
  path: `C:\\Users\\x\\Desktop\\${id}`,
  color: "#ff6b6b",
  order: 0,
});

/** `a` was deleted on the other machine while its tab ran here. */
const DEAD_A: ProjectSync = {
  ...NO_PROJECT_SYNC,
  projects: { a: 100, b: 100 },
  deletedProjects: { a: 300 },
};

type Api = ReturnType<typeof useSharedProjects>;
const api: { current: Api | null; projects: Project[] } = {
  current: null,
  projects: [],
};
let root: Root | null = null;

interface Props {
  loaded: boolean;
  keep: ReadonlySet<string>;
  peer: RemoteSnapshot | null;
}

function Probe({ loaded, keep, peer }: Props) {
  const [projects, setProjects] = useState<Project[]>([
    project("a"),
    project("b"),
  ]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  api.current = useSharedProjects({
    loaded,
    projects,
    workspaces,
    setProjects,
    setWorkspaces,
    keepProjectIds: keep,
    peer,
  });
  api.projects = projects;
  return null;
}

/** Mounted unloaded, then loaded with `saved` as the store's dates. */
async function mount(saved: ProjectSync, keep: ReadonlySet<string>) {
  root = createRoot(document.createElement("div"));
  const render = (props: Props) =>
    act(async () => {
      root?.render(createElement(Probe, props));
    });
  await render({ loaded: false, keep, peer: null });
  await act(async () => {
    api.current?.load(api.projects, [], saved);
    root?.render(createElement(Probe, { loaded: true, keep, peer: null }));
  });
  return render;
}

const ids = () => api.projects.map((p) => p.id).join(",");

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  api.current = null;
});

describe("useSharedProjects", () => {
  it("keeps a project deleted elsewhere while its session waits to be restored", async () => {
    const render = await mount(DEAD_A, new Set(["a"]));
    expect(ids()).toBe("a,b");
    // Restored then closed: nothing holds it any more.
    await render({ loaded: true, keep: new Set(), peer: null });
    expect(ids()).toBe("b");
  });

  it("keeps it while a tab opens, and lets it go if the tab never does", async () => {
    let release = () => {};
    root = createRoot(document.createElement("div"));
    await act(async () => {
      root?.render(
        createElement(Probe, { loaded: false, keep: new Set(), peer: null }),
      );
    });
    await act(async () => {
      release = api.current?.hold(["a"]) ?? release;
      api.current?.load(api.projects, [], DEAD_A);
      root?.render(
        createElement(Probe, { loaded: true, keep: new Set(), peer: null }),
      );
    });
    expect(ids()).toBe("a,b");
    await act(async () => release());
    expect(ids()).toBe("b");
  });

  it("a deletion received never removes a project at once, only once nothing holds it", async () => {
    const live: ProjectSync = { ...NO_PROJECT_SYNC, projects: { a: 100 } };
    const render = await mount(live, new Set(["a"]));
    const peer = {
      sharedProjects: JSON.parse(
        JSON.stringify(
          projectsPayload([], [], { ...live, deletedProjects: { a: 300 } }),
        ),
      ) as unknown,
    } as RemoteSnapshot;
    await render({ loaded: true, keep: new Set(["a"]), peer });
    expect(ids()).toBe("a,b");
    expect(api.current?.payload?.projects.map((p) => p.id)).toEqual(["b"]);
    await render({ loaded: true, keep: new Set(), peer });
    expect(ids()).toBe("b");
  });

  it("never takes a debug build's list in a release one", async () => {
    const render = await mount(NO_PROJECT_SYNC, new Set());
    const peer = {
      sharedProjects: JSON.parse(
        JSON.stringify(
          projectsPayload(
            [project("a"), project("b"), project("c")],
            [],
            { ...NO_PROJECT_SYNC, deletedProjects: { b: 300 } },
            true,
          ),
        ),
      ) as unknown,
    } as RemoteSnapshot;
    await render({ loaded: true, keep: new Set(), peer });
    expect(ids()).toBe("a,b");
    // The build kind is known (the payload is out), and it is not debug.
    expect(api.current?.payload).toBeDefined();
    expect(api.current?.payload?.debug).toBeUndefined();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

/** The plugin store's content, as store.json would hold it. */
const data = new Map<string, unknown>();
vi.mock("@tauri-apps/plugin-store", () => ({
  Store: {
    load: () =>
      Promise.resolve({
        get: (key: string) => Promise.resolve(data.get(key)),
        has: (key: string) => Promise.resolve(data.has(key)),
        set: (key: string, value: unknown) => {
          data.set(key, value);
          return Promise.resolve();
        },
        entries: () => Promise.resolve([...data.entries()]),
        length: () => Promise.resolve(data.size),
      }),
  },
}));
vi.mock("@tauri-apps/api/core", () => ({
  // No file on disk: the durable layer finds nothing to restore.
  invoke: () => Promise.resolve(null),
}));
vi.mock("@/lib/platform", () => ({ isMacOS: false }));

const { loadState, saveState } = await import("@/store");

const project = {
  id: "p1",
  name: "Arkadia",
  path: "C:\\Users\\x\\Desktop\\Arkadia",
  color: "#a8a8a8",
  order: 0,
  workspaceId: null,
};

beforeEach(() => data.clear());

describe("loadState", () => {
  it("loads a store saved with the old « Sur le Mac » project fields", async () => {
    data.set("projects", [{ ...project, onMac: true, macPath: "~/dev/a" }]);
    const state = await loadState({ heal: false });
    expect(state.projects).toHaveLength(1);
    expect(state.projects[0].id).toBe("p1");
    expect(state.projects[0]).not.toHaveProperty("onMac");
    expect(state.projects[0]).not.toHaveProperty("macPath");
  });

  it("opens new tabs on this machine until the switch is used", async () => {
    data.set("projects", []);
    expect((await loadState({ heal: false })).newTabHost).toBe("pc1");
  });

  it("defaults to the Mac on the Mac", async () => {
    vi.resetModules();
    vi.doMock("@/lib/platform", () => ({ isMacOS: true }));
    const onMac = await import("@/store");
    data.set("projects", []);
    expect((await onMac.loadState({ heal: false })).newTabHost).toBe("mac");
    vi.doMock("@/lib/platform", () => ({ isMacOS: false }));
  });

  it("keeps a saved host and ignores a bad one", async () => {
    data.set("projects", []);
    data.set("newTabHost", "mac");
    expect((await loadState({ heal: false })).newTabHost).toBe("mac");
    data.set("newTabHost", "phone");
    expect((await loadState({ heal: false })).newTabHost).toBe("pc1");
  });
});

describe("saveState", () => {
  it("round-trips the host of new tabs", async () => {
    data.set("projects", []);
    const state = await loadState({ heal: false });
    await saveState({ ...state, newTabHost: "mac" });
    expect(data.get("newTabHost")).toBe("mac");
    expect((await loadState({ heal: false })).newTabHost).toBe("mac");
  });

  it("keeps a debug build's project dates apart from the installed app's", async () => {
    const dates = {
      projects: { p1: 5 },
      workspaces: {},
      deletedProjects: { gone: 9 },
      deletedWorkspaces: {},
    };
    data.set("projects", [project]);
    data.set("projectSync", dates);
    vi.resetModules();
    vi.doMock("@/lib/buildKind", () => ({
      isDebugBuild: () => Promise.resolve(true),
    }));
    const debug = await import("@/store");
    const state = await debug.loadState({ heal: false });
    expect(state.projectSync.deletedProjects).toEqual({});
    await debug.saveState({
      ...state,
      projectSync: { ...state.projectSync, deletedProjects: { p1: 7 } },
    });
    // The installed app never reads the test deletion, so never sends it.
    expect(data.get("projectSync")).toEqual(dates);
    expect(data.get("projectSyncDebug")).toMatchObject({
      deletedProjects: { p1: 7 },
    });
    vi.doUnmock("@/lib/buildKind");
    vi.resetModules();
  });
});

import { describe, expect, it } from "vitest";
import {
  SHARED_SETTINGS,
  copySettings,
  filterToolbarButtons,
  findArkadiaProcesses,
  isWindowsOnlyCommand,
  macPathFor,
  mergeAccounts,
  mergeButtons,
  mergeStore,
  planAccounts,
  planProjects,
} from "../../scripts/mac-import-from-pc1.mjs";

const HOME = "/Users/trinitx";
const DESK = "C:\\Users\\TRINITX\\Desktop\\";

function proj(name: string, rel: string, extra: Record<string, unknown> = {}) {
  return {
    id: `proj-${name}`,
    name,
    path: `${DESK}${rel}`,
    color: "#a8a8a8",
    order: 0,
    workspaceId: null,
    ...extra,
  };
}

function action(label: string, command: string, order = 0) {
  return {
    id: `btn-${label}`,
    kind: "action",
    label,
    icon: "play",
    command,
    order,
  };
}

describe("macPathFor", () => {
  it("translates Desktop folders like the « Sur le Mac » rule", () => {
    expect(macPathFor(`${DESK}Claude Desktop\\Arkadia`, HOME)).toBe(
      "/Users/trinitx/Projets/Claude Desktop/Arkadia",
    );
    expect(macPathFor(`${DESK}Transferts\\x`, HOME)).toBe(
      "/Users/trinitx/Transferts/x",
    );
    expect(macPathFor("D:\\Assets IA", HOME)).toBe(
      "/Users/trinitx/Projets/Claude Desktop/Assets IA",
    );
  });

  it("refuses a folder outside the synced places", () => {
    expect(macPathFor("E:\\Work\\Arkadia", HOME)).toBeNull();
    expect(macPathFor("C:\\Users\\TRINITX\\Documents\\x", HOME)).toBeNull();
  });
});

describe("filterToolbarButtons", () => {
  it("flags PowerShell and Windows-only commands", () => {
    expect(isWindowsOnlyCommand("pwsh -File x.ps1")).toBe(true);
    expect(isWindowsOnlyCommand("echo $env:HOME")).toBe(true);
    expect(isWindowsOnlyCommand("npm run a; if ($?) { npm run b }")).toBe(true);
    expect(isWindowsOnlyCommand("Get-ChildItem")).toBe(true);
    expect(isWindowsOnlyCommand("eas update --platform ios --auto")).toBe(
      false,
    );
    expect(isWindowsOnlyCommand("ccd")).toBe(false);
  });

  it("keeps the others, trims folders and lists what it drops", () => {
    const { kept, skipped } = filterToolbarButtons([
      action("ccd", "ccd"),
      action("ps", "pwsh -c x"),
      {
        id: "f1",
        kind: "folder",
        label: "Prod",
        icon: "folder",
        order: 1,
        children: [action("up", "eas update"), action("bad", "run.ps1")],
      },
      {
        id: "f2",
        kind: "folder",
        label: "Win",
        icon: "folder",
        order: 2,
        children: [action("only", "powershell -c x")],
      },
    ]);
    expect(kept.map((b: { label: string }) => b.label)).toEqual([
      "ccd",
      "Prod",
    ]);
    expect(kept[1].children).toHaveLength(1);
    expect(skipped).toEqual([
      "ps : pwsh -c x",
      "Prod / bad : run.ps1",
      "Win / only : powershell -c x",
      "Win (dossier vide)",
    ]);
  });
});

describe("mergeButtons", () => {
  it("appends the imported ones after the Mac's, skipping known ids", () => {
    const own = [action("mine", "ls", 0)];
    const { buttons, added } = mergeButtons(own, [
      action("b", "b", 4),
      action("a", "a", 2),
      action("mine", "ls", 0),
    ]);
    expect(added).toBe(2);
    expect(
      buttons.map((b: { label: string; order: number }) => [b.label, b.order]),
    ).toEqual([
      ["mine", 0],
      ["a", 1],
      ["b", 2],
    ]);
  });
});

describe("planProjects", () => {
  const exists = (p: string) =>
    p.endsWith("/Arkadia") || p.endsWith("/Cockpit");

  it("imports projects whose Mac folder exists and lists the others", () => {
    const plan = planProjects(
      [
        proj("Arkadia", "Claude Desktop\\Arkadia", { workspaceId: "ws1" }),
        proj("Gone", "Claude Desktop\\Gone", { workspaceId: "ws2" }),
        { ...proj("Away", "x"), path: "E:\\Away" },
      ],
      [
        { id: "ws1", name: "A", order: 0, collapsed: false },
        { id: "ws2", name: "B", order: 1, collapsed: false },
      ],
      exists,
      HOME,
    );
    expect(plan.projects.map((p: { path: string }) => p.path)).toEqual([
      "/Users/trinitx/Projets/Claude Desktop/Arkadia",
    ]);
    expect(plan.workspaces.map((w: { id: string }) => w.id)).toEqual(["ws1"]);
    expect(plan.skipped.map((s: { name: string }) => s.name)).toEqual([
      "Gone",
      "Away",
    ]);
  });

  it("drops the « Sur le Mac » settings of an imported project", () => {
    const plan = planProjects(
      [
        proj("Cockpit", "Claude Desktop\\Cockpit", {
          onMac: true,
          macPath: "~/x",
        }),
      ],
      [],
      exists,
      HOME,
    );
    expect(plan.projects[0]).not.toHaveProperty("onMac");
    expect(plan.projects[0]).not.toHaveProperty("macPath");
  });

  it("ungroups a project whose workspace is unknown", () => {
    const plan = planProjects(
      [proj("Cockpit", "Claude Desktop\\Cockpit", { workspaceId: "ghost" })],
      [],
      exists,
      HOME,
    );
    expect(plan.projects[0].workspaceId).toBeNull();
  });
});

describe("mergeStore", () => {
  const macProject = {
    id: "proj-mac",
    name: "mac",
    path: "/Users/trinitx/builds/x",
    color: "#ff6b6b",
    order: 0,
    workspaceId: null,
  };
  const plan = {
    projects: [
      { ...proj("Arkadia", "A"), path: "/Users/trinitx/Projets/A", order: 3 },
      {
        ...proj("Cockpit", "C"),
        path: "/Users/trinitx/Projets/C",
        order: 4,
        workspaceId: "ws1",
      },
    ],
    workspaces: [{ id: "ws1", name: "A", order: 0, collapsed: false }],
    skipped: [],
  };

  it("keeps the Mac's keys and entries, puts them after the imported ones", () => {
    const { store, addedProjects, addedWorkspaces } = mergeStore(
      {
        paletteId: "wez",
        activeProjectId: "proj-mac",
        projects: [macProject],
        workspaces: [],
      },
      plan,
      { promptButtons: [action("p", "go")], toolbarButtons: [] },
    );
    expect(addedProjects).toBe(2);
    expect(addedWorkspaces).toBe(1);
    expect(store.paletteId).toBe("wez");
    expect(store.activeProjectId).toBe("proj-mac");
    const mac = store.projects.find((p: { id: string }) => p.id === "proj-mac");
    expect(mac.order).toBe(4); // after the imported ungrouped project (order 3)
    expect(store.promptButtons).toHaveLength(1);
  });

  it("is idempotent: a second run adds nothing and moves nothing", () => {
    const first = mergeStore(
      { projects: [macProject], workspaces: [] },
      plan,
      {},
    );
    const second = mergeStore(first.store, plan, {});
    expect(second.addedProjects).toBe(0);
    expect(second.addedWorkspaces).toBe(0);
    expect(second.keptProjects).toBe(2);
    expect(second.store).toEqual(first.store);
  });

  it("leaves alone a project already on the Mac under the same folder", () => {
    const own = {
      ...macProject,
      id: "other",
      path: "/users/trinitx/projets/A",
      name: "mine",
    };
    const { store, addedProjects } = mergeStore(
      { projects: [own], workspaces: [] },
      plan,
      {},
    );
    expect(addedProjects).toBe(1);
    expect(
      store.projects.find((p: { id: string }) => p.id === "other").name,
    ).toBe("mine");
  });

  it("moves the Mac's root-level projects with its workspaces", () => {
    const own = { ...macProject, rootOrder: 1 };
    const w = { id: "ws-mac", name: "M", order: 0, collapsed: false };
    const { store } = mergeStore(
      { projects: [own], workspaces: [w] },
      plan,
      {},
    );
    expect(store.workspaces[0].order).toBe(1);
    expect(store.projects[0].rootOrder).toBe(2);
  });

  it("starts from an empty store", () => {
    const { store } = mergeStore({}, plan, {});
    expect(store.projects).toHaveLength(2);
    expect(store.workspaces).toHaveLength(1);
  });
});

describe("copySettings", () => {
  it("copies pc1's tastes and keeps what belongs to the Mac", () => {
    const mac = {
      autoRestoreSession: false,
      backgroundId: "noir",
      font: { family: "Maple Mono NF", size: 14 },
      useWebGPU: false,
      newTabHost: "mac",
    };
    const pc1 = {
      autoRestoreSession: true,
      backgroundId: "graphite",
      font: { family: "Maple Mono NF", size: 10 },
      useWebGPU: true,
      newTabHost: "pc1",
      limitState: { paused: true },
    };
    const { store, changed } = copySettings(mac, pc1);
    expect(store).toEqual({
      autoRestoreSession: true,
      backgroundId: "graphite",
      font: { family: "Maple Mono NF", size: 14 },
      useWebGPU: false,
      newTabHost: "mac",
    });
    expect(changed).toEqual(["autoRestoreSession", "backgroundId"]);
  });

  it("never shares what belongs to one machine", () => {
    for (const key of [
      "font",
      "useWebGPU",
      "autoSwitchOnLimit",
      "newTabHost",
      "sidepanelOpen",
      "sessionSnapshot",
      "limitState",
      "projects",
      "workspaces",
      "activeProjectId",
    ])
      expect(SHARED_SETTINGS).not.toContain(key);
  });

  it("leaves the buttons to their own import", () => {
    const mac = { toolbarButtons: [{ id: "m" }], promptButtons: [] };
    const pc1 = {
      toolbarButtons: [{ id: "p", command: "pwsh -c x" }],
      promptButtons: [{ id: "q" }],
    };
    const { store, changed } = copySettings(mac, pc1);
    expect(store).toEqual(mac);
    expect(changed).toEqual([]);
  });

  it("leaves a setting pc1 never saved", () => {
    const { store, changed } = copySettings({ notifStyle: "compact" }, {});
    expect(store).toEqual({ notifStyle: "compact" });
    expect(changed).toEqual([]);
  });
});

describe("accounts", () => {
  const registry = {
    current: "bab3cb25",
    accounts: [
      { id: "main", label: "1", color: "#a", rotation: true },
      { id: "6c78197d", label: "2", color: "#b", rotation: true },
      { id: "bab3cb25", label: "Vivixone", color: "#c", rotation: false },
    ],
  };

  it("keeps main and the accounts with a config dir, current falls back to main", () => {
    const plan = planAccounts(registry, (id: string) => id === "6c78197d");
    expect(plan.accounts.map((a: { id: string }) => a.id)).toEqual([
      "main",
      "6c78197d",
    ]);
    expect(plan.skipped.map((a: { id: string }) => a.id)).toEqual(["bab3cb25"]);
    expect(plan.current).toBe("main");
  });

  it("merges into the Mac's registry without touching its entries or current", () => {
    const plan = planAccounts(registry, () => true);
    const mac = {
      current: "main",
      accounts: [{ id: "main", label: "Mac", color: "#z", rotation: false }],
    };
    const { registry: out, added } = mergeAccounts(mac, plan);
    expect(added).toBe(2);
    expect(out.current).toBe("main");
    expect(out.accounts[0].label).toBe("Mac");
    expect(mergeAccounts(null, plan).registry.current).toBe("bab3cb25");
  });
});

describe("findArkadiaProcesses", () => {
  const ps = [
    "  101 /Applications/Arkadia.app/Contents/MacOS/arkadia-mac",
    "  202 /Users/trinitx/builds/arkadia-port-check/target/debug/arkadia",
    "  203 node /Users/trinitx/builds/arkadia-port-check/chat-server/server.ts",
    "  304 /Applications/Arkadia.app/Contents/MacOS/arkadia",
    "  306 /Users/trinitx/builds/x/target-verify/debug/arkadia",
    "  405 /bin/zsh -l",
  ].join("\n");

  it("finds the debug build and the installed app, not the old arkadia-mac", () => {
    expect(findArkadiaProcesses(ps)).toEqual([
      {
        pid: 202,
        kind: "debug",
        command:
          "/Users/trinitx/builds/arkadia-port-check/target/debug/arkadia",
      },
      {
        pid: 304,
        kind: "installed",
        command: "/Applications/Arkadia.app/Contents/MacOS/arkadia",
      },
      {
        pid: 306,
        kind: "debug",
        command: "/Users/trinitx/builds/x/target-verify/debug/arkadia",
      },
    ]);
    expect(findArkadiaProcesses("")).toEqual([]);
  });
});

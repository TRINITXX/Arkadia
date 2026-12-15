import { describe, expect, it } from "vitest";
import type {
  RemotePane,
  RemoteProject,
  RemoteSnapshot,
  RemoteTab,
} from "@/lib/remoteSnapshot";
import {
  localHost,
  NO_REMOTE_HOST,
  otherHost,
  remoteHostFromSnapshot,
  remotePaneIds,
} from "@/lib/remoteTabs";
import type { Tab } from "@/types";

function pane(id: string, extra: Partial<RemotePane> = {}): RemotePane {
  return {
    id,
    title: `titre ${id}`,
    badge: null,
    question: false,
    claude: false,
    chat: false,
    ...extra,
  };
}

function tab(id: string, panes: RemotePane[]): RemoteTab {
  return {
    id,
    title: `onglet ${id}`,
    badge: null,
    question: false,
    activePaneId: panes[0].id,
    panes,
    tree: { kind: "leaf", paneId: panes[0].id },
    account: null,
  };
}

function project(id: string, tabs: RemoteTab[] = []): RemoteProject {
  return { id, name: `Projet ${id}`, color: "#fff", tabs };
}

function snapshot(
  active: RemoteProject[],
  groups: RemoteSnapshot["groups"] = [],
): RemoteSnapshot {
  return {
    active,
    groups,
    activeProjectId: null,
    activeTabIdByProject: {},
  } as unknown as RemoteSnapshot;
}

describe("hosts", () => {
  it("names the local machine from the platform, the other is the opposite", () => {
    expect(localHost(true)).toBe("mac");
    expect(localHost(false)).toBe("pc1");
    expect(otherHost("mac")).toBe("pc1");
    expect(otherHost("pc1")).toBe("mac");
  });
});

describe("remoteHostFromSnapshot", () => {
  it("is empty without a snapshot", () => {
    expect(remoteHostFromSnapshot(null, new Set(), "mac")).toBe(NO_REMOTE_HOST);
  });

  it("tags every tab with the remote host and keeps its tree and panes", () => {
    const t = tab("mac-tab-1-x", [pane("p1"), pane("p2")]);
    t.tree = {
      kind: "split",
      direction: "horizontal",
      ratio: 0.5,
      first: { kind: "leaf", paneId: "p1" },
      second: { kind: "leaf", paneId: "p2" },
    };
    const data = remoteHostFromSnapshot(
      snapshot([project("a", [t])]),
      new Set(["a"]),
      "mac",
    );
    expect(data.tabs).toHaveLength(1);
    expect(data.tabs[0]).toMatchObject({
      id: "mac-tab-1-x",
      projectId: "a",
      host: "mac",
      activePaneId: "p1",
      tree: t.tree,
    });
    expect(Object.keys(data.tabs[0].panes)).toEqual(["p1", "p2"]);
    expect(data.tabs[0].panes.p1.title).toBe("titre p1");
  });

  it("returns as remote-only projects those the local side does not have", () => {
    const data = remoteHostFromSnapshot(
      snapshot(
        [project("shared", [tab("t1", [pane("p1")])])],
        [
          { name: "Work", projects: [project("only-remote")] },
          { name: null, projects: [project("loose-1"), project("loose-2")] },
        ],
      ),
      new Set(["shared"]),
      "pc1",
    );
    expect(data.projects.map((p) => p.id)).toEqual([
      "only-remote",
      "loose-1",
      "loose-2",
    ]);
    for (const p of data.projects) {
      expect(p.host).toBe("pc1");
      // The remote machine's workspace means nothing here.
      expect(p.workspaceId).toBeUndefined();
      expect(p.activeOrder).toBeUndefined();
    }
    expect(data.projects.map((p) => p.order)).toEqual([0, 1, 2]);
    // The shared project's tab still comes back, to sit under the local row.
    expect(data.tabs.map((t) => t.projectId)).toEqual(["shared"]);
  });

  it("keeps the tabs of a remote-only project", () => {
    const data = remoteHostFromSnapshot(
      snapshot([project("only", [tab("t1", [pane("p1")])])]),
      new Set(),
      "pc1",
    );
    expect(data.projects.map((p) => p.id)).toEqual(["only"]);
    expect(data.tabs[0]).toMatchObject({ projectId: "only", host: "pc1" });
  });

  it("gives each pane its agent state: busy, waiting, question", () => {
    const data = remoteHostFromSnapshot(
      snapshot([
        project("a", [
          tab("t1", [
            pane("busy", { badge: "busy" }),
            pane("wait", { badge: "waiting-shell", question: true }),
            pane("idle"),
          ]),
        ]),
      ]),
      new Set(["a"]),
      "mac",
    );
    expect(data.paneAgentStates.busy).toEqual({ kind: "busy" });
    expect(data.paneAgentStates.wait).toEqual({
      kind: "waiting",
      session_id: "",
      shellRunning: true,
      questionPending: true,
    });
    expect(data.paneAgentStates.idle).toBeUndefined();
  });
});

describe("remotePaneIds", () => {
  it("lists the panes of the list and the leaves of the tree", () => {
    const tabs = [
      {
        id: "t1",
        projectId: "a",
        activePaneId: "p1",
        panes: { p1: { id: "p1", title: "", cwd: null } },
        tree: {
          kind: "split",
          direction: "vertical",
          ratio: 0.5,
          first: { kind: "leaf", paneId: "p1" },
          second: { kind: "leaf", paneId: "p-left-out" },
        },
      },
    ] as unknown as Tab[];
    expect([...remotePaneIds(tabs)].sort()).toEqual(["p-left-out", "p1"]);
  });
});

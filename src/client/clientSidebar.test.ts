import { describe, expect, it } from "vitest";
import type {
  RemoteGroup,
  RemotePane,
  RemoteProject,
  RemoteSnapshot,
  RemoteTab,
} from "@/lib/remoteSnapshot";
import {
  agentStateOf,
  allProjects,
  paneStateOf,
  sidebarFromSnapshot,
} from "@/client/clientSidebar";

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

function tab(id: string, panes: RemotePane[], extra: Partial<RemoteTab> = {}) {
  return {
    id,
    title: `onglet ${id}`,
    badge: null,
    question: false,
    activePaneId: panes[0]?.id ?? "none",
    panes,
    tree: { kind: "leaf", paneId: panes[0]?.id ?? "none" },
    account: null,
    ...extra,
  } satisfies RemoteTab;
}

function project(id: string, tabs: RemoteTab[] = []): RemoteProject {
  return { id, name: `Projet ${id}`, color: "#fff", tabs };
}

function snapshot(
  active: RemoteProject[],
  groups: RemoteGroup[] = [],
): RemoteSnapshot {
  return {
    active,
    groups,
    activeProjectId: null,
    activeTabIdByProject: {},
  } as unknown as RemoteSnapshot;
}

describe("agentStateOf", () => {
  it("reads nothing from a missing badge", () => {
    expect(agentStateOf(null, false)).toBeNull();
  });

  it("maps each badge to its state and rings", () => {
    expect(agentStateOf("busy", false)).toEqual({ kind: "busy" });
    expect(agentStateOf("busy-artifact", true)).toEqual({
      kind: "busy",
      artifactOpen: true,
      questionPending: true,
    });
    expect(agentStateOf("waiting", false)).toEqual({
      kind: "waiting",
      session_id: "",
    });
    expect(agentStateOf("waiting-shell-artifact", false)).toEqual({
      kind: "waiting",
      session_id: "",
      shellRunning: true,
      artifactOpen: true,
    });
  });
});

describe("paneStateOf", () => {
  it("hands a chat pane its chat and account, a terminal neither", () => {
    const chat = { cwd: "C:\\p" };
    expect(
      paneStateOf(pane("a", { chat: true, chatPane: chat, chatAccount: "x" })),
    ).toEqual({
      id: "a",
      title: "titre a",
      cwd: null,
      accountId: "x",
      chat,
    });
    expect(paneStateOf(pane("b", { cwd: "D:\\" }))).toEqual({
      id: "b",
      title: "titre b",
      cwd: "D:\\",
      accountId: undefined,
      chat: undefined,
    }); // A terminal's folder is its shell's.
    expect(paneStateOf(pane("c", { shellCwd: "C:\\src" })).cwd).toBe("C:\\src");
  });
});

describe("sidebarFromSnapshot", () => {
  it("lists the active projects first, in order", () => {
    const side = sidebarFromSnapshot(snapshot([project("a"), project("b")]));
    expect(side.projects.map((p) => [p.id, p.activeOrder])).toEqual([
      ["a", 0],
      ["b", 1],
    ]);
    expect([...side.activeProjectIds]).toEqual(["a", "b"]);
  });

  it("turns named groups into unfolded workspaces with stable ids", () => {
    const groups: RemoteGroup[] = [
      { name: "Perso", projects: [project("p1"), project("p2")] },
      { name: "Perso", projects: [project("p3")] },
    ];
    const side = sidebarFromSnapshot(snapshot([], groups));
    expect(side.workspaces).toEqual([
      { id: "workspace:Perso", name: "Perso", order: 0, collapsed: false },
      { id: "workspace:Perso#2", name: "Perso", order: 1, collapsed: false },
    ]);
    expect(side.projects.map((p) => [p.id, p.workspaceId, p.order])).toEqual([
      ["p1", "workspace:Perso", 0],
      ["p2", "workspace:Perso", 1],
      ["p3", "workspace:Perso#2", 2],
    ]);
    // Same ids on the next snapshot.
    expect(sidebarFromSnapshot(snapshot([], groups)).workspaces).toEqual(
      side.workspaces,
    );
  });

  it("places a lone loose project in the root, the rest at the bottom", () => {
    const side = sidebarFromSnapshot(
      snapshot(
        [],
        [
          { name: null, projects: [project("solo")] },
          { name: "W", projects: [project("w1")] },
          { name: null, projects: [project("u1"), project("u2")] },
        ],
      ),
    );
    const byId = Object.fromEntries(side.projects.map((p) => [p.id, p]));
    expect(byId.solo.rootOrder).toBe(0);
    expect(byId.solo.workspaceId).toBeUndefined();
    expect(byId.u1.rootOrder).toBeUndefined();
    expect(byId.u2.rootOrder).toBeUndefined();
  });

  it("builds the tabs, the pane states and the account marks", () => {
    const mark = { color: "#0f0", label: "Pro" };
    const chat = { cwd: "C:\\p" };
    const side = sidebarFromSnapshot(
      snapshot(
        [
          project("a", [
            tab(
              "t1",
              [
                pane("p1", { badge: "busy", chat: true, chatPane: chat }),
                pane("p2", { badge: "waiting", question: true }),
              ],
              { account: mark },
            ),
          ]),
        ],
        [{ name: "W", projects: [project("b", [tab("t2", [pane("p3")])])] }],
      ),
    );
    expect(side.tabs.map((t) => [t.id, t.projectId])).toEqual([
      ["t1", "a"],
      ["t2", "b"],
    ]);
    expect(Object.keys(side.tabs[0].panes)).toEqual(["p1", "p2"]);
    expect(side.tabs[0].panes.p1.chat).toBe(chat);
    expect(side.paneAgentStates).toEqual({
      p1: { kind: "busy" },
      p2: { kind: "waiting", session_id: "", questionPending: true },
    });
    expect(side.accountMarks).toEqual({ t1: mark });
  });

  it("keeps a tab's title when its active pane is left out of the panes", () => {
    const side = sidebarFromSnapshot(
      snapshot([
        project("a", [
          tab("t1", [pane("p1")], { activePaneId: "gone", title: "Titre" }),
        ]),
      ]),
    );
    expect(side.tabs[0].panes.gone.title).toBe("Titre");
  });

  it("reads a snapshot from an older desktop without the question flag", () => {
    const old = pane("p1", { badge: "busy" }) as Partial<RemotePane>;
    delete old.question;
    const side = sidebarFromSnapshot(
      snapshot([project("a", [tab("t1", [old as RemotePane])])]),
    );
    expect(side.paneAgentStates.p1).toEqual({ kind: "busy" });
  });
});

describe("allProjects", () => {
  it("is the active list then every group's projects", () => {
    const all = allProjects(
      snapshot(
        [project("a")],
        [
          { name: "W", projects: [project("b")] },
          { name: null, projects: [project("c")] },
        ],
      ),
    );
    expect(all.map((p) => p.id)).toEqual(["a", "b", "c"]);
  });
});

import { describe, expect, it } from "vitest";
import type {
  RemotePane,
  RemoteProject,
  RemoteSnapshot,
  RemoteTab,
} from "@/lib/remoteSnapshot";
import {
  EXPECTED_TAB_MS,
  expectTab,
  initialSelection,
  pickPane,
  pickProject,
  pickTab,
  resolveSelection,
  revealPane,
  settleExpected,
  showArrivedTab,
  showExpected,
  shownTabIds,
} from "@/client/clientSelection";

function pane(id: string): RemotePane {
  return {
    id,
    title: id,
    badge: null,
    question: false,
    claude: false,
    chat: false,
  };
}

function tab(id: string, paneIds: string[] = [`${id}-p`]): RemoteTab {
  return {
    id,
    title: id,
    badge: null,
    question: false,
    activePaneId: paneIds[0],
    panes: paneIds.map(pane),
    tree: { kind: "leaf", paneId: paneIds[0] },
    account: null,
  };
}

function project(id: string, tabs: RemoteTab[]): RemoteProject {
  return { id, name: id, color: "#fff", tabs };
}

function snapshot(
  projects: RemoteProject[],
  activeProjectId: string | null,
  activeTabIdByProject: Record<string, string> = {},
): RemoteSnapshot {
  return {
    active: projects.slice(0, 1),
    groups: [{ name: null, projects: projects.slice(1) }],
    activeProjectId,
    activeTabIdByProject,
  } as unknown as RemoteSnapshot;
}

const world = snapshot(
  [
    project("a", [tab("a1"), tab("a2")]),
    project("b", [tab("b1"), tab("b2", ["b2-x", "b2-y"])]),
    project("empty", []),
  ],
  "a",
  { a: "a2", b: "b2" },
);

describe("initialSelection", () => {
  it("starts on pc1's project and tabs", () => {
    const shown = resolveSelection(world, initialSelection(world));
    expect(shown.project?.id).toBe("a");
    expect(shown.tab?.id).toBe("a2");
    expect(shown.activePaneId).toBe("a2-p");
  });

  it("keeps its own choice when pc1 moves on", () => {
    const mine = pickTab(initialSelection(world), "b", "b1");
    const moved = { ...world, activeProjectId: "a" } as RemoteSnapshot;
    expect(resolveSelection(moved, mine).tab?.id).toBe("b1");
  });
});

describe("resolveSelection", () => {
  it("shows the project and tab the page picked", () => {
    const mine = pickTab(pickProject(initialSelection(world), "b"), "b", "b1");
    const shown = resolveSelection(world, mine);
    expect([shown.project?.id, shown.tab?.id]).toEqual(["b", "b1"]);
  });

  it("falls back to pc1's tab, then the first, when its tab is gone", () => {
    const mine = pickTab(initialSelection(world), "b", "b1");
    const gone = {
      ...world,
      groups: [
        {
          name: null,
          projects: [project("b", [tab("b2", ["b2-x", "b2-y"]), tab("b3")])],
        },
      ],
    } as unknown as RemoteSnapshot;
    expect(resolveSelection(gone, mine).tab?.id).toBe("b2");
    const noHint = { ...gone, activeTabIdByProject: {} } as RemoteSnapshot;
    expect(resolveSelection(noHint, pickTab(mine, "b", "zzz")).tab?.id).toBe(
      "b2",
    );
  });

  it("falls back to pc1's project when its project is gone", () => {
    const shown = resolveSelection(
      world,
      pickProject(initialSelection(world), "x"),
    );
    expect(shown.project?.id).toBe("a");
  });

  it("shows nothing when neither project exists, or the project has no tab", () => {
    const none = snapshot([], null);
    expect(resolveSelection(none, initialSelection(none))).toEqual({
      project: null,
      tab: null,
      activePaneId: null,
    });
    const shown = resolveSelection(
      world,
      pickProject(initialSelection(world), "empty"),
    );
    expect(shown.project?.id).toBe("empty");
    expect(shown.tab).toBeNull();
  });

  it("keeps the pane the page picked, else the tab's active one", () => {
    const mine = pickPane(initialSelection(world), "b2", "b2-y");
    const onB2 = pickTab(pickProject(mine, "b"), "b", "b2");
    expect(resolveSelection(world, onB2).activePaneId).toBe("b2-y");
    const stale = pickPane(onB2, "b2", "closed");
    expect(resolveSelection(world, stale).activePaneId).toBe("b2-x");
  });
});

describe("shownTabIds", () => {
  it("names the tab shown of each project that has one", () => {
    const mine = pickTab(initialSelection(world), "a", "a1");
    expect(shownTabIds(world, mine)).toEqual({ a: "a1", b: "b2" });
  });
});

describe("settleExpected", () => {
  const asked = expectTab("b3", 1000);

  it("waits for a tab the snapshot does not hold yet, for a few seconds", () => {
    expect(settleExpected(world, asked, 1000)).toEqual({ status: "waiting" });
    expect(settleExpected(world, asked, 1000 + EXPECTED_TAB_MS - 1)).toEqual({
      status: "waiting",
    });
  });

  it("gives the tab up once the time is over", () => {
    expect(settleExpected(world, asked, 1000 + EXPECTED_TAB_MS)).toEqual({
      status: "lapsed",
    });
  });

  it("shows the tab, in its own project, as soon as it arrives", () => {
    const arrived = snapshot(
      [project("a", [tab("a1")]), project("b", [tab("b1"), tab("b3")])],
      "a",
    );
    expect(settleExpected(arrived, asked, 2000)).toEqual({
      status: "arrived",
      projectId: "b",
    });
    const shown = resolveSelection(
      arrived,
      showArrivedTab(pickProject(initialSelection(arrived), "b"), "b", "b3"),
    );
    expect([shown.project?.id, shown.tab?.id]).toEqual(["b", "b3"]);
  });

  it("keeps the project the page moved to while the tab was coming", () => {
    const arrived = snapshot(
      [project("a", [tab("a1"), tab("a3")]), project("b", [tab("b1")])],
      "a",
    );
    // « + » asked on a, then b clicked before a3 came.
    const onB = pickProject(initialSelection(arrived), "b");
    const next = showArrivedTab(onB, "a", "a3");
    expect(next.projectId).toBe("b");
    expect(resolveSelection(arrived, next).tab?.id).toBe("b1");
    expect(shownTabIds(arrived, next)).toEqual({ a: "a3", b: "b1" });
    // Back on a, the new tab is the one shown, as on the desktop.
    expect(resolveSelection(arrived, pickProject(next, "a")).tab?.id).toBe(
      "a3",
    );
  });

  it("counts a tab that arrived after the time too, the snapshot first", () => {
    const late = snapshot([project("b", [tab("b3")])], "a");
    expect(settleExpected(late, asked, 1000 + EXPECTED_TAB_MS + 5)).toEqual({
      status: "arrived",
      projectId: "b",
    });
  });
});

describe("showExpected", () => {
  const arrived = snapshot(
    [project("a", [tab("a1")]), project("b", [tab("b1"), tab("b3")])],
    "a",
  );

  it("leaves the project shown for a tab asked without focus", () => {
    const next = showExpected(
      initialSelection(arrived),
      expectTab("b3", 0),
      "b",
    );
    expect(resolveSelection(arrived, next).project?.id).toBe("a");
    expect(next.tabByProject.b).toBe("b3");
  });

  it("switches to the project of a resumed session's tab", () => {
    const next = showExpected(
      initialSelection(arrived),
      expectTab("b3", 0, true),
      "b",
    );
    const shown = resolveSelection(arrived, next);
    expect([shown.project?.id, shown.tab?.id]).toEqual(["b", "b3"]);
  });
});

describe("revealPane", () => {
  it("shows the project, tab and pane that hold the pane", () => {
    const next = revealPane(world, initialSelection(world), "b2-y");
    expect(next).not.toBeNull();
    const shown = resolveSelection(world, next!);
    expect([shown.project?.id, shown.tab?.id, shown.activePaneId]).toEqual([
      "b",
      "b2",
      "b2-y",
    ]);
  });

  it("gives null for a pane no tab holds", () => {
    expect(revealPane(world, initialSelection(world), "gone")).toBeNull();
  });
});

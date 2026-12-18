import { describe, expect, it } from "vitest";
import {
  answeredError,
  answeredTabId,
  awayMessage,
  buttonPlace,
  closeRoute,
  dragRatio,
  dropRatio,
  effectiveNewTabHost,
  isLinkError,
  isTabAway,
  localSelection,
  mergeProjects,
  mergeTabs,
  newTabPlace,
  peerFailureText,
  peerProjectIds,
  pendingTab,
  PENDING_TAB_MS,
  reconcileRatios,
  remoteTabOfPane,
  settlePending,
  settleRatio,
  shownTabId,
  sidebarProjects,
  splitByRoute,
  withFocusedPanes,
  withPendingRatios,
  withRemoteActive,
  type NewTabContext,
  type PendingRatios,
} from "@/lib/hostTabs";
import type { RemoteSnapshot } from "@/lib/remoteSnapshot";
import type { Host, Project, Tab } from "@/types";

function tab(id: string, projectId: string, host?: Host, panes = [id]): Tab {
  return {
    id,
    projectId,
    tree:
      panes.length === 1
        ? { kind: "leaf", paneId: panes[0] }
        : {
            kind: "split",
            direction: "horizontal",
            ratio: 0.5,
            first: { kind: "leaf", paneId: panes[0] },
            second: { kind: "leaf", paneId: panes[1] },
          },
    activePaneId: panes[0],
    panes: Object.fromEntries(
      panes.map((p) => [p, { id: p, title: p, cwd: null }]),
    ),
    ...(host ? { host } : {}),
  };
}

function project(id: string, order: number, host?: Host): Project {
  return {
    id,
    name: id,
    path: "",
    color: "#fff",
    order,
    ...(host ? { host } : {}),
  };
}

const ctx = (over: Partial<NewTabContext> = {}): NewTabContext => ({
  chosen: "pc1",
  connected: true,
  remoteProjectIds: new Set(["both"]),
  local: "pc1",
  ...over,
});

describe("effectiveNewTabHost", () => {
  it("is the switch while the other machine is reachable", () => {
    expect(effectiveNewTabHost("mac", true, "pc1")).toBe("mac");
    expect(effectiveNewTabHost("pc1", true, "pc1")).toBe("pc1");
  });

  it("falls back to this machine when the link is down", () => {
    expect(effectiveNewTabHost("mac", false, "pc1")).toBe("pc1");
    expect(effectiveNewTabHost("pc1", false, "mac")).toBe("mac");
  });
});

describe("buttonPlace", () => {
  it("runs a button in this machine's free pane, whatever the switch says", () => {
    expect(buttonPlace(project("both", 0), ctx({ chosen: "mac" }), true)).toBe(
      "reuse",
    );
  });

  it("opens its new tab where the « + » would", () => {
    expect(buttonPlace(project("both", 0), ctx({ chosen: "mac" }), false)).toBe(
      "remote",
    );
    expect(buttonPlace(project("mine", 0), ctx({ chosen: "mac" }), false)).toBe(
      "local",
    );
    expect(buttonPlace(project("both", 0), ctx(), false)).toBe("local");
    expect(
      buttonPlace(project("far", 0, "mac"), ctx({ connected: false }), false),
    ).toBe("unavailable");
  });
});

describe("newTabPlace", () => {
  it("opens here when the switch says this machine", () => {
    expect(newTabPlace(project("both", 0), ctx())).toBe("local");
  });

  it("opens on the other machine when the switch says so and it has the project", () => {
    expect(newTabPlace(project("both", 0), ctx({ chosen: "mac" }))).toBe(
      "remote",
    );
  });

  it("opens here a project the other machine does not have", () => {
    expect(newTabPlace(project("mine", 0), ctx({ chosen: "mac" }))).toBe(
      "local",
    );
  });

  it("opens here when the link dropped under a switch on the other machine", () => {
    expect(
      newTabPlace(project("both", 0), ctx({ chosen: "mac", connected: false })),
    ).toBe("local");
  });

  it("always opens a remote-only project on the other machine", () => {
    expect(newTabPlace(project("far", 0, "mac"), ctx())).toBe("remote");
    expect(newTabPlace(project("far", 0, "mac"), ctx({ chosen: "mac" }))).toBe(
      "remote",
    );
  });

  it("opens a remote-only project nowhere while the link is down", () => {
    expect(
      newTabPlace(project("far", 0, "mac"), ctx({ connected: false })),
    ).toBe("unavailable");
  });

  it("works the same from the Mac", () => {
    const mac = ctx({ local: "mac", chosen: "pc1" });
    expect(newTabPlace(project("both", 0), mac)).toBe("remote");
    expect(newTabPlace(project("far", 0, "pc1"), mac)).toBe("remote");
    expect(newTabPlace(project("both", 0), { ...mac, chosen: "mac" })).toBe(
      "local",
    );
  });
});

describe("closeRoute", () => {
  it("sends the other machine's tabs through the link, never here", () => {
    expect(closeRoute(tab("t1", "p"), "pc1")).toBe("local");
    expect(closeRoute(tab("t1", "p", "pc1"), "pc1")).toBe("local");
    expect(closeRoute(tab("mac-t1", "p", "mac"), "pc1")).toBe("remote");
    expect(closeRoute(tab("t1", "p", "pc1"), "mac")).toBe("remote");
  });
});

describe("isTabAway", () => {
  it("greys only the other machine's tabs while its link is down", () => {
    expect(isTabAway(tab("a", "p", "mac"), false, "pc1")).toBe(true);
    expect(isTabAway(tab("a", "p", "mac"), true, "pc1")).toBe(false);
    expect(isTabAway(tab("a", "p"), false, "pc1")).toBe(false);
  });
});

describe("shownTabId", () => {
  const tabs = [
    tab("mac-1", "p", "mac"),
    tab("t2", "p"),
    tab("mac-3", "p", "mac"),
  ];

  it("keeps the page's choice while it is reachable", () => {
    expect(shownTabId(tabs, "mac-3", true, "pc1")).toBe("mac-3");
    expect(shownTabId(tabs, "t2", false, "pc1")).toBe("t2");
  });

  it("falls back to a local tab when the chosen one is greyed", () => {
    expect(shownTabId(tabs, "mac-1", false, "pc1")).toBe("t2");
  });

  it("shows nothing when only greyed tabs are left", () => {
    expect(shownTabId([tabs[0], tabs[2]], "mac-1", false, "pc1")).toBeNull();
  });

  it("takes the first tab when the choice is gone or unset", () => {
    expect(shownTabId(tabs, "closed", true, "pc1")).toBe("mac-1");
    expect(shownTabId(tabs, undefined, true, "pc1")).toBe("mac-1");
    expect(shownTabId([], null, true, "pc1")).toBeNull();
  });
});

describe("mergeProjects and mergeTabs", () => {
  it("lists this machine's first, the other's own after them", () => {
    const merged = mergeProjects(
      [project("a", 0), project("b", 3)],
      [project("far", 0, "mac"), project("far2", 1, "mac")],
    );
    expect(merged.map((p) => [p.id, p.order])).toEqual([
      ["a", 0],
      ["b", 3],
      ["far", 4],
      ["far2", 5],
    ]);
  });

  it("returns the local list itself when there is nothing remote", () => {
    const local = [project("a", 0)];
    expect(mergeProjects(local, [])).toBe(local);
    expect(mergeTabs([tab("t", "a")], [])).toHaveLength(1);
  });

  it("never lets a remote tab take a local tab's id", () => {
    const merged = mergeTabs(
      [tab("t1", "a")],
      [tab("t1", "a", "mac"), tab("mac-t2", "a", "mac")],
    );
    expect(merged.map((t) => [t.id, t.host])).toEqual([
      ["t1", undefined],
      ["mac-t2", "mac"],
    ]);
  });
});

describe("remoteTabOfPane", () => {
  it("finds the other machine's tab holding a notified pane", () => {
    const tabs = [
      tab("t1", "p", "pc1", ["a"]),
      tab("t2", "q", "pc1", ["b", "c"]),
    ];
    expect(remoteTabOfPane(tabs, "c")?.id).toBe("t2");
    expect(remoteTabOfPane(tabs, "gone")).toBeNull();
  });
});

describe("withFocusedPanes", () => {
  const remote = tab("mac-1", "p", "mac", ["x", "y"]);

  it("moves the active pane of a remote tab to the one clicked here", () => {
    const [shown] = withFocusedPanes([remote], { "mac-1": "y" }, "pc1");
    expect(shown.activePaneId).toBe("y");
  });

  it("ignores a pane the tab no longer has, and a local tab", () => {
    expect(withFocusedPanes([remote], { "mac-1": "gone" }, "pc1")[0]).toBe(
      remote,
    );
    const mine = tab("t1", "p", undefined, ["x", "y"]);
    expect(withFocusedPanes([mine], { t1: "y" }, "pc1")[0]).toBe(mine);
  });
});

describe("a tab asked of the other machine", () => {
  const there = [tab("mac-1", "p", "mac"), tab("mac-9", "q", "mac")];

  it("is the project's first tab that was not there at the request", () => {
    const pending = pendingTab("p", there, 1000);
    expect(settlePending(pending, there, 1500)).toEqual({ status: "waiting" });
    const after = [...there, tab("mac-2", "p", "mac")];
    expect(settlePending(pending, after, 1500)).toEqual({
      status: "arrived",
      tabId: "mac-2",
    });
  });

  it("ignores a new tab of another project", () => {
    const pending = pendingTab("p", there, 1000);
    const after = [...there, tab("mac-3", "q", "mac")];
    expect(settlePending(pending, after, 1500).status).toBe("waiting");
  });

  it("is the tab its answer named, when it named one", () => {
    const pending = { ...pendingTab("p", there, 1000), tabId: "mac-7" };
    const after = [...there, tab("mac-2", "p", "mac")];
    expect(settlePending(pending, after, 1500).status).toBe("waiting");
    expect(
      settlePending(pending, [...after, tab("mac-7", "p", "mac")], 1500),
    ).toEqual({ status: "arrived", tabId: "mac-7" });
  });

  it("lapses after the wait, but a tab arriving in time still counts", () => {
    const pending = pendingTab("p", there, 1000);
    const late = 1000 + PENDING_TAB_MS;
    expect(settlePending(pending, there, late)).toEqual({ status: "lapsed" });
    expect(
      settlePending(pending, [...there, tab("mac-2", "p", "mac")], late).status,
    ).toBe("arrived");
  });

  it("reads the tab id out of the answer", () => {
    expect(answeredTabId({ tabId: "mac-2" })).toBe("mac-2");
    expect(answeredTabId({})).toBeUndefined();
    expect(answeredTabId(undefined)).toBeUndefined();
    expect(answeredTabId({ tabId: 3 })).toBeUndefined();
  });
});

describe("splitByRoute", () => {
  it("separates this machine's tabs from the other's, keeping their order", () => {
    const tabs = [
      tab("a", "p"),
      tab("mac-b", "p", "mac"),
      tab("c", "p", "pc1"),
      tab("mac-d", "p", "mac"),
    ];
    const { here, there } = splitByRoute(tabs, "pc1");
    expect(here.map((t) => t.id)).toEqual(["a", "c"]);
    expect(there.map((t) => t.id)).toEqual(["mac-b", "mac-d"]);
  });
});

describe("withRemoteActive", () => {
  it("adds the projects the other machine has tabs in", () => {
    const active = new Set(["a"]);
    const got = withRemoteActive(active, [
      tab("mac-1", "b", "mac"),
      tab("mac-2", "a", "mac"),
    ]);
    expect([...got].sort()).toEqual(["a", "b"]);
    expect([...active]).toEqual(["a"]);
  });

  it("returns the same set when the other machine adds nothing", () => {
    const active = new Set(["a"]);
    expect(withRemoteActive(active, [])).toBe(active);
    expect(withRemoteActive(active, [tab("mac-1", "a", "mac")])).toBe(active);
  });
});

describe("peerProjectIds", () => {
  it("lists the active and grouped projects of the snapshot", () => {
    const snapshot = {
      active: [{ id: "a" }],
      groups: [
        { name: null, projects: [{ id: "b" }] },
        { name: "w", projects: [{ id: "c" }] },
      ],
    } as unknown as RemoteSnapshot;
    expect([...peerProjectIds(snapshot)].sort()).toEqual(["a", "b", "c"]);
    expect(peerProjectIds(null).size).toBe(0);
  });
});

describe("awayMessage", () => {
  it("names the machine that cannot be reached", () => {
    expect(awayMessage("Impossible d'ouvrir un onglet", "mac")).toBe(
      "Impossible d'ouvrir un onglet : le Mac n'est pas joignable.",
    );
    expect(awayMessage("Impossible de fermer l'onglet", "pc1")).toBe(
      "Impossible de fermer l'onglet : pc1 n'est pas joignable.",
    );
  });
});

describe("isLinkError", () => {
  it("knows each way the link fails, from either machine", () => {
    for (const err of [
      "the Mac is not connected",
      "pc1 is not connected",
      "the Mac left",
      "pc1 left",
      "the Mac did not answer in time",
      "pc1 did not answer in time",
      "the link to the Mac is busy",
      "the link to pc1 is busy",
      "the Mac is locked",
    ])
      expect(isLinkError(err)).toBe(true);
    expect(isLinkError(new Error("the Mac left"))).toBe(true);
  });

  it("leaves the other machine's own answers alone", () => {
    expect(isLinkError("no transcript for this pane")).toBe(false);
    expect(isLinkError(new Error("pane not found"))).toBe(false);
    expect(isLinkError(undefined)).toBe(false);
  });
});

describe("peerFailureText", () => {
  it("says the other machine is unreachable when the link failed", () => {
    expect(
      peerFailureText(
        "the Mac did not answer in time",
        "Bascule impossible",
        "mac",
      ),
    ).toBe("Bascule impossible : le Mac n'est pas joignable.");
  });

  it("says it too when the link is known down, whatever the error", () => {
    expect(peerFailureText("boom", "Envoi impossible", "pc1", true)).toBe(
      "Envoi impossible : pc1 n'est pas joignable.",
    );
  });

  it("keeps the call's own error otherwise", () => {
    expect(peerFailureText("pane not found", "Envoi impossible", "mac")).toBe(
      "pane not found",
    );
    expect(
      peerFailureText(new Error("pane not found"), "Envoi impossible", "mac"),
    ).toBe("pane not found");
  });
});

describe("answeredError", () => {
  it("reads the other machine's refusal out of its answer", () => {
    expect(answeredError({ error: "onglet introuvable" })).toBe(
      "onglet introuvable",
    );
    expect(answeredError({})).toBeUndefined();
    expect(answeredError(null)).toBeUndefined();
    expect(answeredError({ error: "" })).toBeUndefined();
    expect(answeredError({ error: 3 })).toBeUndefined();
  });
});

describe("localSelection", () => {
  const projects = [project("p", 0)];
  const tabs = [tab("t1", "p")];

  it("keeps a selection that is this machine's", () => {
    expect(localSelection("p", { p: "t1" }, projects, tabs)).toEqual({
      activeProjectId: "p",
      activeTabIdByProject: { p: "t1" },
    });
  });

  it("leaves out the other machine's project and tabs", () => {
    expect(
      localSelection("far", { far: "mac-1", p: "mac-2" }, projects, tabs),
    ).toEqual({ activeProjectId: null, activeTabIdByProject: {} });
    expect(localSelection(null, {}, projects, tabs).activeProjectId).toBeNull();
  });
});

describe("sidebarProjects", () => {
  const p = (id: string, extra: Partial<Project> = {}): Project => ({
    id,
    name: id,
    path: `C:/${id}`,
    color: "#fff",
    order: 0,
    ...extra,
  });

  it("shows a project without a folder here as the other machine's, in its own place", () => {
    const list = [
      p("here"),
      p("away", { path: "", workspaceId: "w", order: 3 }),
    ];
    const remote = [
      p("away", { path: "/Users/x/away", host: "mac", activeOrder: 10_001 }),
      p("older", { path: "/Users/x/older", host: "mac" }),
    ];
    const shown = sidebarProjects(list, remote, "pc1");
    expect(shown.map((x) => [x.id, x.host, x.path, x.workspaceId])).toEqual([
      ["here", undefined, "C:/here", undefined],
      ["away", "mac", "/Users/x/away", "w"],
      ["older", "mac", "/Users/x/older", undefined],
    ]);
    expect(shown[1].activeOrder).toBe(10_001);
    // The « Actifs » place chosen here wins over the other machine's.
    expect(
      sidebarProjects([{ ...list[1], activeOrder: 2 }], remote, "pc1")[0]
        .activeOrder,
    ).toBe(2);
  });
});

describe("a split of the other machine's tab dragged here", () => {
  /** The snapshot's tab, its split at `ratio` (already to a tenth). */
  const at = (ratio: number): Tab => {
    const t = tab("t", "p", "mac", ["a", "b"]);
    return { ...t, tree: { ...t.tree, ratio } as Tab["tree"] };
  };
  const ratioOf = (tabs: readonly Tab[]) =>
    (tabs[0].tree as { ratio: number }).ratio;
  const dragged = (to: number, from = 0.5): PendingRatios =>
    settleRatio(dragRatio({}, "t", at(from).tree, [], to), "t", [], to);

  it("shows the drag until the snapshot carries it", () => {
    let pending = dragRatio({}, "t", at(0.5).tree, [], 0.62);
    pending = dragRatio(pending, "t", at(0.5).tree, [], 0.66);
    expect(ratioOf(withPendingRatios([at(0.5)], pending))).toBe(0.66);
    pending = settleRatio(pending, "t", [], 0.67);
    // Not applied yet: the old value keeps it.
    expect(reconcileRatios(pending, [at(0.5)])).toBe(pending);
    // Applied, to a tenth: still the drag's own ratio on screen.
    const applied = reconcileRatios(pending, [at(0.7)]);
    expect(ratioOf(withPendingRatios([at(0.7)], applied))).toBe(0.67);
    // Moved there since: the snapshot's again.
    expect(reconcileRatios(applied, [at(0.3)])).toEqual({});
    // Once applied, the old value no longer keeps it.
    expect(reconcileRatios(applied, [at(0.5)])).toEqual({});
  });

  it("forgets a drag whose split, tab or send is gone", () => {
    const pending = dragged(0.67);
    expect(reconcileRatios(pending, [])).toEqual({});
    expect(reconcileRatios(pending, [tab("t", "p", "mac")])).toEqual({});
    expect(dropRatio(pending, "t", [], 0.67)).toEqual({});
    // A new drag under way when the old send fails: it stays.
    const again = dragRatio(pending, "t", at(0.5).tree, [], 0.3);
    expect(dropRatio(again, "t", [], 0.67)).toBe(again);
    // No split at that path: nothing to drag.
    expect(dragRatio({}, "t", tab("t", "p").tree, [], 0.3)).toEqual({});
  });

  it("keeps an earlier drag on its way through the next one", () => {
    // Released at 0.67, then dragged again before the snapshot had it.
    let pending = dragRatio(dragged(0.67), "t", at(0.5).tree, [], 0.25);
    expect(reconcileRatios(pending, [at(0.7)])).toBe(pending);
    pending = settleRatio(pending, "t", [], 0.24);
    expect(reconcileRatios(pending, [at(0.5)])).toBe(pending);
    const applied = reconcileRatios(pending, [at(0.2)]);
    expect(ratioOf(withPendingRatios([at(0.2)], applied))).toBe(0.24);
  });

  it("leaves the snapshot's tabs alone when nothing is dragged", () => {
    const tabs = [at(0.5)];
    expect(withPendingRatios(tabs, {})).toBe(tabs);
    expect(reconcileRatios({}, tabs)).toEqual({});
  });
});

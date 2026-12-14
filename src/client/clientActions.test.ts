import { describe, expect, it } from "vitest";
import type { AgentStateValue } from "@/lib/agentState";
import type { RemoteButton } from "@/lib/remoteSnapshot";
import type { Tab } from "@/types";
import {
  closeProjectRequest,
  closeTabAction,
  closeTabRequest,
  newTabAction,
  opensTabOnPick,
  promptButtonAction,
  runButtonAction,
  tabIdsToClose,
  toolbarButtonsOf,
} from "@/client/clientActions";

const snapshotButtons: RemoteButton[] = [
  { id: "ccd", kind: "action", label: "Claude", icon: "Bot" },
  {
    id: "tools",
    kind: "folder",
    label: "Outils",
    icon: "Wrench",
    children: [
      { id: "eas", kind: "action", label: "EAS", icon: "Rocket" },
      {
        id: "deep",
        kind: "folder",
        label: "Plus",
        icon: "Folder",
        children: [
          { id: "tab", kind: "action", label: "", icon: "", keys: true },
        ],
      },
    ],
  },
];

function tab(id: string, projectId: string, paneIds: string[]): Tab {
  return {
    id,
    projectId,
    tree: { kind: "leaf", paneId: paneIds[0] },
    activePaneId: paneIds[0],
    panes: Object.fromEntries(
      paneIds.map((p) => [p, { id: p, title: "pwsh", cwd: null }]),
    ),
  };
}

describe("toolbarButtonsOf", () => {
  it("keeps the ids, labels and icons, and numbers the buttons in order", () => {
    const [claude, tools] = toolbarButtonsOf(snapshotButtons);
    expect(claude).toMatchObject({
      id: "ccd",
      kind: "action",
      label: "Claude",
      icon: "Bot",
      order: 0,
      command: "",
    });
    expect(tools).toMatchObject({ id: "tools", kind: "folder", order: 1 });
  });

  it("maps a folder's children, folders in folders included", () => {
    const tools = toolbarButtonsOf(snapshotButtons)[1];
    if (tools.kind !== "folder") throw new Error("a folder");
    expect(tools.children.map((c) => [c.id, c.kind, c.order])).toEqual([
      ["eas", "action", 0],
      ["deep", "folder", 1],
    ]);
    const deep = tools.children[1];
    if (deep.kind !== "folder") throw new Error("a folder");
    expect(deep.children[0]).toMatchObject({ id: "tab", mode: "keys" });
  });

  it("leaves a plain button without a mode", () => {
    expect(toolbarButtonsOf(snapshotButtons)[0]).not.toHaveProperty("mode");
  });

  it("maps no buttons to none", () => {
    expect(toolbarButtonsOf([])).toEqual([]);
  });
});

describe("the action a click sends", () => {
  it("runs a toolbar button in this page's own pane, as a chat client", () => {
    expect(runButtonAction("p1", "mac-pane", "ccd")).toEqual({
      kind: "runButton",
      projectId: "p1",
      paneId: "mac-pane",
      buttonId: "ccd",
      chat: true,
    });
    expect(runButtonAction("p1", null, "ccd")).toMatchObject({ paneId: null });
  });

  it("sends a prompt button to the pane shown", () => {
    expect(promptButtonAction("mac-pane", "continue")).toEqual({
      kind: "promptButton",
      paneId: "mac-pane",
      buttonId: "continue",
    });
  });

  it("opens a shell from the tab bar, a chat asleep from the sidebar", () => {
    expect(newTabAction("p1", false)).toEqual({
      kind: "newTab",
      projectId: "p1",
    });
    expect(newTabAction("p1", true)).toEqual({
      kind: "newTab",
      projectId: "p1",
      chat: true,
    });
  });

  it("closes a tab by its id", () => {
    expect(closeTabAction("t1")).toEqual({ kind: "closeTab", tabId: "t1" });
  });
});

describe("opensTabOnPick", () => {
  const tabs = [tab("t1", "a", ["p1"])];

  it("opens a tab when another project with none is picked", () => {
    expect(opensTabOnPick(tabs, "a", "empty")).toBe(true);
  });

  it("does not when the project has a tab or is already the one shown", () => {
    expect(opensTabOnPick(tabs, "empty", "a")).toBe(false);
    expect(opensTabOnPick(tabs, "empty", "empty")).toBe(false);
  });
});

describe("closing", () => {
  const busy: AgentStateValue = { kind: "busy" };
  const tabs = [
    tab("t1", "a", ["p1"]),
    tab("t2", "a", ["p2"]),
    tab("t3", "b", ["p3"]),
  ];

  it("closes a tab at once when nothing runs in it", () => {
    expect(closeTabRequest(tabs, {}, "t1")).toEqual({
      title: "Fermer l'onglet",
      message: null,
      tabIds: ["t1"],
      projectId: null,
    });
  });

  it("asks first when Claude is working there, with the desktop's words", () => {
    const request = closeTabRequest(tabs, { p1: busy }, "t1");
    expect(request?.message).toContain("Claude travaille encore");
    expect(closeTabRequest(tabs, { p1: busy }, "t2")?.message).toBeNull();
  });

  it("knows no tab it does not hold", () => {
    expect(closeTabRequest(tabs, {}, "gone")).toBeNull();
    expect(closeProjectRequest(tabs, {}, "none")).toBeNull();
  });

  it("closes every tab of a project in one request", () => {
    const request = closeProjectRequest(tabs, { p2: busy }, "a");
    expect(request?.title).toBe("Fermer les onglets du projet");
    expect(request?.tabIds).toEqual(["t1", "t2"]);
    expect(request?.message).toContain("dans ce projet");
    expect(closeProjectRequest(tabs, {}, "b")?.title).toBe("Fermer l'onglet");
  });

  it("reads a project's tabs again when the answer comes", () => {
    const request = closeProjectRequest(tabs, { p2: busy }, "a");
    if (!request) throw new Error("no request");
    const later = [tab("t2", "a", ["p2"]), tab("t4", "a", ["p4"]), tabs[2]];
    expect(tabIdsToClose(request, later)).toEqual(["t2", "t4"]);
    const single = closeTabRequest(tabs, {}, "t1");
    if (!single) throw new Error("no request");
    expect(tabIdsToClose(single, later)).toEqual(["t1"]);
  });
});

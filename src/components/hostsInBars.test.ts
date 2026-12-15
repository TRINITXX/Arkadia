// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Project, Tab } from "@/types";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@tauri-apps/api/core", () => ({
  invoke: () => Promise.reject(new Error("outside the app")),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    isMaximized: () => Promise.resolve(false),
    onResized: () => Promise.resolve(() => {}),
  }),
}));

const { Sidepanel } = await import("@/components/Sidepanel");
const { TabBar } = await import("@/components/TabBar");
const { localHost, otherHost } = await import("@/lib/remoteTabs");

// The link is never started here: the other machine stays away.
const LOCAL = localHost();
const OTHER = otherHost(LOCAL);

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function mount(node: React.ReactElement): HTMLDivElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(node));
  return container;
}

function tab(id: string, host?: Tab["host"]): Tab {
  return {
    id,
    projectId: "p1",
    tree: { kind: "leaf", paneId: `${id}-p` },
    activePaneId: `${id}-p`,
    panes: {
      [`${id}-p`]: { id: `${id}-p`, title: `titre ${id}`, cwd: null },
    },
    ...(host ? { host } : {}),
  };
}

const TABS = [tab("local"), tab("away", OTHER)];

// Only the Mac's tabs carry a logo: pc1's carry none.
const macOnly = (host: Tab["host"]) => (host === "mac" ? "mac" : undefined);
const markOf = (row: HTMLElement) =>
  row.querySelector<SVGElement>("svg[data-host]")?.dataset.host;

describe("TabBar with two machines", () => {
  it("marks the Mac's tabs only and opens only the reachable ones", () => {
    const onActivate = vi.fn();
    const el = mount(
      createElement(TabBar, {
        tabs: TABS,
        activeTabId: null,
        bellTabs: {},
        accountMarks: {},
        onActivate,
        onClose: () => {},
        onContextMenu: () => {},
        onSpawn: () => {},
        onReorder: () => {},
        windowControls: false,
      }),
    );
    const rows = [...el.querySelectorAll<HTMLElement>("[data-active-tab]")];
    expect(rows.map(markOf)).toEqual([LOCAL, OTHER].map(macOnly));
    expect(rows[0].getAttribute("aria-disabled")).toBeNull();
    expect(rows[1].getAttribute("aria-disabled")).toBe("true");
    act(() => rows[1].click());
    expect(onActivate).not.toHaveBeenCalled();
    act(() => rows[0].click());
    expect(onActivate).toHaveBeenCalledWith("local");
  });
});

describe("Sidepanel with two machines", () => {
  const project: Project = {
    id: "p1",
    name: "Arkadia",
    path: "C:\\Arkadia",
    color: "#a1a1aa",
    order: 0,
  };

  function mountPanel(onNewTabHostChange?: (h: Tab["host"]) => void) {
    const onActivateTab = vi.fn();
    const el = mount(
      createElement(Sidepanel, {
        projects: [project],
        workspaces: [],
        activeProjectId: "p1",
        onActivate: () => {},
        onAdd: () => {},
        onAddWorkspace: () => {},
        onProjectContextMenu: () => {},
        onTabContextMenu: () => {},
        onCloseProjectTabs: () => {},
        onCloseTab: () => {},
        onWorkspaceContextMenu: () => {},
        onMoveProject: () => {},
        onPlaceProjectInRoot: () => {},
        onReorderWorkspaces: () => {},
        onPlaceWorkspaceInRoot: () => {},
        onToggleWorkspaceCollapsed: () => {},
        onReorderActive: () => {},
        onRestoreSession: null,
        onOpenSessions: () => {},
        onActivateTab,
        tabs: TABS,
        paneAgentStates: {},
        activeTabIdByProject: {},
        activeProjectIds: new Set(["p1"]),
        hiddenTabIds: new Set<string>(),
        accountMarks: {},
        accountsPanel: null,
        remindersPanel: null,
        newTabHost: LOCAL,
        onNewTabHostChange,
      }),
    );
    // The first render shows « Inactive »: open the active list.
    act(() =>
      [...el.querySelectorAll("button")]
        .find((b) => b.textContent?.startsWith("Active"))
        ?.click(),
    );
    return { el, onActivateTab };
  }

  it("marks the Mac's listed tabs only and greys the other machine's", () => {
    const { el, onActivateTab } = mountPanel();
    const rows = [...el.querySelectorAll<HTMLElement>("button")].filter((b) =>
      b.textContent?.startsWith("titre"),
    );
    expect(rows.map(markOf)).toEqual([LOCAL, OTHER].map(macOnly));
    act(() => rows[1].click());
    expect(onActivateTab).not.toHaveBeenCalled();
    act(() => rows[0].click());
    expect(onActivateTab).toHaveBeenCalledWith("p1", "local");
  });

  it("has the switch only when the parent handles it, the away machine disabled", () => {
    expect(mountPanel().el.querySelector('[role="radiogroup"]')).toBeNull();
    act(() => root?.unmount());
    container?.remove();
    const onChange = vi.fn();
    const { el } = mountPanel(onChange);
    const radios = [
      ...el.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    ];
    expect(radios).toHaveLength(2);
    const away = radios.find((r) => r.querySelector(`[data-host="${OTHER}"]`));
    expect(away?.disabled).toBe(true);
  });
});

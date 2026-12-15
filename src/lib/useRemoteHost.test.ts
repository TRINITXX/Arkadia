// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PeerStatePayload } from "@/lib/remoteProtocol";
import type {
  RemotePane,
  RemoteProject,
  RemoteSnapshot,
} from "@/lib/remoteSnapshot";
import type { Project } from "@/types";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@tauri-apps/api/core", () => ({
  invoke: () => Promise.resolve(undefined),
}));
const heard = new Map<string, (e: { payload: unknown }) => void>();
vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, cb: (e: { payload: unknown }) => void) => {
    heard.set(name, cb);
    return Promise.resolve(() => {});
  },
}));
// The page runs on pc1: the other machine is the Mac.
vi.mock("@/lib/platform", () => ({ isMacOS: false }));

const { _resetPaneTransportForTests, isRemote, startPeerLink } =
  await import("@/lib/paneTransport");
const { useRemoteHost } = await import("@/lib/useRemoteHost");

function pane(id: string, badge: RemotePane["badge"] = null): RemotePane {
  return {
    id,
    title: id,
    badge,
    question: false,
    claude: false,
    chat: false,
  };
}

function project(id: string, paneIds: string[]): RemoteProject {
  return {
    id,
    name: id,
    color: "#fff",
    tabs: paneIds.map((p) => ({
      id: `mac-tab-${p}`,
      title: p,
      badge: null,
      question: false,
      activePaneId: p,
      panes: [pane(p, "busy")],
      tree: { kind: "leaf" as const, paneId: p },
      account: null,
    })),
  };
}

function snapshot(...projects: RemoteProject[]): RemoteSnapshot {
  return {
    active: projects,
    groups: [],
    activeProjectId: null,
    activeTabIdByProject: {},
  } as unknown as RemoteSnapshot;
}

const local = (id: string) =>
  ({ id, name: id, path: "/x", color: "#000", order: 0 }) as Project;

let root: Root | null = null;
const api: { current: ReturnType<typeof useRemoteHost> | null } = {
  current: null,
};

function mount(locals: Project[]) {
  function Probe({ projects }: { projects: Project[] }) {
    api.current = useRemoteHost(projects);
    return null;
  }
  root = createRoot(document.createElement("div"));
  const render = (projects: Project[]) =>
    act(() => root?.render(createElement(Probe, { projects })));
  render(locals);
  return render;
}

function peerState(payload: PeerStatePayload) {
  return act(async () => {
    heard.get("peer-state")?.({ payload });
  });
}

beforeEach(() => {
  heard.clear();
  _resetPaneTransportForTests();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  api.current = null;
});

describe("useRemoteHost", () => {
  it("starts listening to the peer link by itself", () => {
    mount([]);
    expect(heard.has("peer-state")).toBe(true);
    expect(heard.has("peer-event")).toBe(true);
  });

  it("is empty and disconnected before the Mac says anything", () => {
    mount([]);
    expect(api.current).toMatchObject({
      connected: false,
      projects: [],
      tabs: [],
      paneAgentStates: {},
    });
  });

  it("shows the Mac's tabs as Mac tabs and marks their panes remote", async () => {
    mount([local("shared")]);
    await peerState({
      connected: true,
      state: snapshot(project("shared", ["p1"]), project("mac-only", ["p2"])),
    });
    expect(api.current?.connected).toBe(true);
    expect(api.current?.tabs.map((t) => [t.id, t.host])).toEqual([
      ["mac-tab-p1", "mac"],
      ["mac-tab-p2", "mac"],
    ]);
    expect(api.current?.projects.map((p) => [p.id, p.host])).toEqual([
      ["mac-only", "mac"],
    ]);
    expect(api.current?.paneAgentStates.p1).toEqual({ kind: "busy" });
    expect(isRemote("p1")).toBe(true);
    expect(isRemote("p2")).toBe(true);
    expect(isRemote("local-pane")).toBe(false);
  });

  it("keeps the last snapshot, greyed, when the Mac goes away", async () => {
    mount([]);
    const state = snapshot(project("a", ["p1"]));
    await peerState({ connected: true, state });
    await peerState({ connected: false, state });
    expect(api.current?.connected).toBe(false);
    expect(api.current?.tabs).toHaveLength(1);
    expect(isRemote("p1")).toBe(true);
  });

  it("unmarks a pane once its tab has gone", async () => {
    mount([]);
    await peerState({
      connected: true,
      state: snapshot(project("a", ["p1", "p2"])),
    });
    await peerState({ connected: true, state: snapshot(project("a", ["p1"])) });
    expect(api.current?.tabs.map((t) => t.id)).toEqual(["mac-tab-p1"]);
    expect(isRemote("p1")).toBe(true);
    expect(isRemote("p2")).toBe(false);
  });

  it("does not repeat as remote-only a project that appears locally", async () => {
    const render = mount([]);
    await peerState({
      connected: true,
      state: snapshot(project("a", ["p1"])),
    });
    expect(api.current?.projects.map((p) => p.id)).toEqual(["a"]);
    render([local("a")]);
    expect(api.current?.projects).toEqual([]);
    expect(api.current?.tabs).toHaveLength(1);
  });

  it("unmarks every pane when the page unmounts it", async () => {
    mount([]);
    await peerState({
      connected: true,
      state: snapshot(project("a", ["p1"])),
    });
    act(() => root?.unmount());
    root = null;
    expect(isRemote("p1")).toBe(false);
  });
});

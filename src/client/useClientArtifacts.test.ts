// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientLink } from "@/client/clientLink";
import { setBridge, type Bridge } from "@/lib/bridge";
import type { RemoteAction } from "@/lib/remoteActions";
import type { RemoteSnapshot } from "@/lib/remoteSnapshot";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@tauri-apps/api/core", () => ({
  invoke: () => Promise.reject(new Error("not in this test")),
  convertFileSrc: (p: string) => p,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: () => Promise.resolve(() => {}),
}));

const { useClientArtifacts } = await import("@/client/useClientArtifacts");

const opened: string[] = [];
beforeEach(() => {
  setBridge({
    openUrl: (url: string) => {
      opened.push(url);
      return Promise.resolve();
    },
  } as unknown as Bridge);
});

const snapshot = (activeKey: string) =>
  ({
    artifacts: {
      t1: {
        activeKey,
        items: [
          {
            key: "artifact-1",
            kind: "page",
            title: "Plan",
            url: "https://claude.ai/artifact/abc",
          },
          { key: "simulator:p1", kind: "simulator", title: null },
        ],
      },
    },
  }) as unknown as RemoteSnapshot;

let root: Root | null = null;

function mount(
  initial: RemoteSnapshot,
  tabId: string | undefined,
  act_: (action: RemoteAction) => Promise<object>,
) {
  const actions: RemoteAction[] = [];
  const said: string[] = [];
  const link = {
    act: (action: RemoteAction) => {
      actions.push(action);
      return act_(action);
    },
  } as unknown as ClientLink;
  const api: { current: ReturnType<typeof useClientArtifacts> | null } = {
    current: null,
  };
  function Probe({ snap }: { snap: RemoteSnapshot }) {
    api.current = useClientArtifacts(link, snap, tabId, (m) => said.push(m));
    return null;
  }
  root = createRoot(document.createElement("div"));
  const render = (snap: RemoteSnapshot) =>
    act(() => root?.render(createElement(Probe, { snap })));
  render(initial);
  return { actions, said, api, render };
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  opened.length = 0;
});

describe("the Mac page's artifact panel", () => {
  it("shows pc1's panel for the tab on screen, none for another tab", () => {
    const { api } = mount(snapshot("simulator:p1"), "t1", () =>
      Promise.resolve({}),
    );
    expect(api.current?.items.map((i) => i.key)).toEqual([
      "artifact-1",
      "simulator:p1",
    ]);
    expect(api.current?.active?.key).toBe("simulator:p1");
    const other = mount(snapshot("simulator:p1"), "t2", () =>
      Promise.resolve({}),
    );
    expect(other.api.current?.items).toEqual([]);
    expect(other.api.current?.active).toBeUndefined();
  });

  it("opens a page in the browser when its tab is clicked, and shows it", () => {
    const { api, actions } = mount(snapshot("simulator:p1"), "t1", () =>
      Promise.resolve({}),
    );
    act(() => api.current?.select("artifact-1"));
    expect(opened).toEqual(["https://claude.ai/artifact/abc"]);
    expect(api.current?.active?.key).toBe("artifact-1");
    // The simulator shows here: nothing to open.
    act(() => api.current?.select("simulator:p1"));
    expect(opened).toHaveLength(1);
    // Picking never changes pc1's screen.
    expect(actions).toEqual([]);
  });

  it("follows pc1 when it brings another item forward", () => {
    const { api, render } = mount(snapshot("artifact-1"), "t1", () =>
      Promise.resolve({}),
    );
    act(() => api.current?.select("artifact-1"));
    render(snapshot("simulator:p1"));
    expect(api.current?.active?.key).toBe("simulator:p1");
  });

  it("closes an item or the panel on pc1, and says pc1's refusal", async () => {
    const { api, actions, said } = mount(snapshot("artifact-1"), "t1", () =>
      Promise.reject(new Error("client devices only")),
    );
    act(() => api.current?.close("artifact-1"));
    act(() => api.current?.closePanel());
    expect(actions).toEqual([
      { kind: "artifactClose", tabId: "t1", key: "artifact-1" },
      { kind: "artifactClosePanel", tabId: "t1" },
    ]);
    await vi.waitFor(() =>
      expect(said).toEqual(["client devices only", "client devices only"]),
    );
  });
});

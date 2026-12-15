// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Tab } from "@/types";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const asked: [string, boolean][] = [];
let answer: () => Promise<unknown> = () => Promise.resolve(undefined);
vi.mock("@/lib/peerActions", () => ({
  peerNewTab: (projectId: string, chat: boolean) => {
    asked.push([projectId, chat]);
    return answer();
  },
}));

const { useRemoteNewTab } = await import("@/lib/useRemoteNewTab");

function tab(id: string, projectId: string): Tab {
  return {
    id,
    projectId,
    tree: { kind: "leaf", paneId: id },
    activePaneId: id,
    panes: { [id]: { id, title: id, cwd: null } },
    host: "mac",
  };
}

let root: Root | null = null;
const api: { current: ReturnType<typeof useRemoteNewTab> | null } = {
  current: null,
};
const arrived: [string, string][] = [];

function mount(tabs: Tab[]) {
  function Probe({ tabs }: { tabs: Tab[] }) {
    api.current = useRemoteNewTab(tabs, (p, t) => arrived.push([p, t]));
    return null;
  }
  root = createRoot(document.createElement("div"));
  const render = (next: Tab[]) =>
    act(() => root?.render(createElement(Probe, { tabs: next })));
  render(tabs);
  return render;
}

beforeEach(() => {
  asked.length = 0;
  arrived.length = 0;
  answer = () => Promise.resolve(undefined);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  api.current = null;
});

describe("useRemoteNewTab", () => {
  it("asks the other machine, then reports the tab its snapshot brings", async () => {
    const render = mount([tab("mac-1", "p")]);
    await act(async () => {
      await api.current?.request("p", true);
    });
    expect(asked).toEqual([["p", true]]);
    expect(arrived).toEqual([]);
    await render([tab("mac-1", "p"), tab("mac-2", "p")]);
    expect(arrived).toEqual([["p", "mac-2"]]);
    // Said once: a later snapshot does not say it again.
    await render([tab("mac-1", "p"), tab("mac-2", "p"), tab("mac-3", "p")]);
    expect(arrived).toEqual([["p", "mac-2"]]);
  });

  it("takes the tab its answer names, even among older ones", async () => {
    answer = () => Promise.resolve({ tabId: "mac-9" });
    const render = mount([]);
    await act(async () => {
      await api.current?.request("p", false);
    });
    await render([tab("mac-8", "p")]);
    expect(arrived).toEqual([]);
    await render([tab("mac-8", "p"), tab("mac-9", "p")]);
    expect(arrived).toEqual([["p", "mac-9"]]);
  });

  it("gives each of two requests its own tab", async () => {
    const render = mount([]);
    await act(async () => {
      await api.current?.request("p", false);
      await api.current?.request("p", false);
    });
    await render([tab("mac-1", "p"), tab("mac-2", "p")]);
    expect(arrived.map(([, t]) => t).sort()).toEqual(["mac-1", "mac-2"]);
  });

  it("rejects with the link's error and waits for nothing", async () => {
    answer = () => Promise.reject("the Mac is not connected");
    const render = mount([]);
    let failure: unknown;
    await act(async () => {
      await api.current?.request("p", false).catch((e) => (failure = e));
    });
    expect(failure).toBe("the Mac is not connected");
    await render([tab("mac-1", "p")]);
    expect(arrived).toEqual([]);
  });
});

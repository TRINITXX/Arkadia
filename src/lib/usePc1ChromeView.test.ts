// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@tauri-apps/api/core", () => ({
  invoke: () => Promise.reject(new Error("not in this test")),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: () => Promise.resolve(() => {}),
}));
// The real clipboard is never touched: `writeClipboard` is injected.
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  readText: () => Promise.reject(new Error("not in this test")),
  writeText: () => Promise.reject(new Error("not in this test")),
}));

const { usePc1ChromeView } = await import("@/lib/usePc1ChromeView");
import type { MirrorSubscribe } from "@/lib/usePc1ChromeView";

const PANE = "pane-1";

type Handler = (payload: unknown) => void;

let root: Root | null = null;
let handlers: Map<string, Set<Handler>>;
let written: string[];

class FakeResizeObserver {
  observe() {}
  disconnect() {}
}

const call = () => Promise.resolve();
const subscribe: MirrorSubscribe = (name, cb) => {
  let set = handlers.get(name);
  if (!set) {
    set = new Set();
    handlers.set(name, set);
  }
  set.add(cb);
  return () => set.delete(cb);
};
const writeClipboard = (text: string) => {
  written.push(text);
  return Promise.resolve();
};

function Probe() {
  const api = usePc1ChromeView({
    paneId: PANE,
    call,
    subscribe,
    writeClipboard,
  });
  return createElement("div", { ref: api.areaRef });
}

/** pc1's `name` event, heard by every subscriber. */
const hear = (name: string, payload: unknown) =>
  act(() => handlers.get(name)?.forEach((cb) => cb(payload)));

beforeEach(() => {
  handlers = new Map();
  written = [];
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  root = createRoot(document.createElement("div"));
  act(() => root?.render(createElement(Probe)));
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.unstubAllGlobals();
});

describe("usePc1ChromeView's copies", () => {
  it("writes this pane's copy into the Mac's clipboard", () => {
    hear("chrome-mirror-clipboard", { paneId: PANE, text: "été" });
    expect(written).toEqual(["été"]);
  });

  it("writes nothing for another pane's copy or a malformed one", () => {
    hear("chrome-mirror-clipboard", { paneId: "pane-2", text: "a" });
    hear("chrome-mirror-clipboard", { paneId: PANE, text: "" });
    hear("chrome-mirror-clipboard", { paneId: PANE, text: 3 });
    hear("chrome-mirror-clipboard", { paneId: PANE });
    hear("chrome-mirror-clipboard", "a");
    expect(written).toEqual([]);
  });

  it("stops hearing copies once unmounted", () => {
    act(() => root?.unmount());
    root = null;
    expect(handlers.get("chrome-mirror-clipboard")?.size ?? 0).toBe(0);
  });

  it("swallows a failed write", async () => {
    act(() => root?.unmount());
    const failing = vi.fn(() => Promise.reject(new Error("denied")));
    function Failing() {
      const api = usePc1ChromeView({
        paneId: PANE,
        call,
        subscribe,
        writeClipboard: failing,
      });
      return createElement("div", { ref: api.areaRef });
    }
    root = createRoot(document.createElement("div"));
    act(() => root?.render(createElement(Failing)));
    hear("chrome-mirror-clipboard", { paneId: PANE, text: "a" });
    await act(async () => {
      await Promise.resolve();
    });
    expect(failing).toHaveBeenCalledWith("a");
  });
});

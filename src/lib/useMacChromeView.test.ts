// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chromeViewId } from "@/lib/macChromeView";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@tauri-apps/api/core", () => ({
  invoke: () => Promise.reject(new Error("not in this test")),
  Channel: class {},
}));

const { OPEN_FAILED, RESIZE_DELAY_MS, useMacChromeView } =
  await import("@/lib/useMacChromeView");
import type { MacChromeViewApi } from "@/lib/useMacChromeView";

const DEVICE = "f583e94f-41c8-4543-b571-eff4ea656ac3";
const KEY = "chrome:pane-1";
const VIEW_ID = chromeViewId(KEY);

type Sent = [string, Record<string, unknown>];
interface FakeChannel {
  onmessage: (message: unknown) => void;
}

let root: Root | null = null;
let sent: Sent[];
let channels: FakeChannel[];
let observers: { fire: (width: number, height: number) => void }[];
/** What `call` does for a command: resolves unless it says otherwise. */
let answer: (cmd: string, n: number) => Promise<unknown>;
let api: MacChromeViewApi;
/** The Mac's browser the probe asks for. */
let device = DEVICE;
/** Whether the probe shows OpenCLI's window. */
let opencli = false;

class FakeResizeObserver {
  constructor(private callback: (entries: unknown[]) => void) {
    observers.push({
      fire: (width, height) =>
        this.callback([{ contentRect: { width, height } }]),
    });
  }
  observe() {}
  disconnect() {}
}

const call = (cmd: string, args: Record<string, unknown> = {}) => {
  sent.push([cmd, args]);
  return answer(cmd, sent.filter(([c]) => c === cmd).length);
};
const createChannel = () => {
  const channel: FakeChannel = { onmessage: () => {} };
  channels.push(channel);
  return channel;
};

function Probe() {
  api = useMacChromeView({
    viewKey: KEY,
    deviceId: device,
    opencli,
    call,
    createChannel,
  });
  return createElement("div", { ref: api.areaRef });
}

/** Lets the promises of the hook settle. */
const flush = () =>
  act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });

const commands = (cmd: string) => sent.filter(([c]) => c === cmd);

async function mountOpened(width = 700, height = 500) {
  root = createRoot(document.createElement("div"));
  act(() => root?.render(createElement(Probe)));
  await act(async () => observers[0]?.fire(width, height));
  await flush();
}

const send = (n: number, message: unknown) =>
  act(() => channels[n]?.onmessage(message));

beforeEach(() => {
  device = DEVICE;
  opencli = false;
  sent = [];
  channels = [];
  observers = [];
  answer = () => Promise.resolve();
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
});

afterEach(async () => {
  act(() => root?.unmount());
  root = null;
  await flush();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useMacChromeView", () => {
  it("opens the view at the image area's size, with its channel", async () => {
    root = createRoot(document.createElement("div"));
    act(() => root?.render(createElement(Probe)));
    await flush();
    // Nothing before the area is laid out.
    expect(sent).toEqual([]);
    expect(api.state.phase).toBe("loading");

    await act(async () => observers[0]?.fire(700.4, 499.6));
    await flush();
    expect(sent).toEqual([
      [
        "mac_chrome_view_open",
        {
          viewId: VIEW_ID,
          deviceId: DEVICE,
          width: 700,
          height: 500,
          onEvent: channels[0],
        },
      ],
    ]);
    expect(VIEW_ID).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  });

  it("opens OpenCLI's window with no browser named, then drives it alike", async () => {
    opencli = true;
    device = "";
    await mountOpened();
    act(() => api.select(3));
    await flush();
    expect(sent).toEqual([
      [
        "mac_chrome_view_open_opencli",
        { viewId: VIEW_ID, width: 700, height: 500, onEvent: channels[0] },
      ],
      ["mac_chrome_view_select", { viewId: VIEW_ID, tabId: 3 }],
    ]);
  });

  it("shows each image in place of the last, and the tabs", async () => {
    await mountOpened();
    await send(0, { type: "frame", data: "AAA", width: 700, height: 500 });
    expect(api.state.phase).toBe("live");
    expect(api.state.frame?.src).toBe("data:image/jpeg;base64,AAA");
    await send(0, { type: "frame", data: "BBB", width: 700, height: 500 });
    expect(api.state.frame?.src).toBe("data:image/jpeg;base64,BBB");

    await send(0, {
      type: "tabs",
      shownTabId: 2,
      tabs: [
        {
          tabId: 1,
          title: "A",
          url: "https://a.fr/",
          favIconUrl: null,
          active: false,
        },
        {
          tabId: 2,
          title: "B",
          url: "https://b.fr/",
          favIconUrl: null,
          active: true,
        },
      ],
    });
    expect(api.state.tabs.map((t) => t.title)).toEqual(["A", "B"]);
    expect(api.state.shownTabId).toBe(2);
    // A message that is no event changes nothing.
    await send(0, { type: "nope" });
    expect(api.state.frame?.src).toBe("data:image/jpeg;base64,BBB");
  });

  it("sends the tabs, the bar and the input to the shell", async () => {
    await mountOpened();
    act(() => api.select(3));
    act(() => api.closeTab(4));
    act(() => api.history("back"));
    act(() => api.history("reload"));
    act(() => api.navigate("  example.com "));
    act(() => api.navigate("   "));
    act(() => api.showWindow());
    act(() => api.input({ kind: "text", text: "é" }));
    await flush();
    expect(sent.slice(1)).toEqual([
      ["mac_chrome_view_select", { viewId: VIEW_ID, tabId: 3 }],
      ["mac_chrome_view_close_tab", { viewId: VIEW_ID, tabId: 4 }],
      ["mac_chrome_view_history", { viewId: VIEW_ID, action: "back" }],
      ["mac_chrome_view_history", { viewId: VIEW_ID, action: "reload" }],
      ["mac_chrome_view_navigate", { viewId: VIEW_ID, url: "  example.com " }],
      ["mac_chrome_view_show_window", { viewId: VIEW_ID }],
      [
        "mac_chrome_view_input",
        { viewId: VIEW_ID, event: { kind: "text", text: "é" } },
      ],
    ]);
  });

  it("breaks nothing when a command fails", async () => {
    await mountOpened();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    answer = (cmd) =>
      cmd === "mac_chrome_view_open"
        ? Promise.resolve()
        : Promise.reject(new Error("pas d'historique"));
    act(() => api.history("back"));
    act(() => api.select(1));
    act(() => api.input({ kind: "text", text: "a" }));
    await flush();
    expect(api.state.phase).toBe("loading");
    // Back with no history is no news; the others are logged.
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("tells the shell of a new size after a short delay, once", async () => {
    await mountOpened();
    await act(async () => observers[0]?.fire(800, 500));
    await act(async () => observers[0]?.fire(820, 520));
    await act(async () => observers[0]?.fire(840, 540));
    expect(commands("mac_chrome_view_resize")).toEqual([]);
    await act(async () => vi.advanceTimersByTime(RESIZE_DELAY_MS - 1));
    expect(commands("mac_chrome_view_resize")).toEqual([]);
    await act(async () => vi.advanceTimersByTime(1));
    expect(commands("mac_chrome_view_resize")).toEqual([
      ["mac_chrome_view_resize", { viewId: VIEW_ID, width: 840, height: 540 }],
    ]);
    // The same size again says nothing.
    await act(async () => observers[0]?.fire(840, 540));
    await act(async () => vi.advanceTimersByTime(RESIZE_DELAY_MS));
    expect(commands("mac_chrome_view_resize")).toHaveLength(1);
  });

  it("tells a size that changed while the view was opening", async () => {
    let opened: () => void = () => {};
    answer = (cmd) =>
      cmd === "mac_chrome_view_open"
        ? new Promise<void>((resolve) => (opened = resolve))
        : Promise.resolve();
    root = createRoot(document.createElement("div"));
    act(() => root?.render(createElement(Probe)));
    await act(async () => observers[0]?.fire(700, 500));
    await act(async () => observers[0]?.fire(900, 600));
    await act(async () => vi.advanceTimersByTime(RESIZE_DELAY_MS));
    expect(commands("mac_chrome_view_resize")).toEqual([]);
    opened();
    await flush();
    await act(async () => vi.advanceTimersByTime(RESIZE_DELAY_MS));
    expect(commands("mac_chrome_view_resize")).toEqual([
      ["mac_chrome_view_resize", { viewId: VIEW_ID, width: 900, height: 600 }],
    ]);
  });

  it("says why it is gone, and Réessayer opens the view again", async () => {
    await mountOpened();
    await send(0, { type: "frame", data: "AAA", width: 700, height: 500 });
    await send(0, {
      type: "gone",
      reason: "La fenêtre de Chrome a été fermée.",
    });
    expect(api.state.phase).toBe("gone");
    expect(api.state.reason).toBe("La fenêtre de Chrome a été fermée.");
    expect(api.state.frame).toBeNull();
    // Nothing is sent to a view that has ended.
    act(() => api.input({ kind: "text", text: "a" }));
    await flush();
    expect(commands("mac_chrome_view_input")).toEqual([]);

    act(() => api.retry());
    await flush();
    expect(api.state.phase).toBe("loading");
    await act(async () => observers[1]?.fire(700, 500));
    await flush();
    expect(sent.map(([cmd]) => cmd)).toEqual([
      "mac_chrome_view_open",
      "mac_chrome_view_close",
      "mac_chrome_view_open",
    ]);
    expect(channels).toHaveLength(2);
    expect(commands("mac_chrome_view_open")[1]?.[1].onEvent).toBe(channels[1]);
    // The first channel is deaf now.
    await send(0, { type: "frame", data: "OLD", width: 1, height: 1 });
    expect(api.state.frame).toBeNull();
    await send(1, { type: "frame", data: "NEW", width: 700, height: 500 });
    expect(api.state.frame?.src).toBe("data:image/jpeg;base64,NEW");
  });

  it("starts clean when the Mac's device changes after the view is gone", async () => {
    await mountOpened();
    await send(0, {
      type: "gone",
      reason: "La fenêtre de Chrome a été fermée.",
    });
    expect(api.state.phase).toBe("gone");

    device = "another-device";
    act(() => root?.render(createElement(Probe)));
    await flush();
    expect(api.state.phase).toBe("loading");
    expect(api.state.reason).toBeNull();
    await act(async () => observers[1]?.fire(700, 500));
    await flush();
    expect(commands("mac_chrome_view_open")[1]?.[1].deviceId).toBe(device);
    // The view that runs is heard again.
    await send(1, { type: "frame", data: "NEW", width: 700, height: 500 });
    expect(api.state.phase).toBe("live");
  });

  it("sends a size again when its first sending failed", async () => {
    await mountOpened();
    answer = (cmd) =>
      cmd === "mac_chrome_view_resize"
        ? Promise.reject(new Error("fermé"))
        : Promise.resolve();
    await act(async () => observers[0]?.fire(840, 540));
    await act(async () => vi.advanceTimersByTime(RESIZE_DELAY_MS));
    expect(commands("mac_chrome_view_resize")).toHaveLength(1);
    // The same size, heard by nobody: it is sent once more.
    await act(async () => observers[0]?.fire(840, 540));
    await act(async () => vi.advanceTimersByTime(RESIZE_DELAY_MS));
    expect(commands("mac_chrome_view_resize")).toHaveLength(2);
  });

  it("closes the view when it unmounts, once the open has answered", async () => {
    let opened: () => void = () => {};
    answer = (cmd) =>
      cmd === "mac_chrome_view_open"
        ? new Promise<void>((resolve) => (opened = resolve))
        : Promise.resolve();
    await mountOpened();
    act(() => root?.unmount());
    root = null;
    await flush();
    // Not before the open in flight is over: it would end nothing.
    expect(commands("mac_chrome_view_close")).toEqual([]);
    opened();
    await flush();
    expect(commands("mac_chrome_view_close")).toEqual([
      ["mac_chrome_view_close", { viewId: VIEW_ID }],
    ]);
  });

  it("opens and closes nothing for an area that never had a size", async () => {
    root = createRoot(document.createElement("div"));
    act(() => root?.render(createElement(Probe)));
    await act(async () => observers[0]?.fire(0, 0));
    act(() => root?.unmount());
    root = null;
    await flush();
    expect(sent).toEqual([]);
  });

  it("falls back to the plain text with a shell that lacks the commands", async () => {
    answer = () =>
      Promise.reject(new Error("Command mac_chrome_view_open not found"));
    await mountOpened();
    expect(api.state.phase).toBe("unsupported");
  });

  it("ends on a refused open, with a reason and a way to retry", async () => {
    answer = () => Promise.reject(new Error("4 vues ouvertes au plus"));
    await mountOpened();
    expect(api.state.phase).toBe("gone");
    expect(api.state.reason).toBe(OPEN_FAILED);
  });
});

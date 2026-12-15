import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convertFileSrc, invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { TransientError } from "@/lib/bridge";
import { createClientLink, type ClientLink } from "@/client/clientLink";
import { installTauriShim, type ShimTarget } from "@/client/tauriShim";

/** The part of `WebSocket` the link uses; the test plays the server. */
class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  receive(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  /** What the client sent, apart from its replies to nothing. */
  sentOf(t: string) {
    return this.sent.filter((m) => m.t === t);
  }
}

type Listeners = Map<string, (() => void)[]>;
/** A stub of `window` or `document` that keeps its listeners. */
function withListeners(listeners: Listeners) {
  return {
    addEventListener(type: string, listener: () => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
  };
}
function fire(listeners: Listeners, type: string) {
  for (const listener of listeners.get(type) ?? []) listener();
}

let target: ShimTarget & {
  atob: typeof atob;
  addEventListener: (type: string, listener: () => void) => void;
};
let windowListeners: Listeners;
let documentListeners: Listeners;
let link: ClientLink;

/** The page's first socket, opened. */
function connected(): FakeSocket {
  const socket = FakeSocket.all[0];
  socket.open();
  return socket;
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  windowListeners = new Map();
  documentListeners = new Map();
  vi.stubGlobal("document", withListeners(documentListeners));
  // `@tauri-apps/api` reads its internals from `window`.
  target = { atob: globalThis.atob, ...withListeners(windowListeners) };
  vi.stubGlobal("window", target);
  link = createClientLink(() => "ws://pc1/ws");
  installTauriShim(target, link);
  link.start();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("invoke", () => {
  it("goes over the socket and resolves with the reply's result", async () => {
    const socket = connected();
    const answer = invoke("list_live_panes", { all: true });
    expect(socket.sent).toEqual([
      { t: "invoke", id: 1, cmd: "list_live_panes", args: { all: true } },
    ]);
    socket.receive({ t: "reply", id: 1, result: ["a", "b"] });
    expect(await answer).toEqual(["a", "b"]);
  });

  it("rejects with the command's error text, as Tauri does", async () => {
    const socket = connected();
    const answer = invoke("send_input", {});
    socket.receive({ t: "reply", id: 1, error: "no such pane" });
    await expect(answer).rejects.toBe("no such pane");
  });

  it("hands a base64 body back as an ArrayBuffer, as a raw response", async () => {
    const socket = connected();
    const answer = invoke<ArrayBuffer>("read_image_bytes", {
      path: "C:/a.png",
    });
    socket.receive({
      t: "reply",
      id: 1,
      result: btoa(String.fromCharCode(0xff, 0xd8, 0x00, 0x7f)),
      encoding: "base64",
    });
    const bytes = await answer;
    expect(bytes).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(bytes)]).toEqual([0xff, 0xd8, 0x00, 0x7f]);
  });

  it("answers the commands of pc1's own window here, with nothing sent", async () => {
    const socket = connected();
    for (const cmd of [
      "remote_desktop_chat_input",
      "ui_heartbeat",
      "popup_open_in_main",
      "set_pane_projects",
      "warm_session_index",
      "release_session_index",
    ])
      expect(await invoke(cmd, {})).toBeUndefined();
    expect(socket.sent).toEqual([]);
  });

  it("drops the Mac shell's commands outside the shell, with nothing sent", async () => {
    const socket = connected();
    expect(await invoke("mac_notify", { title: "t" })).toBeUndefined();
    expect(await invoke("mac_set_badge", { count: 1 })).toBeUndefined();
    expect(socket.sent).toEqual([]);
  });

  it("fails with a TransientError when the connection drops meanwhile", async () => {
    const socket = connected();
    const answer = invoke("chat_command", {});
    socket.close();
    await expect(answer).rejects.toBeInstanceOf(TransientError);
  });

  it("fails with a TransientError while the socket is down", async () => {
    await expect(invoke("list_live_panes")).rejects.toBeInstanceOf(
      TransientError,
    );
  });
});

describe("listen", () => {
  it("sends one listen per event and one unlisten after the last handler", async () => {
    const socket = connected();
    const first = await listen("terminal-bell", () => {});
    const second = await listen("terminal-bell", () => {});
    expect(socket.sentOf("listen")).toEqual([
      { t: "listen", event: "terminal-bell" },
    ]);
    await first();
    expect(socket.sentOf("unlisten")).toEqual([]);
    await second();
    expect(socket.sentOf("unlisten")).toEqual([
      { t: "unlisten", event: "terminal-bell" },
    ]);
  });

  it("gives every handler of the event the payload in Tauri's event shape", async () => {
    const socket = connected();
    const a = vi.fn();
    const b = vi.fn();
    await listen("terminal-cwd", a);
    await listen("terminal-cwd", b);
    socket.receive({ t: "event", name: "terminal-cwd", payload: { id: "p1" } });
    expect(a).toHaveBeenCalledOnce();
    expect(a.mock.calls[0][0]).toMatchObject({
      event: "terminal-cwd",
      payload: { id: "p1" },
    });
    expect(typeof a.mock.calls[0][0].id).toBe("number");
    expect(b.mock.calls[0][0].payload).toEqual({ id: "p1" });
  });

  it("stops calling a handler once it is unlistened", async () => {
    const socket = connected();
    const handler = vi.fn();
    const stop = await listen("terminal-bell", handler);
    await stop();
    socket.receive({ t: "event", name: "terminal-bell", payload: "p1" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("fires agent-state-changed once: the server sends it to every socket", async () => {
    const socket = connected();
    const handler = vi.fn();
    await listen("agent-state-changed", handler);
    // Not asked through the relay, or the event would come twice.
    expect(socket.sentOf("listen")).toEqual([]);
    socket.receive({ t: "event", name: "agent-state-changed", payload: {} });
    expect(handler).toHaveBeenCalledOnce();
  });

  it("listens again after a reconnect, and tells views to re-read", async () => {
    const first = connected();
    const bell = vi.fn();
    const state = vi.fn();
    await listen("terminal-bell", bell);
    await listen("agent-state-changed", state);
    first.close();
    await vi.advanceTimersByTimeAsync(500);
    const second = FakeSocket.all[1];
    expect(second).toBeDefined();
    second.open();
    expect(second.sentOf("listen")).toEqual([
      { t: "listen", event: "terminal-bell" },
    ]);
    expect(state).toHaveBeenCalledOnce();
    second.receive({ t: "event", name: "terminal-bell", payload: "p1" });
    expect(bell).toHaveBeenCalledOnce();
  });
});

describe("the page", () => {
  it("is no Tauri webview, and serves arkmedia from pc1's /video route", () => {
    expect(isTauri()).toBe(false);
    expect(convertFileSrc("", "arkmedia")).toBe("/video");
    expect(convertFileSrc("C:\\v 1.mp4", "arkmedia")).toBe(
      "/video?path=C%3A%5Cv%201.mp4",
    );
  });

  it("is the client window for getCurrentWindow", () => {
    expect(target.__TAURI_INTERNALS__?.metadata).toEqual({
      currentWindow: { label: "client" },
      currentWebview: { windowLabel: "client", label: "client" },
    });
  });
});

describe("the session", () => {
  it("waits to be used again once another page replaced it", async () => {
    const first = connected();
    first.receive({ t: "replaced" });
    first.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(link.getView().status).toBe("replaced");
    fire(windowListeners, "focus");
    expect(FakeSocket.all).toHaveLength(2);
  });

  it("sends the panes shown and the live chats again after a reconnect", async () => {
    const first = connected();
    const start = (chatId: string) => ({ command: { type: "start", chatId } });
    const calls: [string, Record<string, unknown>][] = [
      ["set_shown_panes", { panes: ["a"] }],
      ["set_shown_panes", { panes: ["b"] }],
      ["chat_command", start("c1")],
      ["chat_command", start("c2")],
      ["chat_command", { command: { type: "send", chatId: "c1" } }],
    ];
    for (const [cmd, args] of calls) invoke(cmd, args).catch(() => {});
    link.releaseChat("c2");
    first.close();
    await vi.advanceTimersByTimeAsync(500);
    const second = FakeSocket.all[1];
    second.open();
    expect(second.sentOf("invoke").map(({ cmd, args }) => [cmd, args])).toEqual(
      [
        ["set_shown_panes", { panes: ["b"] }],
        ["request_render", { sessionId: "b" }],
        ["chat_command", start("c1")],
      ],
    );
  });

  it("tells pc1 where Alexis is on every open, the last word only", async () => {
    link.setPresence(true);
    link.setPresence(false);
    const first = connected();
    expect(first.sentOf("presence")).toEqual([
      { t: "presence", present: false },
    ]);
    link.setPresence(true);
    first.close();
    await vi.advanceTimersByTimeAsync(500);
    const second = FakeSocket.all[1];
    second.open();
    expect(second.sentOf("presence")).toEqual([
      { t: "presence", present: true },
    ]);
  });

  it("wakes only the panes a call newly shows", () => {
    const socket = connected();
    invoke("set_shown_panes", { panes: ["a"] }).catch(() => {});
    invoke("set_shown_panes", { panes: ["a", "b"] }).catch(() => {});
    invoke("set_shown_panes", { panes: ["b"] }).catch(() => {});
    expect(socket.sentOf("invoke").map(({ cmd, args }) => [cmd, args])).toEqual(
      [
        ["set_shown_panes", { panes: ["a"] }],
        ["request_render", { sessionId: "a" }],
        ["set_shown_panes", { panes: ["a", "b"] }],
        ["request_render", { sessionId: "b" }],
        ["set_shown_panes", { panes: ["b"] }],
      ],
    );
  });
});

describe("over a real Tauri runtime", () => {
  it("keeps the native prefixes local and sends the rest to pc1", async () => {
    const native = vi.fn(() => Promise.resolve("touched"));
    const real: ShimTarget = {
      __TAURI_INTERNALS__: { invoke: native, convertFileSrc: () => "native" },
    };
    installTauriShim(real, link, ["plugin:notification|"]);
    const socket = connected();
    const internals = real.__TAURI_INTERNALS__!;
    expect(await internals.invoke?.("plugin:notification|notify", {})).toBe(
      "touched",
    );
    expect(socket.sent).toEqual([]);
    void internals.invoke?.("list_live_panes", {});
    expect(socket.sentOf("invoke")).toHaveLength(1);
    expect(native).toHaveBeenCalledOnce();
    // Other protocols stay the runtime's own.
    expect(internals.convertFileSrc?.("x", "arkvisual")).toBe("native");
  });

  it("runs the mac_ commands natively once the shell announced itself", async () => {
    const native = vi.fn(() => Promise.resolve("shown"));
    const shell: ShimTarget = {
      __TAURI_INTERNALS__: { invoke: native },
      __ARKADIA_MAC_SHELL__: { version: 1 },
    };
    installTauriShim(shell, link);
    const socket = connected();
    const args = { title: "Arkadia", body: "Claude a fini", paneId: "p1" };
    expect(await shell.__TAURI_INTERNALS__?.invoke?.("mac_notify", args)).toBe(
      "shown",
    );
    expect(native).toHaveBeenCalledWith("mac_notify", args, undefined);
    expect(socket.sent).toEqual([]);
  });

  it("drops the mac_ commands over a runtime that is not the shell", async () => {
    const native = vi.fn(() => Promise.resolve("shown"));
    const other: ShimTarget = { __TAURI_INTERNALS__: { invoke: native } };
    installTauriShim(other, link);
    const socket = connected();
    expect(
      await other.__TAURI_INTERNALS__?.invoke?.("mac_set_badge", { count: 2 }),
    ).toBeUndefined();
    expect(native).not.toHaveBeenCalled();
    expect(socket.sent).toEqual([]);
  });

  it("goes in its own global when Tauri locked the real one", async () => {
    const native = vi.fn(() => Promise.resolve("touched"));
    // As `core.js` and `manager/webview.rs` define them: neither writable
    // nor configurable.
    const internals = {};
    Object.defineProperty(internals, "invoke", { value: native });
    Object.defineProperty(internals, "metadata", {
      value: { currentWindow: { label: "mac" } },
    });
    const locked: ShimTarget = {};
    Object.defineProperty(locked, "__TAURI_INTERNALS__", { value: internals });
    installTauriShim(locked, link, ["plugin:notification|"]);
    const socket = connected();
    expect(locked.__TAURI_INTERNALS__).toBe(internals);
    const shim = locked.__ARKADIA_TAURI_INTERNALS__!;
    expect(await shim.invoke?.("plugin:notification|notify", {})).toBe(
      "touched",
    );
    void shim.invoke?.("list_live_panes", {});
    expect(socket.sentOf("invoke")).toHaveLength(1);
    // The rest is the runtime's own: the Mac's window.
    expect(shim.metadata).toEqual({ currentWindow: { label: "mac" } });
  });
});

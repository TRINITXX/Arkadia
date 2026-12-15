import { beforeEach, describe, expect, it, vi } from "vitest";

/** What the page sent to Rust, in order: [command, args]. */
const calls: [string, unknown][] = [];
/** How often the page read the link's state (`peer_state`), apart. */
let stateReads = 0;
/** Rust's answers, set per test: a command's reply, or its error. */
let answers: Record<string, (args: unknown) => unknown> = {};
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => {
    if (cmd === "peer_state") stateReads++;
    else calls.push([cmd, args]);
    try {
      return Promise.resolve(answers[cmd]?.(args));
    } catch (err) {
      return Promise.reject(err);
    }
  },
}));
/** The page's listeners, by event, as Rust would call them. */
const heard = new Map<string, (e: { payload: unknown }) => void>();
vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, cb: (e: { payload: unknown }) => void) => {
    heard.set(name, cb);
    return Promise.resolve(() => {});
  },
}));

const {
  _resetPaneTransportForTests,
  getPeerState,
  isPaneUnreachable,
  isRemote,
  markRemote,
  paneFire,
  paneInvoke,
  peerCloseTab,
  quietWhenRemote,
  startPeerLink,
  subscribePeerEvent,
  subscribePeerState,
  unmarkRemote,
} = await import("@/lib/paneTransport");

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

beforeEach(() => {
  calls.length = 0;
  stateReads = 0;
  answers = {};
  heard.clear();
  _resetPaneTransportForTests();
});

describe("a local pane (paneInvoke)", () => {
  it("is exactly the Tauri invoke: same command, same args, nothing else", async () => {
    answers.send_input = () => "ok";
    const args = { sessionId: "p1", bytes: [97, 13] };
    await expect(paneInvoke("p1", "send_input", args)).resolves.toBe("ok");
    expect(calls).toEqual([["send_input", args]]);
    expect(calls[0]?.[1]).toBe(args);
  });

  it("passes a call without args as it came", async () => {
    await paneInvoke("p1", "list_things");
    expect(calls).toEqual([["list_things", undefined]]);
  });

  it("keeps the error of the command", async () => {
    answers.resize_terminal = () => {
      throw "no such session";
    };
    await expect(
      paneInvoke("p1", "resize_terminal", { sessionId: "p1" }),
    ).rejects.toBe("no such session");
  });
});

describe("a remote pane (paneInvoke)", () => {
  it("goes through peer_invoke, then takes its answer with peer_result", async () => {
    markRemote("m1");
    answers.peer_invoke = () => 7;
    answers.peer_result = () => "done";
    const args = { sessionId: "m1", cols: 90, rows: 30 };
    await expect(paneInvoke("m1", "resize_terminal", args)).resolves.toBe(
      "done",
    );
    expect(calls).toEqual([
      ["peer_invoke", { cmd: "resize_terminal", args }],
      ["peer_result", { id: 7 }],
    ]);
    expect(calls.some(([c]) => c === "resize_terminal")).toBe(false);
  });

  it("issues every call at once, in order: a keystroke never passes the one before", async () => {
    markRemote("m1");
    let id = 0;
    answers.peer_invoke = () => ++id;
    calls.length = 0;
    const keys = ["a", "b", "c"].map((k) =>
      paneInvoke("m1", "send_input", {
        sessionId: "m1",
        bytes: [k.charCodeAt(0)],
      }),
    );
    // Nothing awaited yet: the three are already sent.
    expect(calls.map(([c]) => c)).toEqual([
      "peer_invoke",
      "peer_invoke",
      "peer_invoke",
    ]);
    expect(
      calls.map(([, a]) => (a as { args: { bytes: number[] } }).args.bytes),
    ).toEqual([[97], [98], [99]]);
    await Promise.all(keys);
    // Each answer is taken, whatever the caller does with it.
    expect(calls.filter(([c]) => c === "peer_result")).toEqual([
      ["peer_result", { id: 1 }],
      ["peer_result", { id: 2 }],
      ["peer_result", { id: 3 }],
    ]);
  });

  it("sends a call without args as an empty object", async () => {
    markRemote("m1");
    answers.peer_invoke = () => 1;
    await paneInvoke("m1", "request_render");
    expect(calls[0]).toEqual([
      "peer_invoke",
      { cmd: "request_render", args: {} },
    ]);
  });

  it("rejects at once when the call is refused (the Mac is away), without asking for an answer", async () => {
    markRemote("m1");
    answers.peer_invoke = () => {
      throw "the Mac is not connected";
    };
    await expect(
      paneInvoke("m1", "send_input", { sessionId: "m1", bytes: [1] }),
    ).rejects.toBe("the Mac is not connected");
    expect(calls.map(([c]) => c)).not.toContain("peer_result");
  });

  it("rejects with the delay's error when the Mac does not answer", async () => {
    markRemote("m1");
    answers.peer_invoke = () => 3;
    answers.peer_result = () => {
      throw "the Mac did not answer in time";
    };
    await expect(
      paneInvoke("m1", "send_input", { sessionId: "m1", bytes: [1] }),
    ).rejects.toBe("the Mac did not answer in time");
  });

  it("goes back to the local invoke once the pane is no longer remote", async () => {
    markRemote("m1");
    unmarkRemote("m1");
    expect(isRemote("m1")).toBe(false);
    await paneInvoke("m1", "send_input", { sessionId: "m1", bytes: [1] });
    expect(calls.map(([c]) => c)).toEqual(["send_input"]);
  });

  it("closes a tab of the other machine through peer_act", async () => {
    answers.peer_act = () => 4;
    await peerCloseTab("tab-mac-1");
    expect(calls).toEqual([
      ["peer_act", { action: { kind: "closeTab", tabId: "tab-mac-1" } }],
      ["peer_result", { id: 4 }],
    ]);
  });
});

describe("calls nobody awaits (quietWhenRemote)", () => {
  it("swallows a remote pane's failure and rethrows a local one's", () => {
    markRemote("m1");
    expect(() => quietWhenRemote("m1")("the Mac left")).not.toThrow();
    expect(() => quietWhenRemote("p1")("boom")).toThrow("boom");
  });
});

describe("calls nobody awaits (paneFire)", () => {
  it("is a local pane's exact invoke, its error left unhandled as before", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    answers.scroll_terminal = () => {
      throw "no such session";
    };
    const args = { sessionId: "p1", delta: 3 };
    paneFire("p1", "scroll_terminal", args);
    await flush();
    await flush();
    process.off("unhandledRejection", onUnhandled);
    expect(calls).toEqual([["scroll_terminal", args]]);
    expect(calls[0]?.[1]).toBe(args);
    expect(unhandled).toEqual(["no such session"]);
  });

  it("goes through the peer link for a remote pane, and a failure stays quiet", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    markRemote("m1");
    answers.peer_invoke = () => {
      throw "the Mac is not connected";
    };
    const args = { sessionId: "m1", col: 1, row: 2 };
    paneFire("m1", "send_mouse_event", args);
    await flush();
    await flush();
    process.off("unhandledRejection", onUnhandled);
    expect(calls).toEqual([["peer_invoke", { cmd: "send_mouse_event", args }]]);
    expect(unhandled).toEqual([]);
  });
});

describe("the peer link (startPeerLink)", () => {
  it("listens once to the events and the state, whatever marks a pane", async () => {
    markRemote("m1");
    markRemote("m2");
    await startPeerLink();
    expect([...heard.keys()].sort()).toEqual(["peer-event", "peer-state"]);
    expect(stateReads).toBe(1);
  });

  it("hands each peer event to the handlers of its name", async () => {
    const frames: unknown[] = [];
    const chats: unknown[] = [];
    subscribePeerEvent("terminal-render", (p) => frames.push(p));
    const off = subscribePeerEvent("chat-event", (p) => chats.push(p));
    await startPeerLink();
    const hear = heard.get("peer-event");
    hear?.({ payload: { name: "terminal-render", payload: { n: 1 } } });
    hear?.({ payload: { name: "chat-event", payload: "line" } });
    hear?.({ payload: { name: "terminal-bell", payload: {} } });
    expect(frames).toEqual([{ n: 1 }]);
    expect(chats).toEqual(["line"]);
    off();
    hear?.({ payload: { name: "chat-event", payload: "again" } });
    expect(chats).toEqual(["line"]);
  });

  it("lets the other handlers hear an event when one throws", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const second = vi.fn();
    const offs = [
      subscribePeerEvent("terminal-bell", () => {
        throw new Error("bad handler");
      }),
      subscribePeerEvent("terminal-bell", second),
    ];
    await startPeerLink();
    heard.get("peer-event")?.({
      payload: { name: "terminal-bell", payload: 1 },
    });
    expect(second).toHaveBeenCalledWith(1);
    offs.forEach((off) => off());
    err.mockRestore();
  });
});

describe("the other machine away (peer-state)", () => {
  it("marks the remote panes unreachable, never the local ones", async () => {
    markRemote("m1");
    await startPeerLink();
    const state = heard.get("peer-state");
    state?.({ payload: { connected: true, state: null } });
    expect(isPaneUnreachable("m1")).toBe(false);
    state?.({ payload: { connected: false, state: null } });
    expect(isPaneUnreachable("m1")).toBe(true);
    expect(isPaneUnreachable("p1")).toBe(false);
    // The Mac is back: the grey goes.
    state?.({ payload: { connected: true, state: null } });
    expect(isPaneUnreachable("m1")).toBe(false);
  });

  it("tells its subscribers, and keeps the last snapshot while the Mac is away", async () => {
    await startPeerLink();
    const told = vi.fn();
    const off = subscribePeerState(told);
    const snapshot = { active: [], groups: [] };
    heard.get("peer-state")?.({
      payload: { connected: true, state: snapshot },
    });
    heard.get("peer-state")?.({
      payload: { connected: false, state: snapshot },
    });
    expect(told).toHaveBeenCalledTimes(2);
    expect(getPeerState()).toEqual({ connected: false, state: snapshot });
    off();
  });

  it("reads the state of a page that loaded after the link came up", async () => {
    answers.peer_state = () => ({ connected: true, state: null });
    await startPeerLink();
    await flush();
    expect(getPeerState().connected).toBe(true);
  });

  it("prefers an event heard to the older answer of the getter", async () => {
    let answer: (v: unknown) => void = () => {};
    answers.peer_state = () => new Promise((r) => (answer = r));
    await startPeerLink();
    heard.get("peer-state")?.({ payload: { connected: false, state: null } });
    answer({ connected: true, state: null });
    await flush();
    expect(getPeerState().connected).toBe(false);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const invoked: [string, unknown][] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => {
    invoked.push([cmd, args]);
    return Promise.resolve(1);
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

import { _resetShownPanesForTests, holdPaneShown } from "./shownPanes";
import {
  _resetPaneTransportForTests,
  markRemote,
  startPeerLink,
  unmarkRemote,
} from "./paneTransport";

let sent: string[][];
/** What the other machine was told (`set_shown_panes` through the peer link). */
let sentRemote: string[][];

beforeEach(() => {
  sent = [];
  sentRemote = [];
  invoked.length = 0;
  heard.clear();
  _resetPaneTransportForTests();
  _resetShownPanesForTests(
    (panes) => sent.push([...panes].sort()),
    (panes) => sentRemote.push([...panes].sort()),
  );
});

const flush = () => new Promise<void>((r) => queueMicrotask(r));

describe("shownPanes", () => {
  it("sends the whole set once for changes made together", async () => {
    holdPaneShown("a");
    holdPaneShown("b");
    await flush();
    expect(sent).toEqual([["a", "b"]]);
  });

  it("keeps a pane shown while any holder remains", async () => {
    const first = holdPaneShown("a");
    holdPaneShown("a");
    await flush();
    first();
    await flush();
    expect(sent).toEqual([["a"]]);
  });

  it("drops a pane once its last holder lets go", async () => {
    const release = holdPaneShown("a");
    holdPaneShown("b");
    await flush();
    release();
    release();
    await flush();
    expect(sent).toEqual([["a", "b"], ["b"]]);
  });
});

describe("shownPanes of two machines", () => {
  it("sends this machine's panes to Rust and the other's through the peer link, apart", async () => {
    markRemote("m1");
    markRemote("m2");
    holdPaneShown("a");
    holdPaneShown("m1");
    holdPaneShown("b");
    await flush();
    expect(sent).toEqual([["a", "b"]]);
    expect(sentRemote).toEqual([["m1"]]);
  });

  it("leaves this machine's report alone when only a remote pane changed", async () => {
    markRemote("m1");
    holdPaneShown("a");
    await flush();
    const release = holdPaneShown("m1");
    await flush();
    release();
    await flush();
    expect(sent).toEqual([["a"]]);
    // Then the empty set, so the other machine slows what is no longer shown.
    expect(sentRemote).toEqual([["m1"], []]);
  });

  it("leaves the other machine alone when only a local pane changed", async () => {
    markRemote("m1");
    holdPaneShown("m1");
    await flush();
    holdPaneShown("a");
    await flush();
    expect(sent).toEqual([["a"]]);
    expect(sentRemote).toEqual([["m1"]]);
  });

  it("never calls the other machine while it shows none of its panes", async () => {
    holdPaneShown("a");
    const release = holdPaneShown("b");
    await flush();
    release();
    await flush();
    expect(sentRemote).toEqual([]);
  });

  it("sorts a pane again once it changes side while shown", async () => {
    holdPaneShown("x");
    await flush();
    expect(sent).toEqual([["x"]]);
    markRemote("x");
    await flush();
    expect(sent).toEqual([["x"], []]);
    expect(sentRemote).toEqual([["x"]]);
    unmarkRemote("x");
    await flush();
    expect(sent).toEqual([["x"], [], ["x"]]);
    expect(sentRemote).toEqual([["x"], []]);
  });

  it("tells the other machine again what is shown when its link comes back", async () => {
    markRemote("m1");
    await startPeerLink();
    holdPaneShown("m1");
    await flush();
    const state = heard.get("peer-state");
    state?.({ payload: { connected: true, state: null } });
    await flush();
    state?.({ payload: { connected: false, state: null } });
    await flush();
    expect(sentRemote).toEqual([["m1"], ["m1"]]);
    state?.({ payload: { connected: true, state: null } });
    await flush();
    expect(sentRemote).toEqual([["m1"], ["m1"], ["m1"]]);
    expect(sent).toEqual([]);
  });

  it("reaches the other machine by peer_invoke, as its own set_shown_panes", async () => {
    _resetShownPanesForTests((panes) => sent.push(panes));
    markRemote("m1");
    holdPaneShown("m1");
    await flush();
    await flush();
    expect(invoked.filter(([c]) => c !== "peer_state")).toEqual([
      ["peer_invoke", { cmd: "set_shown_panes", args: { panes: ["m1"] } }],
      ["peer_result", { id: 1 }],
    ]);
    expect(invoked.map(([c]) => c)).not.toContain("set_shown_panes");
  });
});

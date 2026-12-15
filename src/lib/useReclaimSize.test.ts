import { beforeEach, describe, expect, it, vi } from "vitest";

/** What the page sent to Rust, in order: [command, args]. */
const calls: [string, unknown][] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => {
    if (cmd !== "peer_state") calls.push([cmd, args]);
    return Promise.resolve(cmd === "peer_invoke" ? 3 : undefined);
  },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: () => Promise.resolve(() => {}),
}));
/** The hook's effect, run once as React would on mount. */
vi.mock("react", () => ({ useEffect: (fn: () => void) => fn() }));
vi.mock("@/lib/frameStore", () => ({
  sizeToReclaim: () => ({ cols: 100, rows: 30 }),
}));

const { markRemote, _resetPaneTransportForTests } =
  await import("@/lib/paneTransport");
const { useReclaimSize } = await import("@/lib/useReclaimSize");

const handlers = new Map<string, (e: unknown) => void>();
vi.stubGlobal("Element", class {});
vi.stubGlobal("document", {
  addEventListener: (name: string, cb: (e: unknown) => void) =>
    handlers.set(name, cb),
  removeEventListener: () => {},
});

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

beforeEach(() => {
  calls.length = 0;
  _resetPaneTransportForTests();
});

describe("giving the window's size back (useReclaimSize)", () => {
  it("asks this machine's Rust for a local pane, as it always did", async () => {
    useReclaimSize({ current: "p1" });
    handlers.get("keydown")?.({ target: null });
    await flush();
    expect(calls).toEqual([
      ["resize_terminal", { sessionId: "p1", cols: 100, rows: 30 }],
    ]);
  });

  it("goes through the peer link for a remote pane", async () => {
    markRemote("m1");
    useReclaimSize({ current: "m1" });
    handlers.get("pointerdown")?.({ target: null });
    await flush();
    expect(calls[0]).toEqual([
      "peer_invoke",
      {
        cmd: "resize_terminal",
        args: { sessionId: "m1", cols: 100, rows: 30 },
      },
    ]);
  });
});

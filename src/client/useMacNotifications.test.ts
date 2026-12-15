// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientLink } from "@/client/clientLink";
import { MAC_CLICK_EVENT } from "@/client/macShell";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** What the page asks the shell, in order. */
const invoked: [string, unknown][] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args: unknown) => {
    invoked.push([cmd, args]);
    return Promise.resolve();
  },
}));

const { useMacNotifications } = await import("@/client/useMacNotifications");

type Shell = { __ARKADIA_MAC_SHELL__?: { version: number } };
let root: Root | null = null;

function mount() {
  const handlers = new Map<string, (payload: unknown) => void>();
  const link = {
    listen: (event: string, handler: (payload: unknown) => void) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
  } as unknown as ClientLink;
  const shown: string[] = [];
  function Probe() {
    useMacNotifications(link, (paneId) => {
      shown.push(paneId);
      return true;
    });
    return null;
  }
  root = createRoot(document.createElement("div"));
  act(() => root?.render(createElement(Probe)));
  const notify = (payload: unknown) =>
    handlers.get("mac-notification")?.(payload);
  return { handlers, shown, notify };
}

const done = (paneId: string) => ({
  paneId,
  kind: "done",
  selfWoken: false,
  project: "Arkadia",
  tab: "Mac",
});
const badges = () =>
  invoked.filter(([cmd]) => cmd === "mac_set_badge").map(([, a]) => a);

beforeEach(() => {
  (window as Shell).__ARKADIA_MAC_SHELL__ = { version: 1 };
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  invoked.length = 0;
  delete (window as Shell).__ARKADIA_MAC_SHELL__;
  vi.restoreAllMocks();
});

describe("the Mac's notifications", () => {
  it("shows pc1's notification and counts its pane on the Dock", () => {
    const { notify } = mount();
    notify(done("p1"));
    notify(done("p1"));
    notify(done("p2"));
    expect(invoked).toEqual([
      ["mac_set_badge", { count: 0 }],
      [
        "mac_notify",
        { title: "Arkadia · Mac", body: "Claude a fini", paneId: "p1" },
      ],
      ["mac_set_badge", { count: 1 }],
      [
        "mac_notify",
        { title: "Arkadia · Mac", body: "Claude a fini", paneId: "p1" },
      ],
      [
        "mac_notify",
        { title: "Arkadia · Mac", body: "Claude a fini", paneId: "p2" },
      ],
      ["mac_set_badge", { count: 2 }],
    ]);
  });

  it("clears the badge when Alexis comes back to the page", () => {
    const { notify } = mount();
    notify(done("p1"));
    window.dispatchEvent(new Event("focus"));
    expect(badges()).toEqual([{ count: 0 }, { count: 1 }, { count: 0 }]);
  });

  it("keeps the badge while the page is visible behind another app", () => {
    const { notify } = mount();
    notify(done("p1"));
    expect(document.visibilityState).toBe("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(badges()).toEqual([{ count: 0 }, { count: 1 }]);
    vi.mocked(document.hasFocus).mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(badges().at(-1)).toEqual({ count: 0 });
  });

  it("shows the pane of a clicked notification and uncounts it", () => {
    const { notify, shown } = mount();
    notify(done("p1"));
    notify(done("p2"));
    window.dispatchEvent(
      new CustomEvent(MAC_CLICK_EVENT, { detail: { paneId: "p1" } }),
    );
    expect(shown).toEqual(["p1"]);
    expect(badges().at(-1)).toEqual({ count: 1 });
  });

  it("does nothing outside the shell", () => {
    delete (window as Shell).__ARKADIA_MAC_SHELL__;
    const { handlers } = mount();
    expect(handlers.size).toBe(0);
    expect(invoked).toEqual([]);
  });

  it("stops listening once unmounted", () => {
    const { handlers, shown } = mount();
    act(() => root?.unmount());
    root = null;
    window.dispatchEvent(
      new CustomEvent(MAC_CLICK_EVENT, { detail: { paneId: "p1" } }),
    );
    expect(handlers.size).toBe(0);
    expect(shown).toEqual([]);
  });
});

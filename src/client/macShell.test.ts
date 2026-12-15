import { describe, expect, it, vi } from "vitest";
import {
  clickedPane,
  MAC_STATE_EVENT,
  macNotificationText,
  onMacNotification,
  parseMacNotification,
  seenPane,
  watchMacPresence,
  type MacNotification,
  type MacShellTarget,
} from "@/client/macShell";

const note = (over: Partial<MacNotification> = {}): MacNotification => ({
  paneId: "p1",
  kind: "done",
  selfWoken: false,
  project: "Arkadia",
  tab: "✳ Mac client",
  ...over,
});

/** A `window` stub that keeps its listeners. */
function shellTarget(inShell: boolean) {
  const listeners = new Map<string, ((e: Event) => void)[]>();
  const target: MacShellTarget = {
    ...(inShell ? { __ARKADIA_MAC_SHELL__: { version: 1 } } : {}),
    addEventListener(type, listener) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
  };
  const fire = (type: string, detail: unknown) => {
    for (const listener of listeners.get(type) ?? [])
      listener(new CustomEvent(type, { detail }));
  };
  return { target, listeners, fire };
}

describe("watchMacPresence", () => {
  it("hands the shell's word on Alexis to pc1", () => {
    const { target, fire } = shellTarget(true);
    const setPresence = vi.fn();
    watchMacPresence(target, { setPresence });
    fire(MAC_STATE_EVENT, { present: true });
    fire(MAC_STATE_EVENT, { present: "yes" });
    fire(MAC_STATE_EVENT, null);
    fire(MAC_STATE_EVENT, { present: false });
    expect(setPresence.mock.calls).toEqual([[true], [false]]);
  });

  it("does nothing outside the shell", () => {
    const { target, listeners } = shellTarget(false);
    watchMacPresence(target, { setPresence: vi.fn() });
    expect(listeners.size).toBe(0);
  });
});

describe("parseMacNotification", () => {
  it("reads pc1's payload, with defaults for what is missing", () => {
    expect(parseMacNotification({ paneId: "p1", kind: "question" })).toEqual({
      paneId: "p1",
      kind: "question",
      selfWoken: false,
      project: "",
      tab: "",
    });
    expect(parseMacNotification(note({ selfWoken: true }))).toEqual(
      note({ selfWoken: true }),
    );
  });

  it("refuses a payload without a pane or a kind", () => {
    expect(parseMacNotification(null)).toBeNull();
    expect(parseMacNotification("p1")).toBeNull();
    expect(parseMacNotification({ kind: "done" })).toBeNull();
    expect(parseMacNotification({ paneId: "p1", kind: 1 })).toBeNull();
  });
});

describe("macNotificationText", () => {
  it("titles the project and the tab without its glyph", () => {
    expect(macNotificationText(note())).toEqual({
      title: "Arkadia · Mac client",
      body: "Claude a fini",
    });
    expect(macNotificationText(note({ kind: "question" })).body).toBe(
      "Claude te pose une question",
    );
  });

  it("keeps one name when the tab repeats the project, or none is known", () => {
    expect(macNotificationText(note({ tab: "arkadia" })).title).toBe("Arkadia");
    expect(macNotificationText(note({ project: "", tab: "" })).title).toBe(
      "Arkadia",
    );
    expect(macNotificationText(note({ project: "", tab: "Notes" })).title).toBe(
      "Notes",
    );
  });
});

describe("onMacNotification", () => {
  it("rings and counts the pane while the page is elsewhere", () => {
    const next = onMacNotification(new Set(), note(), false);
    expect(next.notify).toBe(true);
    expect([...next.waiting]).toEqual(["p1"]);
  });

  it("counts nothing while the page is in front", () => {
    const waiting = new Set<string>();
    const next = onMacNotification(waiting, note(), true);
    expect(next.notify).toBe(true);
    expect(next.waiting).toBe(waiting);
  });

  it("rings a self-restarted turn once per pane until Alexis is back", () => {
    const first = onMacNotification(
      new Set(),
      note({ selfWoken: true }),
      false,
    );
    expect(first.notify).toBe(true);
    const again = onMacNotification(
      first.waiting,
      note({ selfWoken: true }),
      false,
    );
    expect(again.notify).toBe(false);
    // A question, or a turn he started, always rings.
    expect(
      onMacNotification(
        first.waiting,
        note({ selfWoken: true, kind: "question" }),
        false,
      ).notify,
    ).toBe(true);
    expect(onMacNotification(first.waiting, note(), false).notify).toBe(true);
  });
});

describe("seenPane and clickedPane", () => {
  it("drops the pane opened, and keeps the set when it was not waiting", () => {
    const waiting = new Set(["p1", "p2"]);
    expect([...seenPane(waiting, "p1")]).toEqual(["p2"]);
    expect(seenPane(waiting, "p3")).toBe(waiting);
  });

  it("reads the pane of a click, if it names one", () => {
    const click = (detail: unknown) => new CustomEvent("x", { detail });
    expect(clickedPane(click({ paneId: "p1" }))).toBe("p1");
    expect(clickedPane(click({ paneId: "" }))).toBeNull();
    expect(clickedPane(click(null))).toBeNull();
  });
});

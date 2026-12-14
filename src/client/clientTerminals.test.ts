import { describe, expect, it } from "vitest";
import type {
  RemotePane,
  RemoteProject,
  RemoteSnapshot,
  RemoteTab,
} from "@/lib/remoteSnapshot";
import {
  acceptsFrame,
  clearBell,
  goneFrames,
  isMacShortcut,
  newlyShown,
  pasteBytes,
  ringBell,
  terminalIndex,
} from "@/client/clientTerminals";

function pane(id: string, chat = false): RemotePane {
  return {
    id,
    title: id,
    badge: null,
    question: false,
    claude: false,
    chat,
  };
}

function tab(id: string, panes: RemotePane[]): RemoteTab {
  return {
    id,
    title: id,
    badge: null,
    question: false,
    activePaneId: panes[0].id,
    panes,
    tree: { kind: "leaf", paneId: panes[0].id },
    account: null,
  };
}

function snapshot(projects: RemoteProject[]): RemoteSnapshot {
  return { active: projects, groups: [] } as unknown as RemoteSnapshot;
}

const key = (e: Partial<Parameters<typeof isMacShortcut>[0]>) =>
  isMacShortcut({ metaKey: false, key: "v", ...e });

describe("terminalIndex", () => {
  const index = terminalIndex(
    snapshot([
      {
        id: "p",
        name: "P",
        color: "#fff",
        tabs: [tab("t1", [pane("a"), pane("c", true)]), tab("t2", [pane("b")])],
      },
    ]),
  );

  it("keeps the terminals and leaves a chat out", () => {
    expect([...index.terminals].sort()).toEqual(["a", "b"]);
  });

  it("knows the tab of every pane, a chat's too", () => {
    expect(index.tabOfPane.get("a")).toBe("t1");
    expect(index.tabOfPane.get("c")).toBe("t1");
    expect(index.tabOfPane.get("b")).toBe("t2");
    expect(index.tabOfPane.get("z")).toBeUndefined();
  });

  it("accepts a frame of a terminal of the snapshot only", () => {
    expect(acceptsFrame("a", index.terminals)).toBe(true);
    expect(acceptsFrame("c", index.terminals)).toBe(false);
    expect(acceptsFrame("gone", index.terminals)).toBe(false);
  });
});

describe("newlyShown", () => {
  it("names the panes the last call did not show", () => {
    expect(newlyShown({ panes: ["a"] }, { panes: ["a", "b"] })).toEqual(["b"]);
  });

  it("names nothing for a pane that went away", () => {
    expect(newlyShown({ panes: ["a", "b"] }, { panes: ["a"] })).toEqual([]);
  });

  it("names every pane when nothing was shown before", () => {
    expect(newlyShown(null, { panes: ["a", "b"] })).toEqual(["a", "b"]);
  });

  it("reads missing or malformed arguments as no pane", () => {
    expect(newlyShown({ panes: ["a"] }, null)).toEqual([]);
    expect(newlyShown({ panes: ["a"] }, {})).toEqual([]);
    expect(newlyShown({}, { panes: "a" })).toEqual([]);
    expect(newlyShown({}, { panes: ["a", 3, null] })).toEqual(["a"]);
  });
});

describe("bells", () => {
  it("rings a tab once, with the same object when it already rang", () => {
    const rung = ringBell({}, "t");
    expect(rung).toEqual({ t: true });
    expect(ringBell(rung, "t")).toBe(rung);
  });

  it("clears a tab, with the same object when it did not ring", () => {
    const rung = { t: true, u: true } as const;
    expect(clearBell(rung, "t")).toEqual({ u: true });
    expect(rung).toEqual({ t: true, u: true });
    const quiet = {};
    expect(clearBell(quiet, "t")).toBe(quiet);
  });
});

describe("pasteBytes", () => {
  const text = (bytes: number[]) =>
    new TextDecoder().decode(Uint8Array.from(bytes));

  it("writes line breaks as Enter", () => {
    expect(text(pasteBytes("a\r\nb\nc", false))).toBe("a\rb\rc");
  });

  it("wraps the paste in the bracketed-paste markers when asked", () => {
    expect(text(pasteBytes("a\nb", true))).toBe("\x1b[200~a\rb\x1b[201~");
  });

  it("encodes accents as UTF-8", () => {
    expect(pasteBytes("é", false)).toEqual([0xc3, 0xa9]);
  });
});

describe("isMacShortcut", () => {
  it("takes Cmd and a letter", () => {
    expect(key({ metaKey: true })).toBe(true);
  });

  it("takes Cmd and a letter with Ctrl or Alt held too", () => {
    // `keyEventToBytes` would type the bare letter for these.
    const event = { metaKey: true, ctrlKey: true, altKey: true, key: "v" };
    expect(isMacShortcut(event)).toBe(true);
    expect(isMacShortcut({ ...event, ctrlKey: false })).toBe(true);
    expect(isMacShortcut({ ...event, altKey: false })).toBe(true);
  });

  it("leaves arrows and bare letters to the terminal", () => {
    expect(key({ metaKey: true, key: "ArrowLeft" })).toBe(false);
    expect(key({})).toBe(false);
  });
});

describe("goneFrames", () => {
  it("names the published ids the snapshot no longer lists", () => {
    expect(goneFrames(new Set(["a", "b", "c"]), new Set(["b"]))).toEqual([
      "a",
      "c",
    ]);
  });

  it("names nothing while every published id is still listed", () => {
    expect(goneFrames(new Set(["a"]), new Set(["a", "b"]))).toEqual([]);
    expect(goneFrames(new Set(), new Set(["a"]))).toEqual([]);
  });
});

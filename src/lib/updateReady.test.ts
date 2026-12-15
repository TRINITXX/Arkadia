import { describe, expect, it } from "vitest";
import type { PaneState, Tab } from "@/types";
import type { AgentStateValue } from "./agentState";
import { applyDelay, busySessions, IDLE_SETTLE_MS } from "./updateReady";

function tab(id: string, panes: PaneState[], host?: Tab["host"]): Tab {
  return {
    id,
    projectId: `proj-${id}`,
    tree: { kind: "leaf", paneId: panes[0].id },
    activePaneId: panes[0].id,
    panes: Object.fromEntries(panes.map((p) => [p.id, p])),
    ...(host ? { host } : {}),
  };
}

function pane(id: string, title: string, label?: string): PaneState {
  return { id, title, cwd: null, ...(label ? { label } : {}) };
}

const busy: AgentStateValue = { kind: "busy" };
const waiting: AgentStateValue = { kind: "waiting", session_id: "s" };

describe("busySessions", () => {
  it("lists the working panes, named without Claude's glyph", () => {
    const tabs = [
      tab("t1", [pane("a", "⠂ Refactor the sidebar"), pane("b", "✳ Done")]),
      tab("t2", [pane("c", "⠐ claude", "Revue")]),
    ];
    expect(busySessions(tabs, { a: busy, b: waiting, c: busy })).toEqual([
      {
        tabId: "t1",
        projectId: "proj-t1",
        paneId: "a",
        title: "Refactor the sidebar",
      },
      { tabId: "t2", projectId: "proj-t2", paneId: "c", title: "Revue" },
    ]);
  });

  it("keeps a title's own leading symbol", () => {
    const tabs = [tab("t", [pane("a", "[WIP] chat")])];
    expect(busySessions(tabs, { a: busy })[0].title).toBe("[WIP] chat");
  });

  it("leaves out the other machine's tabs: a restart here does not end them", () => {
    const tabs = [tab("mac", [pane("m", "⠂ build")], "mac")];
    expect(busySessions(tabs, { m: busy })).toEqual([]);
  });

  it("is empty when nothing works", () => {
    const tabs = [tab("t", [pane("a", "pwsh"), pane("b", "✳ idle")])];
    expect(busySessions(tabs, { b: waiting })).toEqual([]);
  });
});

describe("applyDelay", () => {
  it("restarts at once when asked to, sessions or not", () => {
    expect(applyDelay("now", 0)).toBe(0);
    expect(applyDelay("now", 3)).toBe(0);
  });

  it("waits while a session works, then lets the idle settle", () => {
    expect(applyDelay("whenIdle", 2)).toBeNull();
    expect(applyDelay("whenIdle", 0)).toBe(IDLE_SETTLE_MS);
  });

  it("does nothing until asked", () => {
    expect(applyDelay(null, 0)).toBeNull();
    expect(applyDelay(null, 1)).toBeNull();
  });
});

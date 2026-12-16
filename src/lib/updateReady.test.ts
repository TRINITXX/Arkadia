import { describe, expect, it } from "vitest";
import type { PaneState, Tab } from "@/types";
import type { AgentStateValue } from "./agentState";
import {
  applyDelay,
  busySessions,
  popoverMode,
  popoverTitle,
  formatBuiltAt,
  IDLE_SETTLE_MS,
  updateErrorText,
  updateLabel,
  updateTooltip,
} from "./updateReady";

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

describe("updateLabel", () => {
  it("is the button's name until a restart is asked for", () => {
    expect(updateLabel(null, 0)).toBe("Mettre à jour");
    expect(updateLabel(null, 3)).toBe("Mettre à jour");
  });

  it("says the restart is under way", () => {
    expect(updateLabel("now", 0)).toBe("Redémarrage…");
    expect(updateLabel("whenIdle", 0)).toBe("Redémarrage…");
  });

  it("counts the sessions a deferred restart waits for, singular or plural", () => {
    expect(updateLabel("whenIdle", 1)).toBe("Redémarre après 1 session");
    expect(updateLabel("whenIdle", 2)).toBe("Redémarre après 2 sessions");
  });
});

describe("popoverMode", () => {
  it("confirms when nothing works and nothing waits", () => {
    expect(popoverMode(null, 0)).toBe("confirm");
  });

  it("offers the choices while a session works or a restart waits", () => {
    expect(popoverMode(null, 2)).toBe("choose");
    expect(popoverMode("whenIdle", 1)).toBe("choose");
    expect(popoverMode("whenIdle", 0)).toBe("choose");
  });
});

describe("popoverTitle", () => {
  it("agrees with the number of sessions", () => {
    expect(popoverTitle(null, 1)).toBe("1 session travaille encore");
    expect(popoverTitle("whenIdle", 2)).toBe("2 sessions travaillent encore");
  });

  it("says the waiting restart is near once the sessions are done", () => {
    expect(popoverTitle("whenIdle", 0)).toBe(
      "Redémarrage dans quelques secondes",
    );
  });

  it("asks for confirmation when nothing works", () => {
    expect(popoverTitle(null, 0)).toBe(
      "Redémarrer Arkadia pour la mise à jour ?",
    );
  });
});

describe("formatBuiltAt", () => {
  it("shows the build in local time, day/month then hour and minutes", () => {
    const built = new Date(2026, 11, 16, 1, 5).toISOString();
    expect(formatBuiltAt(built)).toBe("16/12 à 01 h 05");
  });

  it("is null when the date is absent or unreadable", () => {
    expect(formatBuiltAt(null)).toBeNull();
    expect(formatBuiltAt("not a date")).toBeNull();
  });
});

describe("updateTooltip", () => {
  it("names the build date when known, then says what a click does", () => {
    const built = new Date(2026, 11, 16, 1, 5).toISOString();
    expect(updateTooltip(built)).toBe(
      "Nouvelle version prête, compilée le 16/12 à 01 h 05\nLe clic demande confirmation avant de redémarrer Arkadia.",
    );
    expect(updateTooltip(null)).toBe(
      "Nouvelle version prête\nLe clic demande confirmation avant de redémarrer Arkadia.",
    );
  });
});

describe("updateErrorText", () => {
  it("puts the refusal under a French sentence", () => {
    expect(updateErrorText("already restarting")).toBe(
      "La mise à jour n'a pas pu démarrer : already restarting",
    );
  });
});

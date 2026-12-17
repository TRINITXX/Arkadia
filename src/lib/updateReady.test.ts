import { describe, expect, it } from "vitest";
import type { PaneState, Tab } from "@/types";
import type { AgentStateValue } from "./agentState";
import {
  busySessions,
  popoverMode,
  popoverTitle,
  formatBuiltAt,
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

describe("updateLabel", () => {
  it("is the button's name until a restart is asked for", () => {
    expect(updateLabel(false)).toBe("Mettre à jour");
    expect(updateLabel(true)).toBe("Redémarrage…");
  });
});

describe("popoverMode", () => {
  it("confirms when nothing works, offers the next opening while a session works", () => {
    expect(popoverMode(0)).toBe("confirm");
    expect(popoverMode(2)).toBe("choose");
  });
});

describe("popoverTitle", () => {
  it("agrees with the number of sessions", () => {
    expect(popoverTitle(1)).toBe("1 session travaille encore");
    expect(popoverTitle(2)).toBe("2 sessions travaillent encore");
  });

  it("asks for confirmation when nothing works", () => {
    expect(popoverTitle(0)).toBe("Redémarrer Arkadia pour la mise à jour ?");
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

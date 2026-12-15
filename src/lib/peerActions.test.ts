import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: [string, unknown][] = [];
let answers: Record<string, (args: unknown) => unknown> = {};
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => {
    calls.push([cmd, args]);
    try {
      return Promise.resolve(answers[cmd]?.(args));
    } catch (err) {
      return Promise.reject(err);
    }
  },
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: () => Promise.resolve(() => {}),
}));

const { closeRemoteTabs, peerNewTab } = await import("@/lib/peerActions");

beforeEach(() => {
  calls.length = 0;
  answers = {};
});

describe("peerNewTab", () => {
  it("asks the other machine for a tab through peer_act, then takes its answer", async () => {
    answers.peer_act = () => 7;
    answers.peer_result = () => ({ tabId: "mac-tab-1" });
    await expect(peerNewTab("p1", true)).resolves.toEqual({
      tabId: "mac-tab-1",
    });
    expect(calls).toEqual([
      ["peer_act", { action: { kind: "newTab", projectId: "p1", chat: true } }],
      ["peer_result", { id: 7 }],
    ]);
  });

  it("asks for a shell without chat", async () => {
    answers.peer_act = () => 1;
    await peerNewTab("p1", false);
    expect(calls[0]).toEqual([
      "peer_act",
      { action: { kind: "newTab", projectId: "p1", chat: false } },
    ]);
  });

  it("rejects with the link's error", async () => {
    answers.peer_act = () => {
      throw "the Mac is not connected";
    };
    await expect(peerNewTab("p1", false)).rejects.toBe(
      "the Mac is not connected",
    );
  });
});

describe("closeRemoteTabs", () => {
  it("closes each tab through the link and counts none missed", async () => {
    answers.peer_act = () => 1;
    await expect(closeRemoteTabs(["mac-1", "mac-2"])).resolves.toBe(0);
    expect(
      calls.filter(([cmd]) => cmd === "peer_act").map(([, args]) => args),
    ).toEqual([
      { action: { kind: "closeTab", tabId: "mac-1" } },
      { action: { kind: "closeTab", tabId: "mac-2" } },
    ]);
  });

  it("counts the tabs the link did not take, closing the others", async () => {
    answers.peer_act = (args) => {
      if ((args as { action: { tabId: string } }).action.tabId === "mac-1")
        throw "the Mac is not connected";
      return 2;
    };
    await expect(closeRemoteTabs(["mac-1", "mac-2"])).resolves.toBe(1);
  });
});

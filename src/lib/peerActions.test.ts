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

const {
  answerInTime,
  authOpensOnOwner,
  chatMcpAction,
  chatResumeAction,
  chatRewindAction,
  chatSessionsAction,
  chatToggleAction,
  clampRatio,
  closePaneAction,
  closeRemoteTabs,
  isSplitPath,
  leadsToSplit,
  peerAct,
  peerNewTab,
  peerRequest,
  reminderLaunchAction,
  runButtonAction,
  setRatioAction,
  signInOpenedOn,
  splitPaneAction,
  tabAccountAction,
} = await import("@/lib/peerActions");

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

describe("peerAct", () => {
  it("sends any action through peer_act, then takes its answer", async () => {
    answers.peer_act = () => 3;
    answers.peer_result = () => ({});
    await expect(peerAct(closePaneAction("t1", "p2"))).resolves.toEqual({});
    expect(calls).toEqual([
      [
        "peer_act",
        { action: { kind: "closePane", tabId: "t1", paneId: "p2" } },
      ],
      ["peer_result", { id: 3 }],
    ]);
  });
});

describe("peerRequest", () => {
  it("resolves with the other machine's answer, its refusal included", async () => {
    answers.peer_act = () => 4;
    answers.peer_result = () => ({ error: "Bascule déjà en cours" });
    await expect(
      peerRequest(chatToggleAction("p1"), "Bascule impossible"),
    ).resolves.toEqual({ error: "Bascule déjà en cours" });
  });

  it("reads an empty answer as nothing to say", async () => {
    answers.peer_act = () => 4;
    await expect(
      peerRequest(chatToggleAction("p1"), "Bascule impossible"),
    ).resolves.toEqual({});
  });

  it("rejects with the toast's sentence when the link failed", async () => {
    answers.peer_act = () => {
      throw "the Mac is not connected";
    };
    await expect(
      peerRequest(chatToggleAction("p1"), "Bascule impossible"),
    ).rejects.toThrow("Bascule impossible : le Mac n'est pas joignable.");
  });

  it("keeps the other machine's own failure as it is", async () => {
    answers.peer_act = () => 4;
    answers.peer_result = () => {
      throw "pane not found";
    };
    await expect(
      peerRequest(chatToggleAction("p1"), "Bascule impossible"),
    ).rejects.toThrow("pane not found");
  });
});

describe("action builders", () => {
  it("builds the pane and tab actions as the other machine reads them", () => {
    expect(splitPaneAction("t1", "p1", "vertical")).toEqual({
      kind: "splitPane",
      tabId: "t1",
      paneId: "p1",
      direction: "vertical",
    });
    expect(tabAccountAction("t1", null)).toEqual({
      kind: "tabAccount",
      tabId: "t1",
      accountId: null,
    });
  });

  it("names a button or a reminder by its id alone, a new tab each", () => {
    expect(runButtonAction("p1", "b1")).toEqual({
      kind: "runButton",
      projectId: "p1",
      paneId: null,
      buttonId: "b1",
      chat: true,
    });
    const ids = ["r1", "r2"];
    const launch = reminderLaunchAction(ids);
    expect(launch).toEqual({ kind: "reminderLaunch", ids: ["r1", "r2"] });
    ids.push("r3");
    expect(launch).toEqual({ kind: "reminderLaunch", ids: ["r1", "r2"] });
  });

  it("marks the slash actions as the other machine's", () => {
    expect(chatSessionsAction("c1")).toEqual({
      kind: "chatSessions",
      chatId: "c1",
      origin: "peer",
    });
    expect(chatResumeAction("c1", "s1")).toEqual({
      kind: "chatResume",
      chatId: "c1",
      paneId: "c1",
      sessionId: "s1",
      origin: "peer",
    });
    expect(chatResumeAction("c1", "s1", true)).toMatchObject({
      sessionId: "s1",
      whole: true,
      origin: "peer",
    });
    expect(chatRewindAction("c1", "u1", "both")).toMatchObject({
      kind: "chatRewind",
      before: "u1",
      origin: "peer",
    });
    expect(chatMcpAction("c1", "github", "reconnect")).toMatchObject({
      kind: "chatMcp",
      server: "github",
      origin: "peer",
    });
  });
});

describe("clampRatio", () => {
  it("keeps a ratio within the drag's bounds", () => {
    expect(clampRatio(0.5)).toBe(0.5);
    expect(clampRatio(0)).toBe(0.05);
    expect(clampRatio(1.4)).toBe(0.95);
  });

  it("refuses what is no number", () => {
    expect(clampRatio(Number.NaN)).toBeNull();
    expect(clampRatio(Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe("isSplitPath", () => {
  it("takes 0s and 1s, root included, up to 8 steps", () => {
    expect(isSplitPath([])).toBe(true);
    expect(isSplitPath([0, 1, 1])).toBe(true);
    expect(isSplitPath([0, 0, 0, 0, 0, 0, 0, 0])).toBe(true);
  });

  it("refuses any other step, a longer path, or no array", () => {
    expect(isSplitPath([0, 2])).toBe(false);
    expect(isSplitPath([0, 0, 0, 0, 0, 0, 0, 0, 0])).toBe(false);
    expect(isSplitPath(["0"])).toBe(false);
    expect(isSplitPath(null)).toBe(false);
  });
});

describe("leadsToSplit", () => {
  const leaf = (paneId: string) => ({ kind: "leaf" as const, paneId });
  const tree = {
    kind: "split" as const,
    direction: "horizontal" as const,
    ratio: 0.5,
    first: leaf("a"),
    second: {
      kind: "split" as const,
      direction: "vertical" as const,
      ratio: 0.5,
      first: leaf("b"),
      second: leaf("c"),
    },
  };

  it("finds the root's split and a nested one", () => {
    expect(leadsToSplit(tree, [])).toBe(true);
    expect(leadsToSplit(tree, [1])).toBe(true);
  });

  it("refuses a path that ends on a pane or runs past one", () => {
    expect(leadsToSplit(tree, [0])).toBe(false);
    expect(leadsToSplit(tree, [1, 0])).toBe(false);
    expect(leadsToSplit(tree, [0, 1])).toBe(false);
    expect(leadsToSplit(leaf("a"), [])).toBe(false);
  });
});

describe("setRatioAction", () => {
  it("clamps the ratio", () => {
    expect(setRatioAction("t1", [1], 0.99)).toEqual({
      kind: "setRatio",
      tabId: "t1",
      path: [1],
      ratio: 0.95,
    });
  });

  it("sends nothing for a bad path or ratio", () => {
    expect(setRatioAction("t1", [3], 0.5)).toBeNull();
    expect(setRatioAction("t1", [0], Number.NaN)).toBeNull();
  });
});

describe("authOpensOnOwner", () => {
  const page = (redirect: string) =>
    `https://auth.example.com/authorize?client_id=x&redirect_uri=${encodeURIComponent(redirect)}`;

  it("opens on the chat's machine for a callback to its own server", () => {
    expect(authOpensOnOwner(page("http://localhost:4567/callback"))).toBe(true);
    expect(authOpensOnOwner(page("http://127.0.0.1:8080/cb"))).toBe(true);
    expect(authOpensOnOwner(page("http://[::1]:8080/cb"))).toBe(true);
  });

  it("opens where Alexis clicked otherwise", () => {
    expect(authOpensOnOwner(page("https://claude.ai/oauth/callback"))).toBe(
      false,
    );
    expect(
      authOpensOnOwner("https://auth.example.com/authorize?client_id=x"),
    ).toBe(false);
    expect(authOpensOnOwner("not a url")).toBe(false);
    expect(authOpensOnOwner(page("not a url"))).toBe(false);
  });
});

describe("signInOpenedOn", () => {
  it("names the machine the page opened on", () => {
    expect(signInOpenedOn("pc1")).toBe(
      "La page de connexion s'est ouverte sur pc1",
    );
    expect(signInOpenedOn("mac")).toBe(
      "La page de connexion s'est ouverte sur le Mac",
    );
  });
});

describe("answerInTime", () => {
  it("answers with the work's value when it ends in time", async () => {
    const late = vi.fn();
    await expect(answerInTime(Promise.resolve("x"), late, 50)).resolves.toEqual(
      { value: "x" },
    );
    await expect(
      answerInTime(Promise.reject(new Error("non")), late, 50),
    ).rejects.toThrow("non");
    expect(late).not.toHaveBeenCalled();
  });

  it("answers null at the wait's end, the outcome then given to late", async () => {
    vi.useFakeTimers();
    try {
      let finish: (v: string) => void = () => {};
      const work = new Promise<string>((done) => (finish = done));
      const late = vi.fn();
      const answer = answerInTime(work, late, 50);
      await vi.advanceTimersByTimeAsync(50);
      await expect(answer).resolves.toBeNull();
      finish("done");
      await vi.advanceTimersByTimeAsync(0);
      expect(late).toHaveBeenCalledWith({ status: "fulfilled", value: "done" });
    } finally {
      vi.useRealTimers();
    }
  });
});

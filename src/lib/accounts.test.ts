import { describe, it, expect } from "vitest";
import {
  accountBlocks,
  autoSwitchRuns,
  blockedFor,
  claudePanesToSwitch,
  currentLocal,
  formatCountdown,
  formatIn,
  formatPct,
  formatReturnDate,
  newTabAccounts,
  paneRunAccount,
  planAutoSwitch,
  claudeChatAccount,
  remoteTabAccountMenu,
  startedChatAccount,
  subscriptionAccount,
  tabAccountMarks,
  tabAccountRefusal,
  type Account,
  type AccountsState,
} from "@/lib/accounts";
import type { Tab } from "@/types";

function account(id: string, color: string, label: string): Account {
  return {
    id,
    label,
    customLabel: false,
    color,
    rotation: true,
    email: null,
    plan: null,
    loggedIn: true,
    usage: null,
    stale: true,
  };
}

function tab(id: string, accountId?: string, chat = false): Tab {
  return {
    id,
    projectId: "p",
    tree: { kind: "leaf", paneId: `${id}-pane` },
    activePaneId: `${id}-pane`,
    panes: {
      [`${id}-pane`]: {
        id: `${id}-pane`,
        title: "",
        cwd: null,
        accountId,
        ...(chat ? { chat: { cwd: "C:/repo" } } : {}),
      },
    },
  };
}

const LOCAL = { id: "local", label: "Local (Flash-Next)", color: "#a3e635" };

describe("tabAccountMarks", () => {
  const two: AccountsState = {
    current: "main",
    max: 5,
    accounts: [
      account("main", "#a78bfa", "Max 5x"),
      account("b2", "#f472b6", "Team"),
    ],
  };

  it("marks nothing while there is a single account", () => {
    const one = { ...two, accounts: [two.accounts[0]] };
    expect(tabAccountMarks([tab("t1")], one)).toEqual({});
  });

  it("marks each tab with its pane's account, main when unset", () => {
    expect(tabAccountMarks([tab("t1"), tab("t2", "b2")], two)).toEqual({
      t1: { color: "#a78bfa", label: "Max 5x" },
      t2: { color: "#f472b6", label: "Team" },
    });
  });

  it("falls back to the main account for a removed account", () => {
    expect(tabAccountMarks([tab("t1", "gone")], two).t1?.label).toBe("Max 5x");
  });

  it("marks a local chat « L » in citron, a terminal on it as main", () => {
    const marks = tabAccountMarks(
      [tab("t1", "local", true), tab("t2", "local"), tab("t3", "api", true)],
      { ...two, local: LOCAL },
    );
    expect(marks).toEqual({
      t1: { color: "#a3e635", label: "Local (Flash-Next)" },
      t2: { color: "#a78bfa", label: "Max 5x" },
      t3: { color: "#34d399", label: "Crédits API" },
    });
  });

  it("marks a chat on a pseudo-account even with a single account", () => {
    const one = { ...two, accounts: [two.accounts[0]] };
    expect(tabAccountMarks([tab("t1"), tab("t2", "local", true)], one)).toEqual(
      { t2: { color: "#a3e635", label: "Local" } },
    );
  });
});

describe("subscriptionAccount", () => {
  it("puts a split, a terminal or an artifact of a credits chat on main", () => {
    expect(subscriptionAccount("api")).toBeUndefined();
    expect(subscriptionAccount("b2")).toBe("b2");
    expect(subscriptionAccount(undefined)).toBeUndefined();
  });

  it("puts those of a local chat on main too", () => {
    expect(subscriptionAccount("local")).toBeUndefined();
  });
});

describe("newTabAccounts", () => {
  it("opens a terminal on main under the local model, a chat on it", () => {
    expect(newTabAccounts("local")).toEqual({
      terminal: "main",
      chat: "local",
    });
  });

  it("opens both on a subscription picked for new tabs", () => {
    expect(newTabAccounts("b2")).toEqual({ terminal: "b2", chat: "b2" });
    expect(newTabAccounts("main")).toEqual({ terminal: "main", chat: "main" });
  });
});

describe("startedChatAccount", () => {
  it("puts a new tab's chat on the account it was given", () => {
    expect(startedChatAccount(undefined, "local")).toBe("local");
    expect(startedChatAccount("b2", "main")).toBeUndefined();
  });

  it("keeps the account a terminal ran on when it turns into a chat", () => {
    expect(startedChatAccount("b2")).toBe("b2");
    expect(startedChatAccount(undefined)).toBeUndefined();
    // A terminal never runs on the local model: its session stays on main.
    expect(startedChatAccount("local")).toBeUndefined();
  });
});

describe("claudeChatAccount", () => {
  it("starts a Claude chat on main when new tabs are on Antigravity", () => {
    expect(claudeChatAccount("antigravity")).toBe("main");
    expect(claudeChatAccount("local")).toBe("local");
    expect(claudeChatAccount("b2")).toBe("b2");
    expect(claudeChatAccount(undefined)).toBeUndefined();
  });
});

describe("paneRunAccount", () => {
  it("restores a terminal saved on the local model on main, a chat on it", () => {
    expect(paneRunAccount("local", false)).toBeUndefined();
    expect(paneRunAccount("local", true)).toBe("local");
    expect(paneRunAccount("b2", false)).toBe("b2");
  });
});

describe("currentLocal", () => {
  const state: AccountsState = {
    current: "local",
    max: 5,
    accounts: [account("main", "#a78bfa", "Max 5x")],
    local: LOCAL,
  };

  it("gives the local model while new tabs open on it", () => {
    expect(currentLocal(state)).toEqual(LOCAL);
    expect(currentLocal({ ...state, current: "main" })).toBeNull();
    // Its mode unavailable: Rust shows main current, and offers none.
    expect(currentLocal({ ...state, local: null })).toBeNull();
  });
});

describe("claudePanesToSwitch", () => {
  const split: Tab = {
    id: "t",
    projectId: "p",
    tree: {
      kind: "split",
      direction: "horizontal",
      ratio: 0.5,
      first: { kind: "leaf", paneId: "claude" },
      second: { kind: "leaf", paneId: "shell" },
    },
    activePaneId: "claude",
    panes: {
      claude: { id: "claude", title: "✳ Fix tests", cwd: null },
      shell: { id: "shell", title: "C:\repo", cwd: null },
    },
  };

  it("relaunches only the panes running Claude", () => {
    expect(claudePanesToSwitch(split, "b2")).toEqual(["claude"]);
  });

  it("skips panes already on the target account", () => {
    expect(claudePanesToSwitch(split, "main")).toEqual([]);
  });

  it("moves a chat pane too, glyph or not", () => {
    const withChat: Tab = {
      ...split,
      panes: {
        ...split.panes,
        shell: { ...split.panes.shell, chat: { cwd: "C:/repo" } },
      },
    };
    expect(claudePanesToSwitch(withChat, "b2")).toEqual(["claude", "shell"]);
  });
});

describe("tabAccountRefusal", () => {
  const tab = (panes: Tab["panes"]): Tab => ({
    id: "t",
    projectId: "p",
    tree: { kind: "leaf", paneId: Object.keys(panes)[0] },
    activePaneId: Object.keys(panes)[0],
    panes,
  });

  it("refuses a tab of plain shells", () => {
    expect(
      tabAccountRefusal(tab({ s: { id: "s", title: "C:\\repo", cwd: null } })),
    ).toBe("aucune conversation Claude dans cet onglet");
  });

  it("refuses a tab whose only chat runs on Antigravity", () => {
    expect(
      tabAccountRefusal(
        tab({
          c: {
            id: "c",
            title: "chat",
            cwd: null,
            accountId: "antigravity",
            chat: { cwd: "C:/repo" },
          },
        }),
      ),
    ).not.toBeNull();
  });

  it("takes a chat or a terminal running Claude, already on the account too", () => {
    expect(
      tabAccountRefusal(tab({ c: { id: "c", title: "✳ Fix", cwd: null } })),
    ).toBeNull();
    expect(
      tabAccountRefusal(
        tab({
          c: { id: "c", title: "chat", cwd: null, chat: { cwd: "C:/r" } },
        }),
      ),
    ).toBeNull();
  });
});

describe("remoteTabAccountMenu", () => {
  // The other machine's tab: titles without glyph (`plainTitle`).
  const tab = (panes: Tab["panes"], activePaneId: string): Tab => ({
    id: "mac-t",
    projectId: "p",
    tree: { kind: "leaf", paneId: activePaneId },
    activePaneId,
    panes,
    host: "mac",
  });

  it("counts a terminal by the snapshot's Claude panes, with no tick", () => {
    const t = tab(
      {
        claude: { id: "claude", title: "Fix tests", cwd: null },
        shell: { id: "shell", title: "/Users/a/repo", cwd: null },
      },
      "claude",
    );
    expect(remoteTabAccountMenu(t, new Set(["claude"]))).toEqual({
      paneIds: ["claude"],
      currentAccountId: null,
    });
    expect(remoteTabAccountMenu(t, new Set())).toEqual({
      paneIds: [],
      currentAccountId: null,
    });
  });

  it("ticks the active chat's account, else the first chat's", () => {
    const panes: Tab["panes"] = {
      a: {
        id: "a",
        title: "A",
        cwd: null,
        chat: { cwd: "/r" },
        accountId: "b2",
      },
      b: { id: "b", title: "B", cwd: null, chat: { cwd: "/r" } },
    };
    expect(remoteTabAccountMenu(tab(panes, "b"), new Set())).toEqual({
      paneIds: ["a", "b"],
      currentAccountId: "main",
    });
    expect(remoteTabAccountMenu(tab(panes, "x"), new Set())).toEqual({
      paneIds: ["a", "b"],
      currentAccountId: "b2",
    });
  });

  it("leaves an Antigravity chat out", () => {
    const t = tab(
      {
        g: {
          id: "g",
          title: "G",
          cwd: null,
          chat: { cwd: "/r" },
          accountId: "antigravity",
        },
      },
      "g",
    );
    expect(remoteTabAccountMenu(t, new Set(["g"]))).toEqual({
      paneIds: [],
      currentAccountId: null,
    });
  });
});

describe("planAutoSwitch", () => {
  const NOW = 1_000_000_000_000;
  const withFive = (a: Account, pct: number, resetsAt?: number): Account => ({
    ...a,
    usage: { fiveHour: { pct, resetsAt }, updatedAt: NOW, source: "poll" },
  });
  const perso = withFive(account("main", "#a78bfa", "Perso"), 40);
  const team = withFive(account("b2", "#f472b6", "Team"), 10);
  const third = withFive(account("b3", "#22d3ee", "Trois"), 70);

  it("picks the most 5-hour headroom among unblocked accounts", () => {
    expect(
      planAutoSwitch([perso, team, third], { b2: NOW + 1000 }, NOW, "b2"),
    ).toEqual({ kind: "switch", accountId: "main" });
  });

  it("skips an account whose usage reads full before its reset", () => {
    const full = withFive(team, 100, NOW / 1000 + 60);
    expect(planAutoSwitch([full, third], {}, NOW, "b2")).toEqual({
      kind: "switch",
      accountId: "b3",
    });
  });

  it("skips an account full for the week, whatever its 5-hour figure", () => {
    const weekFull: Account = {
      ...team,
      usage: {
        fiveHour: { pct: 10 },
        sevenDay: { pct: 100, resetsAt: NOW / 1000 + 3600 },
        updatedAt: NOW,
        source: "poll",
      },
    };
    expect(planAutoSwitch([weekFull, third], {}, NOW, "b2")).toEqual({
      kind: "switch",
      accountId: "b3",
    });
  });

  it("waits for the earliest reset when every account is blocked", () => {
    expect(
      planAutoSwitch(
        [perso, team],
        { main: NOW + 5000, b2: NOW + 2000 },
        NOW,
        "main",
      ),
    ).toEqual({ kind: "wait", accountId: "b2", at: NOW + 2000 });
  });

  it("never picks an account out of the rotation, but resumes its own Claude", () => {
    const out: Account = { ...team, rotation: false };
    expect(planAutoSwitch([perso, out, third], {}, NOW, "b3")).toEqual({
      kind: "switch",
      accountId: "main",
    });
    expect(
      planAutoSwitch([perso, out], { main: NOW + 5000 }, NOW, "main"),
    ).toEqual({ kind: "wait", accountId: "main", at: NOW + 5000 });
    expect(planAutoSwitch([perso, out], {}, NOW, "b2")).toEqual({
      kind: "switch",
      accountId: "b2",
    });
  });
});

describe("autoSwitchRuns", () => {
  it("follows the setting on pc1 and never runs on the Mac", () => {
    expect(autoSwitchRuns(true, false)).toBe(true);
    expect(autoSwitchRuns(false, false)).toBe(false);
    expect(autoSwitchRuns(true, true)).toBe(false);
  });
});

describe("a limit on one model", () => {
  const blocked = { main: 5, "c:fable": 9, "c:opus": 7 };

  it("keeps the account's other models free", () => {
    expect(blockedFor(blocked, "c", "fable")).toBe(9);
    expect(blockedFor(blocked, "c", "sonnet")).toBe(0);
    // A model not known: the safe side, any of its blocks.
    expect(blockedFor(blocked, "c", null)).toBe(9);
    expect(blockedFor(blocked, "main", "fable")).toBe(5);
  });

  it("blocks the whole account for the terminal, which knows no model", () => {
    expect(accountBlocks(blocked)).toEqual({ main: 5, c: 9 });
  });
});

describe("formatPct", () => {
  it("rounds and shows -- when unknown", () => {
    expect(formatPct({ pct: 61.6 })).toBe("62 %");
    expect(formatPct(null)).toBe("--");
  });
});

describe("formatCountdown", () => {
  it("shows h:mm left, rounded up, and nothing once past", () => {
    const now = 1_000_000_000_000;
    const at = (ms: number) => (now + ms) / 1000;
    expect(formatCountdown(at(90 * 60_000), now)).toBe("1:30");
    expect(formatCountdown(at(9 * 60_000 + 1), now)).toBe("0:10");
    expect(formatCountdown(at(-1000), now)).toBeNull();
    expect(formatCountdown(null, now)).toBeNull();
  });
});

describe("a card's return times", () => {
  it("says the 5 hours' wait in words, nothing once past", () => {
    const now = 1_000_000_000_000;
    const at = (min: number) => now / 1000 + min * 60;
    expect(formatIn(at(135), now)).toBe("dans 2 h 15");
    expect(formatIn(at(65), now)).toBe("dans 1 h 05");
    expect(formatIn(at(120), now)).toBe("dans 2 h");
    expect(formatIn(at(45), now)).toBe("dans 45 min");
    expect(formatIn(at(0.5), now)).toBe("dans < 1 min");
    expect(formatIn(at(-1), now)).toBeNull();
    expect(formatIn(null, now)).toBeNull();
  });

  it("dates the week's return, today and tomorrow in words", () => {
    const now = new Date(2026, 10, 12, 14, 0);
    const at = (d: Date) => d.getTime() / 1000;
    expect(formatReturnDate(at(new Date(2026, 10, 12, 16, 0)), now)).toBe(
      "aujourd'hui à 16:00",
    );
    expect(formatReturnDate(at(new Date(2026, 10, 13, 8, 0)), now)).toBe(
      "demain à 08:00",
    );
    expect(formatReturnDate(at(new Date(2026, 10, 15, 8, 0)), now)).toBe(
      "dim. 15/11 à 08:00",
    );
  });
});

// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, AccountsState, BlockedUntil } from "@/lib/accounts";
import type { ChatCommand, ChatEvent } from "@/lib/chat/chatProtocol";
import type { ChatStart } from "@/lib/chat/useChatSession";
import type { PaneChat, Tab } from "@/types";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** The chats' events and activity, sent by hand. */
const everyChat = new Set<(event: ChatEvent) => void>();
const activity = new Set<(chatId: string) => void>();
vi.mock("@tauri-apps/api/core", () => ({ invoke: () => Promise.resolve() }));
vi.mock("@/lib/chat/chatEvents", () => ({
  chatActivity: () => ({
    busy: false,
    pending: 0,
    tasks: [],
    shells: [],
    bangs: [],
    held: [],
  }),
  chatReplaying: () => false,
  subscribeChatActivity: (cb: (chatId: string) => void) => {
    activity.add(cb);
    return () => activity.delete(cb);
  },
  subscribeEveryChat: (cb: (event: ChatEvent) => void) => {
    everyChat.add(cb);
    return () => everyChat.delete(cb);
  },
}));
vi.mock("@/lib/chat/usePaneChats", () => ({ chatTurnHolds: () => false }));

/** What the switch starts and sends, kept. */
const starts: { chatId: string; account?: string; start: ChatStart }[] = [];
const sent: {
  chatId: string;
  account?: string;
  command: ChatCommand;
  from: string;
}[] = [];
/** The model the chat runs before it moves. */
const FABLE = "claude-fable-5-2";
vi.mock("@/lib/chat/chatLive", () => ({
  attachLiveChat: () => false,
  liveChatState: () => ({ model: FABLE }),
  startLiveChat: (
    chatId: string,
    account: string | undefined,
    start: ChatStart,
  ) => {
    starts.push({ chatId, account, start });
    return Promise.resolve(true);
  },
  runOrHold: (
    chatId: string,
    account: string | undefined,
    command: ChatCommand,
    from: string,
  ) => {
    sent.push({ chatId, account, command, from });
    return Promise.resolve();
  },
}));

const { useChatLimitSwitch } = await import("@/lib/chat/useChatLimitSwitch");
const { limitNotice, setLimitNotice } =
  await import("@/lib/chat/chatLimitNotice");
const { LOCAL_MODEL } = await import("@/lib/pseudoAccounts");

const nowS = () => Math.round(Date.now() / 1000);

const main = (pct: number): Account => ({
  id: "main",
  label: "1 Perso",
  customLabel: true,
  color: "#a78bfa",
  rotation: true,
  email: null,
  plan: null,
  loggedIn: true,
  usage: {
    fiveHour: { pct, resetsAt: nowS() + 2 * 3600 },
    updatedAt: Date.now(),
    source: "test",
  },
  stale: false,
});

const LOCAL = { id: "local", label: "Local (Flash-Next)", color: "#a3e635" };

const tab = (paneId: string, accountId: string | undefined): Tab => ({
  id: "t1",
  projectId: "p1",
  tree: { kind: "leaf", paneId },
  activePaneId: paneId,
  panes: {
    [paneId]: {
      id: paneId,
      title: "chat",
      cwd: null,
      accountId,
      chat: { cwd: "C:/p", resume: "s1" },
    },
  },
});

let root: Root | null = null;
/** The mounted switch's tabs: emptied after each test, its waits end. */
let mountedTabs: { current: Tab[] } | null = null;

/** The switch as App mounts it; a relaunch puts the chat in a new pane. */
function mount(accounts: AccountsState, tabs: Tab[]) {
  const h = {
    accounts: { current: accounts as AccountsState | null },
    tabs: { current: tabs },
    blocked: {} as BlockedUntil,
    relaunches: [] as { accountId: string; force?: boolean }[],
    toasts: [] as string[],
    switched: [] as string[],
  };
  const enabled = { current: true };
  function Probe() {
    useChatLimitSwitch({
      enabledRef: enabled,
      accountsRef: h.accounts,
      tabsRef: h.tabs,
      blocked: () => h.blocked,
      block: (id, until) => {
        h.blocked[id] = until;
      },
      chatWaits: {
        loaded: () => Promise.resolve(),
        list: () => ({}),
        set: () => {},
      },
      relaunch: (_tabId, old, chat, accountId, _stillThere, opts) => {
        h.relaunches.push({ accountId, force: opts?.force });
        const id = `${old.id}+`;
        const account = accountId === "main" ? undefined : accountId;
        const next: PaneChat = { cwd: chat.cwd, resume: chat.resume };
        h.tabs.current = [tab(id, account)];
        opts?.onStarted?.(id, next, account);
        return Promise.resolve("done");
      },
      onSwitched: (id) => h.switched.push(id),
      onToast: (_level, message) => h.toasts.push(message),
    });
    return null;
  }
  mountedTabs = h.tabs;
  root = createRoot(document.createElement("div"));
  act(() => root?.render(createElement(Probe)));
  return h;
}

/** The 5-hour limit refuses the chat's turn now. */
function limitHit(chatId: string) {
  const event: ChatEvent = {
    type: "sdk",
    chatId,
    message: {
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: nowS() + 2 * 3600 },
    },
  };
  for (const cb of [...everyChat]) cb(event);
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  if (mountedTabs) mountedTabs.current = [];
  setLimitNotice("c1", null);
  starts.length = 0;
  sent.length = 0;
});

describe("a chat at its limit, no account free, the local mode available", () => {
  it("offers Flash-Next, and moves there on the click with « continue »", async () => {
    const h = mount(
      { current: "main", max: 5, accounts: [main(100)], local: LOCAL },
      [tab("c1", undefined)],
    );
    limitHit("c1");
    await vi.waitFor(() => expect(limitNotice("c1")).not.toBeNull());
    const notice = limitNotice("c1");
    expect(notice?.onCredits).toBeUndefined();
    // Nothing moves on its own.
    expect(h.relaunches).toEqual([]);
    let moved: boolean | undefined;
    await act(async () => {
      moved = await notice?.onLocal?.();
    });
    expect(moved).toBe(true);
    expect(h.relaunches).toEqual([{ accountId: "local", force: true }]);
    expect(starts).toEqual([
      {
        chatId: "c1+",
        account: "local",
        start: { cwd: "C:/p", resume: "s1", model: LOCAL_MODEL.id },
      },
    ]);
    expect(sent).toEqual([
      {
        chatId: "c1+",
        account: "local",
        command: { type: "send", chatId: "c1+", text: "continue", images: [] },
        from: "auto",
      },
    ]);
    // New tabs stay on their account; the wait is over.
    expect(h.switched).toEqual([]);
    expect(h.toasts).toContain(
      "⟳ limite atteinte sur 1 Perso · reprise sur Flash-Next",
    );
    await vi.waitFor(() => expect(limitNotice("c1")).toBeNull());
  });

  it("comes back to its account once free, on the model it ran, nothing sent", async () => {
    // New tabs open on the local model, the user's pick.
    const h = mount(
      { current: "local", max: 5, accounts: [main(100)], local: LOCAL },
      [tab("c1", undefined)],
    );
    limitHit("c1");
    await vi.waitFor(() => expect(limitNotice("c1")?.onLocal).toBeDefined());
    await act(async () => {
      await limitNotice("c1")?.onLocal?.();
    });
    starts.length = 0;
    sent.length = 0;
    // Still limited: it stays on the local model.
    for (const cb of [...activity]) cb("c1+");
    await Promise.resolve();
    expect(h.relaunches).toHaveLength(1);
    // Its quota back: at the end of its turn, back there.
    h.blocked = {};
    h.accounts.current = {
      current: "local",
      max: 5,
      accounts: [main(20)],
      local: LOCAL,
    };
    for (const cb of [...activity]) cb("c1+");
    await vi.waitFor(() => expect(h.relaunches).toHaveLength(2));
    expect(h.relaunches[1]).toEqual({ accountId: "main", force: true });
    await vi.waitFor(() =>
      expect(starts).toEqual([
        {
          chatId: "c1++",
          account: undefined,
          start: { cwd: "C:/p", resume: "s1", model: FABLE },
        },
      ]),
    );
    expect(sent).toEqual([]);
    // New tabs stay on the local model.
    expect(h.switched).toEqual([]);
    expect(h.toasts).toContain("⟳ retour de Flash-Next sur 1 Perso en Fable");
  });
});

describe("a chat at its limit, the local mode unavailable", () => {
  it("offers the API credits, as before", async () => {
    mount({ current: "main", max: 5, accounts: [main(100)], local: null }, [
      tab("c1", undefined),
    ]);
    limitHit("c1");
    await vi.waitFor(() => expect(limitNotice("c1")).not.toBeNull());
    expect(limitNotice("c1")?.onCredits).toBeDefined();
    expect(limitNotice("c1")?.onLocal).toBeUndefined();
  });
});

describe("a chat on the local model", () => {
  it("never takes a limit for a subscription's: nothing blocked, no banner", async () => {
    const h = mount(
      { current: "main", max: 5, accounts: [main(100)], local: LOCAL },
      [tab("c1", "local")],
    );
    limitHit("c1");
    await Promise.resolve();
    expect(h.blocked).toEqual({});
    expect(limitNotice("c1")).toBeNull();
  });

  it("opened there, stays when an account is free: only the banner's chats go back", async () => {
    const h = mount(
      { current: "local", max: 5, accounts: [main(20)], local: LOCAL },
      [tab("c1", "local")],
    );
    for (const cb of [...activity]) cb("c1");
    await act(async () => {});
    expect(h.relaunches).toEqual([]);
    expect(h.switched).toEqual([]);
  });
});

describe("a chat on the API credits, not moved by the banner", () => {
  it("goes back to a free account at the end of its turn, new tabs with it", async () => {
    const h = mount(
      { current: "main", max: 5, accounts: [main(20)], local: LOCAL },
      [tab("c1", "api")],
    );
    for (const cb of [...activity]) cb("c1");
    await vi.waitFor(() =>
      expect(h.relaunches).toEqual([{ accountId: "main", force: true }]),
    );
    await vi.waitFor(() => expect(h.switched).toEqual(["main"]));
    expect(starts).toEqual([
      {
        chatId: "c1+",
        account: undefined,
        start: { cwd: "C:/p", resume: "s1" },
      },
    ]);
    expect(sent).toEqual([]);
    expect(h.toasts).toContain("⟳ retour des crédits API sur 1 Perso");
  });
});

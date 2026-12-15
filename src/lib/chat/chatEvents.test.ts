import { describe, expect, it, vi } from "vitest";

/** The chat servers' lines, as Rust relays them (`chat-event`). */
let relay: ((e: { payload: string }) => void) | null = null;
/** The other machine's events (`peer-event`), as the peer link relays them. */
let peer: ((e: { payload: unknown }) => void) | null = null;
let peerState: ((e: { payload: unknown }) => void) | null = null;
vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, cb: (e: { payload: never }) => void) => {
    if (name === "chat-event") relay = cb;
    if (name === "peer-event") peer = cb;
    if (name === "peer-state") peerState = cb;
    return Promise.resolve(() => {});
  },
}));
/** The commands sent to the chat servers (`chat_command`), as they go out. */
const sent: { type: string; taskId?: string }[] = [];
/** Every call to Rust, as [command, args]: where a command went. */
const invoked: [string, unknown][] = [];
/**
 * A local chat's message held while its model starts (`local_model.rs`):
 * the chat's other commands wait behind it, `interrupt` and `close` go at
 * once and drop it. Null: nothing held.
 */
let behind: (() => void)[] | null = null;
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (name: string, args?: { command?: { type: string } }) => {
    if (name !== "peer_state") invoked.push([name, args]);
    if (name === "peer_invoke") return Promise.resolve(5);
    const command = args?.command;
    if (name !== "chat_command" || !command) return Promise.resolve();
    const passes = command.type === "interrupt" || command.type === "close";
    if (behind && !passes)
      return new Promise<void>((resolve) =>
        behind?.push(() => {
          sent.push(command);
          resolve();
        }),
      );
    sent.push(command);
    const waiting = passes ? (behind ?? []) : [];
    if (passes) behind = null;
    for (const go of waiting) go();
    return Promise.resolve();
  },
}));

const { markRemote, unmarkRemote } = await import("@/lib/paneTransport");
const {
  IDLE_CHAT,
  chatActivity,
  chatCommand,
  chatEventsReady,
  chatServerAccount,
  liveServerAccounts,
  chatServerLive,
  setWaitsForModel,
  stopAndCloseChat,
  subscribeChat,
  subscribeChatActivity,
  subscribeEveryChat,
  subscribeRemoteServerExit,
  subscribeServerExit,
} = await import("@/lib/chat/chatEvents");

describe("the chat servers running (chatEvents)", () => {
  it("lists a server once a chat started there, never after it stopped", async () => {
    await chatEventsReady();
    await chatCommand(undefined, { type: "start", chatId: "a", cwd: "C:/p" });
    await chatCommand("acc2", { type: "start", chatId: "b", cwd: "C:/p" });
    expect(liveServerAccounts()).toEqual([undefined, "acc2"]);
    relay?.({
      payload: JSON.stringify({ type: "server_exit", account: "acc2" }),
    });
    // A command there would start it again for nothing (the sleep delay).
    expect(liveServerAccounts()).toEqual([undefined]);
  });
});

describe("a chat started again (chatEvents)", () => {
  it("starts at rest: nothing of its last Claude Code still counts", async () => {
    await chatEventsReady();
    const chatId = "restarted";
    await chatCommand(undefined, { type: "start", chatId, cwd: "C:/p" });
    relay?.({
      payload: JSON.stringify({
        type: "bash",
        chatId,
        id: "b1",
        command: "sleep 9",
        state: "running",
      }),
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(chatActivity(chatId).bangs).toEqual(["b1"]);
    // « Reprendre »: a new Chat, no `attached` before its events.
    await chatCommand(undefined, { type: "start", chatId, cwd: "C:/p" });
    expect(chatActivity(chatId).bangs).toEqual([]);
  });
});

describe("a local chat's message held for its model (setWaitsForModel)", () => {
  /** A chat server's line, relayed. */
  const hear = (event: Record<string, unknown>) =>
    relay?.({ payload: JSON.stringify(event) });

  it("counts in the chat's activity, its watchers told, never as a turn", async () => {
    await chatEventsReady();
    const chatId = "waits";
    const told: string[] = [];
    const off = subscribeChatActivity((id) => told.push(id));
    setWaitsForModel(chatId, true);
    // Not busy: `stepChatNotify` would take its end for a turn's.
    expect(chatActivity(chatId)).toEqual({ ...IDLE_CHAT, waitsForModel: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(told).toContain(chatId);
    // Its events build on what they made, the wait never kept in it.
    hear({ type: "user_sent", chatId, text: "x", images: 0 });
    expect(chatActivity(chatId)).toMatchObject({
      busy: true,
      waitsForModel: true,
    });
    setWaitsForModel(chatId, false);
    expect(chatActivity(chatId).busy).toBe(true);
    expect(chatActivity(chatId).waitsForModel).toBeUndefined();
    off();
  });

  it("outlives the chat's end: only the page lets it go", async () => {
    await chatEventsReady();
    const chatId = "waits-closed";
    setWaitsForModel(chatId, true);
    hear({ type: "user_sent", chatId, text: "x", images: 0 });
    hear({ type: "closed", chatId });
    // The end resets what its events made; the held message is the page's
    // to give back (`chatLive.releaseDelivered`), which says when it went.
    expect(chatActivity(chatId)).toEqual({ ...IDLE_CHAT, waitsForModel: true });
    setWaitsForModel(chatId, false);
    expect(chatActivity(chatId)).toEqual(IDLE_CHAT);
  });
});

describe("a chat closed at work (stopAndCloseChat)", () => {
  it("stops its shells, never its subagents: stopped by id, they are never resumed", async () => {
    // Its waits run on the page's timers.
    vi.stubGlobal("window", globalThis);
    vi.useFakeTimers();
    try {
      await chatEventsReady();
      const chatId = "moved";
      await chatCommand(undefined, { type: "start", chatId, cwd: "C:/p" });
      const started = (task_id: string, task_type: string) =>
        relay?.({
          payload: JSON.stringify({
            type: "sdk",
            chatId,
            message: {
              type: "system",
              subtype: "task_started",
              task_id,
              task_type,
            },
          }),
        });
      started("agent1", "local_agent");
      started("flow1", "local_workflow");
      started("shell1", "local_bash");
      sent.length = 0;
      let closed = false;
      void stopAndCloseChat(undefined, chatId, []).then(() => {
        closed = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(sent.map((c) => c.type)).toContain("close");
      // Claude Code marks an agent stopped by id `stoppedByUser`: SendMessage
      // then refuses it in the resumed session (12/11/2026).
      expect(sent.filter((c) => c.type === "stop_task")).toEqual([
        { type: "stop_task", chatId, taskId: "shell1" },
      ]);
      expect(sent.map((c) => c.type)).toContain("interrupt");
      // The server's `closed` says its Claude Code is gone (`closedDelayMs`).
      await vi.advanceTimersByTimeAsync(8_000);
      expect(closed).toBe(false);
      relay?.({ payload: JSON.stringify({ type: "closed", chatId }) });
      await vi.advanceTimersByTimeAsync(600);
      expect(closed).toBe(true);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("drops a local chat's held message first: the rest waits behind it", async () => {
    vi.stubGlobal("window", globalThis);
    vi.useFakeTimers();
    try {
      await chatEventsReady();
      await chatCommand("local", {
        type: "start",
        chatId: "stuck",
        cwd: "C:/p",
      });
      await chatCommand("local", {
        type: "start",
        chatId: "held",
        cwd: "C:/p",
      });
      sent.length = 0;
      // Without it, the queued message's withdrawal waits for the model,
      // minutes, and nothing after it goes.
      behind = [];
      void stopAndCloseChat("local", "stuck", ["q1"]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sent).toEqual([]);
      behind = [];
      let closed = false;
      void stopAndCloseChat("local", "held", ["q1"], true).then(() => {
        closed = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(sent.map((c) => c.type)).toEqual([
        "interrupt",
        "cancel_queued",
        "interrupt",
        "close",
      ]);
      relay?.({ payload: JSON.stringify({ type: "closed", chatId: "held" }) });
      await vi.advanceTimersByTimeAsync(600);
      expect(closed).toBe(true);
    } finally {
      behind = null;
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe("a chat of the other machine (remote pane)", () => {
  const hearPeer = (event: Record<string, unknown>) =>
    peer?.({
      payload: { name: "chat-event", payload: JSON.stringify(event) },
    });

  it("sends its commands through the peer link, without the caller's account", async () => {
    await chatEventsReady();
    markRemote("mac-chat");
    invoked.length = 0;
    const command = { type: "interrupt", chatId: "mac-chat" } as const;
    await chatCommand("acc2", command);
    expect(invoked).toEqual([
      ["peer_invoke", { cmd: "chat_command", args: { command } }],
      ["peer_result", { id: 5 }],
    ]);
    unmarkRemote("mac-chat");
  });

  it("keeps a local chat's command exactly as it was, even while another is remote", async () => {
    await chatEventsReady();
    markRemote("mac-chat");
    invoked.length = 0;
    const command = { type: "interrupt", chatId: "pc-chat" } as const;
    await chatCommand("acc2", command);
    expect(invoked).toEqual([
      ["remote_desktop_chat_input", { pane: "pc-chat" }],
      ["chat_command", { accountId: "acc2", command }],
    ]);
    unmarkRemote("mac-chat");
  });

  it("builds the chat from the lines of peer-event, as from a local line", async () => {
    await chatEventsReady();
    markRemote("mac-chat");
    const seen: string[] = [];
    const off = subscribeChat("mac-chat", (e) => seen.push(e.type));
    hearPeer({ type: "user_sent", chatId: "mac-chat", text: "x", images: 0 });
    expect(seen).toEqual(["user_sent"]);
    expect(chatActivity("mac-chat").busy).toBe(true);
    off();
    unmarkRemote("mac-chat");
  });

  it("ignores a line of the other machine for a chat that is not its own", async () => {
    await chatEventsReady();
    markRemote("mac-chat");
    const seen: string[] = [];
    const off = subscribeChat("pc-chat", (e) => seen.push(e.type));
    hearPeer({ type: "user_sent", chatId: "pc-chat", text: "x", images: 0 });
    expect(seen).toEqual([]);
    expect(chatActivity("pc-chat")).toEqual(IDLE_CHAT);
    off();
    unmarkRemote("mac-chat");
  });

  it("keeps its server out of this machine's: never listed, never ended by this machine's exit", async () => {
    await chatEventsReady();
    markRemote("mac-chat");
    const before = liveServerAccounts();
    await chatCommand(undefined, {
      type: "start",
      chatId: "pc-main",
      cwd: "C:/p",
    });
    await chatCommand(undefined, {
      type: "start",
      chatId: "mac-chat",
      cwd: "/Users/m/p",
    });
    // Both servers are keyed `main`, but only this machine's is this one's.
    expect(liveServerAccounts()).toEqual(before);
    expect(chatServerLive("mac-chat")).toBe(true);
    hearPeer({ type: "user_sent", chatId: "mac-chat", text: "x", images: 0 });
    relay?.({
      payload: JSON.stringify({ type: "server_exit", account: "main" }),
    });
    expect(chatActivity("mac-chat").busy).toBe(true);
    expect(chatServerLive("mac-chat")).toBe(true);
    expect(liveServerAccounts()).not.toContain(undefined);
    unmarkRemote("mac-chat");
  });

  it("ends only the other machine's chats when its server stops", async () => {
    await chatEventsReady();
    markRemote("mac-chat");
    await chatCommand(undefined, {
      type: "start",
      chatId: "pc-main",
      cwd: "C:/p",
    });
    await chatCommand(undefined, {
      type: "start",
      chatId: "mac-chat",
      cwd: "/Users/m/p",
    });
    relay?.({
      payload: JSON.stringify({
        type: "user_sent",
        chatId: "pc-main",
        text: "x",
        images: 0,
      }),
    });
    hearPeer({ type: "user_sent", chatId: "mac-chat", text: "x", images: 0 });
    const exits: string[] = [];
    const remoteExits: string[] = [];
    const offExit = subscribeServerExit((a) => exits.push(a));
    const offRemote = subscribeRemoteServerExit((a) => remoteExits.push(a));
    const closed: string[] = [];
    const off = subscribeEveryChat((e) => {
      if (e.type === "closed") closed.push(e.chatId);
    });
    hearPeer({ type: "server_exit", account: "main" });
    expect(chatActivity("mac-chat")).toEqual(IDLE_CHAT);
    expect(chatActivity("pc-main").busy).toBe(true);
    expect(chatServerLive("mac-chat")).toBe(false);
    expect(chatServerLive("pc-main")).toBe(true);
    // A chat's resume after an exit hears its own machine's only.
    expect(exits).toEqual([]);
    expect(remoteExits).toEqual(["main"]);
    expect(closed).toEqual(["mac-chat"]);
    offExit();
    offRemote();
    off();
    unmarkRemote("mac-chat");
  });

  it("keys a remote chat by the account its snapshot gives it", async () => {
    await chatEventsReady();
    markRemote("mac-acc");
    peerState?.({
      payload: {
        connected: true,
        state: {
          active: [
            {
              tabs: [{ panes: [{ id: "mac-acc", chatAccount: "macAcc" }] }],
            },
          ],
          groups: [],
        },
      },
    });
    // The caller names this machine's account: the Mac's own key rules.
    await chatCommand("acc2", { type: "start", chatId: "mac-acc", cwd: "/p" });
    hearPeer({ type: "user_sent", chatId: "mac-acc", text: "x", images: 0 });
    hearPeer({ type: "server_exit", account: "macAcc" });
    expect(chatActivity("mac-acc")).toEqual(IDLE_CHAT);
    expect(chatServerLive("mac-acc")).toBe(false);
    unmarkRemote("mac-acc");
  });
  it("rests its chats when the link drops, and only theirs", async () => {
    await chatEventsReady();
    markRemote("mac-chat");
    await chatCommand(undefined, {
      type: "start",
      chatId: "pc-main",
      cwd: "C:/p",
    });
    await chatCommand(undefined, {
      type: "start",
      chatId: "mac-chat",
      cwd: "/Users/m/p",
    });
    relay?.({
      payload: JSON.stringify({
        type: "user_sent",
        chatId: "pc-main",
        text: "x",
        images: 0,
      }),
    });
    hearPeer({ type: "user_sent", chatId: "mac-chat", text: "x", images: 0 });
    peerState?.({ payload: { connected: true, state: null } });
    expect(chatActivity("mac-chat").busy).toBe(true);
    peerState?.({ payload: { connected: false, state: null } });
    expect(chatActivity("mac-chat")).toEqual(IDLE_CHAT);
    expect(chatActivity("pc-main").busy).toBe(true);
    unmarkRemote("mac-chat");
  });

  it("names the key a chat's start recorded", async () => {
    await chatEventsReady();
    await chatCommand("acc2", { type: "start", chatId: "pc-acc", cwd: "C:/p" });
    expect(chatServerAccount("pc-acc")).toBe("acc2");
    expect(chatServerAccount("nobody")).toBeUndefined();
  });
});

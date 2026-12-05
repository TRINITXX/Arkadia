import { describe, expect, it, vi } from "vitest";

/** The chat servers' lines, as Rust relays them (`chat-event`). */
let relay: ((e: { payload: string }) => void) | null = null;
vi.mock("@tauri-apps/api/event", () => ({
  listen: (_name: string, cb: (e: { payload: string }) => void) => {
    relay = cb;
    return Promise.resolve(() => {});
  },
}));
/** The commands sent to the chat servers (`chat_command`), as they go out. */
const sent: { type: string; taskId?: string }[] = [];
/**
 * A local chat's message held while its model starts (`local_model.rs`):
 * the chat's other commands wait behind it, `interrupt` and `close` go at
 * once and drop it. Null: nothing held.
 */
let behind: (() => void)[] | null = null;
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (name: string, args?: { command?: { type: string } }) => {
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

const {
  IDLE_CHAT,
  chatActivity,
  chatCommand,
  chatEventsReady,
  liveServerAccounts,
  setWaitsForModel,
  stopAndCloseChat,
  subscribeChatActivity,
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

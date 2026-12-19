import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatEvent } from "@/lib/chat/chatProtocol";

/** The chat server's events, sent by hand; the commands the page sends, kept. */
const listeners = new Map<string, (event: ChatEvent) => void>();
const exits = new Set<(account: string) => void>();
/** The other machine's servers' exits (a remote pane's chats). */
const remoteExits = new Set<(account: string) => void>();
/** The key each chat's start recorded (`chatServerAccount`), set by hand. */
const serverKeys = new Map<string, string>();
const commands: unknown[] = [];
/** Command types refused, with what `chat_command` rejects with. */
const refused = new Map<string, unknown>();
/** Command types `chat_command` holds (the local model starting). */
const holding = new Set<string>();
/** Each command held, delivered once its model is up. */
const deliver: (() => void)[] = [];
/** What the page last said of each chat waiting for its model. */
const waits = new Map<string, boolean>();
vi.mock("@/lib/chat/chatEvents", () => ({
  SERVER_GONE: "Le serveur du chat s'est arrêté",
  chatCommand: (_account: unknown, command: unknown) => {
    commands.push(command);
    const type = (command as { type: string }).type;
    if (holding.has(type))
      return new Promise<void>((resolve) => deliver.push(resolve));
    return refused.has(type)
      ? Promise.reject(refused.get(type))
      : Promise.resolve();
  },
  liveServerAccounts: () => [],
  chatServerAccount: (chatId: string) => serverKeys.get(chatId),
  setWaitsForModel: (chatId: string, wait: boolean) => {
    waits.set(chatId, wait);
  },
  chatEventsReady: () => Promise.resolve(),
  subscribeChat: (chatId: string, cb: (event: ChatEvent) => void) => {
    listeners.set(chatId, cb);
    return () => listeners.delete(chatId);
  },
  subscribeServerExit: (cb: (account: string) => void) => {
    exits.add(cb);
    return () => exits.delete(cb);
  },
  subscribeRemoteServerExit: (cb: (account: string) => void) => {
    remoteExits.add(cb);
    return () => remoteExits.delete(cb);
  },
}));
/** The peer link's events, as Rust would send them (`paneTransport` is real). */
const heard = new Map<string, (e: { payload: unknown }) => void>();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: () => Promise.resolve(undefined),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, cb: (e: { payload: unknown }) => void) => {
    heard.set(name, cb);
    return Promise.resolve(() => {});
  },
}));

const {
  attachLiveChat,
  dropLiveChat,
  liveChatState,
  runHeld,
  runOrHold,
  startChatOutOfSight,
  startLiveChat,
  subscribeLiveSessions,
} = await import("@/lib/chat/chatLive");
const { dropDraft, getDraft, setDraft } = await import("@/lib/chat/chatDrafts");
const { markRemote, unmarkRemote } = await import("@/lib/paneTransport");

const SHOT = "C:\\Users\\me\\Capture d'écran 1.png";

/** A first message starts Claude's turn: the next one waits (`queued`). */
const first = (chatId: string): ChatEvent => ({
  type: "user_sent",
  chatId,
  text: "un",
  images: 0,
  uuid: "u0",
});
const ids = (chatId: string) => liveChatState(chatId).items.map((i) => i.id);
/** A message as the input, the phone or Arkadia sends it. */
const say = (chatId: string, text: string) => ({
  type: "send" as const,
  chatId,
  text,
  images: [],
});

function send(chatId: string, events: ChatEvent[]): void {
  for (const event of events) listeners.get(chatId)?.(event);
  vi.runOnlyPendingTimers();
}

afterEach(() => {
  vi.useRealTimers();
});

describe("a queued message withdrawn by its ×", () => {
  it("leaves the column and goes back in the input, before what it holds", () => {
    vi.useFakeTimers();
    const chatId = "live-withdraw";
    attachLiveChat(chatId, undefined);
    setDraft(chatId, { text: "nouveau", images: [] });
    send(chatId, [
      first(chatId),
      {
        type: "user_sent",
        chatId,
        text: `corrige\n\n"${SHOT}"`,
        images: 0,
        uuid: "u1",
      },
      { type: "queued_removed", chatId, uuid: "u1" },
    ]);
    expect(ids(chatId)).toEqual(["sent:u0"]);
    expect(getDraft(chatId)).toMatchObject({
      text: "corrige\nnouveau",
      files: [{ path: SHOT }],
    });
    dropLiveChat(chatId);
    dropDraft(chatId);
  });

  it("never comes back from a reload's replay", () => {
    vi.useFakeTimers();
    const chatId = "live-replay";
    attachLiveChat(chatId, undefined);
    send(chatId, [
      { type: "attached", chatId },
      first(chatId),
      {
        type: "user_sent",
        chatId,
        text: "ancien",
        images: 0,
        uuid: "u1",
      },
      { type: "queued_removed", chatId, uuid: "u1" },
      { type: "replayed", chatId },
    ]);
    expect(ids(chatId)).toEqual(["sent:u0"]);
    expect(getDraft(chatId).text).toBe("");
    dropLiveChat(chatId);
  });
});

describe("a chat rewound to before its first message", () => {
  it("tells its pane it holds no session, so a later switch opens a new one", () => {
    vi.useFakeTimers();
    const chatId = "live-rewind-first";
    attachLiveChat(chatId, undefined);
    const told: (string | null)[] = [];
    const off = subscribeLiveSessions((id, session) => {
      if (id === chatId) told.push(session);
    });
    const init = {
      type: "sdk" as const,
      chatId,
      message: { type: "system", subtype: "init", session_id: "old" },
    };
    send(chatId, [init]);
    expect(told).toEqual(["old"]);
    // The relaunch: the column starts over, and the new server resets it.
    send(chatId, [
      { type: "attached", chatId },
      { type: "replayed", chatId },
      {
        type: "sdk",
        chatId,
        message: { type: "conversation_reset", uuid: "r1" },
      },
    ]);
    expect(told).toEqual(["old", null]);
    off();
    dropLiveChat(chatId);
  });
});

describe("a local chat's message refused while its model starts (runHeld)", () => {
  /** Rust's refusal after an Esc (`CANCELLED` in `local_model.rs`). */
  const DROPPED =
    "Message non envoyé : le modèle local n'était pas encore prêt.";
  const PNG = { mediaType: "image/png", data: "iVBORw0KGgo=" };
  const message = (chatId: string) => ({
    type: "send" as const,
    chatId,
    text: `corrige [Image #1]\n\n"${SHOT}"`,
    images: [PNG],
  });

  afterEach(() => {
    refused.clear();
    holding.clear();
  });

  it("leaves the column and goes back in the input, image and file, the column saying why", async () => {
    const chatId = "live-held";
    attachLiveChat(chatId, "local");
    setDraft(chatId, { text: "nouveau", images: [] });
    refused.set("send", DROPPED);
    const done = runHeld(chatId, "local", message(chatId));
    // Pending meanwhile.
    expect(liveChatState(chatId).items).toMatchObject([
      { kind: "user", held: true, images: 1 },
    ]);
    await done;
    expect(liveChatState(chatId).items).toMatchObject([
      { kind: "notice", text: DROPPED, tone: "info" },
    ]);
    expect(getDraft(chatId)).toMatchObject({
      text: "corrige [Image #1]\nnouveau",
      images: [{ mediaType: "image/png", data: PNG.data, n: 1 }],
      files: [{ path: SHOT }],
    });
    dropLiveChat(chatId);
    dropDraft(chatId);
  });

  it("stays « non envoyé » when the phone sent it, the PC's input untouched", async () => {
    const chatId = "live-held-phone";
    attachLiveChat(chatId, "local");
    setDraft(chatId, { text: "mon brouillon", images: [] });
    refused.set("send", DROPPED);
    await runHeld(chatId, "local", message(chatId), "phone");
    expect(liveChatState(chatId).items).toMatchObject([
      { kind: "user", held: false, dropped: true },
      { kind: "notice", text: DROPPED, tone: "info" },
    ]);
    expect(getDraft(chatId)).toEqual({ text: "mon brouillon", images: [] });
    dropLiveChat(chatId);
    dropDraft(chatId);
  });

  it("goes back in the order sent when several are refused at once", async () => {
    const chatId = "live-held-order";
    attachLiveChat(chatId, "local");
    setDraft(chatId, { text: "nouveau", images: [] });
    refused.set("send", DROPPED);
    // Rust refuses them in its queue's order: the first sent, first.
    await Promise.all([
      runHeld(chatId, "local", say(chatId, "un")),
      runHeld(chatId, "local", say(chatId, "deux")),
      runHeld(chatId, "local", say(chatId, "trois")),
    ]);
    expect(getDraft(chatId).text).toBe("un\ndeux\ntrois\nnouveau");
    dropLiveChat(chatId);
    dropDraft(chatId);
  });

  it("goes back before the input's words once the user wrote meanwhile", async () => {
    const chatId = "live-held-edited";
    attachLiveChat(chatId, "local");
    refused.set("send", DROPPED);
    await runHeld(chatId, "local", say(chatId, "un"));
    setDraft(chatId, (d) => ({ ...d, text: `${d.text} et plus` }));
    await runHeld(chatId, "local", say(chatId, "deux"));
    expect(getDraft(chatId).text).toBe("deux\nun et plus");
    dropLiveChat(chatId);
    dropDraft(chatId);
  });

  it("keeps Arkadia's own « continue » in the column, the input untouched", async () => {
    const chatId = "live-held-auto";
    attachLiveChat(chatId, "local");
    setDraft(chatId, { text: "mon brouillon", images: [] });
    refused.set("send", DROPPED);
    await runHeld(chatId, "local", say(chatId, "continue"), "auto");
    expect(liveChatState(chatId).items).toMatchObject([
      { kind: "user", text: "continue", held: false, dropped: true },
      { kind: "notice", text: DROPPED },
    ]);
    expect(getDraft(chatId)).toEqual({ text: "mon brouillon", images: [] });
    dropLiveChat(chatId);
    dropDraft(chatId);
  });

  it("brings nothing back into the input of a pane closed meanwhile", async () => {
    const chatId = "live-held-closed";
    attachLiveChat(chatId, "local");
    refused.set("send", DROPPED);
    const done = runHeld(chatId, "local", message(chatId));
    // The pane closes (`App`): its input and chat forgotten, then Rust
    // drops the message on its close.
    dropDraft(chatId);
    dropLiveChat(chatId);
    await done;
    expect(getDraft(chatId)).toEqual({ text: "", images: [] });
  });
});

describe("a local chat's held message its chat never takes (runHeld)", () => {
  /** A chat server's answer for a chat it no longer has. */
  const ENDED = "Conversation fermée";
  const users = (chatId: string) =>
    liveChatState(chatId).items.filter((i) => i.kind === "user");

  beforeEach(() => {
    vi.useFakeTimers();
    commands.length = 0;
  });
  afterEach(() => {
    holding.clear();
    deliver.length = 0;
  });

  it("goes back in the input when its server refuses it, the oldest first", async () => {
    const chatId = "live-delivered-error";
    attachLiveChat(chatId, "local");
    setDraft(chatId, { text: "nouveau", images: [] });
    // Rust delivered both: their `user_sent` would take their entries.
    await runHeld(chatId, "local", say(chatId, "un"));
    await runHeld(chatId, "local", say(chatId, "deux"));
    send(chatId, [{ type: "error", chatId, message: ENDED }]);
    expect(liveChatState(chatId).items).toMatchObject([
      { kind: "user", text: "deux", held: true },
      { kind: "notice", text: ENDED, tone: "error" },
    ]);
    expect(getDraft(chatId).text).toBe("un\nnouveau");
    dropLiveChat(chatId);
    dropDraft(chatId);
  });

  it("stays « non envoyé » when the phone sent it, the PC's input untouched", async () => {
    const chatId = "live-delivered-phone";
    attachLiveChat(chatId, "local");
    setDraft(chatId, { text: "mon brouillon", images: [] });
    await runHeld(chatId, "local", say(chatId, "rappel"), "phone");
    send(chatId, [{ type: "error", chatId, message: ENDED }]);
    expect(liveChatState(chatId).items).toMatchObject([
      { kind: "user", text: "rappel", held: false, dropped: true },
      { kind: "notice", text: ENDED, tone: "error" },
    ]);
    expect(getDraft(chatId)).toEqual({ text: "mon brouillon", images: [] });
    dropLiveChat(chatId);
    dropDraft(chatId);
  });

  it("goes back once its chat ended untaken, nothing left waiting for the model", async () => {
    const chatId = "live-delivered-closed";
    attachLiveChat(chatId, "local");
    setDraft(chatId, { text: "nouveau", images: [] });
    await runHeld(chatId, "local", say(chatId, "un"));
    await runHeld(chatId, "local", say(chatId, "deux"));
    // The first went: its own message now, never given back.
    send(chatId, [{ type: "user_sent", chatId, text: "un", images: 0 }]);
    expect(waits.get(chatId)).toBe(true);
    send(chatId, [{ type: "closed", chatId }]);
    expect(users(chatId)).toMatchObject([{ text: "un" }]);
    expect(ids(chatId).some((id) => id.startsWith("held:"))).toBe(false);
    expect(getDraft(chatId).text).toBe("deux\nnouveau");
    // A switch or a relaunch no longer waits for it.
    expect(waits.get(chatId)).toBe(false);
    dropLiveChat(chatId);
    dropDraft(chatId);
  });

  it("goes back once Rust delivers it to a chat that ended meanwhile", async () => {
    const chatId = "live-delivered-late";
    attachLiveChat(chatId, "local");
    setDraft(chatId, { text: "nouveau", images: [] });
    holding.add("send");
    const done = runHeld(chatId, "local", say(chatId, "un"));
    send(chatId, [{ type: "closed", chatId }]);
    // Rust still holds it: its answer says whether it went.
    expect(getDraft(chatId).text).toBe("nouveau");
    for (const go of deliver) go();
    await done;
    expect(users(chatId)).toEqual([]);
    expect(getDraft(chatId).text).toBe("un\nnouveau");
    dropLiveChat(chatId);
    dropDraft(chatId);
  });

  it("is refused at once for a chat the page knows ended, nothing sent", () => {
    const chatId = "live-held-ended";
    attachLiveChat(chatId, "local");
    send(chatId, [{ type: "closed", chatId }]);
    setDraft(chatId, { text: "nouveau", images: [] });
    void runHeld(chatId, "local", say(chatId, "un"));
    // The model would start for nothing, the refusal minutes later.
    expect(commands).toEqual([]);
    expect(users(chatId)).toEqual([]);
    expect(liveChatState(chatId).items.at(-1)).toMatchObject({
      kind: "notice",
      text: ENDED,
      tone: "error",
    });
    expect(getDraft(chatId).text).toBe("un\nnouveau");
    dropLiveChat(chatId);
    dropDraft(chatId);
  });
});

describe("a command from outside the pane's input (runOrHold)", () => {
  beforeEach(() => {
    commands.length = 0;
  });
  afterEach(() => {
    holding.clear();
  });

  it("holds a local chat's message without waiting for its model", async () => {
    const chatId = "live-or-hold";
    attachLiveChat(chatId, "local");
    holding.add("send");
    // Resolves at once though Rust still holds it (the model starting).
    await runOrHold(chatId, "local", say(chatId, "rappel"), "phone");
    expect(commands).toEqual([say(chatId, "rappel")]);
    expect(liveChatState(chatId).items).toMatchObject([
      { kind: "user", text: "rappel", held: true },
    ]);
    dropLiveChat(chatId);
  });

  it("sends any other at once, nothing held", async () => {
    const chatId = "live-or-send";
    attachLiveChat(chatId, undefined);
    await runOrHold(chatId, undefined, say(chatId, "rappel"), "desktop");
    await runOrHold(
      chatId,
      "local",
      { type: "bash", chatId, id: "b1", command: "ls" },
      "phone",
    );
    expect(commands).toHaveLength(2);
    expect(liveChatState(chatId).items).toEqual([]);
    dropLiveChat(chatId);
  });
});

describe("a start the server refuses", () => {
  it("says it failed, the column closed on its error", async () => {
    vi.useFakeTimers();
    const chatId = "live-refused";
    refused.set("start", new Error("refusé"));
    attachLiveChat(chatId, undefined);
    expect(await startLiveChat(chatId, undefined, { cwd: "C:/p" })).toBe(false);
    vi.runOnlyPendingTimers();
    expect(liveChatState(chatId).closed).toEqual({ error: "Error: refusé" });
    refused.clear();
    dropLiveChat(chatId);
  });
});

describe("a chat another device asked for, out of sight", () => {
  it("starts at once, never again when its pane mounts or a phone opens it", async () => {
    commands.length = 0;
    const chatId = "live-out-of-sight";
    const start = { cwd: "C:/p", asleep: true };
    expect(await startChatOutOfSight(chatId, "local", start)).toBe(true);
    expect(commands).toEqual([
      expect.objectContaining({ type: "start", chatId, ...start }),
    ]);
    // Its pane mounting (`useChatSession`), then a phone's `chatOpen`.
    expect(attachLiveChat(chatId, "local")).toBe(false);
    expect(await startChatOutOfSight(chatId, "local", start)).toBe(true);
    expect(commands).toHaveLength(1);
    dropLiveChat(chatId);
  });
});

describe("a chat whose server stopped", () => {
  const exit = () => {
    for (const cb of [...exits]) cb("main");
  };

  it("resumes at once on its session, its column kept, the cut turn said", async () => {
    vi.useFakeTimers();
    const chatId = "live-crash";
    attachLiveChat(chatId, undefined);
    await startLiveChat(chatId, undefined, { cwd: "C:/p" });
    send(chatId, [{ type: "info", chatId, sessionId: "s1" }, first(chatId)]);
    commands.length = 0;
    exit();
    await vi.waitFor(() => expect(commands).toHaveLength(1));
    expect(commands[0]).toMatchObject({
      type: "start",
      chatId,
      cwd: "C:/p",
      resume: "s1",
      keep: true,
      cut: true,
    });
    const state = liveChatState(chatId);
    expect(state.closed).toBeNull();
    expect(state.working).toBe(false);
    expect(ids(chatId)).toEqual(["sent:u0"]);
    dropLiveChat(chatId);
  });

  it("waits for « Reprendre » when the server keeps stopping", async () => {
    vi.useFakeTimers();
    const chatId = "live-crash-loop";
    attachLiveChat(chatId, undefined);
    await startLiveChat(chatId, undefined, { cwd: "C:/p" });
    for (let i = 0; i < 4; i++) exit();
    vi.runOnlyPendingTimers();
    expect(liveChatState(chatId).closed).toEqual({
      error: "Le serveur du chat s'est arrêté",
    });
    dropLiveChat(chatId);
  });
});

describe("a remote chat (the other machine's)", () => {
  const exit = () => {
    for (const cb of [...exits]) cb("main");
  };
  const remoteExit = () => {
    for (const cb of [...remoteExits]) cb("main");
  };
  /** The link comes up or drops (`peer-state`). */
  const link = (connected: boolean) =>
    heard.get("peer-state")?.({ payload: { connected, state: null } });
  const working = (chatId: string): ChatEvent => ({
    type: "user_sent",
    chatId,
    text: "go",
    images: 0,
    uuid: "r0",
  });

  it("is not started again when this machine's server of the same account stops", async () => {
    vi.useFakeTimers();
    const chatId = "live-remote-local-exit";
    markRemote(chatId);
    attachLiveChat(chatId, undefined);
    await startLiveChat(chatId, undefined, { cwd: "/Users/me/p" });
    send(chatId, [{ type: "info", chatId, sessionId: "s1" }, first(chatId)]);
    commands.length = 0;
    exit();
    vi.runOnlyPendingTimers();
    await Promise.resolve();
    expect(commands).toEqual([]);
    expect(liveChatState(chatId).closed).toBeNull();
    expect(ids(chatId)).toEqual(["sent:u0"]);
    unmarkRemote(chatId);
    dropLiveChat(chatId);
  });

  it("still resumes a local chat of the same account on that exit", async () => {
    vi.useFakeTimers();
    const local = "live-local-beside-remote";
    const remote = "live-remote-beside-local";
    markRemote(remote);
    attachLiveChat(remote, undefined);
    attachLiveChat(local, undefined);
    await startLiveChat(local, undefined, { cwd: "C:/p" });
    send(local, [{ type: "info", chatId: local, sessionId: "s2" }]);
    commands.length = 0;
    exit();
    await vi.waitFor(() => expect(commands).toHaveLength(1));
    expect(commands[0]).toMatchObject({ type: "start", chatId: local });
    unmarkRemote(remote);
    dropLiveChat(local);
    dropLiveChat(remote);
  });

  it("ends when its own machine's server stops, and starts nothing", async () => {
    vi.useFakeTimers();
    const chatId = "live-remote-exit";
    markRemote(chatId);
    attachLiveChat(chatId, undefined);
    await startLiveChat(chatId, undefined, { cwd: "/Users/me/p" });
    send(chatId, [first(chatId)]);
    commands.length = 0;
    remoteExit();
    vi.runOnlyPendingTimers();
    expect(liveChatState(chatId).closed).toEqual({
      error: "Le serveur du chat s'est arrêté",
    });
    expect(commands).toEqual([]);
    unmarkRemote(chatId);
    dropLiveChat(chatId);
  });

  it("ends on the key its server was recorded under, not the caller's account", async () => {
    vi.useFakeTimers();
    const chatId = "live-remote-key";
    markRemote(chatId);
    serverKeys.set(chatId, "macAcc");
    attachLiveChat(chatId, "acc2");
    await startLiveChat(chatId, "acc2", { cwd: "/Users/me/p" });
    send(chatId, [first(chatId)]);
    for (const cb of [...remoteExits]) cb("acc2");
    vi.runOnlyPendingTimers();
    expect(liveChatState(chatId).closed).toBeNull();
    for (const cb of [...remoteExits]) cb("macAcc");
    vi.runOnlyPendingTimers();
    expect(liveChatState(chatId).closed).toEqual({
      error: "Le serveur du chat s'est arrêté",
    });
    serverKeys.delete(chatId);
    unmarkRemote(chatId);
    dropLiveChat(chatId);
  });

  it("leaves a local chat alone when the other machine's server stops", async () => {
    vi.useFakeTimers();
    const chatId = "live-local-remote-exit";
    attachLiveChat(chatId, undefined);
    await startLiveChat(chatId, undefined, { cwd: "C:/p" });
    send(chatId, [first(chatId)]);
    remoteExit();
    vi.runOnlyPendingTimers();
    expect(liveChatState(chatId).closed).toBeNull();
    dropLiveChat(chatId);
  });

  it("stops being busy when the link drops, and stays open", async () => {
    vi.useFakeTimers();
    const chatId = "live-remote-drop";
    markRemote(chatId);
    attachLiveChat(chatId, undefined);
    await startLiveChat(chatId, undefined, { cwd: "/Users/me/p" });
    link(true);
    send(chatId, [working(chatId)]);
    expect(liveChatState(chatId).working).toBe(true);
    link(false);
    expect(liveChatState(chatId).working).toBe(false);
    expect(liveChatState(chatId).closed).toBeNull();
    unmarkRemote(chatId);
    dropLiveChat(chatId);
  });

  it("is the only kind of chat a dropped link touches", async () => {
    vi.useFakeTimers();
    const chatId = "live-local-link-drop";
    attachLiveChat(chatId, undefined);
    await startLiveChat(chatId, undefined, { cwd: "C:/p" });
    link(true);
    send(chatId, [working(chatId)]);
    link(false);
    expect(liveChatState(chatId).working).toBe(true);
    dropLiveChat(chatId);
  });
});

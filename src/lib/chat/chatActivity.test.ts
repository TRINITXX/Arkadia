import { describe, expect, it } from "vitest";
import { IDLE_CHAT, nextActivity } from "@/lib/chat/chatEvents";
import type { ChatEvent } from "@/lib/chat/chatProtocol";
import {
  antigravityChatForCommand,
  chatBusyReason,
  chatForCommand,
  chatLabelOf,
  chatTitle,
  chatTurnHolds,
  localChatForCommand,
  opensChat,
  paneChatTitle,
  restoredChat,
  restoredLaunch,
  terminalBlockReason,
  terminalBusyReason,
} from "@/lib/chat/usePaneChats";

const sdk = (type: string, extra: Record<string, unknown> = {}): ChatEvent => ({
  type: "sdk",
  chatId: "c",
  message: { type, ...extra },
});

describe("nextActivity", () => {
  it("is busy from the prompt to the turn's end, waiting while Claude asks", () => {
    const steps: ChatEvent[] = [
      { type: "user_sent", chatId: "c", text: "x", images: 0 },
      sdk("stream_event"),
      {
        type: "permission",
        chatId: "c",
        requestId: "r",
        toolName: "Bash",
        input: {},
        toolUseId: "t",
      },
      { type: "permission_resolved", chatId: "c", requestId: "r" },
      sdk("result"),
    ];
    const seen = [];
    let a = IDLE_CHAT;
    for (const e of steps) {
      a = nextActivity(a, e);
      seen.push(chatTitle(a, "x").charAt(0));
    }
    expect(seen).toEqual(["·", "·", "✳", "·", "✳"]);
  });

  it("stays busy while background tasks run after the turn", () => {
    let a = nextActivity(
      IDLE_CHAT,
      sdk("system", { subtype: "task_started", task_id: "t1" }),
    );
    a = nextActivity(a, sdk("result"));
    expect(chatTitle(a, "x").charAt(0)).toBe("·");
    a = nextActivity(
      a,
      sdk("system", { subtype: "task_notification", task_id: "t1" }),
    );
    expect(chatTitle(a, "x").charAt(0)).toBe("✳");
  });

  it("keeps a request still open when the turn ends", () => {
    let a = nextActivity(IDLE_CHAT, {
      type: "permission",
      chatId: "c",
      requestId: "r",
      toolName: "Bash",
      input: {},
      toolUseId: "t",
    });
    a = nextActivity(a, sdk("result"));
    expect(a.pending).toBe(1);
  });

  it("ignores a subagent's own messages and starts over on a reattach", () => {
    const busy = nextActivity(IDLE_CHAT, sdk("assistant"));
    expect(nextActivity(busy, sdk("result", { parent_tool_use_id: "t" }))).toBe(
      busy,
    );
    expect(nextActivity(busy, { type: "attached", chatId: "c" })).toEqual(
      IDLE_CHAT,
    );
  });
});

describe("background tasks", () => {
  const started = (id: string, extra: Record<string, unknown> = {}) =>
    sdk("system", { subtype: "task_started", task_id: id, ...extra });

  it("leaves Claude waiting behind a shell, as the terminal does", () => {
    let a = nextActivity(IDLE_CHAT, started("s1", { task_type: "local_bash" }));
    a = nextActivity(a, sdk("result"));
    expect(chatTitle(a, "x").charAt(0)).toBe("✳");
    expect(chatBusyReason(a, false)).toMatch(/fond/);
  });

  it("counts no ambient task, and takes the whole live list as it comes", () => {
    let a = nextActivity(IDLE_CHAT, started("w", { ambient: true }));
    expect(a).toEqual(IDLE_CHAT);
    a = nextActivity(a, started("lost"));
    a = nextActivity(
      a,
      sdk("system", {
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "b1", task_type: "local_bash" }],
      }),
    );
    expect(a.tasks).toEqual([]);
    expect(a.shells).toEqual(["b1"]);
  });
});

describe("nextActivity on the user's `!` commands", () => {
  it("counts a command until Claude Code wrote its entries", () => {
    const running = nextActivity(IDLE_CHAT, {
      type: "bash",
      chatId: "c",
      id: "b1",
      command: "pnpm test",
      state: "running",
    });
    expect(running.bangs).toEqual(["b1"]);
    // A message sent meanwhile waits in the server: no turn yet.
    const held = nextActivity(running, {
      type: "user_sent",
      chatId: "c",
      text: "x",
      images: 0,
      uuid: "m",
    });
    expect(held.busy).toBe(false);
    const ended = nextActivity(held, {
      type: "bash",
      chatId: "c",
      id: "b1",
      command: "pnpm test",
      state: "done",
    });
    // Until the server says its entries written: it alone judges.
    expect(ended.bangs).toEqual(["b1"]);
    const written = nextActivity(ended, {
      type: "bash_written",
      chatId: "c",
      id: "b1",
    });
    expect(written.bangs).toEqual([]);
    expect(chatBusyReason(ended, false)).toMatch(/commande ! tourne/);
    expect(chatBusyReason(written, false)).toBeNull();
  });

  it("is busy once Claude Code takes what waited behind a command, never for its entries", () => {
    const start: ChatEvent = {
      type: "bash",
      chatId: "c",
      id: "b1",
      command: "pnpm build",
      state: "running",
    };
    const held = nextActivity(nextActivity(IDLE_CHAT, start), {
      type: "user_sent",
      chatId: "c",
      text: "/compact",
      images: 0,
      uuid: "c1",
    });
    expect(held.busy).toBe(false);
    // A `!` entry taken: its result is swallowed, `busy` would stick.
    const entry = nextActivity(
      held,
      sdk("command_lifecycle", { command_uuid: "e1", state: "started" }),
    );
    expect(entry.busy).toBe(false);
    const taken = nextActivity(
      entry,
      sdk("command_lifecycle", { command_uuid: "c1", state: "started" }),
    );
    expect(taken).toMatchObject({ busy: true, held: [] });
    expect(chatBusyReason({ ...taken, bangs: [] }, false)).toMatch(/travaille/);
  });

  it("counts nothing of a command whose chat ended before it", () => {
    const closed = nextActivity(
      nextActivity(IDLE_CHAT, {
        type: "bash",
        chatId: "c",
        id: "b1",
        command: "sleep 9",
        state: "running",
      }),
      { type: "closed", chatId: "c", error: "gone" },
    );
    // Its end arrives after the `closed`: no entries to wait for.
    const late = nextActivity(closed, {
      type: "bash",
      chatId: "c",
      id: "b1",
      command: "sleep 9",
      state: "done",
    });
    expect(late.bangs).toEqual([]);
  });
});

describe("chatBusyReason", () => {
  it("lets a chat go to the terminal only at rest, and not mid-replay", () => {
    expect(chatBusyReason(IDLE_CHAT, false)).toBeNull();
    expect(chatBusyReason(IDLE_CHAT, true)).toMatch(/recharge/);
    expect(chatBusyReason({ ...IDLE_CHAT, busy: true }, false)).toMatch(
      /travaille/,
    );
    expect(chatBusyReason({ ...IDLE_CHAT, pending: 1 }, false)).toMatch(
      /Réponds/,
    );
  });

  it("keeps a chat whose message waits for the local model, as for a turn", () => {
    expect(chatBusyReason({ ...IDLE_CHAT, waitsForModel: true }, false)).toBe(
      "Un message attend le modèle local : bascule à la fin de son tour (Échap l'annule)",
    );
    expect(
      chatBusyReason({ ...IDLE_CHAT, waitsForModel: false }, false),
    ).toBeNull();
    // Claude at work says so first: the wait is no turn of its own.
    expect(
      chatBusyReason({ ...IDLE_CHAT, busy: true, waitsForModel: true }, false),
    ).toMatch(/travaille/);
  });
});

describe("terminalBlockReason", () => {
  it("keeps a chat in the chat after a /rewind until a message goes past it", () => {
    const info = (
      rewind: { before: string; at: string } | null,
    ): ChatEvent => ({
      type: "info",
      chatId: "c",
      rewind,
    });
    const cut = nextActivity(IDLE_CHAT, info({ before: "m2", at: "a1" }));
    expect(terminalBlockReason(cut)).toMatch(/Envoie d'abord un message/);
    // A rewind is no turn: the switch's other guards still let it go.
    expect(chatBusyReason(cut, false)).toBeNull();
    // An info saying nothing of the cut leaves it.
    expect(nextActivity(cut, { type: "info", chatId: "c", title: "t" })).toBe(
      cut,
    );
    expect(terminalBlockReason(nextActivity(cut, info(null)))).toBeNull();
    // Its Claude Code ended: nothing replays the cut, so it stays.
    const ended = nextActivity(
      { ...cut, busy: true },
      { type: "closed", chatId: "c" },
    );
    expect(ended).toEqual({ ...IDLE_CHAT, rewound: true });
    // A reattach replays the start's info: the cut comes back with it.
    expect(
      terminalBlockReason(
        nextActivity(
          nextActivity(cut, { type: "attached", chatId: "c" }),
          info({ before: "m2", at: "a1" }),
        ),
      ),
    ).not.toBeNull();
  });
});

describe("chatTurnHolds", () => {
  it("holds a limit's move for the turn or a question, never for tasks behind", () => {
    expect(chatTurnHolds({ ...IDLE_CHAT, busy: true }, false)).toBe(true);
    expect(chatTurnHolds({ ...IDLE_CHAT, pending: 1 }, false)).toBe(true);
    expect(chatTurnHolds(IDLE_CHAT, true)).toBe(true);
    expect(
      chatTurnHolds(
        { ...IDLE_CHAT, tasks: ["w1"], shells: ["b1"], bangs: ["x"] },
        false,
      ),
    ).toBe(false);
  });

  it("holds a limit's move for a message waiting for the local model", () => {
    expect(chatTurnHolds({ ...IDLE_CHAT, waitsForModel: true }, false)).toBe(
      true,
    );
    expect(chatTurnHolds({ ...IDLE_CHAT, waitsForModel: false }, false)).toBe(
      false,
    );
  });
});

describe("chatLabelOf", () => {
  it("reads back the label of a chat title, and only of one", () => {
    expect(chatLabelOf(chatTitle(IDLE_CHAT, "Refonte"))).toBe("Refonte");
    expect(chatLabelOf("C:/Users/x")).toBeNull();
  });
});

describe("terminalBusyReason", () => {
  const waiting = { kind: "waiting" as const, session_id: "s" };
  it("lets only a Claude resting at its plain prompt leave for the chat", () => {
    expect(terminalBusyReason(waiting, true)).toBeNull();
    expect(terminalBusyReason({ kind: "busy" }, true)).toMatch(/travaille/);
    expect(
      terminalBusyReason({ ...waiting, shellRunning: true }, true),
    ).toMatch(/fond/);
    // A menu on screen (question, plan, permission): /exit's Enter would answer it.
    expect(terminalBusyReason(waiting, false)).toMatch(/Réponds/);
  });
});

describe("chatForCommand", () => {
  it("opens Claude's toolbar commands as a chat, and only those", () => {
    expect(chatForCommand("ccd", "C:/p")).toEqual({ cwd: "C:/p" });
    expect(chatForCommand("ccdr", "C:/p")).toEqual({
      cwd: "C:/p",
      continue: true,
    });
    expect(
      chatForCommand(
        "ccd --resume 0f3a2b1c-1111-2222-3333-444455556666",
        "C:/p",
      ),
    ).toEqual({ cwd: "C:/p", resume: "0f3a2b1c-1111-2222-3333-444455556666" });
    expect(chatForCommand("npm run dev", "C:/p")).toBeNull();
    expect(chatForCommand("ccu", "C:/p")).toBeNull();
  });

  it("opens Antigravity's `agy` toolbar command as a chat, leaving subcommands in the terminal", () => {
    expect(antigravityChatForCommand("agy", "C:/p")).toEqual({ cwd: "C:/p" });
    expect(antigravityChatForCommand("agy --continue", "C:/p")).toEqual({
      cwd: "C:/p",
      continue: true,
    });
    expect(
      antigravityChatForCommand(
        "agy --resume 0f3a2b1c-1111-2222-3333-444455556666",
        "C:/p",
      ),
    ).toEqual({ cwd: "C:/p", resume: "0f3a2b1c-1111-2222-3333-444455556666" });
    expect(antigravityChatForCommand("agy usage", "C:/p")).toBeNull();
    expect(antigravityChatForCommand("agy update", "C:/p")).toBeNull();
    expect(antigravityChatForCommand("ccd", "C:/p")).toBeNull();
  });

  it("opens local Qwen aliases as a chat on the local model", () => {
    expect(localChatForCommand("qwen", "C:/p")).toEqual({ cwd: "C:/p" });
    expect(localChatForCommand("qwenr", "C:/p")).toEqual({
      cwd: "C:/p",
      continue: true,
    });
    expect(localChatForCommand("ccl -c", "C:/p")).toEqual({
      cwd: "C:/p",
      continue: true,
    });
    expect(
      localChatForCommand(
        "qwen --resume 0f3a2b1c-1111-2222-3333-444455556666",
        "C:/p",
      ),
    ).toEqual({ cwd: "C:/p", resume: "0f3a2b1c-1111-2222-3333-444455556666" });
    expect(localChatForCommand("ccd", "C:/p")).toBeNull();
  });

  // A new tab of a chat command starts its chat at once, shell asleep.
  it("tells a chat command from a shell command", () => {
    for (const command of ["ccd", "ccdr", "agy", "qwen", "cclr"])
      expect(opensChat(command)).toBe(true);
    for (const command of ["npm run dev", "agy usage", "ccu"])
      expect(opensChat(command)).toBe(false);
  });
});

describe("restoredChat", () => {
  it("reopens a chat on its own session only, never a pane map's", () => {
    const resume = "0f3a2b1c-1111-2222-3333-444455556666";
    expect(restoredChat({ cwd: "C:/p", resume })).toEqual({
      cwd: "C:/p",
      resume,
    });
    expect(restoredChat({ cwd: "C:/p", continue: true })).toEqual({
      cwd: "C:/p",
      continue: true,
    });
    // After /clear: no session of its own, a fresh chat.
    expect(restoredChat({ cwd: "C:/p" })).toEqual({ cwd: "C:/p" });
    // Opened asleep and never typed in: asleep again, nothing started.
    expect(restoredChat({ cwd: "C:/p", asleep: true })).toEqual({
      cwd: "C:/p",
      asleep: true,
    });
    // Woken, it has a session: it goes on with it.
    expect(restoredChat({ cwd: "C:/p", resume, asleep: true })).toEqual({
      cwd: "C:/p",
      resume,
    });
  });

  it("keeps its input's lock, on its session or asleep", () => {
    const resume = "0f3a2b1c-1111-2222-3333-444455556666";
    expect(restoredChat({ cwd: "C:/p", resume, keepAccount: "b" })).toEqual({
      cwd: "C:/p",
      resume,
      keepAccount: "b",
    });
    const taken = new Set([resume]);
    expect(
      restoredLaunch({ cwd: "C:/p", resume, keepAccount: "b" }, null, taken),
    ).toEqual({ chat: { cwd: "C:/p", asleep: true, keepAccount: "b" } });
  });
});

describe("restoredLaunch", () => {
  it("never reopens one session twice in a restore", () => {
    const x = "0f3a2b1c-1111-2222-3333-444455556666";
    const taken = new Set<string>();
    // A terminal on X, then a chat on X (two snapshots merged): the chat
    // reopens asleep, off X, with its draft.
    expect(restoredLaunch(undefined, x, taken)).toEqual({
      init: `ccd --resume ${x}`,
    });
    expect(restoredLaunch({ cwd: "C:/p", resume: x }, null, taken)).toEqual({
      chat: { cwd: "C:/p", asleep: true },
    });
    // And a chat first leaves the terminal a bare shell.
    const first = new Set<string>();
    expect(restoredLaunch({ cwd: "C:/p", resume: x }, null, first)).toEqual({
      chat: { cwd: "C:/p", resume: x },
    });
    expect(restoredLaunch(undefined, x, first)).toEqual({});
    // Without a session, nothing to collide on: a fresh Claude each time.
    expect(restoredLaunch(undefined, null, first)).toEqual({ init: "ccd" });
    expect(restoredLaunch({ cwd: "C:/p" }, null, first)).toEqual({
      chat: { cwd: "C:/p" },
    });
  });
});

describe("a chat pane's title", () => {
  it("has no badge while the chat was never started", () => {
    expect(paneChatTitle({ cwd: "C:/p", asleep: true }, IDLE_CHAT, "p")).toBe(
      "p",
    );
    expect(paneChatTitle({ cwd: "C:/p" }, IDLE_CHAT, "p")).toBe(
      chatTitle(IDLE_CHAT, "p"),
    );
  });
});

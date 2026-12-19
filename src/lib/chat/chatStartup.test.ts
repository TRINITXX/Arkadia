import { describe, expect, it } from "vitest";
import { startupPhase, welcomeRows } from "@/lib/chat/chatStartup";
import { EMPTY_CHAT, reduceChat } from "@/lib/chat/chatState";

describe("an empty chat column", () => {
  it("says Claude starts, then welcomes a new chat", () => {
    expect(startupPhase(EMPTY_CHAT, false)).toBe("starting");
    const booted = { ...EMPTY_CHAT, context: { percentage: 0 } };
    expect(startupPhase(booted, false)).toBe("welcome");
    expect(
      startupPhase(
        { ...booted, items: [{ kind: "user", id: "u", text: "a", images: 0 }] },
        false,
      ),
    ).toBeNull();
  });

  it("says a resumed conversation loads until its past is in", () => {
    expect(startupPhase(EMPTY_CHAT, true)).toBe("resuming");
    expect(startupPhase({ ...EMPTY_CHAT, historyLoaded: true }, true)).toBe(
      "starting",
    );
    expect(startupPhase({ ...EMPTY_CHAT, closed: {} }, true)).toBeNull();
    // `continue` with no session in the folder: an empty past, the welcome.
    expect(
      startupPhase(
        { ...EMPTY_CHAT, historyLoaded: true, context: { percentage: 0 } },
        true,
      ),
    ).toBe("welcome");
  });

  it("stops saying it resumes once a rewind before the first message starts anew", () => {
    // The pane still holds the rewound session (`chat.resume`), and the
    // relaunch has no past to send: only the server's reset ends the wait.
    const attached = reduceChat(
      EMPTY_CHAT,
      { type: "attached", chatId: "c" },
      0,
    );
    expect(startupPhase(attached, true)).toBe("resuming");
    const anew = reduceChat(
      attached,
      {
        type: "sdk",
        chatId: "c",
        message: { type: "conversation_reset", uuid: "r1" },
      },
      1,
    );
    expect(startupPhase(anew, true)).toBeNull();
    expect(anew.sessionId).toBeNull();
  });

  it("welcomes a chat opened asleep: no Claude Code, its sessions shown", () => {
    expect(startupPhase({ ...EMPTY_CHAT, asleep: true }, false)).toBe(
      "welcome",
    );
    // Woken by a letter, Claude Code booting: still its sessions, not
    // « Claude démarre… ».
    expect(startupPhase(EMPTY_CHAT, false, true)).toBe("welcome");
  });

  it("offers the folder's 5 latest sessions, branch left out, its search finding older ones", () => {
    const now = Date.parse("2026-11-02T12:00:00");
    const sessions = Array.from({ length: 7 }, (_, i) => ({
      sessionId: `s${i}`,
      title: `Session ${i}`,
      lastModified: now - i * 3_600_000,
      gitBranch: "main",
    }));
    const rows = welcomeRows(sessions, "", now);
    expect(rows.map((r) => r.id)).toEqual(["s0", "s1", "s2", "s3", "s4"]);
    expect(rows.some((r) => r.meta.includes("main"))).toBe(false);
    expect(welcomeRows(sessions, "Session 6", now).map((r) => r.id)).toEqual([
      "s6",
    ]);
  });

  it("lists them all on the desktop, which scrolls", () => {
    const now = Date.parse("2026-12-06T12:00:00");
    const sessions = Array.from({ length: 8 }, (_, i) => ({
      sessionId: `s${i}`,
      title: `Session ${i}`,
      lastModified: now - i * 3_600_000,
    }));
    expect(welcomeRows(sessions, "", now, Infinity)).toHaveLength(8);
  });
});

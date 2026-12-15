import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getFrame } from "@/lib/frameStore";
import { clearPromptChunks } from "@/lib/promptClear";
import { isPromptField, promptFieldText } from "@/lib/terminalChrome";
import { setVoiceTransport, waitForPrompt } from "@/lib/useHiddenVoice";
import {
  frameOf,
  installMacVoice,
  macVoiceTransport,
  voiceKeysOf,
  type MacVoiceScreen,
} from "@/client/macVoice";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(() => Promise.resolve()),
}));

const PANE = "mac-voice-1a";
/** A hidden Claude Code just started: no frame yet. */
const FRESH = "mac-voice-2b";

/** A screen as the shell sends it, one run per row unless dim words follow. */
function screen(
  version: number,
  rows: string[],
  dim: Record<number, string> = {},
): MacVoiceScreen {
  return {
    version,
    rows: rows.length,
    cols: 160,
    lines: rows.map((text, r) =>
      dim[r] !== undefined
        ? [
            { text, dim: false },
            { text: dim[r], dim: true },
          ]
        : [{ text, dim: false }],
    ),
  };
}

/** The folder-trust question as the Mac's PTY showed it (v2.1.332). */
const TRUST = [
  " Quick safety check: Is this a project you created or one you trust?",
  " Security guide",
  " ❯ No, exit",
  "   Yes, I trust this folder",
  " Enter to confirm · Esc to cancel",
];

describe("voiceKeysOf", () => {
  it("names every key useHiddenVoice sends", () => {
    expect(voiceKeysOf([0x20, 0x20, 0x20, 0x20, 0x20])).toEqual(
      Array(5).fill("space"),
    );
    expect(voiceKeysOf([0x0d])).toEqual(["enter"]);
    expect(voiceKeysOf([0x1b, 0x5b, 0x42])).toEqual(["down"]);
    expect(voiceKeysOf([0x1b])).toEqual(["esc"]);
    for (const chunk of clearPromptChunks()) {
      const keys = voiceKeysOf(chunk);
      expect(keys.length).toBe(chunk.length);
      expect(new Set(keys)).toEqual(
        new Set(keys.filter((k) => /^(lineEnd|killAfter|killBefore)$/.test(k))),
      );
    }
  });

  it("refuses any other byte and long bursts", () => {
    expect(() => voiceKeysOf([0x03])).toThrow();
    expect(() => voiceKeysOf([0x61])).toThrow();
    expect(() => voiceKeysOf([0x1b, 0x5b, 0x41])).toThrow();
    expect(() => voiceKeysOf([])).toThrow();
    expect(() => voiceKeysOf(Array(17).fill(0x20))).toThrow();
  });
});

describe("frameOf", () => {
  it("gives terminalChrome the field and its dim words", () => {
    const frame = frameOf(
      PANE,
      screen(2, ["────", "❯ bonjour ", "────"], { 1: "à tous" }),
    );
    expect(isPromptField(frame)).toBe(true);
    expect(promptFieldText(frame)).toBe("bonjour");
    expect(promptFieldText(frame, { dim: true })).toBe("bonjour à tous");
  });
});

describe("macVoiceTransport", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("polls the screen only while watched, and publishes changes", async () => {
    let version = 1;
    const call = vi.fn((cmd: string, args?: Record<string, unknown>) =>
      Promise.resolve(
        cmd === "mac_voice_screen" && args?.since !== version
          ? screen(version, ["────", "❯ ", "────"])
          : null,
      ),
    );
    const transport = macVoiceTransport(call as never);
    const release = transport.show(PANE);
    await vi.advanceTimersByTimeAsync(0);
    const first = getFrame(PANE);
    expect(isPromptField(first)).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    // Unchanged: no new frame.
    expect(getFrame(PANE)).toBe(first);
    version = 2;
    await vi.advanceTimersByTimeAsync(60);
    expect(getFrame(PANE)).not.toBe(first);
    release();
    const polls = call.mock.calls.length;
    await vi.advanceTimersByTimeAsync(500);
    expect(call.mock.calls.length).toBe(polls);
  });

  it("answers the trust question with named keys", async () => {
    const sent: unknown[] = [];
    let rows = TRUST;
    let version = 1;
    const call = vi.fn((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "mac_voice_keys") sent.push(args?.keys);
      if (cmd === "mac_voice_screen" && args?.since !== version) {
        return Promise.resolve(screen(version, rows));
      }
      return Promise.resolve(null);
    });
    const transport = macVoiceTransport(call as never);
    setVoiceTransport(transport);
    // What waitForPrompt's caller holds (`readyPane`).
    const release = transport.show(FRESH);
    const ready = waitForPrompt(FRESH);
    await vi.advanceTimersByTimeAsync(800);
    expect(sent).toEqual([["down"]]);
    rows = TRUST.map((r) =>
      r.replace("❯ No", "  No").replace("  Yes", "❯ Yes"),
    );
    version = 2;
    await vi.advanceTimersByTimeAsync(2000);
    expect(sent).toEqual([["down"], ["enter"]]);
    rows = ["────", "❯ ", "────"];
    version = 3;
    await vi.advanceTimersByTimeAsync(100);
    await expect(ready).resolves.toBe(true);
    release();
  });
});

describe("installMacVoice", () => {
  it("swaps the transport in the Mac shell only", () => {
    expect(installMacVoice({})).toBe(false);
    expect(installMacVoice({ __ARKADIA_MAC_SHELL__: { version: 1 } })).toBe(
      true,
    );
  });
});

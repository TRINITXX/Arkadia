import { beforeEach, describe, expect, it, vi } from "vitest";
import { publishFrame } from "@/lib/frameStore";
import { paneInvoke } from "@/lib/paneTransport";
import {
  charBeforeCursor,
  dictationInsert,
  dictationLabel,
  isPlainSpace,
  spaceStep,
  typedChunks,
  typeIntoPane,
} from "@/lib/remoteDictation";
import type { CellRun, RenderPayload } from "@/types";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(() => Promise.resolve()),
}));
vi.mock("@/lib/paneTransport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/paneTransport")>()),
  paneInvoke: vi.fn(() => Promise.resolve()),
}));

const press = (over: Partial<Parameters<typeof spaceStep>[0]> = {}) =>
  spaceStep({
    active: true,
    plainSpace: true,
    repeat: true,
    promptField: true,
    holding: false,
    ...over,
  });

describe("spaceStep", () => {
  it("keeps a held space on Claude Code's field from pc1, on the Mac", () => {
    expect(press()).toBe("start");
    expect(press({ holding: true })).toBe("swallow");
    // Over a shell, or a dialog: pc1 gets its spaces.
    expect(press({ promptField: false })).toBe("pass");
    expect(press({ promptField: false, holding: true })).toBe("swallow");
  });

  it("lets a tap, other keys and a pane of this machine type as usual", () => {
    expect(press({ repeat: false })).toBe("pass");
    expect(press({ plainSpace: false })).toBe("pass");
    expect(press({ active: false })).toBe("pass");
    expect(press({ active: false, holding: true })).toBe("pass");
  });
});

describe("isPlainSpace", () => {
  const key = {
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    shiftKey: false,
  };
  it("is the bare space bar", () => {
    expect(isPlainSpace({ ...key, key: " " })).toBe(true);
    expect(isPlainSpace({ ...key, key: " ", ctrlKey: true })).toBe(false);
    expect(isPlainSpace({ ...key, key: " ", metaKey: true })).toBe(false);
    expect(isPlainSpace({ ...key, key: " ", shiftKey: true })).toBe(false);
    expect(isPlainSpace({ ...key, key: "a" })).toBe(false);
  });
});

describe("dictationInsert", () => {
  it("never sends the prompt and keeps words apart", () => {
    expect(dictationInsert("ouvre\nle plan\r", " ")).toBe("ouvre le plan");
    expect(dictationInsert("le plan", "s")).toBe(" le plan");
    expect(dictationInsert("le plan", " ")).toBe("le plan");
    expect(dictationInsert("le plan", null)).toBe("le plan");
  });
});

function run(text: string): CellRun {
  return {
    text,
    fg: { kind: "default" },
    bg: { kind: "default" },
    bold: false,
    italic: false,
    underline_style: 0,
    inverse: false,
  };
}

/** Claude Code's input box with `field` after the cursor's prompt sign. */
function show(paneId: string, rows: string[], cursorCol = 0): void {
  const frame: RenderPayload = {
    session_id: paneId,
    cols: 80,
    rows: rows.length,
    cursor_row: 1,
    cursor_col: cursorCol,
    cursor_visible: true,
    title: "",
    lines: rows.map((t) => [run(t)]),
    scroll_offset: 0,
    scroll_max: 0,
    mouse_protocol: 0,
    mouse_sgr: false,
    bracketed_paste: false,
  };
  publishFrame(frame);
}

const PROMPT = ["────────", "❯ relis", "────────"];

describe("charBeforeCursor", () => {
  it("reads the cell left of the cursor, not the field's end", () => {
    const frame = (row: string, col: number) =>
      ({
        cursor_row: 0,
        cursor_col: col,
        lines: [[{ text: row }]],
      }) as unknown as RenderPayload;
    expect(charBeforeCursor(frame("❯ relis le plan", 7))).toBe("s");
    expect(charBeforeCursor(frame("❯ relis ", 8))).toBe(" ");
    expect(charBeforeCursor(frame("❯ ", 0))).toBeNull();
    expect(charBeforeCursor(null)).toBeNull();
  });
});

describe("typedChunks", () => {
  it("cuts in small writes without splitting a character", () => {
    const text = "é".repeat(40) + "a";
    const chunks = typedChunks(text);
    expect(chunks.every((c) => c.length <= 32)).toBe(true);
    expect(new TextDecoder().decode(new Uint8Array(chunks.flat()))).toBe(text);
    for (const c of chunks) {
      expect(
        new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(c)),
      ).toBeTruthy();
    }
    expect(typedChunks("")).toEqual([]);
  });
});

describe("typeIntoPane", () => {
  beforeEach(() => vi.mocked(paneInvoke).mockClear());

  it("types the text into the pane through its input command", async () => {
    show("p1", PROMPT, 7);
    await typeIntoPane("p1", "le plan\n");
    expect(paneInvoke).toHaveBeenCalledTimes(1);
    expect(paneInvoke).toHaveBeenCalledWith("p1", "send_input", {
      sessionId: "p1",
      bytes: Array.from(new TextEncoder().encode(" le plan")),
    });
  });

  it("writes a long dictation in several small writes, in order", async () => {
    show("p2", PROMPT, 2);
    const text = "mot ".repeat(30).trim();
    await typeIntoPane("p2", text);
    const sent = vi
      .mocked(paneInvoke)
      .mock.calls.flatMap((c) => (c[2] as { bytes: number[] }).bytes);
    expect(vi.mocked(paneInvoke).mock.calls.length).toBeGreaterThan(1);
    expect(new TextDecoder().decode(new Uint8Array(sent))).toBe(text);
  });

  it("types nothing once the prompt field is gone", async () => {
    show("p3", ["Do you want to proceed?", " ❯ 1. Yes", "   2. No"]);
    await expect(typeIntoPane("p3", "oui")).rejects.toThrow(/oui/);
    expect(paneInvoke).not.toHaveBeenCalled();
  });
});

describe("dictationLabel", () => {
  it("says what the Mac's microphone does, in French", () => {
    expect(dictationLabel("idle", "", "mac")).toBeNull();
    expect(dictationLabel("starting", "", "mac")).toBe(
      "Micro du Mac : démarrage…",
    );
    expect(dictationLabel("listening", "", "mac")).toBe(
      "Micro du Mac : parlez",
    );
    expect(dictationLabel("listening", "bonjour", "mac")).toBe(
      "Micro du Mac : bonjour",
    );
    expect(dictationLabel("transcribing", "x", "mac")).toBe(
      "Micro du Mac : transcription…",
    );
  });

  it("names pc1's microphone on a Mac pane shown on pc1", () => {
    expect(dictationLabel("idle", "", "pc1")).toBeNull();
    expect(dictationLabel("listening", "", "pc1")).toBe(
      "Micro de pc1 : parlez",
    );
    expect(dictationLabel("listening", "bonjour", "pc1")).toBe(
      "Micro de pc1 : bonjour",
    );
  });
});

import { describe, expect, it } from "vitest";
import type { RenderPayload } from "@/types";
import {
  charBeforeCursor,
  dictationInsert,
  dictationLabel,
  isPlainSpace,
  spaceStep,
  typedChunks,
} from "@/client/useMacTerminalDictation";

const press = (over: Partial<Parameters<typeof spaceStep>[0]> = {}) =>
  spaceStep({
    inShell: true,
    plainSpace: true,
    repeat: true,
    promptField: true,
    holding: false,
    ...over,
  });

describe("spaceStep", () => {
  it("keeps a held space on Claude Code's field from pc1, in the shell", () => {
    expect(press()).toBe("start");
    expect(press({ holding: true })).toBe("swallow");
    // Over a shell, or a dialog: pc1 gets its spaces.
    expect(press({ promptField: false })).toBe("pass");
    expect(press({ promptField: false, holding: true })).toBe("swallow");
  });

  it("lets a tap, other keys and Safari type as usual", () => {
    expect(press({ repeat: false })).toBe("pass");
    expect(press({ plainSpace: false })).toBe("pass");
    expect(press({ inShell: false })).toBe("pass");
    expect(press({ inShell: false, holding: true })).toBe("pass");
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

describe("charBeforeCursor", () => {
  const frame = (row: string, col: number) =>
    ({
      cursor_row: 0,
      cursor_col: col,
      lines: [[{ text: row }]],
    }) as unknown as RenderPayload;
  it("reads the cell left of the cursor, not the field's end", () => {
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

describe("dictationLabel", () => {
  it("says what the Mac's microphone does, in French", () => {
    expect(dictationLabel("idle", "")).toBeNull();
    expect(dictationLabel("listening", "")).toBe("Micro du Mac : parlez");
    expect(dictationLabel("listening", "bonjour")).toBe(
      "Micro du Mac : bonjour",
    );
    expect(dictationLabel("transcribing", "x")).toBe(
      "Micro du Mac : transcription…",
    );
  });
});

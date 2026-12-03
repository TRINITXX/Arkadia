import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CellRun, RenderPayload } from "@/types";
import {
  forgetDictationPane,
  MAX_MUTE_MS,
  noteDictationFrame,
  RENEW_MS,
  resetDictationMute,
} from "./dictationMute";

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

/**
 * Pane `id`'s Claude Code input box with `status` right-aligned above it, or
 * a redraw without the input line when `prompt` is false.
 */
function frame(id: string, status: string, prompt = true): RenderPayload {
  const rows = [
    status.padStart(80),
    "────────",
    prompt ? "❯ hello" : "",
    "────────",
  ];
  return {
    session_id: id,
    cols: 80,
    rows: rows.length,
    cursor_row: 0,
    cursor_col: 0,
    cursor_visible: true,
    title: "",
    lines: rows.map((t) => [run(t)]),
    scroll_offset: 0,
    scroll_max: 0,
    mouse_protocol: 0,
    mouse_sgr: false,
    bracketed_paste: false,
  };
}

describe("dictationMute", () => {
  let told: boolean[];

  beforeEach(() => {
    vi.useFakeTimers();
    told = [];
    resetDictationMute((muted) => told.push(muted));
  });
  afterEach(() => {
    resetDictationMute();
    vi.useRealTimers();
  });

  it("mutes from the warm-up to the end of the transcription, once each way", () => {
    noteDictationFrame(frame("a", ""));
    noteDictationFrame(frame("a", "keep holding…"));
    noteDictationFrame(frame("a", "listening…"));
    noteDictationFrame(frame("a", "Voice: processing…"));
    noteDictationFrame(frame("a", ""));
    expect(told).toEqual([false, true, false]);
  });

  it("keeps Chrome muted until every dictating pane is done", () => {
    noteDictationFrame(frame("a", "listening…"));
    noteDictationFrame(frame("b", "listening…"));
    noteDictationFrame(frame("a", ""));
    expect(told).toEqual([true]);
    noteDictationFrame(frame("b", ""));
    expect(told).toEqual([true, false]);
  });

  it("ignores a frame without the input line, gives the sound back when the pane closes", () => {
    noteDictationFrame(frame("a", "listening…"));
    noteDictationFrame(frame("a", "", false));
    expect(told).toEqual([true]);
    forgetDictationPane("a");
    expect(told).toEqual([true, false]);
  });

  it("renews the mute while the dictation lasts, and only then", () => {
    noteDictationFrame(frame("a", "listening…"));
    vi.advanceTimersByTime(RENEW_MS * 2);
    expect(told).toEqual([true, true, true]);
    noteDictationFrame(frame("a", ""));
    vi.advanceTimersByTime(RENEW_MS * 2);
    expect(told).toEqual([true, true, true, false]);
  });

  it("gives the sound back from a pane that never ends, mutes again on its next frame", () => {
    noteDictationFrame(frame("a", "listening…"));
    vi.advanceTimersByTime(MAX_MUTE_MS + RENEW_MS);
    expect(told[told.length - 1]).toBe(false);
    noteDictationFrame(frame("a", "listening…"));
    expect(told[told.length - 1]).toBe(true);
  });
});

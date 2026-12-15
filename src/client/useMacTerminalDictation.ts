import { useCallback, useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { inMacShell } from "@/client/macShell";
import { getFrame } from "@/lib/frameStore";
import { isPromptField } from "@/lib/terminalChrome";
import { useHiddenVoice, type VoiceStatus } from "@/lib/useHiddenVoice";
import type { RenderPayload } from "@/types";

/**
 * Space held in a terminal of pc1's, in the Mac shell: the Mac's hidden
 * Claude Code listens (`macVoice.ts`), and the text is typed into pc1's
 * prompt, at its cursor, where Claude Code's own dictation would write it.
 * pc1's Claude Code only hears pc1's microphone: the held space must never
 * reach it (an empty room would be heard). The first press still types its
 * space, as a tap does; once the key repeats it is a hold: that space is
 * erased, the repeats stay here. Only on Claude Code's prompt field, where
 * its dictation would start: a shell gets its spaces. Outside the shell
 * (Safari), the terminal behaves as on the desktop.
 */

const DEL = 0x7f;
/**
 * Claude Code reads a write over ~40 bytes as a paste (`promptClear.ts`): a
 * long one would fold into « [Pasted text] ». Typed in small writes instead.
 */
const TYPE_CHUNK_BYTES = 32;
const TYPE_GAP_MS = 20;

export type SpaceStep = "pass" | "swallow" | "start";

/**
 * What a key press does: `start` on the first repeat of a plain space over
 * Claude Code's field, `swallow` for every space while that hold lasts,
 * `pass` for anything else (the terminal types it).
 */
export function spaceStep(press: {
  inShell: boolean;
  plainSpace: boolean;
  repeat: boolean;
  promptField: boolean;
  holding: boolean;
}): SpaceStep {
  if (!press.inShell || !press.plainSpace) return "pass";
  if (press.holding) return "swallow";
  return press.repeat && press.promptField ? "start" : "pass";
}

export function isPlainSpace(e: {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}): boolean {
  return e.key === " " && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
}

/**
 * The dictation as typed at the cursor: control characters as spaces (a
 * line break would send the prompt), a space ahead when the cursor follows
 * a word (`before`: the character left of it, null at a row's start).
 */
export function dictationInsert(text: string, before: string | null): string {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return before && !/\s/.test(before) ? ` ${clean}` : clean;
}

/** The character left of the frame's cursor, null at a row's start. */
export function charBeforeCursor(frame: RenderPayload | null): string | null {
  if (!frame || frame.cursor_col < 1) return null;
  const row = (frame.lines[frame.cursor_row] ?? []).map((r) => r.text).join("");
  return [...row][frame.cursor_col - 1] ?? null;
}

/** `text` in UTF-8 writes of TYPE_CHUNK_BYTES at most, characters whole. */
export function typedChunks(text: string): number[][] {
  const encoder = new TextEncoder();
  const chunks: number[][] = [];
  let chunk: number[] = [];
  for (const char of text) {
    const bytes = Array.from(encoder.encode(char));
    if (chunk.length + bytes.length > TYPE_CHUNK_BYTES) {
      chunks.push(chunk);
      chunk = [];
    }
    chunk.push(...bytes);
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

/**
 * Types the text into pc1's pane, each write only while Claude Code's field
 * shows: a dialog that opened meanwhile (a permission's numbered choices)
 * would take the words for answers. Then the text goes to the notice.
 */
async function typeIntoPane(paneId: string, text: string): Promise<void> {
  const insert = dictationInsert(text, charBeforeCursor(getFrame(paneId)));
  for (const [i, bytes] of typedChunks(insert).entries()) {
    if (i > 0) await new Promise((r) => setTimeout(r, TYPE_GAP_MS));
    if (!isPromptField(getFrame(paneId))) {
      throw new Error(
        `Dictée non écrite, l'invite de Claude Code n'est plus affichée : « ${text} »`,
      );
    }
    await invoke("send_input", { sessionId: paneId, bytes });
  }
}

/** The pane's badge while the Mac dictates into it, or null. */
export function dictationLabel(
  status: VoiceStatus,
  interim: string,
): string | null {
  switch (status) {
    case "idle":
      return null;
    case "starting":
      return "Micro du Mac : démarrage…";
    case "listening":
      return interim ? `Micro du Mac : ${interim}` : "Micro du Mac : parlez";
    case "transcribing":
      return "Micro du Mac : transcription…";
  }
}

/**
 * The terminal pane's key handler (capture phase, before the terminal
 * turns the key into bytes) and the dictation's badge.
 */
export function useMacTerminalDictation(
  paneId: string,
  say: (message: string) => void,
) {
  const inShell = inMacShell(window as { __ARKADIA_MAC_SHELL__?: unknown });
  const sayRef = useRef(say);
  useEffect(() => {
    sayRef.current = say;
  }, [say]);
  const onText = useCallback(
    (text: string) => {
      void typeIntoPane(paneId, text).catch((e: unknown) =>
        sayRef.current(e instanceof Error ? e.message : String(e)),
      );
    },
    [paneId],
  );
  const voice = useHiddenVoice(onText);
  const { error, clearError, start, stop } = voice;
  useEffect(() => {
    if (!error) return;
    sayRef.current(error);
    clearError();
  }, [error, clearError]);

  // The space bar is down and its hold is this hook's.
  const holdingRef = useRef(false);
  const release = useCallback(() => {
    if (!holdingRef.current) return;
    holdingRef.current = false;
    // Still starting: the stop cancels the start (`useHiddenVoice`).
    void stop();
  }, [stop]);

  // Released elsewhere (focus moved, window left): the dictation still ends.
  useEffect(() => {
    if (!inShell) return;
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === " ") release();
    };
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", release);
    };
  }, [inShell, release]);

  const onKeyDownCapture = (e: React.KeyboardEvent) => {
    const step = spaceStep({
      inShell,
      plainSpace: isPlainSpace(e),
      repeat: e.repeat,
      promptField: isPromptField(getFrame(paneId)),
      holding: holdingRef.current,
    });
    if (step === "pass") return;
    e.preventDefault();
    e.stopPropagation();
    if (step !== "start") return;
    holdingRef.current = true;
    // The first press typed a space: a hold types none.
    void invoke("send_input", { sessionId: paneId, bytes: [DEL] }).catch(
      () => {},
    );
    void start();
  };

  return {
    onKeyDownCapture,
    label: dictationLabel(voice.status, voice.interim),
  };
}

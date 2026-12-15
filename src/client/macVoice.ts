/**
 * Claude's dictation in the Mac shell, heard by the Mac's microphone: pc1's
 * Claude Code only hears pc1's. The shell keeps a hidden Claude Code of its
 * own (`mac/src-tauri/src/voice.rs`), driven here through `useHiddenVoice`
 * as the desktop drives pc1's: same gestures, same reading of its screen.
 * The shell takes named keys only (`mac_voice_keys`), never bytes, and its
 * screen comes by polling while someone watches it (`show`), published to
 * the frame store as a pane's frame. Outside the shell (Safari), pc1's
 * hidden Claude Code still dictates, as before.
 */

import { invoke } from "@tauri-apps/api/core";
import { publishFrame } from "@/lib/frameStore";
import { setVoiceTransport, type VoiceTransport } from "@/lib/useHiddenVoice";
import { inMacShell } from "@/client/macShell";
import type { CellRun, RenderPayload } from "@/types";

/** The keys the shell writes (`VoiceKey` in `voice.rs`). */
export type VoiceKey =
  | "space"
  | "enter"
  | "down"
  | "esc"
  | "lineEnd"
  | "killAfter"
  | "killBefore";

/** One call's worth, as the shell allows (`MAX_KEYS`). */
const MAX_KEYS = 16;
/** How often a watched screen is read: near a 60 Hz pane's pace. */
const POLL_MS = 50;

const SINGLE: Record<number, VoiceKey> = {
  0x20: "space",
  0x0d: "enter",
  0x05: "lineEnd",
  0x0b: "killAfter",
  0x15: "killBefore",
};

/**
 * `useHiddenVoice`'s bytes as the shell's keys: Down (`ESC [ B`) and a lone
 * Esc aside, one byte one key. Anything else throws: nothing but these
 * reaches the Mac's terminal.
 */
export function voiceKeysOf(bytes: number[]): VoiceKey[] {
  const keys: VoiceKey[] = [];
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x1b) {
      if (bytes[i + 1] === 0x5b && bytes[i + 2] === 0x42) {
        keys.push("down");
        i += 2;
      } else {
        keys.push("esc");
      }
      continue;
    }
    const key = SINGLE[b];
    if (!key) throw new Error(`Touche refusée par la dictée du Mac : ${b}`);
    keys.push(key);
  }
  if (keys.length === 0 || keys.length > MAX_KEYS) {
    throw new Error(`Dictée du Mac : 1 à ${MAX_KEYS} touches à la fois`);
  }
  return keys;
}

/** The shell's screen (`ScreenView` in `voice.rs`). */
export interface MacVoiceScreen {
  version: number;
  rows: number;
  cols: number;
  lines: { text: string; dim: boolean }[][];
}

/** The screen as a pane's frame: text and dimness are all the readers use. */
export function frameOf(paneId: string, screen: MacVoiceScreen): RenderPayload {
  const run = ({ text, dim }: { text: string; dim: boolean }): CellRun => ({
    text,
    fg: { kind: "default" },
    bg: { kind: "default" },
    bold: false,
    italic: false,
    underline_style: 0,
    inverse: false,
    dim,
  });
  return {
    session_id: paneId,
    cols: screen.cols,
    rows: screen.rows,
    cursor_row: 0,
    cursor_col: 0,
    cursor_visible: false,
    title: "",
    lines: screen.lines.map((row) => row.map(run)),
    scroll_offset: 0,
    scroll_max: 0,
    mouse_protocol: 0,
    mouse_sgr: false,
    bracketed_paste: false,
  };
}

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/** The Mac's hidden Claude Code, through the shell's commands. */
export function macVoiceTransport(call: Invoke = invoke): VoiceTransport {
  // Per pane: how many watch it and its poller.
  const watched = new Map<
    string,
    { holders: number; timer: ReturnType<typeof setInterval> }
  >();
  // The last screen published, kept across watches: an unchanged screen
  // is not published again as a new frame.
  const seen = new Map<string, number>();

  const poll = (paneId: string) => {
    let busy = false;
    return () => {
      const entry = watched.get(paneId);
      if (!entry || busy) return;
      busy = true;
      call<MacVoiceScreen | null>("mac_voice_screen", {
        paneId,
        since: seen.get(paneId) ?? 0,
      })
        .then((screen) => {
          // Let go meanwhile: its frame would come back after the release.
          if (!screen || watched.get(paneId) !== entry) return;
          seen.set(paneId, screen.version);
          publishFrame(frameOf(paneId, screen));
        })
        // Gone (closed, quit): the dictation's own timeouts tell it.
        .catch(() => {})
        .finally(() => {
          busy = false;
        });
    };
  };

  return {
    pane: () => call<string>("mac_voice_pane"),
    // Async: a refused byte rejects, as a failed call does.
    send: async (paneId, bytes) =>
      call("mac_voice_keys", { paneId, keys: voiceKeysOf(bytes) }),
    take: (paneId) => call<string | null>("mac_voice_take", { paneId }),
    close: (paneId) => call("mac_voice_close", { paneId }),
    show: (paneId) => {
      const entry = watched.get(paneId);
      if (entry) {
        entry.holders += 1;
      } else {
        const read = poll(paneId);
        watched.set(paneId, {
          holders: 1,
          timer: setInterval(read, POLL_MS),
        });
        read();
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const held = watched.get(paneId);
        if (!held) return;
        held.holders -= 1;
        if (held.holders > 0) return;
        clearInterval(held.timer);
        watched.delete(paneId);
      };
    },
  };
}

/** In the Mac shell only: dictation hears the Mac, not pc1. */
export function installMacVoice(target: {
  __ARKADIA_MAC_SHELL__?: unknown;
}): boolean {
  if (!inMacShell(target)) return false;
  setVoiceTransport(macVoiceTransport());
  return true;
}

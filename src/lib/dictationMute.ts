/**
 * Chrome falls silent while a dictation is under way in any pane, the hidden
 * one of the chat's dictation included (`useHiddenVoice`), and speaks again
 * once it is over (the user's ask of 03/12/2026). Claude Code's voice status
 * on each frame says when (`isDictating`); the Rust side mutes Chrome in the
 * volume mixer (`dictation_mute.rs`). Fed by the frame store, which every
 * pane's frames go through.
 */

import { invoke } from "@tauri-apps/api/core";
import { isMacOS } from "@/lib/platform";
import type { RenderPayload } from "@/types";
import { inputRowIndex, isDictating } from "@/lib/terminalChrome";

/**
 * The Rust side gives the sound back by itself after a minute without word
 * (a page reloaded mid-dictation): the mute is renewed this often meanwhile.
 */
export const RENEW_MS = 20_000;

/**
 * A pane left « dictating » with no end in sight (its Claude Code quit
 * mid-dictation, its shell left without the input line): the sound comes back
 * by then, as the chat's dictation itself stops (`MAX_TALK_MS`).
 */
export const MAX_MUTE_MS = 10 * 60_000;

type Send = (muted: boolean) => void;

const sendToRust: Send = (muted) => {
  // Windows' volume mixer: the Mac has none to mute Chrome in (the Rust side
  // would only ignore the word), and keeps Chrome's sound as it is.
  if (isMacOS) return;
  void invoke("dictation_mute_set", { muted }).catch(() => {});
};

let send: Send = sendToRust;
const dictating = new Set<string>();
/** What the Rust side was last told; null before the first frame. */
let sent: boolean | null = null;
let renew: ReturnType<typeof setInterval> | null = null;
let mutedSince = 0;

function sync(): void {
  const muted = dictating.size > 0;
  // The first frame of a fresh page says it too: a page reloaded
  // mid-dictation gives the sound back as soon as it is over.
  if (muted === sent) return;
  sent = muted;
  send(muted);
  if (muted && !renew) {
    mutedSince = Date.now();
    renew = setInterval(() => {
      if (Date.now() - mutedSince < MAX_MUTE_MS) {
        send(true);
        return;
      }
      // A pane still dictating mutes again with its next frame.
      dictating.clear();
      sync();
    }, RENEW_MS);
  } else if (!muted && renew) {
    clearInterval(renew);
    renew = null;
  }
}

/**
 * Reads a pane's new frame. A frame without the input line, where the status
 * sits (the pane scrolled back, a redraw), tells nothing: the pane stays as
 * it was.
 */
export function noteDictationFrame(frame: RenderPayload): void {
  // On every frame: a screen without the input line (a busy shell) is
  // scanned once.
  if (inputRowIndex(frame) < 0) return;
  const id = frame.session_id;
  if (isDictating(frame)) dictating.add(id);
  else dictating.delete(id);
  sync();
}

/** A closed or replaced pane dictates no more. */
export function forgetDictationPane(paneId: string): void {
  if (dictating.delete(paneId)) sync();
}

/** Tests only: a fresh state that reports to `fake`. */
export function resetDictationMute(fake: Send = sendToRust): void {
  dictating.clear();
  sent = null;
  if (renew) clearInterval(renew);
  renew = null;
  send = fake;
}

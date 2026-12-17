import { getFrame } from "@/lib/frameStore";
import { paneInvoke } from "@/lib/paneTransport";
import { isPromptField } from "@/lib/terminalChrome";
import type { VoiceStatus } from "@/lib/useHiddenVoice";
import type { Host, RenderPayload } from "@/types";

/**
 * Space held in a terminal of the other machine (docs/portage-mac.md,
 * « Dictée »): a pc1 pane shown on the Mac, or a Mac pane shown on pc1 (the
 * same both ways, Alexis 17/12/2026). Claude Code there only hears its own
 * machine's microphone: the held space must never reach it (an empty room
 * would be heard). This machine's hidden Claude Code listens instead
 * (`useHiddenVoice`), and the text is typed into the other machine's
 * prompt, at its cursor, where Claude Code's own dictation would write it,
 * through the terminal's usual input command (`send_input` over the peer
 * link). The pure parts live here, the hook in `useRemoteDictation.ts`.
 *
 * The first press still types its space, as a tap does; once the key repeats
 * it is a hold: that space is erased, the repeats stay here. Only on Claude
 * Code's prompt field, where its dictation would start: a shell gets its
 * spaces.
 */

export const DEL = 0x7f;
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
 * `pass` for anything else (the terminal types it). `active`: the pane runs
 * on the other machine.
 */
export function spaceStep(press: {
  active: boolean;
  plainSpace: boolean;
  repeat: boolean;
  promptField: boolean;
  holding: boolean;
}): SpaceStep {
  if (!press.active || !press.plainSpace) return "pass";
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
 * Types the text into the pane, each write only while Claude Code's field
 * shows: a dialog that opened meanwhile (a permission's numbered choices)
 * would take the words for answers. Then the text goes to the notice.
 */
export async function typeIntoPane(
  paneId: string,
  text: string,
): Promise<void> {
  const insert = dictationInsert(text, charBeforeCursor(getFrame(paneId)));
  for (const [i, bytes] of typedChunks(insert).entries()) {
    if (i > 0) await new Promise((r) => setTimeout(r, TYPE_GAP_MS));
    if (!isPromptField(getFrame(paneId))) {
      throw new Error(
        `Dictée non écrite, l'invite de Claude Code n'est plus affichée : « ${text} »`,
      );
    }
    await paneInvoke(paneId, "send_input", { sessionId: paneId, bytes });
  }
}

/** « Micro du Mac » / « Micro de pc1 »: whose microphone listens. */
function micName(host: Host): string {
  return host === "mac" ? "Micro du Mac" : "Micro de pc1";
}

/**
 * The pane's badge while this machine (`host`) dictates into it, or null.
 */
export function dictationLabel(
  status: VoiceStatus,
  interim: string,
  host: Host,
): string | null {
  const mic = micName(host);
  switch (status) {
    case "idle":
      return null;
    case "starting":
      return `${mic} : démarrage…`;
    case "listening":
      return interim ? `${mic} : ${interim}` : `${mic} : parlez`;
    case "transcribing":
      return `${mic} : transcription…`;
  }
}

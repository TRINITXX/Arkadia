/**
 * pc1's Chrome filmed in the Mac's Arkadia (lot 10 of `docs/portage-mac.md`):
 * the pure side of the « Chrome de pc1 » tab. While the tab shows, the Mac
 * asks pc1 for its pane's window (`chrome_mirror_open`, again every
 * `KEEPALIVE_MS`), pc1 sends its pictures (`chrome-mirror-frame`) and where
 * it stands (`chrome-mirror-state`), and the Mac sends back clicks, wheel and
 * keys in fractions of the picture (`chrome_mirror_input`). Typing reuses the
 * Mac's own Chrome view (`macChromeView.ts`), save Cmd+V: pc1 would paste
 * its own clipboard, so the Mac's is typed as text.
 */

import {
  classifyKey,
  keyInputs,
  MOD_META,
  modifiersOf,
  type KeyLike,
  type Rect,
} from "@/lib/macChromeView";
import type {
  ChromeMirrorInput,
  ChromeMirrorState,
} from "@/lib/remoteProtocol";
import type { RemoteArtifacts } from "@/lib/remoteSnapshot";

/** `chromeKey`'s prefix (`artifactTabs.ts`): a pane's Chrome item. */
const CHROME_KEY_PREFIX = "chrome:";

/** The view's size pc1 accepts (`client::MIRROR_SIZE`), whole CSS px. */
export const MIRROR_SIZE_MIN = 100;
export const MIRROR_SIZE_MAX = 4000;
/** pc1 stops after 30 s without a request: asked again well before. */
export const KEEPALIVE_MS = 10_000;
/** How long the area's size must hold before pc1 is told. */
export const RESIZE_DELAY_MS = 300;
/** A `closed` heard while the tab still shows: asked again after this. */
export const REOPEN_DELAY_MS = 1000;

/** Chrome's three caption buttons and their height, in the window's DIP
 *  (`CAPTION_BUTTONS_DIP`, `CAPTION_HEIGHT_DIP` of `chrome_view.rs`):
 *  pc1 ignores clicks there, the view covers them. */
export const CAPTION_WIDTH_DIP = 3 * 46 + 2;
export const CAPTION_HEIGHT_DIP = 40;

/** The size to ask pc1 for an area of `width` × `height` CSS px: whole,
 *  held to what pc1 accepts; null for an area not laid out (0). */
export function mirrorSize(
  width: number,
  height: number,
): { width: number; height: number } | null {
  if (!(width > 0) || !(height > 0)) return null;
  const hold = (v: number) =>
    Math.min(MIRROR_SIZE_MAX, Math.max(MIRROR_SIZE_MIN, Math.round(v)));
  return { width: hold(width), height: hold(height) };
}

/**
 * Where a picture of `width` × `height` lies in `box` (CSS px), whole and
 * undistorted, centred: the bands beside or above it stay empty.
 */
export function containRect(
  box: { width: number; height: number },
  width: number,
  height: number,
): Rect | null {
  if (!(box.width > 0) || !(box.height > 0) || !(width > 0) || !(height > 0))
    return null;
  const scale = Math.min(box.width / width, box.height / height);
  const w = width * scale;
  const h = height * scale;
  return {
    left: (box.width - w) / 2,
    top: (box.height - h) / 2,
    width: w,
    height: h,
  };
}

const fraction = (v: number) => Math.round(v * 100_000) / 100_000;

/**
 * A pointer's place as fractions (0 to 1) of the picture drawn at `shown`
 * (client coordinates, bands excluded). Outside it: null, or held to its
 * edge with `hold` (a drag may leave the picture).
 */
export function imageFraction(
  clientX: number,
  clientY: number,
  shown: Rect,
  hold = false,
): { x: number; y: number } | null {
  if (!(shown.width > 0) || !(shown.height > 0)) return null;
  const x = (clientX - shown.left) / shown.width;
  const y = (clientY - shown.top) / shown.height;
  const inside = x >= 0 && x <= 1 && y >= 0 && y <= 1;
  if (!inside && !hold) return null;
  const clamp = (v: number) => fraction(Math.min(1, Math.max(0, v)));
  return { x: clamp(x), y: clamp(y) };
}

/**
 * The cover over the caption buttons, in CSS px of the picture drawn
 * `shownWidth` × `shownHeight` wide: its top right corner, at the scale of a
 * window `dipWidth` DIP wide (the width pc1 was asked for).
 */
export function captionCover(
  shownWidth: number,
  shownHeight: number,
  dipWidth: number,
): Rect | null {
  if (!(shownWidth > 0) || !(shownHeight > 0) || !(dipWidth > 0)) return null;
  const scale = shownWidth / dipWidth;
  const width = Math.min(shownWidth, CAPTION_WIDTH_DIP * scale);
  const height = Math.min(shownHeight, CAPTION_HEIGHT_DIP * scale);
  return { left: shownWidth - width, top: 0, width, height };
}

/** Whether a point (fractions of the picture) falls on the caption buttons
 *  of a window `dipWidth` DIP wide, `dipHeight` high. */
export function inCaptionCover(
  point: { x: number; y: number },
  dipWidth: number,
  dipHeight: number,
): boolean {
  if (!(dipWidth > 0) || !(dipHeight > 0)) return false;
  return (
    point.x * dipWidth >= dipWidth - CAPTION_WIDTH_DIP &&
    point.y * dipHeight <= CAPTION_HEIGHT_DIP
  );
}

// ─── What pc1 tells the Mac ─────────────────────────────────────────

const record = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;

/** The pane an event (`chrome-mirror-*`) names, null when it names none. */
export function mirrorPaneOf(payload: unknown): string | null {
  const p = record(payload);
  return typeof p?.paneId === "string" && p.paneId ? p.paneId : null;
}

/**
 * The panes whose Chrome window pc1's panels show (its snapshot's
 * `artifacts`), by tab of pc1: pc1 announces no `chrome-mirror-ready` for a
 * window already open when the link comes (back). A Chrome tab browsing in
 * the Mac's Chrome (`macDevice`) has no window of pc1's.
 */
export function pc1ChromePanes(
  artifacts: Record<string, RemoteArtifacts> | undefined,
): string[] {
  const panes: string[] = [];
  for (const panel of Object.values(artifacts ?? {})) {
    for (const item of panel.items) {
      if (item.kind !== "chrome" || item.macDevice) continue;
      if (!item.key.startsWith(CHROME_KEY_PREFIX)) continue;
      const paneId = item.key.slice(CHROME_KEY_PREFIX.length);
      if (paneId && !panes.includes(paneId)) panes.push(paneId);
    }
  }
  return panes;
}

/**
 * The panes known as offered or waiting that pc1's fresh snapshot no longer
 * lists once the link is back. Not « closed »: pc1 lists only the Chrome tabs
 * of its panels, a window parked there is still alive.
 */
export function unlistedPanes(
  known: Iterable<string>,
  open: readonly string[],
): string[] {
  const stillOpen = new Set(open);
  return [...new Set(known)].filter((paneId) => !stillOpen.has(paneId));
}

/** A picture of pc1's window: the image to draw, its size in pixels. */
export interface MirrorFrame {
  src: string;
  width: number;
  height: number;
}

/** A `chrome-mirror-frame` of pane `paneId`, null for another pane's or a
 *  malformed one. */
export function parseMirrorFrame(
  payload: unknown,
  paneId: string,
): MirrorFrame | null {
  const p = record(payload);
  if (!p || p.paneId !== paneId) return null;
  const { data, width, height } = p;
  if (typeof data !== "string" || !data) return null;
  if (typeof width !== "number" || !(width > 0) || !Number.isFinite(width))
    return null;
  if (typeof height !== "number" || !(height > 0) || !Number.isFinite(height))
    return null;
  return { src: `data:image/jpeg;base64,${data}`, width, height };
}

const MIRROR_STATES: ReadonlySet<string> = new Set<ChromeMirrorState>([
  "live",
  "paused-local",
  "closed",
  "no-window",
  "mac-absent",
  "locked",
  "hooks",
]);

/** A `chrome-mirror-state` of pane `paneId`, null for another pane's. */
export function parseMirrorState(
  payload: unknown,
  paneId: string,
): ChromeMirrorState | null {
  const p = record(payload);
  if (!p || p.paneId !== paneId || typeof p.state !== "string") return null;
  return MIRROR_STATES.has(p.state) ? (p.state as ChromeMirrorState) : null;
}

/** The text of a `chrome-mirror-clipboard` of pane `paneId`, for the Mac's
 *  clipboard; null for another pane's or an empty one. */
export function parseMirrorClipboard(
  payload: unknown,
  paneId: string,
): string | null {
  const p = record(payload);
  if (!p || p.paneId !== paneId) return null;
  return typeof p.text === "string" && p.text ? p.text : null;
}

/** pc1's refusals, as `chrome_mirror_open` may name them in its error. */
type Refusal = "no-window" | "mac-absent" | "locked" | "hooks";

/** What a failed open or resume says: one of pc1's refusals when its error
 *  names it, else pc1 did not answer (link down, timeout). */
export function refusalOf(error: unknown): Refusal | "unreachable" {
  const text = error instanceof Error ? error.message : String(error);
  for (const refusal of [
    "no-window",
    "mac-absent",
    "locked",
    "hooks",
  ] as const) {
    if (text.includes(refusal)) return refusal;
  }
  return "unreachable";
}

// ─── The view's state ───────────────────────────────────────────────

export type MirrorPhase =
  /** Asked, no picture yet. */
  | "connecting"
  | "live"
  | ChromeMirrorState
  /** pc1 did not answer the last request. */
  | "unreachable"
  /** pc1's window for this pane closed (`chrome-mirror-gone`). */
  | "gone";

export interface MirrorView {
  phase: MirrorPhase;
  /** The latest picture: each one replaces the one before. */
  frame: MirrorFrame | null;
  /**
   * Pictures are taken. A picture may come after the state that stopped
   * it (pictures and states travel apart): after a stop, none is taken
   * until an open or a resume asked since is accepted.
   */
  accepting: boolean;
  /** Bumped by each stop: an answer to a request sent before it is old. */
  epoch: number;
  /** The epoch of the last request sent (open or resume). */
  asked: number;
  /** A picture heard after a request of this epoch, before its answer. */
  pending: MirrorFrame | null;
}

export const INITIAL_MIRROR_VIEW: MirrorView = {
  phase: "connecting",
  frame: null,
  accepting: true,
  epoch: 0,
  asked: -1,
  pending: null,
};

export type MirrorEvent =
  | { type: "frame"; frame: MirrorFrame }
  | { type: "state"; state: ChromeMirrorState }
  | { type: "gone" }
  /** An open or resume leaves, sent with the view's epoch then. */
  | { type: "asked"; epoch: number }
  /** pc1 accepted the open (or resume, `resumed`) sent at `epoch`. */
  | { type: "accepted"; epoch: number; resumed: boolean }
  /** pc1 refused the open or resume, or did not answer. A refusal stops
   *  pictures as its state would. */
  | { type: "refused"; reason: Refusal | "unreachable" };

/** States after which pc1 sends no picture: one still on its way is old. */
const stops = (state: ChromeMirrorState) => state !== "live";

/** The phase once pictures come again: live with one, else waiting. */
const resumed = (frame: MirrorFrame | null): MirrorPhase =>
  frame ? "live" : "connecting";

/** The state after `event`. */
export function applyMirrorEvent(
  view: MirrorView,
  event: MirrorEvent,
): MirrorView {
  switch (event.type) {
    case "frame":
      if (view.accepting) return { ...view, phase: "live", frame: event.frame };
      // Heard after a request of this epoch: kept for its answer.
      return view.asked === view.epoch
        ? { ...view, pending: event.frame }
        : view;
    case "state": {
      if (!stops(event.state)) {
        // pc1 films: its states come in order, this one is the newest.
        return {
          ...view,
          phase: resumed(view.pending ?? view.frame),
          frame: view.pending ?? view.frame,
          accepting: true,
          pending: null,
        };
      }
      return {
        ...view,
        phase: event.state,
        // A window gone shows nothing; a pause, a lock or an absence keep
        // the last picture under their word.
        frame: event.state === "no-window" ? null : view.frame,
        accepting: false,
        epoch: view.epoch + 1,
        pending: null,
      };
    }
    case "gone":
      return {
        ...view,
        phase: "gone",
        frame: null,
        accepting: false,
        epoch: view.epoch + 1,
        pending: null,
      };
    case "asked":
      return event.epoch === view.epoch
        ? { ...view, asked: event.epoch }
        : view;
    case "accepted": {
      // Sent before the last stop: that stop is newer than this answer.
      if (event.epoch !== view.epoch) return view;
      const frame = view.pending ?? view.frame;
      // The open asked every `KEEPALIVE_MS` keeps a pause: only « Reprendre
      // la main » (a resume) or a picture ends it.
      const keepsPause =
        view.phase === "paused-local" && !event.resumed && !view.pending;
      return {
        ...view,
        phase: keepsPause ? view.phase : resumed(frame),
        frame,
        accepting: true,
        pending: null,
      };
    }
    case "refused":
      // pc1 did not answer: what it sends next may still be news.
      if (event.reason === "unreachable")
        return { ...view, phase: "unreachable" };
      return {
        ...view,
        phase: event.reason,
        frame: event.reason === "no-window" ? null : view.frame,
        accepting: false,
        epoch: view.epoch + 1,
        pending: null,
      };
  }
}

/** What the view lays over the picture. */
export type MirrorOverlay =
  | "none"
  | "connecting"
  | "paused"
  | "locked"
  | "no-window"
  | "unreachable";

/** The overlay for `view`, `connected` whether the peer link is up. */
export function mirrorOverlay(
  view: MirrorView,
  connected: boolean,
): MirrorOverlay {
  if (!connected) return "unreachable";
  switch (view.phase) {
    case "live":
      return view.frame ? "none" : "connecting";
    case "connecting":
    case "closed":
      return "connecting";
    case "paused-local":
      return "paused";
    case "locked":
      return "locked";
    case "no-window":
    case "gone":
      return "no-window";
    case "mac-absent":
    case "hooks":
    case "unreachable":
      return "unreachable";
  }
}

export const MIRROR_TEXT: Record<Exclude<MirrorOverlay, "none">, string> = {
  connecting: "Connexion au Chrome de pc1…",
  paused: "Quelqu'un utilise pc1",
  locked: "pc1 est verrouillé",
  "no-window": "Pas encore de fenêtre Chrome pour cette session",
  unreachable: "pc1 ne répond pas",
};

// ─── What the Mac sends back ────────────────────────────────────────

/** What a key press does in the view. */
export type MirrorKeyAction =
  /** Sent to pc1 as these key events (maybe none: a command's keyup). */
  | { kind: "keys"; inputs: Extract<ChromeMirrorInput, { kind: "key" }>[] }
  /** Cmd+V: the Mac's clipboard is typed on pc1, never pc1's pasted. */
  | { kind: "paste" }
  /** The hidden field takes it (letters, accents, IME). */
  | { kind: "text" }
  /** Not the view's: left to the page. */
  | { kind: "ignore" };

const isCmdOnly = (e: KeyLike) =>
  e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;

/**
 * A press in the view, as the Mac's Chrome view reads it (`classifyKey`),
 * save two: Cmd+V pastes the Mac's clipboard as text, and Cmd+F goes to
 * pc1's Chrome (Ctrl+F there, its find bar is filmed) as a command, sent
 * whole on its keydown.
 */
export function mirrorKeyAction(
  type: "down" | "up",
  e: KeyLike,
): MirrorKeyAction {
  const letter = e.key.toLowerCase();
  if (isCmdOnly(e) && letter === "v")
    return type === "down" ? { kind: "paste" } : { kind: "keys", inputs: [] };
  if (isCmdOnly(e) && letter === "f") {
    if (type === "up") return { kind: "keys", inputs: [] };
    const down = {
      kind: "key" as const,
      type: "down" as const,
      key: "f",
      code: "KeyF",
      modifiers: modifiersOf(e) | MOD_META,
    };
    return { kind: "keys", inputs: [down, { ...down, type: "up" }] };
  }
  const cls = classifyKey(e);
  if (cls === "ignore") return { kind: "ignore" };
  if (cls === "text") return { kind: "text" };
  // `find` is the Mac view's alone: never one here.
  return { kind: "keys", inputs: keyInputs(type, e) };
}

/** The clipboard's text as typed on pc1: Windows' line ends are one. */
export function pastedText(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

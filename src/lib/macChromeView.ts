/**
 * The Chrome of Claude on the Mac, shown live in the artifact panel (lot 9e
 * of `docs/portage-mac.md`): the pure side of the view. The shell's
 * `mac_chrome_view_*` commands stream the shown tab's image and its
 * window's tabs through a channel and take back clicks, wheel, keys and
 * text. What the shell checks, this checks first (ids, sizes), so a command
 * it would refuse is never sent. « The shell » is the native side: the
 * unified app on macOS (`src-tauri/src/mac_chrome/view.rs`), or the thin
 * client's Mac app (`mac/src-tauri/src/chrome_view.rs`), same commands.
 */

/** `mac_chrome_view_*`'s `viewId`: 1 to 64 of `[A-Za-z0-9_-]`. */
export const VIEW_ID_MAX = 64;
/** The image area's size the shell accepts, in CSS px. */
export const VIEW_SIZE_MIN = 200;
export const VIEW_SIZE_MAX = 4000;
/** The longest `text` the shell takes in one event. */
export const TEXT_MAX = 2000;
const DELTA_MAX = 10_000;

/** FNV-1a, 32 bits, as 8 hex digits: a short, stable mark of a string. */
function hash32(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * The view's id for a panel item's `key` (`chrome:<paneId>`): the key itself
 * when it is valid, else its valid characters with the rest as `_`, and a
 * hash of the whole key so that two keys never share an id.
 */
export function chromeViewId(key: string): string {
  const clean = key.replace(/[^A-Za-z0-9_-]/g, "_");
  if (clean === key && key.length >= 1 && key.length <= VIEW_ID_MAX) return key;
  return `${clean.slice(0, VIEW_ID_MAX - 9)}-${hash32(key)}`;
}

/** Runs a command: the app's (or the Mac shell's) `mac_chrome_*`. */
export type MacChromeCall = (
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

export interface ViewSize {
  width: number;
  height: number;
}

/**
 * The size to tell the shell for an area of `width` × `height` CSS px,
 * rounded and held to what it accepts; null for an area not laid out (0).
 */
export function fitViewSize(width: number, height: number): ViewSize | null {
  if (!(width > 0) || !(height > 0)) return null;
  const hold = (v: number) =>
    Math.min(VIEW_SIZE_MAX, Math.max(VIEW_SIZE_MIN, Math.round(v)));
  return { width: hold(width), height: hold(height) };
}

// ─── What the shell tells the page ──────────────────────────────────

/** A tab of the shown window (`chrome_view::TabView`). */
export interface ChromeTab {
  tabId: number;
  title: string;
  url: string;
  favIconUrl: string | null;
  active: boolean;
}

/** A view's events (`chrome_view::ViewEvent`). */
export type ChromeViewEvent =
  | { type: "frame"; data: string; width: number; height: number }
  | { type: "tabs"; tabs: ChromeTab[]; shownTabId: number }
  | { type: "gone"; reason: string };

export const GONE_DEFAULT = "Le Chrome du Mac n'est plus disponible.";

const record = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;

const size = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;

function parseTab(raw: unknown): ChromeTab | null {
  const t = record(raw);
  if (!t || typeof t.tabId !== "number" || !Number.isFinite(t.tabId))
    return null;
  return {
    tabId: t.tabId,
    title: typeof t.title === "string" ? t.title : "",
    url: typeof t.url === "string" ? t.url : "",
    favIconUrl: typeof t.favIconUrl === "string" ? t.favIconUrl : null,
    active: t.active === true,
  };
}

/** A channel message, null when it is not one of the three events. */
export function parseViewEvent(raw: unknown): ChromeViewEvent | null {
  const e = record(raw);
  if (!e) return null;
  switch (e.type) {
    case "frame":
      if (typeof e.data !== "string" || !e.data) return null;
      return {
        type: "frame",
        data: e.data,
        width: size(e.width),
        height: size(e.height),
      };
    case "tabs":
      if (!Array.isArray(e.tabs) || typeof e.shownTabId !== "number")
        return null;
      return {
        type: "tabs",
        tabs: e.tabs.flatMap((t) => parseTab(t) ?? []),
        shownTabId: e.shownTabId,
      };
    case "gone":
      return {
        type: "gone",
        reason:
          typeof e.reason === "string" && e.reason ? e.reason : GONE_DEFAULT,
      };
    default:
      return null;
  }
}

/** The image of a frame: its page's CSS size, 0 when the shell did not say. */
export interface ChromeFrame {
  src: string;
  width: number;
  height: number;
}

export type ChromeViewPhase = "loading" | "live" | "gone" | "unsupported";

export interface ChromeViewState {
  phase: ChromeViewPhase;
  /** The latest image: each one replaces the one before. */
  frame: ChromeFrame | null;
  tabs: ChromeTab[];
  shownTabId: number | null;
  /** Why the view ended (`gone`). */
  reason: string | null;
}

export const INITIAL_VIEW_STATE: ChromeViewState = {
  phase: "loading",
  frame: null,
  tabs: [],
  shownTabId: null,
  reason: null,
};

/** The state after `event`. Once gone, a view hears nothing more. */
export function applyViewEvent(
  state: ChromeViewState,
  event: ChromeViewEvent,
): ChromeViewState {
  if (state.phase === "gone" || state.phase === "unsupported") return state;
  switch (event.type) {
    case "frame":
      return {
        ...state,
        phase: "live",
        frame: {
          src: `data:image/jpeg;base64,${event.data}`,
          width: event.width,
          height: event.height,
        },
      };
    case "tabs":
      // No tab left (OpenCLI closed its last window): its image goes too,
      // until a window comes back.
      return event.tabs.length === 0
        ? {
            ...state,
            phase: "loading",
            frame: null,
            tabs: [],
            shownTabId: null,
          }
        : { ...state, tabs: event.tabs, shownTabId: event.shownTabId };
    case "gone":
      return {
        phase: "gone",
        frame: null,
        tabs: [],
        shownTabId: null,
        reason: event.reason,
      };
  }
}

/**
 * Whether a failed `mac_chrome_view_open` means the shell has no such
 * command (an older Mac app: Tauri's « Command … not found » or « … not
 * allowed »), not that this view could not open.
 */
export function isMissingCommand(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /not found|not allowed/i.test(text);
}

// ─── Tabs and address ───────────────────────────────────────────────

/** The address as the bar shows it: no scheme, no lone `/` after the host. */
export function addressText(url: string): string {
  return url.replace(/^https?:\/\//i, "").replace(/^([^/?#]*)\/$/, "$1");
}

export function isSecureUrl(url: string): boolean {
  return /^https:\/\//i.test(url);
}

/** A tab's label: its title, else its address, else « Nouvel onglet ». */
export function tabLabel(tab: Pick<ChromeTab, "title" | "url">): string {
  return tab.title.trim() || addressText(tab.url).trim() || "Nouvel onglet";
}

/**
 * A tab's icon when it is a web address or an inline image (the shell lets
 * both through), else null (a globe is drawn).
 */
export function tabIconSrc(tab: Pick<ChromeTab, "favIconUrl">): string | null {
  const src = tab.favIconUrl;
  return src && (src.startsWith("http") || src.startsWith("data:image/"))
    ? src
    : null;
}

// ─── What the page sends back ───────────────────────────────────────

/** `chrome_view::InputEvent`: CSS px of the page shown, CDP's modifier bits. */
export type ChromeInput =
  | {
      kind: "mouse";
      type: "down" | "up" | "move";
      x: number;
      y: number;
      button: "left" | "right" | "middle" | "none";
      clickCount: number;
      modifiers: number;
    }
  | {
      kind: "wheel";
      x: number;
      y: number;
      dx: number;
      dy: number;
      modifiers: number;
    }
  | {
      kind: "key";
      type: "down" | "up";
      key: string;
      code: string;
      modifiers: number;
    }
  | { kind: "text"; text: string }
  /** Cmd+F: the next (or previous) match of `text` in the page. */
  | { kind: "find"; text: string; backwards: boolean };

/** The longest text a find sends (`FIND_MAX` of the shell). */
export const FIND_MAX = 200;

/** On the view's root: its keys are its own, never the chat's search. */
export const MAC_CHROME_VIEW_ATTR = "data-mac-chrome-view";

/** Whether a key event comes from inside a Chrome view (its typing field, its find box). */
export function inMacChromeView(target: EventTarget | null): boolean {
  // Read as anything with `closest`: an element, never a window or a node.
  const el = target as { closest?: (selector: string) => unknown } | null;
  return (
    typeof el?.closest === "function" &&
    el.closest(`[${MAC_CHROME_VIEW_ATTR}]`) !== null
  );
}

/** Cmd+F alone: the view's find, as Ctrl+F in pc1's Chrome window. */
export function isFindChord(e: KeyLike): boolean {
  return (
    e.metaKey &&
    !e.ctrlKey &&
    !e.altKey &&
    !e.shiftKey &&
    e.key.toLowerCase() === "f"
  );
}

/** The find of `text`, null when there is nothing to look for. */
export function findInput(
  text: string,
  backwards: boolean,
): Extract<ChromeInput, { kind: "find" }> | null {
  // eslint-disable-next-line no-control-regex
  const clean = [...text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")]
    .slice(0, FIND_MAX)
    .join("");
  return clean.trim() ? { kind: "find", text: clean, backwards } : null;
}

export const MOD_ALT = 1;
export const MOD_CTRL = 2;
export const MOD_META = 4;
export const MOD_SHIFT = 8;

/** CDP's modifier bits of an event: Alt 1, Ctrl 2, Cmd 4, Shift 8. */
export function modifiersOf(e: {
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}): number {
  return (
    (e.altKey ? MOD_ALT : 0) |
    (e.ctrlKey ? MOD_CTRL : 0) |
    (e.metaKey ? MOD_META : 0) |
    (e.shiftKey ? MOD_SHIFT : 0)
  );
}

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const hundredth = (v: number) => Math.round(v * 100) / 100;

/**
 * A pointer's place in the page's CSS px: its place in the image shown,
 * scaled when the image is drawn at another size than its page's, held
 * inside the page (a drag may leave the image).
 */
export function pagePoint(
  clientX: number,
  clientY: number,
  rect: Rect,
  page: ViewSize,
): { x: number; y: number } {
  const sx = rect.width > 0 ? page.width / rect.width : 1;
  const sy = rect.height > 0 ? page.height / rect.height : 1;
  const hold = (v: number, max: number) =>
    hundredth(Math.min(max, Math.max(0, v)));
  return {
    x: hold((clientX - rect.left) * sx, page.width),
    y: hold((clientY - rect.top) * sy, page.height),
  };
}

/** The shell's button of a DOM `button`; null for the others (back, forward). */
export function mouseButton(
  button: number,
): "left" | "middle" | "right" | null {
  return button === 0
    ? "left"
    : button === 1
      ? "middle"
      : button === 2
        ? "right"
        : null;
}

/** A click's count for the shell: 1 to 3 (the DOM counts on). */
export function clickCountOf(detail: number): number {
  return Math.min(3, Math.max(1, Math.round(detail) || 1));
}

const LINE_PX = 16;

/** A wheel event's deltas in px, held to what the shell takes. */
export function wheelDeltas(
  e: { deltaX: number; deltaY: number; deltaMode: number },
  pageHeight: number,
): { dx: number; dy: number } {
  const unit = e.deltaMode === 1 ? LINE_PX : e.deltaMode === 2 ? pageHeight : 1;
  const hold = (v: number) =>
    Math.min(DELTA_MAX, Math.max(-DELTA_MAX, hundredth(v * unit)));
  return { dx: hold(e.deltaX), dy: hold(e.deltaY) };
}

/** What a key press is for the view. */
export type KeyClass =
  /** A key Chrome acts on itself: sent as a key, down then up. */
  | "named"
  /** Cmd+A, C, X, V, Z (and Shift): sent as a key, the shell names the command. */
  | "command"
  /** The hidden field takes it (letters, accents, dead keys, IME): never sent as a key. */
  | "text"
  /** Nothing is sent: modifiers alone, other shortcuts, function keys. */
  | "ignore";

export interface KeyLike {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

/** Space too: Chrome scrolls a page by it, which typed text would not. */
const NAMED_KEYS: ReadonlySet<string> = new Set([
  "Enter",
  "Backspace",
  "Tab",
  "Escape",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Delete",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  " ",
]);

const COMMAND_LETTERS: ReadonlySet<string> = new Set(["a", "c", "x", "v", "z"]);

/** Whether a press belongs to a composition (IME; Safari's 229 after it). */
export function isCompositionKey(e: {
  isComposing?: boolean;
  keyCode?: number;
}): boolean {
  return !!e.isComposing || e.keyCode === 229;
}

/**
 * A press goes one way only: a key, or text. A press in a composition
 * (IME, dead key; Safari's 229 after it) belongs to the text field.
 */
export function classifyKey(e: KeyLike): KeyClass {
  if (isCompositionKey(e) || e.key === "Process" || e.key === "Dead")
    return "text";
  if (e.metaKey && !e.ctrlKey && !e.altKey) {
    const letter = e.key.toLowerCase();
    if (COMMAND_LETTERS.has(letter) && (letter === "z" || !e.shiftKey))
      return "command";
  }
  if (NAMED_KEYS.has(e.key)) return "named";
  if (e.metaKey || e.ctrlKey) return "ignore";
  if (e.key === "Unidentified" || [...e.key].length === 1) return "text";
  return "ignore";
}

/**
 * The key event of a press, null when it is not sent as a key. A command is
 * named by its letter, not its place on the keyboard (`code` is « KeyQ » for
 * the A of an AZERTY keyboard): the shell finds Cmd+A by `KeyA`.
 */
export function keyInput(
  type: "down" | "up",
  e: KeyLike,
): Extract<ChromeInput, { kind: "key" }> | null {
  const cls = classifyKey(e);
  if (cls === "named")
    return {
      kind: "key",
      type,
      key: e.key,
      code: e.code,
      modifiers: modifiersOf(e),
    };
  if (cls === "command") {
    const letter = e.key.toLowerCase();
    return {
      kind: "key",
      type,
      key: letter,
      code: `Key${letter.toUpperCase()}`,
      modifiers: modifiersOf(e),
    };
  }
  return null;
}

/**
 * The key events of a press: macOS sends no `keyup` for a letter typed with
 * Cmd held, so a command is sent whole (down then up) on its `keydown`, and
 * its `keyup` sends nothing.
 */
export function keyInputs(
  type: "down" | "up",
  e: KeyLike,
): Extract<ChromeInput, { kind: "key" }>[] {
  const event = keyInput(type, e);
  if (!event) return [];
  if (classifyKey(e) !== "command") return [event];
  return type === "up" ? [] : [event, { ...event, type: "up" }];
}

/** `text` as events of `TEXT_MAX` characters at most, none cut in two. */
export function textInputs(
  text: string,
): Extract<ChromeInput, { kind: "text" }>[] {
  const chars = [...text];
  const parts: { kind: "text"; text: string }[] = [];
  for (let i = 0; i < chars.length; i += TEXT_MAX)
    parts.push({ kind: "text", text: chars.slice(i, i + TEXT_MAX).join("") });
  return parts;
}

/** Two events that one can stand for: the second replaces or absorbs the first. */
function merge(prev: ChromeInput, next: ChromeInput): ChromeInput | null {
  if (
    prev.kind === "mouse" &&
    next.kind === "mouse" &&
    prev.type === "move" &&
    next.type === "move" &&
    prev.button === next.button &&
    prev.modifiers === next.modifiers
  )
    return next;
  if (
    prev.kind === "wheel" &&
    next.kind === "wheel" &&
    prev.modifiers === next.modifiers
  ) {
    const hold = (v: number) => Math.min(DELTA_MAX, Math.max(-DELTA_MAX, v));
    return {
      ...next,
      dx: hold(prev.dx + next.dx),
      dy: hold(prev.dy + next.dy),
    };
  }
  return null;
}

export interface InputQueue {
  push(event: ChromeInput): void;
  /** Forgets what is waiting. */
  clear(): void;
}

/**
 * Sends events one at a time, in order (two commands in flight could cross
 * on the way to the shell). While one is out, moves of a drag and wheel
 * turns that pile up are folded into one. A failed send is lost, quietly.
 */
export function createInputQueue(
  send: (event: ChromeInput) => Promise<unknown>,
): InputQueue {
  const waiting: ChromeInput[] = [];
  let busy = false;

  async function drain(): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      for (let next = waiting.shift(); next; next = waiting.shift()) {
        try {
          await send(next);
        } catch {
          // The view may be gone: the next event tells as much.
        }
      }
    } finally {
      busy = false;
    }
  }

  return {
    push(event) {
      const last = waiting[waiting.length - 1];
      const merged = last ? merge(last, event) : null;
      if (merged) waiting[waiting.length - 1] = merged;
      else waiting.push(event);
      void drain();
    },
    clear() {
      waiting.length = 0;
    },
  };
}

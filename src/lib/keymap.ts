import { isMacOS } from "@/lib/platform";

/**
 * Translates a React keyboard event into the raw bytes to write to a PTY.
 *
 * Shared by the main terminal and the notification popup's reply field so the
 * popup behaves *exactly* like Arkadia's terminal input: every shortcut is just
 * forwarded to the PTY, so the running app (Claude Code) interprets them — e.g.
 * `Alt+V` → `ESC v` (paste clipboard image), held space → repeated `0x20`
 * (voice mode), readline word-motions, etc.
 *
 * Returns `null` when the event produces no byte sequence (pure modifiers,
 * unhandled combos) so the caller can let it through.
 */
/**
 * Human-readable label for a keyboard shortcut, e.g. "Shift+Tab", "Ctrl+C",
 * "Esc", "↑". Used to display a prompt-bar shortcut button captured live in the
 * settings editor. Modifier order is stable (Ctrl, Alt, Shift, Meta).
 */
export function describeKeyEvent(e: React.KeyboardEvent): string {
  const mods: string[] = [];
  if (e.ctrlKey) mods.push("Ctrl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (e.metaKey) mods.push("Meta");
  const named: Record<string, string> = {
    " ": "Space",
    Escape: "Esc",
    ArrowUp: "↑",
    ArrowDown: "↓",
    ArrowLeft: "←",
    ArrowRight: "→",
    Enter: "Enter",
    Tab: "Tab",
    Backspace: "⌫",
    Delete: "Del",
    Home: "Home",
    End: "End",
    PageUp: "PgUp",
    PageDown: "PgDn",
    Insert: "Ins",
  };
  const key =
    named[e.key] ?? (e.key.length === 1 ? e.key.toUpperCase() : e.key);
  return [...mods, key].join("+");
}

/**
 * The clipboard shortcut a key event is, for the given platform: Cmd+C / Cmd+V
 * on macOS, Ctrl+C / Ctrl+V (Shift allowed) elsewhere. Alt, and the other
 * platform's modifier, make it no chord. Ctrl+C is still ^C on macOS.
 */
export function clipboardChord(
  e: Pick<React.KeyboardEvent, "ctrlKey" | "altKey" | "metaKey" | "key">,
  mac: boolean = isMacOS,
): "copy" | "paste" | null {
  const primary = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!primary || e.altKey) return null;
  const key = e.key.toLowerCase();
  if (key === "c") return "copy";
  if (key === "v") return "paste";
  return null;
}

/**
 * Alt+V (Option+V on the Mac, whose `key` is the composed « √ »): what Claude
 * Code reads as « paste the clipboard's image ». The key's place (`code`)
 * only counts on the Mac: elsewhere Alt leaves the letter as typed, and
 * `KeyV` is another letter on some layouts (Dvorak's K).
 */
export function isImagePasteKey(
  e: Pick<
    React.KeyboardEvent,
    "ctrlKey" | "altKey" | "metaKey" | "shiftKey" | "key" | "code"
  >,
  mac: boolean = isMacOS,
): boolean {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return false;
  if (e.key.toLowerCase() === "v") return true;
  return mac && e.code === "KeyV";
}

/**
 * What a key does on a terminal of the other machine, where the clipboard
 * that counts is this one's: `"image"` for the keys that paste its image
 * (Alt+V, and on the Mac the plain Ctrl+V Claude Code reads the same way),
 * `"paste"` for the paste shortcut, whose text paste stays as is unless
 * the clipboard holds no text, `null` for any other key.
 */
export function remotePasteKeyAction(
  e: Pick<
    React.KeyboardEvent,
    "ctrlKey" | "altKey" | "metaKey" | "shiftKey" | "key" | "code"
  >,
  mac: boolean = isMacOS,
): "image" | "paste" | null {
  if (isImagePasteKey(e, mac)) return "image";
  if (clipboardChord(e, mac) === "paste") return "paste";
  const plainCtrlV =
    e.ctrlKey &&
    !e.altKey &&
    !e.metaKey &&
    !e.shiftKey &&
    e.key.toLowerCase() === "v";
  return mac && plainCtrlV ? "image" : null;
}

/**
 * What a `remotePasteKeyAction` key does once the clipboard's text is known
 * (`hasText`, read for the paste shortcut only): `"replay"` sends the key
 * again to paste that text its usual way, even while an image is on its
 * way (`busy`, which may last minutes); `"image"` sends this machine's
 * image over; `"drop"` swallows a held key's repeat, or a press while an
 * image is on its way.
 */
export function remotePasteStep(
  action: "image" | "paste",
  hasText: boolean,
  repeat: boolean,
  busy: boolean,
): "replay" | "image" | "drop" {
  if (action === "paste" && hasText) return "replay";
  return repeat || busy ? "drop" : "image";
}

/**
 * Whether a key goes to a field the user types in (the search box a
 * terminal opens on Ctrl+F, any input, text area or editable element)
 * rather than to the terminal itself.
 */
export function isTextEntry(target: EventTarget | null): boolean {
  const el = target as { tagName?: unknown; isContentEditable?: unknown };
  if (!el) return false;
  if (el.isContentEditable === true) return true;
  return (
    el.tagName === "INPUT" ||
    el.tagName === "TEXTAREA" ||
    el.tagName === "SELECT"
  );
}

/**
 * Mac terminal habits. `undefined` means the key has no Mac-specific meaning
 * and goes through the common mapping; `null` means it sends nothing.
 */
function macKeyBytes(e: React.KeyboardEvent): Uint8Array | null | undefined {
  const encode = (s: string) => new TextEncoder().encode(s);
  if (e.metaKey) {
    // Cmd chords belong to the app and the system, bar the line-editing ones.
    if (e.ctrlKey || e.altKey || e.shiftKey) return null;
    switch (e.key) {
      case "ArrowLeft":
        return new Uint8Array([0x01]); // Ctrl+A, start of line
      case "ArrowRight":
        return new Uint8Array([0x05]); // Ctrl+E, end of line
      case "Backspace":
        return new Uint8Array([0x15]); // Ctrl+U, kill to start of line
    }
    return null;
  }
  if (e.altKey && !e.ctrlKey) {
    switch (e.key) {
      case "ArrowLeft":
        return encode("\x1bb");
      case "ArrowRight":
        return encode("\x1bf");
      case "Backspace":
        return encode("\x1b\x7f");
    }
    // Option composes the character (| ~ { } [ ] \ on a French layout): e.key
    // already is that character, typed as is rather than as Alt+key.
    if (e.key.length === 1) return encode(e.key);
  }
  return undefined;
}

export function keyEventToBytes(
  e: React.KeyboardEvent,
  mac: boolean = isMacOS,
): Uint8Array | null {
  if (mac) {
    const bytes = macKeyBytes(e);
    if (bytes !== undefined) return bytes;
  }
  if (e.ctrlKey && !e.altKey && !e.metaKey) {
    switch (e.key) {
      case "ArrowLeft":
        return new TextEncoder().encode("\x1b[1;5D");
      case "ArrowRight":
        return new TextEncoder().encode("\x1b[1;5C");
      case "ArrowUp":
        return new TextEncoder().encode("\x1b[1;5A");
      case "ArrowDown":
        return new TextEncoder().encode("\x1b[1;5B");
      // Ctrl+Backspace → Ctrl+W (backward-kill-word). PSReadLine, bash readline,
      // zsh, Claude Code all interpret 0x17 as "delete previous word".
      case "Backspace":
        return new Uint8Array([0x17]);
      // Ctrl+Delete → Alt+D (kill-word forward) in readline conventions.
      case "Delete":
        return new TextEncoder().encode("\x1bd");
      // Ctrl+Enter → CSI u (kitty keyboard encoding). A bare CR is
      // indistinguishable from Enter; Claude Code needs this to "send now" a
      // queued message. Ctrl+Shift+Enter keeps the Shift+Enter newline below.
      case "Enter":
        if (!e.shiftKey) return new TextEncoder().encode("\x1b[13;5u");
        break;
    }
  }
  switch (e.key) {
    case "Enter":
      // Shift+Enter sends ESC+CR (a.k.a. Alt-Enter) — Claude Code and most
      // readline-style apps interpret this as "newline without submit".
      return new TextEncoder().encode(e.shiftKey ? "\x1b\r" : "\r");
    case "Backspace":
      return new Uint8Array([0x7f]);
    case "Tab":
      return new TextEncoder().encode(e.shiftKey ? "\x1b[Z" : "\t");
    case "Escape":
      return new TextEncoder().encode("\x1b");
    case "ArrowUp":
      return new TextEncoder().encode("\x1b[A");
    case "ArrowDown":
      return new TextEncoder().encode("\x1b[B");
    case "ArrowRight":
      return new TextEncoder().encode("\x1b[C");
    case "ArrowLeft":
      return new TextEncoder().encode("\x1b[D");
    case "Home":
      return new TextEncoder().encode("\x1b[H");
    case "End":
      return new TextEncoder().encode("\x1b[F");
    case "PageUp":
      return new TextEncoder().encode("\x1b[5~");
    case "PageDown":
      return new TextEncoder().encode("\x1b[6~");
    case "Insert":
      return new TextEncoder().encode("\x1b[2~");
    case "Delete":
      return new TextEncoder().encode("\x1b[3~");
  }
  if (e.key.startsWith("F") && e.key.length <= 3) {
    const n = parseInt(e.key.slice(1), 10);
    if (n >= 1 && n <= 4) {
      return new TextEncoder().encode(`\x1bO${"PQRS"[n - 1]}`);
    }
    if (n >= 5 && n <= 12) {
      const map: Record<number, string> = {
        5: "15",
        6: "17",
        7: "18",
        8: "19",
        9: "20",
        10: "21",
        11: "23",
        12: "24",
      };
      return new TextEncoder().encode(`\x1b[${map[n]}~`);
    }
  }
  if (e.key.length === 1) {
    if (e.ctrlKey && !e.altKey && !e.metaKey) {
      const code = e.key.toLowerCase().charCodeAt(0);
      if (code >= 97 && code <= 122) return new Uint8Array([code - 96]);
      if (e.key === "@") return new Uint8Array([0x00]);
      if (e.key === "[") return new Uint8Array([0x1b]);
      if (e.key === "\\") return new Uint8Array([0x1c]);
      if (e.key === "]") return new Uint8Array([0x1d]);
      if (e.key === "^") return new Uint8Array([0x1e]);
      if (e.key === "_") return new Uint8Array([0x1f]);
      return null;
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey) {
      const enc = new TextEncoder().encode(e.key);
      const out = new Uint8Array(enc.length + 1);
      out[0] = 0x1b;
      out.set(enc, 1);
      return out;
    }
    return new TextEncoder().encode(e.key);
  }
  return null;
}

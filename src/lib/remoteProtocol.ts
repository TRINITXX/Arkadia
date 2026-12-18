/**
 * The messages on the phone's socket to Arkadia (see src-tauri `remote`),
 * shared by the web page (`src/mobile/remote.ts`) and the iPhone app
 * (`iphone/`), so both speak exactly what the server reads.
 */

import type { ChatEvent } from "@/lib/chat/chatProtocol";
import type { RemoteAction } from "@/lib/remoteActions";
import type { RemoteSnapshot } from "@/lib/remoteSnapshot";
import type { WakeRelay } from "@/mobile/wake";
import type { RenderPayload } from "@/types";

export type ClientMsg =
  | { t: "watch"; pane: string | null }
  /** The chat pane shown (null: none): its chat's events follow (`chat`).
   *  Its past comes from the `chatOpen` action. */
  | { t: "chat"; pane: string | null }
  | { t: "input"; pane: string; data: string }
  /** Writes spaced on the PC itself, so the PTY never merges them into a
   *  paste (REVIEW.md « Rafale de touches »). */
  | { t: "inputs"; pane: string; parts: string[]; gap_ms: number }
  | { t: "resize"; pane: string; cols: number; rows: number }
  | { t: "scroll"; pane: string; delta: number }
  /** Back to the live bottom (Claude Code's own ctrl+End on the alt screen). */
  | { t: "bottom"; pane: string }
  | { t: "wheel"; pane: string; col: number; row: number; button: 64 | 65 }
  | { t: "click"; pane: string; col: number; row: number }
  | { t: "action"; id: number; action: RemoteAction }
  | { t: "sessions"; id: number }
  | { t: "search"; id: number; query: string }
  | { t: "conv"; id: number; pane: string; generation: number; have: number }
  /** The picker's recent photos or downloads on the PC. */
  | { t: "files"; id: number; source: FileSource; limit: number }
  /** The last code block Claude wrote in the pane. */
  | { t: "code"; id: number; pane: string }
  /** The iPhone app's push token, for the panes it drives. */
  | { t: "push"; token: string }
  /** Client devices only (`clientDevices`): a desktop command run on the PC
   *  as its hidden `client` webview (src-tauri `remote::client::COMMANDS`),
   *  answered by `reply`. `args` as `invoke` takes them. */
  | { t: "invoke"; id: number; cmd: string; args?: Record<string, unknown> }
  /** Client devices only: forward this desktop event as `event`
   *  (`remote::client::EVENTS`), until `unlisten` or the socket closes. */
  | { t: "listen"; event: string }
  | { t: "unlisten"; event: string }
  /** Client devices only: whether Alexis is in front of the Mac (its
   *  shell's `arkadia-mac-state`). While he is, pc1 notifies the Mac and
   *  never the iPhone (src-tauri `remote::mac`). */
  | { t: "presence"; present: boolean }
  /** Peer links only (`/ws?peer=1`, the Mac's own Arkadia): its snapshot,
   *  the same shape as pc1's (src-tauri `remote::peer_link`). */
  | { t: "peerState"; state: RemoteSnapshot }
  /** Peer links only: the answer to pc1's `peerInvoke` or `peerAction`. */
  | { t: "peerReply"; id: number; result?: unknown; error?: string }
  /** Peer links only: an event of the Mac pc1 listens to (`peerListen`).
   *  Written exactly so, keys in this order: pc1 reads a frame without
   *  parsing it. */
  | { t: "peerEvent"; name: PeerEventName; payload: unknown };

/** Events pc1 hears from the Mac (src-tauri `peer_link::EVENTS`). */
export type PeerEventName =
  | "terminal-render"
  | "terminal-closed"
  | "terminal-cwd"
  | "terminal-bell"
  | "chat-event";

/** Commands pc1 runs on a Mac pane (src-tauri `peer_link::COMMANDS`). */
export type PeerCommand =
  | "send_input"
  | "resize_terminal"
  | "scroll_terminal"
  | "send_mouse_event"
  | "request_render"
  | "set_shown_panes"
  | "chat_command"
  /** Copy a selection and search a terminal, by `sessionId`. */
  | "get_text_range"
  | "search_terminal"
  /** The terminal's input rail, a pane named by `paneId`. */
  | "messages_only_get"
  | "messages_only_set"
  | "read_last_code_block"
  /** One part of an image or video of a chat, for the other machine's view
   *  (`src/lib/peerMedia.ts`). */
  | "peer_media_read"
  /** Whether a path a chat shows is a file or a folder on the machine that
   *  holds the pane (`{ paneId, path }`, answers a boolean). */
  | "peer_path_exists"
  /** One part of a file of this machine, written on the machine that holds
   *  the pane, whose path there comes back (`src/lib/peerUpload.ts`). */
  | "peer_upload"
  /** The path under the mouse in a terminal, found on the machine that
   *  holds the pane (`{ paneId, line, cwd, click }`), and the file of its
   *  `[Image #n]` tag there (`{ paneId, n }`). */
  | "resolve_path_in_pane"
  | "pasted_image_path";

/** What pc1 sends a peer link, besides the client device's messages. */
export type PeerServerMsg =
  | {
      t: "peerInvoke";
      id: number;
      cmd: PeerCommand;
      args: Record<string, unknown>;
    }
  /** On a Mac tab only (src-tauri `peer_link::ACTIONS`). */
  | { t: "peerAction"; id: number; action: { kind: "closeTab"; tabId: string } }
  | { t: "peerListen"; event: PeerEventName }
  | { t: "peerUnlisten"; event: PeerEventName };

/** pc1's page: the `peer-state` event and `peer_state` getter. `state` is
 *  the Mac's last snapshot, kept while it is away (its tabs then grey). */
export interface PeerStatePayload {
  connected: boolean;
  state: RemoteSnapshot | null;
}

/** pc1's page: the `peer-event` event, a Mac event that passed pc1's
 *  filter (frames of the Mac panes it shows, lines of the Mac's chats). */
export interface PeerEventPayload {
  name: PeerEventName;
  payload: unknown;
}

/** pc1's Chrome mirror (src-tauri `client::PEER_COMMANDS`): the Mac's own
 *  Arkadia calls it on a pane of pc1's, by its `invoke`. Never pc1 on the
 *  Mac, never the client page. Apart from `PeerCommand`, which goes the
 *  other way. */
export type ChromeMirrorCommand =
  | "chrome_mirror_open"
  | "chrome_mirror_close"
  | "chrome_mirror_input"
  | "chrome_mirror_resume"
  /** The globe on a pane of pc1's with no window: pc1 opens one, parked,
   *  and announces it (`chrome-mirror-ready`). */
  | "chrome_mirror_window";

/** `chrome_mirror_window`: the pane alone, one of pc1's snapshot; any other
 *  field is refused. pc1 takes the pane's account from its own tabs. */
export interface ChromeMirrorWindowArgs {
  paneId: string;
}

/** Its events (src-tauri `client::PEER_EVENTS`), heard by the Mac alone.
 *  Apart from `PeerEventName`, which goes the other way. */
export type ChromeMirrorEventName =
  | "chrome-mirror-frame"
  | "chrome-mirror-state"
  | "chrome-mirror-ready"
  | "chrome-mirror-gone"
  /** What the Mac copied in the filmed Chrome, for its clipboard. */
  | "chrome-mirror-clipboard";

/** `chrome_mirror_open`: the view's CSS size, 100 to 4000 each. Asked
 *  again every 10 s while the view shows. */
export interface ChromeMirrorOpenArgs {
  paneId: string;
  width: number;
  height: number;
}

/** One input event of the Mac's view, as pc1 takes it (src-tauri
 *  `client::mirror_input`, any other field refused): `x` and `y` fractions
 *  (0 to 1) of the picture, `modifiers` CDP's bits (0 to 15), `clickCount`
 *  0 to 3 (0 and `button: "none"` for a bare move), `dx` and `dy` within
 *  ±10000, `code` and `key` 32 characters at most, `text` 2000. */
export type ChromeMirrorInput =
  | {
      kind: "mouse";
      type: "move" | "down" | "up";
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
      code: string;
      key: string;
      modifiers: number;
    }
  | { kind: "text"; text: string };

/** `chrome_mirror_input`. */
export interface ChromeMirrorInputArgs {
  paneId: string;
  input: ChromeMirrorInput;
}

/** `chrome-mirror-frame`: one picture of the window, a JPEG in base64.
 *  `paneId` first (the relay reads it without parsing the picture). */
export interface ChromeMirrorFrame {
  paneId: string;
  data: string;
  width: number;
  height: number;
}

/** Where the mirror stands: filmed, paused by someone at pc1, closed, or
 *  refused (no Chrome window, Alexis away from the Mac, pc1 locked). */
export type ChromeMirrorState =
  | "live"
  | "paused-local"
  | "closed"
  | "no-window"
  | "mac-absent"
  | "locked"
  /** pc1 could not watch its own keyboard and mouse: it refuses to film. */
  | "hooks";

/** `chrome-mirror-state`. */
export interface ChromeMirrorStatePayload {
  paneId: string;
  state: ChromeMirrorState;
}

/** `chrome-mirror-clipboard`: text Chrome copied right after the Mac's
 *  Cmd+C, Cmd+X or left click, the filmed window in front, nobody at pc1
 *  (src-tauri `chrome_mirror::copy_for_mac`). Never pc1's clipboard
 *  otherwise. Outside the frame lane: none is merged. */
export interface ChromeMirrorClipboard {
  paneId: string;
  text: string;
}

export type FileSource = "photos" | "downloads";

/** One file of `files` (src-tauri `photos::FileEntry`). */
export interface RemoteFile {
  /** Absolute path: what gets typed into the prompt. */
  path: string;
  name: string;
  /** Last write, ms since the epoch. */
  mtime: number;
  size: number;
  is_dir: boolean;
  /** A still the `/thumb` route can preview. */
  is_image: boolean;
}

export type ServerMsg =
  | { t: "state"; state: RemoteSnapshot }
  | { t: "frame"; frame: RenderPayload }
  /** `encoding: "base64"`: `result` is a raw body (an `invoke` answered with
   *  bytes: an image, a font) as base64. */
  | {
      t: "reply";
      id: number;
      result?: unknown;
      error?: string;
      encoding?: "base64";
    }
  | { t: "event"; name: string; payload: unknown }
  | ({ t: "wake" } & WakeRelay)
  /**
   * An event of the chat shown, as the desktop page gets it, or one for this
   * phone alone (`to`: its replay, the answer to its own read).
   */
  | { t: "chat"; event: ChatEvent & { to?: string } }
  | { t: "error"; message: string }
  /**
   * A client device's session, cut because a newer one took its place (one
   * client session at a time, src-tauri `remote::client`). Sent last: the
   * page waits to be used again before reconnecting, or two client pages
   * would cut each other forever. Never sent to a phone.
   */
  | { t: "replaced" };

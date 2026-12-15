export type CellColor =
  | { kind: "default" }
  | { kind: "ansi"; idx: number }
  | { kind: "rgb"; value: string };

/**
 * Underline render style. 0 = none, 1 = single, 2 = double, 3 = curly,
 * 4 = dotted, 5 = dashed. Wire format from termwiz `Underline`.
 */
export type UnderlineStyle = 0 | 1 | 2 | 3 | 4 | 5;

export interface CellRun {
  text: string;
  fg: CellColor;
  bg: CellColor;
  bold: boolean;
  italic: boolean;
  /** 0 = none, others = style (see `UnderlineStyle`). */
  underline_style: UnderlineStyle;
  inverse: boolean;
  /** Optional — backend may omit on older versions. */
  strikethrough?: boolean;
  /** SGR 2 (faint/dim). Optional for backward compat with older payloads. */
  dim?: boolean;
  /** OSC 8 hyperlink target. */
  hyperlink?: string;
  /**
   * Visual cell width per char in this run: `1` for normal, `2` for CJK / emoji.
   * All chars in a run share the same width — runs split at width transitions.
   * Default `1` for backward compat with payloads pre-V1.8.
   */
  cell_width?: 1 | 2;
}

/**
 * Active mouse tracking protocol negotiated via DEC private modes.
 * 0 = none, 1 = X10 (1000), 2 = ButtonEvent (1002), 3 = AnyEvent (1003).
 */
export type MouseProtocol = 0 | 1 | 2 | 3;

export interface RenderPayload {
  session_id: string;
  cols: number;
  rows: number;
  cursor_row: number;
  cursor_col: number;
  cursor_visible: boolean;
  title: string;
  lines: CellRun[][];
  /** 0 = at the bottom (live). N = scrolled N lines into history. */
  scroll_offset: number;
  /** Maximum scroll offset (= scrollback length). 0 on alt screen. */
  scroll_max: number;
  /** Mouse tracking protocol the running app requested (0 = none). */
  mouse_protocol: MouseProtocol;
  /** True iff the running app enabled SGR encoding (mode 1006). */
  mouse_sgr: boolean;
  /** True iff the running app enabled bracketed paste (DEC mode 2004). */
  bracketed_paste: boolean;
  /**
   * Per visible row, the conversation message block it belongs to:
   * 0 = none, 1 = user (`❯`), 2 = Claude (white `●`). Optional for backward
   * compat with older payloads.
   */
  line_kinds?: number[];
}

export interface ClosedPayload {
  session_id: string;
}

export interface CwdPayload {
  session_id: string;
  cwd: string;
}

export interface BellPayload {
  session_id: string;
}

/** Background tasks a pane's Claude session still runs (notify hook count). */
export interface PaneBackgroundPayload {
  paneId: string;
  /** Subagents and workflows Claude will resume on. Null: not recounted, keep
   *  the last count and shells. */
  count: number | null;
  /** Background shells, counted apart: they never mean Claude will resume. */
  shells: number;
  /** Claude asked a ❓ question the user hasn't answered. Null: keep the last. */
  question: boolean | null;
}

export interface SearchHit {
  /** 0 = oldest scrollback line, scroll_max = visible row 0. */
  total_row: number;
  start_col: number;
  end_col: number;
}

export interface MessageMarker {
  /** Same convention as SearchHit: 0 = oldest scrollback line. */
  total_row: number;
  /** 1 = user message (`❯`), 2 = Claude message (white `●`). */
  kind: number;
}

/** The two machines Arkadia runs on: pc1 (Windows) and the Mac. */
export type Host = "pc1" | "mac";

export interface Project {
  id: string;
  name: string;
  path: string;
  color: string;
  order: number;
  /** null/undefined = ungrouped (rendered in the implicit "Ungrouped" section). */
  workspaceId?: string | null;
  /**
   * When ungrouped and placed somewhere amongst the root-level workspaces
   * (e.g. dragged into a gap between two workspaces), this carries the
   * project's position in the merged root list. Compared against
   * `Workspace.order`. Undefined → falls back to the bottom "Ungrouped" group.
   */
  rootOrder?: number;
  /**
   * Manual position in the sidepanel "Active" list (drag-reorder), persisted
   * per project so it survives across sessions. Undefined = never reordered →
   * sorts after every ordered project (see `lib/activeOrder.ts`).
   */
  activeOrder?: number;
  /** « Sur le Mac »: the project's new terminals open on the Mac, over ssh,
   *  in `macPath`. Off or undefined = on pc1. */
  onMac?: boolean;
  /** Its folder on the Mac, `~` allowed. Empty = the guess from `path`
   *  (`macFolderFor`). */
  macPath?: string;
  /** Set on a project that only the other machine has (its folder is absent
   *  here): the host it lives on. Absent = a project of this machine. */
  host?: Host;
}

export interface Workspace {
  id: string;
  name: string;
  icon?: string;
  order: number;
  collapsed: boolean;
}

/** Pane id == backend session_id (1:1). Renamed for sematic clarity in the tree. */
export type PaneId = string;

export interface PaneState {
  id: PaneId;
  title: string;
  /** Fixed name given by whoever opened the pane (`--tab-add --name`): shown
   *  in place of `title`, which keeps following the terminal underneath (see
   *  `paneTabTitle`). */
  label?: string;
  /** Live cwd reported by the shell via OSC 7 (null until the first prompt fires the hook). */
  cwd: string | null;
  /** Claude account the pane was launched on (fixed for its lifetime).
   *  Undefined = the main account. */
  accountId?: string;
  /** Set while the pane shows Claude as a chat (Agent SDK) rather than in its
   *  terminal; the pane's shell stays underneath, idle. */
  chat?: PaneChat;
}

/** A chat pane's conversation (see `useChatSession`). */
export interface PaneChat {
  /** Where Claude runs. */
  cwd: string;
  /** Its session, once known: a remount, a restore or the switch to the
   *  terminal goes on with it. */
  resume?: string;
  /** Start on the folder's latest session (the toolbar's `ccdr`). */
  continue?: boolean;
  /** Opened asleep (a project opened from the sidebar): its sessions to
   *  resume shown, no Claude Code until a letter is typed in its input or
   *  a session picked. Gone once it has a session. */
  asleep?: boolean;
  /** Its input's lock (the user's pick of 26/11/2026): the account it keeps
   *  at the usage limit, waited for till its reset, then « continue ». Kept
   *  across a relaunch; on the API credits, the account to go back to. */
  keepAccount?: string;
}

export type SplitDirection = "horizontal" | "vertical";

export type PaneTree =
  | { kind: "leaf"; paneId: PaneId }
  | {
      kind: "split";
      direction: SplitDirection;
      ratio: number;
      first: PaneTree;
      second: PaneTree;
    };

export interface Tab {
  id: string;
  projectId: string;
  tree: PaneTree;
  activePaneId: PaneId;
  panes: Record<PaneId, PaneState>;
  /** The machine the tab's panes run on. Absent = this machine; a tab of the
   *  other machine carries its host (`lib/remoteTabs.ts`). */
  host?: Host;
}

export interface ActionButton {
  id: string;
  kind: "action";
  label: string;
  icon: string;
  command: string;
  order: number;
  /**
   * Prompt-bar only: when true, the button's text is submitted with a trailing
   * Enter after insertion; when false/undefined it is only typed into the field
   * for the user to edit. Ignored by the top toolbar (which always runs its
   * command with a trailing Enter in a fresh tab).
   */
  submit?: boolean;
  /**
   * Prompt-bar only. "keys" makes the button send a captured keyboard shortcut
   * (raw PTY bytes in `keys`) instead of the `command` text. Absent/"text" =
   * send text. Ignored by the top toolbar.
   */
  mode?: "text" | "keys";
  /** Captured shortcut bytes for `mode === "keys"`, e.g. [27,91,90] = Shift+Tab. */
  keys?: number[];
  /** Human label for the captured shortcut, e.g. "Shift+Tab". */
  keysLabel?: string;
}

export interface FolderButton {
  id: string;
  kind: "folder";
  label: string;
  icon: string;
  children: ToolbarButton[];
  order: number;
}

export type ToolbarButton = ActionButton | FolderButton;

/** Root depth = 0. A folder at depth `MAX_FOLDER_DEPTH - 1` cannot contain folders. */
export const MAX_FOLDER_DEPTH = 3;

export interface TerminalFont {
  family: string;
  size: number;
}

export const DEFAULT_TERMINAL_FONT: TerminalFont = {
  family: "Maple Mono NF, Cascadia Code, Consolas, Courier New, monospace",
  size: 14,
};

export type PaletteId =
  | "wez"
  | "wezterm"
  | "dracula"
  | "solarized-dark"
  | "tokyo-night"
  | "custom";

export interface TerminalPalette {
  id: PaletteId;
  name: string;
  bg: string;
  fg: string;
  /** 16 colors: 0-7 normal, 8-15 bright. Used to resolve {kind: "ansi", idx}. */
  ansi: readonly string[];
}

/** Editable palette used when `paletteId === "custom"`. Persisted as-is. */
export interface CustomPalette {
  bg: string;
  fg: string;
  ansi: string[]; // length 16
}

export const DEFAULT_PALETTE_ID: PaletteId = "wez";

/**
 * Selectable app-background preset id. "noir" is the current flat-black look
 * (default); every other value is a blue/grey gradient with frosted-glass
 * chrome. Preset definitions live in `@/lib/backgrounds`.
 */
export type BackgroundId =
  | "noir"
  | "midnight"
  | "slate"
  | "graphite"
  | "ocean"
  | "violet"
  | "forest"
  | "bordeaux";

export const DEFAULT_BACKGROUND_ID: BackgroundId = "noir";

/**
 * URL scheme used to open `path:line:col` matches detected in the terminal.
 * `custom` lets the user provide an arbitrary `<scheme>://file/` prefix.
 */
export type EditorProtocol = "vscode" | "cursor" | "idea" | "fleet";

export const DEFAULT_EDITOR_PROTOCOL: EditorProtocol = "vscode";

/**
 * Default expand state of tool-call cards in the modern view:
 * `compact` = one line per tool, `preview` = header + a few output lines,
 * `full` = full output inline.
 */
export type ToolDensity = "compact" | "preview" | "full";

export const DEFAULT_TOOL_DENSITY: ToolDensity = "preview";

/**
 * Style of the background notification shown when Claude finishes / asks while
 * Arkadia is backgrounded:
 * `off` = no notification, `mirror` = full terminal-mirror popup (`PopupApp`),
 * `compact` = one-line "project · tab" toast (`NotifApp`).
 */
export type NotifStyle = "off" | "mirror" | "compact";

export const DEFAULT_NOTIF_STYLE: NotifStyle = "mirror";

/** Compact-notification window width (logical px), user-tunable via a slider. */
export const NOTIF_WIDTH_MIN = 260;
export const NOTIF_WIDTH_MAX = 560;
export const DEFAULT_NOTIF_WIDTH = 360;

/** Per-pane scrollback line cap — must mirror the Rust bounds in
 *  `terminal_state.rs` (`SCROLLBACK_CAP_MIN/MAX`, `DEFAULT_SCROLLBACK_CAP`). */
export const SCROLLBACK_LINES_MIN = 1_000;
export const SCROLLBACK_LINES_MAX = 100_000;
export const SCROLLBACK_LINES_DEFAULT = 20_000;

/**
 * Payload forwarded from the Rust single-instance callback when Arkadia is
 * relaunched with an action argv: `--wt-*` (from the `/w` and `/m` skills),
 * `--tab-add` (kind "tab": one more tab in an open project, running `run`) or
 * `--chat-add` (kind "chat": a chat opened behind, its prompt in `message`).
 * Mirrors the Rust `ExternalAction` struct field-for-field.
 */
export interface ExternalAction {
  /** `chat`: `message` holds the prompt read from `--prompt-file`. */
  kind: "add" | "remove" | "notify" | "tab" | "chat";
  path?: string;
  name?: string;
  color?: string;
  run?: string;
  after?: string;
  level?: "info" | "error";
  message?: string;
  prompt_file?: string;
}

/** A transient on-screen toast (external-action feedback). */
export interface Toast {
  id: string;
  level: "info" | "error";
  message: string;
}

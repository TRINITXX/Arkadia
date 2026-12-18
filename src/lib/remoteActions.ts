/**
 * What the phone companion asks the desktop window to do: everything that
 * changes desktop-owned state (tabs, accounts, settings) or runs a button.
 * Sent by the phone, relayed by the Rust server as `remote-action`, executed
 * by `App` with the same functions as the desktop UI.
 */

import type {
  ChatCommand,
  RewindPoint,
  SessionChoice,
} from "@/lib/chat/chatProtocol";
import type { McpAction, PagePanel } from "@/lib/chat/chatSlash";
import type { RewindMode } from "@/lib/chat/useSlashActions";
import type { Repeat } from "@/lib/reminders";
import type { PhoneReminders } from "@/lib/remoteReminders";
import type { ClaudeSession } from "@/lib/sessionsIndex";
import { findItem } from "@/lib/toolbarTree";
import type { ActionButton, SplitDirection, ToolbarButton } from "@/types";

/**
 * A chat command from the phone, `chatId` filled by the desktop. `paneId`
 * only on what the user does (writes, answers, stops…): it makes the phone
 * drive the tab (`remote::phone`), a mere read never does.
 */
export type PhoneChatCommand = ChatCommand extends infer C
  ? C extends { chatId: string }
    ? Omit<C, "chatId" | "to">
    : never
  : never;

/**
 * Who sent a slash action besides the phone: `peer`, the other machine's
 * window over the peer link (stamped by the receiving Rust). The owner then
 * hands the chat back to its desktop, as a command typed there would.
 */
export type ActionOrigin = "peer";

/** A split's place in a pane tree: 0 first, 1 second, from the root. */
export type SplitPath = (0 | 1)[];

export type RemoteAction =
  /** `chat`: as `runButton`'s, the new tab opens on a chat asleep. */
  | { kind: "newTab"; projectId: string; chat?: boolean }
  | { kind: "closeTab"; tabId: string }
  /** Toolbar button, in `paneId` when it sits on a bare prompt, else a new tab. */
  | {
      kind: "runButton";
      projectId: string;
      paneId: string | null;
      buttonId: string;
      /** The client shows chats (the iPhone app): Claude opens as one, as
       *  on the desktop. The old web page reads terminals only. */
      chat?: boolean;
      /** The other machine's toolbar, its switch pointing here: always a new
       *  tab (`paneId` null), stamped by the receiving Rust. */
      origin?: ActionOrigin;
    }
  | { kind: "promptButton"; paneId: string; buttonId: string }
  /** `chat`: as `runButton`'s. */
  | { kind: "resume"; session: ClaudeSession; chat?: boolean }
  | { kind: "setAccount"; accountId: string }
  | {
      kind: "updateAccount";
      accountId: string;
      label?: string;
      color?: string;
    }
  | { kind: "autoSwitch"; on: boolean }
  /**
   * The phone opens a chat pane: its life replayed to that phone. `restart`:
   * one ended starts again on its session (« Reprendre »); without it the
   * phone only catches up (`closed` when it isn't running).
   */
  | { kind: "chatOpen"; chatId: string; restart: boolean }
  | {
      kind: "chatCommand";
      chatId: string;
      paneId?: string;
      command: PhoneChatCommand;
    }
  /** Chat ⇄ terminal, as the desktop toolbar's switch. */
  | { kind: "chatToggle"; paneId: string }
  /** A chat's input lock (`PaneChat.keepAccount`), as the desktop's. */
  | { kind: "chatKeepAccount"; paneId: string; on: boolean }
  /**
   * The desktop's /resume, /rewind and /mcp for a chat the phone shows, with
   * the desktop's rules (`slashActions`, `mcpAction`): the lists to pick
   * from, then the pick. `paneId` on a pick: the phone drives the tab.
   */
  | { kind: "chatSessions"; chatId: string; origin?: ActionOrigin }
  | {
      kind: "chatResume";
      chatId: string;
      paneId: string;
      sessionId: string;
      /**
       * A handoff's « Reprendre l'ancienne en entier » (`slash.resume`'s
       * `whole`): read from the other machine only (`origin: "peer"`).
       */
      whole?: boolean;
      origin?: ActionOrigin;
    }
  | { kind: "chatRewindPoints"; chatId: string; origin?: ActionOrigin }
  | {
      kind: "chatRewind";
      chatId: string;
      paneId: string;
      /** The user message to go back before (`RewindPoint.uuid`). */
      before: string;
      mode: RewindMode;
      origin?: ActionOrigin;
    }
  | {
      kind: "chatMcp";
      chatId: string;
      paneId: string;
      server: string;
      action: McpAction;
      origin?: ActionOrigin;
    }
  /**
   * The other machine's tab menu on one of this machine's tabs: its Claude
   * panes onto `accountId` (null: the main account), as `switchTabAccount`,
   * the « Claude travaille encore » warning answered over there. Peer link
   * only (`peerActions.ts`), as the three below.
   */
  | { kind: "tabAccount"; tabId: string; accountId: string | null }
  /** A pane split, as the pane's own buttons split it. */
  | {
      kind: "splitPane";
      tabId: string;
      paneId: string;
      direction: SplitDirection;
    }
  /** A pane closed, as its own button closes it (nothing asked). */
  | { kind: "closePane"; tabId: string; paneId: string }
  /** A split's ratio, as a drag of its bar: `path` from the tab's root
   *  (`updateTreeRatio`), `ratio` kept within the drag's bounds. */
  | { kind: "setRatio"; tabId: string; path: SplitPath; ratio: number }
  /**
   * The iPhone's « Rappels » tab (`remoteReminders`), run by the desktop's
   * own reminder functions. The list: `history` reads « Faits » first, as
   * its tab opening does on the desktop; `query` filters « À venir » and
   * « Faits » (`searchReminders`).
   */
  | { kind: "remindersList"; history: boolean; query?: string }
  /** « Lancer » (one id, due or to come) or « Tout lancer » (several, due
   *  ones only, in order): the chats open on the PC behind the tab Alexis
   *  left there, the phone stays on its list. */
  | {
      kind: "reminderLaunch";
      ids: string[];
      /** The other machine's « Rappels », its switch pointing here
       *  (stamped by the receiving Rust). */
      origin?: ActionOrigin;
    }
  /** « Demain », « Dans une semaine » or a picked date: due at `at` (ISO
   *  UTC, worked out on the phone with `tomorrowAtNine` / `inOneWeek`). */
  | { kind: "reminderAt"; id: string; at: string }
  /** A series' rhythm (a `repeatPills` pill), null: a single one again. */
  | { kind: "reminderRepeat"; id: string; repeat: Repeat | null }
  /** « Supprimer », « Sauter cette fois » (`dismissed`), « Arrêter » (`stopped`). */
  | { kind: "reminderDrop"; id: string; outcome: "dismissed" | "stopped" }
  /** « Remettre en attente »: `doneId`, the history entry's id. */
  | { kind: "reminderRequeue"; doneId: string }
  /** « Ouvrir »: the tab of the chat it launched (`tabId`), its conversation
   *  resumed as a chat when no tab runs it any more. */
  | { kind: "reminderOpen"; doneId: string }
  /** « Voir tout »: the whole prompt (`text`); `done`, of a history entry. */
  | { kind: "reminderPrompt"; id: string; done: boolean }
  /**
   * The Mac page's artifact panel, closed on the desktop as its own buttons
   * close it: one item of tab `tabId`'s panel, or the whole panel. Client
   * devices only: Rust refuses them to the phone (`remote::server`).
   */
  | { kind: "artifactClose"; tabId: string; key: string }
  | { kind: "artifactClosePanel"; tabId: string };

/** `tabId`: the tab the phone should open next (new or reused). */
export interface RemoteActionResult {
  tabId?: string;
  error?: string;
  /** A prompt button of a chat pane that types without sending: its text,
   *  for the phone's own input (the chat's input lives on the phone). */
  text?: string;
  /** `chatSessions`: the folder's sessions, those open elsewhere marked. */
  sessions?: SessionChoice[];
  /** `chatRewindPoints`: the user's messages to go back before. */
  points?: RewindPoint[];
  /** `chatMcp`: a sign-in's page, opened in the PC's browser. */
  authUrl?: string;
  /** A chat's prompt button for /resume, /rewind or /mcp: the phone's sheet. */
  panel?: { name: PagePanel; query: string };
  /** `remindersList`: the menu, display-ready. A desktop built before
   *  14/12/2026 answers without it: the phone asks for its rebuild. */
  reminders?: PhoneReminders;
}

/** `remote-action` event payload (see src-tauri `remote::server`). */
export interface RelayedAction {
  client: number;
  id: number;
  action: RemoteAction;
}

/** The runnable button `id` in a toolbar tree, or null (missing, or a folder). */
export function actionButton(
  buttons: ToolbarButton[],
  id: string,
): ActionButton | null {
  const item = findItem(buttons, id)?.item;
  return item?.kind === "action" ? item : null;
}

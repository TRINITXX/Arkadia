/**
 * Arkadia's log (`popup.log`, `[ui] [session] …`) for what a launch does to
 * the tabs: the restore of the last session, a chat opened asleep, a chat
 * pane closed by its shell. A tab sometimes comes back as an empty chat after
 * a relaunch (16/12/2026: « GTA 6 Life App » lost its conversation, the
 * snapshot still held it), and nothing in the log said which path made it.
 */

import { invoke } from "@tauri-apps/api/core";
import type { PaneChat } from "@/types";

/** A pane's chat in a trace: its session, or what it opens on without one. */
export function chatTrace(chat: PaneChat | undefined): string {
  if (!chat) return "terminal";
  if (chat.resume) return `chat resume=${chat.resume}`;
  if (chat.continue) return "chat continue";
  return chat.asleep ? "chat asleep" : "chat new";
}

/** One line in Arkadia's log; a failed write is dropped. */
export function traceSession(message: string): void {
  void invoke("popup_log_ui", { msg: `[session] ${message}` }).catch(() => {});
}

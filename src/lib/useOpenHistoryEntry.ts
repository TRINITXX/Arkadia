import { useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openHistoryEntry, type OpenDeps } from "@/lib/reminderMenu";
import type { HistoryEntry } from "@/lib/reminders";
import type { ClaudeSession } from "@/lib/sessionsIndex";
import { useMounted } from "@/lib/useMounted";

/** What « Ouvrir » needs from the app (the rest `openHistoryEntry` finds itself). */
export type OpenTargets = Pick<
  OpenDeps,
  "openPane" | "findLivePane" | "openSession"
> & {
  onToast: (level: "info" | "error", message: string) => void;
};

/**
 * « Ouvrir » on a launched reminder (`openHistoryEntry`): its pane, else the
 * pane or the preview of its conversation, else a toast. `onOpened` once one
 * of them opened (the menu closes). Nothing opens, and no toast shows, once
 * the menu is gone.
 */
export function useOpenHistoryEntry(
  { openPane, findLivePane, openSession, onToast }: OpenTargets,
  onOpened: () => void,
) {
  const mounted = useMounted();
  return useCallback(
    async (entry: HistoryEntry) => {
      const result = await openHistoryEntry(entry, {
        openPane,
        findLivePane,
        findSession: (doneId) =>
          invoke<ClaudeSession | null>("reminder_find_session", { doneId }),
        openSession,
        alive: () => mounted.current,
      });
      if (result === "opened") onOpened();
      else if (result === "missing")
        onToast("error", "Conversation introuvable");
    },
    [openPane, findLivePane, openSession, onToast, onOpened, mounted],
  );
}

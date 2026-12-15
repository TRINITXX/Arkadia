import { useCallback, useEffect } from "react";
import type { ClientLink } from "@/client/clientLink";
import type { ClientSelectionApi } from "@/client/useClientSelection";
import type { ClientSessionsApi } from "@/client/useClientSessions";
import { startReminderPolling } from "@/lib/reminderStore";
import type { ClaudeSession } from "@/lib/sessionsIndex";
import { useMounted } from "@/lib/useMounted";
import type { OpenTargets } from "@/lib/useOpenHistoryEntry";
import type { LaunchChat, LaunchOnBrain } from "@/lib/useReminderLauncher";

export interface ClientRemindersApi extends OpenTargets {
  /** Unused: `launchOnBrain` launches (the button still asks for one). */
  onLaunch: LaunchChat;
  launchOnBrain: LaunchOnBrain;
}

/** This page opens no chat by itself. */
const launchNowhere: LaunchChat = () => Promise.resolve(null);

/**
 * The sidebar's « Rappels » on the client page: the desktop's menu on pc1's
 * reminders folder (read and edited through the relayed commands), whose
 * « Lancer » asks pc1 (`reminderLaunch`): a launch claims the reminder and
 * opens a chat, the brain's job. « Ouvrir » shows the pane on this page only,
 * else the conversation in the sessions overlay, as the desktop does.
 */
export function useClientReminders(
  link: ClientLink,
  selection: ClientSelectionApi,
  sessions: ClientSessionsApi,
  say: (message: string) => void,
): ClientRemindersApi {
  const { showPane } = selection;
  const { findLivePane, openSessions } = sessions;
  const mounted = useMounted();
  // The folder read at once, then on `reminders-changed` and every minute.
  useEffect(() => startReminderPolling(), []);

  const launchOnBrain = useCallback(
    async (ids: string[]) => {
      try {
        await link.act({ kind: "reminderLaunch", ids });
        return true;
      } catch (e) {
        if (mounted.current) say(e instanceof Error ? e.message : String(e));
        return false;
      }
    },
    [link, say, mounted],
  );
  const openSession = useCallback(
    (session: ClaudeSession) => openSessions(session),
    [openSessions],
  );
  const onToast = useCallback(
    (_level: "info" | "error", message: string) => say(message),
    [say],
  );

  return {
    onLaunch: launchNowhere,
    launchOnBrain,
    openPane: showPane,
    findLivePane,
    openSession,
    onToast,
  };
}

import { useCallback, useEffect, useRef, useState } from "react";
import { reminderProject, type Reminder } from "@/lib/reminders";
import {
  launchReminder,
  launchReminders,
  reminderView,
} from "@/lib/reminderStore";
import type { Project } from "@/types";

/** Opens a new chat tab in `project` and sends `prompt` as its first message;
 *  gives the id of its pane, null when the tab could not open. */
export type LaunchChat = (
  project: Project,
  prompt: string,
) => Promise<string | null>;

/**
 * « Lancer » for the reminders menu: where a reminder opens (its project,
 * else « Claude Desktop », else nowhere), one launch, and a run of several
 * (`running` while it lasts). A run goes on past the menu's closing: no state
 * is set once it is gone.
 */
export function useReminderLauncher(
  projects: readonly Project[],
  onLaunch: LaunchChat,
) {
  const [running, setRunning] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const target = useCallback(
    (reminder: Reminder) => reminderProject(projects, reminder.conversation),
    [projects],
  );

  const opener = useCallback(
    (reminder: Reminder) => {
      const where = target(reminder);
      return where ? () => onLaunch(where.project, reminder.prompt) : null;
    },
    [target, onLaunch],
  );

  const launchOne = useCallback(
    (reminder: Reminder) => {
      const open = opener(reminder);
      if (open) void launchReminder(reminder, open);
    },
    [opener],
  );

  const launchMany = useCallback(
    async (reminders: readonly Reminder[]) => {
      const { launching } = reminderView();
      setRunning(true);
      try {
        await launchReminders(
          reminders.filter((r) => !launching.has(r.id)),
          opener,
        );
      } finally {
        if (mounted.current) setRunning(false);
      }
    },
    [opener],
  );

  return { target, launchOne, launchMany, running };
}

export type ReminderLauncher = ReturnType<typeof useReminderLauncher>;

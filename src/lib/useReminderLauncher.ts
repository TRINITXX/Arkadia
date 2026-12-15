import { useCallback, useEffect, useRef, useState } from "react";
import { closesAfterLaunch } from "@/lib/reminderMenu";
import { reminderProject, type Reminder } from "@/lib/reminders";
import {
  launchElsewhere,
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

/** Asks the desktop window to launch the reminders `ids` (the client page,
 *  which may not claim one); false when it did not. */
export type LaunchOnBrain = (ids: string[]) => Promise<boolean>;

/** Whether one of `reminders` is due now: read before its launch. */
function anyDue(reminders: readonly Reminder[]): boolean {
  const { due } = reminderView();
  return reminders.some((r) => due.some((d) => d.id === r.id));
}

/**
 * « Lancer » for the reminders menu: where a reminder opens (its project,
 * else « Claude Desktop », else nowhere), one launch, and a run of several
 * (`running` while it lasts). A run goes on past the menu's closing: no state
 * is set once it is gone. `onCleared` closes the menu once a launch leaves
 * « À lancer » empty (`closesAfterLaunch`). With `launchOnBrain` (the client
 * page), the desktop window launches them (`launchElsewhere`), not this one.
 */
export function useReminderLauncher(
  projects: readonly Project[],
  onLaunch: LaunchChat,
  onCleared: () => void,
  launchOnBrain?: LaunchOnBrain,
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

  /** After a launch, unless the menu is already gone. */
  const closeIfCleared = useCallback(
    (launchedDue: boolean) => {
      if (mounted.current && closesAfterLaunch(launchedDue, reminderView()))
        onCleared();
    },
    [onCleared],
  );

  const launchOne = useCallback(
    async (reminder: Reminder) => {
      const open = opener(reminder);
      if (!open) return;
      const wasDue = anyDue([reminder]);
      const opened = launchOnBrain
        ? await launchElsewhere([reminder], launchOnBrain)
        : await launchReminder(reminder, open);
      closeIfCleared(wasDue && opened);
    },
    [opener, closeIfCleared, launchOnBrain],
  );

  const launchMany = useCallback(
    async (reminders: readonly Reminder[]) => {
      const { launching } = reminderView();
      const wasDue = anyDue(reminders);
      let opened = false;
      setRunning(true);
      const left = reminders.filter((r) => !launching.has(r.id));
      try {
        opened = launchOnBrain
          ? await launchElsewhere(
              left.filter((r) => opener(r) !== null),
              launchOnBrain,
            )
          : await launchReminders(left, opener);
      } finally {
        if (mounted.current) setRunning(false);
      }
      closeIfCleared(wasDue && opened);
    },
    [opener, closeIfCleared, launchOnBrain],
  );

  return { target, launchOne, launchMany, running };
}

export type ReminderLauncher = ReturnType<typeof useReminderLauncher>;

import { useCallback, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  launchTip,
  openHistoryEntry,
  REQUEUE_REFUSED,
} from "@/lib/reminderMenu";
import {
  dismissReminder,
  launchReminder,
  launchReminders,
  launchRunInProgress,
  refreshHistory,
  reminderView,
  requeueReminder,
  setReminderAt,
  setReminderRepeat,
  stopReminder,
  subscribeReminders,
  type ReminderView,
} from "@/lib/reminderStore";
import {
  reminderProject,
  type HistoryEntry,
  type Reminder,
} from "@/lib/reminders";
import type { RemoteAction, RemoteActionResult } from "@/lib/remoteActions";
import { hostName } from "@/lib/hostUi";
import { localHost } from "@/lib/remoteTabs";
import {
  phoneReminders,
  remindersSignal,
  type RemoteRemindersSignal,
} from "@/lib/remoteReminders";
import type { ClaudeSession } from "@/lib/sessionsIndex";
import type { Project } from "@/types";

/**
 * The desktop's side of the iPhone's « Rappels » tab (`remoteReminders`): the
 * signal the snapshot carries, and the phone's actions run by the very
 * functions the sidebar's menu calls.
 */

let last: {
  view: ReminderView;
  projects: readonly Project[];
  value: RemoteRemindersSignal;
} | null = null;

/**
 * The signal of the view and projects as they are. The view is rebuilt every
 * minute (its `now`), the signal only when the phone's picture would change:
 * the same object comes back meanwhile, so App does not render for the clock.
 */
function signalOf(projects: readonly Project[]): RemoteRemindersSignal {
  const view = reminderView();
  if (last?.view === view && last.projects === projects) return last.value;
  const next = remindersSignal(view, projects);
  const value =
    last && last.value.due === next.due && last.value.stamp === next.stamp
      ? last.value
      : next;
  last = { view, projects, value };
  return value;
}

/** For the snapshot (`remoteSnapshotInput`): the « Rappels » badge and stamp. */
export function useRemindersSignal(
  projects: readonly Project[],
): RemoteRemindersSignal {
  const get = useCallback(() => signalOf(projects), [projects]);
  return useSyncExternalStore(subscribeReminders, get);
}

/** The actions of the « Rappels » tab, narrowed from `RemoteAction`. */
export type ReminderAction = Extract<
  RemoteAction,
  {
    kind:
      | "remindersList"
      | "reminderLaunch"
      | "reminderAt"
      | "reminderRepeat"
      | "reminderDrop"
      | "reminderRequeue"
      | "reminderOpen"
      | "reminderPrompt";
  }
>;

/** What App lends: its projects and the ways to open, find and resume a chat. */
export interface ReminderActionDeps {
  projects: readonly Project[];
  /** Opens a chat tab behind the one on screen, `prompt` as first message;
   *  gives its pane's id, null when it could not open. */
  launch: (project: Project, prompt: string) => Promise<string | null>;
  tabOfPane: (paneId: string) => string | null;
  findLivePane: (session: ClaudeSession) => Promise<string | null>;
  /** The phone's « resume », as a chat (a tab already running it is reused). */
  resumeAsChat: (session: ClaudeSession) => Promise<RemoteActionResult>;
}

const NOT_FOUND = "Rappel introuvable";

/**
 * How long a phone's « Lancer » waits for its chat: under the 20 s the phone
 * gives an answer, so a launch that fails says so on the phone. One that
 * takes longer answers at once and goes on: the phone follows `launching`.
 */
const LAUNCH_WAIT_MS = 12_000;

/** The launch's result, or `null` once `LAUNCH_WAIT_MS` went by first. */
function awaitLaunch(launch: Promise<boolean>): Promise<boolean | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), LAUNCH_WAIT_MS);
  });
  return Promise.race([
    launch.catch((e: unknown) => {
      console.error("[reminders] phone launch", e);
      return false;
    }),
    late,
  ]).finally(() => clearTimeout(timer));
}

/** A reminder of « À lancer », else of « À venir ». */
function findAlive(id: string): Reminder | undefined {
  const { due, upcoming } = reminderView();
  return due.find((r) => r.id === id) ?? upcoming.find((r) => r.id === id);
}

/** An entry of the history, read again once if it is not there yet (the
 *  phone may ask before the desktop ever read `done\`). */
async function findEntry(id: string): Promise<HistoryEntry | undefined> {
  const find = () => reminderView().history.find((h) => h.id === id);
  const known = find();
  if (known) return known;
  await refreshHistory();
  return find();
}

export async function runReminderAction(
  action: ReminderAction,
  deps: ReminderActionDeps,
): Promise<RemoteActionResult> {
  switch (action.kind) {
    case "remindersList": {
      if (action.history) await refreshHistory();
      return {
        reminders: phoneReminders(reminderView(), deps.projects, {
          history: action.history,
          query: action.query ?? "",
        }),
      };
    }
    case "reminderLaunch": {
      // The machine that answers: the phone or the other machine reads it.
      const here = hostName(localHost());
      // Where a reminder opens, as the menu's launcher finds it.
      const opener = (r: Reminder) => {
        const where = reminderProject(deps.projects, r.conversation);
        return where ? () => deps.launch(where.project, r.prompt) : null;
      };
      if (action.ids.length === 1) {
        const r = findAlive(action.ids[0]);
        if (!r) return { error: NOT_FOUND };
        const open = opener(r);
        if (!open) return { error: launchTip(r.conversation, null) };
        const opened = await awaitLaunch(launchReminder(r, open));
        return opened === false
          ? { error: `Conversation non ouverte sur ${here}` }
          : {};
      }
      const { due } = reminderView();
      const dues = action.ids.flatMap((id) => {
        const r = due.find((d) => d.id === id);
        return r ? [r] : [];
      });
      if (dues.length === 0) return { error: NOT_FOUND };
      // One run at a time (`launchReminders`): its refusal is no failure.
      if (launchRunInProgress())
        return {
          error: `Des rappels sont déjà en cours de lancement sur ${here}`,
        };
      const opened = await awaitLaunch(launchReminders(dues, opener));
      return opened === false
        ? { error: `Des rappels n'ont pas été lancés, voir ${here}` }
        : {};
    }
    case "reminderAt": {
      const r = findAlive(action.id);
      if (!r) return { error: NOT_FOUND };
      if (Number.isNaN(Date.parse(action.at)))
        return { error: "Date invalide" };
      await setReminderAt(r, action.at);
      return {};
    }
    case "reminderRepeat": {
      const r = findAlive(action.id);
      if (!r) return { error: NOT_FOUND };
      await setReminderRepeat(r, action.repeat);
      return {};
    }
    case "reminderDrop": {
      const r = findAlive(action.id);
      if (!r) return { error: NOT_FOUND };
      await (action.outcome === "stopped"
        ? stopReminder(r)
        : dismissReminder(r));
      return {};
    }
    case "reminderRequeue": {
      const entry = await findEntry(action.doneId);
      if (!entry) return { error: NOT_FOUND };
      return (await requeueReminder(entry)) ? {} : { error: REQUEUE_REFUSED };
    }
    case "reminderOpen": {
      const entry = await findEntry(action.doneId);
      if (!entry) return { error: NOT_FOUND };
      // Nothing is brought forward on the PC: the pane's tab, or the session,
      // is for the phone to show.
      const found: { tabId?: string; session?: ClaudeSession } = {};
      const result = await openHistoryEntry(entry, {
        openPane: (paneId) => {
          const tabId = deps.tabOfPane(paneId);
          if (tabId === null) return false;
          found.tabId = tabId;
          return true;
        },
        findLivePane: deps.findLivePane,
        findSession: (doneId) =>
          invoke<ClaudeSession | null>("reminder_find_session", { doneId }),
        openSession: (session) => {
          found.session = session;
        },
        alive: () => true,
      });
      if (result === "missing") return { error: "Conversation introuvable" };
      // The conversation is not in a tab any more: resumed, as a chat.
      if (found.session) return deps.resumeAsChat(found.session);
      return found.tabId ? { tabId: found.tabId } : { error: NOT_FOUND };
    }
    case "reminderPrompt": {
      const prompt = action.done
        ? (await findEntry(action.id))?.prompt
        : findAlive(action.id)?.prompt;
      return prompt === undefined ? { error: NOT_FOUND } : { text: prompt };
    }
  }
}

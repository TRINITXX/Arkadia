import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { subscribeStable } from "@/lib/tauriEvents";
import {
  anchorOf,
  dueReminders,
  readHistory,
  readReminders,
  upcomingReminders,
  type HistoryEntry,
  type Reminder,
  type ReminderOutcome,
  type Repeat,
} from "@/lib/reminders";

/**
 * The reminders folder as Arkadia reads it: at its start, as soon as a file
 * changes there (`reminders-changed`), when the earliest reminder to come
 * falls due, and every minute as a fallback (`startReminderPolling`, from
 * App: the sidebar may be folded), Arkadia not being open all the time. The
 * ones due, those to come and those being
 * launched, for the sidebar's « Rappels » and the dot of the folded
 * sidebar's button. The history (`done\`) is read when asked for
 * (`refreshHistory`), not every minute.
 */
export interface ReminderView {
  due: readonly Reminder[];
  /** Alive but not due yet, the soonest first. */
  upcoming: readonly Reminder[];
  /** The history, the latest first; empty until `refreshHistory` read it. */
  history: readonly HistoryEntry[];
  /** When `due` was worked out (epoch ms). */
  now: number;
  /** Ids « Lancer » is opening: their buttons wait. */
  launching: ReadonlySet<string>;
}

const POLL_MS = 60_000;
/** The longest delay `setTimeout` takes (2^31 - 1 ms, about 24.8 days). */
const MAX_TIMER_MS = 2_147_483_647;

let all: readonly Reminder[] = [];
let history: readonly HistoryEntry[] = [];
let launching: ReadonlySet<string> = new Set();
let view: ReminderView = {
  due: [],
  upcoming: [],
  history,
  now: Date.now(),
  launching,
};
/** Whether the history was ever asked for: only then do actions read it again. */
let historyAsked = false;
const listeners = new Set<() => void>();
/**
 * Bumped by every action, before and after it writes: a read of the folder
 * (or of the history) started before the latest bump may predate it, so it is
 * dropped, never shown over it.
 */
let generation = 0;

function recompute(): void {
  const now = Date.now();
  view = {
    due: dueReminders(all, now),
    upcoming: upcomingReminders(all, now),
    history,
    now,
    launching,
  };
  for (const l of listeners) l();
}

/** The folder's reminders as read (the dev preview gives its own). */
export function publishReminders(next: readonly Reminder[]): void {
  all = next;
  recompute();
}

/** The history as read (the dev preview gives its own). */
export function publishHistory(next: readonly HistoryEntry[]): void {
  history = next;
  recompute();
}

/** Reads the folder again; on a failure the list stays, time moves on. */
export function refreshReminders(): Promise<void> {
  const started = generation;
  return invoke<unknown>("reminders_list").then(
    (raw) => {
      if (started === generation) publishReminders(readReminders(raw));
      else recompute();
    },
    () => recompute(),
  );
}

/** Reads `done\` again (the « Faits » tab, when it opens); on a failure the
 *  history stays. A read an action overtook is dropped and made again. */
export function refreshHistory(): Promise<void> {
  historyAsked = true;
  const started = generation;
  return invoke<unknown>("reminders_history").then(
    (raw) => {
      if (started === generation) publishHistory(readHistory(raw));
      else return refreshHistory();
    },
    (e: unknown) => console.error("[reminders] history", e),
  );
}

/** What an action that moves a file into or out of `done\` ends with: the
 *  history is read again, if it was ever read. */
function rereadHistory(): Promise<void> {
  return historyAsked ? refreshHistory() : Promise.resolve();
}

/**
 * Reads the folder now, then when Rust says it changed (`reminders-changed`,
 * a file came, went or changed), when the soonest reminder to come falls due,
 * and every minute as the fallback, until the returned stop.
 */
export function startReminderPolling(): () => void {
  void refreshReminders();
  const timer = setInterval(() => void refreshReminders(), POLL_MS);
  const unlisten = subscribeStable<void>(listen, "reminders-changed", () => {
    void Promise.all([refreshReminders(), rereadHistory()]);
  });
  // One timer, on the earliest `at` still ahead: re-armed whenever the list
  // changes, so a reminder due at 9:00 shows at 9:00, not up to a minute later.
  let wake: ReturnType<typeof setTimeout> | undefined;
  let wakeAt: number | undefined;
  const arm = () => {
    const now = Date.now();
    let next: number | undefined;
    for (const r of all) {
      const at = Date.parse(r.at);
      if (at > now && (next === undefined || at < next)) next = at;
    }
    if (next === wakeAt) return;
    clearTimeout(wake);
    wakeAt = next;
    wake =
      next === undefined
        ? undefined
        : setTimeout(
            () => {
              // Spent: the read re-arms for the next one (or this one, if
              // the delay was clamped or the timer fired early).
              wakeAt = undefined;
              void refreshReminders();
            },
            Math.min(Math.max(next - now, 0), MAX_TIMER_MS),
          );
  };
  listeners.add(arm);
  arm();
  return () => {
    clearInterval(timer);
    unlisten();
    listeners.delete(arm);
    clearTimeout(wake);
  };
}

export function reminderView(): ReminderView {
  return view;
}

/** Calls `cb` whenever the view changes (what `useReminders` hooks onto). */
export function subscribeReminders(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useReminders(): ReminderView {
  return useSyncExternalStore(subscribeReminders, reminderView);
}

function setLaunching(id: string, on: boolean): void {
  const next = new Set(launching);
  if (on) next.add(id);
  else next.delete(id);
  launching = next;
  recompute();
}

/**
 * « Lancer »: the reminder is claimed first (its file moves to `done\`, a
 * claim that fails once another took it), then `open` starts its chat and
 * gives the pane it opened, noted on the history entry. A refused claim opens
 * nothing and reads the folder again; a chat that could not open (`open`
 * gives null) gives the reminder back as it was. A series stays, re-armed:
 * the folder is read again once its chat is open. A reminder not due yet can
 * be launched: the claim does not look at `at`. Gives true once its chat is
 * open, false when nothing opened.
 */
export async function launchReminder(
  reminder: Reminder,
  open: () => Promise<string | null>,
): Promise<boolean> {
  const { id } = reminder;
  if (launching.has(id)) return false;
  generation++;
  setLaunching(id, true);
  try {
    let doneId: string;
    try {
      doneId = await invoke<string>("reminder_claim", {
        id,
        outcome: "launched",
      });
    } catch (e) {
      console.error("[reminders] claim", e);
      generation++;
      await refreshReminders();
      return false;
    }
    // A read of the folder started during the claim may list it again.
    generation++;
    all = all.filter((r) => r.id !== id);
    let paneId: string | null = null;
    try {
      paneId = await open();
    } catch (e) {
      console.error("[reminders] open", e);
    }
    if (paneId === null) {
      await invoke("reminder_unclaim", { doneId }).catch((e: unknown) =>
        console.error("[reminders] unclaim", e),
      );
      generation++;
      await refreshReminders();
      return false;
    }
    await invoke("reminder_note_pane", { doneId, paneId }).catch((e: unknown) =>
      console.error("[reminders] note pane", e),
    );
    if (reminder.repeat) {
      generation++;
      await refreshReminders();
    }
    return true;
  } finally {
    generation++;
    setLaunching(id, false);
    await rereadHistory();
  }
}

/**
 * « Lancer » and « Tout lancer » when another window opens the chats (the
 * client page asks pc1, `reminderLaunch`): the reminders wait as they would
 * here while `run` asks for it, then the folder and the history are read
 * again. No claim here: the launching window makes it. Gives what `run`
 * gives, false when every reminder was already being launched.
 */
export async function launchElsewhere(
  reminders: readonly Reminder[],
  run: (ids: string[]) => Promise<boolean>,
): Promise<boolean> {
  const ids = reminders.map((r) => r.id).filter((id) => !launching.has(id));
  if (ids.length === 0) return false;
  generation++;
  launching = new Set([...launching, ...ids]);
  recompute();
  try {
    return await run(ids);
  } finally {
    // Read first: released before the read lands, a launched row would
    // offer « Lancer » again for a round trip (a series' next passage).
    generation++;
    try {
      await Promise.all([refreshReminders(), rereadHistory()]);
    } finally {
      const next = new Set(launching);
      for (const id of ids) next.delete(id);
      launching = next;
      recompute();
    }
  }
}

/**
 * « Tout lancer »: each reminder in turn, one chat each, in the list's order.
 * `open` gives null for a reminder no project fits: it stays in the list.
 * One run at a time, the sidebar folded and unfolded meanwhile included.
 * Each reminder is checked against the list as it is now: one put off or
 * launched by its own row while the others open is left alone. Gives true
 * when it opened chats and none failed.
 */
let launchingAll = false;

/** Whether a « Tout lancer » run is opening its chats: a second waits. */
export function launchRunInProgress(): boolean {
  return launchingAll;
}

export async function launchReminders(
  reminders: readonly Reminder[],
  open: (reminder: Reminder) => (() => Promise<string | null>) | null,
): Promise<boolean> {
  if (launchingAll) return false;
  launchingAll = true;
  let opened = 0;
  let failed = false;
  try {
    for (const reminder of reminders) {
      if (!view.due.some((r) => r.id === reminder.id)) continue;
      if (launching.has(reminder.id)) continue;
      const opener = open(reminder);
      if (!opener) continue;
      if (await launchReminder(reminder, opener)) opened++;
      else failed = true;
    }
    return opened > 0 && !failed;
  } finally {
    launchingAll = false;
  }
}

/**
 * Out of the list, no chat opened: « × » (`dismissed`) and « Arrêter »
 * (`stopped`). The file moves to `done\` as « Lancer » claims it; a refused
 * claim (another took it) reads the folder again. A series that is dismissed
 * comes back later, re-armed: the folder is read again.
 */
async function claimAway(
  reminder: Reminder,
  outcome: ReminderOutcome,
): Promise<void> {
  const { id } = reminder;
  if (launching.has(id)) return;
  generation++;
  publishReminders(all.filter((r) => r.id !== id));
  try {
    await invoke("reminder_claim", { id, outcome });
    generation++;
    if (reminder.repeat && outcome !== "stopped") {
      await refreshReminders();
    } else {
      // A read started during the claim may have listed it again.
      publishReminders(all.filter((r) => r.id !== id));
    }
  } catch (e) {
    console.error(`[reminders] ${outcome}`, e);
    generation++;
    await refreshReminders();
  }
  await rereadHistory();
}

/** « × »: this passage is dropped; a series comes back at its next date. */
export function dismissReminder(reminder: Reminder): Promise<void> {
  return claimAway(reminder, "dismissed");
}

/** « Arrêter »: a series ends, a single reminder is dropped for good. */
export function stopReminder(reminder: Reminder): Promise<void> {
  return claimAway(reminder, "stopped");
}

/** « Demain », « Dans une semaine », a picked date: due at `at` (ISO UTC). */
export async function setReminderAt(
  reminder: Reminder,
  at: string,
): Promise<void> {
  if (launching.has(reminder.id)) return;
  generation++;
  // Rust pins a series' rhythm on the `at` it had: the label keeps its weekday.
  publishReminders(
    all.map((r) =>
      r.id === reminder.id
        ? {
            ...r,
            at,
            ...(r.repeat ? { anchorAt: r.anchorAt ?? anchorOf(r.at) } : {}),
          }
        : r,
    ),
  );
  try {
    await invoke("reminder_set_at", { id: reminder.id, at });
    generation++;
  } catch (e) {
    console.error("[reminders] set at", e);
    generation++;
    await refreshReminders();
  }
}

/**
 * Makes it a series, or (`null`) a single reminder again. A new rhythm keeps
 * the passages left (`times`) of the series it replaces.
 */
export async function setReminderRepeat(
  reminder: Reminder,
  rhythm: Repeat | null,
): Promise<void> {
  if (launching.has(reminder.id)) return;
  const times = rhythm?.times ?? reminder.repeat?.times;
  const repeat = rhythm && { ...rhythm, ...(times ? { times } : {}) };
  generation++;
  publishReminders(
    all.map((r) => {
      if (r.id !== reminder.id) return r;
      // A new rhythm starts from the date the reminder has now.
      const { repeat: _old, anchorAt: _anchor, ...rest } = r;
      return repeat ? { ...rest, repeat } : rest;
    }),
  );
  try {
    await invoke("reminder_set_repeat", { id: reminder.id, repeat });
    generation++;
  } catch (e) {
    console.error("[reminders] set repeat", e);
    generation++;
    await refreshReminders();
  }
}

/**
 * « Remettre en attente »: the entry leaves the history and is due again at
 * once. False when it was refused (a reminder already has its id): the
 * history and the folder are read again.
 */
export async function requeueReminder(entry: HistoryEntry): Promise<boolean> {
  generation++;
  history = history.filter((h) => h.id !== entry.id);
  recompute();
  try {
    await invoke("reminder_requeue", { doneId: entry.id });
    generation++;
    await refreshReminders();
    return true;
  } catch (e) {
    console.error("[reminders] requeue", e);
    generation++;
    await Promise.all([refreshReminders(), refreshHistory()]);
    return false;
  }
}

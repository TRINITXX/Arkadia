import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  dismissReminder,
  launchElsewhere,
  launchReminder,
  launchReminders,
  publishHistory,
  publishReminders,
  refreshHistory,
  refreshReminders,
  reminderView,
  requeueReminder,
  setReminderAt,
  setReminderRepeat,
  startReminderPolling,
  stopReminder,
} from "@/lib/reminderStore";
import type { HistoryEntry, Reminder } from "@/lib/reminders";

const calls: string[] = [];
/** Each call's command and arguments. */
const sent: [string, unknown][] = [];
/** Each command's answer; `reminders_list` may wait for `answerList`. */
let replies: Record<string, () => Promise<unknown>>;
let answerList: (list: Reminder[]) => void;

const due: Reminder = {
  id: "r1",
  conversation: "Arkadia",
  subject: "Rappel : lire la sonde",
  prompt: "Lis la sonde.",
  at: new Date(Date.now() - 60_000).toISOString(),
};

const entry: HistoryEntry = { ...due, id: "h1", outcome: "launched" };

beforeEach(() => {
  calls.length = 0;
  sent.length = 0;
  replies = {};
  vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) => {
    calls.push(cmd);
    sent.push([cmd, args]);
    if (cmd === "reminders_list")
      return new Promise((resolve) => (answerList = resolve));
    if (cmd === "reminder_claim" && !replies[cmd])
      return Promise.resolve("done-1") as never;
    return (replies[cmd] ?? (() => Promise.resolve()))() as Promise<never>;
  });
  publishReminders([due]);
  publishHistory([]);
});

const ids = () => reminderView().due.map((r) => r.id);
const argsOf = (cmd: string) => sent.find(([c]) => c === cmd)?.[1];

describe("reminderStore", () => {
  it("drops a folder read started before « Demain »", async () => {
    const read = refreshReminders();
    await setReminderAt(due, new Date(Date.now() + 86_400_000).toISOString());
    answerList([due]);
    await read;
    expect(ids()).toEqual([]);
  });

  it("« × » takes the reminder out of the list without a chat, even past a read started before", async () => {
    const read = refreshReminders();
    await dismissReminder(due);
    answerList([due]);
    await read;
    expect(calls).toEqual(["reminders_list", "reminder_claim"]);
    expect(argsOf("reminder_claim")).toEqual({
      id: "r1",
      outcome: "dismissed",
    });
    expect(ids()).toEqual([]);
  });

  it("« × » keeps the reminder out when a read starts during its claim", async () => {
    let finishClaim = () => {};
    replies.reminder_claim = () =>
      new Promise<void>((resolve) => (finishClaim = resolve));
    const dismiss = dismissReminder(due);
    const read = refreshReminders();
    answerList([due]);
    await read;
    finishClaim();
    await dismiss;
    expect(ids()).toEqual([]);
  });

  it("opens nothing when another took the reminder first", async () => {
    replies.reminder_claim = () => Promise.reject(new Error("déjà pris"));
    const open = vi.fn(() => Promise.resolve<string | null>("p1"));
    const launch = launchReminder(due, open);
    await vi.waitFor(() => expect(calls).toContain("reminders_list"));
    answerList([]);
    await launch;
    expect(open).not.toHaveBeenCalled();
    expect(ids()).toEqual([]);
  });

  it("« Tout lancer » opens one chat after the other, skipping a reminder without project", async () => {
    const other: Reminder = { ...due, id: "r2" };
    const lost: Reminder = { ...due, id: "r3" };
    publishReminders([due, lost, other]);
    const opened: string[] = [];
    let finishFirst = () => {};
    const run = launchReminders([due, lost, other], (reminder) =>
      reminder.id === "r3"
        ? null
        : () => {
            opened.push(reminder.id);
            if (reminder.id !== "r1") return Promise.resolve("p");
            return new Promise<string | null>((resolve) => {
              finishFirst = () => resolve("p");
            });
          },
    );
    await vi.waitFor(() => expect(opened).toEqual(["r1"]));
    // r2 waits for r1's chat to be open.
    expect(calls.filter((c) => c === "reminder_claim")).toHaveLength(1);
    finishFirst();
    expect(await run).toBe(true);
    expect(opened).toEqual(["r1", "r2"]);
    expect(ids()).toEqual(["r3"]);
  });

  it("« Tout lancer » says when one of its chats could not open", async () => {
    const other: Reminder = { ...due, id: "r2" };
    publishReminders([due, other]);
    const run = launchReminders(
      [due, other],
      (reminder) => () => Promise.resolve(reminder.id === "r1" ? null : "p"),
    );
    await vi.waitFor(() => expect(calls).toContain("reminders_list"));
    answerList([due]);
    expect(await run).toBe(false);
  });

  it("« Tout lancer » leaves alone a reminder put off while the others open", async () => {
    const later: Reminder = { ...due, id: "r2" };
    publishReminders([due, later]);
    let finishFirst = () => {};
    const opened: string[] = [];
    const run = launchReminders([due, later], (reminder) => () => {
      opened.push(reminder.id);
      return new Promise<string | null>((resolve) => {
        finishFirst = () => resolve("p");
      });
    });
    await vi.waitFor(() => expect(opened).toEqual(["r1"]));
    await setReminderAt(later, new Date(Date.now() + 86_400_000).toISOString());
    finishFirst();
    await run;
    expect(opened).toEqual(["r1"]);
    expect(calls.filter((c) => c === "reminder_claim")).toHaveLength(1);
  });

  it("claims before opening, and gives back a chat that could not open", async () => {
    const launch = launchReminder(due, () => {
      calls.push("open");
      return Promise.resolve(null);
    });
    await vi.waitFor(() => expect(calls).toContain("reminders_list"));
    answerList([due]);
    expect(await launch).toBe(false);
    expect(calls).toEqual([
      "reminder_claim",
      "open",
      "reminder_unclaim",
      "reminders_list",
    ]);
    expect(argsOf("reminder_claim")).toEqual({ id: "r1", outcome: "launched" });
    expect(argsOf("reminder_unclaim")).toEqual({ doneId: "done-1" });
    expect(ids()).toEqual(["r1"]);
  });

  it("notes the pane its chat opened on the history entry", async () => {
    const opened = await launchReminder(due, () => {
      calls.push("open");
      return Promise.resolve("pane-9");
    });
    expect(opened).toBe(true);
    expect(calls).toEqual(["reminder_claim", "open", "reminder_note_pane"]);
    expect(argsOf("reminder_note_pane")).toEqual({
      doneId: "done-1",
      paneId: "pane-9",
    });
    expect(ids()).toEqual([]);
  });

  it("reads the folder again once a series is launched, for its next date", async () => {
    const series: Reminder = { ...due, repeat: { every: 1, unit: "day" } };
    publishReminders([series]);
    const launch = launchReminder(series, () => Promise.resolve("pane-9"));
    await vi.waitFor(() => expect(calls).toContain("reminders_list"));
    const next = {
      ...series,
      at: new Date(Date.now() + 3_600_000).toISOString(),
    };
    answerList([next]);
    await launch;
    expect(ids()).toEqual([]);
    expect(reminderView().upcoming.map((r) => r.id)).toEqual(["r1"]);
  });

  it("launches a reminder not due yet", async () => {
    const later: Reminder = {
      ...due,
      id: "r9",
      at: new Date(Date.now() + 86_400_000).toISOString(),
    };
    publishReminders([later]);
    expect(reminderView().upcoming.map((r) => r.id)).toEqual(["r9"]);
    await launchReminder(later, () => Promise.resolve("pane-9"));
    expect(argsOf("reminder_claim")).toEqual({ id: "r9", outcome: "launched" });
    expect(reminderView().upcoming).toEqual([]);
  });

  it("« Arrêter » claims it as stopped and leaves it out for good", async () => {
    const series: Reminder = { ...due, repeat: { every: 1, unit: "day" } };
    publishReminders([series]);
    await stopReminder(series);
    expect(calls).toEqual(["reminder_claim"]);
    expect(argsOf("reminder_claim")).toEqual({ id: "r1", outcome: "stopped" });
    expect(reminderView().due).toEqual([]);
    expect(reminderView().upcoming).toEqual([]);
  });

  it("« × » on a series reads the folder again for its next date", async () => {
    const series: Reminder = { ...due, repeat: { every: 1, unit: "day" } };
    publishReminders([series]);
    const dismiss = dismissReminder(series);
    await vi.waitFor(() => expect(calls).toContain("reminders_list"));
    answerList([
      { ...series, at: new Date(Date.now() + 3_600_000).toISOString() },
    ]);
    await dismiss;
    expect(reminderView().upcoming.map((r) => r.id)).toEqual(["r1"]);
  });

  it("sets a date or a rhythm at once, and reads the folder again on a refusal", async () => {
    const at = new Date(Date.now() + 7 * 86_400_000).toISOString();
    await setReminderAt(due, at);
    expect(argsOf("reminder_set_at")).toEqual({ id: "r1", at });
    expect(reminderView().upcoming.map((r) => r.id)).toEqual(["r1"]);
    const repeat = { every: 2, unit: "week" } as const;
    await setReminderRepeat(due, repeat);
    expect(argsOf("reminder_set_repeat")).toEqual({ id: "r1", repeat });
    expect(reminderView().upcoming[0].repeat).toEqual(repeat);
    await setReminderRepeat(due, null);
    expect(reminderView().upcoming[0].repeat).toBeUndefined();
    replies.reminder_set_repeat = () => Promise.reject(new Error("non"));
    const refused = setReminderRepeat(due, repeat);
    await vi.waitFor(() => expect(calls.at(-1)).toBe("reminders_list"));
    answerList([due]);
    await refused;
    expect(reminderView().due[0].repeat).toBeUndefined();
  });

  it("keeps the weekday of a series put off: its rhythm is pinned on the date it had", async () => {
    const monday = new Date(2026, 11, 7, 9).toISOString();
    const tuesday = new Date(2026, 11, 8, 9).toISOString();
    const series: Reminder = {
      ...due,
      at: monday,
      repeat: { every: 1, unit: "week" },
    };
    publishReminders([series]);
    await setReminderAt(series, tuesday);
    const [put] = [...reminderView().due, ...reminderView().upcoming];
    expect(put.at).toBe(tuesday);
    expect(put.anchorAt).toBe("2026-12-07T09:00:00");
    // Put off again: the first rhythm stays.
    await setReminderAt(put, new Date(2026, 11, 9, 9).toISOString());
    const [again] = [...reminderView().due, ...reminderView().upcoming];
    expect(again.anchorAt).toBe("2026-12-07T09:00:00");
    // A new rhythm starts from the date it has now.
    await setReminderRepeat(again, { every: 1, unit: "day" });
    const [changed] = [...reminderView().due, ...reminderView().upcoming];
    expect(changed.anchorAt).toBeUndefined();
  });

  it("keeps the passages left of a series when its rhythm changes", async () => {
    const counted: Reminder = {
      ...due,
      repeat: { every: 1, unit: "day", times: 3 },
    };
    publishReminders([counted]);
    await setReminderRepeat(counted, { every: 1, unit: "week" });
    const week = { every: 1, unit: "week", times: 3 };
    expect(argsOf("reminder_set_repeat")).toEqual({ id: "r1", repeat: week });
    const [changed] = [...reminderView().due, ...reminderView().upcoming];
    expect(changed.repeat).toEqual(week);
  });

  it("reads the history on demand, dropping a read started before a requeue", async () => {
    replies.reminders_history = () => Promise.resolve([{ ...entry }]);
    await refreshHistory();
    expect(reminderView().history.map((h) => h.id)).toEqual(["h1"]);
    expect(calls).toEqual(["reminders_history"]);
    let answerHistory: (list: unknown[]) => void = () => {};
    replies.reminders_history = () =>
      new Promise((resolve) => (answerHistory = resolve));
    const read = refreshHistory();
    const requeue = requeueReminder(entry);
    // The dropped read is made again, and finds the entry gone.
    replies.reminders_history = () => Promise.resolve([]);
    answerHistory([entry]);
    await read;
    await vi.waitFor(() => expect(calls).toContain("reminders_list"));
    answerList([due]);
    await requeue;
    expect(reminderView().history).toEqual([]);
  });

  it("« Remettre en attente » takes the entry out of the history and reads the folder", async () => {
    publishHistory([entry]);
    publishReminders([]);
    const requeue = requeueReminder(entry);
    await vi.waitFor(() => expect(calls).toContain("reminders_list"));
    answerList([due]);
    expect(await requeue).toBe(true);
    expect(argsOf("reminder_requeue")).toEqual({ doneId: "h1" });
    expect(reminderView().history).toEqual([]);
    expect(ids()).toEqual(["r1"]);
  });

  it("a requeue that is refused reads both again and says so", async () => {
    publishHistory([entry]);
    replies.reminder_requeue = () => Promise.reject(new Error("déjà"));
    replies.reminders_history = () => Promise.resolve([{ ...entry }]);
    const requeue = requeueReminder(entry);
    await vi.waitFor(() => expect(calls).toContain("reminders_list"));
    answerList([]);
    expect(await requeue).toBe(false);
    expect(reminderView().history.map((h) => h.id)).toEqual(["h1"]);
  });

  it("reads the history again after a launch, a « × », a stop and a given back claim", async () => {
    replies.reminders_history = () => Promise.resolve([]);
    await refreshHistory();
    const historyReads = () => calls.filter((c) => c === "reminders_history");
    const actions: [string, () => Promise<unknown>][] = [
      ["launch", () => launchReminder(due, () => Promise.resolve("p1"))],
      ["dismiss", () => dismissReminder(due)],
      ["stop", () => stopReminder(due)],
    ];
    for (const [name, act] of actions) {
      publishReminders([due]);
      calls.length = 0;
      await act();
      expect(historyReads(), name).toHaveLength(1);
    }
    // A chat that could not open gives the claim back.
    publishReminders([due]);
    calls.length = 0;
    const back = launchReminder(due, () => Promise.resolve(null));
    await vi.waitFor(() => expect(calls).toContain("reminders_list"));
    answerList([due]);
    await back;
    expect(historyReads(), "unclaim").toHaveLength(1);
  });

  it("reads the history again when a read of it was overtaken by an action", async () => {
    const answers: ((list: unknown[]) => void)[] = [];
    replies.reminders_history = () =>
      new Promise((resolve) => answers.push(resolve));
    const read = refreshHistory();
    const dismiss = dismissReminder(due);
    // The action's own read, then the stale one is answered and made again.
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[0]([{ ...entry, id: "stale" }]);
    await vi.waitFor(() => expect(answers).toHaveLength(3));
    answers[1]([{ ...entry, id: "fresh" }]);
    answers[2]([{ ...entry, id: "fresh" }]);
    await Promise.all([read, dismiss]);
    expect(reminderView().history.map((h) => h.id)).toEqual(["fresh"]);
  });

  it("keeps a launched reminder out of the list when a read starts during its claim", async () => {
    let finishClaim = () => {};
    replies.reminder_claim = () =>
      new Promise((resolve) => (finishClaim = () => resolve("done-1")));
    let finishOpen = () => {};
    const launch = launchReminder(
      due,
      () =>
        new Promise<string | null>((resolve) => {
          finishOpen = () => resolve("p1");
        }),
    );
    const read = refreshReminders();
    finishClaim();
    await vi.waitFor(() => expect(calls).toContain("reminder_claim"));
    // Its chat is opening: the read, which still lists it, is dropped.
    answerList([due]);
    await read;
    expect(ids()).toEqual([]);
    finishOpen();
    await launch;
  });

  it("waits while another window launches, then reads the folder and the history", async () => {
    replies.reminders_history = () => Promise.resolve([]);
    await refreshHistory();
    calls.length = 0;
    let finish = (_ok: boolean) => {};
    const asked: string[][] = [];
    const launch = launchElsewhere([due], (ids) => {
      asked.push(ids);
      return new Promise<boolean>((resolve) => (finish = resolve));
    });
    expect(reminderView().launching.has("r1")).toBe(true);
    // Its row waits: no second launch, no new date meanwhile.
    expect(await launchElsewhere([due], () => Promise.resolve(true))).toBe(
      false,
    );
    await setReminderAt(due, new Date(Date.now() + 86_400_000).toISOString());
    expect(calls).not.toContain("reminder_set_at");
    finish(true);
    await vi.waitFor(() => expect(calls).toContain("reminders_list"));
    // Still waiting until the folder read shows it gone.
    expect(reminderView().launching.has("r1")).toBe(true);
    answerList([]);
    expect(await launch).toBe(true);
    expect(asked).toEqual([["r1"]]);
    expect(reminderView().launching.size).toBe(0);
    expect(ids()).toEqual([]);
    expect(calls).toContain("reminders_history");
    // Never a claim here: the window that launches makes it.
    expect(calls).not.toContain("reminder_claim");
  });

  it("lets a reminder go again when the launch elsewhere fails", async () => {
    const launch = launchElsewhere([due], () =>
      Promise.reject(new Error("pc1 refused")),
    );
    await vi.waitFor(() => expect(calls).toContain("reminders_list"));
    answerList([due]);
    await expect(launch).rejects.toThrow("pc1 refused");
    expect(reminderView().launching.size).toBe(0);
    expect(ids()).toEqual(["r1"]);
  });

  it("leaves a reminder being launched alone: no new date, no new rhythm", async () => {
    let finishOpen = () => {};
    const launch = launchReminder(
      due,
      () =>
        new Promise<string | null>((resolve) => {
          finishOpen = () => resolve("p1");
        }),
    );
    await vi.waitFor(() => expect(calls).toContain("reminder_claim"));
    await setReminderAt(due, new Date(Date.now() + 86_400_000).toISOString());
    await setReminderRepeat(due, { every: 1, unit: "week" });
    expect(calls).not.toContain("reminder_set_at");
    expect(calls).not.toContain("reminder_set_repeat");
    finishOpen();
    await launch;
  });
});

describe("startReminderPolling", () => {
  const handlers = new Map<string, (e: { payload: void }) => void>();
  const soon = (ms: number): Reminder => ({
    ...due,
    id: "later",
    at: new Date(Date.now() + ms).toISOString(),
  });

  beforeEach(() => {
    vi.useFakeTimers();
    handlers.clear();
    vi.mocked(listen).mockImplementation(((
      event: string,
      handler: () => void,
    ) => {
      handlers.set(event, handler);
      return Promise.resolve(() => handlers.delete(event));
    }) as never);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads the folder again when Rust says it changed", async () => {
    await refreshHistory();
    const stop = startReminderPolling();
    calls.length = 0;
    handlers.get("reminders-changed")?.({ payload: undefined });
    // The history too, since it was asked for.
    expect(calls).toEqual(["reminders_list", "reminders_history"]);
    stop();
  });

  it("reads the folder when the soonest reminder to come falls due", async () => {
    const stop = startReminderPolling();
    answerList([soon(5_000)]);
    await vi.advanceTimersByTimeAsync(0);
    calls.length = 0;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual(["reminders_list"]);
    stop();
  });

  it("clamps a delay past setTimeout's longest one", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const stop = startReminderPolling();
    answerList([soon(40 * 86_400_000)]);
    await vi.advanceTimersByTimeAsync(0);
    expect(setTimeoutSpy).toHaveBeenCalledWith(
      expect.any(Function),
      2_147_483_647,
    );
    stop();
  });

  it("clears the poll, the timer and the listener when stopped", async () => {
    const stop = startReminderPolling();
    answerList([soon(5_000)]);
    await vi.advanceTimersByTimeAsync(0);
    stop();
    calls.length = 0;
    handlers.get("reminders-changed")?.({ payload: undefined });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

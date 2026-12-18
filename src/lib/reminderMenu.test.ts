import { describe, expect, it, vi } from "vitest";
import {
  closesAfterLaunch,
  CONFIRM_MS,
  confirmClick,
  confirmLabel,
  defaultTab,
  DOUBLE_CLICK_MS,
  groupUpcoming,
  historyByDay,
  launchTip,
  historyOutcomeLabel,
  openHistoryEntry,
  orderUpcoming,
  pickedAt,
  repeatPills,
  searchReminders,
  splitByAway,
  toDatetimeLocal,
  upcomingByDay,
  visibleHistory,
  type OpenDeps,
} from "@/lib/reminderMenu";
import type { HistoryEntry, Reminder } from "@/lib/reminders";
import type { ClaudeSession } from "@/lib/sessionsIndex";

/** Local time, whatever the machine's zone. */
const local = (month: number, day: number, h: number, min = 0) =>
  new Date(2026, month - 1, day, h, min);

const reminder = (
  id: string,
  at: Date,
  extra: Partial<Reminder> = {},
): Reminder => ({
  id,
  conversation: "Arkadia",
  subject: `Rappel : ${id}`,
  prompt: "…",
  at: at.toISOString(),
  ...extra,
});

const entry = (
  id: string,
  at: Date,
  extra: Partial<HistoryEntry> = {},
): HistoryEntry => ({ ...reminder(id, at), outcome: "launched", ...extra });

describe("defaultTab", () => {
  it("opens on « À lancer » when something is due, else « À venir »", () => {
    expect(defaultTab(3)).toBe("due");
    expect(defaultTab(0)).toBe("next");
  });
});

describe("searchReminders", () => {
  const list = [
    reminder("a", local(12, 12, 9), {
      subject: "Rappel : Énergie du PC",
      prompt: "Lis la sonde.",
    }),
    reminder("b", local(12, 12, 9), {
      subject: "Rappel : factures",
      prompt: "Relance le client ÉNERGIE.",
    }),
    reminder("c", local(12, 12, 9), { subject: "Rappel : autre" }),
  ];

  it("finds the title and the prompt, case and accents aside", () => {
    expect(searchReminders(list, "energie").map((r) => r.id)).toEqual([
      "a",
      "b",
    ]);
  });

  it("wants every word", () => {
    expect(searchReminders(list, "energie sonde").map((r) => r.id)).toEqual([
      "a",
    ]);
  });

  it("does not search the « Rappel : » the list leaves out of the title", () => {
    expect(searchReminders(list, "rappel")).toEqual([]);
  });

  it("keeps everything for an empty or one-letter query", () => {
    expect(searchReminders(list, "")).toHaveLength(3);
    expect(searchReminders(list, " e ")).toHaveLength(3);
  });
});

describe("orderUpcoming", () => {
  it("puts the series first, then by date", () => {
    const list = [
      reminder("late", local(12, 20, 9)),
      reminder("soon", local(12, 13, 9)),
      reminder("series-late", local(12, 19, 9), {
        repeat: { every: 1, unit: "week" },
      }),
      reminder("series-soon", local(12, 14, 9), {
        repeat: { every: 1, unit: "day" },
      }),
    ];
    expect(orderUpcoming(list).map((r) => r.id)).toEqual([
      "series-soon",
      "series-late",
      "soon",
      "late",
    ]);
  });
});

describe("groupUpcoming", () => {
  const projects = [
    { name: "Arkadia", path: "C:\\Arkadia" },
    { name: "GTA 6", path: "C:\\GTA 6" },
  ];

  it("keeps the series first in a card", () => {
    const list = [
      reminder("g1", local(12, 12, 9), { conversation: "GTA 6" }),
      reminder("a1", local(12, 13, 9)),
      reminder("g2", local(12, 14, 9), {
        conversation: "GTA 6",
        repeat: { every: 1, unit: "day" },
      }),
    ];
    const groups = groupUpcoming(list, projects);
    expect(groups.map((g) => g.name)).toEqual(["Arkadia", "GTA 6"]);
    expect(groups[1].items.map((r) => r.id)).toEqual(["g2", "g1"]);
  });
});

describe("upcomingByDay", () => {
  const projects = [
    { name: "Arkadia", path: "C:\\Arkadia" },
    { name: "GTA 6", path: "C:\\GTA 6" },
  ];
  const now = local(12, 11, 14).getTime();

  it("gives a day per date, the soonest first, then its projects", () => {
    const list = [
      reminder("a13", local(12, 13, 9)),
      reminder("g12", local(12, 12, 11), { conversation: "GTA 6" }),
      reminder("a12", local(12, 12, 9)),
      reminder("g13", local(12, 13, 8), {
        conversation: "GTA 6",
        repeat: { every: 1, unit: "day" },
      }),
    ];
    const days = upcomingByDay(list, projects, now);
    expect(days.map((d) => [d.label, d.count])).toEqual([
      ["Demain", 2],
      ["Dimanche 13 décembre", 2],
    ]);
    expect(days[0].projects.map((g) => g.name)).toEqual(["Arkadia", "GTA 6"]);
    expect(days[1].projects.map((g) => g.name)).toEqual(["Arkadia", "GTA 6"]);
  });

  it("keeps the series first in a day's card", () => {
    const list = [
      reminder("single", local(12, 12, 8)),
      reminder("series", local(12, 12, 10), {
        repeat: { every: 1, unit: "week" },
      }),
    ];
    const [day] = upcomingByDay(list, projects, now);
    expect(day.projects[0].items.map((r) => r.id)).toEqual([
      "series",
      "single",
    ]);
  });
});

describe("historyByDay", () => {
  const projects = [
    { name: "Arkadia", path: "C:\\Arkadia" },
    { name: "GTA 6", path: "C:\\GTA 6" },
  ];
  const now = local(12, 11, 14).getTime();

  it("gives a day per date, the latest first, by when it was done", () => {
    const history = [
      entry("today-gta", local(12, 11, 10), { conversation: "GTA 6" }),
      entry("today-ark", local(12, 11, 9)),
      // Done yesterday, though due long before: `doneAt` decides its day.
      entry("yesterday", local(12, 1, 9), {
        doneAt: local(12, 10, 18).toISOString(),
      }),
      entry("before", local(12, 9, 9)),
    ];
    const days = historyByDay(visibleHistory(history, "", now), projects, now);
    expect(days.map((d) => [d.label, d.count])).toEqual([
      ["Aujourd'hui", 2],
      ["Hier", 1],
      ["Avant-hier", 1],
    ]);
    expect(days[0].projects.map((g) => g.name)).toEqual(["Arkadia", "GTA 6"]);
  });
});

describe("visibleHistory", () => {
  const now = local(12, 11, 12).getTime();
  const history = [
    entry("old", local(11, 20, 9), { subject: "Rappel : sonde ancienne" }),
    entry("week", local(12, 5, 9)),
    entry("today", local(12, 11, 9)),
    // `doneAt` rules, not `at`.
    entry("late-done", local(11, 1, 9), {
      doneAt: local(12, 10, 9).toISOString(),
    }),
  ];

  it("lists the last 7 days, the latest first", () => {
    expect(visibleHistory(history, "", now).map((e) => e.id)).toEqual([
      "today",
      "late-done",
      "week",
    ]);
  });

  it("searches the whole history", () => {
    expect(visibleHistory(history, "sonde", now).map((e) => e.id)).toEqual([
      "old",
    ]);
  });

  it("does not change the history it is given", () => {
    const copy = [...history];
    visibleHistory(history, "", now);
    visibleHistory(history, "sonde", now);
    expect(history).toEqual(copy);
  });
});

describe("historyOutcomeLabel", () => {
  it("names a dismissal and a stopped series, not a launch", () => {
    const at = local(12, 1, 9);
    expect(historyOutcomeLabel(entry("a", at))).toBeNull();
    expect(historyOutcomeLabel(entry("a", at, { outcome: "dismissed" }))).toBe(
      "écarté",
    );
    expect(historyOutcomeLabel(entry("a", at, { outcome: "stopped" }))).toBe(
      "série arrêtée",
    );
  });
});

describe("confirmClick", () => {
  it("arms on the first click", () => {
    expect(confirmClick(null, 1000)).toEqual({ run: false, armedAt: 1000 });
  });

  it("runs on a second click within the delay", () => {
    expect(confirmClick(1000, 1000 + CONFIRM_MS - 1)).toEqual({
      run: true,
      armedAt: null,
    });
  });

  it("ignores a double-click: the button stays armed and nothing runs", () => {
    expect(confirmClick(1000, 1000 + DOUBLE_CLICK_MS - 1)).toEqual({
      run: false,
      armedAt: 1000,
    });
    expect(confirmClick(1000, 1000)).toEqual({ run: false, armedAt: 1000 });
    // A deliberate second click right after still confirms.
    expect(confirmClick(1000, 1000 + DOUBLE_CLICK_MS)).toEqual({
      run: true,
      armedAt: null,
    });
  });

  it("is a first click again once the delay is over", () => {
    expect(confirmClick(1000, 1000 + CONFIRM_MS)).toEqual({
      run: false,
      armedAt: 1000 + CONFIRM_MS,
    });
  });
});

describe("confirmLabel", () => {
  it("counts the reminders", () => {
    expect(confirmLabel(2)).toBe("Confirmer : 2 rappels");
    expect(confirmLabel(1)).toBe("Confirmer : 1 rappel");
  });
});

describe("dates", () => {
  it("writes a local datetime-local value", () => {
    expect(toDatetimeLocal(local(12, 5, 9, 7))).toBe("2026-12-05T09:07");
  });

  it("reads a picked value as ISO UTC, whatever the zone", () => {
    const now = local(12, 11, 12).getTime();
    expect(pickedAt("2026-12-12T09:00", now)).toBe(
      local(12, 12, 9).toISOString(),
    );
    expect(pickedAt(toDatetimeLocal(local(12, 20, 18, 30)), now)).toBe(
      local(12, 20, 18, 30).toISOString(),
    );
  });

  it("refuses an empty value, a date not after now, and a non-date", () => {
    const now = local(12, 11, 12).getTime();
    expect(pickedAt("", now)).toBeNull();
    expect(pickedAt("2026-12-11T12:00", now)).toBeNull();
    expect(pickedAt("2026-12-10T09:00", now)).toBeNull();
    expect(pickedAt("2026-13-40T09:00", now)).toBeNull();
    expect(pickedAt("demain", now)).toBeNull();
  });
});

describe("repeatPills", () => {
  const at = local(12, 14, 9).toISOString();

  it("marks the current rhythm among the four usual ones", () => {
    const pills = repeatPills({ every: 2, unit: "day" }, at);
    expect(pills.map((p) => p.label)).toEqual([
      "Chaque jour",
      "Tous les 2 jours",
      "Chaque semaine",
      "Chaque mois",
    ]);
    expect(pills.filter((p) => p.active).map((p) => p.label)).toEqual([
      "Tous les 2 jours",
    ]);
  });

  it("adds a rhythm that is none of them, current", () => {
    const pills = repeatPills({ every: 3, unit: "week" }, at);
    expect(pills).toHaveLength(5);
    expect(pills[4]).toEqual({
      label: "Toutes les 3 semaines",
      repeat: { every: 3, unit: "week" },
      active: true,
    });
    expect(pills.filter((p) => p.active)).toHaveLength(1);
  });

  it("leaves the passages left out of a pill's label", () => {
    const current = { every: 3, unit: "week", times: 2 } as const;
    const pills = repeatPills(current, at);
    expect(pills[4].label).toBe("Toutes les 3 semaines");
    expect(pills[4].repeat).toEqual(current);
  });
});

describe("openHistoryEntry", () => {
  const session: ClaudeSession = {
    id: "s1",
    path: "C:\\s1.jsonl",
    cwd: "C:\\Arkadia",
    title: "Une conversation",
    from_prompt: false,
    mtime: 1,
  };
  const deps = (over: Partial<OpenDeps> = {}) => ({
    openPane: vi.fn(() => false),
    findLivePane: vi.fn(async () => null as string | null),
    findSession: vi.fn(async () => session as ClaudeSession | null),
    openSession: vi.fn(),
    alive: vi.fn(() => true),
    ...over,
  });
  const done = entry("d1", local(12, 1, 9), { paneId: "p1" });

  it("goes to the pane while it exists, and looks no further", async () => {
    const d = deps({ openPane: vi.fn(() => true) });
    expect(await openHistoryEntry(done, d)).toBe("opened");
    expect(d.openPane).toHaveBeenCalledWith("p1");
    expect(d.findSession).not.toHaveBeenCalled();
    expect(d.openSession).not.toHaveBeenCalled();
  });

  it("opens the preview when the pane is gone and nothing runs the conversation", async () => {
    const d = deps();
    expect(await openHistoryEntry(done, d)).toBe("opened");
    expect(d.findSession).toHaveBeenCalledWith("d1");
    expect(d.findLivePane).toHaveBeenCalledWith(session);
    expect(d.openSession).toHaveBeenCalledWith(session);
  });

  it("goes to the pane that runs the conversation now (an account change renamed it)", async () => {
    const d = deps({
      openPane: vi.fn((id: string) => id === "p2"),
      findLivePane: vi.fn(async () => "p2"),
    });
    expect(await openHistoryEntry(done, d)).toBe("opened");
    expect(d.openPane).toHaveBeenNthCalledWith(1, "p1");
    expect(d.openPane).toHaveBeenNthCalledWith(2, "p2");
    expect(d.openSession).not.toHaveBeenCalled();
  });

  it("falls back to the preview when the live pane cannot be brought forward", async () => {
    const d = deps({ findLivePane: vi.fn(async () => "p2") });
    expect(await openHistoryEntry(done, d)).toBe("opened");
    expect(d.openSession).toHaveBeenCalledWith(session);
  });

  it("looks for the session of an entry that noted no pane", async () => {
    const d = deps();
    const bare = entry("d2", local(12, 1, 9));
    expect(await openHistoryEntry(bare, d)).toBe("opened");
    expect(d.openPane).not.toHaveBeenCalled();
    expect(d.openSession).toHaveBeenCalledWith(session);
  });

  it("is missing when there is no pane and no session", async () => {
    const d = deps({ findSession: vi.fn(async () => null) });
    expect(await openHistoryEntry(done, d)).toBe("missing");
    expect(d.openSession).not.toHaveBeenCalled();
  });

  it("is missing when the search fails", async () => {
    const d = deps({
      findSession: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    expect(await openHistoryEntry(done, d)).toBe("missing");
  });

  it("opens nothing once the menu is gone while the session is searched", async () => {
    const d = deps({ alive: vi.fn(() => false) });
    expect(await openHistoryEntry(done, d)).toBe("cancelled");
    expect(d.findLivePane).not.toHaveBeenCalled();
    expect(d.openSession).not.toHaveBeenCalled();
    // Not even the « introuvable » of a search that found nothing.
    const none = deps({
      alive: vi.fn(() => false),
      findSession: vi.fn(async () => null),
    });
    expect(await openHistoryEntry(done, none)).toBe("cancelled");
  });

  it("opens nothing once the menu is gone while the live pane is searched", async () => {
    let open = true;
    const d = deps({
      alive: vi.fn(() => open),
      findLivePane: vi.fn(async () => {
        open = false;
        return "p2";
      }),
      openPane: vi.fn(() => true),
    });
    // `p1` is gone for the first look only.
    d.openPane.mockImplementationOnce(() => false);
    expect(await openHistoryEntry(done, d)).toBe("cancelled");
    expect(d.openPane).toHaveBeenCalledTimes(1);
    expect(d.openSession).not.toHaveBeenCalled();
  });
});

describe("launchTip", () => {
  const project = { name: "Claude Desktop" };

  it("says where it opens, or why it cannot", () => {
    expect(launchTip("Arkadia", { project, fallback: false })).toBe(
      "Nouvelle conversation dans Claude Desktop, le rappel en premier message",
    );
    expect(launchTip("Inconnu", { project, fallback: true })).toBe(
      "Projet « Inconnu » introuvable : nouvelle conversation dans Claude Desktop",
    );
    expect(launchTip("Inconnu", null)).toBe(
      "Projet « Inconnu » introuvable, et pas de projet « Claude Desktop »",
    );
  });
});

describe("closesAfterLaunch", () => {
  const due = [reminder("a", local(12, 13, 9))];
  const none = new Set<string>();

  it("closes once the last due reminder is launched", () => {
    expect(closesAfterLaunch(true, { due: [], launching: none })).toBe(true);
  });

  it("stays while one is still due or still opening", () => {
    expect(closesAfterLaunch(true, { due, launching: none })).toBe(false);
    expect(
      closesAfterLaunch(true, { due: [], launching: new Set(["b"]) }),
    ).toBe(false);
  });

  it("stays after a failed launch or one before its date", () => {
    expect(closesAfterLaunch(false, { due: [], launching: none })).toBe(false);
  });
});

describe("splitByAway", () => {
  it("keeps this machine's in order and pairs the others with their launcher", () => {
    const there = () => Promise.resolve(true);
    const { here, away } = splitByAway(["a", "b", "c", "d"], (r) =>
      r === "b" || r === "d" ? there : null,
    );
    expect(here).toEqual(["a", "c"]);
    expect(away).toEqual([
      ["b", there],
      ["d", there],
    ]);
  });

  it("launches everything here without the other machine", () => {
    expect(splitByAway(["a"], () => null)).toEqual({ here: ["a"], away: [] });
  });
});
